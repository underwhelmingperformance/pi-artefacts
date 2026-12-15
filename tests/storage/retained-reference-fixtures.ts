import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { ArtefactId, VersionInfo, VersionRef } from "../../src/api/types.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { ownPublication } from "../../src/domain/publication.ts";
import type { PublicationRecord } from "../../src/domain/publication.ts";
import type { AllocationClaim, OperationKey } from "../../src/domain/storage-model.ts";
import type { LockScope } from "../../src/storage/kernel-lock.ts";
import { LibraryBundles } from "../../src/storage/library-bundles.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { SealedCaptures } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import type { StoreRootOptions } from "../../src/storage/store-root.ts";
import { VersionEnvelopes } from "../../src/storage/version-envelopes.ts";
import { allocation, binding } from "../domain/storage-model-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";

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

export function removePublication(root: StoreRoot, ref: VersionRef): void {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
	const removed = database
		.prepare("DELETE FROM operation WHERE kind = 'publish' AND artefact = ? AND version = ?")
		.run(ref.artefactId, ref.version);
	if (removed.changes !== 1) {
		throw new Error("Expected one published version");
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

interface ReferenceOptions {
	readonly artefactId?: ArtefactId;
	readonly text?: string;
	readonly libraryText?: string;
}

function referenceFiles(path: string, text: string) {
	return [{ path, content: { kind: "utf8", text } }] as const;
}

export async function reserveReference(
	root: StoreRoot,
	operation: OperationKey,
	scope: LockScope,
	{ artefactId = binding.artefactId, text = "original", libraryText = text }: ReferenceOptions = {},
): Promise<PublicationRecord> {
	const store = root.publications(scope);
	const head = await store.head(artefactId);
	const input = publicationInput();
	const current = {
		...binding,
		artefactId,
		generation: draftIdentifier("generation", `generation_${randomUUID()}`),
		...(head && { selectedVersion: head.ref }),
	};
	const bundle = new OwnedFiles(referenceFiles("runtime.js", libraryText));
	const owned = ownPublication(
		{
			operationId: operation.operationId,
			origin: {
				...input.origin,
				sessionId: operation.sessionId,
				consumerId: operation.consumerId,
				bindingGeneration: current.generation,
			},
			request: {
				...input.request,
				expectedBindingGeneration: current.generation,
				...(head && { base_version: head.ref.version }),
				source: { kind: "files", files: referenceFiles("index.html", text) },
			},
			bundle: { files: bundle, digest: parseCaptureInventory(OwnedFiles.inventoryOf(bundle)).digest },
		},
		root.identity.storageId,
		root.modelLimits,
	);
	const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(owned.files));
	const record = await store.reserve({
		state: "reserved",
		binding: current,
		operation,
		origin: owned.origin,
		requestDigest: owned.requestDigest,
		...(head ? { base_version: head.ref.version } : { initialArtefact: input.initialArtefact }),
		generation: draftIdentifier("generation", `generation_${randomUUID()}`),
		version: {
			title: input.initialArtefact.title,
			versionDescription: owned.request.versionDescription,
			createdAt: "2026-07-01T00:00:00.000Z",
			libraryBundleId: owned.bundleDigest,
			sha256: inventory.digest,
			files: inventory.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256, mediaType: "text/html" })),
		},
	});
	if (record.state !== "reserved") {
		throw new Error("Expected a reserved publication");
	}
	return record;
}

export async function allocateReference(
	root: StoreRoot,
	operation: OperationKey,
	scope: LockScope,
	options?: ReferenceOptions,
): Promise<AllocationClaim> {
	const record = await reserveReference(root, operation, scope, options);
	return { schemaVersion: 1, operation, ref: record.result.version.ref };
}

export function seedReferenceVersion(
	root: StoreRoot,
	text = "original",
	state: "installed" | "committed" = "committed",
): Promise<{ readonly version: VersionInfo; readonly operation: OperationKey }> {
	const operation = referenceOperation(root);
	return root.run(async (admission) => {
		const lock = await root.locks.acquire(root.operationPaths(operation).lock);
		try {
			return await lock.run(async (scope) => {
				const reservation = await reserveReference(root, operation, scope, { text });
				const { version } = reservation.result;
				const capture = await new SealedCaptures(root).create(operation, referenceFiles("index.html", text), scope);
				const captured = await root.publications(scope).capture(reservation, version);
				await new LibraryBundles(root).ensure(referenceFiles("runtime.js", text), scope);
				const envelopes = new VersionEnvelopes(root);
				const prepared = await envelopes.prepare(capture, scope);
				await envelopes.install(prepared, { schemaVersion: 1, ref: version.ref, operation }, scope);
				if (state === "committed") {
					const gate = Object.assign(new PublicationProtocol(), {
						binding: reservation.binding,
						revision: 1,
						signal: undefined,
					});
					await new RetainedReferences(root).run(scope, (_fence, fenceScope) =>
						root.publications(fenceScope).commit(captured, gate),
					);
				}
				return { version, operation };
			}, admission.signal);
		} finally {
			await lock.close();
		}
	});
}
