import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { VersionInfo } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { decodeArtefactManifest } from "../../src/domain/storage-model.ts";
import { replaceAtomicText } from "../../src/storage/atomic-file.ts";
import { LibraryBundleEvidenceError } from "../../src/storage/library-bundles.ts";
import {
	ReferenceConflictError,
	ReferenceProtectionError,
	RetainedReferences,
} from "../../src/storage/retained-references.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { VersionEnvelopeError } from "../../src/storage/version-envelopes.ts";
import { allocation, emptyManifest, publishedManifest } from "../domain/storage-model-fixtures.ts";
import {
	pendingReference,
	referenceOperation,
	seedReferenceVersion,
	withReferenceStore,
} from "./retained-reference-fixtures.ts";

const [publication] = publishedManifest().publications;
const { binding } = publication;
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
	if (fault === "claim") {
		await writeFile(
			root.allocationPath(version.ref),
			JSON.stringify({ schemaVersion: 1, ref: version.ref, operation: referenceOperation(root) }),
		);
		return new VersionEnvelopeError("mismatch", root.allocationPath(version.ref));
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
	const paths = root.artefactPaths(version.ref.artefactId);
	const manifest: unknown = JSON.parse(await readFile(paths.manifest, "utf8"));
	const checked = decodeArtefactManifest(manifest, root.identity.storageId, version.ref.artefactId);
	const value =
		fault === "unlisted"
			? { ...checked, head: undefined, versions: [], publications: [] }
			: { ...checked, storageId: allocation.operation.storageId };
	await replaceAtomicText(paths.directory, "manifest.json", JSON.stringify(value));
	return fault === "unlisted"
		? new StorageRecordError("published reference", new InputValidationError("Version is not a manifest member"))
		: new StorageRecordError(
				"artefact manifest",
				new InputValidationError("Manifest scope or format does not match its location"),
			);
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
				ledger.run(admission, (fence, scope) =>
					new VersionAllocations(root).run(allocation.ref.artefactId, operation, scope, () =>
						fence.retainPendingPublication(request),
					),
				),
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
			).rejects.toStrictEqual(
				new StorageRecordError("published reference", new InputValidationError("Version is not a manifest member")),
			);
		});
	});

	it("permanently excludes pending and published acquisitions after tombstoning", async () => {
		await withReferenceStore(async (root) => {
			const operation = referenceOperation(root);
			const claim = await root.run((scope) =>
				new VersionAllocations(root).allocate(allocation.ref.artefactId, operation, scope),
			);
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

	it.each(["claim", "intent", "installed", "bundle", "bundle-id", "unlisted", "wrong-store"])(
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

	it("tombstones an unretained installed staging version without deleting its content", async () => {
		await withReferenceStore(async (root) => {
			const { version, operation } = await seedReferenceVersion(root);
			const receipt = await root.run((admission) =>
				new RetainedReferences(root).run(admission, (fence, scope) =>
					new VersionAllocations(root).run(version.ref.artefactId, operation, scope, async (_claim, paths) => {
						const manifest = decodeArtefactManifest(
							{ ...emptyManifest, storageId: root.identity.storageId },
							root.identity.storageId,
							version.ref.artefactId,
						);
						await replaceAtomicText(paths.directory, "manifest.json", JSON.stringify(manifest));
						return fence.tombstoneUnretained(version.ref);
					}),
				),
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
			await root.run((scope) =>
				new VersionAllocations(root).allocate(allocation.ref.artefactId, referenceOperation(root), scope),
			);
			await expect(
				root.run((scope) =>
					new RetainedReferences(root).run(scope, (fence) =>
						fence.retainPendingPublication(pendingReference(referenceOperation(root))),
					),
				),
			).rejects.toStrictEqual(new VersionEnvelopeError("mismatch", root.allocationPath(allocation.ref)));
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
