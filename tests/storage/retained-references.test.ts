import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { VersionInfo } from "../../src/api/types.ts";
import { LibraryBundleEvidenceError } from "../../src/storage/library-bundles.ts";
import { PublishedReferenceMissingError } from "../../src/storage/retained-reference-metadata.ts";
import {
	ReferenceConflictError,
	ReferenceProtectionError,
	RetainedReferences,
} from "../../src/storage/retained-references.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionEnvelopeError } from "../../src/storage/version-envelopes.ts";
import { allocation, binding } from "../domain/storage-model-fixtures.ts";
import {
	allocateReference,
	pendingReference,
	referenceOperation,
	seedReferenceVersion,
	withReferenceStore,
} from "./retained-reference-fixtures.ts";

const owners = [
	{
		kind: "history",
		sessionId: "session",
		bindingId: binding.id,
		generation: binding.generation,
		recordId: "source-record",
	},
	{
		kind: "draft",
		sessionId: "session",
		draftId: "draft_11111111-1111-4111-8111-111111111111",
		generation: binding.generation,
		recordId: "draft-source",
	},
	{ kind: "operation", operation: allocation.operation },
	{
		kind: "feedback",
		sessionId: "session",
		batchId: "batch_11111111-1111-4111-8111-111111111111",
		submissionId: "submitted",
	},
	{ kind: "last-good", viewerId: "viewer", bindingId: binding.id, promotionId: "promotion" },
	{ kind: "last-good", viewerId: "version-viewer", promotionId: "promotion" },
];

function checkedFixtureOwner(owner: { readonly kind: string }, operation: unknown) {
	return owner.kind === "operation" ? { kind: owner.kind, operation } : owner;
}

async function corruptAuthority(root: StoreRoot, version: VersionInfo, fault: string): Promise<Error> {
	if (fault === "claim" || fault === "wrong-store") {
		const directory = root.versionPath(version.ref);
		const path = join(directory, "intent.json");
		const record = await readFile(path, "utf8");
		const claim = await root.run((scope) => root.publications(scope).claim(version.ref));
		if (!claim) {
			throw new Error("Expected a permanent publication claim");
		}
		const changed =
			fault === "claim"
				? record.replace(claim.operation.operationId, referenceOperation(root).operationId)
				: record.replace(root.identity.storageId, allocation.operation.storageId);
		await writeFile(path, changed);
		return new VersionEnvelopeError(fault === "claim" ? "mismatch" : "corrupt", directory);
	}
	if (fault === "intent" || fault === "installed") {
		await writeFile(join(root.versionPath(version.ref), `${fault}.json`), "{}");
		return new VersionEnvelopeError("corrupt", root.versionPath(version.ref));
	}
	if (fault === "bundle" || fault === "bundle-id") {
		const path = join(root.paths.libraries, version.libraryBundleId, "sealed.json");
		if (fault === "bundle") {
			await writeFile(path, "{}");
		} else {
			const descriptor: unknown = JSON.parse(await readFile(path, "utf8"));
			await writeFile(path, JSON.stringify(descriptor).replace(version.libraryBundleId, "f".repeat(64)));
		}
		return new LibraryBundleEvidenceError("corrupt", join(root.paths.libraries, version.libraryBundleId));
	}
	throw new Error("Unexpected publication fault");
}

function inspect(root: StoreRoot) {
	return root.run((admission) => new RetainedReferences(root).run(admission, (fence) => fence.inspect()));
}

describe("retained references", () => {
	it.each(owners)(
		"persists and replays $kind evidence after restart without reopening the completed capture",
		async (owner) => {
			await withReferenceStore(async (root) => {
				const { version, operation } = await seedReferenceVersion(root);
				const checkedOwner = checkedFixtureOwner(owner, operation);
				const request = { id: "reference", owner: checkedOwner, ref: version.ref };
				const retain = (store: StoreRoot) =>
					store.run((admission) =>
						new RetainedReferences(store).run(admission, (fence) => fence.retainPublished(request)),
					);
				const expected = {
					revision: 1,
					record: {
						id: "reference",
						owner: checkedOwner,
						target: { kind: "published", ref: version.ref, libraryBundleId: version.libraryBundleId },
					},
				};
				await expect(retain(root)).resolves.toStrictEqual(expected);
				await rm(root.operationPaths(operation).capture, { recursive: true });
				await root.close();
				const restarted = await StoreRoot.open(root.path);
				try {
					await expect(retain(restarted)).resolves.toStrictEqual(expected);
					await expect(inspect(restarted)).resolves.toStrictEqual({
						schemaVersion: 1,
						storageId: root.identity.storageId,
						revision: 1,
						records: [expected.record],
						tombstones: { revision: 0, refs: [] },
						historyCoverage: "unknown",
					});
				} finally {
					await restarted.close();
				}
			});
		},
	);

	it("retains the older member's distinct bundle rather than the current head's bundle", async () => {
		await withReferenceStore(async (root) => {
			const old = await seedReferenceVersion(root, "old bundle");
			const head = await seedReferenceVersion(root, "new bundle");
			expect(old.version.libraryBundleId).not.toBe(head.version.libraryBundleId);
			const ledger = new RetainedReferences(root);
			const receipt = await root.run((admission) =>
				ledger.run(admission, (fence) => fence.retainPublished({ id: "old", owner: owners[0], ref: old.version.ref })),
			);
			expect(receipt).toStrictEqual({
				revision: 1,
				record: {
					id: "old",
					owner: owners[0],
					target: { kind: "published", ref: old.version.ref, libraryBundleId: old.version.libraryBundleId },
				},
			});
			await expect(
				root.run((admission) =>
					ledger.run(admission, (fence) =>
						fence.retainPublished({ id: "old", owner: owners[0], ref: head.version.ref }),
					),
				),
			).rejects.toStrictEqual(new ReferenceConflictError("old"));
			await expect(inspect(root)).resolves.toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				revision: 1,
				records: [receipt.record],
				tombstones: { revision: 0, refs: [] },
				historyCoverage: "unknown",
			});
		});
	});

	it("baseline protects every listed version even with no feature-specific record", async () => {
		await withReferenceStore(async (root) => {
			const old = await seedReferenceVersion(root, "old");
			await seedReferenceVersion(root, "head");
			await expect(
				root.run((admission) =>
					new RetainedReferences(root).run(admission, (fence) => fence.tombstoneUnretained(old.version.ref)),
				),
			).rejects.toStrictEqual(new ReferenceProtectionError("published", old.version.ref));
			await expect(inspect(root)).resolves.toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				revision: 0,
				records: [],
				tombstones: { revision: 0, refs: [] },
				historyCoverage: "unknown",
			});
		});
	});

	it("protects a permanent claim before installation, without treating it as published", async () => {
		await withReferenceStore(async (root) => {
			const operation = referenceOperation(root);
			const request = pendingReference(operation);
			const ledger = new RetainedReferences(root);
			const record = await root.run((admission) =>
				ledger.run(admission, async (fence, scope) => {
					await allocateReference(root, operation, scope);
					return fence.retainPendingPublication(request);
				}),
			);
			const expected = {
				revision: 1,
				record: {
					id: request.id,
					owner: { kind: "operation", operation },
					target: {
						kind: "pending-publication",
						ref: request.ref,
						libraryBundleId: request.libraryBundleId,
						inventoryDigest: request.inventoryDigest,
					},
				},
			};
			expect(record).toStrictEqual(expected);
			await expect(
				root.run((admission) => ledger.run(admission, (fence) => fence.retainPendingPublication(request))),
			).resolves.toStrictEqual(expected);
			await expect(
				root.run((admission) => ledger.run(admission, (fence) => fence.tombstoneUnretained(request.ref))),
			).rejects.toStrictEqual(new ReferenceProtectionError("retained", request.ref));
			await expect(
				root.run((admission) =>
					ledger.run(admission, (fence) => fence.retainPublished({ id: "read", owner: owners[0], ref: request.ref })),
				),
			).rejects.toStrictEqual(new PublishedReferenceMissingError(request.ref));
		});
	});

	it("permanently excludes pending and published acquisitions after tombstoning", async () => {
		await withReferenceStore(async (root) => {
			const operation = referenceOperation(root);
			const claim = await root.run((scope) => allocateReference(root, operation, scope));
			const tombstone = (store: StoreRoot) =>
				store.run((scope) => new RetainedReferences(store).run(scope, (fence) => fence.tombstoneUnretained(claim.ref)));
			await expect(tombstone(root)).resolves.toStrictEqual({ revision: 1, ref: claim.ref });
			await root.close();
			const restarted = await StoreRoot.open(root.path);
			try {
				await expect(tombstone(restarted)).resolves.toStrictEqual({ revision: 1, ref: claim.ref });
				await expect(
					restarted.run((scope) =>
						new RetainedReferences(restarted).run(scope, (fence) =>
							fence.retainPendingPublication(pendingReference(operation)),
						),
					),
				).rejects.toStrictEqual(new ReferenceProtectionError("tombstoned", claim.ref));
				await expect(
					restarted.run((scope) =>
						new RetainedReferences(restarted).run(scope, (fence) =>
							fence.retainPublished({ id: "late", owner: owners[0], ref: claim.ref }),
						),
					),
				).rejects.toStrictEqual(new ReferenceProtectionError("tombstoned", claim.ref));
			} finally {
				await restarted.close();
			}
		});
	});

	it.each(["claim", "intent", "installed", "bundle", "bundle-id", "wrong-store"])(
		"rejects inconsistent %s authority",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const { version } = await seedReferenceVersion(root);
				const request = { id: "history", owner: owners[0], ref: version.ref };
				const expected = await corruptAuthority(root, version, fault);
				await expect(
					root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.retainPublished(request))),
				).rejects.toStrictEqual(expected);
			});
		},
	);

	it("rejects a version installed before publication", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root, "original", "installed");
			const request = { id: "history", owner: owners[0], ref: version.ref };
			await expect(
				root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.retainPublished(request))),
			).rejects.toStrictEqual(new PublishedReferenceMissingError(version.ref));
		});
	});

	it("tombstones an unretained installed staging version without deleting its content", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root, "original", "installed");
			const receipt = await root.run((admission) =>
				new RetainedReferences(root).run(admission, (fence) => fence.tombstoneUnretained(version.ref)),
			);
			expect(receipt).toStrictEqual({ revision: 1, ref: version.ref });
			const payload = join(root.versionPath(version.ref), "files/index.html");
			await expect(readFile(payload, "utf8")).resolves.toBe("original");
		});
	});

	it("retains by bounded metadata without claiming authored or bundle payload verification", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			await writeFile(join(root.versionPath(version.ref), "files/index.html"), "corrupt payload");
			await writeFile(join(root.paths.libraries, version.libraryBundleId, "files/runtime.js"), "corrupt runtime");
			await expect(
				root.run((scope) =>
					new RetainedReferences(root).run(scope, (fence) =>
						fence.retainPublished({ id: "overprotect", owner: owners[0], ref: version.ref }),
					),
				),
			).resolves.toStrictEqual({
				revision: 1,
				record: {
					id: "overprotect",
					owner: owners[0],
					target: { kind: "published", ref: version.ref, libraryBundleId: version.libraryBundleId },
				},
			});
		});
	});

	it("rejects a pending claim from another operation and keeps the ledger empty", async () => {
		await withReferenceStore(async (root) => {
			await root.run((scope) => allocateReference(root, referenceOperation(root), scope));
			await expect(
				root.run((scope) =>
					new RetainedReferences(root).run(scope, (fence) =>
						fence.retainPendingPublication(pendingReference(referenceOperation(root))),
					),
				),
			).rejects.toStrictEqual(new VersionEnvelopeError("mismatch", root.versionPath(allocation.ref)));
			await expect(inspect(root)).resolves.toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				revision: 0,
				records: [],
				tombstones: { revision: 0, refs: [] },
				historyCoverage: "unknown",
			});
		});
	});
});
