import assert from "node:assert/strict";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { PublicationFailedError, publicationFailureOutcome } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { BindingOperationReads, BindingOperationUncommittedError } from "../../src/service/binding-operation-reads.ts";
import { errorCause, ForeignRuntimeAdmissionError, LeaseClosedError } from "../../src/storage/errors.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createEvidence, draftTree } from "../storage/binding-create-fixtures.ts";
import { PublicationProtocol } from "../storage/publication-fixtures.ts";
import { removePublication, seedReferenceVersion, withReferenceStore } from "../storage/retained-reference-fixtures.ts";
import {
	committedOperation,
	damageRecord,
	dirtyDraft,
	inspectionHandoffLocks,
	interruptedDraftReservation,
	interruptedOperation,
	replaceOperation,
	mutateFacts,
	pausedInspectionLocks,
	reserveOperation,
	scopeFaults,
	storageCause,
	storedRecord,
} from "./binding-operation-read-fixtures.ts";

const scenarios = ["create", "reference", "copy", "private-copy", "checkout", "publish", "draft-publish"] as const;
const nullValue: unknown = JSON.parse("null");
const recordFaults = [
	{ fault: "corrupt", scenario: "publish" },
	{ fault: "corrupt", scenario: "draft-publish" },
	{ fault: "corrupt", scenario: "create" },
	{ fault: "invalid-request", scenario: "create" },
	{ fault: "wrong-path", scenario: "create" },
	{ fault: "substituted-scope", scenario: "create" },
] as const;

describe("committed binding operation reads", () => {
	it("retains supplied readers with independent fault controls and leaves the default reader unaffected", async () => {
		await withReferenceStore(async (root) => {
			const { publications, expected } = await committedOperation(root, "create");
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			const primary = new Error("Instance-local operation read failure");
			const calls: string[] = [];
			const controlled = new BindingOperationReads(root, publications, undefined, {
				readBatch: () => {
					calls.push("controlled");
					return Promise.reject(primary);
				},
			});
			const other = new BindingOperationReads(root, publications, undefined, {
				readBatch: (operations, scope) => {
					calls.push("other");
					return namespace.readBatch(operations, scope);
				},
			});
			const native = new BindingOperationReads(root, publications);
			const input = { operation: expected.operation, kind: expected.kind };
			await expect(root.run((scope) => controlled.read(input, scope))).rejects.toBe(primary);
			await expect(root.run((scope) => other.read(input, scope))).resolves.toStrictEqual(expected);
			await expect(root.run((scope) => native.read(input, scope))).resolves.toStrictEqual(expected);
			await expect(root.run((scope) => controlled.read(input, scope))).rejects.toBe(primary);
			expect(calls).toStrictEqual(["controlled", "other", "controlled"]);
		});
	});

	it.each([{ recordBytes: 0 }, { recordBytes: Number.NaN }, { recordBytes: Number.MAX_SAFE_INTEGER }])(
		"validates limits %j even with a supplied reader",
		async (limits) => {
			await withReferenceStore((root) => {
				const publications = new Publications(root, new PublicationProtocol());
				const calls: OperationKey[] = [];
				const reader = {
					readBatch: (operations: readonly OperationKey[]) => {
						calls.push(...operations);
						return Promise.reject(new Error("Unexpected operation read with invalid limits"));
					},
				};
				expect(() => new BindingOperationReads(root, publications, limits, reader)).toThrow(
					new InputValidationError("Invalid publication operation limits"),
				);
				expect(calls).toStrictEqual([]);
				return Promise.resolve();
			});
		},
	);

	it.each(scenarios)("returns only detached %s binding control facts without branch consumption", async (scenario) => {
		await withReferenceStore(async (root) => {
			const { publications, expected, consumed } = await committedOperation(root, scenario);
			const reader = new BindingOperationReads(root, publications);
			const input = { operation: expected.operation, kind: expected.kind };
			const before = structuredClone(consumed);
			const receipt = createEvidence(root, expected.operation);
			const facts = await root.run((scope) => reader.read(input, scope));
			expect(facts).toStrictEqual(expected);
			mutateFacts(facts);
			await expect(root.run((scope) => reader.read(input, scope))).resolves.toStrictEqual(expected);
			expect({
				consumed,
				receipt: createEvidence(root, expected.operation),
			}).toStrictEqual({ consumed: before, receipt });
		});
	});

	it.each(scenarios)("does not reopen or repair %s drafts or read authored version files", async (scenario) => {
		await withReferenceStore(async (root) => {
			const { publications, expected } = await committedOperation(root, scenario);
			await dirtyDraft(expected.successorBinding);
			const before = await draftTree(root.paths.drafts);
			await rm(root.artefactPaths(expected.successorBinding.artefactId).versions, { recursive: true, force: true });
			const reader = new BindingOperationReads(root, publications);
			await expect(
				root.run((scope) => reader.read({ operation: expected.operation, kind: expected.kind }, scope)),
			).resolves.toStrictEqual(expected);
			await expect(draftTree(root.paths.drafts)).resolves.toStrictEqual(before);
		});
	});

	it.each(scenarios)("does not treat a reserved %s allocation as commitment", async (scenario) => {
		await withReferenceStore(async (root) => {
			const { publications, expected } = await committedOperation(root, scenario);
			await reserveOperation(root, expected);
			const reader = new BindingOperationReads(root, publications);
			await expect(
				root.run((scope) => reader.read({ operation: expected.operation, kind: expected.kind }, scope)),
			).rejects.toStrictEqual(new BindingOperationUncommittedError("pending"));
		});
	});

	it("reads the selected publication without reopening the authored files or using the operation inspector", async () => {
		await withReferenceStore(async (root) => {
			const { operation, version } = await seedReferenceVersion(root);
			const record = await storedRecord(root, operation);
			assert.ok(record.kind === "publish");
			expect(record.state).toBe("committed");
			const before = createEvidence(root, operation);
			await rm(root.artefactPaths(version.ref.artefactId).versions, { recursive: true });
			const reader = new BindingOperationReads(root, {
				operation: () => Promise.reject(new Error("Unexpected inspection")),
			});
			const selection = { bindingId: record.binding.id, signal: new AbortController().signal };
			await expect(
				root.run((scope) => reader.read({ operation, kind: "publish" }, scope, selection)),
			).resolves.toStrictEqual({
				kind: "publish",
				operation,
				origin: record.origin,
				requestDigest: record.requestDigest,
				successorBinding: record.result.successorBinding,
				expectedBindingGeneration: record.binding.generation,
			});
			expect(createEvidence(root, operation)).toStrictEqual(before);
		});
	});

	it("rejects a mismatched receipt for the selected version", async () => {
		await withReferenceStore(async (root) => {
			const { operation } = await seedReferenceVersion(root);
			const record = await storedRecord(root, operation);
			assert.ok(record.kind === "publish");
			const reader = new BindingOperationReads(root, new Publications(root, new PublicationProtocol()), undefined, {
				readBatch: () => Promise.resolve([{ ...record, requestDigest: "d".repeat(64) }]),
			});
			const selection = { bindingId: record.binding.id, signal: new AbortController().signal };
			await expect(
				root.run((scope) => reader.read({ operation, kind: "publish" }, scope, selection)),
			).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it.each(["selected", "all"] as const)("rejects a missing previous version when reading %s bindings", async (mode) => {
		await withReferenceStore(async (root) => {
			const first = await seedReferenceVersion(root);
			const { operation } = await seedReferenceVersion(root, "second");
			const record = await storedRecord(root, operation);
			assert.ok(record.kind === "publish");
			removePublication(root, first.version.ref);
			const reader = new BindingOperationReads(root, new Publications(root, new PublicationProtocol()));
			const selection = { bindingId: record.binding.id, signal: new AbortController().signal };
			const input = { operation, kind: "publish" };
			const read = {
				selected: () => root.run((scope) => reader.read(input, scope, selection)),
				all: () => root.run((scope) => reader.read(input, scope)),
			};
			await expect(read[mode]()).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it("rejects a real draft-reserved publication without collecting or committing it", async () => {
		await withReferenceStore(async (root) => {
			const { gate, owned, publications, pending } = await interruptedDraftReservation(root);
			await expect(pending).rejects.toBeInstanceOf(Error);
			const record = await storedRecord(root, owned.operation);
			expect(record.state).toBe("draft-reserved");
			const before = createEvidence(root, owned.operation);
			const reader = new BindingOperationReads(root, publications);
			await expect(
				root.run((scope) => reader.read({ operation: owned.operation, kind: "publish" }, scope)),
			).rejects.toStrictEqual(new BindingOperationUncommittedError("pending"));
			expect({ receipt: createEvidence(root, owned.operation), consumed: gate.consumed }).toStrictEqual({
				receipt: before,
				consumed: [],
			});
		});
	});

	it("reads a publication that committed after the initial namespace inspection", async () => {
		await withReferenceStore(async (root) => {
			const { expected } = await committedOperation(root, "publish");
			const original = await storedRecord(root, expected.operation);
			await reserveOperation(root, expected);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const readingRoot = await StoreRoot.open(root.path, {
				locks: inspectionHandoffLocks(root, entered.resolve, release.promise),
			});
			try {
				const gate = new PublicationProtocol();
				gate.active = false;
				const reader = new BindingOperationReads(readingRoot, new Publications(readingRoot, gate));
				const pending = readingRoot.run((scope) =>
					reader.read({ operation: expected.operation, kind: "publish" }, scope),
				);
				void Promise.allSettled([pending]);
				await entered.promise;
				const writer = await root.locks.acquire(join(root.paths.locks, "operations.lock"));
				try {
					await writer.run(() =>
						Promise.try(() => {
							replaceOperation(root, expected.operation, original);
						}),
					);
				} finally {
					await writer.close();
				}
				release.resolve();
				await expect(pending).resolves.toStrictEqual(expected);
				expect(gate.consumed).toStrictEqual([]);
			} finally {
				release.resolve();
				await readingRoot.close();
			}
		});
	});

	it.each(["create", "publish"] as const)("rejects a real interrupted %s reservation", async (kind) => {
		await withReferenceStore(async (root) => {
			const { publications, pending, operation, gate } = interruptedOperation(root, kind);
			await expect(pending).rejects.toBeInstanceOf(Error);
			const reader = new BindingOperationReads(root, publications);
			await expect(root.run((scope) => reader.read({ operation, kind }, scope))).rejects.toStrictEqual(
				new BindingOperationUncommittedError("pending"),
			);
			expect(gate.consumed).toStrictEqual([]);
		});
	});

	it.each(["publish", "draft-publish"] as const)(
		"preserves a typed terminal %s failure as the uncommitted cause",
		async (scenario) => {
			await withReferenceStore(async (root) => {
				const { publications, expected } = await committedOperation(root, scenario);
				const record = await storedRecord(root, expected.operation);

				const failure = publicationFailureOutcome(expected.operation, "source_changed");
				replaceOperation(root, expected.operation, { ...record, state: "failed", failure, registry: undefined });
				const reader = new BindingOperationReads(root, publications);
				await expect(
					root.run((scope) => reader.read({ operation: expected.operation, kind: "publish" }, scope)),
				).rejects.toStrictEqual(new BindingOperationUncommittedError("failed", new PublicationFailedError(failure)));
			});
		},
	);

	it.each(recordFaults)("rejects $fault storage evidence with its typed cause", async ({ fault, scenario }) => {
		await withReferenceStore(async (root) => {
			const { publications, expected } = await committedOperation(root, scenario);
			await damageRecord(root, expected, fault);
			const reader = new BindingOperationReads(root, publications);
			const error = await root
				.run((scope) => reader.read({ operation: expected.operation, kind: expected.kind }, scope))
				.catch(errorCause);
			expect(storageCause(error)).toBeInstanceOf(StorageRecordError);
		});
	});

	it.each(scopeFaults)("validates exact $name input scope", async (fault) => {
		await withReferenceStore(async (root) => {
			const { publications, expected } = await committedOperation(root, "create");
			const input = { operation: { ...expected.operation, ...fault.operation }, kind: expected.kind, ...fault.fields };
			const reader = new BindingOperationReads(root, publications);
			await expect(root.run((scope) => reader.read(input, scope))).rejects.toBeInstanceOf(fault.failure);
		});
	});

	it("owns input before admission and rejects foreign or closed runtime admissions", async () => {
		await withReferenceStore(async (root) => {
			const { publications, expected } = await committedOperation(root, "create");
			const reader = new BindingOperationReads(root, publications);
			const input = { operation: { ...expected.operation }, kind: expected.kind };
			const result = await root.run((scope) => {
				const pending = reader.read(input, scope);
				input.operation.sessionId = "changed";
				input.kind = "publish";
				return pending;
			});
			expect(result).toStrictEqual(expected);
			const other = await StoreRoot.open(root.path);
			try {
				await expect(
					other.run((scope) => reader.read({ operation: expected.operation, kind: expected.kind }, scope)),
				).rejects.toBeInstanceOf(ForeignRuntimeAdmissionError);
			} finally {
				await other.close();
			}
			await root.close();
			await expect(
				root.run((scope) => reader.read({ operation: expected.operation, kind: expected.kind }, scope)),
			).rejects.toBeInstanceOf(LeaseClosedError);
		});
	});

	it.each(["create", "publish"] as const)(
		"drains detached %s inspection before releasing the runtime lease",
		async (scenario) => {
			await withReferenceStore(async (root) => {
				const { expected } = await committedOperation(root, scenario);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const readingRoot = await StoreRoot.open(root.path, {
					locks: pausedInspectionLocks(root, entered.resolve, release.promise),
				});
				try {
					const gate = new PublicationProtocol();
					gate.active = false;
					const reader = new BindingOperationReads(readingRoot, new Publications(readingRoot, gate));
					const pending = readingRoot.run((scope) => {
						void reader.read({ operation: expected.operation, kind: expected.kind }, scope);
						return Promise.resolve("callback returned");
					});
					void Promise.allSettled([pending]);
					await entered.promise;
					let closed = false;
					const closing = readingRoot.close().finally(() => {
						closed = true;
					});
					await expect(readingRoot.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
					const leasePath = join(readingRoot.paths.leases, `runtime-${readingRoot.leaseId}.lock`);
					expect({ closed, lease: await root.locks.probe(leasePath) }).toStrictEqual({ closed: false, lease: "held" });
					release.resolve();
					await expect(pending).resolves.toBe("callback returned");
					await closing;
					await expect(root.locks.probe(leasePath)).resolves.toBe("free");
					expect(gate.consumed).toStrictEqual([]);
				} finally {
					release.resolve();
					await readingRoot.close();
				}
			});
		},
	);

	it("reads the original session's facts in another runtime without activating its publication gate", async () => {
		await withReferenceStore(async (root) => {
			const { expected } = await committedOperation(root, "publish");
			const other = await StoreRoot.open(root.path);
			try {
				const gate = new PublicationProtocol();
				gate.anchor = "unrelated-session-anchor";
				const before = structuredClone(gate.binding);
				const reader = new BindingOperationReads(other, new Publications(other, gate));
				await expect(
					other.run((scope) => reader.read({ operation: expected.operation, kind: "publish" }, scope)),
				).resolves.toStrictEqual(expected);
				expect({ binding: gate.binding, consumed: gate.consumed }).toStrictEqual({ binding: before, consumed: [] });
			} finally {
				await other.close();
			}
		});
	});

	it("preserves a native input inspection error as the validation cause", async () => {
		await withReferenceStore(async (root) => {
			const reader = new BindingOperationReads(root, new Publications(root, new PublicationProtocol()));
			const cause = new Error("Input inspection unavailable");
			const input = new Proxy(
				{},
				{
					getPrototypeOf() {
						throw cause;
					},
				},
			);
			await expect(root.run((scope) => reader.read(input, scope))).rejects.toStrictEqual(
				new InputValidationError("Unable to validate input.", { cause }),
			);
		});
	});

	it.each([nullValue, undefined, [], 42, "operation"])("rejects non-record input %s", async (input) => {
		await withReferenceStore(async (root) => {
			const reader = new BindingOperationReads(root, new Publications(root, new PublicationProtocol()));
			await expect(root.run((scope) => reader.read(input, scope))).rejects.toBeInstanceOf(InputValidationError);
		});
	});

	it("preserves an accessor input error without invoking it or writing storage", async () => {
		await withReferenceStore(async (root) => {
			const publications = new Publications(root, new PublicationProtocol());
			const reader = new BindingOperationReads(root, publications);
			const before = await readdir(root.path, { recursive: true });
			const input = {
				get operation(): never {
					throw new Error("Must not run");
				},
				kind: "create",
			};
			await expect(root.run((scope) => reader.read(input, scope))).rejects.toBeInstanceOf(InputValidationError);
			await expect(readdir(root.path, { recursive: true })).resolves.toStrictEqual(before);
		});
	});
});
