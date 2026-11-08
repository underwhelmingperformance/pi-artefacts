import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { ownPublication, decodePublicationRecord } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { Publications } from "../../src/storage/publications.ts";
import { CaptureEvidenceError } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function stagedIo(afterClose: () => Promise<void>): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				close: async () => {
					await handle.close();
					await afterClose();
				},
			};
		},
	};
}

async function missing(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return false;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return true;
		}
		throw error;
	}
}

function renameFault(fault: string, abort: () => void) {
	return (source: string, destination: string) => {
		nodeAtomicMetadataIo.rename(source, destination);
		if (fault !== "throw") {
			abort();
		}
		if (fault !== "abort") {
			throw new Error("Rename completed before reporting failure");
		}
	};
}

function interruptedRecordIo(at: number, afterRename: boolean): AtomicFileIo {
	let writes = 0;
	return {
		...nodeAtomicFileIo,
		rename: async (source, destination) => {
			writes += 1;
			if (afterRename) {
				await nodeAtomicFileIo.rename(source, destination);
			}
			if (writes === at) {
				throw new Error("Interrupted operation record write");
			}
			if (!afterRename) {
				await nodeAtomicFileIo.rename(source, destination);
			}
		},
	};
}

function captureNotification(notify: () => void): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		rename: async (source, destination) => {
			await nodeAtomicFileIo.rename(source, destination);
			const stored = await readFile(destination, "utf8");
			if (stored.includes('"state":"capturing"')) {
				notify();
			}
		},
	};
}

function corruptingManifestIo(): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				write: (buffer, offset, length, position) => {
					const corrupt = new TextEncoder().encode("{}".padEnd(buffer.byteLength, " "));
					return handle.write(corrupt, offset, length, position);
				},
			};
		},
	};
}

async function aggregateFailure(pending: Promise<unknown>): Promise<AggregateError> {
	try {
		await pending;
	} catch (error) {
		if (error instanceof AggregateError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected publication and recovery failure");
}

function otherGeneration() {
	const result = parseIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222");
	if (!result.ok) {
		throw new Error("Invalid test generation");
	}
	return result.value;
}

describe("publication commit recovery", () => {
	it("keeps actual primary-first error causes when commit recovery is also unavailable", async () => {
		await withReferenceStore(async (root) => {
			const primary = new Error("Rename reported failure after committing corrupt metadata");
			const input = publicationInput();
			const publisher = new Publications(root, new PublicationProtocol(), {
				manifestIo: corruptingManifestIo(),
				rename: (source, destination) => {
					nodeAtomicMetadataIo.rename(source, destination);
					throw primary;
				},
			});
			const error = await aggregateFailure(root.run((scope) => publisher.publish(input, scope)));
			const errors: readonly unknown[] = error.errors;
			const commitError = new AtomicFileError("io", root.artefactPaths(binding.artefactId).manifest, {
				cause: primary,
			});
			expect({ cause: error.cause, errors }).toStrictEqual({
				cause: commitError,
				errors: [commitError, expect.any(StorageRecordError)],
			});
		});
	});

	it("replays identities reserved by an operation-record rename that subsequently throws", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const recordIo = interruptedRecordIo(1, true);
			await expect(
				root.run((scope) => new Publications(root, new PublicationProtocol(), { recordIo }).publish(input, scope)),
			).rejects.toBeInstanceOf(AtomicFileError);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
			const record = decodePublicationRecord(raw, owned.operation, root.modelLimits);
			await expect(
				root.run((scope) =>
					new Publications(root, new PublicationProtocol(), {
						now: () => {
							throw new Error("Reserved metadata must not be regenerated");
						},
					}).publish(input, scope),
				),
			).resolves.toStrictEqual(record.result);
		});
	});

	it.each(["throw", "abort", "abort-and-throw"])(
		"recovers the actual metadata rename followed by %s",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const request = publicationInput();
				const abort = new AbortController();
				const gate = new PublicationProtocol();
				const rename = renameFault(fault, () => {
					abort.abort(new Error("After commit"));
				});
				const publisher = new Publications(root, gate, { rename });
				const result = await root.run((scope) => publisher.publish(request, scope), abort.signal);
				expect(gate.consumed).toStrictEqual([{ origin: request.origin, result }]);
				await expect(root.run((scope) => new Publications(root, gate).publish(request, scope))).resolves.toStrictEqual(
					result,
				);
			});
		},
	);

	it("recovers manifest membership after operation completion fails and after restart without capture", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const owned = ownPublication(request, root.identity.storageId, root.modelLimits);
			const recordPath = root.operationPaths(owned.operation).record;
			const recordIo = interruptedRecordIo(3, false);
			const gate = new PublicationProtocol();
			const result = await root.run((scope) => new Publications(root, gate, { recordIo }).publish(request, scope));
			const raw: unknown = JSON.parse(await readFile(recordPath, "utf8"));
			expect(decodePublicationRecord(raw, owned.operation, root.modelLimits)).toStrictEqual({
				schemaVersion: 1,
				kind: "publish",
				operation: owned.operation,
				requestDigest: owned.requestDigest,
				origin: request.origin,
				binding,
				initialArtefact: request.initialArtefact,
				state: "capturing",
				result,
			});
			await rm(root.operationPaths(owned.operation).capture, { recursive: true });
			const reopened = await StoreRoot.open(root.path);
			try {
				await expect(
					reopened.run((scope) => new Publications(reopened, gate).publish(request, scope)),
				).resolves.toStrictEqual(result);
			} finally {
				await reopened.close();
			}
		});
	});

	it.each(["navigation", "generation", "abort"])(
		"rechecks %s after asynchronous staging and before the synchronous rename",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const request = publicationInput();
				const gate = new PublicationProtocol();
				const abort = new AbortController();
				const staged = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const manifestIo = stagedIo(async () => {
					staged.resolve();
					await release.promise;
				});
				const publisher = new Publications(root, gate, { manifestIo });
				const pending = root.run((scope) => publisher.publish(request, scope), abort.signal);
				void Promise.allSettled([pending]);
				await staged.promise;
				const changes: Record<string, () => void> = {
					navigation: () => {
						gate.anchor = "other";
					},
					generation: () => {
						gate.binding = { ...gate.binding, generation: otherGeneration() };
					},
					abort: () => {
						abort.abort(new Error("Before commit"));
					},
				};
				changes[fault]?.();
				release.resolve();
				await expect(pending).rejects.toBeInstanceOf(AtomicFileError);
				await expect(missing(root.artefactPaths(binding.artefactId).manifest)).resolves.toBe(true);
				expect(gate.consumed).toStrictEqual([]);
				gate.anchor = "anchor";
				gate.binding = binding;
				const replay = await root.run((scope) => new Publications(root, gate).publish(request, scope));
				const owned = ownPublication(request, root.identity.storageId, root.modelLimits);
				const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
				expect(decodePublicationRecord(raw, owned.operation, root.modelLimits).result).toStrictEqual(replay);
			});
		},
	);

	it("persists pending retention before a blocked bundle installation and keeps it after commit", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const lock = await root.locks.acquire(join(root.paths.locks, `library-${request.bundle.digest}.lock`));
			const pendingRef = Promise.withResolvers<void>();
			const recordsIo = captureNotification(pendingRef.resolve);
			const requestOwned = ownPublication(request, root.identity.storageId, root.modelLimits);
			const pending = root.run((scope) =>
				new Publications(root, new PublicationProtocol(), { recordIo: recordsIo }).publish(request, scope),
			);
			void Promise.allSettled([pending]);
			try {
				await pendingRef.promise;
				const ledger = await readFile(join(root.paths.references, "ledger.json"), "utf8");
				await expect(missing(root.versionPath({ artefactId: binding.artefactId, version: 1 }))).resolves.toBe(true);
				expect(JSON.parse(ledger)).toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 1,
					records: [
						{
							id: `publication-${operationKeyDigest(requestOwned.operation)}`,
							owner: { kind: "operation", operation: requestOwned.operation },
							target: {
								kind: "pending-publication",
								ref: { artefactId: binding.artefactId, version: 1 },
								inventoryDigest: parseDigest(requestOwned.files),
								libraryBundleId: request.bundle.digest,
							},
						},
					],
				});
				await lock.close();
				await pending;
				await expect(readFile(join(root.paths.references, "ledger.json"), "utf8")).resolves.toStrictEqual(ledger);
			} finally {
				await lock.close();
				await Promise.allSettled([pending]);
			}
		});
	});

	it.each(["missing", "partial"])("never recollects a %s interrupted capture", async (fault) => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const owned = ownPublication(request, root.identity.storageId, root.modelLimits);
			const path = root.operationPaths(owned.operation);
			const recordIo = interruptedRecordIo(2, true);
			await expect(
				root.run((scope) => new Publications(root, new PublicationProtocol(), { recordIo }).publish(request, scope)),
			).rejects.toBeInstanceOf(AtomicFileError);
			const prepare: Record<string, () => Promise<void>> = {
				missing: () => Promise.resolve(),
				partial: () => mkdir(path.capture, { mode: 0o700 }),
			};
			await prepare[fault]?.();
			await expect(
				root.run((scope) => new Publications(root, new PublicationProtocol()).publish(request, scope)),
			).rejects.toBeInstanceOf(CaptureEvidenceError);
			await expect(missing(root.artefactPaths(binding.artefactId).manifest)).resolves.toBe(true);
		});
	});

	it("fails closed on corrupt operation metadata rather than adopting installed outputs", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const owned = ownPublication(request, root.identity.storageId, root.modelLimits);
			await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(request, scope));
			await writeFile(root.operationPaths(owned.operation).record, "{}", { mode: 0o600 });
			await expect(
				root.run((scope) => new Publications(root, new PublicationProtocol()).publish(request, scope)),
			).rejects.toBeInstanceOf(StorageRecordError);
		});
	});
});

function parseDigest(files: OwnedFiles): string {
	return parseCaptureInventory(OwnedFiles.inventoryOf(files)).digest;
}
