import { randomUUID } from "node:crypto";
import { chmod, cp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { VersionInfo } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ReferenceConflictError } from "../../src/domain/retained-reference.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { decodeArtefactManifest } from "../../src/domain/storage-model.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { replaceAtomicText } from "../../src/storage/atomic-file.ts";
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
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { VersionEnvelopeError } from "../../src/storage/version-envelope-evidence.ts";
import { allocation } from "../domain/storage-model-fixtures.ts";
import { referenceOperation, seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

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
			await writeFile(join(root.paths.activeUses, "pins.json"), JSON.stringify(snapshot), { mode: 0o600 });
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
			const snapshot = { schemaVersion: 1, storageId: root.identity.storageId, revision: 1, records };
			await writeFile(join(root.paths.activeUses, "pins.json"), JSON.stringify(snapshot), { mode: 0o600 });
			await root.close();
			const restarted = await StoreRoot.open(root.path);
			try {
				await expect(probeExistingRuntimeLease(restarted.paths.leases, root.leaseId)).resolves.toBe("free");
				await expect(
					restarted.run((scope) => new ActiveUses(restarted).fenced(scope, (fence) => fence.reap())),
				).resolves.toStrictEqual({ revision: 1, removed: [] });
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
				await writeFile(join(root.paths.activeUses, "pins.json"), JSON.stringify(snapshot), { mode: 0o600 });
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
			const before = JSON.stringify({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				revision: 1,
				records: [record],
			});
			const path = join(root.paths.activeUses, "pins.json");
			await writeFile(path, before, { mode: 0o600 });
			await expect(
				root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.reap())),
			).rejects.toStrictEqual(new StorageRecordError("active uses", new InputValidationError(cause)));
			await expect(readFile(path, "utf8")).resolves.toBe(before);
		});
	});

	it("does not treat an installed directory and permanent claim as publication membership", async () => {
		await withReferenceStore(async (root) => {
			const first = await seedReferenceVersion(root, "first");
			await seedReferenceVersion(root, "second");
			const paths = root.artefactPaths(first.version.ref.artefactId);
			await root.run((scope) =>
				new ActiveUses(root).fenced(scope, async () => {
					const manifest = decodeArtefactManifest(
						JSON.parse(await readFile(paths.manifest, "utf8")),
						root.identity.storageId,
						first.version.ref.artefactId,
					);
					const replacement = decodeArtefactManifest(
						{
							...manifest,
							revision: manifest.revision + 1,
							versions: manifest.versions.filter((entry) => entry.ref.version !== first.version.ref.version),
							publications: manifest.publications.filter((entry) => entry.ref.version !== first.version.ref.version),
						},
						root.identity.storageId,
						first.version.ref.artefactId,
					);
					await replaceAtomicText(paths.directory, "manifest.json", JSON.stringify(replacement));
				}),
			);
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

	it("fails closed when a manifest is lost despite installed version evidence", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			await rm(root.artefactPaths(version.ref.artefactId).manifest);
			const names = await readdir(root.versionPath(version.ref));
			await expect(
				root.run((scope) => new ActiveUses(root).use(scope, version.ref, async () => {})),
			).rejects.toStrictEqual(
				new StorageRecordError(
					"published reference",
					new InputValidationError("Missing manifest with version installation evidence"),
				),
			);
			await expect(readdir(root.versionPath(version.ref))).resolves.toStrictEqual(names);
			await expect(readdir(root.paths.activeUses)).resolves.toStrictEqual([]);
		});
	});

	it("does not hide a symlinked versions directory behind an absent manifest", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const paths = root.artefactPaths(version.ref.artefactId);
			await rm(paths.manifest);
			await rm(paths.versions, { recursive: true });
			await symlink(paths.allocations, paths.versions);
			await expect(
				root.run((scope) => new ActiveUses(root).use(scope, version.ref, async () => {})),
			).rejects.toBeInstanceOf(UnsafeStoreEntryError);
		});
	});

	it("does not hide an inaccessible versions directory behind an absent manifest", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const paths = root.artefactPaths(version.ref.artefactId);
			await rm(paths.manifest);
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
	])("reports an unpublished $state version without a manifest as missing", async ({ offset }) => {
		await withReferenceStore(async (root) => {
			const claim = await root.run((scope) =>
				new VersionAllocations(root).allocate(allocation.ref.artefactId, referenceOperation(root), scope),
			);
			const ref = { ...claim.ref, version: claim.ref.version + offset };
			await expect(root.run((scope) => new ActiveUses(root).use(scope, ref, async () => {}))).rejects.toStrictEqual(
				new PublishedReferenceMissingError(ref),
			);
			await expect(readdir(root.paths.activeUses)).resolves.toStrictEqual([]);
		});
	});

	it("does not hide corrupt allocation metadata behind an absent manifest", async () => {
		await withReferenceStore(async (root) => {
			const claim = await root.run((scope) =>
				new VersionAllocations(root).allocate(allocation.ref.artefactId, referenceOperation(root), scope),
			);
			await writeFile(root.allocationPath(claim.ref), "{}");
			await expect(
				root.run((scope) => new ActiveUses(root).use(scope, claim.ref, async () => {})),
			).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it("checks the actual permanent publication operation rather than directory existence", async () => {
		await withReferenceStore(async (root) => {
			const { version, operation } = await seedReferenceVersion(root);
			const path = root.allocationPath(version.ref);
			await writeFile(
				path,
				JSON.stringify({
					schemaVersion: 1,
					ref: version.ref,
					operation: { ...operation, operationId: newOperationId() },
				}),
				{ mode: 0o600 },
			);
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
				await expect(readdir(root.paths.activeUses)).resolves.toStrictEqual([]);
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
					leases.map(async (lease) => ({
						...receipt.record,
						id: randomUUID(),
						ownerNonce: lease.id,
						ownerFile: await readExistingRuntimeLeaseIdentity(root.paths.leases, lease.id),
					})),
				);
				await writeFile(
					join(root.paths.activeUses, "pins.json"),
					JSON.stringify({ schemaVersion: 1, storageId: root.identity.storageId, revision: 1, records }),
					{ mode: 0o600 },
				);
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
					reaped: { revision: 2, removed: records },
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
