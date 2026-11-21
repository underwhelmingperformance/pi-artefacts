import { Buffer } from "node:buffer";

import { parseIdentifier } from "../api/identifiers.ts";
import type { ArtefactSummary, Page, Scope, VersionInfo } from "../api/types.ts";
import { InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope, publicationFields } from "../domain/publication.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import type { ArtefactManifest } from "../domain/storage-model.ts";
import {
	HEAD_TEXT_POLICY,
	HEAD_TEXT_SOURCE_BYTES,
	HeadTextEvidenceError,
	HeadTextLimitError,
	normaliseCatalogueText,
} from "./catalogue-head-text.ts";
import { LockCancelledError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { DEFAULT_LIBRARY_BUNDLE_LIMITS } from "./library-bundles.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import { PublicationCommitReads } from "./publication-commit.ts";
import { isCopyAttachment, PublicationOperationMissingError } from "./publication-namespace.ts";
import type { PublicationNamespace, PublicationOperationLimits } from "./publication-namespace.ts";
import { publicationListingDigest } from "./publication-pages.ts";
import { readArtefactManifest } from "./retained-reference-metadata.ts";
import type { StoreRoot } from "./store-root.ts";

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

/** Caller retains the common operations fence, which serialises CREATE/COPY and manifest commitment. */
export async function readCatalogueInventory(
	root: StoreRoot,
	namespace: PublicationNamespace,
	limits: PublicationOperationLimits,
	consumer: {
		readonly unpublished: (summary: ArtefactSummary, generation: string) => void;
		readonly published: (manifest: ArtefactManifest) => void;
	},
	scope: LockScope,
): Promise<void> {
	const requireActive = (): void => {
		if (scope.signal?.aborted === true) {
			throw new LockCancelledError(root.path);
		}
	};
	const creations = new Set<string>();
	const publications = new PublicationCommitReads(root, async (operation) => {
		const record = await namespace.read(operation);
		if (record?.kind !== "publish") {
			throw new PublicationOperationMissingError();
		}
		return record;
	});
	const operations = await namespace.directory();
	await operations.inspectEntries(limits.entries, async (name) => {
		requireActive();
		if (!/^[a-f\d]{64}\.json$/u.test(name)) {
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
		const { artefactId } = record.result.binding;
		if (creations.has(artefactId)) {
			throw new StorageRecordError("catalogue creation", new InputValidationError("Duplicate artefact lineage"));
		}
		creations.add(artefactId);
		const manifest = await readArtefactManifest(root, artefactId, scope);
		if (manifest?.head) {
			return;
		}
		consumer.unpublished(
			{ id: artefactId, ...record.result.initialArtefact, versionCount: 0 },
			publicationListingDigest(record.result.initialArtefact),
		);
	});
	const ancestor = await ManagedDirectory.admit(root.path);
	const artefacts = await ancestor.child("artefacts");
	// Each canonical operation can allocate at most one lineage. Unknown entries also consume the scan budget.
	// Retain only IDs and hashes plus limit+1 summaries; decode at most one bounded operation/manifest at a time.
	await artefacts.inspectEntries(limits.entries, async (name) => {
		requireActive();
		const id = parseIdentifier("artefact", name);
		if (!id.ok) {
			throw new UnsafeStoreEntryError(artefacts.path);
		}
		await artefacts.child(name);
		const manifest = await readArtefactManifest(root, id.value, scope);
		if (manifest?.head) {
			consumer.published(manifest);
		}
	});
	requireActive();
}
