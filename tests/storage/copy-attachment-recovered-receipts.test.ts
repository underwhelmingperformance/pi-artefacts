import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { CommittedBinding, CreateOrigin } from "../../src/domain/binding-create.ts";
import { decodeCopyAttachmentRecord, ownCopyAttachment } from "../../src/domain/copy-attachment.ts";
import type { CopyAttachmentRecord } from "../../src/domain/copy-attachment.ts";
import { UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { replaceAtomicText } from "../../src/storage/atomic-file.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { copyGate, copyInput, copyRecord, rejectNamespaceLocks } from "./copy-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

type LaterFault = "postcheck" | "close";
type Invocation = "awaited" | "detached";
type Method = "attach" | "attachRecord";
type CommittedOutput = CommittedBinding | CopyAttachmentRecord;
function committedOutput(record: CopyAttachmentRecord, method: Method): CommittedOutput {
	return method === "attachRecord" ? record : record.result;
}

function firstNativeReadFault(root: StoreRoot, path: string) {
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
	const read = namespace.read.bind(namespace);
	const spy = vi.spyOn(PublicationNamespace.prototype, "read");
	const observed: { failure?: unknown } = {};
	const unavailable = `${path}.initial-read`;
	spy.mockImplementationOnce(async (operation) => {
		await rename(path, unavailable);
		await mkdir(path, { mode: 0o700 });
		try {
			return await read(operation);
		} catch (error) {
			observed.failure = error;
			throw error;
		} finally {
			await rm(path, { recursive: true });
			await rename(unavailable, path);
		}
	});
	return { spy, observed };
}

function laterNativeFailure(root: StoreRoot, recordPath: string, fault: LaterFault) {
	const closing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const namespacePath = join(root.paths.locks, "operations.lock");
	const unavailable = `${recordPath}.later-read`;
	const closeFailure = new Error("Native namespace lock closed before reporting failure");
	const observed = { acquisitions: 0, closes: 0, heldPath: namespacePath, inodeChanged: false };
	const makeRecordUnavailable = async (): Promise<void> => {
		await rename(recordPath, unavailable);
		await mkdir(recordPath, { mode: 0o700 });
	};
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== namespacePath) {
				return lock;
			}
			observed.acquisitions += 1;
			const acquisition = observed.acquisitions;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (fault === "postcheck") {
							if (acquisition === 1) {
								await makeRecordUnavailable();
							}
							const before = await lstat(path);
							const heldPath = `${path}.held-${acquisition}`;
							await rename(path, heldPath);
							await writeFile(path, "", { mode: 0o600, flag: "wx" });
							const after = await lstat(path);
							observed.heldPath = heldPath;
							observed.inodeChanged = before.ino !== after.ino;
						}
						return result;
					}, signal),
				close: async () => {
					if (fault === "close" && acquisition === 1) {
						await makeRecordUnavailable();
					}
					closing.resolve();
					await release.promise;
					await lock.close();
					observed.closes += 1;
					if (fault === "close") {
						throw closeFailure;
					}
				},
			};
		},
	};
	return { locks, observed, closing: closing.promise, release: release.resolve, unavailable };
}

async function observeSettlement(pending: Promise<unknown>, settled: () => void): Promise<void> {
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
	method: Method = "attach",
) {
	const observed: { receipt?: Promise<CommittedOutput>; receiptSettled: boolean; admissionSettled: boolean } = {
		receiptSettled: false,
		admissionSettled: false,
	};
	const admission = root.run<CommittedOutput | string>((scope) => {
		observed.receipt = attachments[method](input, scope);
		void Promise.allSettled([
			observeSettlement(observed.receipt, () => {
				observed.receiptSettled = true;
			}),
		]);
		if (mode === "awaited") {
			return observed.receipt;
		}
		return Promise.resolve("callback returned");
	});
	void Promise.allSettled([
		observeSettlement(admission, () => {
			observed.admissionSettled = true;
		}),
	]);
	return {
		admission,
		observed,
		get receipt(): Promise<CommittedOutput> {
			if (!observed.receipt) {
				throw new Error("COPY invocation has not started");
			}
			return observed.receipt;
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

async function previousRecoveryFailure(
	root: StoreRoot,
	input: ReturnType<typeof copyInput>,
	path: string,
): Promise<AggregateError> {
	const unavailable = `${path}.previous-error`;
	await rename(path, unavailable);
	await mkdir(path, { mode: 0o700 });
	try {
		await root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope));
	} catch (error) {
		if (error instanceof AggregateError) {
			return error;
		}
		throw errorCause(error);
	} finally {
		await rm(path, { recursive: true });
		await rename(unavailable, path);
	}
	throw new Error("Expected a genuine prior COPY recovery failure");
}

async function priorErrorOutcome(pending: Promise<unknown>, previous: Readonly<Error>) {
	const result = await outcome(pending);
	if ("value" in result) {
		return result;
	}
	const { failure } = result;
	if (!(failure instanceof AggregateError)) {
		return { status: "rejected", failure };
	}
	const errors: readonly unknown[] = failure.errors;
	return {
		status: "rejected",
		primaryIsPrevious: failure.cause === previous,
		firstErrorIsPrevious: errors[0] === previous,
		lookupFailure: errors[1],
		reusedPrevious: failure === previous,
	};
}

describe("copy attachment known recovery receipts", () => {
	it.each([
		{ record: "available", mode: "awaited" },
		{ record: "available", mode: "detached" },
		{ record: "unavailable", mode: "awaited" },
		{ record: "unavailable", mode: "detached" },
	] as const)(
		"performs this invocation's owned lookup for a prior recovery error with $record record and $mode work",
		async ({ record, mode }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = copyInput(source.version.ref, "consumer");
				await root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope));
				const original = await copyRecord(root, input);
				const path = root.operationPaths(original.operation).record;
				const previous = await previousRecoveryFailure(root, input, path);
				const unavailable = `${path}.current-error`;
				const changes = {
					available: () => Promise.resolve(),
					unavailable: async () => {
						await rename(path, unavailable);
						await mkdir(path, { mode: 0o700 });
					},
				};
				const restore = {
					available: () => Promise.resolve(),
					unavailable: async () => {
						await rm(path, { recursive: true });
						await rename(unavailable, path);
					},
				};
				await changes[record]();
				const admitted = await StoreRoot.open(root.path, { locks: rejectNamespaceLocks(root, previous) });
				const read = vi.spyOn(PublicationNamespace.prototype, "read");
				const gate = copyGate();
				const invocation = invoke(admitted, new CopyAttachments(admitted, gate), input, mode);
				try {
					const result = await priorErrorOutcome(invocation.admission, previous);
					const { receiptSettled } = invocation.observed;
					const receipt = await priorErrorOutcome(invocation.receipt, previous);
					const values = { awaited: original.result, detached: "callback returned" };
					const expectedFailure = {
						status: "rejected",
						primaryIsPrevious: true,
						firstErrorIsPrevious: true,
						lookupFailure: new UnsafeStoreEntryError(path),
						reusedPrevious: false,
					};
					const expected = {
						available: {
							result: { status: "fulfilled", value: values[mode] },
							receipt: { status: "fulfilled", value: original.result },
							consumed: [{ origin: original.origin, result: original.result }],
						},
						unavailable: { result: expectedFailure, receipt: expectedFailure, consumed: [] },
					};
					expect({ result, receipt, consumed: gate.consumed }).toStrictEqual(expected[record]);
					expect({ reads: read.mock.calls.length, receiptSettled, previousCause: previous.cause }).toStrictEqual({
						reads: 1,
						receiptSettled: true,
						previousCause: new UnsafeStoreEntryError(path),
					});
				} finally {
					await Promise.allSettled([invocation.admission]);
					read.mockRestore();
					await admitted.close();
					await restore[record]();
				}
			});
		},
	);

	it.each(
		(
			[
				{ fault: "postcheck", mode: "awaited" },
				{ fault: "postcheck", mode: "detached" },
				{ fault: "close", mode: "awaited" },
				{ fault: "close", mode: "detached" },
			] as const
		).flatMap((entry) =>
			(["attach", "attachRecord"] as const).map((method) => ({ fault: entry.fault, mode: entry.mode, method })),
		),
	)(
		"preserves verified recovery through later $fault failure while draining $mode $method work",
		async ({ fault, mode, method }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = copyInput(source.version.ref, "consumer");
				const other = { ...input, operationId: newOperationId() };
				await root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope));
				await root.run((scope) => new CopyAttachments(root, copyGate()).attach(other, scope));
				const original = await copyRecord(root, input);
				const otherRecord = await copyRecord(root, other);
				const replacement = decodeCopyAttachmentRecord({ ...original, result: otherRecord.result }, original.operation);
				const { operation } = ownCopyAttachment(input, root.identity.storageId);
				const recordPath = root.operationPaths(operation).record;
				const later = laterNativeFailure(root, recordPath, fault);
				const admitted = await StoreRoot.open(root.path, { locks: later.locks });
				const readFault = firstNativeReadFault(admitted, recordPath);
				const consumed: { readonly origin: CreateOrigin; readonly result: CommittedBinding }[] = [];
				const gate = copyGate();
				const attachments = new CopyAttachments(admitted, {
					validate: (origin) => gate.validate(origin),
					consume: (origin, result) => {
						consumed.push(structuredClone({ origin, result }));
					},
				});
				const invocation = invoke(admitted, attachments, input, mode, method);
				try {
					await later.closing;
					const recordInfo = await lstat(recordPath);
					expect({
						readFailure: readFault.observed.failure,
						reads: readFault.spy.mock.calls.length,
						consumed,
						recordUnavailable: recordInfo.isDirectory(),
						receiptSettled: invocation.observed.receiptSettled,
						admissionSettled: invocation.observed.admissionSettled,
						nativeLock: await root.locks.probe(later.observed.heldPath),
						closes: later.observed.closes,
					}).toStrictEqual({
						readFailure: new UnsafeStoreEntryError(recordPath),
						reads: 2,
						consumed: [{ origin: original.origin, result: original.result }],
						recordUnavailable: true,
						receiptSettled: false,
						admissionSettled: false,
						nativeLock: "held",
						closes: 0,
					});
					later.release();
					const result = await outcome(invocation.admission);
					const { receiptSettled } = invocation.observed;
					const receipt = await outcome(invocation.receipt);
					const committed = committedOutput(original, method);
					const values = { awaited: committed, detached: "callback returned" };
					const changedInode = { postcheck: true, close: false };
					expect({
						result,
						receipt,
						receiptSettled,
						reads: readFault.spy.mock.calls.length,
						consumed,
						closes: later.observed.closes,
						inodeChanged: later.observed.inodeChanged,
						nativeLock: await root.locks.probe(later.observed.heldPath),
					}).toStrictEqual({
						result: { status: "fulfilled", value: values[mode] },
						receipt: { status: "fulfilled", value: committed },
						receiptSettled: true,
						reads: 2,
						consumed: [{ origin: original.origin, result: original.result }],
						closes: 1,
						inodeChanged: changedInode[fault],
						nativeLock: "free",
					});
					await rm(recordPath, { recursive: true });
					await replaceAtomicText(root.paths.operations, basename(recordPath), JSON.stringify(replacement));
					await expect(
						admitted.run<CommittedOutput>((scope) => attachments[method](input, scope)),
					).resolves.toStrictEqual(committedOutput(replacement, method));
					expect({ reads: readFault.spy.mock.calls.length, consumed, closes: later.observed.closes }).toStrictEqual({
						reads: 3,
						consumed: [
							{ origin: original.origin, result: original.result },
							{ origin: replacement.origin, result: replacement.result },
						],
						closes: 2,
					});
				} finally {
					later.release();
					await Promise.allSettled([invocation.admission]);
					readFault.spy.mockRestore();
					await admitted.close();
				}
			});
		},
	);
});
