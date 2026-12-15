import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { BindingSnapshot } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { decodePublicationRecord, ownPublication, PublicationConflictError } from "../../src/domain/publication.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { CaptureEvidenceError, SealedCaptures } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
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

function teardownLocks(root: StoreRoot, target: string, phase: string) {
	const state = { committed: false, injected: false };
	const eligible = () => state.committed && !state.injected;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== target) {
				return lock;
			}

			return {
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (phase === "post-check" && eligible()) {
							state.injected = true;
							await rename(path, `${path}.previous`);
							await writeFile(path, "", { mode: 0o600 });
						}
						return result;
					}, signal),
				close: async () => {
					await lock.close();
					if (phase === "close" && eligible()) {
						state.injected = true;
						throw new Error("Native lock closed before injected failure");
					}
				},
			};
		},
	};
	return { locks, state };
}

async function interruptReservation(root: StoreRoot, attempt: () => Promise<unknown>) {
	const failure = new Error("Reservation persisted before interruption");
	const restore = observePublications(root, {
		afterReserve: () => {
			throw failure;
		},
	});
	try {
		await expect(attempt()).rejects.toBe(failure);
	} finally {
		restore();
	}
}

describe("publication review regressions", () => {
	it.each([
		["namespace", "close"],
		["operation", "close"],
		["namespace", "post-check"],
		["operation", "post-check"],
	] as const)("returns the actual commit through %s lock %s failure and root child drainage", async (target, phase) => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const targets = {
				namespace: join(root.paths.locks, "operations.lock"),
				operation: root.operationPaths(operation).lock,
			};
			const { locks, state } = teardownLocks(root, targets[target], phase);
			const admitted = await StoreRoot.open(root.path, { locks });
			try {
				observePublications(admitted, {
					afterCommit: () => {
						state.committed = true;
					},
				});
				const result = await admitted.run((scope) =>
					new Publications(admitted, new PublicationProtocol()).publish(input, scope),
				);
				const raw = new CatalogueReceipt(admitted, operation).read();
				const stored = decodePublicationRecord(raw, operation, admitted.modelLimits);
				expect({ state, result, status: stored.state }).toStrictEqual({
					state: { committed: true, injected: true },
					result: stored.result,
					status: "committed",
				});
			} finally {
				await admitted.close();
			}
		});
	});

	it.each(["branch", "runtime", "generation", "routing"])(
		"does not consume changed %s authority while recovering a lost commit acknowledgement",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const replacement = replacementAuthority(gate, kind);
				const publisher = new Publications(root, gate);
				observePublications(root, {
					afterCommit: () => {
						queueMicrotask(() => {
							Object.assign(gate, replacement);
						});
						throw new Error("Lost commit acknowledgement");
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
		"does not consume %s authority invalidated synchronously after SQLite commits",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const replacement = replacementAuthority(gate, kind);
				const publisher = new Publications(root, gate);
				observePublications(root, {
					afterCommit: () => {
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
			await interruptReservation(root, () =>
				root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope)),
			);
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
			const replacement = replacementAuthority(gate, "routing");
			observePublications(root, {
				beforeCommit: () => {
					Object.assign(gate, replacement);
				},
			});
			const publisher = new Publications(root, gate);
			await expect(root.run((scope) => publisher.publish(input, scope))).rejects.toStrictEqual(
				new PublicationConflictError("generation"),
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
			const stale = { ...third, operationId: newOperationId(), request: { ...third.request, base_version: 1 } };
			await expect(root.run((scope) => publisher.publish(stale, scope))).rejects.toStrictEqual(
				new PublicationConflictError("head"),
			);
			await interruptReservation(root, () => root.run((scope) => publisher.publish(third, scope)));
			const receipt = new CatalogueReceipt(root, owned.operation);
			const raw = receipt.read();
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
			const completed = receipt.read();
			expect(completed).toStrictEqual({ ...expected, state: "committed" });
		});
	});

	it("never rebases the original admission of an interrupted publication onto a new leaf", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			observePublications(root, {
				beforeCommit: () => {
					gate.anchor = "next-leaf";
				},
			});
			await expect(root.run((scope) => new Publications(root, gate).publish(input, scope))).rejects.toStrictEqual(
				new PublicationConflictError("generation"),
			);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const receipt = new CatalogueReceipt(root, owned.operation);
			const before = receipt.text();
			const retry = {
				...input,
				origin: { ...input.origin, anchorEntryId: gate.anchor },
				initialArtefact: { ...input.initialArtefact, title: "Different later metadata" },
			};
			await expect(root.run((scope) => new Publications(root, gate).publish(retry, scope))).rejects.toStrictEqual(
				new PublicationConflictError("generation"),
			);
			expect(receipt.text()).toBe(before);
			await expect(
				root.run((scope) => root.publications(scope).head(gate.binding.artefactId)),
			).resolves.toBeUndefined();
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
