import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { CommittedBinding, CreateOrigin } from "../../src/domain/binding-create.ts";
import {
	copyAttachmentOwner,
	decodeCopyAttachmentRecord,
	ownCopyAttachment,
} from "../../src/domain/copy-attachment.ts";
import type { CopyAttachmentRecord } from "../../src/domain/copy-attachment.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { observeAttachments, replaceAttachment, removeAttachment } from "./attachment-evidence.ts";
import { createEvidence, corruptCreateRecord } from "./binding-create-fixtures.ts";
import { copyGate, copyInput, copyRecord } from "./copy-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

type FactPoint = "replay" | "operation" | "namespace" | "commit";
type Invocation = "awaited" | "detached";
type ReturnMode = "attach" | "attachRecord";
type CommittedOutput = CommittedBinding | CopyAttachmentRecord;

function committedOutput(record: CopyAttachmentRecord, mode: ReturnMode): CommittedOutput {
	return mode === "attachRecord" ? { ...record, state: "committed" } : record.result;
}

async function observe(pending: Promise<unknown>, settled: () => void): Promise<void> {
	try {
		await pending;
	} finally {
		settled();
	}
}

function invoke(
	root: StoreRoot,
	attachments: CopyAttachments,
	input: unknown,
	mode: Invocation,
	returnMode: ReturnMode = "attach",
) {
	const state: { receipt?: Promise<CommittedOutput>; settled: boolean } = { settled: false };
	const admission = root.run<CommittedOutput | string>((scope) => {
		state.receipt = attachments[returnMode](input, scope);
		void Promise.allSettled([
			observe(state.receipt, () => {
				state.settled = true;
			}),
		]);
		return mode === "awaited" ? state.receipt : Promise.resolve("callback returned");
	});
	return {
		admission,
		state,
		get receipt(): Promise<CommittedOutput> {
			if (!state.receipt) {
				throw new Error("COPY invocation has not started");
			}
			return state.receipt;
		},
	};
}

async function outcome(pending: Promise<unknown>) {
	try {
		return { status: "fulfilled", value: await pending };
	} catch (error) {
		return { status: "rejected", failure: errorCause(error) };
	}
}

function firstFactBoundary(root: StoreRoot, input: ReturnType<typeof copyInput>, point: FactPoint) {
	const entered = Promise.withResolvers<void>();
	const start = Promise.withResolvers<void>();
	const closing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { operation } = ownCopyAttachment(input, root.identity.storageId);

	const namespacePath = join(root.paths.locks, "operations.lock");

	const closeFailure = new Error("Native lock released after first-known commit");
	const notificationFailure = new Error("Notification validation unavailable after commit");
	let namespaces = 0;
	let selected = false;
	const state = { heldPath: "", closes: 0, committed: false, notificationChecks: 0 };
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path === namespacePath) {
				namespaces += 1;
			}
			const matches = {
				replay: path === namespacePath && namespaces === 1,
				operation: path === root.operationPaths(operation).lock,
				namespace: path === namespacePath && namespaces === 2,
				commit: path === namespacePath && namespaces === 2,
			};
			if (selected || !matches[point]) {
				return lock;
			}
			selected = true;
			state.heldPath = path;
			entered.resolve();
			await start.promise;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					if (point !== "commit") {
						removeAttachment(root, operation);
					}
					closing.resolve();
					await release.promise;
					await lock.close();
					state.closes += 1;
					throw closeFailure;
				},
			};
		},
	};
	const gate = copyGate();
	const consumed: { readonly origin: CreateOrigin; readonly result: CommittedBinding }[] = [];
	return {
		locks,
		state,
		consumed,
		entered: entered.promise,
		start: start.resolve,
		closing: closing.promise,
		release: release.resolve,
		gate: {
			validate: (origin: CreateOrigin) => {
				if (point === "commit" && state.committed) {
					state.notificationChecks += 1;
					removeAttachment(root, operation);
					throw notificationFailure;
				}
				return gate.validate(origin);
			},
			consume: (origin: CreateOrigin, result: CommittedBinding) => {
				consumed.push(structuredClone({ origin, result }));
			},
		},
		afterCommit: () => {
			state.committed = true;
		},
	};
}

async function prepareFact(root: StoreRoot, input: ReturnType<typeof copyInput>, point: FactPoint): Promise<void> {
	if (point === "replay") {
		await root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope));
	}
}

async function progressAtBoundary(
	root: StoreRoot,
	input: ReturnType<typeof copyInput>,
	point: FactPoint,
): Promise<CopyAttachmentRecord> {
	const record = await copyRecord(root, input);
	if (point === "commit") {
		return record;
	}
	await root.run((scope) =>
		new Drafts(root).copyVersionReserved(
			{
				id: record.result.binding.draft.id,
				owner: copyAttachmentOwner(record),
				ref: record.request.ref,
			},
			scope,
		),
	);
	const committed = decodeCopyAttachmentRecord({ ...record, state: "committed" }, record.operation);
	replaceAttachment(root, record.operation, committed);
	return committed;
}

function failedInspectionClose(root: StoreRoot, original: CopyAttachmentRecord) {
	const closing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const closeFailure = new Error("Native close restored the record before reporting cleanup failure");
	const state: { inspectionFailure?: Error; closes: number } = { closes: 0 };
	const namespacePath = join(root.paths.locks, "operations.lock");
	const locks: KernelLockProvider = {
		probe: (lockPath) => root.locks.probe(lockPath),
		acquire: async (lockPath, options) => {
			const lock = await root.locks.acquire(lockPath, options);
			if (lockPath !== namespacePath) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						try {
							return await use(scope);
						} catch (error) {
							state.inspectionFailure = errorCause(error);
							throw errorCause(error);
						}
					}, signal),
				close: async () => {
					closing.resolve();
					await release.promise;
					await lock.close();
					state.closes += 1;
					replaceAttachment(root, original.operation, original);
					throw closeFailure;
				},
			};
		},
	};
	return { locks, state, closeFailure, closing: closing.promise, release: release.resolve, namespacePath };
}

async function failureFacts(
	pending: Promise<unknown>,
	inspection: Readonly<Error> | undefined,
	cleanup: Readonly<Error>,
) {
	const result = await outcome(pending);
	if (!("failure" in result) || !(result.failure instanceof AggregateError)) {
		return result;
	}
	const { failure } = result;
	const errors: readonly unknown[] = failure.errors;
	return {
		status: result.status,
		primary: failure.cause === inspection,
		inspection: errors[0] === inspection,
		cleanup: errors[1] === cleanup,
		count: errors.length,
	};
}

describe("copy attachment first committed facts", () => {
	it.each(
		(
			[
				{ point: "replay", mode: "awaited" },
				{ point: "replay", mode: "detached" },
				{ point: "operation", mode: "awaited" },
				{ point: "operation", mode: "detached" },
				{ point: "namespace", mode: "awaited" },
				{ point: "namespace", mode: "detached" },
				{ point: "commit", mode: "awaited" },
				{ point: "commit", mode: "detached" },
			] as const
		).flatMap((entry) =>
			(["attach", "attachRecord"] as const).map((returnMode) => ({ point: entry.point, mode: entry.mode, returnMode })),
		),
	)(
		"retains the first $point fact through native cleanup for $mode $returnMode work",
		async ({ point, mode, returnMode }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = copyInput(source.version.ref, "consumer");
				await prepareFact(root, input, point);
				const boundary = firstFactBoundary(root, input, point);
				const admitted = await StoreRoot.open(root.path, { locks: boundary.locks });
				const reads = vi.fn<() => void>();
				observeAttachments(admitted, { beforeRead: reads, afterCommit: boundary.afterCommit });
				const invocation = invoke(admitted, new CopyAttachments(admitted, boundary.gate), input, mode, returnMode);
				try {
					await boundary.entered;
					const original = await progressAtBoundary(root, input, point);
					boundary.start();
					await boundary.closing;

					expect({
						pending: !invocation.state.settled,
						closes: boundary.state.closes,
						unavailable: createEvidence(root, original.operation) === undefined,
						held: await root.locks.probe(boundary.state.heldPath),
					}).toStrictEqual({ pending: true, closes: 0, unavailable: true, held: "held" });
					reads.mockClear();
					boundary.release();
					const admission = await outcome(invocation.admission);
					expect(invocation.state.settled).toBe(true);
					const receipt = await outcome(invocation.receipt);
					const committed = committedOutput(original, returnMode);
					const values = { awaited: committed, detached: "callback returned" };
					const consumed = [{ origin: original.origin, result: original.result }];
					const notifications = {
						replay: consumed,
						operation: consumed,
						namespace: consumed,

						commit: [],
					};
					const notificationChecks = { replay: 0, operation: 0, namespace: 0, commit: 1 };
					expect({
						admission,
						receipt,
						reads: reads.mock.calls.length,
						closes: boundary.state.closes,
						consumed: boundary.consumed,
						notificationChecks: boundary.state.notificationChecks,
						lock: await root.locks.probe(boundary.state.heldPath),
					}).toStrictEqual({
						admission: { status: "fulfilled", value: values[mode] },
						receipt: { status: "fulfilled", value: committed },
						reads: 0,
						closes: 1,
						consumed: notifications[point],
						notificationChecks: notificationChecks[point],
						lock: "free",
					});
				} finally {
					boundary.start();
					boundary.release();
					await Promise.allSettled([invocation.admission]);

					await admitted.close();
				}
			});
		},
	);

	it.each(["awaited", "detached"] as const)(
		"preserves failed inspection and restoring native cleanup for %s work",
		async (mode) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = copyInput(source.version.ref);
				await root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope));
				const original = await copyRecord(root, input);
				corruptCreateRecord(root, original.operation);
				const fault = failedInspectionClose(root, original);
				const admitted = await StoreRoot.open(root.path, { locks: fault.locks });
				const reads = vi.fn<() => void>();
				observeAttachments(admitted, { beforeRead: reads });
				const gate = copyGate();
				const invocation = invoke(admitted, new CopyAttachments(admitted, gate), input, mode);
				try {
					await fault.closing;
					expect({
						pending: !invocation.state.settled,
						reads: reads.mock.calls.length,
						closes: fault.state.closes,
						held: await root.locks.probe(fault.namespacePath),
						failed: fault.state.inspectionFailure instanceof AggregateError,
					}).toStrictEqual({
						pending: true,
						reads: 2,
						closes: 0,
						held: "held",
						failed: true,
					});
					fault.release();
					const admission = await failureFacts(invocation.admission, fault.state.inspectionFailure, fault.closeFailure);
					expect(invocation.state.settled).toBe(true);
					const receipt = await failureFacts(invocation.receipt, fault.state.inspectionFailure, fault.closeFailure);
					const expected = { status: "rejected", primary: true, inspection: true, cleanup: true, count: 2 };
					expect({
						admission,
						receipt,
						reads: reads.mock.calls.length,
						consumed: gate.consumed,
						record: await copyRecord(root, input),
						closes: fault.state.closes,
						lock: await root.locks.probe(fault.namespacePath),
					}).toStrictEqual({
						admission: expected,
						receipt: expected,
						reads: 2,
						consumed: [],
						record: original,
						closes: 1,
						lock: "free",
					});
				} finally {
					fault.release();
					await Promise.allSettled([invocation.admission]);

					await admitted.close();
				}
			});
		},
	);
});
