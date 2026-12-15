/// <reference lib="esnext.error" />

import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { CommittedBinding } from "../../src/domain/binding-create.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { observeAttachments, replaceAttachment } from "./attachment-evidence.ts";
import { corruptCreateRecord } from "./binding-create-fixtures.ts";
import { copyGate, copyInput, copyRecord } from "./copy-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

type Cleanup = "ordinary" | "aggregate-getter" | "aggregate-prototype" | "native-prototype";
type CloseMode = "synchronous" | "asynchronous";

function cleanupFailure(kind: Cleanup) {
	const sentinel = new Error("Cleanup traversal must not replace the intended failures");
	const state = { traps: 0 };
	const error =
		kind === "native-prototype"
			? new Error("Native cleanup error")
			: new AggregateError([], "Native cleanup aggregate");
	if (kind === "aggregate-getter") {
		Object.defineProperty(error, "errors", {
			get: () => {
				state.traps += 1;
				throw sentinel;
			},
		});
	}
	if (kind === "aggregate-prototype" || kind === "native-prototype") {
		const prototype = kind === "aggregate-prototype" ? AggregateError.prototype : Error.prototype;
		Object.setPrototypeOf(
			error,
			new Proxy(prototype, {
				getPrototypeOf: () => {
					state.traps += 1;
					throw sentinel;
				},
			}),
		);
	}
	return { error, sentinel, state };
}

async function observe(pending: Promise<unknown>, settled: () => void): Promise<void> {
	try {
		await pending;
	} finally {
		settled();
	}
}

async function failureFacts(
	pending: Promise<unknown>,
	primary: Readonly<Error> | undefined,
	cleanup: Readonly<Error>,
	sentinel: Readonly<Error>,
) {
	try {
		return { status: "fulfilled", value: await pending };
	} catch (error) {
		if (!Error.isError(error)) {
			return { status: "non-native-rejection" };
		}
		if (error === sentinel) {
			return { status: "sentinel" };
		}
		try {
			if (!(error instanceof AggregateError)) {
				return { status: "non-aggregate-rejection" };
			}
			const members: readonly unknown[] = error.errors;
			return {
				status: "rejected",
				primary: error.cause === primary,
				first: members[0] === primary,
				cleanup: members[1] === cleanup,
				count: members.length,
			};
		} catch {
			return { status: "rejection-inspection-failed" };
		}
	}
}

function inspectionFacts(value: unknown) {
	if (!Error.isError(value) || !(value instanceof AggregateError)) {
		throw new Error("Expected genuine failed COPY inspection", { cause: value });
	}
	const members: readonly unknown[] = value.errors;
	return { cause: value.cause, members };
}

async function combinedNativeCleanup(root: StoreRoot, kind: Cleanup, closeMode: CloseMode, detached: boolean) {
	const source = await seedReferenceVersion(root);
	const input = copyInput(source.version.ref);
	await root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope));
	const original = await copyRecord(root, input);

	const namespacePath = join(root.paths.locks, "operations.lock");
	corruptCreateRecord(root, original.operation);
	const cleanup = cleanupFailure(kind);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const state: {
		inspection?: Error;
		nativeCloses: number;
		reports: number;
		receipt?: Promise<CommittedBinding>;
		receiptSettled: boolean;
	} = {
		nativeCloses: 0,
		reports: 0,
		receiptSettled: false,
	};
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== namespacePath) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: async (use, signal) => {
					try {
						return await lock.run(async (scope) => {
							try {
								return await use(scope);
							} catch (error) {
								state.inspection = errorCause(error);
								throw errorCause(error);
							}
						}, signal);
					} finally {
						entered.resolve();
						await release.promise;
						await lock.close();
						state.nativeCloses += 1;
						replaceAttachment(root, original.operation, original);
					}
				},
				close: () => {
					state.reports += 1;
					if (closeMode === "synchronous") {
						throw cleanup.error;
					}
					return Promise.reject(cleanup.error);
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const gate = copyGate();
	const read = vi.fn<() => void>();
	observeAttachments(admitted, { beforeRead: read });
	const pending = admitted.run<CommittedBinding | string>((scope) => {
		state.receipt = new CopyAttachments(admitted, gate).attach(input, scope);
		void Promise.allSettled([
			observe(state.receipt, () => {
				state.receiptSettled = true;
			}),
		]);
		return detached ? Promise.resolve("callback returned") : state.receipt;
	});
	void Promise.allSettled([pending]);
	try {
		await entered.promise;
		expect({
			settled: state.receiptSettled,
			closed: state.nativeCloses,
			reports: state.reports,
			reads: read.mock.calls.length,
			held: await root.locks.probe(namespacePath),
			cleanupNative: Error.isError(cleanup.error),
		}).toStrictEqual({
			settled: false,
			closed: 0,
			reports: 0,
			reads: 2,
			held: "held",
			cleanupNative: true,
		});
		const closing = admitted.close();
		const before = await probeRuntimeLease(admitted.paths.leases, admitted.leaseId);
		release.resolve();
		const result = await failureFacts(pending, state.inspection, cleanup.error, cleanup.sentinel);
		expect(state.receiptSettled).toBe(true);
		if (!state.receipt) {
			throw new Error("Expected COPY receipt");
		}
		const receipt = await failureFacts(state.receipt, state.inspection, cleanup.error, cleanup.sentinel);
		await closing;
		const expected = { status: "rejected", primary: true, first: true, cleanup: true, count: 2 };
		const native: unknown = expect.any(StorageRecordError);
		return {
			actual: {
				result,
				receipt,
				inspection: inspectionFacts(state.inspection),
				before,
				after: await probeRuntimeLease(admitted.paths.leases, admitted.leaseId),
				reads: read.mock.calls.length,
				closed: state.nativeCloses,
				reports: state.reports,
				consumed: gate.consumed,
				lock: await root.locks.probe(namespacePath),
				record: await copyRecord(root, input),
				trapReached: cleanup.state.traps > 0,
			},
			expected: {
				result: expected,
				receipt: expected,
				inspection: { cause: native, members: [native, native] },
				before: "held",
				after: "free",
				reads: 2,
				closed: 1,
				reports: 1,
				consumed: [],
				lock: "free",
				record: original,
				trapReached: kind !== "ordinary",
			},
		};
	} finally {
		release.resolve();
		await Promise.allSettled([pending]);

		replaceAttachment(root, original.operation, original);
		await admitted.close();
	}
}

describe("copy attachment synchronous and poisoned native cleanup", () => {
	it.each(
		(["ordinary", "aggregate-getter", "aggregate-prototype", "native-prototype"] as const).flatMap((kind) =>
			(["synchronous", "asynchronous"] as const).flatMap((closeMode) =>
				[false, true].map((detached) => ({ kind, closeMode, detached })),
			),
		),
	)(
		"retains failed proof with $kind $closeMode native close (detached: $detached)",
		async ({ kind, closeMode, detached }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await combinedNativeCleanup(root, kind, closeMode, detached);
				expect(actual).toStrictEqual(expected);
			});
		},
	);
});
