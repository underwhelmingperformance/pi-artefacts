import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { ownPublication, decodePublicationRecord, PublicationConflictError } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import { Publications } from "../../src/storage/publications.ts";
import { CaptureEvidenceError } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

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

function interruptResponse(fault: string, abort: () => void) {
	if (fault !== "throw") {
		abort();
	}
	if (fault !== "abort") {
		throw new Error("Lost commit acknowledgement");
	}
}

function notifyOnLock(root: StoreRoot, target: string, notify: () => void) {
	return StoreRoot.open(root.path, {
		locks: {
			probe: (path) => root.locks.probe(path),
			acquire: (path, options) => {
				if (path === target) {
					notify();
				}
				return root.locks.acquire(path, options);
			},
		},
	});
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
			const primary = new Error("No acknowledgement after commit");
			const input = publicationInput();
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			observePublications(root, {
				afterCommit: () => {
					new CatalogueReceipt(root, owned.operation).damage();
					throw primary;
				},
			});
			const publisher = new Publications(root, new PublicationProtocol());
			const error = await aggregateFailure(root.run((scope) => publisher.publish(input, scope)));
			const errors: readonly unknown[] = error.errors;
			expect(error.cause).toBe(primary);
			expect({ cause: error.cause, errors }).toStrictEqual({
				cause: primary,
				errors: [primary, expect.any(StorageRecordError)],
			});
		});
	});

	it("replays a reservation whose acknowledgement was lost", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const failure = new Error("Reservation acknowledged too late");
			const restore = observePublications(root, {
				afterReserve: () => {
					throw failure;
				},
			});
			await expect(
				root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope)),
			).rejects.toBe(failure);
			restore();
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const raw = new CatalogueReceipt(root, owned.operation).read();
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

	it.each(["throw", "abort", "abort-and-throw"])("recovers a durable commit followed by %s", async (fault) => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const abort = new AbortController();
			const gate = new PublicationProtocol();
			const restore = observePublications(root, {
				afterCommit: () => {
					interruptResponse(fault, () => {
						abort.abort(new Error("After commit"));
					});
				},
			});
			const publisher = new Publications(root, gate);
			const result = await root.run((scope) => publisher.publish(request, scope), abort.signal);
			restore();
			expect(gate.consumed).toStrictEqual([{ origin: request.origin, result }]);
			await expect(root.run((scope) => new Publications(root, gate).publish(request, scope))).resolves.toStrictEqual(
				result,
			);
		});
	});

	it("recovers a committed version after restart without its capture", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const owned = ownPublication(request, root.identity.storageId, root.modelLimits);
			const gate = new PublicationProtocol();
			const result = await root.run((scope) => new Publications(root, gate).publish(request, scope));
			const raw = new CatalogueReceipt(root, owned.operation).read();
			expect(decodePublicationRecord(raw, owned.operation, root.modelLimits)).toStrictEqual({
				schemaVersion: 1,
				kind: "publish",
				operation: owned.operation,
				requestDigest: owned.requestDigest,
				origin: request.origin,
				binding,
				initialArtefact: request.initialArtefact,
				state: "committed",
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

	it.each(["navigation", "generation", "abort"] as const)(
		"rechecks %s during approval of a prepared publication",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const request = publicationInput();
				const gate = new PublicationProtocol();
				const abort = new AbortController();
				const staged = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const restore = observePublications(root, {
					beforeCommit: async () => {
						staged.resolve();
						await release.promise;
					},
				});
				const publisher = new Publications(root, gate);
				const pending = root.run((scope) => publisher.publish(request, scope), abort.signal);
				void Promise.allSettled([pending]);
				await Promise.race([staged.promise, pending]);
				const cancellation = new Error("Before commit");
				const changes: Record<string, () => void> = {
					navigation: () => {
						gate.anchor = "other";
					},
					generation: () => {
						gate.binding = { ...gate.binding, generation: otherGeneration() };
					},
					abort: () => {
						abort.abort(cancellation);
					},
				};
				changes[fault]?.();
				release.resolve();
				const expected = {
					navigation: new PublicationConflictError("generation"),
					generation: new PublicationConflictError("generation"),
					abort: cancellation,
				};
				await expect(pending).rejects.toStrictEqual(expected[fault]);
				restore();
				await expect(root.run((scope) => root.publications(scope).head(binding.artefactId))).resolves.toBeUndefined();
				expect(gate.consumed).toStrictEqual([]);
				gate.anchor = "anchor";
				gate.binding = binding;
				const replay = await root.run((scope) => new Publications(root, gate).publish(request, scope));
				const owned = ownPublication(request, root.identity.storageId, root.modelLimits);
				const raw = new CatalogueReceipt(root, owned.operation).read();
				expect(decodePublicationRecord(raw, owned.operation, root.modelLimits).result).toStrictEqual(replay);
			});
		},
	);

	it("persists pending retention before a blocked bundle installation and keeps it after commit", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const lock = await root.locks.acquire(join(root.paths.locks, `library-${request.bundle.digest}.lock`));
			const pendingRef = Promise.withResolvers<void>();
			const admitted = await notifyOnLock(
				root,
				join(root.paths.locks, `library-${request.bundle.digest}.lock`),
				pendingRef.resolve,
			);
			const requestOwned = ownPublication(request, root.identity.storageId, root.modelLimits);
			const pending = admitted.run((scope) =>
				new Publications(admitted, new PublicationProtocol()).publish(request, scope),
			);
			void Promise.allSettled([pending]);
			try {
				await Promise.race([pendingRef.promise, pending]);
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
				await admitted.close();
			}
		});
	});

	it.each(["missing", "partial"])("never recollects a %s interrupted capture", async (fault) => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const owned = ownPublication(request, root.identity.storageId, root.modelLimits);
			const path = root.operationPaths(owned.operation);
			const failure = new Error("Stopped before writing files");
			const restore = observePublications(root, {
				afterCapture: () => {
					throw failure;
				},
			});
			await expect(
				root.run((scope) => new Publications(root, new PublicationProtocol()).publish(request, scope)),
			).rejects.toBe(failure);
			restore();
			const prepare: Record<string, () => Promise<void>> = {
				missing: () => Promise.resolve(),
				partial: () => mkdir(path.capture, { mode: 0o700 }),
			};
			await prepare[fault]?.();
			await expect(
				root.run((scope) => new Publications(root, new PublicationProtocol()).publish(request, scope)),
			).rejects.toBeInstanceOf(CaptureEvidenceError);
			await expect(root.run((scope) => root.publications(scope).head(binding.artefactId))).resolves.toBeUndefined();
		});
	});

	it("fails closed on corrupt operation metadata rather than adopting installed outputs", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const owned = ownPublication(request, root.identity.storageId, root.modelLimits);
			await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(request, scope));
			new CatalogueReceipt(root, owned.operation).damage();
			await expect(
				root.run((scope) => new Publications(root, new PublicationProtocol()).publish(request, scope)),
			).rejects.toBeInstanceOf(StorageRecordError);
		});
	});
});

function parseDigest(files: OwnedFiles): string {
	return parseCaptureInventory(OwnedFiles.inventoryOf(files)).digest;
}
