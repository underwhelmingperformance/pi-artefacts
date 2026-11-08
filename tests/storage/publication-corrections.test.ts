import { rename, writeFile, readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { BindingSnapshot } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { decodePublicationRecord, ownPublication, PublicationConflictError } from "../../src/domain/publication.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo, nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { readAtomicText } from "../../src/storage/atomic-file.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { CaptureEvidenceError, SealedCaptures } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function newGeneration() {
	const parsed = parseIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222");
	if (!parsed.ok) {
		throw new Error("Invalid fixture generation");
	}
	return parsed.value;
}

function newArtefact() {
	const parsed = parseIdentifier("artefact", "artefact_22222222-2222-4222-8222-222222222222");
	if (!parsed.ok) {
		throw new Error("Invalid fixture artefact");
	}
	return parsed.value;
}

function replacementAuthority(
	gate: Readonly<Pick<PublicationProtocol, "binding" | "anchor" | "active">>,
	kind: string,
) {
	const state = { binding: structuredClone(gate.binding), anchor: gate.anchor, active: gate.active };
	if (kind === "branch") {
		return { ...state, anchor: "another-branch" };
	}
	if (kind === "runtime") {
		return { ...state, active: false };
	}
	if (kind === "routing") {
		return {
			...state,
			binding: {
				...state.binding,
				feedback: { ...state.binding.feedback, kind: "consumer" as const, consumerId: "another-owner" },
			},
		};
	}
	return { ...state, binding: { ...state.binding, generation: newGeneration() } };
}

function teardownLocks(root: StoreRoot, target: string, phase: string, committed: () => boolean): KernelLockProvider {
	let injected = false;
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			const eligible = () => committed() && !injected && path.includes(`/${target}-`);
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (phase === "post-check" && eligible()) {
							injected = true;
							await rename(path, `${path}.previous`);
							await writeFile(path, "", { mode: 0o600 });
						}
						return result;
					}, signal),
				close: async () => {
					await lock.close();
					if (phase === "close" && eligible()) {
						injected = true;
						throw new Error("Native lock closed before injected failure");
					}
				},
			};
		},
	};
}

function interruptedReservationIo(): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		rename: async (source, destination) => {
			await nodeAtomicFileIo.rename(source, destination);
			throw new Error("Reservation persisted before interruption");
		},
	};
}

function stagedIo(enter: () => void, release: Promise<void>): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				close: async () => {
					await handle.close();
					enter();
					await release;
				},
			};
		},
	};
}

describe("publication review regressions", () => {
	it.each([
		["artefact", "close"],
		["binding", "close"],
		["operation", "close"],
		["artefact", "post-check"],
		["binding", "post-check"],
		["operation", "post-check"],
	])("returns the actual commit through %s lock %s failure and root child drainage", async (target, phase) => {
		await withReferenceStore(async (root) => {
			let committed = false;
			const admitted = await StoreRoot.open(root.path, { locks: teardownLocks(root, target, phase, () => committed) });
			try {
				const input = publicationInput();
				const publisher = new Publications(admitted, new PublicationProtocol(), {
					rename: (source, destination) => {
						nodeAtomicMetadataIo.rename(source, destination);
						committed = true;
					},
				});
				const result = await admitted.run((scope) => publisher.publish(input, scope));
				const owned = ownPublication(input, admitted.identity.storageId, admitted.modelLimits);
				const raw: unknown = JSON.parse(await readFile(admitted.operationPaths(owned.operation).record, "utf8"));
				expect(result).toStrictEqual(decodePublicationRecord(raw, owned.operation, admitted.modelLimits).result);
			} finally {
				await admitted.close();
			}
		});
	});

	it.each(["branch", "runtime", "generation", "routing"])(
		"does not consume changed %s authority across asynchronous rename recovery",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const replacement = replacementAuthority(gate, kind);
				const publisher = new Publications(root, gate, {
					rename: (source, destination) => {
						nodeAtomicMetadataIo.rename(source, destination);
						queueMicrotask(() => {
							Object.assign(gate, replacement);
						});
						throw new Error("Actual rename preceded recovery gap");
					},
				});
				const result = await root.run((scope) => publisher.publish(input, scope));
				expect({
					binding: gate.binding,
					anchor: gate.anchor,
					active: gate.active,
					consumed: gate.consumed,
				}).toStrictEqual({ ...replacement, consumed: [] });
				await expect(root.run((scope) => publisher.publish(input, scope))).resolves.toStrictEqual(result);
			});
		},
	);

	it.each(["branch", "runtime", "generation", "routing"])(
		"does not consume %s authority invalidated synchronously after the actual rename",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const replacement = replacementAuthority(gate, kind);
				const publisher = new Publications(root, gate, {
					rename: (source, destination) => {
						nodeAtomicMetadataIo.rename(source, destination);
						Object.assign(gate, replacement);
					},
				});
				const result = await root.run((scope) => publisher.publish(input, scope));
				expect({
					binding: gate.binding,
					anchor: gate.anchor,
					active: gate.active,
					consumed: gate.consumed,
				}).toStrictEqual({ ...replacement, consumed: [] });
				await expect(root.run((scope) => publisher.publish(input, scope))).resolves.toStrictEqual(result);
			});
		},
	);

	it("rejects a valid capture for the operation when its bytes do not match the reservation", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			await expect(
				root.run((scope) =>
					new Publications(root, new PublicationProtocol(), {
						recordIo: interruptedReservationIo(),
					}).publish(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			await root.run((scope) =>
				new SealedCaptures(root).create(
					owned.operation,
					[{ path: "index.html", content: { kind: "utf8", text: "different sealed bytes" } }],
					scope,
				),
			);
			await expect(
				root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope)),
			).rejects.toStrictEqual(new CaptureEvidenceError("mismatch", root.operationPaths(owned.operation).capture));
		});
	});

	it.each(["lineage", "routing"])(
		"rejects caller-supplied %s instead of trusting a matching binding ID and generation",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const original = new PublicationProtocol().binding;
				const variants: Readonly<Record<string, BindingSnapshot>> = {
					lineage: { ...original, artefactId: newArtefact() },
					routing: { ...original, feedback: { ...original.feedback, kind: "consumer", consumerId: "another-owner" } },
				};
				await expect(
					root.run((scope) =>
						new Publications(root, new PublicationProtocol()).publish(
							{ ...input, currentBinding: variants[kind] },
							scope,
						),
					),
				).rejects.toBeInstanceOf(InputValidationError);
			});
		},
	);

	it("compares the complete authoritative binding again at the final gate", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const publisher = new Publications(root, gate, { manifestIo: stagedIo(entered.resolve, release.promise) });
			const pending = root.run((scope) => publisher.publish(input, scope));
			void Promise.allSettled([pending]);
			await entered.promise;
			const replacement = replacementAuthority(gate, "routing");
			Object.assign(gate, replacement);
			release.resolve();
			await expect(pending).rejects.toStrictEqual(
				new AtomicFileError("io", root.artefactPaths(replacement.binding.artefactId).manifest, {
					cause: new PublicationConflictError("generation"),
				}),
			);
			expect({ binding: gate.binding, consumed: gate.consumed }).toStrictEqual({
				binding: replacement.binding,
				consumed: [],
			});
		});
	});

	it("reserves the original head assertion independently of historical selection and allocation gaps", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate);
			const first = await root.run((scope) => publisher.publish(input, scope));
			const second = await root.run((scope) => publisher.publish(nextPublication(input, first), scope));
			gate.binding = { ...second.successorBinding, generation: newGeneration(), selectedVersion: first.version.ref };
			const originalBinding = structuredClone(gate.binding);
			const third = {
				...nextPublication(input, second),
				origin: { ...input.origin, bindingGeneration: gate.binding.generation },
				request: {
					...input.request,
					expectedBindingGeneration: gate.binding.generation,
					base_version: second.version.ref.version,
				},
			};
			const owned = ownPublication(third, root.identity.storageId, root.modelLimits);
			await root.run((scope) =>
				new VersionAllocations(root).allocate(
					originalBinding.artefactId,
					{ ...owned.operation, operationId: newOperationId() },
					scope,
				),
			);
			const recordIo: AtomicFileIo = {
				...nodeAtomicFileIo,
				rename: async (source, destination) => {
					await nodeAtomicFileIo.rename(source, destination);
					throw new Error("Interrupted after initial reservation");
				},
			};
			await expect(
				root.run((scope) => new Publications(root, gate, { recordIo }).publish(third, scope)),
			).rejects.toBeInstanceOf(AtomicFileError);
			const path = root.operationPaths(owned.operation).record;
			const raw: unknown = JSON.parse(await readFile(path, "utf8"));
			const reserved = decodePublicationRecord(raw, owned.operation, root.modelLimits);
			const expected = {
				schemaVersion: 1,
				kind: "publish",
				operation: owned.operation,
				base_version: second.version.ref.version,
				requestDigest: owned.requestDigest,
				origin: third.origin,
				binding: originalBinding,
				state: "reserved",
				result: {
					version: { ...reserved.result.version, ref: { artefactId: originalBinding.artefactId, version: 4 } },
					successorBinding: {
						...originalBinding,
						generation: reserved.result.successorBinding.generation,
						selectedVersion: { artefactId: originalBinding.artefactId, version: 4 },
					},
				},
			};
			expect(raw).toStrictEqual(expected);
			expect(reserved).toStrictEqual(expected);
			await expect(root.run((scope) => publisher.publish(third, scope))).resolves.toStrictEqual(reserved.result);
			const completed: unknown = JSON.parse(await readFile(path, "utf8"));
			expect(completed).toStrictEqual({ ...expected, state: "committed" });
		});
	});

	it("never rebases the original admission of an interrupted publication onto a new leaf", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const pending = root.run((scope) =>
				new Publications(root, gate, { manifestIo: stagedIo(entered.resolve, release.promise) }).publish(input, scope),
			);
			void Promise.allSettled([pending]);
			await entered.promise;
			gate.anchor = "next-leaf";
			release.resolve();
			await expect(pending).rejects.toBeInstanceOf(AtomicFileError);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const path = root.operationPaths(owned.operation).record;
			const before = await readFile(path, "utf8");
			const retry = {
				...input,
				origin: { ...input.origin, anchorEntryId: gate.anchor },
				initialArtefact: { ...input.initialArtefact, title: "Different later metadata" },
			};
			await expect(root.run((scope) => new Publications(root, gate).publish(retry, scope))).rejects.toStrictEqual(
				new PublicationConflictError("generation"),
			);
			await expect(readFile(path, "utf8")).resolves.toStrictEqual(before);
			const record = decodePublicationRecord(JSON.parse(before), owned.operation, root.modelLimits);
			await expect(
				root.run(() =>
					readAtomicText(root.artefactPaths(record.binding.artefactId).directory, "manifest.json", 1_048_576),
				),
			).resolves.toStrictEqual({ status: "missing" });
			expect(gate.consumed).toStrictEqual([]);
		});
	});

	it("replays the original public request after actual authority and leaf advance without an old internal snapshot", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate);
			const result = await root.run((scope) => publisher.publish(input, scope));
			gate.anchor = "next-leaf";
			const { initialArtefact: _metadata, ...withoutInitialMetadata } = input;
			const retry = {
				...withoutInitialMetadata,
				origin: { ...input.origin, anchorEntryId: gate.anchor, bindingGeneration: gate.binding.generation },
			};
			await expect(root.run((scope) => publisher.publish(retry, scope))).resolves.toStrictEqual(result);
			expect({ binding: gate.binding, consumed: gate.consumed }).toStrictEqual({
				binding: result.successorBinding,
				consumed: [{ origin: input.origin, result }],
			});
		});
	});
});
