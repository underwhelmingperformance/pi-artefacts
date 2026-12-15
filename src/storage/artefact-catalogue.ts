import { Buffer } from "node:buffer";

import { parseIdentifier } from "../api/identifiers.ts";
import type { ArtefactId, ArtefactSummary, Page, Scope, VersionInfo, VersionRef } from "../api/types.ts";
import { checkoutOwner } from "../domain/binding-checkout.ts";
import { bindingCreateOwner } from "../domain/binding-create.ts";
import { captureCleanupPayloadLayout, captureCleanupProofSlots, retiredDraftCopy } from "../domain/capture-cleanup.ts";
import type { CaptureCleanupRecord } from "../domain/capture-cleanup.ts";
import { copyAttachmentOwner } from "../domain/copy-attachment.ts";
import { InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope, publicationFields } from "../domain/publication.ts";
import { attachmentOwner } from "../domain/reference-attachment.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import { isCopyAttachment, isReferenceAttachment } from "../domain/stored-operation.ts";
import type { StoredOperation } from "../domain/stored-operation.ts";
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
import { PublicationConnection } from "./publication-connection.ts";
import type { PublicationNamespace } from "./publication-namespace.ts";
import { publicationListingDigest } from "./publication-pages.ts";
import { mapDrained } from "./sealed-tree-io.ts";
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

	get anchor(): string | undefined {
		return this.#cursor?.after;
	}

	get full(): boolean {
		return this.#items.length > this.#limit;
	}

	add(summary: ArtefactSummary, bodyText = ""): void {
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

	finish(generation: string): Page<ArtefactSummary> {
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

export async function readCatalogue(
	root: StoreRoot,
	page: CataloguePage,
	scope: LockScope,
): Promise<Page<ArtefactSummary>> {
	const generation = await root.publications(scope).catalogueGeneration();
	await readCatalogueInventory(
		root,
		scope,
		(summary) => {
			page.add(summary);
			return !page.full;
		},
		page.anchor,
	);
	return page.finish(generation);
}

export interface CatalogueTextEntry {
	readonly summary: ArtefactSummary;
	readonly version?: VersionInfo;
}

export class CatalogueTextSnapshot {
	readonly entries: CatalogueTextEntry[] = [];
	readonly #page: CataloguePage;
	#snapshotBytes = 0;
	#checkedBytes = 0;
	#heads = 0;

	readonly generation: string;

	constructor(page: CataloguePage, generation: string) {
		this.generation = generation;
		this.#page = page;
	}

	add(summary: ArtefactSummary, version?: VersionInfo): void {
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
}

export async function readCatalogueTextSnapshot(
	root: StoreRoot,
	page: CataloguePage,
	scope: LockScope,
): Promise<CatalogueTextSnapshot> {
	const snapshot = new CatalogueTextSnapshot(page, await root.publications(scope).catalogueGeneration());
	await readCatalogueInventory(root, scope, (summary, head) => {
		snapshot.add(summary, head);
		return true;
	});
	return snapshot;
}

function requireInventoryActive(root: StoreRoot, scope: LockScope): void {
	if (scope.signal?.aborted === true) {
		throw new LockCancelledError(root.path);
	}
}

function cataloguePages(root: StoreRoot, scope: LockScope, anchor?: string) {
	const store = root.publications(scope);
	type Entries = Awaited<ReturnType<typeof store.catalogue>>["items"];
	return {
		[Symbol.asyncIterator]: () => {
			let cursor = anchor;
			let inclusive = true;
			return {
				next: async (): Promise<IteratorResult<Entries>> => {
					if (!inclusive && cursor === undefined) {
						return { done: true, value: undefined };
					}
					requireInventoryActive(root, scope);
					const page = await store.catalogue(100, cursor, inclusive ? "inclusive" : "exclusive");
					cursor = page.nextCursor;
					inclusive = false;
					return { done: false, value: page.items };
				},
			};
		},
	};
}

async function readCatalogueInventory(
	root: StoreRoot,
	scope: LockScope,
	visit: (summary: ArtefactSummary, head?: VersionInfo) => boolean,
	anchor?: string,
): Promise<void> {
	for await (const items of cataloguePages(root, scope, anchor)) {
		requireInventoryActive(root, scope);
		for (const { id, initialArtefact, head, versionCount } of items) {
			const summary = { id, ...initialArtefact, versionCount, ...(head ? { title: head.title, head: head.ref } : {}) };
			if (!visit(summary, head)) {
				return;
			}
		}
	}
}

interface CatalogueUsageInventoryConsumer {
	readonly published: (
		entry: CatalogueOrigin & { readonly id: ArtefactId; readonly versions: readonly VersionInfo[] },
	) => void;
	readonly operationUsage: (sessionId: string, bytes: number, workspaceId: string | undefined) => void;
}

export async function catalogueInventoryExists(
	root: StoreRoot,
	namespace: PublicationNamespace,
	scope: LockScope,
): Promise<boolean> {
	requireInventoryActive(root, scope);
	if (await PublicationConnection.exists(root.managedDirectory("database"))) {
		const { items } = await root.publications(scope).receipts(1);
		if (items.length > 0) {
			return true;
		}
	}
	return hasCleanupReceipt(root, namespace, scope);
}

async function hasCleanupReceipt(root: StoreRoot, namespace: PublicationNamespace, scope: LockScope): Promise<boolean> {
	const directory = await namespace.directory();
	let exists = false;
	await directory.inspectEntries(Number.MAX_SAFE_INTEGER, (name) => {
		requireInventoryActive(root, scope);
		exists ||= /^[a-f\d]{64}\.json$/u.test(name);
	});
	return exists;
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

async function cleanupWorkspace(
	namespace: PublicationNamespace,
	record: CaptureCleanupRecord,
	scope: LockScope,
): Promise<string | undefined> {
	const target = await namespace.read(record.target, scope);
	if (!target) {
		return undefined;
	}
	if (!isCopyAttachment(target)) {
		throw new StorageRecordError(
			"catalogue operation",
			new InputValidationError("Expected a COPY receipt for cleanup"),
		);
	}
	const retired = retiredDraftCopy(target);
	if (
		!retired ||
		record.copyDigest !== retired.digest ||
		record.captureDigest !== retired.inventory.digest ||
		record.bytes !== retired.inventory.totalBytes ||
		captureCleanupProofSlots(record.proof) !== captureCleanupPayloadLayout(retired.inventory).slots
	) {
		throw new StorageRecordError(
			"catalogue operation",
			new InputValidationError("Capture cleanup target disagrees with its COPY receipt"),
		);
	}
	return target.result.initialArtefact.workspaceId;
}

export async function readCatalogueUsageInventory(
	root: StoreRoot,
	namespace: PublicationNamespace,
	consumer: CatalogueUsageInventoryConsumer,
	scope: LockScope,
): Promise<DraftOwnerCorroboration> {
	const draftOwners = new DraftOwnerCorroboration();
	if (
		!(await PublicationConnection.exists(root.managedDirectory("database"))) &&
		!(await hasCleanupReceipt(root, namespace, scope))
	) {
		return draftOwners;
	}
	const artefacts = new Map<ArtefactId, CatalogueOrigin & { readonly published: boolean }>();
	await readCatalogueInventory(root, scope, ({ id, sessionId, workspaceId, head }) => {
		artefacts.set(id, { sessionId, workspaceId, published: head !== undefined });
		return true;
	});
	const cleanupTargets = new Set<string>();
	const store = root.publications(scope);
	await namespace.visitReceipts(scope, async ({ record, bytes }) => {
		requireInventoryActive(root, scope);
		const { sessionId } = record.operation;
		if (record.kind === "capture-cleanup") {
			const target = operationKeyDigest(record.target);
			if (record.root !== root.path || cleanupTargets.has(target)) {
				throw new StorageRecordError(
					"catalogue operation",
					new InputValidationError("Invalid cleanup root or duplicate target"),
				);
			}
			cleanupTargets.add(target);
			consumer.operationUsage(sessionId, bytes, await cleanupWorkspace(namespace, record, scope));
			return;
		}
		const { artefactId } = record.kind === "publish" ? record.binding : record.result.binding;
		const origin = artefacts.get(artefactId);
		await mapDrained(
			requiredPublishedRefs(record),
			async (ref) => {
				if (ref && !(await store.version(ref))) {
					throw new StorageRecordError("catalogue operation", new InputValidationError("Missing published provenance"));
				}
			},
			1,
		);
		if (record.kind === "publish") {
			if (!record.initialArtefact && origin?.published !== true) {
				throw new StorageRecordError("catalogue operation", new InputValidationError("Missing published provenance"));
			}
			if (record.state === "committed") {
				const { version } = record.result;
				const selected = record.binding.selectedVersion;
				if (origin?.published !== true || (selected && selected.version >= version.ref.version)) {
					throw new StorageRecordError(
						"publication commit",
						new InputValidationError("Invalid publication or selected version"),
					);
				}
				consumer.published({
					id: artefactId,
					sessionId: origin.sessionId,
					workspaceId: origin.workspaceId,
					versions: [version],
				});
			}
			if (record.draftSource) {
				const { request, birthOwner } = record.draftSource;
				draftOwners.addSourceWitness(request.source.draftId, "PUBLISH", birthOwner);
			}
		}
		if (isCopyAttachment(record) && record.capture && "source" in record.request) {
			const { id, birthOwner } = record.request.source;
			draftOwners.addSourceWitness(id, "COPY", birthOwner);
		}
		if (record.state === "committed") {
			if (record.kind === "create" || isCopyAttachment(record)) {
				const { binding } = record.result;
				draftOwners.addCommittedOwner(
					binding.draft.id,
					record.kind === "create" ? bindingCreateOwner(record) : copyAttachmentOwner(record),
				);
			} else if (record.kind === "checkout") {
				draftOwners.addCommittedOwner(record.result.binding.draft.id, checkoutOwner(record));
			} else if (isReferenceAttachment(record)) {
				draftOwners.addCommittedOwner(record.result.binding.draft.id, attachmentOwner(record));
			}
		}
		consumer.operationUsage(sessionId, bytes, origin?.workspaceId);
	});
	requireInventoryActive(root, scope);
	draftOwners.checkJournalWitnesses();
	return draftOwners;
}
