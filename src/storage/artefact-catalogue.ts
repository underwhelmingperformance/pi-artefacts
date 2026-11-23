import { Buffer } from "node:buffer";

import { parseIdentifier } from "../api/identifiers.ts";
import type { ArtefactId, ArtefactSummary, Page, Scope, VersionInfo, VersionRef } from "../api/types.ts";
import { checkoutOwner } from "../domain/binding-checkout.ts";
import { bindingCreateOwner } from "../domain/binding-create.ts";
import { captureCleanupPayloadLayout, captureCleanupProofSlots, retiredDraftCopy } from "../domain/capture-cleanup.ts";
import type { CaptureCleanupRecord } from "../domain/capture-cleanup.ts";
import { copyAttachmentOwner } from "../domain/copy-attachment.ts";
import { InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope, publicationFields, publicationFollowsHead } from "../domain/publication.ts";
import type { StoredPublicationRecord } from "../domain/publication.ts";
import { attachmentOwner } from "../domain/reference-attachment.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import type { AllocationClaim, ArtefactManifest } from "../domain/storage-model.ts";
import {
	HEAD_TEXT_POLICY,
	HEAD_TEXT_SOURCE_BYTES,
	HeadTextEvidenceError,
	HeadTextLimitError,
	normaliseCatalogueText,
} from "./catalogue-head-text.ts";
import { DraftOwnerCorroboration } from "./draft-owner-corroboration.ts";
import { LockCancelledError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { DEFAULT_LIBRARY_BUNDLE_LIMITS } from "./library-bundles.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import { PublicationCommitReads, publicationCommitVersionDigest } from "./publication-commit.ts";
import type { PublicationCommitEvidence } from "./publication-commit.ts";
import { isCopyAttachment, isReferenceAttachment, PublicationOperationMissingError } from "./publication-namespace.ts";
import type { PublicationNamespace, PublicationOperationLimits, StoredOperation } from "./publication-namespace.ts";
import { publicationListingDigest } from "./publication-pages.ts";
import { readArtefactManifest, readArtefactManifestInDirectory } from "./retained-reference-metadata.ts";
import { mapDrained } from "./sealed-tree-io.ts";
import type { StoreRoot } from "./store-root.ts";
import { readAllocationClaims } from "./version-allocations.ts";
import { VersionEnvelopeError } from "./version-envelope-evidence.ts";

const MAX_USAGE_ALLOCATION_ENTRIES = 4096;

export interface CatalogueOrigin {
	readonly sessionId: string;
	readonly workspaceId: string;
}

export class CatalogueCursorError extends Error {
	override readonly name = "CatalogueCursorError";
	constructor() {
		super("Catalogue cursor is invalid or its inventory has changed");
	}
}

/** Ephemeral metadata selection, not a second source of persisted catalogue facts. */
export class CataloguePage {
	readonly #context: string;
	readonly #scope: Scope;
	readonly #origin: CatalogueOrigin;
	readonly #query: string;
	readonly #limit: number;
	readonly #cursor: { readonly generation: string; readonly after: string } | undefined;
	readonly #items: ArtefactSummary[] = [];
	readonly #generation: string[] = [];
	#foundCursor = false;

	constructor(storageId: string, origin: CatalogueOrigin, value: unknown) {
		const input = validateInput(
			(): {
				readonly fields: ReadonlyMap<string, unknown>;
				readonly scope: Scope;
				readonly query: string;
				readonly limit: number;
				readonly origin: CatalogueOrigin;
			} => {
				const fields = publicationFields(value, ["scope"], ["query", "cursor", "limit"]);
				const scope = fields.get("scope");
				const query = fields.has("query") ? fields.get("query") : "";
				const limit = fields.has("limit") ? fields.get("limit") : 50;
				if (
					(scope !== "session" && scope !== "workspace" && scope !== "global") ||
					typeof query !== "string" ||
					query.length > 1024 ||
					Buffer.byteLength(requireWellFormedText(query)) > 1024 ||
					typeof limit !== "number" ||
					!Number.isSafeInteger(limit) ||
					limit < 1 ||
					limit > 100
				) {
					throw new InputValidationError("Invalid catalogue scope, query or page limit");
				}
				const checkedOrigin = parsePublicationScope({ sessionId: origin.sessionId, consumerId: origin.workspaceId });
				return {
					fields,
					scope,
					query,
					limit,
					origin: { sessionId: checkedOrigin.sessionId, workspaceId: checkedOrigin.consumerId },
				};
			},
		);
		this.#scope = input.scope;
		this.#origin = input.origin;
		this.#query = normaliseCatalogueText(input.query);
		this.#limit = input.limit;
		const provenance = {
			session: input.origin.sessionId,
			workspace: input.origin.workspaceId,
			global: "",
		}[input.scope];
		this.#context = publicationListingDigest({
			kind: `catalogue:${HEAD_TEXT_POLICY}`,
			storageId,
			scope: input.scope,
			origin: provenance,
			query: input.query,
		});
		if (input.fields.has("cursor")) {
			try {
				const cursor = input.fields.get("cursor");
				if (typeof cursor !== "string" || cursor.length > 1024) {
					throw new CatalogueCursorError();
				}
				const parsed: unknown = JSON.parse(cursor);
				const fields = publicationFields(parsed, ["context", "generation", "after"]);
				const generation = fields.get("generation");
				const after = parseIdentifier("artefact", fields.get("after"));
				if (
					fields.get("context") !== this.#context ||
					typeof generation !== "string" ||
					!/^[a-f\d]{64}$/u.test(generation) ||
					!after.ok
				) {
					throw new CatalogueCursorError();
				}
				this.#cursor = { generation, after: after.value };
			} catch {
				throw new CatalogueCursorError();
			}
		}
	}

	get searchesText(): boolean {
		return this.#query !== "";
	}

	eligible(summary: ArtefactSummary): boolean {
		return !(
			(this.#scope === "session" && summary.sessionId !== this.#origin.sessionId) ||
			(this.#scope === "workspace" && summary.workspaceId !== this.#origin.workspaceId)
		);
	}

	add(summary: ArtefactSummary, generation: string, bodyText = ""): void {
		this.#generation.push(publicationListingDigest([summary.id, generation]));
		if (
			!this.eligible(summary) ||
			![summary.title, summary.description, bodyText].some((text) => normaliseCatalogueText(text).includes(this.#query))
		) {
			return;
		}
		if (this.#cursor && summary.id <= this.#cursor.after) {
			this.#foundCursor ||= summary.id === this.#cursor.after;
			return;
		}
		this.#items.push(summary);
		this.#items.sort((first, second) => {
			if (first.id === second.id) {
				return 0;
			}
			return first.id < second.id ? -1 : 1;
		});
		this.#items.splice(this.#limit + 1);
	}

	finish(generation = publicationListingDigest(this.#generation.toSorted())): Page<ArtefactSummary> {
		if (this.#cursor && (this.#cursor.generation !== generation || !this.#foundCursor || this.#items.length === 0)) {
			throw new CatalogueCursorError();
		}
		const items = this.#items.slice(0, this.#limit);
		const last = items.at(-1);
		return structuredClone({
			items,
			...(this.#items.length > this.#limit && last
				? {
						nextCursor: JSON.stringify({ context: this.#context, generation, after: last.id }),
					}
				: {}),
		});
	}
}

function publishedSummary(manifest: ArtefactManifest): ArtefactSummary {
	return {
		id: manifest.id,
		format: manifest.format,
		title: manifest.title,
		description: manifest.description,
		workspaceId: manifest.workspaceId,
		sessionId: manifest.sessionId,
		versionCount: manifest.versions.length,
		...(manifest.head ? { head: manifest.head } : {}),
	};
}

export async function readCatalogue(
	root: StoreRoot,
	namespace: PublicationNamespace,
	limits: PublicationOperationLimits,
	page: CataloguePage,
	scope: LockScope,
): Promise<Page<ArtefactSummary>> {
	await readCatalogueInventory(
		root,
		namespace,
		limits,
		{
			unpublished: (summary, generation) => {
				page.add(summary, generation);
			},
			published: (manifest) => {
				page.add(publishedSummary(manifest), publicationListingDigest(manifest));
			},
		},
		scope,
	);
	return page.finish();
}

export interface CatalogueTextEntry {
	readonly summary: ArtefactSummary;
	readonly version?: VersionInfo;
}

/** Detached, bounded search work; no payload I/O is performed under the inventory fence. */
export class CatalogueTextSnapshot {
	readonly entries: CatalogueTextEntry[] = [];
	readonly #generation: string[] = [];
	readonly #page: CataloguePage;
	#snapshotBytes = 0;
	#checkedBytes = 0;
	#heads = 0;

	constructor(page: CataloguePage) {
		this.#page = page;
	}

	add(summary: ArtefactSummary, generation: string, version?: VersionInfo): void {
		this.#snapshotBytes += 64;
		this.#generation.push(publicationListingDigest([summary.id, generation]));
		if (this.#page.eligible(summary)) {
			const entry = { summary, ...(version ? { version } : {}) };
			this.#snapshotBytes += Buffer.byteLength(JSON.stringify(entry));
			if (this.entries.length >= 256) {
				throw new HeadTextLimitError();
			}
			if (version) {
				const index = version.files.find((file) => file.path === "index.html");
				if (!index) {
					throw new HeadTextEvidenceError(new Error("Missing catalogue head index.html"));
				}
				if (index.bytes > HEAD_TEXT_SOURCE_BYTES) {
					throw new HeadTextLimitError();
				}
				this.#heads += 1;
				// Pin acquisition, the pinned reference check and LibraryBundles.open each read and reverify sealed.json.
				this.#checkedBytes +=
					DEFAULT_LIBRARY_BUNDLE_LIMITS.versionBytes + 6 * DEFAULT_LIBRARY_BUNDLE_LIMITS.descriptorBytes;
				for (const file of version.files) {
					this.#checkedBytes += file.bytes;
					if (!Number.isSafeInteger(this.#checkedBytes) || this.#checkedBytes > 1_073_741_824) {
						throw new HeadTextLimitError();
					}
				}
				if (this.#heads > 64) {
					throw new HeadTextLimitError();
				}
			}
			this.entries.push(structuredClone(entry));
		}
		if (this.#snapshotBytes > 4_194_304) {
			throw new HeadTextLimitError();
		}
	}

	get generation(): string {
		return publicationListingDigest(this.#generation.toSorted());
	}
}

export async function readCatalogueTextSnapshot(
	root: StoreRoot,
	namespace: PublicationNamespace,
	limits: PublicationOperationLimits,
	page: CataloguePage,
	scope: LockScope,
): Promise<CatalogueTextSnapshot> {
	const snapshot = new CatalogueTextSnapshot(page);
	await readCatalogueInventory(
		root,
		namespace,
		limits,
		{
			unpublished: (summary, generation) => {
				snapshot.add(summary, generation);
			},
			published: (manifest) => {
				const version = manifest.versions.find((member) => member.ref.version === manifest.head?.version);
				if (!version) {
					throw new StorageRecordError("catalogue head", new InputValidationError("Missing head member"));
				}
				snapshot.add(publishedSummary(manifest), publicationListingDigest(manifest), version);
			},
		},
		scope,
	);
	return snapshot;
}

interface CatalogueInventoryConsumer {
	readonly unpublished: (summary: ArtefactSummary, generation: string) => void;
	readonly published: (manifest: ArtefactManifest) => void;
}

interface CatalogueUsageInventoryConsumer {
	readonly published: (manifest: ArtefactManifest) => void;
	readonly operationUsage: (sessionId: string, bytes: number, workspaceId: string | undefined) => void;
}

interface CataloguePublicationEvidence extends PublicationCommitEvidence {
	readonly operationDigest: string;
	readonly previousPublishedVersion: number | undefined;
	checked: boolean;
}

interface CatalogueArtefactEvidence {
	readonly directory?: ManagedDirectory;
	readonly published?: CatalogueOrigin & { readonly versions: ReadonlyMap<number, CataloguePublicationEvidence> };
	publicationClaims?: AllocationClaim[];
	creationWorkspaceId?: string;
	pendingOperations?: { readonly sessionId: string; readonly bytes: number }[];
}

interface CleanupCopyEvidence extends Pick<CaptureCleanupRecord, "copyDigest" | "captureDigest" | "bytes"> {
	// One marker per path component or proof identity keeps layout evidence within the journal entry and byte limits.
	readonly payloadSlots: string;
}

interface CatalogueCleanupEvidence extends CleanupCopyEvidence {
	readonly sessionId: string;
	readonly journalBytes: number;
}

function requireInventoryActive(root: StoreRoot, scope: LockScope): void {
	if (scope.signal?.aborted === true) {
		throw new LockCancelledError(root.path);
	}
}

function isCanonicalOperationName(name: string): boolean {
	return /^[a-f\d]{64}\.json$/u.test(name);
}

async function inspectCatalogueArtefacts(
	root: StoreRoot,
	limits: PublicationOperationLimits,
	scope: LockScope,
	inspect: (id: ArtefactId, directory: ManagedDirectory) => Promise<void>,
): Promise<void> {
	const ancestor = await ManagedDirectory.admit(root.path);
	const artefacts = await ancestor.child("artefacts");
	await artefacts.inspectEntries(limits.entries, async (name) => {
		requireInventoryActive(root, scope);
		const id = parseIdentifier("artefact", name);
		if (!id.ok) {
			throw new UnsafeStoreEntryError(artefacts.path);
		}
		await inspect(id.value, await artefacts.child(name));
	});
}

/** Caller retains the operations fence. Passive readers check surviving canonical operations, not usage provenance. */
async function readCatalogueInventory(
	root: StoreRoot,
	namespace: PublicationNamespace,
	limits: PublicationOperationLimits,
	consumer: CatalogueInventoryConsumer,
	scope: LockScope,
): Promise<void> {
	const creations = new Set<ArtefactId>();
	const publications = new PublicationCommitReads(root, async (operation) => {
		const record = await namespace.read(operation);
		if (record?.kind !== "publish") {
			throw new PublicationOperationMissingError();
		}
		return record;
	});
	const operations = await namespace.directory();
	await operations.inspectEntries(limits.entries, async (name) => {
		requireInventoryActive(root, scope);
		if (!isCanonicalOperationName(name)) {
			return;
		}
		const record = await namespace.readName(name);
		if (!record) {
			throw new StorageRecordError("catalogue operation", new InputValidationError("Operation disappeared"));
		}
		if (record.kind === "publish") {
			await publications.read(record, scope);
			return;
		}
		if (record.state !== "committed" || (record.kind !== "create" && !isCopyAttachment(record))) {
			return;
		}
		const { binding, initialArtefact } = record.result;
		const { artefactId } = binding;
		if (creations.has(artefactId)) {
			throw new StorageRecordError("catalogue creation", new InputValidationError("Duplicate artefact lineage"));
		}
		creations.add(artefactId);
		const manifest = await readArtefactManifest(root, artefactId, scope);
		if (!manifest?.head) {
			consumer.unpublished(
				{ id: artefactId, ...initialArtefact, versionCount: 0 },
				publicationListingDigest(initialArtefact),
			);
		}
	});
	await inspectCatalogueArtefacts(root, limits, scope, async (id, directory) => {
		const manifest = await readArtefactManifestInDirectory(root, id, directory, scope);
		if (manifest?.head) {
			consumer.published(manifest);
		}
	});
	requireInventoryActive(root, scope);
}

/** Before finding the fence, check only for evidence of writers, not relationships between their records. */
export async function catalogueInventoryExists(
	root: StoreRoot,
	namespace: PublicationNamespace,
	limits: PublicationOperationLimits,
	scope: LockScope,
): Promise<boolean> {
	let exists = false;
	const operations = await namespace.directory();
	await operations.inspectEntries(limits.entries, (name) => {
		requireInventoryActive(root, scope);
		exists ||= isCanonicalOperationName(name);
	});
	await inspectCatalogueArtefacts(root, limits, scope, async (_id, directory) => {
		exists ||= (await directory.file("manifest.json")) !== undefined;
	});
	requireInventoryActive(root, scope);
	return exists;
}

function requireCatalogueBirthOrigin(known: CatalogueOrigin | undefined, birth: CatalogueOrigin): void {
	if (!known) {
		return;
	}
	if (known.workspaceId !== birth.workspaceId) {
		throw new StorageRecordError("catalogue creation", new InputValidationError("Artefact birth workspaces disagree"));
	}
	if (known.sessionId !== birth.sessionId) {
		throw new StorageRecordError("catalogue creation", new InputValidationError("Artefact birth sessions disagree"));
	}
}

function requireInitialCatalogueBirth(record: StoredPublicationRecord, published?: CatalogueOrigin): void {
	const { initialArtefact, draftSource } = record;
	if (!initialArtefact) {
		throw new StorageRecordError("catalogue creation", new InputValidationError("Missing initial artefact metadata"));
	}
	requireCatalogueBirthOrigin(published, initialArtefact);
	requireCatalogueBirthOrigin(draftSource?.birthOwner, initialArtefact);
}

function requiredPublishedRefs(record: StoredOperation): readonly (VersionRef | undefined)[] {
	if (record.kind === "checkout") {
		return [record.request.ref, record.expectedBinding.selectedVersion];
	}
	if (record.kind === "attach" && "ref" in record.request) {
		return [record.request.ref];
	}
	return record.kind === "publish" ? [record.binding.selectedVersion] : [];
}

/** Caller retains the common operations fence, which serialises canonical journal and manifest writes. */
export async function readCatalogueUsageInventory(
	root: StoreRoot,
	namespace: PublicationNamespace,
	limits: PublicationOperationLimits,
	consumer: CatalogueUsageInventoryConsumer,
	scope: LockScope,
): Promise<DraftOwnerCorroboration> {
	const artefacts = new Map<ArtefactId, CatalogueArtefactEvidence>();
	const draftOwners = new DraftOwnerCorroboration();
	const { operationUsage } = consumer;
	let uncheckedPublications = 0;
	// Keep only compact evidence; load each checked manifest and canonical record once.
	await inspectCatalogueArtefacts(root, limits, scope, async (id, directory) => {
		const manifest = await readArtefactManifestInDirectory(root, id, directory, scope);
		if (!manifest?.head) {
			artefacts.set(id, { directory });
			return;
		}
		uncheckedPublications += manifest.publications.length;
		if (uncheckedPublications > limits.entries) {
			throw new StorageRecordError(
				"publication commit",
				new InputValidationError("Manifest publications exceed the canonical operation entry limit"),
			);
		}
		const versionDigests = new Map(
			manifest.versions.map((version) => [version.ref.version, publicationCommitVersionDigest(version)]),
		);
		const versions = new Map<number, CataloguePublicationEvidence>();
		// Commitment only advances the head; allocation gaps and manifest array order do not define predecessors.
		const ordered = manifest.publications.toSorted((first, second) => first.ref.version - second.ref.version);
		for (const [index, { operation, requestDigest, ref }] of ordered.entries()) {
			const versionDigest = versionDigests.get(ref.version);
			if (versionDigest === undefined) {
				throw new StorageRecordError("publication commit", new InputValidationError("Missing manifest version"));
			}
			versions.set(ref.version, {
				operationDigest: operationKeyDigest(operation),
				requestDigest,
				versionDigest,
				previousPublishedVersion: ordered[index - 1]?.ref.version,
				checked: false,
			});
		}
		artefacts.set(id, {
			directory,
			published: { workspaceId: manifest.workspaceId, sessionId: manifest.sessionId, versions },
		});
		consumer.published(manifest);
	});

	const cleanups = new Map<string, CatalogueCleanupEvidence>();
	const cleanupTargets = new Map<string, (CleanupCopyEvidence & { readonly workspaceId: string }) | undefined>();
	const operations = await namespace.directory();
	await operations.inspectEntries(limits.entries, async (name) => {
		requireInventoryActive(root, scope);
		if (!isCanonicalOperationName(name)) {
			return;
		}
		const stored = await namespace.readNamedRecord(name);
		if (!stored) {
			throw new StorageRecordError("catalogue operation", new InputValidationError("Operation disappeared"));
		}
		const { record, bytes } = stored;
		const digest = name.slice(0, -".json".length);
		cleanupTargets.set(digest, undefined);
		if (record.kind === "capture-cleanup") {
			if (record.root !== root.path) {
				throw new StorageRecordError(
					"catalogue operation",
					new InputValidationError("Capture cleanup root disagrees with its store"),
				);
			}
			const targetDigest = operationKeyDigest(record.target);
			if (cleanups.has(targetDigest)) {
				throw new StorageRecordError(
					"catalogue operation",
					new InputValidationError("Duplicate capture cleanup target"),
				);
			}
			cleanups.set(targetDigest, {
				sessionId: record.operation.sessionId,
				journalBytes: bytes,
				copyDigest: record.copyDigest,
				captureDigest: record.captureDigest,
				bytes: record.bytes,
				payloadSlots: captureCleanupProofSlots(record.proof),
			});
			return;
		}
		const { artefactId } = record.kind === "publish" ? record.binding : record.result.binding;
		const artefact = artefacts.get(artefactId) ?? {};
		artefacts.set(artefactId, artefact);
		const hasPublishedProvenance = requiredPublishedRefs(record).every(
			(ref) => !ref || artefacts.get(ref.artefactId)?.published?.versions.has(ref.version) === true,
		);
		if (record.kind === "publish") {
			const { published } = artefact;
			const { ref } = record.result.version;
			const claim = { schemaVersion: 1, ref, operation: record.operation } satisfies AllocationClaim;
			const publication = published?.versions.get(ref.version);
			const member = publication?.operationDigest === digest ? publication : undefined;
			if (publication && !member) {
				throw new StorageRecordError(
					"publication commit",
					new InputValidationError("Publication version belongs to a different manifest operation"),
				);
			}
			PublicationCommitReads.prove(record, member);
			if (member) {
				if (member.checked) {
					throw new StorageRecordError("publication commit", new InputValidationError("Duplicate canonical journal"));
				}
				if (!publicationFollowsHead(record, member.previousPublishedVersion)) {
					throw new StorageRecordError(
						"publication commit",
						new InputValidationError("Publication base does not match the previous published head"),
					);
				}
				const selectedVersion = record.binding.selectedVersion?.version;
				if (
					selectedVersion !== undefined &&
					(member.previousPublishedVersion === undefined || selectedVersion > member.previousPublishedVersion)
				) {
					throw new StorageRecordError(
						"publication commit",
						new InputValidationError("Selected version did not exist at the previous published head"),
					);
				}
				// Only the first manifest member used its proposed initial metadata to establish birth.
				if (member.previousPublishedVersion === undefined) {
					requireInitialCatalogueBirth(record, published);
				}
				member.checked = true;
				uncheckedPublications -= 1;
			}
			(artefact.publicationClaims ??= []).push(claim);
			if (record.draftSource) {
				if (!published) {
					requireInitialCatalogueBirth(record);
				}
				const { request, birthOwner } = record.draftSource;
				draftOwners.addSourceWitness(request.source.draftId, "PUBLISH", birthOwner);
			}
		}
		if (isCopyAttachment(record) && record.capture && "source" in record.request) {
			const { id, birthOwner } = record.request.source;
			draftOwners.addSourceWitness(id, "COPY", birthOwner);
			const retired = retiredDraftCopy(record);
			if (retired) {
				cleanupTargets.set(digest, {
					copyDigest: retired.digest,
					captureDigest: retired.inventory.digest,
					bytes: retired.inventory.totalBytes,
					payloadSlots: captureCleanupPayloadLayout(retired.inventory).slots,
					workspaceId: record.result.initialArtefact.workspaceId,
				});
			}
		}
		if (record.state === "committed") {
			if (record.kind === "create" || isCopyAttachment(record)) {
				if (artefact.creationWorkspaceId !== undefined) {
					throw new StorageRecordError("catalogue creation", new InputValidationError("Duplicate artefact lineage"));
				}
				const { binding, initialArtefact } = record.result;
				requireCatalogueBirthOrigin(artefact.published, initialArtefact);
				artefact.creationWorkspaceId = initialArtefact.workspaceId;
				if (hasPublishedProvenance) {
					draftOwners.addCommittedOwner(
						binding.draft.id,
						record.kind === "create" ? bindingCreateOwner(record) : copyAttachmentOwner(record),
					);
				}
			} else if (hasPublishedProvenance && record.kind === "checkout") {
				draftOwners.addCommittedOwner(record.result.binding.draft.id, checkoutOwner(record));
			} else if (hasPublishedProvenance && isReferenceAttachment(record)) {
				draftOwners.addCommittedOwner(record.result.binding.draft.id, attachmentOwner(record));
			}
		}
		// PUBLISH needs a manifest to reserve if no initial metadata was recorded.
		if (!hasPublishedProvenance || (record.kind === "publish" && !record.initialArtefact && !artefact.published)) {
			throw new StorageRecordError("catalogue operation", new InputValidationError("Missing published provenance"));
		}
		const workspaceId = artefact.published?.workspaceId ?? artefact.creationWorkspaceId;
		const { sessionId } = record.operation;
		if (workspaceId === undefined) {
			(artefact.pendingOperations ??= []).push({ sessionId, bytes });
		} else {
			operationUsage(sessionId, bytes, workspaceId);
		}
	});
	requireInventoryActive(root, scope);
	if (uncheckedPublications !== 0) {
		throw new StorageRecordError(
			"publication commit",
			new InputValidationError("Manifest publication lacks a canonical journal"),
		);
	}
	let remainingAllocationEntries = Math.min(limits.entries, MAX_USAGE_ALLOCATION_ENTRIES);
	const chargeEntry = (): void => {
		if (remainingAllocationEntries === 0) {
			throw new StorageRecordError(
				"allocation claims",
				new InputValidationError("Allocation entries exceed the usage inspection limit"),
			);
		}
		remainingAllocationEntries -= 1;
	};
	// Group expected claims by artefact so one bounded scan serves all of its journals.
	await mapDrained(
		[...artefacts],
		([id, { directory, publicationClaims }]) =>
			checkUsageAllocationClaims(root, id, directory, publicationClaims, scope, chargeEntry),
		1,
	);
	for (const { creationWorkspaceId, pendingOperations } of artefacts.values()) {
		for (const { sessionId, bytes } of pendingOperations ?? []) {
			operationUsage(sessionId, bytes, creationWorkspaceId);
		}
	}
	// Canonical filenames are unrelated to lineage order, so compare witnesses after collecting all owners.
	draftOwners.checkJournalWitnesses();
	for (const [targetDigest, cleanup] of cleanups) {
		const target = cleanupTargets.get(targetDigest);
		if (
			cleanupTargets.has(targetDigest) &&
			(target?.copyDigest !== cleanup.copyDigest ||
				target.captureDigest !== cleanup.captureDigest ||
				target.bytes !== cleanup.bytes ||
				target.payloadSlots !== cleanup.payloadSlots)
		) {
			throw new StorageRecordError(
				"catalogue operation",
				new InputValidationError("Capture cleanup target disagrees with its COPY journal"),
			);
		}
		operationUsage(cleanup.sessionId, cleanup.journalBytes, target?.workspaceId);
	}
	return draftOwners;
}

async function checkUsageAllocationClaims(
	root: StoreRoot,
	id: ArtefactId,
	directory: ManagedDirectory | undefined,
	publicationClaims: readonly AllocationClaim[] | undefined,
	scope: LockScope,
	chargeEntry: () => void,
): Promise<void> {
	requireInventoryActive(root, scope);
	if (!publicationClaims) {
		return;
	}
	if (!directory) {
		throw new StorageRecordError(
			"catalogue operation",
			new InputValidationError("Missing allocated artefact directory"),
		);
	}
	const claims = await readAllocationClaims(root, id, await directory.child("allocations"), scope, { chargeEntry });
	for (const { ref, operation } of publicationClaims) {
		const stored = claims.get(ref.version);
		if (!stored) {
			throw new VersionEnvelopeError("ambiguous", root.allocationPath(ref));
		}
		if (operationKeyDigest(stored.operation) !== operationKeyDigest(operation)) {
			throw new VersionEnvelopeError("mismatch", root.allocationPath(ref));
		}
	}
}
