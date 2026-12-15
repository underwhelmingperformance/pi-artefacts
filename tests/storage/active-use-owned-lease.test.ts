import { open } from "node:fs/promises";
import { dirname } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ActiveUses } from "../../src/storage/active-uses.ts";
import { errorCause, RuntimeLeaseEvidenceUnavailableError, StorageIoError } from "../../src/storage/errors.ts";
import { nodeKernelLockIo } from "../../src/storage/kernel-lock-io.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider, LockScope } from "../../src/storage/kernel-lock.ts";
import { probeExistingRuntimeLease, readExistingRuntimeLeaseIdentity } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { inspectPins } from "./active-use-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

class OwnDescriptorFaultError extends Error {
	override readonly name = "OwnDescriptorFaultError";
}

function withoutDescriptorEvidence(): KernelLockProvider {
	const native = new KernelLocks();
	return {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			return { run: (use, signal) => lock.run(use, signal), close: () => lock.close() };
		},
	};
}

function pinAttempt(uses: ActiveUses, scope: LockScope, ref: unknown, kind: string): Promise<unknown> {
	return kind === "use"
		? uses.use(scope, ref, () => Promise.resolve())
		: uses.fenced(scope, (fence) => fence.acquire(uses.prepare(ref)));
}

async function failedOpen(pending: Promise<StoreRoot>): Promise<Error> {
	const [result] = await Promise.allSettled([pending]);
	if (result.status === "rejected" && result.reason instanceof Error) {
		return result.reason;
	}
	if (result.status === "fulfilled") {
		await result.value.close();
	}
	throw new Error("Expected runtime descriptor evidence failure");
}

function aggregate(error: unknown): AggregateError {
	if (!(error instanceof AggregateError)) {
		throw new Error("Expected actual ordered descriptor failures", { cause: error });
	}
	return error;
}

function accessorFaultProvider(directory: string, primary: Readonly<Error>, secondary: Readonly<Error>) {
	const native = new KernelLocks();
	const closed: string[] = [];
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			return {
				ownedFileIdentity: () => {
					throw errorCause(primary);
				},
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					if (dirname(path) === directory) {
						closed.push(path);
						throw errorCause(secondary);
					}
				},
			};
		},
	};
	return { native, closed, locks };
}

function descriptorFaultProvider(directory: string, primary: Readonly<Error>, secondary: Readonly<Error>) {
	const io = { ...nodeKernelLockIo, open: vi.fn<typeof nodeKernelLockIo.open>(nodeKernelLockIo.open) };
	const native = new KernelLocks(undefined, undefined, io);
	const observed = Promise.withResolvers<{ readonly path: string; readonly descriptor: number }>();
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			if (dirname(path) !== directory) {
				return native.acquire(path, options);
			}
			const handle = await open(path, "a+", 0o600);
			const stat = handle.stat.bind(handle);
			const close = handle.close.bind(handle);
			const stated = vi
				.spyOn(handle, "stat")
				.mockImplementation((settings) => (settings?.bigint === true ? Promise.reject(primary) : stat()));
			const closing = vi.spyOn(handle, "close").mockImplementationOnce(async () => {
				await close();
				throw errorCause(secondary);
			});
			io.open.mockResolvedValueOnce(handle);
			try {
				return await native.acquire(path, options);
			} finally {
				observed.resolve({ path, descriptor: handle.fd });
				stated.mockRestore();
				closing.mockRestore();
				io.open.mockReset();
				await close();
			}
		},
	};
	return { native, observed: observed.promise, locks };
}

describe("active-use original native lease evidence", () => {
	it.each(["use", "fenced"])(
		"rejects %s when a legacy provider supplies no owned descriptor evidence",
		async (kind) => {
			await withReferenceStore(async (base) => {
				const { version } = await seedReferenceVersion(base);
				const root = await StoreRoot.open(base.path, { locks: withoutDescriptorEvidence() });
				try {
					await expect(
						root.run((scope) => pinAttempt(new ActiveUses(root), scope, version.ref, kind)),
					).rejects.toStrictEqual(new RuntimeLeaseEvidenceUnavailableError());
					await expect(root.run(() => Promise.resolve("generic admission"))).resolves.toBe("generic admission");
					expect(inspectPins(root)).toStrictEqual({
						schemaVersion: 1,
						storageId: root.identity.storageId,
						revision: 0,
						records: [],
					});
				} finally {
					await root.close();
				}
			});
		},
	);

	it("returns detached original descriptor data without allowing snapshots to change later pins", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const expected = await readExistingRuntimeLeaseIdentity(root.paths.leases, root.leaseId);
			const snapshot = root.leaseFileIdentity;
			Object.assign(snapshot, { inode: "0" });
			await expect(
				root.run((scope) =>
					new ActiveUses(root).use(scope, version.ref, (record) => Promise.resolve(record.ownerFile)),
				),
			).resolves.toStrictEqual(expected);
		});
	});

	it("preserves an owned-evidence accessor fault and native-close fault after closing the actual lease", async () => {
		await withReferenceStore(async (base) => {
			const primary = new OwnDescriptorFaultError("Owned evidence accessor failed");
			const secondary = new Error("Native descriptor close failed");
			const { locks, closed, native } = accessorFaultProvider(base.paths.leases, primary, secondary);
			const error = aggregate(await failedOpen(StoreRoot.open(base.path, { locks })));
			expect(error.errors).toStrictEqual([primary, secondary]);
			expect({
				primary: error.errors[0] === primary,
				secondary: error.errors[1] === secondary,
				cause: error.cause === primary,
				closed: closed.length,
				states: await Promise.all(closed.map((path) => native.probeExisting(path))),
			}).toStrictEqual({ primary: true, secondary: true, cause: true, closed: 1, states: ["free"] });
		});
	});

	it("preserves actual owned-descriptor stat and close faults and closes the independent native handle", async () => {
		await withReferenceStore(async (base) => {
			const primary = new OwnDescriptorFaultError("Owned descriptor stat failed");
			const secondary = new Error("Acquired descriptor close failed");
			const { locks, observed, native } = descriptorFaultProvider(base.paths.leases, primary, secondary);
			const error = aggregate(await failedOpen(StoreRoot.open(base.path, { locks })));
			const { path, descriptor } = await observed;
			expect(error.errors).toStrictEqual([new StorageIoError(path, primary), new StorageIoError(path, secondary)]);
			expect({
				primary: errorCause(error.errors[0]).cause === primary,
				secondary: errorCause(error.errors[1]).cause === secondary,
				cause: error.cause === error.errors[0],
				descriptor,
				state: await native.probeExisting(path),
			}).toStrictEqual({ primary: true, secondary: true, cause: true, descriptor: -1, state: "free" });
		});
	});

	it("keeps the owning descriptor acquired until a valid nested use and its removal finish", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const pending = root.run((scope) =>
				uses.use(scope, version.ref, async (_record, child) => {
					await uses.fenced(child, (fence) => fence.inspect());
					entered.resolve();
					await release.promise;
				}),
			);
			try {
				await entered.promise;
				const closing = root.close();
				await expect(probeExistingRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
				release.resolve();
				await pending;
				await closing;
				await expect(probeExistingRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
			} finally {
				release.resolve();
				await Promise.allSettled([pending]);
			}
		});
	});
});
