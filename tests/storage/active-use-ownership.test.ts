import { copyFile, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { RuntimeLeaseFileIdentity } from "../../src/domain/runtime-lease.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { ExistingLockIdentityMismatchError, ForeignRuntimeAdmissionError } from "../../src/storage/errors.ts";
import type { KernelLock, LockScope } from "../../src/storage/kernel-lock.ts";
import { probeExistingRuntimeLease, readExistingRuntimeLeaseIdentity } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { inspectPins } from "./active-use-fixtures.ts";
import { referenceOperation, seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

async function identity(root: StoreRoot): Promise<RuntimeLeaseFileIdentity> {
	const value = await readExistingRuntimeLeaseIdentity(root.paths.leases, root.leaseId);
	if (!value) {
		throw new Error("Expected native lease evidence");
	}
	return value;
}

async function withForeignRoot(root: StoreRoot, kind: string, use: (other: StoreRoot) => Promise<void>): Promise<void> {
	if (kind === "store") {
		return withReferenceStore(use);
	}
	const other = await StoreRoot.open(root.path);
	try {
		await use(other);
	} finally {
		await other.close();
	}
}

function reaping(root: StoreRoot) {
	return root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.reap()));
}

describe("active-use owned descriptor and admission authority", () => {
	it("rejects a CONTROLLED lease replacement before the first pin rather than adopting its unlocked inode", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const other = await StoreRoot.open(root.path);
			const original = await identity(root);
			const path = join(root.paths.leases, `runtime-${root.leaseId}.lock`);
			const saved = join(root.paths.temporary, "original-lease.lock");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let invoked = false;
			await rename(path, saved);
			try {
				await copyFile(saved, path);
				const replacement = await identity(root);
				const pending = root.run((scope) =>
					new ActiveUses(root).use(scope, version.ref, async () => {
						invoked = true;
						entered.resolve();
						await release.promise;
					}),
				);
				const settled = Promise.allSettled([pending]);
				try {
					await Promise.race([entered.promise, settled]);
					const reaped = await reaping(other);
					release.resolve();
					expect({ invoked, reaped, result: await settled }).toStrictEqual({
						invoked: false,
						reaped: { revision: 0, removed: [] },
						result: [
							{ status: "rejected", reason: new ExistingLockIdentityMismatchError(path, original, replacement) },
						],
					});
					expect(inspectPins(root)).toStrictEqual({
						schemaVersion: 1,
						storageId: root.identity.storageId,
						revision: 0,
						records: [],
					});
				} finally {
					release.resolve();
					await settled;
					await unlink(path);
				}
			} finally {
				await rename(saved, path);
				await other.close();
			}
		});
	});

	it.each(["runtime", "store"])("rejects a foreign %s scope before use registration or pin I/O", async (kind) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			await withForeignRoot(root, kind, async (other) => {
				const observer = await StoreRoot.open(root.path);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let invoked = false;
				const pending = other.run((scope) =>
					new ActiveUses(root).use(scope, version.ref, async () => {
						invoked = true;
						entered.resolve();
						await release.promise;
					}),
				);
				const settled = Promise.allSettled([pending]);
				try {
					await Promise.race([entered.promise, settled]);
					await root.close();
					const reaped = await reaping(observer);
					release.resolve();
					expect({ invoked, reaped, result: await settled }).toStrictEqual({
						invoked: false,
						reaped: { revision: 0, removed: [] },
						result: [{ status: "rejected", reason: new ForeignRuntimeAdmissionError() }],
					});
					expect(inspectPins(root)).toStrictEqual({
						schemaVersion: 1,
						storageId: root.identity.storageId,
						revision: 0,
						records: [],
					});
				} finally {
					release.resolve();
					await settled;
					await observer.close();
				}
			});
		});
	});

	it.each(["runtime", "store"])("rejects a foreign %s scoped fence before acquisition", async (kind) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			await withForeignRoot(root, kind, async (other) => {
				const uses = new ActiveUses(root);
				await expect(
					other.run((scope) => uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref)))),
				).rejects.toStrictEqual(new ForeignRuntimeAdmissionError());
				expect(inspectPins(root)).toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 0,
					records: [],
				});
			});
		});
	});

	it("checks the supplied foreign scope even when the ambient callback belongs to the owner", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const other = await StoreRoot.open(root.path);
			const captured = Promise.withResolvers<LockScope>();
			const release = Promise.withResolvers<void>();
			const pending = other.run(async (scope) => {
				captured.resolve(scope);
				await release.promise;
			});
			try {
				const foreign = await captured.promise;
				await expect(
					root.run(() => new ActiveUses(root).use(foreign, version.ref, () => Promise.resolve())),
				).rejects.toStrictEqual(new ForeignRuntimeAdmissionError());
				expect(inspectPins(root)).toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 0,
					records: [],
				});
			} finally {
				release.resolve();
				await pending;
				await other.close();
			}
		});
	});

	it("accepts an actual owner scope from a different ambient runtime and drains its nested work", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const other = await StoreRoot.open(root.path);
			const uses = new ActiveUses(root);
			try {
				await expect(
					root.run((ownerScope) =>
						other.run(() =>
							uses.use(ownerScope, version.ref, async (_record, child) => {
								const snapshot = await uses.fenced(child, (fence) => fence.inspect());
								return { revision: snapshot.revision, records: snapshot.records.length };
							}),
						),
					),
				).resolves.toStrictEqual({ revision: 1, records: 1 });
				await expect(reaping(other)).resolves.toStrictEqual({ revision: 2, removed: [] });
			} finally {
				await other.close();
			}
		});
	});

	it("rejects a forwarding scope copy even inside the correct root callback", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			await expect(
				root.run((scope) => {
					const copy: LockScope = { signal: scope.signal, track: (operation) => scope.track(operation) };
					return new ActiveUses(root).use(copy, version.ref, () => Promise.resolve());
				}),
			).rejects.toStrictEqual(new ForeignRuntimeAdmissionError());
			expect(inspectPins(root)).toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				revision: 0,
				records: [],
			});
		});
	});

	it("joins a detached native operation descendant, its pin I/O and release before owner close", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const observer = await StoreRoot.open(root.path);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const captured = Promise.withResolvers<KernelLock>();
			const path = join(root.paths.temporary, "descendant-use");
			const pending = root.run(async () => {
				const lock = await root.locks.acquire(root.operationPaths(referenceOperation(root)).lock);
				captured.resolve(lock);
				void lock.run((scope) =>
					new ActiveUses(root).use(scope, version.ref, (_record, child) => {
						void child.track(async () => {
							entered.resolve();
							await release.promise;
							await writeFile(path, "joined");
						});
						return Promise.resolve();
					}),
				);
				return "early";
			});
			try {
				await entered.promise;
				const closing = root.close();
				const reaped = await reaping(observer);
				expect({ owner: await probeExistingRuntimeLease(root.paths.leases, root.leaseId), reaped }).toStrictEqual({
					owner: "held",
					reaped: { revision: 1, removed: [] },
				});
				release.resolve();
				await expect(pending).resolves.toBe("early");
				await closing;
				await expect(readFile(path, "utf8")).resolves.toBe("joined");
				await expect(reaping(observer)).resolves.toStrictEqual({ revision: 2, removed: [] });
			} finally {
				release.resolve();
				await Promise.allSettled([pending]);
				const lock = await captured.promise;
				await lock.close();
				await observer.close();
			}
		});
	});
});
