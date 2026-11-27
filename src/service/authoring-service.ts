/// <reference lib="esnext.error" />

import { Buffer } from "node:buffer";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import pMap from "p-map";

import { parseIdentifier } from "../api/identifiers.ts";
import type {
	ArtefactId,
	ArtefactSummary,
	BindingReceipt,
	BindingSnapshot,
	OperationReceipt,
	Page,
	PublicationReceipt,
	PublishedContentUsage,
	ReadInput,
	ReadSnapshot,
	RegistryStatus,
	VersionInfo,
	VersionRef,
} from "../api/types.ts";
import { ownBindingCheckout } from "../domain/binding-checkout.ts";
import type { BindingCheckoutRecord } from "../domain/binding-checkout.ts";
import { ownBindingCreate } from "../domain/binding-create.ts";
import type { BindingCreateRecord, CreateOrigin } from "../domain/binding-create.ts";
import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import { ownCopyAttachment, ownDraftCopyAttachment } from "../domain/copy-attachment.ts";
import type { CopyAttachmentRecord } from "../domain/copy-attachment.ts";
import { normaliseFilePath } from "../domain/file-path.ts";
import { arrayValues, fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { OwnedFiles } from "../domain/owned-files.ts";
import {
	matchesPublicationRequest,
	ownPublishRequest,
	parsePublicationScope,
	publicationFields,
} from "../domain/publication.ts";
import type {
	OwnedPublishRequest,
	StoredPublicationRecord,
	PublicationRecord,
	PublicationOperation,
} from "../domain/publication.ts";
import { ownReferenceAttachment } from "../domain/reference-attachment.ts";
import type { ReferenceAttachmentRecord } from "../domain/reference-attachment.ts";
import { referenceRef } from "../domain/retained-reference.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import type { OfflineLibraryCatalogue } from "../offline-libraries/catalogue.ts";
import { AppDataStore } from "../storage/app-data-store.ts";
import {
	CatalogueCursorError,
	catalogueInventoryExists,
	CataloguePage,
	readCatalogue,
	readCatalogueTextSnapshot,
	readCatalogueUsageInventory,
} from "../storage/artefact-catalogue.ts";
import type { CatalogueOrigin } from "../storage/artefact-catalogue.ts";
import { nodeAtomicMetadataIo } from "../storage/atomic-file-io.ts";
import { BindingCheckouts } from "../storage/binding-checkouts.ts";
import type { BindingCheckoutGate } from "../storage/binding-checkouts.ts";
import { BindingCreates } from "../storage/binding-creates.ts";
import type { BindingCreateOptions } from "../storage/binding-creates.ts";
import { CatalogueHeadText, HEAD_TEXT_SOURCE_BYTES, HeadTextLimitError } from "../storage/catalogue-head-text.ts";
import { CopyAttachments } from "../storage/copy-attachments.ts";
import type { CopyAttachmentNamespace } from "../storage/copy-attachments.ts";
import type { DraftOwnerCorroboration } from "../storage/draft-owner-corroboration.ts";
import { Drafts } from "../storage/drafts.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { LibraryBundleEvidenceError, libraryBundleInfo, LibraryBundles } from "../storage/library-bundles.ts";
import { ManagedDirectory } from "../storage/managed-descendants.ts";
import { PublicationCommitReads, isDraftReservation } from "../storage/publication-commit.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	isCopyAttachment,
	isReferenceAttachment,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "../storage/publication-namespace.ts";
import type { StoredOperation } from "../storage/publication-namespace.ts";
import { Publications } from "../storage/publications.ts";
import type { PublicationOptions, PublicationGate } from "../storage/publications.ts";
import { PublishedContentUsageScan } from "../storage/published-content-usage.ts";
import { PublishedReads } from "../storage/published-reads.ts";
import { ReferenceAttachments } from "../storage/reference-attachments.ts";
import type { ReferenceAttachmentNamespace } from "../storage/reference-attachments.ts";
import { readArtefactManifest } from "../storage/retained-reference-metadata.ts";
import { mapDrained } from "../storage/sealed-tree-io.ts";
import type { TreeReadIo } from "../storage/sealed-tree.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import { VersionPage } from "../storage/version-pages.ts";
import { readGalleryPage } from "./gallery-reads.ts";
import type { GalleryPage, GalleryQuery } from "./gallery-reads.ts";
import { recoveryPageInput, RecoveryPageScan } from "./recovery-page.ts";

export interface AuthoringOptions extends BindingCreateOptions {
	readonly loadLibraries?: () => Promise<OfflineLibraryCatalogue>;
	readonly publication?: PublicationOptions;
	readonly catalogueTextReadIo?: TreeReadIo;
}

export function authoringBinding(record: AuthoringRecord): BindingSnapshot {
	return record.kind === "publish" ? record.result.successorBinding : record.result.binding;
}

export function authoringPredecessor(record: AuthoringRecord): BindingSnapshot | undefined {
	if (record.kind === "publish") {
		return record.binding;
	}
	return record.kind === "checkout" ? record.expectedBinding : undefined;
}

export type AuthoringRecordingMode = "inspect" | "explicit" | "completion" | "automatic";
export type AuthoringRecord =
	| BindingCreateRecord
	| StoredPublicationRecord
	| BindingCheckoutRecord
	| ReferenceAttachmentRecord
	| CopyAttachmentRecord;

function isAuthoringRecord(record: StoredOperation | undefined): record is AuthoringRecord {
	return (
		record !== undefined &&
		(record.kind === "publish" ||
			record.kind === "create" ||
			record.kind === "checkout" ||
			isReferenceAttachment(record) ||
			isCopyAttachment(record))
	);
}

/** Native callers are trusted, but their input and captured admission are checked on every entry. */
export interface AuthoringContext {
	readonly sessionId: string;
	readonly consumerId: string;
	readonly workspaceId: string;
	readonly signal: Readonly<AbortSignal>;
	/** Recheck captured admission and caller provenance before interpreting the combined signal. */
	readonly requireAdmission?: () => void;
	readonly origin: CreateOrigin;
	readonly validate: (origin: CreateOrigin) => boolean;
	readonly checkout: BindingCheckoutGate;
	readonly publication: PublicationGate;
	readonly consume: (record: AuthoringRecord) => void;
	readonly bindings: (scope: LockScope) => Promise<readonly BindingSnapshot[]>;
	readonly admitRecording: (operation: OperationKey, signal?: Readonly<AbortSignal>) => void;
	readonly record: (
		record: AuthoringRecord,
		mode: AuthoringRecordingMode,
		recordingSignal: Readonly<AbortSignal>,
	) => RegistryStatus;
	readonly eligible: (record: AuthoringRecord) => boolean;
	readonly canRetryRecording: (record: AuthoringRecord) => boolean;
	readonly requestReconciliation: () => void;
}

export class AuthoringAdmissionError extends Error {
	override readonly name = "AuthoringAdmissionError";
	readonly reason: "stale_runtime" | "session_busy";
	constructor(reason: AuthoringAdmissionError["reason"]) {
		super("Authoring admission is unavailable");
		this.reason = reason;
	}
}

export class AuthoringCallCancelledError extends Error {
	override readonly name = "AuthoringCallCancelledError";
	override readonly cause: Error;
	constructor(cause: Readonly<Error>) {
		super("Authoring call was cancelled", { cause });
		this.cause = cause;
	}
}

export interface AuthoringReadContext {
	readonly signal: Readonly<AbortSignal>;
	readonly bindings: (scope: LockScope) => Promise<readonly BindingSnapshot[]>;
}

export class AuthoringReadMissingError extends Error {
	override readonly name = "AuthoringReadMissingError";
	readonly reason: "binding" | "selected-version";
	constructor(reason: AuthoringReadMissingError["reason"]) {
		super("No published selection is available for this binding");
		this.reason = reason;
	}
}

function isAuthoringAdmissionError(value: unknown): value is AuthoringAdmissionError {
	try {
		return Error.isError(value) && value instanceof AuthoringAdmissionError;
	} catch {
		return false;
	}
}

function readTarget(value: unknown): ReadInput["target"] {
	const target = fixedDataFields(value, [
		["kind", "bindingId"],
		["kind", "ref"],
	]);
	if (target.get("kind") === "version" && target.has("ref")) {
		return { kind: "version", ref: referenceRef(target.get("ref")) };
	}
	if (target.get("kind") === "binding" && target.has("bindingId")) {
		const id = parseIdentifier("binding", target.get("bindingId"));
		if (id.ok) {
			return { kind: "binding", bindingId: id.value };
		}
	}
	throw new InputValidationError("Invalid read target");
}

function mutationOptions(
	value: unknown,
	admission: Readonly<AbortSignal>,
): { readonly operationId: string; readonly signal: AbortSignal; readonly callerSignal?: AbortSignal } {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["operationId"], ["operationId", "signal"]]);
		const id = parseIdentifier("operation", fields.get("operationId"));
		const signal = fields.get("signal");
		if (!id.ok || (fields.has("signal") && !(signal instanceof AbortSignal))) {
			throw new InputValidationError("Invalid authoring mutation options");
		}
		return {
			operationId: id.value,
			signal: AbortSignal.any([admission, ...(signal instanceof AbortSignal ? [signal] : [])]),
			...(signal instanceof AbortSignal ? { callerSignal: signal } : {}),
		};
	});
}

/** Shared native authoring recovery, independent of Pi, tools and wire transports. */
export class AuthoringService {
	readonly #root: StoreRoot;
	readonly #options: AuthoringOptions;
	readonly #namespace: PublicationNamespace;
	readonly #referenceNamespace: ReferenceAttachmentNamespace | undefined;
	readonly #copyNamespace: CopyAttachmentNamespace | undefined;
	readonly #headText = new CatalogueHeadText();

	constructor(
		root: StoreRoot,
		options: AuthoringOptions = {},
		referenceNamespace?: ReferenceAttachmentNamespace,
		copyNamespace?: CopyAttachmentNamespace,
	) {
		this.#root = root;
		this.#options = options;
		this.#referenceNamespace = referenceNamespace;
		this.#copyNamespace = copyNamespace;
		this.#namespace = new PublicationNamespace(root, options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS);
	}

	create(context: AuthoringContext, value: unknown, options: unknown): Promise<BindingReceipt> {
		const mutation = mutationOptions(options, context.signal);
		const input = ownBindingCreate(
			{ operationId: mutation.operationId, origin: context.origin, workspaceId: context.workspaceId, request: value },
			this.#root.identity.storageId,
		);
		this.#require(context);
		return this.#root.run(async (scope) => {
			await context.bindings(scope);
			this.#require(context);
			let recordingMode: AuthoringRecordingMode = "explicit";
			const record = await new BindingCreates(
				this.#root,
				{
					validate: context.validate,
					refresh: async (origin, admission) => {
						try {
							await context.bindings(admission);
							return context.validate(origin);
						} catch (error) {
							if (isAuthoringAdmissionError(error)) {
								return false;
							}
							throw error;
						}
					},
					consume: () => {},
				},
				{
					...this.#options,
					// Only the checked canonical commit reaches this synchronous, pre-visibility boundary.
					rename: (temporary, path) => {
						context.admitRecording(input.operation, mutation.callerSignal);
						recordingMode = "completion";
						(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
					},
				},
			).createRecord(
				{
					operationId: mutation.operationId,
					origin: input.origin,
					workspaceId: input.workspaceId,
					request: input.request,
				},
				scope,
			);
			// CREATE has established its committed canonical result and drained its native child scope.
			// Recording can be vetoed by cancellation, but the committed receipt must still return.
			return this.#receipt(context, record, recordingMode, mutation.signal);
		}, mutation.signal);
	}

	attach(context: AuthoringContext, value: unknown, options: unknown): Promise<BindingReceipt> {
		return this.#attach(context, value, options, false);
	}

	/** Native-only checked draft adoption; public attachment remains exact-version addressed. */
	attachDraft(context: AuthoringContext, value: unknown, options: unknown): Promise<BindingReceipt> {
		return this.#attach(context, value, options, true);
	}

	#attach(context: AuthoringContext, value: unknown, options: unknown, draft: boolean): Promise<BindingReceipt> {
		const mutation = mutationOptions(options, context.signal);
		const fields = validateInput(() =>
			fixedDataFields(value, [draft ? ["mode", "source", "feedback"] : ["mode", "ref", "feedback"]]),
		);
		const copy = fields.get("mode") === "copy";
		const ownCopy = draft ? ownDraftCopyAttachment : ownCopyAttachment;
		const input = (copy ? ownCopy : ownReferenceAttachment)(
			{ operationId: mutation.operationId, origin: context.origin, workspaceId: context.workspaceId, request: value },
			this.#root.identity.storageId,
		);
		this.#require(context);
		return this.#root.run(async (scope) => {
			await context.bindings(scope);
			this.#require(context);
			let recordingMode: AuthoringRecordingMode = "explicit";
			const attachments = new (copy ? CopyAttachments : ReferenceAttachments)(
				this.#root,
				{
					validate: context.validate,
					refresh: async (origin, admission) => {
						try {
							await context.bindings(admission);
							return context.validate(origin);
						} catch (error) {
							if (isAuthoringAdmissionError(error)) {
								return false;
							}
							throw error;
						}
					},
					consume: () => {},
				},
				{
					...this.#options,
					rename: (temporary, path) => {
						context.admitRecording(input.operation, mutation.callerSignal);
						recordingMode = "completion";
						(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
					},
				},
				copy ? this.#copyNamespace : this.#referenceNamespace,
			);
			const request = {
				operationId: mutation.operationId,
				origin: input.origin,
				workspaceId: input.workspaceId,
				request: input.request,
			};
			const record = await (draft && attachments instanceof CopyAttachments
				? attachments.attachDraftRecord(request, scope)
				: attachments.attachRecord(request, scope));
			return this.#receipt(context, record, recordingMode, mutation.signal);
		}, mutation.signal);
	}

	checkout(context: AuthoringContext, value: unknown, options: unknown): Promise<BindingReceipt> {
		const mutation = mutationOptions(options, context.signal);
		const fields = validateInput(() => fixedDataFields(value, [["bindingId", "expectedBindingGeneration", "ref"]]));
		const input = ownBindingCheckout(
			{
				operationId: mutation.operationId,
				origin: {
					...context.origin,
					bindingId: fields.get("bindingId"),
					bindingGeneration: fields.get("expectedBindingGeneration"),
				},
				workspaceId: context.workspaceId,
				request: value,
			},
			this.#root.identity.storageId,
		);
		this.#require(context);
		return this.#root.run(async (scope) => {
			await this.bindings(context);
			this.#requireCurrentBranch(context);
			let recordingMode: AuthoringRecordingMode = "explicit";
			const record = await new BindingCheckouts(this.#root, context.checkout, {
				...this.#options,
				rename: (temporary, path) => {
					context.admitRecording(input.operation, mutation.callerSignal);
					recordingMode = "completion";
					(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
				},
			}).checkout(
				{
					operationId: input.operation.operationId,
					origin: input.origin,
					workspaceId: input.workspaceId,
					request: input.request,
				},
				scope,
			);
			return this.#receipt(context, record, recordingMode, mutation.signal);
		}, mutation.signal);
	}

	publish(context: AuthoringContext, value: unknown, options: unknown): Promise<PublicationReceipt> {
		const mutation = mutationOptions(options, context.signal);
		const request = ownPublishRequest(value, this.#root.modelLimits);
		this.#require(context);
		const operation = this.#key(context, mutation.operationId);
		const proved: { receipt?: PublicationReceipt } = {};
		const pending = this.#root.run(async (scope) => {
			const replay = await this.#root.run((bindingScope) => {
				const prepare = async (): Promise<PublicationReceipt | undefined> => {
					const projected = await context.bindings(bindingScope);
					const recorded = await this.#recordedPublicationRetry(context, request, operation, scope, (receipt) => {
						proved.receipt = receipt;
					});
					if (recorded === "refresh") {
						return prepare();
					}
					if (recorded) {
						return recorded;
					}
					await this.#mergeBindings(context, bindingScope, projected);
					return undefined;
				};
				return prepare();
			}, context.signal);
			if (replay) {
				return replay;
			}
			this.#requireCurrentBranch(context);
			const existing = await this.#record(operation, scope);
			const records = existing?.kind === "publish" ? [] : await this.#records(scope);
			const initial = records.find(
				(record) =>
					record.state === "committed" &&
					"initialArtefact" in record.result &&
					authoringBinding(record).id === request.bindingId &&
					context.eligible(record),
			);
			let initialArtefact = existing?.kind === "publish" ? existing.initialArtefact : undefined;
			if (existing?.kind !== "publish" && initial && "initialArtefact" in initial.result) {
				({ initialArtefact } = initial.result);
			}
			const origin =
				existing?.kind === "publish"
					? existing.origin
					: {
							...context.origin,
							bindingId: request.bindingId,
							bindingGeneration: request.expectedBindingGeneration,
						};
			const files = await this.#publicationFiles(existing?.kind === "publish" ? existing : undefined, scope);
			if (!files) {
				if (existing?.kind === "publish") {
					throw new LibraryBundleEvidenceError(
						"missing",
						join(this.#root.paths.libraries, existing.result.version.libraryBundleId),
					);
				}
				throw new InputValidationError("Authoring publication requires an offline library provider");
			}
			const commitment: { record?: PublicationRecord } = {};
			let mode: AuthoringRecordingMode = "explicit";
			const publications = new Publications(
				this.#root,
				{
					...context.publication,
					committed: (record) => {
						commitment.record = record;
						context.consume(record);
					},
				},
				{
					...this.#options.publication,
					rename: (temporary, path) => {
						context.admitRecording(operation, mutation.callerSignal);
						mode = "completion";
						(this.#options.publication?.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
					},
				},
			);
			const input = {
				operationId: operation.operationId,
				origin,
				request,
				bundle: {
					files,
					digest: parseCaptureInventory(OwnedFiles.inventoryOf(files)).digest,
				},
				...(initialArtefact ? { initialArtefact } : {}),
			};
			await (request.source.kind === "draft"
				? publications.publishDraft(input, scope)
				: publications.publish(input, scope));
			if (!commitment.record) {
				throw new TypeError("Publication completed without canonical commitment evidence");
			}
			return this.#publicationReceipt(context, commitment.record, mode, mutation.signal);
		}, mutation.signal);
		return Promise.try(async () => {
			const [drained] = await Promise.allSettled([pending]);
			if (drained.status === "fulfilled") {
				return drained.value;
			}
			if (proved.receipt) {
				return proved.receipt;
			}
			throw errorCause(drained.reason);
		});
	}

	#recordedPublicationRetry(
		context: AuthoringContext,
		request: OwnedPublishRequest,
		operation: OperationKey,
		scope: LockScope,
		remember: (receipt: PublicationReceipt) => void,
	): Promise<PublicationReceipt | "refresh" | undefined> {
		return this.#locked(scope, async (): Promise<PublicationReceipt | "refresh" | undefined> => {
			const saved = await this.#namespace.read(operation);
			if (saved?.kind !== "publish" || saved.state !== "committed" || !matchesPublicationRequest(saved, request)) {
				return undefined;
			}
			const checked = await this.#provePublication(saved, scope);
			if (checked.state !== "committed") {
				return undefined;
			}
			this.#require(context);
			if (!context.validate(context.origin)) {
				return "refresh";
			}
			if (!context.validate(checked.origin) || !context.eligible(checked)) {
				return undefined;
			}
			const receipt = this.#publicationReceipt(context, checked, "inspect", scope.signal);
			this.#require(context);
			if (scope.signal?.aborted === true) {
				throw new LockCancelledError(this.#root.path);
			}
			if (receipt.registry.status !== "recorded") {
				return undefined;
			}
			remember(receipt);
			return receipt;
		});
	}

	async #publicationFiles(
		record: StoredPublicationRecord | undefined,
		scope: LockScope,
	): Promise<OwnedFiles | undefined> {
		if (record) {
			const original = await new LibraryBundles(this.#root).readExisting(record.result.version.libraryBundleId, scope);
			if (original) {
				return original;
			}
		}
		const libraries = await this.#options.loadLibraries?.();
		if (
			record &&
			libraries &&
			parseCaptureInventory(OwnedFiles.inventoryOf(libraries.files)).digest !== record.result.version.libraryBundleId
		) {
			return undefined;
		}
		return libraries?.files;
	}

	read(context: AuthoringReadContext, value: unknown, options?: unknown): Promise<ReadSnapshot> {
		const input = validateInput((): ReadInput => {
			const fields = publicationFields(value, ["target"], ["paths", "limitBytes"]);
			const target = readTarget(fields.get("target"));
			const paths = fields.has("paths")
				? arrayValues(fields.get("paths"), this.#root.modelLimits.files).map((path) => normaliseFilePath(path))
				: undefined;
			const limitBytes = fields.get("limitBytes");
			if (
				(paths !== undefined && new Set(paths).size !== paths.length) ||
				(fields.has("limitBytes") &&
					(typeof limitBytes !== "number" ||
						!Number.isSafeInteger(limitBytes) ||
						limitBytes < 0 ||
						limitBytes > this.#root.modelLimits.versionBytes))
			) {
				throw new InputValidationError("Invalid read bounds or paths");
			}
			return {
				target,
				...(paths === undefined ? {} : { paths }),
				...(typeof limitBytes === "number" ? { limitBytes } : {}),
			};
		});
		const signal = validateInput(() => {
			if (options === undefined) {
				return context.signal;
			}
			const fields = fixedDataFields(options, [[], ["signal"]]);
			if (!fields.has("signal")) {
				return context.signal;
			}
			const caller = fields.get("signal");
			if (!(caller instanceof AbortSignal)) {
				throw new InputValidationError("Invalid read cancellation signal");
			}
			return AbortSignal.any([context.signal, caller]);
		});
		if (context.signal.aborted) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		return this.#root.run(async (scope) => {
			const read = (ref: VersionRef): Promise<ReadSnapshot> =>
				new PublishedReads(this.#root).read(
					{
						ref,
						...(input.paths === undefined ? {} : { paths: input.paths }),
						...(input.limitBytes === undefined ? {} : { limitBytes: input.limitBytes }),
					},
					scope,
				);
			if (input.target.kind === "version") {
				return read(input.target.ref);
			}
			const { bindingId } = input.target;
			const bindings = await context.bindings(scope);
			const binding = bindings.find((selected) => selected.id === bindingId);
			if (!binding?.selectedVersion) {
				throw new AuthoringReadMissingError(binding === undefined ? "binding" : "selected-version");
			}
			return read(binding.selectedVersion);
		}, signal);
	}

	list(
		context: Pick<AuthoringReadContext, "signal"> & CatalogueOrigin,
		value: unknown,
		options?: unknown,
	): Promise<Page<ArtefactSummary>> {
		const page = new CataloguePage(this.#root.identity.storageId, context, value);
		const signal = validateInput(() => {
			if (options === undefined) {
				return context.signal;
			}
			const fields = fixedDataFields(options, [[], ["signal"]]);
			if (!fields.has("signal")) {
				return context.signal;
			}
			const caller = fields.get("signal");
			if (!(caller instanceof AbortSignal)) {
				throw new InputValidationError("Invalid catalogue cancellation signal");
			}
			return AbortSignal.any([context.signal, caller]);
		});
		return this.#readCataloguePage(page, context.signal, signal, (catalogue) => catalogue);
	}

	readGallery(
		context: Pick<AuthoringReadContext, "signal"> & CatalogueOrigin,
		input: GalleryQuery,
	): Promise<GalleryPage> {
		const { scope, query, cursor, ...selection } = input;
		const { storageId } = this.#root.identity;
		const page = new CataloguePage(storageId, context, {
			scope,
			query,
			...(cursor === undefined ? {} : { cursor }),
			limit: 20,
		});
		// The operations fence serialises manifest commitment, so the selected history shares the catalogue snapshot.
		return this.#readCataloguePage(page, context.signal, context.signal, (catalogue, fencedScope) =>
			readGalleryPage(selection, catalogue, (request) =>
				this.#readVersionPage(new VersionPage(storageId, request), fencedScope),
			),
		);
	}

	#readCataloguePage<Value>(
		page: CataloguePage,
		admission: Readonly<AbortSignal>,
		signal: Readonly<AbortSignal>,
		use: (catalogue: Page<ArtefactSummary>, scope: LockScope) => Value | Promise<Value>,
	): Promise<Value> {
		if (admission.aborted) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		return this.#root.run(async (scope) => {
			const limits = this.#options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS;
			if (!page.searchesText) {
				return this.#locked(scope, async () =>
					use(await readCatalogue(this.#root, this.#namespace, limits, page, scope), scope),
				);
			}
			const snapshot = await this.#locked(scope, () =>
				readCatalogueTextSnapshot(this.#root, this.#namespace, limits, page, scope),
			);
			const requireActive = (): void => {
				if (scope.signal?.aborted === true) {
					throw new LockCancelledError(this.#root.path);
				}
			};
			const reads = new PublishedReads(this.#root, this.#options.catalogueTextReadIo);
			let extractedBytes = 0;
			await pMap(
				snapshot.entries,
				async (entry) => {
					requireActive();
					let text = "";
					if (entry.version) {
						const checked = await reads.read(
							{
								ref: entry.version.ref,
								paths: ["index.html"],
								limitBytes: Math.min(HEAD_TEXT_SOURCE_BYTES, this.#root.modelLimits.versionBytes),
							},
							scope,
						);
						requireActive();
						if (!isDeepStrictEqual(checked.version, entry.version)) {
							throw new CatalogueCursorError();
						}
						text = this.#headText.text(this.#root.identity.storageId, checked);
						extractedBytes += Buffer.byteLength(text);
						if (extractedBytes > 8_388_608) {
							throw new HeadTextLimitError();
						}
					}
					requireActive();
					page.add(entry.summary, "", text);
				},
				{ concurrency: 1 },
			);
			return this.#locked(scope, async () => {
				const current = await readCatalogueTextSnapshot(this.#root, this.#namespace, limits, page, scope);
				requireActive();
				if (snapshot.generation !== current.generation) {
					throw new CatalogueCursorError();
				}
				const result = page.finish(snapshot.generation);
				if (Buffer.byteLength(JSON.stringify(result)) > 4_194_304) {
					throw new HeadTextLimitError();
				}
				return use(result, scope);
			});
		}, signal);
	}

	publishedContentUsage(
		context: Pick<AuthoringReadContext, "signal"> & CatalogueOrigin,
		value: unknown,
		options?: unknown,
	): Promise<PublishedContentUsage> {
		const usage = new PublishedContentUsageScan(context, value);
		const signal = validateInput(() => {
			if (options === undefined) {
				return context.signal;
			}
			const fields = fixedDataFields(options, [[], ["signal"]]);
			if (!fields.has("signal")) {
				return context.signal;
			}
			const caller = fields.get("signal");
			if (!(caller instanceof AbortSignal)) {
				throw new InputValidationError("Invalid artefact content usage cancellation signal");
			}
			return AbortSignal.any([context.signal, caller]);
		});
		if (context.signal.aborted) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		return this.#root.run(async (scope) => {
			const appData = new AppDataStore(this.#root);
			const candidates = await appData.usageCandidates(scope);
			const dataOrigins = new Map<ArtefactId, CatalogueOrigin | undefined>(candidates.map((id) => [id, undefined]));
			const draftOwners = await this.#usageInventory(scope, usage, dataOrigins);
			// The inventory must finish and release the operations fence before any data fence is acquired.
			await mapDrained(
				[...dataOrigins],
				async ([id, origin]) => {
					if (!origin) {
						throw new StorageRecordError(
							"application data usage",
							new InputValidationError("Application data state lacks a checked headed manifest"),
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
		const root = await ManagedDirectory.admit(this.#root.path);
		const locks = await root.child("locks");
		const name = "operations.lock";
		let prior = await locks.file(name);
		const limits = this.#options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS;
		if (!prior) {
			// Writers create the fence before mutating and never unlink it. Never use unlocked inventory evidence.
			const hasEvidence = await catalogueInventoryExists(this.#root, this.#namespace, limits, scope);
			prior = await locks.file(name);
			if (!prior) {
				if (hasEvidence) {
					throw new UnsafeStoreEntryError(join(locks.path, name));
				}
				return undefined;
			}
		}
		const verify = prior;
		return this.#locked(
			scope,
			async () => {
				await verify();
				const draftOwners = await readCatalogueUsageInventory(
					this.#root,
					this.#namespace,
					limits,
					{
						published: (manifest) => {
							usage.add(manifest);
							const { id, sessionId, workspaceId } = manifest;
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
			true,
		);
	}

	versions(
		context: Pick<AuthoringReadContext, "signal">,
		value: unknown,
		options?: unknown,
	): Promise<Page<VersionInfo>> {
		const page = new VersionPage(this.#root.identity.storageId, value);
		const signal = validateInput(() => {
			if (options === undefined) {
				return context.signal;
			}
			const fields = fixedDataFields(options, [[], ["signal"]]);
			if (!fields.has("signal")) {
				return context.signal;
			}
			const caller = fields.get("signal");
			if (!(caller instanceof AbortSignal)) {
				throw new InputValidationError("Invalid versions cancellation signal");
			}
			return AbortSignal.any([context.signal, caller]);
		});
		if (context.signal.aborted) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		return this.#root.run(
			(scope) =>
				this.#locked(scope, () => this.#readVersionPage(page, scope), this.#root.artefactPaths(page.artefactId).lock),
			signal,
		);
	}

	async #readVersionPage(page: VersionPage, scope: LockScope): Promise<Page<VersionInfo>> {
		const requireActive = (): void => {
			if (scope.signal?.aborted === true) {
				throw new LockCancelledError(this.#root.path);
			}
		};
		requireActive();
		const manifest = await readArtefactManifest(this.#root, page.artefactId, scope);
		requireActive();
		return page.finish(manifest);
	}

	bindings(context: AuthoringContext): Promise<readonly BindingSnapshot[]> {
		this.#require(context);
		return this.#root.run(async (scope) => {
			const projected = await context.bindings(scope);
			return this.#mergeBindings(context, scope, projected);
		}, context.signal);
	}

	async #mergeBindings(
		context: AuthoringContext,
		scope: LockScope,
		projected: readonly BindingSnapshot[],
	): Promise<readonly BindingSnapshot[]> {
		const records = await this.#records(scope);
		const merge = async (selected: readonly BindingSnapshot[]): Promise<readonly BindingSnapshot[]> => {
			// Refresh compatible new references without discarding this invocation's selected ancestry.
			if (!context.validate(context.origin)) {
				return merge(await context.bindings(scope));
			}
			this.#requireCurrentBranch(context);
			const bindings = new Map(selected.map((binding) => [binding.id, binding]));
			const eligible = records.filter((record) => record.state === "committed" && context.eligible(record));
			for (const record of eligible) {
				if (authoringPredecessor(record) === undefined && !bindings.has(authoringBinding(record).id)) {
					bindings.set(authoringBinding(record).id, authoringBinding(record));
					context.consume(record);
				}
			}
			// Namespace order is not generation order. Advance only exact canonical predecessor links.
			let remaining = eligible.length;
			while (remaining > 0) {
				remaining -= 1;
				let advanced = false;
				for (const record of eligible) {
					if (
						authoringPredecessor(record) !== undefined &&
						isDeepStrictEqual(bindings.get(authoringBinding(record).id), authoringPredecessor(record))
					) {
						bindings.set(authoringBinding(record).id, authoringBinding(record));
						context.consume(record);
						advanced = true;
					}
				}
				if (!advanced) {
					break;
				}
			}
			return structuredClone([...bindings.values()]);
		};
		return merge(projected);
	}

	async bindingsPage(
		context: AuthoringContext & { readonly recoveryClientId: string },
		value: unknown = {},
	): Promise<Page<BindingSnapshot>> {
		const input = recoveryPageInput(value);
		this.#require(context);
		try {
			return await this.#root.run(async () => {
				const scan = this.#pageScan<BindingSnapshot>(context, "bindings", input);
				const bindings = await this.bindings(context);
				this.#requireCurrentBranch(context);
				for (const binding of bindings.toSorted((left, right) => left.id.localeCompare(right.id))) {
					scan.add(binding);
				}
				return scan.finish();
			}, context.signal);
		} catch (error) {
			return this.#recoveryPageFailure(context, error);
		}
	}

	async operationsPage(
		context: AuthoringContext & { readonly recoveryClientId: string },
		value: unknown = {},
	): Promise<Page<OperationReceipt>> {
		const input = recoveryPageInput(value, true);
		this.#require(context);
		try {
			return await this.#root.run(async (scope) => {
				const result = await this.#locked(scope, async () => {
					const scan = this.#pageScan<OperationReceipt>(context, "operations", input);
					const directory = await this.#namespace.directory();
					const names = await directory.names(
						(this.#options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS).entries,
					);
					// Namespace capacity and record-byte contracts bound the scan; retain at most one decoded record at a time.
					await pMap(
						names.filter((entry) => /^[a-f\d]{64}\.json$/u.test(entry)).toSorted(),
						async (name) => {
							this.#require(context);
							let record = await this.#namespace.readName(name);
							if (
								!isAuthoringRecord(record) ||
								record.operation.sessionId !== context.sessionId ||
								record.operation.consumerId !== context.consumerId
							) {
								return;
							}
							if (record.kind === "publish") {
								record = await this.#provePublication(record, scope);
							}
							this.#require(context);
							const inspection = this.#inspection(context, record);
							if (input.status === undefined || inspection.status === input.status) {
								scan.add(inspection, [record, inspection]);
							}
						},
						{ concurrency: 1 },
					);
					this.#require(context);
					return scan.finish();
				});
				this.#require(context);
				return result;
			}, context.signal);
		} catch (error) {
			return this.#recoveryPageFailure(context, error);
		}
	}

	#recoveryPageFailure(context: AuthoringContext, error: unknown): never {
		// Only classify signal-only rejection after the admitted native scope has drained, never wrappers or aggregates.
		if (context.signal.aborted && (error instanceof LockCancelledError || error === context.signal.reason)) {
			this.#require(context);
		}
		throw errorCause(error);
	}

	#pageScan<Value>(
		context: AuthoringContext & { readonly recoveryClientId: string },
		kind: "bindings" | "operations",
		input: ReturnType<typeof recoveryPageInput>,
	): RecoveryPageScan<Value> {
		return new RecoveryPageScan(input, context.recoveryClientId, {
			storageId: this.#root.identity.storageId,
			sessionId: context.sessionId,
			consumerId: context.consumerId,
			workspaceId: context.workspaceId,
			kind,
			limit: input.limit,
			...(input.status === undefined ? {} : { status: input.status }),
		});
	}

	operations(context: AuthoringContext): Promise<readonly OperationReceipt[]> {
		this.#require(context);
		return this.#root.run(async (scope) => {
			const records = await this.#records(scope);
			this.#require(context);
			return records
				.filter(
					(record) =>
						record.operation.sessionId === context.sessionId && record.operation.consumerId === context.consumerId,
				)
				.map((record) => this.#inspection(context, record));
		}, context.signal);
	}

	operation(context: AuthoringContext, value: unknown): Promise<OperationReceipt> {
		const key = this.#key(context, value);
		this.#require(context);
		return this.#root.run(async (scope) => {
			const record = await this.#record(key, scope);
			this.#require(context);
			if (!isAuthoringRecord(record)) {
				throw new PublicationOperationMissingError();
			}
			return this.#inspection(context, record);
		}, context.signal);
	}

	reconcile(context: AuthoringContext, value: unknown): Promise<OperationReceipt> {
		const key = this.#key(context, value);
		this.#require(context);
		return this.#root.run(async (scope) => {
			const record = await this.#record(key, scope);
			this.#require(context);
			await context.bindings(scope);
			this.#requireCurrentBranch(context);
			if (!isAuthoringRecord(record)) {
				throw new PublicationOperationMissingError();
			}
			if (!context.eligible(record)) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			if (record.kind === "publish") {
				if (record.state === "committed" && !isDraftReservation(record)) {
					return {
						...this.#identity(record),
						kind: "publish",
						status: "committed",
						receipt: this.#publicationReceipt(context, record, "explicit"),
					};
				}
				const files = await this.#publicationFiles(record, scope);
				if (files) {
					await new LibraryBundles(this.#root).ensure(files, scope);
				}
				let canonical: StoredPublicationRecord = record;
				let mode: AuthoringRecordingMode = "explicit";
				const inspection = await new Publications(
					this.#root,
					{
						...context.publication,
						committed: (proven) => {
							canonical = proven;
							context.consume(proven);
						},
					},
					{
						...this.#options.publication,
						rename: (temporary, path) => {
							context.admitRecording(key);
							mode = "completion";
							(this.#options.publication?.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
						},
					},
				).reconcile({ sessionId: context.sessionId, consumerId: context.consumerId }, key.operationId, scope);
				return this.#publicationInspection(context, canonical, inspection, mode);
			}
			if (record.state === "reserved") {
				const receipt = await this.#resumeReserved(context, record);
				return { ...this.#identity(record), status: "committed", kind: record.kind, receipt };
			}
			return {
				...this.#identity(record),
				status: "committed",
				kind: record.kind,
				receipt: this.#receipt(context, record, "explicit"),
			};
		}, context.signal);
	}

	#resumeReserved(
		context: AuthoringContext,
		record: Exclude<AuthoringRecord, StoredPublicationRecord>,
	): Promise<BindingReceipt> {
		const original = { ...context, origin: record.origin };
		const options = { operationId: record.operation.operationId };
		if (record.kind === "create") {
			const artefact = record.result.initialArtefact;
			return this.create(
				{ ...original, workspaceId: artefact.workspaceId },
				{
					format: artefact.format,
					title: artefact.title,
					description: artefact.description,
					feedback: authoringBinding(record).feedback.kind,
				},
				options,
			);
		}
		const scoped = { ...original, workspaceId: record.workspaceId };
		if (record.kind === "checkout") {
			return this.checkout(scoped, record.request, options);
		}
		return "source" in record.request
			? this.attachDraft(scoped, record.request, options)
			: this.attach(scoped, record.request, options);
	}

	/** Reread canonical records each time; no second receipt, binding or pending-operation store. */
	reconcilePending(context: AuthoringContext): Promise<boolean> {
		this.#require(context);
		return this.#root.run(async (scope) => {
			await this.bindings(context);
			const records = await this.#records(scope);
			const retries = await pMap(
				records,
				async (record) => {
					if (
						record.state !== "committed" ||
						record.origin.sessionId !== context.sessionId ||
						context.record(record, "inspect", context.signal).status === "recorded"
					) {
						return false;
					}
					// A previous append in this pass advanced the branch; obtain checked canonical facts again.
					await context.bindings(scope);
					this.#require(context);
					const registry = context.record(record, "automatic", context.signal);
					return registry.status === "pending" && context.canRetryRecording(record);
				},
				{ concurrency: 1 },
			);
			return retries.some(Boolean);
		}, context.signal);
	}

	#require(context: AuthoringContext): void {
		context.requireAdmission?.();
		if (context.signal.aborted) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
	}

	#requireCurrentBranch(context: AuthoringContext): void {
		this.#require(context);
		if (!context.validate(context.origin)) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
	}

	#key(context: AuthoringContext, value: unknown): OperationKey {
		const id = parseIdentifier("operation", value);
		if (!id.ok) {
			throw new InputValidationError("Invalid authoring operation identifier");
		}
		const scope = parsePublicationScope({ sessionId: context.sessionId, consumerId: context.consumerId });
		return { ...scope, storageId: this.#root.identity.storageId, operationId: id.value };
	}

	#identity(record: AuthoringRecord) {
		return {
			operationId: record.operation.operationId,
			origin: structuredClone(record.origin),
			requestDigest: record.requestDigest,
		};
	}

	#inspection(context: AuthoringContext, record: AuthoringRecord): OperationReceipt {
		if (record.kind === "publish") {
			if (record.state === "failed" || record.state === "draft-failed") {
				return { ...this.#identity(record), kind: "publish", status: "failed", error: record.failure };
			}
			return record.state === "committed" && !isDraftReservation(record)
				? {
						...this.#identity(record),
						kind: "publish",
						status: "committed",
						receipt: this.#publicationReceipt(context, record, "inspect"),
					}
				: { ...this.#identity(record), kind: "publish", status: "pending", phase: "capturing" };
		}
		return record.state === "reserved"
			? { ...this.#identity(record), status: "pending", kind: record.kind, phase: "recovering" }
			: {
					...this.#identity(record),
					status: "committed",
					kind: record.kind,
					receipt: this.#receipt(context, record, "inspect"),
				};
	}

	#publicationInspection(
		context: AuthoringContext,
		record: StoredPublicationRecord,
		inspection: PublicationOperation,
		mode: AuthoringRecordingMode,
	): OperationReceipt {
		if (inspection.status !== "committed") {
			return inspection.status === "failed"
				? { ...this.#identity(record), kind: "publish", status: "failed", error: inspection.error }
				: { ...this.#identity(record), kind: "publish", status: "pending", phase: inspection.phase };
		}
		if (isDraftReservation(record)) {
			throw new TypeError("Committed publication lacks captured evidence");
		}
		return {
			...this.#identity(record),
			kind: "publish",
			status: "committed",
			receipt: this.#publicationReceipt(context, record, mode),
		};
	}

	#publicationReceipt(
		context: AuthoringContext,
		record: PublicationRecord,
		mode: AuthoringRecordingMode,
		signal: Readonly<AbortSignal> = context.signal,
	): PublicationReceipt {
		const receipt = this.#receipt(context, record, mode, signal);
		return { ...receipt, version: structuredClone(record.result.version) };
	}

	#receipt(
		context: AuthoringContext,
		record: AuthoringRecord,
		mode: AuthoringRecordingMode,
		recordingSignal: Readonly<AbortSignal> = context.signal,
	): BindingReceipt {
		const registry = context.record(record, mode, recordingSignal);
		if (mode !== "inspect" && registry.status === "pending") {
			context.requestReconciliation();
		}
		return structuredClone({ operationId: record.operation.operationId, binding: authoringBinding(record), registry });
	}

	#record(key: OperationKey, scope: LockScope) {
		return this.#locked(scope, async () => {
			const record = await this.#namespace.read(key);
			return record?.kind === "publish" ? this.#provePublication(record, scope) : record;
		});
	}

	#records(scope: LockScope): Promise<readonly AuthoringRecord[]> {
		return this.#locked(scope, async () => {
			const directory = await this.#namespace.directory();
			const names = await directory.names(
				(this.#options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS).entries,
			);
			const records = await mapDrained(names.filter((name) => /^[a-f\d]{64}\.json$/u.test(name)).toSorted(), (name) =>
				this.#namespace.readName(name),
			);
			return mapDrained(
				records.filter((record) => isAuthoringRecord(record)),
				(record): Promise<AuthoringRecord> =>
					record.kind === "publish" ? this.#provePublication(record, scope) : Promise.resolve(record),
			);
		});
	}

	async #provePublication(record: StoredPublicationRecord, scope: LockScope): Promise<StoredPublicationRecord> {
		let canonical = record;
		const result = await new PublicationCommitReads(this.#root, async (operation) => {
			const current = await this.#namespace.read(operation);
			if (current?.kind !== "publish") {
				throw new PublicationOperationMissingError();
			}
			return current;
		}).read(record, scope, (current) => {
			canonical = current;
		});
		if (!result || isDraftReservation(canonical)) {
			return canonical;
		}
		const { failure: _failure, ...core } = canonical;
		return { ...core, state: "committed" };
	}

	async #locked<Value>(
		scope: LockScope,
		use: () => Promise<Value>,
		path = join(this.#root.paths.locks, "operations.lock"),
		existingOnly = false,
	): Promise<Value> {
		const lock = await this.#root.locks.acquire(path, {
			...(scope.signal ? { signal: scope.signal } : {}),
			...(existingOnly ? { existingOnly } : {}),
		});
		const [result] = await Promise.allSettled([Promise.try(() => lock.run(use, scope.signal))]);
		const [closed] = await Promise.allSettled([Promise.try(() => lock.close())]);
		if (closed.status === "rejected") {
			throw result.status === "rejected"
				? new AggregateError(
						[errorCause(result.reason), errorCause(closed.reason)],
						"Authoring read and release failed",
						{ cause: errorCause(result.reason) },
					)
				: errorCause(closed.reason);
		}
		if (result.status === "rejected") {
			throw errorCause(result.reason);
		}
		return result.value;
	}
}
