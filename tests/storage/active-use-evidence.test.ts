import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, cp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { VersionInfo } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ReferenceConflictError } from "../../src/domain/retained-reference.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import type { ActiveUseRecord } from "../../src/storage/active-uses.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import { probeFilesystem } from "../../src/storage/filesystem.ts";
import { nativeLocks } from "../../src/storage/kernel-lock-native.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { LibraryBundleEvidenceError } from "../../src/storage/library-bundle-evidence.ts";
import { PublishedReferenceMissingError } from "../../src/storage/retained-reference-metadata.ts";
import { ReferenceProtectionError } from "../../src/storage/retained-references.ts";
import {
	RuntimeLease,
	probeExistingRuntimeLease,
	readExistingRuntimeLeaseIdentity,
} from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionEnvelopeError } from "../../src/storage/version-envelope-evidence.ts";
import { inspectPins, replacePins } from "./active-use-fixtures.ts";
import {
	allocateReference,
	referenceOperation,
	removePublication,
	seedReferenceVersion,
	withReferenceStore,
} from "./retained-reference-fixtures.ts";

async function corruptMetadata(root: StoreRoot, version: VersionInfo, kind: "envelope" | "bundle"): Promise<Error> {
	const path =
		kind === "envelope" ? root.versionPath(version.ref) : join(root.paths.libraries, version.libraryBundleId);
	await writeFile(join(path, "unknown"), "preserve", { mode: 0o600 });
	return kind === "envelope"
		? new VersionEnvelopeError("ambiguous", path)
		: new LibraryBundleEvidenceError("unsealed", path);
}

describe("active-use ownership and admission evidence", () => {
	it("preserves pins with missing lease evidence and does not create the absent lock", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const receipt = await root.run((scope) =>
				uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref))),
			);
			const record = { ...receipt.record, ownerNonce: randomUUID() };
			const snapshot = { schemaVersion: 1, storageId: root.identity.storageId, revision: 1, records: [record] };
			replacePins(root, snapshot.records);
			const names = await readdir(root.paths.leases);
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.reap()))).resolves.toStrictEqual({
				revision: 1,
				removed: [],
			});
			await expect(
				root.run((scope) => uses.fenced(scope, (fence) => fence.assertUnpinned(version.ref))),
			).rejects.toStrictEqual(new ReferenceProtectionError("active-use", version.ref));
			expect({
				lease: await probeExistingRuntimeLease(root.paths.leases, record.ownerNonce),
				names: await readdir(root.paths.leases),
				snapshot: await root.run((scope) => uses.fenced(scope, (fence) => fence.inspect())),
			}).toStrictEqual({ lease: "missing", names, snapshot });
		});
	});

	it("preserves copied-store pins even when the copied owner inode is independently acquirable", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const receipt = await root.run((scope) =>
				uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref))),
			);
			const destination = join(dirname(root.path), "copied");
			await cp(root.path, destination, { recursive: true });
			const copied = await StoreRoot.open(destination);
			try {
				await expect(probeExistingRuntimeLease(copied.paths.leases, receipt.record.ownerNonce)).resolves.toBe("free");
				await expect(
					copied.run((scope) => new ActiveUses(copied).fenced(scope, (fence) => fence.reap())),
				).resolves.toStrictEqual({ revision: 1, removed: [] });
				await expect(
					copied.run((scope) => new ActiveUses(copied).fenced(scope, (fence) => fence.assertUnpinned(version.ref))),
				).rejects.toStrictEqual(new ReferenceProtectionError("active-use", version.ref));
				await expect(
					copied.run((scope) => new ActiveUses(copied).fenced(scope, (fence) => fence.inspect())),
				).resolves.toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 1,
					records: [receipt.record],
				});
			} finally {
				await copied.close();
			}
		});
	});

	it("reaps drained owners after restart without reusing the runtime nonce, and replays removal", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const receipt = await root.run((scope) =>
				uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref))),
			);
			await root.close();
			const restarted = await StoreRoot.open(root.path);
			try {
				expect(restarted.leaseId).not.toBe(root.leaseId);
				const active = new ActiveUses(restarted);
				await expect(restarted.run((scope) => active.fenced(scope, (fence) => fence.reap()))).resolves.toStrictEqual({
					revision: 2,
					removed: [receipt.record],
				});
				await expect(restarted.run((scope) => active.fenced(scope, (fence) => fence.reap()))).resolves.toStrictEqual({
					revision: 2,
					removed: [],
				});
			} finally {
				await restarted.close();
			}
		});
	});

	it("preserves ambiguous inode evidence for the same dead owner instead of selecting one record", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const receipt = await root.run((scope) =>
				uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref))),
			);
			const records = [
				receipt.record,
				{
					...receipt.record,
					id: randomUUID(),
					ownerFile: {
						...receipt.record.ownerFile,
						inode: String(BigInt(receipt.record.ownerFile.inode) + 1n),
					},
				},
			];
			const snapshot = { schemaVersion: 1, storageId: root.identity.storageId, revision: 2, records };
			replacePins(root, snapshot.records);
			await root.close();
			const restarted = await StoreRoot.open(root.path);
			try {
				await expect(probeExistingRuntimeLease(restarted.paths.leases, root.leaseId)).resolves.toBe("free");
				await expect(
					restarted.run((scope) => new ActiveUses(restarted).fenced(scope, (fence) => fence.reap(0, 1))),
				).resolves.toStrictEqual({ revision: 2, removed: [], next: 1 });
				await expect(
					restarted.run((scope) => new ActiveUses(restarted).fenced(scope, (fence) => fence.inspect())),
				).resolves.toStrictEqual(snapshot);
			} finally {
				await restarted.close();
			}
		});
	});

	it("rejects a detached or cross-store capability without deleting its live owner's pin", async () => {
		await withReferenceStore(async (root) => {
			await withReferenceStore(async (other) => {
				const { version } = await seedReferenceVersion(root);
				const uses = new ActiveUses(root);
				const pin = uses.prepare(version.ref);
				const receipt = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)));
				await expect(
					other.run((scope) => new ActiveUses(other).fenced(scope, (fence) => fence.release(pin))),
				).rejects.toStrictEqual(new TypeError("Pin does not belong to this runtime and store"));
				await expect(
					root.run((scope) => uses.fenced(scope, (fence) => fence.release({ ...pin }))),
				).rejects.toStrictEqual(new TypeError("Pin does not belong to this runtime and store"));
				await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.inspect()))).resolves.toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 1,
					records: [receipt.record],
				});
			});
		});
	});

	it.each([
		{ kind: "release", request: (record: ActiveUseRecord) => ({ kind: "release", id: record.id, record }) },
		{ kind: "reap", request: (record: ActiveUseRecord) => ({ kind: "reap", records: [record] }) },
	])("rejects a detached $kind request from another live runtime", async ({ request }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const owner = new ActiveUses(root);
			const other = await StoreRoot.open(root.path);
			try {
				await root.run((admission) =>
					owner.use(admission, version.ref, async (record) => {
						const before = await other.run((scope) => new ActiveUses(other).fenced(scope, (fence) => fence.inspect()));
						const [copy] = before.records;
						assert.ok(copy);
						expect(copy).toStrictEqual(record);
						const detached = request(copy);
						await expect(
							other.run(async (scope) => {
								const store = other.publications(scope);
								await Reflect.apply(store.unpin.bind(store), undefined, [detached]);
							}),
						).rejects.toStrictEqual(new InputValidationError("Expected an authorised pin mutation."));
						expect(inspectPins(root)).toStrictEqual(before);
					}),
				);
			} finally {
				await other.close();
			}
		});
	});

	it.each(["$.ref.artefactId", "$.ref.version", "$.id", "$.ownerNonce"])(
		"rejects changes to a pin's %s",
		async (field) => {
			await withReferenceStore(async (root) => {
				const { version } = await seedReferenceVersion(root);
				const uses = new ActiveUses(root);
				await root.run((scope) =>
					uses.use(scope, version.ref, async () => {
						const before = inspectPins(root);
						using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
						const update = database.prepare("UPDATE active_use SET record = json_set(record, ?, ?)");
						expect(() => update.run(field, 123)).toThrow("Active-use pins are immutable");
						await expect(
							root.run((child) => uses.fenced(child, (fence) => fence.assertUnpinned(version.ref))),
						).rejects.toStrictEqual(new ReferenceProtectionError("active-use", version.ref));
						expect(inspectPins(root)).toStrictEqual(before);
					}),
				);
			});
		},
	);

	it("refuses release when the same pin identity contains another runtime's ownership", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const pin = uses.prepare(version.ref);
			const receipt = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)));
			const other = await StoreRoot.open(root.path);
			try {
				const snapshot = {
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 1,
					records: [{ ...receipt.record, ownerNonce: other.leaseId }],
				};
				replacePins(root, snapshot.records);
				await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.release(pin)))).rejects.toStrictEqual(
					new ReferenceConflictError(pin.id),
				);
				await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.inspect()))).resolves.toStrictEqual(
					snapshot,
				);
			} finally {
				await other.close();
			}
		});
	});

	it.each([
		{ ownerNonce: "bad", storageId: (id: string) => id, cause: "Invalid active-use nonce" },
		{
			ownerNonce: "33333333-3333-4333-8333-333333333333",
			storageId: () => randomUUID(),
			cause: "Pin belongs to another store",
		},
	])("preserves corrupt or copied owner records: $cause", async ({ ownerNonce, storageId, cause }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const record = {
				id: randomUUID(),
				storageId: storageId(root.identity.storageId),
				ownerNonce,
				ownerFile: { device: "1", inode: "2" },
				ref: version.ref,
				libraryBundleId: version.libraryBundleId,
			};
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			const before = JSON.stringify(record);
			const uses = new ActiveUses(root);
			await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref))));
			const checksum = createHash("sha256")
				.update(JSON.stringify([root.identity.storageId, "active_use", 1, before]))
				.digest("hex");
			database.exec("DELETE FROM active_use");
			database.prepare("INSERT INTO active_use(revision, record, checksum) VALUES (1, ?, ?)").run(before, checksum);
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.reap()))).rejects.toMatchObject({
				name: "StorageRecordError",
				record: "retained references",
				cause: { cause: { cause: { message: cause } } },
			});
			expect(database.prepare("SELECT record FROM active_use").get()?.["record"]).toBe(before);
		});
	});

	it("does not treat an installed directory and permanent claim as publication membership", async () => {
		await withReferenceStore(async (root) => {
			const first = await seedReferenceVersion(root, "first", "installed");
			await seedReferenceVersion(root, "second");
			await expect(
				root.run((scope) => new ActiveUses(root).use(scope, first.version.ref, async () => {})),
			).rejects.toStrictEqual(new PublishedReferenceMissingError(first.version.ref));
			await expect(readdir(root.versionPath(first.version.ref))).resolves.toStrictEqual([
				"files",
				"installed.json",
				"intent.json",
			]);
		});
	});

	it("fails closed when a publication receipt is lost despite installed version evidence", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			removePublication(root, version.ref);
			const names = await readdir(root.versionPath(version.ref));
			await expect(
				root.run((scope) => new ActiveUses(root).use(scope, version.ref, async () => {})),
			).rejects.toStrictEqual(
				new StorageRecordError(
					"published reference",
					new InputValidationError("Installed version has no publication reservation"),
				),
			);
			await expect(readdir(root.versionPath(version.ref))).resolves.toStrictEqual(names);
			expect(inspectPins(root)).toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				revision: 0,
				records: [],
			});
		});
	});

	it("does not hide a symlinked versions directory when the publication receipt is missing", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const paths = root.artefactPaths(version.ref.artefactId);
			removePublication(root, version.ref);
			await rm(paths.versions, { recursive: true });
			await symlink(root.paths.temporary, paths.versions);
			await expect(
				root.run((scope) => new ActiveUses(root).use(scope, version.ref, async () => {})),
			).rejects.toBeInstanceOf(UnsafeStoreEntryError);
		});
	});

	it("does not hide an inaccessible versions directory when the publication receipt is missing", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const paths = root.artefactPaths(version.ref.artefactId);
			removePublication(root, version.ref);
			await chmod(paths.versions, 0o000);
			try {
				await expect(
					root.run((scope) => new ActiveUses(root).use(scope, version.ref, async () => {})),
				).rejects.toBeInstanceOf(StorageIoError);
			} finally {
				await chmod(paths.versions, 0o700);
			}
		});
	});

	it.each([
		{ state: "allocated", offset: 0 },
		{ state: "never-allocated", offset: 1 },
	])("reports an unpublished $state version as missing", async ({ offset }) => {
		await withReferenceStore(async (root) => {
			const claim = await root.run((scope) => allocateReference(root, referenceOperation(root), scope));
			const ref = { ...claim.ref, version: claim.ref.version + offset };
			await expect(root.run((scope) => new ActiveUses(root).use(scope, ref, async () => {}))).rejects.toStrictEqual(
				new PublishedReferenceMissingError(ref),
			);
			expect(inspectPins(root)).toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				revision: 0,
				records: [],
			});
		});
	});

	it("rejects a corrupt unpublished reservation", async () => {
		await withReferenceStore(async (root) => {
			const claim = await root.run((scope) => allocateReference(root, referenceOperation(root), scope));
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			expect(database.prepare("UPDATE operation SET receipt = receipt || ' '").run().changes).toBe(1);
			await expect(
				root.run((scope) => new ActiveUses(root).use(scope, claim.ref, async () => {})),
			).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it("checks the actual permanent publication operation rather than directory existence", async () => {
		await withReferenceStore(async (root) => {
			const { version, operation } = await seedReferenceVersion(root);
			const path = root.versionPath(version.ref);
			const record = join(path, "installed.json");
			const text = await readFile(record, "utf8");
			await writeFile(record, text.replace(operation.operationId, newOperationId()));
			await expect(
				root.run((scope) => new ActiveUses(root).use(scope, version.ref, async () => {})),
			).rejects.toStrictEqual(new VersionEnvelopeError("mismatch", path));
		});
	});

	it.each(["envelope", "bundle"] as const)(
		"requires actual checked %s metadata before acquiring a pin",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { version } = await seedReferenceVersion(root);
				const expected = await corruptMetadata(root, version, kind);
				await expect(
					root.run((scope) => new ActiveUses(root).use(scope, version.ref, async () => {})),
				).rejects.toStrictEqual(expected);
				expect(inspectPins(root)).toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 0,
					records: [],
				});
			});
		},
	);

	it("joins bounded independent native probes across many actual dead owners", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const receipt = await root.run((scope) =>
				uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref))),
			);
			const leases = await Promise.all(Array.from({ length: 64 }, () => RuntimeLease.open(root.paths.leases)));
			try {
				await Promise.all(leases.map((lease) => lease.close()));
				const records = await Promise.all(
					leases.map(async (lease) => {
						const ownerFile = await readExistingRuntimeLeaseIdentity(root.paths.leases, lease.id);
						assert.ok(ownerFile);
						return { ...receipt.record, id: randomUUID(), ownerNonce: lease.id, ownerFile };
					}),
				);
				replacePins(root, records);
				const names = await readdir(root.paths.leases);
				let attempts = 0;
				const probe = new KernelLocks(probeFilesystem, {
					tryLock: (descriptor) => {
						attempts += 1;
						return nativeLocks.tryLock(descriptor);
					},
				});
				const reaped = await root.run((scope) =>
					new ActiveUses(root, { probe }).fenced(scope, (fence) => fence.reap()),
				);
				expect({ reaped, attempts, names: await readdir(root.paths.leases) }).toStrictEqual({
					reaped: { revision: 65, removed: records },
					attempts: 64,
					names,
				});
			} finally {
				await Promise.all(leases.map((lease) => lease.close()));
			}
		});
	});

	it("admits old publication metadata without reopening a removed operation capture", async () => {
		await withReferenceStore(async (root) => {
			const { version, operation } = await seedReferenceVersion(root);
			await rm(root.operationPaths(operation).capture, { recursive: true });
			await expect(
				root.run((scope) =>
					new ActiveUses(root).use(scope, version.ref, (record) => Promise.resolve(record.libraryBundleId)),
				),
			).resolves.toBe(version.libraryBundleId);
		});
	});
});
