import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ActiveUses } from "../../src/storage/active-uses.ts";
import { LeaseClosedError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { LockScope } from "../../src/storage/kernel-lock.ts";
import { PublishedReferenceMissingError } from "../../src/storage/retained-reference-metadata.ts";
import { ReferenceProtectionError, RetainedReferences } from "../../src/storage/retained-references.ts";
import { probeExistingRuntimeLease, readExistingRuntimeLeaseIdentity } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import {
	allocateReference,
	referenceOperation,
	seedReferenceVersion,
	withReferenceStore,
} from "./retained-reference-fixtures.ts";

describe("lease-owned active uses", () => {
	it("pins an exact non-head version and its own library bundle without locking bulk I/O", async () => {
		await withReferenceStore(async (root) => {
			const first = await seedReferenceVersion(root, "first");
			const second = await seedReferenceVersion(root, "second");
			const uses = new ActiveUses(root);
			await root.run((admission) =>
				uses.use(admission, first.version.ref, async (record) => {
					expect(record).toStrictEqual({
						id: record.id,
						storageId: root.identity.storageId,
						ownerNonce: root.leaseId,
						ownerFile: await readExistingRuntimeLeaseIdentity(root.paths.leases, root.leaseId),
						ref: first.version.ref,
						libraryBundleId: first.version.libraryBundleId,
					});
					expect(record.libraryBundleId).not.toBe(second.version.libraryBundleId);
					await expect(new KernelLocks().probe(join(root.paths.locks, "references.lock"))).resolves.toBe("free");
					await expect(
						root.run((scope) => uses.fenced(scope, (fence) => fence.assertUnpinned(first.version.ref))),
					).rejects.toStrictEqual(new ReferenceProtectionError("active-use", first.version.ref));
					await expect(uses.fenced(admission, (fence) => fence.inspect())).resolves.toStrictEqual({
						schemaVersion: 1,
						storageId: root.identity.storageId,
						revision: 1,
						records: [record],
					});
				}),
			);
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.inspect()))).resolves.toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				revision: 2,
				records: [],
			});
		});
	});

	it("checks active use inside the database tombstone transaction", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			await root.run((scope) =>
				new ActiveUses(root).use(scope, version.ref, async () => {
					await expect(root.run((child) => root.publications(child).tombstone(version.ref))).rejects.toStrictEqual(
						new ReferenceProtectionError("active-use", version.ref),
					);
				}),
			);
		});
	});

	it("pages inspection and reaping by acquisition revision across released pins", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const [firstRecord, lastRecord] = await root.run((scope) =>
				uses.fenced(scope, async (fence) => {
					const first = await fence.acquire(uses.prepare(version.ref));
					const middle = uses.prepare(version.ref);
					await fence.acquire(middle);
					await fence.release(middle);
					const last = await fence.acquire(uses.prepare(version.ref));
					const page = await fence.inspect(0, 1);
					const identity = { schemaVersion: 1, storageId: root.identity.storageId, revision: 4 };
					expect(page).toStrictEqual({ ...identity, records: [first.record], next: 1 });
					await expect(fence.inspect(page.next, 1)).resolves.toStrictEqual({ ...identity, records: [last.record] });
					return [first.record, last.record] as const;
				}),
			);
			await root.close();
			const restarted = await StoreRoot.open(root.path);
			try {
				await restarted.run((scope) =>
					new ActiveUses(restarted).fenced(scope, async (fence) => {
						const page = await fence.reap(0, 1);
						expect(page).toStrictEqual({ revision: 5, removed: [firstRecord], next: 1 });
						await expect(fence.reap(page.next, 1)).resolves.toStrictEqual({ revision: 6, removed: [lastRecord] });
						await fence.assertUnpinned(version.ref);
					}),
				);
			} finally {
				await restarted.close();
			}
		});
	});

	it("skips uncommitted versions when the reader requests a predecessor", async () => {
		await withReferenceStore(async (root) => {
			const first = await seedReferenceVersion(root, "first");
			await seedReferenceVersion(root, "pending", "installed");
			const selected = await seedReferenceVersion(root, "selected");
			await seedReferenceVersion(root, "head");
			const uses = new ActiveUses(root);
			const read = (includePreviousRef: boolean) =>
				root.run((admission) =>
					uses.use(
						admission,
						selected.version.ref,
						(record, _scope, previousRef) => Promise.resolve({ ref: record.ref, previousRef }),
						{ includePreviousRef },
					),
				);
			expect([await read(false), await read(true)]).toStrictEqual([
				{ ref: selected.version.ref, previousRef: undefined },
				{ ref: selected.version.ref, previousRef: first.version.ref },
			]);
		});
	});

	it("replays exact own acquisition and release, rejecting another runtime's capability", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const pin = uses.prepare(version.ref);
			const receipt = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)));
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)))).resolves.toStrictEqual(
				receipt,
			);
			const expected = structuredClone(receipt);
			Object.assign(receipt.record.ref, { version: 99 });
			const inspected = await root.run((scope) => uses.fenced(scope, (fence) => fence.inspect()));
			Object.assign(inspected.records, { length: 0 });
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)))).resolves.toStrictEqual(
				expected,
			);
			const other = await StoreRoot.open(root.path);
			try {
				await expect(
					other.run((scope) => new ActiveUses(other).fenced(scope, (fence) => fence.release(pin))),
				).rejects.toStrictEqual(new TypeError("Pin does not belong to this runtime and store"));
				await root.run((scope) =>
					uses.fenced(scope, async (fence) => {
						await expect(fence.release(pin)).resolves.toStrictEqual({ revision: 2 });
						await expect(fence.release(pin)).resolves.toStrictEqual({ revision: 2 });
					}),
				);
			} finally {
				await other.close();
			}
		});
	});

	it("drains detached use and late writes, then releases while the incoming admission is closing", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const late = join(root.paths.temporary, "late-use");
			const escaped = Promise.withResolvers<LockScope>();
			const pending = root.run((admission) => {
				escaped.resolve(admission);
				void uses.use(admission, version.ref, (_record, scope) => {
					void scope.track(async () => {
						entered.resolve();
						await release.promise;
						await writeFile(late, "late");
					});
					return Promise.resolve();
				});
				return Promise.resolve("early");
			});
			await entered.promise;
			const escapedScope = await escaped.promise;
			await expect(escapedScope.track(() => Promise.resolve())).rejects.toStrictEqual(new LeaseClosedError());
			const closing = root.close();
			await expect(probeExistingRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
			release.resolve();
			await expect(pending).resolves.toBe("early");
			await closing;
			await expect(readFile(late, "utf8")).resolves.toBe("late");
			await expect(probeExistingRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
			const restarted = await StoreRoot.open(root.path);
			try {
				await expect(
					restarted.run((scope) => new ActiveUses(restarted).fenced(scope, (fence) => fence.inspect())),
				).resolves.toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 2,
					records: [],
				});
			} finally {
				await restarted.close();
			}
		});
	});

	it("rejects a reserved version before and after it is tombstoned", async () => {
		await withReferenceStore(async (root) => {
			const { ref } = await root.run((scope) => allocateReference(root, referenceOperation(root), scope));
			const uses = new ActiveUses(root);
			const acquire = () => root.run((scope) => uses.use(scope, ref, async () => {}));
			await expect(acquire()).rejects.toStrictEqual(new PublishedReferenceMissingError(ref));
			await root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.tombstoneUnretained(ref)));
			await expect(acquire()).rejects.toStrictEqual(new ReferenceProtectionError("tombstoned", ref));
		});
	});
});
