import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { VersionInfo } from "../../src/api/types.ts";
import { decodeArtefactManifest } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { readAtomicText, replaceAtomicText } from "../../src/storage/atomic-file.ts";
import { LibraryBundles, libraryBundleInfo } from "../../src/storage/library-bundles.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { SealedCaptures } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import type { StoreRootOptions } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { VersionEnvelopes } from "../../src/storage/version-envelopes.ts";
import { allocation, publishedManifest } from "../domain/storage-model-fixtures.ts";

export async function withReferenceStore(
	use: (root: StoreRoot) => Promise<void>,
	options?: StoreRootOptions,
): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "artefacts-references-"));
	const root = await StoreRoot.open(join(directory, "store"), options);
	try {
		await use(root);
	} finally {
		await root.close();
		await rm(directory, { recursive: true, force: true });
	}
}

export function referenceOperation(root: StoreRoot): OperationKey {
	return { ...allocation.operation, storageId: root.identity.storageId, operationId: newOperationId() };
}

export function pendingReference(operation: OperationKey, id = "pending", version = 1) {
	return {
		id,
		operation,
		ref: { ...allocation.ref, version },
		inventoryDigest: "a".repeat(64),
		libraryBundleId: "b".repeat(64),
	};
}

/** Seeds checked publication metadata under the real fence and artefact lock, without a publisher implementation. */
export function seedReferenceVersion(
	root: StoreRoot,
	text = "original",
): Promise<{ readonly version: VersionInfo; readonly operation: OperationKey }> {
	const operation = referenceOperation(root);
	return root.run(async (admission) => {
		const lock = await root.locks.acquire(root.operationPaths(operation).lock);
		try {
			return await lock.run(async () => {
				const bundle = await new LibraryBundles(root).ensure(
					[{ path: "runtime.js", content: { kind: "utf8", text } }],
					admission,
				);
				const capture = await new SealedCaptures(root).create(
					operation,
					[{ path: "index.html", content: { kind: "utf8", text } }],
					admission,
				);
				const envelopes = new VersionEnvelopes(root);
				const prepared = await envelopes.prepare(capture, admission);
				const allocations = new VersionAllocations(root);
				const installed = await allocations.run(
					allocation.ref.artefactId,
					operation,
					admission,
					(claim, _paths, scope) => envelopes.install(prepared, claim, scope),
				);
				return new RetainedReferences(root).run(admission, (_fence, fenceScope) =>
					allocations.run(allocation.ref.artefactId, operation, fenceScope, async (claim, paths) => {
						const template = publishedManifest();
						const version: VersionInfo = {
							...template.versions[0],
							ref: claim.ref,
							sha256: installed.digest,
							files: installed.files.map(({ path, bytes, sha256 }) => ({
								path,
								bytes,
								sha256,
								mediaType: "text/html",
							})),
							libraryBundleId: libraryBundleInfo(bundle).id,
						};
						const publication = {
							...template.publications[0],
							operation,
							ref: claim.ref,
						};
						const stored = await readAtomicText(paths.directory, "manifest.json", 16_777_216);
						const previous =
							stored.status === "found"
								? decodeArtefactManifest(JSON.parse(stored.text), root.identity.storageId, claim.ref.artefactId)
								: undefined;
						const manifest = decodeArtefactManifest(
							{
								...template,
								storageId: root.identity.storageId,
								revision: (previous?.revision ?? 0) + 1,
								head: claim.ref,
								versions: [...(previous?.versions ?? []), version],
								publications: [...(previous?.publications ?? []), publication],
							},
							root.identity.storageId,
							claim.ref.artefactId,
						);
						await replaceAtomicText(paths.directory, "manifest.json", JSON.stringify(manifest));
						return { version, operation };
					}),
				);
			});
		} finally {
			await lock.close();
		}
	});
}
