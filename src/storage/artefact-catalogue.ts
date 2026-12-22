import { Buffer } from "node:buffer";

import { parseIdentifier } from "../api/identifiers.ts";
import type { ArtefactId, ArtefactSummary, Page, Scope, VersionInfo, VersionRef } from "../api/types.ts";
import { checkoutOwner } from "../domain/binding-checkout.ts";
import { bindingCreateOwner } from "../domain/binding-create.ts";
import type { CaptureCleanupRecord } from "../domain/capture-cleanup.ts";
import { copyAttachmentOwner } from "../domain/copy-attachment.ts";
import { InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope, publicationFields } from "../domain/publication.ts";
import { attachmentOwner } from "../domain/reference-attachment.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { isCopyAttachment, isReferenceAttachment } from "../domain/stored-operation.ts";
import type { StoredOperation } from "../domain/stored-operation.ts";
import {
	HEAD_TEXT_POLICY,
	HEAD_TEXT_SOURCE_BYTES,
	HeadTextEvidenceError,
	HeadTextLimitError,
	normaliseCatalogueText,
	matchingPassage,
} from "./catalogue-head-text.ts";
import { DraftOwnerCorroboration } from "./draft-owner-corroboration.ts";
import { LockCancelledError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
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

export interface CatalogueMatch extends ArtefactSummary {
	readonly passage?: string;
	readonly publishedAt?: string;
}

export interface CatalogueResults extends Page<CatalogueMatch> {
	readonly previousCursor?: string;
}

/** Ephemeral metadata selection, not a second source of persisted catalogue facts. */
export class CataloguePage {
	readonly #context: string;
	readonly #scope: Scope;
	readonly #origin: CatalogueOrigin;
	readonly #query: string;
	readonly #limit: number;
	readonly #cursor: { readonly generation: string; readonly after: string; readonly backward: boolean } | undefined;
	readonly #items: CatalogueMatch[] = [];
	readonly #interactive: boolean;
	readonly #searchesText: boolean;
	#foundCursor = false;

	constructor(
		storageId: string,
		origin: CatalogueOrigin,
		value: unknown,
		options?: { readonly interactive: boolean; readonly search: "all" | "metadata" },
	) {
		this.#interactive = options?.interactive ?? false;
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
		this.#searchesText = options?.search !== "metadata" && this.#query !== "";
		this.#limit = input.limit;
		const provenance = {
			session: input.origin.sessionId,
			workspace: input.origin.workspaceId,
			global: "",
		}[input.scope];
		this.#context = publicationListingDigest({
			kind: options?.search === "metadata" ? "catalogue:metadata" : `catalogue:${HEAD_TEXT_POLICY}`,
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
				const fields = publicationFields(
					parsed,
					["context", "generation", "after"],
					this.#interactive ? ["backward"] : [],
				);
				const generation = fields.get("generation");
				const after = parseIdentifier("artefact", fields.get("after"));
				if (
					fields.get("context") !== this.#context ||
					(fields.has("backward") && fields.get("backward") !== true) ||
					typeof generation !== "string" ||
					!/^[a-f\d]{64}$/u.test(generation) ||
					!after.ok
				) {
					throw new CatalogueCursorError();
				}
				this.#cursor = { generation, after: after.value, backward: fields.has("backward") };
			} catch {
				throw new CatalogueCursorError();
			}
		}
	}

	get searchesText(): boolean {
		return this.#searchesText;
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

	get direction(): "forward" | "backward" {
		return this.#cursor?.backward === true ? "backward" : "forward";
	}

	get full(): boolean {
		return this.#items.length > this.#limit;
	}

	add(summary: ArtefactSummary, bodyText = "", publishedAt?: string): void {
		if (!this.eligible(summary)) {
			return;
		}
		const match = this.searchesText ? normaliseCatalogueText(bodyText).indexOf(this.#query) : -1;
		if (
			match < 0 &&
			![summary.title, summary.description].some((text) => normaliseCatalogueText(text).includes(this.#query))
		) {
			return;
		}
		if (this.#cursor && (this.#cursor.backward ? summary.id >= this.#cursor.after : summary.id <= this.#cursor.after)) {
			this.#foundCursor ||= summary.id === this.#cursor.after;
			return;
		}
		this.#items.push(
			this.#interactive && publishedAt !== undefined
				? {
						...summary,
						publishedAt,
						...(match < 0 ? {} : { passage: matchingPassage(bodyText, match, this.#query.length) }),
					}
				: summary,
		);
		this.#items.sort((first, second) => {
			if (first.id === second.id) {
				return 0;
			}
			const ascending = first.id < second.id ? -1 : 1;
			return this.direction === "backward" ? -ascending : ascending;
		});
		this.#items.splice(this.#limit + 1);
	}

	finish(generation: string): CatalogueResults {
		if (this.#cursor && (this.#cursor.generation !== generation || !this.#foundCursor || this.#items.length === 0)) {
			throw new CatalogueCursorError();
		}
		const items = this.#items.slice(0, this.#limit);
		const backward = this.direction === "backward";
		if (backward) {
			items.reverse();
		}
		const [first] = items;
		const last = items.at(-1);
		const hasPrevious = this.#interactive && (backward ? this.full : this.#cursor !== undefined);
		return structuredClone({
			items,
			...((backward || this.full) && last
				? { nextCursor: JSON.stringify({ context: this.#context, generation, after: last.id }) }
				: {}),
			...(hasPrevious && first
				? { previousCursor: JSON.stringify({ context: this.#context, generation, after: first.id, backward: true }) }
				: {}),
		});
	}
}

export async function readCatalogue(root: StoreRoot, page: CataloguePage, scope: LockScope): Promise<CatalogueResults> {
	const generation = await root.publications(scope).catalogueGeneration();
	await readCatalogueInventory(
		root,
		scope,
		(summary, head) => {
			page.add(summary, "", head?.createdAt);
			return !page.full;
		},
		page,
	);
	return page.finish(generation);
}

export async function searchCatalogue(
	root: StoreRoot,
	page: CataloguePage,
	scope: LockScope,
	generation: string,
	readText: (version: VersionInfo) => Promise<string>,
): Promise<void> {
	for await (const items of cataloguePages(root, scope)) {
		if ((await root.publications(scope).catalogueGeneration()) !== generation) {
			throw new CatalogueCursorError();
		}
		await mapDrained(
			items,
			async ({ summary, head }) => {
				requireInventoryActive(root, scope);
				if (!page.eligible(summary)) {
					return;
				}
				if (!head) {
					page.add(summary);
					return;
				}
				const index = head.files.find((file) => file.path === "index.html");
				if (!index) {
					throw new HeadTextEvidenceError(new Error("Missing catalogue head index.html"));
				}
				if (index.bytes > HEAD_TEXT_SOURCE_BYTES) {
					throw new HeadTextLimitError();
				}
				const text = await readText(head);
				requireInventoryActive(root, scope);
				page.add(summary, text, head.createdAt);
			},
			1,
		);
	}
}

function requireInventoryActive(root: StoreRoot, scope: LockScope): void {
	if (scope.signal?.aborted === true) {
		throw new LockCancelledError(root.path);
	}
}

function cataloguePages(root: StoreRoot, scope: LockScope, selection?: CataloguePage) {
	const store = root.publications(scope);
	type Entries = readonly { summary: ArtefactSummary; head: VersionInfo | undefined }[];
	return {
		[Symbol.asyncIterator]: () => {
			let cursor = selection?.anchor;
			let inclusive = true;
			return {
				next: async (): Promise<IteratorResult<Entries>> => {
					if (!inclusive && cursor === undefined) {
						return { done: true, value: undefined };
					}
					requireInventoryActive(root, scope);
					const page = await store.catalogue(100, cursor, inclusive ? "inclusive" : "exclusive", selection?.direction);
					cursor = page.nextCursor;
					inclusive = false;
					const value = page.items.map(({ id, initialArtefact, head, versionCount }) => ({
						summary: { id, ...initialArtefact, versionCount, ...(head ? { title: head.title, head: head.ref } : {}) },
						head,
					}));
					return { done: false, value };
				},
			};
		},
	};
}

async function readCatalogueInventory(
	root: StoreRoot,
	scope: LockScope,
	visit: (summary: ArtefactSummary, head?: VersionInfo) => boolean,
	selection?: CataloguePage,
): Promise<void> {
	for await (const items of cataloguePages(root, scope, selection)) {
		requireInventoryActive(root, scope);
		for (const { summary, head } of items) {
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

export async function catalogueInventoryExists(root: StoreRoot, scope: LockScope): Promise<boolean> {
	requireInventoryActive(root, scope);
	if (!(await PublicationConnection.exists(root.managedDirectory("database")))) {
		return false;
	}
	const { items } = await root.publications(scope).receipts(1);
	return items.length > 0;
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
	root: StoreRoot,
	record: CaptureCleanupRecord,
	scope: LockScope,
	artefacts: ReadonlyMap<ArtefactId, CatalogueOrigin>,
): Promise<string | undefined> {
	const target = await root.publications(scope).read(record.target);
	if (target?.kind === "publish" && (target.state === "committed" || target.state === "failed")) {
		return artefacts.get(target.binding.artefactId)?.workspaceId;
	}
	if (!target || !isCopyAttachment(target) || target.state !== "committed") {
		throw new StorageRecordError(
			"catalogue operation",
			new InputValidationError("Expected a retired capture for cleanup"),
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
	if (!(await PublicationConnection.exists(root.managedDirectory("database")))) {
		return draftOwners;
	}
	const artefacts = new Map<ArtefactId, CatalogueOrigin & { readonly published: boolean }>();
	await readCatalogueInventory(root, scope, ({ id, sessionId, workspaceId, head }) => {
		artefacts.set(id, { sessionId, workspaceId, published: head !== undefined });
		return true;
	});
	const store = root.publications(scope);
	await namespace.visitReceipts(scope, async ({ record, bytes }) => {
		requireInventoryActive(root, scope);
		const { sessionId } = record.operation;
		if (record.kind === "capture-cleanup") {
			if (record.root !== root.path) {
				throw new StorageRecordError("catalogue operation", new InputValidationError("Invalid cleanup root"));
			}
			consumer.operationUsage(sessionId, bytes, await cleanupWorkspace(root, record, scope, artefacts));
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
