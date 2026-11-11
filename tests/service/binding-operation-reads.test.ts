import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { draftIdentifier } from "../../src/domain/draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodePublicationRecord,
	PublicationFailedError,
	publicationFailureOutcome,
} from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { BindingOperationReads, BindingOperationUncommittedError } from "../../src/service/binding-operation-reads.ts";
import { errorCause, ForeignRuntimeAdmissionError, LeaseClosedError } from "../../src/storage/errors.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { draftTree } from "../storage/binding-create-fixtures.ts";
import { PublicationProtocol } from "../storage/publication-fixtures.ts";
import { withReferenceStore } from "../storage/retained-reference-fixtures.ts";
import {
	committedOperation,
	damageRecord,
	dirtyDraft,
	inspectionHandoffLocks,
	interruptedDraftReservation,
	interruptedOperation,
	interruptedPublication,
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
	{ fault: "committed-without-manifest", scenario: "publish" },
	{ fault: "committed-without-manifest", scenario: "draft-publish" },
	{ fault: "corrupt", scenario: "create" },
	{ fault: "tombstoned", scenario: "create" },
	{ fault: "unknown-kind", scenario: "create" },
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
				read: () => {
					calls.push("controlled");
					return Promise.reject(primary);
				},
			});
			const other = new BindingOperationReads(root, publications, undefined, {
				read: (operation: OperationKey) => {
					calls.push("other");
					return namespace.read(operation);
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

	it.each([
		{ entries: 2, recordBytes: 1024 },
		{ entries: 4096, recordBytes: 0 },
		{ entries: Number.NaN, recordBytes: 1024 },
		{ entries: 4096, recordBytes: Number.MAX_SAFE_INTEGER },
	])("validates limits %j even with a supplied reader", async (limits) => {
		await withReferenceStore((root) => {
			const publications = new Publications(root, new PublicationProtocol());
			const calls: OperationKey[] = [];
			const reader = {
				read: (operation: OperationKey) => {
					calls.push(operation);
					return Promise.reject(new Error("Unexpected operation read with invalid limits"));
				},
			};
			expect(() => new BindingOperationReads(root, publications, limits, reader)).toThrow(
				new InputValidationError("Invalid publication operation limits"),
			);
			expect(calls).toStrictEqual([]);
			return Promise.resolve();
		});
	});

	it.each(scenarios)("returns only detached %s binding control facts without branch consumption", async (scenario) => {
		await withReferenceStore(async (root) => {
			const { publications, expected, consumed } = await committedOperation(root, scenario);
			const reader = new BindingOperationReads(root, publications);
			const input = { operation: expected.operation, kind: expected.kind };
			const before = structuredClone(consumed);
			const journal = await readFile(root.operationPaths(expected.operation).record, "utf8");
			const facts = await root.run((scope) => reader.read(input, scope));
			expect(facts).toStrictEqual(expected);
			mutateFacts(facts);
			await expect(root.run((scope) => reader.read(input, scope))).resolves.toStrictEqual(expected);
			expect({
				consumed,
				journal: await readFile(root.operationPaths(expected.operation).record, "utf8"),
			}).toStrictEqual({ consumed: before, journal });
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

	it.each(["reserved", "capturing"] as const)(
		"resolves manifest commitment with a %s publication journal",
		async (state) => {
			await withReferenceStore(async (root) => {
				const { publications, expected } = await interruptedPublication(root, state);
				const before = await readFile(root.operationPaths(expected.operation).record, "utf8");
				const reader = new BindingOperationReads(root, publications);
				await expect(
					root.run((scope) => reader.read({ operation: expected.operation, kind: "publish" }, scope)),
				).resolves.toStrictEqual(expected);
				await expect(readFile(root.operationPaths(expected.operation).record, "utf8")).resolves.toBe(before);
			});
		},
	);

	it.each(["files", "draft"] as const)(
		"resolves a captured %s publication before journal completion without mutating it",
		async (sourceKind) => {
			await withReferenceStore(async (root) => {
				const { publications, expected } = await interruptedPublication(root, "capturing", sourceKind);
				const path = root.operationPaths(expected.operation).record;
				const before = await readFile(path, "utf8");
				const reader = new BindingOperationReads(root, publications);
				await expect(
					root.run((scope) => reader.read({ operation: expected.operation, kind: "publish" }, scope)),
				).resolves.toStrictEqual(expected);
				await expect(readFile(path, "utf8")).resolves.toBe(before);
			});
		},
	);

	it("rejects a real draft-reserved publication without collecting or committing it", async () => {
		await withReferenceStore(async (root) => {
			const { gate, owned, publications, pending } = await interruptedDraftReservation(root);
			await expect(pending).rejects.toBeInstanceOf(Error);
			const record = await storedRecord(root, owned.operation);
			expect(record.state).toBe("draft-reserved");
			const path = root.operationPaths(owned.operation).record;
			const before = await readFile(path, "utf8");
			const reader = new BindingOperationReads(root, publications);
			await expect(
				root.run((scope) => reader.read({ operation: owned.operation, kind: "publish" }, scope)),
			).rejects.toStrictEqual(new BindingOperationUncommittedError("pending"));
			expect({ journal: await readFile(path, "utf8"), consumed: gate.consumed }).toStrictEqual({
				journal: before,
				consumed: [],
			});
		});
	});

	it("returns publication facts from one manifest-proven inspection after a journal lock handoff", async () => {
		await withReferenceStore(async (root) => {
			const { expected } = await committedOperation(root, "publish");
			const path = root.operationPaths(expected.operation).record;
			const original = await readFile(path, "utf8");
			const value: unknown = JSON.parse(original);
			const record = decodePublicationRecord(value, expected.operation, root.modelLimits);
			const generation = draftIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222");
			const substitute = decodePublicationRecord(
				{
					...record,
					origin: { ...record.origin, bindingGeneration: generation },
					binding: { ...record.binding, generation },
				},
				expected.operation,
				root.modelLimits,
			);
			await writeFile(path, JSON.stringify(substitute));
			await expect(storedRecord(root, expected.operation)).resolves.toStrictEqual(substitute);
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
					await writer.run(() => writeFile(path, original));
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
				await rm(root.artefactPaths(expected.successorBinding.artefactId).manifest);
				const failure = publicationFailureOutcome(expected.operation, "source_changed");
				await writeFile(
					root.operationPaths(expected.operation).record,
					JSON.stringify({ ...record, state: "failed", failure }),
				);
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
