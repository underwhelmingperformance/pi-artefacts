import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { decodeArtefactManifest } from "../../src/domain/storage-model.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { replaceAtomicText } from "../../src/storage/atomic-file.ts";
import { LibraryBundles, libraryBundleInfo } from "../../src/storage/library-bundles.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { SealedCaptures, sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { VersionEnvelopes } from "../../src/storage/version-envelopes.ts";

const [directory] = process.argv.slice(2);
const artefact = parseIdentifier("artefact", "artefact_11111111-1111-4111-8111-111111111111");
const binding = parseIdentifier("binding", "binding_11111111-1111-4111-8111-111111111111");
const generation = parseIdentifier("generation", "generation_11111111-1111-4111-8111-111111111111");
if (directory === undefined || !artefact.ok || !binding.ok || !generation.ok) {
	throw new Error("Expected temporary storage and valid fixture identifiers");
}
const root = await StoreRoot.open(join(directory, "references"));
try {
	await root.run(async (admission) => {
		const operation = {
			storageId: root.identity.storageId,
			sessionId: "packed",
			consumerId: "smoke",
			operationId: newOperationId(),
		};
		const operationLock = await root.locks.acquire(root.operationPaths(operation).lock);
		try {
			await operationLock.run(async () => {
				const ledger = new RetainedReferences(root);
				const allocations = new VersionAllocations(root);
				const envelopes = new VersionEnvelopes(root);
				const capture = await new SealedCaptures(root).create(
					operation,
					[{ path: "index.html", content: { kind: "utf8", text: "offline" } }],
					admission,
				);
				const inventory = sealedCaptureInfo(capture);
				const prepared = await envelopes.prepare(capture, admission);
				const libraries = [{ path: "runtime.js", content: { kind: "utf8", text: "runtime" } }];
				const libraryBundleId = parseCaptureInventory(OwnedFiles.inventoryOf(new OwnedFiles(libraries))).digest;
				const pending = await ledger.run(admission, (fence, scope) =>
					allocations.run(artefact.value, operation, scope, (claim) =>
						fence.retainPendingPublication({
							id: "pending",
							operation,
							ref: claim.ref,
							inventoryDigest: inventory.digest,
							libraryBundleId,
						}),
					),
				);
				assert.equal(
					libraryBundleInfo(await new LibraryBundles(root).ensure(libraries, admission)).id,
					libraryBundleId,
				);
				const installed = await allocations.run(artefact.value, operation, admission, (claim, _paths, scope) =>
					envelopes.install(prepared, claim, scope),
				);
				const { ref } = installed;
				await ledger.run(admission, (fence, scope) =>
					allocations.run(artefact.value, operation, scope, async (_claim, paths) => {
						const manifest = decodeArtefactManifest(
							{
								schemaVersion: 1,
								storageId: root.identity.storageId,
								id: artefact.value,
								revision: 1,
								format: "html",
								title: "Packed",
								description: "Offline smoke",
								workspaceId: "packed",
								sessionId: "packed",
								head: ref,
								versions: [
									{
										ref,
										title: "Packed",
										versionDescription: "First",
										createdAt: "2026-07-01T00:00:00.000Z",
										sha256: inventory.digest,
										files: installed.files.map(({ path, bytes, sha256 }) => ({
											path,
											bytes,
											sha256,
											mediaType: "text/html",
										})),
										libraryBundleId,
									},
								],
								publications: [
									{
										operation,
										requestDigest: "a".repeat(64),
										ref,
										binding: {
											id: binding.value,
											artefactId: artefact.value,
											generation: generation.value,
											selectedVersion: ref,
											feedback: { kind: "pi", sessionId: "packed", bindingId: binding.value },
										},
										registry: { status: "pending", recordId: "packed-record", reason: "transition" },
									},
								],
							},
							root.identity.storageId,
							artefact.value,
						);
						await replaceAtomicText(paths.directory, "manifest.json", JSON.stringify(manifest));
						const receipt = await fence.retainPublished({
							id: "history",
							owner: {
								kind: "history",
								sessionId: "packed",
								bindingId: binding.value,
								generation: generation.value,
								recordId: "packed-record",
							},
							ref,
						});
						assert.equal(receipt.record.target.libraryBundleId, pending.record.target.libraryBundleId);
					}),
				);
				const unusedOperation = { ...operation, operationId: newOperationId() };
				await ledger.run(admission, (fence, scope) =>
					allocations.run(artefact.value, unusedOperation, scope, (claim) => fence.tombstoneUnretained(claim.ref)),
				);
			});
		} finally {
			await operationLock.close();
		}
	});
} finally {
	await root.close();
}
const restarted = await StoreRoot.open(root.path);
try {
	const snapshot = await restarted.run((scope) =>
		new RetainedReferences(restarted).run(scope, (fence) => fence.inspect()),
	);
	assert.equal(snapshot.revision, 2);
	assert.deepStrictEqual(snapshot.tombstones, { revision: 1, refs: [{ artefactId: artefact.value, version: 2 }] });
	const [reference] = snapshot.records;
	if (!reference) {
		throw new Error("Expected smoke publication reference");
	}
	const active = new ActiveUses(restarted);
	const used = await restarted.run((admission) =>
		active.use(admission, reference.target.ref, (record, scope) =>
			scope.track(() => readFile(join(restarted.versionPath(record.ref), "files", "index.html"), "utf8")),
		),
	);
	assert.equal(used, "offline");
	assert.deepStrictEqual(await restarted.run((scope) => active.fenced(scope, (fence) => fence.inspect())), {
		schemaVersion: 1,
		storageId: restarted.identity.storageId,
		revision: 2,
		records: [],
	});
	const pin = active.prepare(reference.target.ref);
	const receipt = await restarted.run((scope) => active.fenced(scope, (fence) => fence.acquire(pin)));
	await restarted.close();
	const reaper = await StoreRoot.open(root.path);
	try {
		const reaped = await reaper.run((scope) => new ActiveUses(reaper).fenced(scope, (fence) => fence.reap()));
		assert.deepStrictEqual(reaped, { revision: 4, removed: [receipt.record] });
		assert.deepStrictEqual(
			await reaper.run((scope) => new ActiveUses(reaper).fenced(scope, (fence) => fence.inspect())),
			{
				schemaVersion: 1,
				storageId: reaper.identity.storageId,
				revision: 4,
				records: [],
			},
		);
		console.log(
			JSON.stringify({
				kinds: snapshot.records.map((record) => record.owner.kind),
				historyCoverage: snapshot.historyCoverage,
				tombstones: snapshot.tombstones.refs.length,
				activeUses: { used, reaped: reaped.removed.length },
			}),
		);
	} finally {
		await reaper.close();
	}
} finally {
	await restarted.close();
}
