import { Buffer } from "node:buffer";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { ArtefactId, ArtefactSummary, Page, PublishedContentUsage } from "../api/types.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { publicationFields } from "../domain/publication.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { AppDataStore } from "../storage/app-data-store.ts";
import {
	CatalogueCursorError,
	catalogueInventoryExists,
	CataloguePage,
	readCatalogue,
	searchCatalogue,
	readCatalogueUsageInventory,
} from "../storage/artefact-catalogue.ts";
import type { CatalogueOrigin, CatalogueMatch } from "../storage/artefact-catalogue.ts";
import { CatalogueHeadText, HEAD_TEXT_SOURCE_BYTES, HeadTextLimitError } from "../storage/catalogue-head-text.ts";
import type { DraftOwnerCorroboration } from "../storage/draft-owner-corroboration.ts";
import { Drafts } from "../storage/drafts.ts";
import { LockCancelledError } from "../storage/errors.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { libraryBundleInfo, LibraryBundles } from "../storage/library-bundles.ts";
import type { ManagedDirectory } from "../storage/managed-descendants.ts";
import type { PublicationNamespace } from "../storage/publication-namespace.ts";
import { PublishedContentUsageScan } from "../storage/published-content-usage.ts";
import { PublishedReads } from "../storage/published-reads.ts";
import { mapDrained } from "../storage/sealed-tree-io.ts";
import type { TreeReadIo } from "../storage/sealed-tree.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import { VersionPage } from "../storage/version-pages.ts";
import { GALLERY_HISTORY_LIMIT, GALLERY_PAGE_LIMIT, readGalleryPage } from "./gallery-reads.ts";
import type { GalleryPage, GalleryQuery } from "./gallery-reads.ts";

export interface LibraryContext extends CatalogueOrigin {
	readonly signal: Readonly<AbortSignal>;
}

interface LibraryAccess {
	readonly catalogueTextReadIo: TreeReadIo | undefined;
	readonly openLocks: () => Promise<Pick<ManagedDirectory, "path" | "file">>;
	readonly requireAdmission: (signal: Readonly<AbortSignal>) => void;
	readonly withOperations: <Value>(
		scope: LockScope,
		use: () => Promise<Value>,
		existingPath?: string,
	) => Promise<Value>;
}

function readSignal(admission: Readonly<AbortSignal>, options: unknown, operation: string): Readonly<AbortSignal> {
	return validateInput(() => {
		if (options === undefined) {
			return admission;
		}
		const fields = fixedDataFields(options, [[], ["signal"]]);
		if (!fields.has("signal")) {
			return admission;
		}
		const caller = fields.get("signal");
		if (!(caller instanceof AbortSignal)) {
			throw new InputValidationError(`Invalid ${operation} cancellation signal`);
		}
		return AbortSignal.any([admission, caller]);
	});
}

export class LibraryService {
	readonly #root: StoreRoot;
	readonly #namespace: PublicationNamespace;
	readonly #access: LibraryAccess;
	readonly #headText = new CatalogueHeadText();

	constructor(root: StoreRoot, namespace: PublicationNamespace, access: LibraryAccess) {
		this.#root = root;
		this.#namespace = namespace;
		this.#access = access;
	}

	list(context: LibraryContext, value: unknown, options?: unknown): Promise<Page<ArtefactSummary>> {
		const page = new CataloguePage(this.#root.identity.storageId, context, value);
		const signal = readSignal(context.signal, options, "catalogue");
		return this.#readCataloguePage(page, context.signal, signal, (catalogue) => catalogue);
	}

	readGallery(context: LibraryContext, input: GalleryQuery): Promise<GalleryPage> {
		const fields = validateInput(() =>
			publicationFields(input, ["scope", "query"], ["search", "cursor", "artefactId", "versionCursor"]),
		);
		if (fields.has("search") && fields.get("search") !== "metadata") {
			throw new InputValidationError("Invalid gallery search mode");
		}
		const { storageId } = this.#root.identity;
		const page = new CataloguePage(
			storageId,
			context,
			{
				scope: fields.get("scope"),
				query: fields.get("query"),
				...(fields.has("cursor") ? { cursor: fields.get("cursor") } : {}),
				limit: GALLERY_PAGE_LIMIT,
			},
			{ interactive: true, search: fields.has("search") ? "metadata" : "all" },
		);
		const versions =
			fields.has("artefactId") || fields.has("versionCursor")
				? VersionPage.input({
						artefactId: fields.get("artefactId"),
						...(fields.has("versionCursor") ? { cursor: fields.get("versionCursor") } : {}),
						limit: GALLERY_HISTORY_LIMIT,
					})
				: undefined;
		// The operations fence serialises publication, so the selected history shares the catalogue snapshot.
		return this.#readCataloguePage(page, context.signal, context.signal, (catalogue, fencedScope) =>
			readGalleryPage(versions, catalogue, (request) =>
				this.#root.publications(fencedScope).versions(request, "newest"),
			),
		);
	}

	#readCataloguePage<Value>(
		page: CataloguePage,
		admission: Readonly<AbortSignal>,
		signal: Readonly<AbortSignal>,
		use: (catalogue: Page<CatalogueMatch>, scope: LockScope) => Value | Promise<Value>,
	): Promise<Value> {
		this.#access.requireAdmission(admission);
		return this.#root.run(async (scope) => {
			if (!page.searchesText) {
				return this.#access.withOperations(scope, async () => use(await readCatalogue(this.#root, page, scope), scope));
			}
			const store = this.#root.publications(scope);
			const generation = await this.#access.withOperations(scope, () => store.catalogueGeneration());
			const reads = new PublishedReads(this.#root, this.#access.catalogueTextReadIo);
			await searchCatalogue(this.#root, page, scope, generation, async (version) => {
				const checked = await reads.read(
					{
						ref: version.ref,
						paths: ["index.html"],
						limitBytes: Math.min(HEAD_TEXT_SOURCE_BYTES, this.#root.modelLimits.versionBytes),
					},
					scope,
				);
				if (scope.signal?.aborted === true) {
					throw new LockCancelledError(this.#root.path);
				}
				if (!isDeepStrictEqual(checked.version, version)) {
					throw new CatalogueCursorError();
				}
				return this.#headText.text(this.#root.identity.storageId, checked);
			});
			return this.#access.withOperations(scope, async () => {
				const current = await store.catalogueGeneration();
				if (scope.signal?.aborted === true) {
					throw new LockCancelledError(this.#root.path);
				}
				if (generation !== current) {
					throw new CatalogueCursorError();
				}
				const result = page.finish(generation);
				if (Buffer.byteLength(JSON.stringify(result)) > 4_194_304) {
					throw new HeadTextLimitError();
				}
				return use(result, scope);
			});
		}, signal);
	}

	publishedContentUsage(context: LibraryContext, value: unknown, options?: unknown): Promise<PublishedContentUsage> {
		const usage = new PublishedContentUsageScan(context, value);
		const signal = readSignal(context.signal, options, "artefact content usage");
		this.#access.requireAdmission(context.signal);
		return this.#root.run(async (scope) => {
			const appData = new AppDataStore(this.#root);
			const dataOrigins = new Map<ArtefactId, CatalogueOrigin | undefined>();
			await appData.visitUsageCandidates(scope, (id) => {
				dataOrigins.set(id, undefined);
			});
			const draftOwners = await this.#usageInventory(scope, usage, dataOrigins);
			// The inventory must finish and release the operations fence before any data fence is acquired.
			await mapDrained(
				[...dataOrigins],
				async ([id, origin]) => {
					if (!origin) {
						throw new StorageRecordError(
							"application data usage",
							new InputValidationError("Cannot match application data to a published artefact"),
						);
					}
					usage.addAppData(origin, await appData.readUsageBytes(id, scope));
				},
				1,
			);
			// Use one draft lock at a time and never nest it with the operations or library locks.
			const drafts = await new Drafts(this.#root).payloadUsage((draft) => {
				draftOwners?.checkDraft(draft);
				return usage.includesDraft(draft);
			}, scope);
			const bundles = new LibraryBundles(this.#root);
			const published = await usage.finish(
				async (id) => libraryBundleInfo(await bundles.open(id, scope, { existingOnly: true })).totalBytes,
				scope.signal,
			);
			return { ...published, ...drafts };
		}, signal);
	}

	async #usageInventory(
		scope: LockScope,
		usage: PublishedContentUsageScan,
		dataOrigins: Map<ArtefactId, CatalogueOrigin | undefined>,
	): Promise<DraftOwnerCorroboration | undefined> {
		if (scope.signal?.aborted === true) {
			throw new LockCancelledError(this.#root.path);
		}
		const locks = await this.#access.openLocks();
		const name = "operations.lock";
		let prior = await locks.file(name);

		if (!prior) {
			// Writers create the fence before mutating and never unlink it. Never use unlocked inventory evidence.
			const hasEvidence = await catalogueInventoryExists(this.#root, scope);
			prior = await locks.file(name);
			if (!prior) {
				if (hasEvidence) {
					throw new UnsafeStoreEntryError(join(locks.path, name));
				}
				return undefined;
			}
		}
		const verify = prior;
		return this.#access.withOperations(
			scope,
			async () => {
				await verify();
				const draftOwners = await readCatalogueUsageInventory(
					this.#root,
					this.#namespace,
					{
						published: (artefact) => {
							usage.add(artefact);
							const { id, sessionId, workspaceId } = artefact;
							if (dataOrigins.has(id)) {
								dataOrigins.set(id, { sessionId, workspaceId });
							}
						},
						operationUsage: (sessionId, bytes, workspaceId) => {
							usage.addOperation(sessionId, bytes, workspaceId);
						},
					},
					scope,
				);
				await verify();
				return draftOwners;
			},
			join(locks.path, name),
		);
	}
}
