import { copyFile, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { VersionInfo } from "../../src/api/types.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import type { ActiveUseRecord } from "../../src/storage/active-uses.ts";
import { errorCause, ExistingLockIdentityMismatchError, StorageIoError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { ExistingLockProbe, ExistingLockState, KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { probeExistingRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { inspectPins } from "./active-use-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

vi.mock(import("node:fs/promises"), { spy: true });

function aggregate(value: unknown): AggregateError {
	if (!(value instanceof AggregateError)) {
		throw new Error("Expected ordered aggregate", { cause: value });
	}
	return value;
}

async function failure(pending: Promise<unknown>): Promise<Error> {
	const [result] = await Promise.allSettled([pending]);
	if (result.status !== "rejected" || !(result.reason instanceof Error)) {
		throw new Error("Expected typed rejection");
	}
	return result.reason;
}

function referenceLocks(options: {
	readonly beforeRemoval?: () => Promise<void>;
	readonly close?: { readonly error: Readonly<Error>; readonly phase: number };
}): KernelLockProvider {
	const locks = new KernelLocks();
	let closed = 0;
	return {
		probe: (path) => locks.probe(path),
		acquire: async (path, request) => {
			const lock = await locks.acquire(path, request);
			if (!path.endsWith("/references.lock")) {
				return lock;
			}
			const { ownedFileIdentity } = lock;
			return {
				...(ownedFileIdentity ? { ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						if (closed === 1) {
							await options.beforeRemoval?.();
						}
						return use(scope);
					}, signal),
				close: async () => {
					await lock.close();
					closed += 1;
					if (closed === options.close?.phase) {
						throw errorCause(options.close.error);
					}
				},
			};
		},
	};
}

async function withPublication(
	locks: KernelLockProvider,
	use: (root: StoreRoot, version: VersionInfo) => Promise<void>,
) {
	await withReferenceStore(async (base) => {
		const { version } = await seedReferenceVersion(base);
		const root = await StoreRoot.open(base.path, { locks });
		try {
			await use(root, version);
		} finally {
			await root.close();
		}
	});
}

function expectedCloseFailure(phase: number, callback: Readonly<Error>, nativeClose: Readonly<Error>): Error {
	return phase === 1
		? nativeClose
		: new AggregateError([callback, nativeClose], "Active use and pin release failed", { cause: callback });
}

async function withReplacedOwner<Value>(root: StoreRoot, path: string, use: () => Promise<Value>): Promise<Value> {
	// CONTROLLED replacement fixture; production never replaces native lock files.
	const original = join(root.paths.temporary, "original-owner.lock");
	await rename(path, original);
	try {
		await copyFile(original, path);
		try {
			return await use();
		} finally {
			await unlink(path);
		}
	} finally {
		await rename(original, path);
	}
}

describe("active-use lifetime and failure cleanup", () => {
	it.each([
		["unavailable", {}],
		["held", { probeExisting: () => Promise.resolve("held" as const) }],
	] as const)("preserves pins when the store lease probe is %s", async (_state, probe) => {
		const native = new KernelLocks();
		const locks = { acquire: native.acquire.bind(native), probe: native.probe.bind(native), ...probe };
		await withPublication(locks, async (root, version) => {
			const owner = await StoreRoot.open(root.path);
			try {
				const uses = new ActiveUses(owner);
				await owner.run((scope) => uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref))));
			} finally {
				await owner.close();
			}
			const before = inspectPins(root);
			await root.run((scope) => new ActiveUses(root).reapAbandoned(scope));
			expect(inspectPins(root)).toStrictEqual(before);
		});
	});

	it("preserves a live owner's pin when a replacement descriptor is probed then the original pathname is restored", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const receipt = await root.run((scope) =>
				uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref))),
			);
			const native: ExistingLockProbe = new KernelLocks();
			const observed = Promise.withResolvers<ExistingLockState>();
			const probe: ExistingLockProbe = {
				probeExisting: (path, expected) =>
					withReplacedOwner(root, path, async () => {
						observed.resolve(await native.probeExisting(path));
						return native.probeExisting(path, expected);
					}),
			};
			const reaped = await root.run((scope) => new ActiveUses(root, { probe }).fenced(scope, (fence) => fence.reap()));
			expect({
				reaped,
				replacement: await observed.promise,
				owner: await probeExistingRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({ reaped: { revision: 1, removed: [] }, replacement: "free", owner: "held" });
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.inspect()))).resolves.toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				revision: 1,
				records: [receipt.record],
			});
		});
	});

	it("does not conceal a replacement-descriptor close failure behind conservative mismatch preservation", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const receipt = await root.run((scope) =>
				uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref))),
			);
			const before = inspectPins(root);
			const secondary = new Error("Replacement descriptor close failed");
			const mismatch = Promise.withResolvers<ExistingLockIdentityMismatchError>();
			const descriptor = Promise.withResolvers<number>();
			const native: ExistingLockProbe = new KernelLocks();
			const probe: ExistingLockProbe = {
				probeExisting: (path, expected) =>
					withReplacedOwner(root, path, async () => {
						const handle = await open(path, "r+");
						const info = await handle.stat({ bigint: true });
						mismatch.resolve(
							new ExistingLockIdentityMismatchError(path, receipt.record.ownerFile, {
								device: String(info.dev),
								inode: String(info.ino),
							}),
						);
						const close = handle.close.bind(handle);
						const closing = vi.spyOn(handle, "close").mockImplementationOnce(async () => {
							await close();
							throw secondary;
						});
						vi.mocked(open).mockResolvedValueOnce(handle);
						try {
							return await native.probeExisting(path, expected);
						} finally {
							descriptor.resolve(handle.fd);
							closing.mockRestore();
							vi.mocked(open).mockReset();
							await close();
						}
					}),
			};
			const error = aggregate(
				await failure(root.run((scope) => new ActiveUses(root, { probe }).fenced(scope, (fence) => fence.reap()))),
			);
			const primary = await mismatch.promise;
			expect(error.errors).toStrictEqual([primary, new StorageIoError(primary.path, secondary)]);
			expect({
				cause: error.cause === error.errors[0],
				secondary: errorCause(error.errors[1]).cause === secondary,
				descriptor: await descriptor.promise,
			}).toStrictEqual({ cause: true, secondary: true, descriptor: -1 });
			expect(inspectPins(root)).toStrictEqual(before);
			await expect(probeExistingRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
		});
	});

	it("joins outstanding writes and reads after caller abort before pin removal and lease release", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const controller = new AbortController();
			const primary = new Error("Caller aborted callback");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const read = Promise.withResolvers<string>();
			const captured = Promise.withResolvers<ActiveUseRecord>();
			const path = join(root.paths.temporary, "abort-io");
			const pending = root.run(
				(admission) =>
					new ActiveUses(root).use(admission, version.ref, (record, scope) => {
						captured.resolve(record);
						void scope.track(async () => {
							entered.resolve();
							await release.promise;
							await writeFile(path, "complete");
							read.resolve(await readFile(path, "utf8"));
						});
						controller.abort(primary);
						return Promise.reject(primary);
					}),
				controller.signal,
			);
			const rejected = failure(pending);
			await entered.promise;
			const closing = root.close();
			await expect(probeExistingRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
			const snapshot = inspectPins(root);
			expect(snapshot).toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				revision: 1,
				records: [await captured.promise],
			});
			release.resolve();
			await expect(read.promise).resolves.toBe("complete");
			await expect(rejected).resolves.toBe(primary);
			await closing;
			const finalSnapshot = inspectPins(root);
			expect({
				lease: await probeExistingRuntimeLease(root.paths.leases, root.leaseId),
				snapshot: finalSnapshot,
			}).toStrictEqual({
				lease: "free",
				snapshot: { schemaVersion: 1, storageId: root.identity.storageId, revision: 2, records: [] },
			});
		});
	});

	it("completes detached registered use without closing the still-live runtime", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const uses = new ActiveUses(root);
			const pending = root.run((scope) => {
				void uses.use(scope, version.ref, async () => {
					entered.resolve();
					await release.promise;
				});
				return Promise.resolve();
			});
			await entered.promise;
			release.resolve();
			await pending;
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.inspect()))).resolves.toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				revision: 2,
				records: [],
			});
			await expect(probeExistingRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
		});
	});

	it("keeps the runtime lease acquired through late pin-removal I/O on a closing incoming admission", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const locks = referenceLocks({
			beforeRemoval: () => {
				entered.resolve();
				return release.promise;
			},
		});
		await withPublication(locks, async (root, version) => {
			const pending = root.run((scope) => {
				void new ActiveUses(root).use(scope, version.ref, () => Promise.resolve());
				return Promise.resolve("early");
			});
			try {
				await Promise.race([entered.promise, pending]);
				const closing = root.close();
				expect({
					lease: await probeExistingRuntimeLease(root.paths.leases, root.leaseId),
					fence: await new KernelLocks().probe(join(root.paths.locks, "references.lock")),
				}).toStrictEqual({ lease: "held", fence: "held" });
				release.resolve();
				await expect(pending).resolves.toBe("early");
				await closing;
				const snapshot = inspectPins(root);
				expect({ lease: await probeExistingRuntimeLease(root.paths.leases, root.leaseId), snapshot }).toStrictEqual({
					lease: "free",
					snapshot: { schemaVersion: 1, storageId: root.identity.storageId, revision: 2, records: [] },
				});
			} finally {
				release.resolve();
				await Promise.allSettled([pending]);
			}
		});
	});

	it("preserves callback, late child I/O and cleanup Error instances in order and retains failed-release evidence", async () => {
		const cleanup = new Error("Pin removal failed");
		const locks = referenceLocks({ beforeRemoval: () => Promise.reject(cleanup) });
		await withPublication(locks, async (root, version) => {
			const primary = new Error("Use callback failed");
			const late = new Error("Late registered I/O failed");
			const error = aggregate(
				await failure(
					root.run((scope) =>
						new ActiveUses(root).use(scope, version.ref, (_record, child) => {
							void child.track(() => Promise.reject(late));
							return Promise.reject(primary);
						}),
					),
				),
			);
			const inner = aggregate(error.errors[0]);
			expect(inner.errors).toStrictEqual([primary, late]);
			expect([
				inner.errors[0] === primary,
				inner.errors[1] === late,
				inner.cause === primary,
				error.cause === inner,
				error.errors[1] === cleanup,
			]).toStrictEqual([true, true, true, true, true]);
			const inspected = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
			expect({ revision: inspected.revision, count: inspected.records.length }).toStrictEqual({
				revision: 1,
				count: 1,
			});
			expect(inspectPins(root)).toStrictEqual(inspected);
		});
	});

	it("preserves primary, pin-removal and native-close failures in order while closing the native descriptor", async () => {
		await withReferenceStore(async (base) => {
			const { version } = await seedReferenceVersion(base);
			const primary = new Error("Use failed");
			const removal = new Error("Pin removal failed");
			const nativeClose = new Error("Native close failed");
			const root = await StoreRoot.open(base.path, {
				locks: referenceLocks({
					close: { error: nativeClose, phase: 2 },
					beforeRemoval: () => Promise.reject(removal),
				}),
			});
			const captured = Promise.withResolvers<ActiveUseRecord>();
			try {
				const outer = aggregate(
					await failure(
						root.run((scope) =>
							new ActiveUses(root).use(scope, version.ref, (record) => {
								captured.resolve(record);
								return Promise.reject(primary);
							}),
						),
					),
				);
				const inner = aggregate(outer.errors[1]);
				expect({ outer: outer.errors, inner: inner.errors }).toStrictEqual({
					outer: [primary, inner],
					inner: [removal, nativeClose],
				});
				expect([
					outer.errors[0] === primary,
					outer.cause === primary,
					inner.errors[1] === nativeClose,
					inner.cause === inner.errors[0],
					inner.errors[0] === removal,
				]).toStrictEqual([true, true, true, true, true]);
				await expect(new KernelLocks().probe(join(root.paths.locks, "references.lock"))).resolves.toBe("free");
				await expect(
					root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect())),
				).resolves.toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 1,
					records: [await captured.promise],
				});
			} finally {
				await root.close();
			}
		});
	});

	it.each([1, 2])("joins pin cleanup after native fence-close failure in phase %i", async (phase) => {
		await withReferenceStore(async (base) => {
			const { version } = await seedReferenceVersion(base);
			const nativeClose = new Error("Native phase close failed");
			const callback = new Error("Use failed");
			const root = await StoreRoot.open(base.path, { locks: referenceLocks({ close: { error: nativeClose, phase } }) });
			try {
				const invoked = vi.fn<() => Promise<never>>(() => Promise.reject(callback));
				const error = await failure(root.run((scope) => new ActiveUses(root).use(scope, version.ref, invoked)));
				const expected = expectedCloseFailure(phase, callback, nativeClose);
				expect(error).toStrictEqual(expected);
				expect(invoked).toHaveBeenCalledTimes(phase - 1);
				await expect(new KernelLocks().probe(join(root.paths.locks, "references.lock"))).resolves.toBe("free");
				await expect(
					root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect())),
				).resolves.toStrictEqual({ schemaVersion: 1, storageId: root.identity.storageId, revision: 2, records: [] });
			} finally {
				await root.close();
			}
		});
	});

	it("fails closed on actual strict-probe read and close failures, closes its independent descriptor and preserves pins", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref))));
			const path = join(root.paths.leases, `runtime-${root.leaseId}.lock`);
			const primary = new Error("Probe descriptor stat failed");
			const secondary = new Error("Probe descriptor close failed");
			const handle = await open(path, "r+");
			const close = handle.close.bind(handle);
			const stat = vi.spyOn(handle, "stat").mockRejectedValueOnce(primary);
			const closing = vi.spyOn(handle, "close").mockImplementationOnce(async () => {
				await close();
				throw secondary;
			});
			const strict = new KernelLocks();
			const probe = {
				probeExisting: (candidate: string) => {
					vi.mocked(open).mockResolvedValueOnce(handle);
					return strict.probeExisting(candidate);
				},
			};
			const before = inspectPins(root);
			try {
				const error = aggregate(
					await failure(root.run((scope) => new ActiveUses(root, { probe }).fenced(scope, (fence) => fence.reap()))),
				);
				expect(error.errors).toStrictEqual([new StorageIoError(path, primary), new StorageIoError(path, secondary)]);
				expect({
					primary: errorCause(error.errors[0]).cause === primary,
					secondary: errorCause(error.errors[1]).cause === secondary,
					cause: error.cause === error.errors[0],
					descriptor: handle.fd,
				}).toStrictEqual({ primary: true, secondary: true, cause: true, descriptor: -1 });
				expect(inspectPins(root)).toStrictEqual(before);
			} finally {
				stat.mockRestore();
				closing.mockRestore();
				vi.mocked(open).mockReset();
				await close();
			}
		});
	});
});
