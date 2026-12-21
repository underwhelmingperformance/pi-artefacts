/// <reference lib="esnext.error" />

import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import pMap from "p-map";

import { parseIdentifier } from "../api/identifiers.ts";
import type {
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
	isDraftReservation,
} from "../domain/publication.ts";
import type {
	OwnedPublishRequest,
	StoredPublicationRecord,
	PublicationRecord,
	PublicationOperation,
} from "../domain/publication.ts";
import { ownReferenceAttachment, PUBLISHED_INHERITANCE_CONSUMER } from "../domain/reference-attachment.ts";
import type { ReferenceAttachmentRecord } from "../domain/reference-attachment.ts";
import { referenceRef } from "../domain/retained-reference.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { bindingChange } from "../domain/stored-operation.ts";
import type { BindingChange } from "../domain/stored-operation.ts";
import type { OfflineLibraryCatalogue } from "../offline-libraries/catalogue.ts";
import { BindingCheckouts } from "../storage/binding-checkouts.ts";
import type { BindingCheckoutGate } from "../storage/binding-checkouts.ts";
import { BindingCreates } from "../storage/binding-creates.ts";
import type { BindingCreateOptions } from "../storage/binding-creates.ts";
import { CopyAttachments } from "../storage/copy-attachments.ts";
import type { CopyAttachmentNamespace } from "../storage/copy-attachments.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { LibraryBundleEvidenceError, LibraryBundles } from "../storage/library-bundles.ts";
import { ManagedDirectory } from "../storage/managed-descendants.ts";
import { PublicationConnection } from "../storage/publication-connection.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	isCopyAttachment,
	isReferenceAttachment,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "../storage/publication-namespace.ts";
import type { StoredOperation } from "../storage/publication-namespace.ts";
import { publicationListingDigest } from "../storage/publication-pages.ts";
import { Publications } from "../storage/publications.ts";
import type { PublicationOptions, PublicationGate } from "../storage/publications.ts";
import { PublishedReads } from "../storage/published-reads.ts";
import { ReferenceAttachments } from "../storage/reference-attachments.ts";
import type { ReferenceAttachmentNamespace } from "../storage/reference-attachments.ts";
import type { TreeReadIo } from "../storage/sealed-tree.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import { VersionPage } from "../storage/version-pages.ts";
import { BindingReadCancelledError } from "./binding-operation-reads.ts";
import type { GalleryPage, GalleryQuery } from "./gallery-reads.ts";
import { LibraryService } from "./library-service.ts";
import type { LibraryContext } from "./library-service.ts";
import { RecoveryCursor, recoveryPageInput, RecoveryPageScan } from "./recovery-page.ts";

export interface AuthoringOptions extends BindingCreateOptions {
	readonly loadLibraries?: () => Promise<OfflineLibraryCatalogue>;
	readonly publication?: PublicationOptions;
	readonly catalogueTextReadIo?: TreeReadIo;
}

export function authoringBinding(record: AuthoringRecord): BindingSnapshot {
	return record.kind === "publish" ? record.result.successorBinding : record.result.binding;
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
	readonly branchRevision?: () => number;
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
	readonly consume: (change: BindingChange) => void;
	readonly bindingMerge?: () => Pick<AuthoringContext, "eligible" | "consume">;
	readonly bindingsResolved?: (bindings: readonly BindingSnapshot[]) => void;
	readonly recordedOperations: () => readonly OperationKey[];
	readonly bindings: (scope: LockScope) => Promise<readonly BindingSnapshot[]>;
	readonly admitRecording: (operation: OperationKey, signal?: Readonly<AbortSignal>) => void;
	readonly record: (
		record: AuthoringRecord,
		mode: AuthoringRecordingMode,
		recordingSignal: Readonly<AbortSignal>,
	) => RegistryStatus;
	readonly eligible: (record: Pick<BindingChange, "operation" | "origin">) => boolean;
	readonly canRetryRecording: (record: AuthoringRecord) => boolean;
	readonly requestReconciliation: () => void;
}

export interface OperationRegistrySnapshot {
	readonly references: readonly string[] | undefined;
	readonly addedEntries: readonly string[];
	readonly inspect: (record: AuthoringRecord) => RegistryStatus;
}

export interface OperationPageContext extends AuthoringContext {
	readonly recoveryClientId: string;
	readonly registrySnapshot: (storageId: string, signal: Readonly<AbortSignal>) => OperationRegistrySnapshot;
}

export class AuthoringAdmissionError extends Error {
	override readonly name = "AuthoringAdmissionError";
	readonly reason: "stale_runtime" | "session_busy";
	constructor(reason: AuthoringAdmissionError["reason"], options?: Readonly<ErrorOptions>) {
		super("Authoring admission is unavailable", options);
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

function isAbortReason(signal: Readonly<AbortSignal>, error: unknown): boolean {
	if (!signal.aborted) {
		return false;
	}
	const reason: unknown = signal.reason;
	if (Object.is(error, reason)) {
		return true;
	}
	// The worker boundary wraps non-Error reasons with errorCause.
	return (
		!Error.isError(reason) &&
		Error.isError(error) &&
		Object.is(Object.getOwnPropertyDescriptor(error, "cause")?.value, reason)
	);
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
	readonly #library: LibraryService;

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
		this.#library = new LibraryService(root, this.#namespace, {
			get catalogueTextReadIo() {
				return options.catalogueTextReadIo;
			},
			openLocks: async () => {
				const directory = await ManagedDirectory.admit(root.path);
				return directory.child("locks");
			},
			requireAdmission: (signal) => {
				this.#require({ signal });
			},
			withOperations: (scope, use, existingPath) => this.#locked(scope, use, existingPath),
		});
	}

	async #mutate<Value>(
		context: AuthoringContext,
		signal: Readonly<AbortSignal>,
		operation: (scope: LockScope) => Promise<Value>,
	): Promise<Value> {
		try {
			return await this.#root.run(operation, signal);
		} catch (error) {
			const readSignal = BindingReadCancelledError.signalOf(error);
			if (readSignal !== undefined && readSignal !== signal && readSignal !== context.signal) {
				throw error;
			}
			const cancelledAdmission =
				context.signal.aborted &&
				(LockCancelledError.wasCancelledBySignal(error, context.signal) ||
					(LockCancelledError.wasCancelledBySignal(error, signal) && Object.is(signal.reason, context.signal.reason)));
			const cancelled = cancelledAdmission ? context.signal : readSignal;
			if (!cancelled && !isAbortReason(signal, error)) {
				throw error;
			}
			const cause = errorCause(cancelled ? cancelled.reason : error);
			try {
				this.#require(context);
			} catch (admissionError) {
				if (isAuthoringAdmissionError(admissionError)) {
					throw new AuthoringAdmissionError(admissionError.reason, { cause });
				}
				throw admissionError;
			}
			throw new AuthoringCallCancelledError(cause);
		}
	}

	create(context: AuthoringContext, value: unknown, options: unknown): Promise<BindingReceipt> {
		const mutation = mutationOptions(options, context.signal);
		const input = ownBindingCreate(
			{ operationId: mutation.operationId, origin: context.origin, workspaceId: context.workspaceId, request: value },
			this.#root.identity.storageId,
		);
		this.#require(context);
		return this.#mutate(context, mutation.signal, async (scope) => {
			await context.bindings(scope);
			this.#require(context);
			let recordingMode: AuthoringRecordingMode = "explicit";
			const record = await new BindingCreates(
				this.#root,
				{
					get revision() {
						return context.branchRevision?.() ?? 0;
					},
					beforeCommit: () => {
						context.admitRecording(input.operation, mutation.callerSignal);
						recordingMode = "completion";
					},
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
				this.#options,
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
		});
	}

	attach(
		context: AuthoringContext,
		value: unknown,
		options: unknown,
		initialFiles?: OwnedFiles,
	): Promise<BindingReceipt> {
		return this.#attach(context, value, options, initialFiles ?? "published");
	}

	/** Native-only checked draft adoption; public attachment remains exact-version addressed. */
	attachDraft(context: AuthoringContext, value: unknown, options: unknown): Promise<BindingReceipt> {
		return this.#attach(context, value, options, "draft");
	}

	#attach(
		context: AuthoringContext,
		value: unknown,
		options: unknown,
		source: "draft" | "published" | OwnedFiles,
	): Promise<BindingReceipt> {
		const draft = source === "draft";
		const mutation = mutationOptions(options, context.signal);
		const fields = validateInput(() =>
			fixedDataFields(value, [draft ? ["mode", "source", "feedback"] : ["mode", "ref", "feedback"]]),
		);
		const copy = fields.get("mode") === "copy";
		const initialFiles = typeof source === "string" ? undefined : source;
		if (
			initialFiles &&
			(copy || context.origin.consumerId !== PUBLISHED_INHERITANCE_CONSUMER || fields.get("feedback") !== "pi")
		) {
			throw new InputValidationError("Only a Pi clone can include a working draft");
		}
		const ownCopy = draft ? ownDraftCopyAttachment : ownCopyAttachment;
		const input = (copy ? ownCopy : ownReferenceAttachment)(
			{ operationId: mutation.operationId, origin: context.origin, workspaceId: context.workspaceId, request: value },
			this.#root.identity.storageId,
		);
		this.#require(context);
		return this.#mutate(context, mutation.signal, async (scope) => {
			await context.bindings(scope);
			this.#require(context);
			let recordingMode: AuthoringRecordingMode = "explicit";
			const attachments = new (copy ? CopyAttachments : ReferenceAttachments)(
				this.#root,
				{
					get revision() {
						return context.branchRevision?.() ?? 0;
					},
					beforeCommit: () => {
						context.admitRecording(input.operation, mutation.callerSignal);
						recordingMode = "completion";
					},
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
					consume: (origin: CreateOrigin, { binding }: { readonly binding: BindingSnapshot }) => {
						if (binding.selectedVersion !== undefined) {
							context.consume({ kind: "attach", operation: input.operation, origin, binding });
						}
					},
				},
				this.#options,
				copy ? this.#copyNamespace : this.#referenceNamespace,
			);
			const request = {
				operationId: mutation.operationId,
				origin: input.origin,
				workspaceId: input.workspaceId,
				request: input.request,
			};
			if (attachments instanceof ReferenceAttachments) {
				const reference = await attachments.attachRecord(request, scope, initialFiles);
				return this.#receipt(context, reference, recordingMode, mutation.signal);
			}
			const record = await (draft
				? attachments.attachDraftRecord(request, scope)
				: attachments.attachRecord(request, scope));
			return this.#receipt(context, record, recordingMode, mutation.signal);
		});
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
		return this.#mutate(context, mutation.signal, async (scope) => {
			await this.bindings(context);
			this.#requireCurrentBranch(context);
			let recordingMode: AuthoringRecordingMode = "explicit";
			const record = await new BindingCheckouts(
				this.#root,
				{
					...context.checkout,
					get revision() {
						return context.branchRevision?.() ?? 0;
					},
					beforeCommit: () => {
						context.admitRecording(input.operation, mutation.callerSignal);
						recordingMode = "completion";
					},
				},
				this.#options,
			).checkout(
				{
					operationId: input.operation.operationId,
					origin: input.origin,
					workspaceId: input.workspaceId,
					request: input.request,
				},
				scope,
			);
			return this.#receipt(context, record, recordingMode, mutation.signal);
		});
	}

	publish(context: AuthoringContext, value: unknown, options: unknown): Promise<PublicationReceipt> {
		const mutation = mutationOptions(options, context.signal);
		const request = ownPublishRequest(value, this.#root.modelLimits);
		this.#require(context);
		const operation = this.#key(context, mutation.operationId);
		const proved: { receipt?: PublicationReceipt } = {};
		const pending = this.#mutate(context, mutation.signal, async (scope) => {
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
			const creation =
				existing?.kind === "publish"
					? undefined
					: await this.#locked(scope, () =>
							this.#namespace.bindingCreation(scope, context.sessionId, request.bindingId),
						);
			let initialArtefact = existing?.kind === "publish" ? existing.initialArtefact : undefined;
			if (creation && context.eligible(creation)) {
				({ initialArtefact } = creation.result);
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
					get revision() {
						return context.branchRevision?.() ?? 0;
					},
					beforeCommit: () => {
						context.admitRecording(operation, mutation.callerSignal);
						mode = "completion";
					},
					committed: (record) => {
						commitment.record = record;
						context.consume(bindingChange(record));
					},
				},
				this.#options.publication,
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
		});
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
			const saved = await this.#namespace.read(operation, scope);
			if (saved?.kind !== "publish" || saved.state !== "committed" || !matchesPublicationRequest(saved, request)) {
				return undefined;
			}
			const checked = saved;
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

	list(context: LibraryContext, value: unknown, options?: unknown): Promise<Page<ArtefactSummary>> {
		return this.#library.list(context, value, options);
	}

	readGallery(context: LibraryContext, input: GalleryQuery): Promise<GalleryPage> {
		return this.#library.readGallery(context, input);
	}

	publishedContentUsage(context: LibraryContext, value: unknown, options?: unknown): Promise<PublishedContentUsage> {
		return this.#library.publishedContentUsage(context, value, options);
	}

	versions(
		context: Pick<AuthoringReadContext, "signal">,
		value: unknown,
		options?: unknown,
	): Promise<Page<VersionInfo>> {
		const page = new VersionPage(this.#root.identity.storageId, value).request;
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
		if (signal.aborted) {
			return Promise.reject(new AuthoringCallCancelledError(errorCause(signal.reason)));
		}
		return this.#root
			.run((scope) => this.#root.publications(scope).versions(page), signal)
			.then((versions) => {
				if (context.signal.aborted) {
					throw new AuthoringAdmissionError("stale_runtime");
				}
				if (signal.aborted) {
					throw new AuthoringCallCancelledError(errorCause(signal.reason));
				}
				return versions;
			});
	}

	bindings(context: AuthoringContext): Promise<readonly BindingSnapshot[]> {
		this.#require(context);
		return this.#root.run(async (scope) => {
			const projected = await context.bindings(scope);
			const { bindings } = await this.#mergeBindings(context, scope, projected);
			return bindings;
		}, context.signal);
	}

	async initialBindingChanges(
		scope: LockScope,
		sessionId: string,
		recorded: readonly OperationKey[],
	): Promise<readonly BindingChange[]> {
		if (recorded.length === 0 && !(await PublicationConnection.exists(this.#root.managedDirectory("database")))) {
			return [];
		}

		return this.#unrecordedBindingChanges(scope, sessionId, recorded);
	}

	#unrecordedBindingChanges(scope: LockScope, sessionId: string, recorded: readonly OperationKey[]) {
		return this.#locked(scope, () => this.#namespace.bindingChanges(scope, sessionId, recorded));
	}

	async #mergeBindings(context: AuthoringContext, scope: LockScope, projected: readonly BindingSnapshot[]) {
		const recorded = projected.length === 0 ? [] : context.recordedOperations();
		const changes = await this.#unrecordedBindingChanges(scope, context.sessionId, recorded);
		const merge = async (selected: readonly BindingSnapshot[]): Promise<readonly BindingSnapshot[]> => {
			// Refresh compatible new references without discarding this invocation's selected ancestry.
			if (!context.validate(context.origin)) {
				return merge(await context.bindings(scope));
			}
			this.#requireCurrentBranch(context);
			const bindings = new Map(selected.map((binding) => [binding.id, binding]));
			const gate = context.bindingMerge?.() ?? context;
			// Namespace order is not generation order. Advance only exact canonical predecessor links.
			const remaining = new Set(changes);
			while (remaining.size > 0) {
				let advanced = false;
				for (const change of remaining) {
					if (!isDeepStrictEqual(bindings.get(change.binding.id), change.expected)) {
						continue;
					}
					remaining.delete(change);
					if (!gate.eligible(change)) {
						continue;
					}
					bindings.set(change.binding.id, change.binding);
					gate.consume(change);
					advanced = true;
				}
				if (!advanced) {
					break;
				}
			}
			const resolved = [...bindings.values()];
			context.bindingsResolved?.(resolved);
			return structuredClone(resolved);
		};
		return { bindings: await merge(projected), changes };
	}

	async bindingsPage(
		context: AuthoringContext & { readonly recoveryClientId: string },
		value: unknown = {},
	): Promise<Page<BindingSnapshot>> {
		const input = recoveryPageInput(value);
		this.#require(context);
		try {
			return await this.#root.run(async () => {
				const scan = new RecoveryPageScan<BindingSnapshot>(
					input,
					context.recoveryClientId,
					this.#pageScope(context, "bindings", input),
				);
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

	async operationsPage(context: OperationPageContext, value: unknown = {}): Promise<Page<OperationReceipt>> {
		const input = recoveryPageInput(value, true);
		this.#require(context);
		try {
			return await this.#root.run(async (scope) => {
				const query = this.#pageScope(context, "operations", input);
				const cursor = new RecoveryCursor(input, context.recoveryClientId, query);
				const filter = { sessionId: context.sessionId, consumerId: context.consumerId };
				const result = await this.#locked(scope, async () => {
					const page = await this.#namespace.recoveryReceipts(scope, filter, input.status, input.limit, cursor.after);
					this.#require(context);
					const paged = cursor.after !== undefined || page.nextCursor !== undefined;
					if (
						input.status === "pending" ||
						input.status === "failed" ||
						(!paged && !page.items.some((record) => record.state === "committed"))
					) {
						return cursor.page(
							page.items.map((record) => this.#inspection(context, record)),
							page.generation,
							page.nextCursor,
						);
					}
					const snapshot = () => context.registrySnapshot(this.#root.identity.storageId, context.signal);
					const registry = snapshot();
					const inspection = { ...context, record: registry.inspect };
					const items = page.items.map((record) => this.#inspection(inspection, record));
					let anchors: readonly string[] = [];
					if (paged && registry.addedEntries.length > 0) {
						anchors = await this.#namespace.recoveryAnchors(scope, filter, registry.addedEntries);
						this.#require(context);
						if (cursor.after !== undefined) {
							this.#requireRecording(registry, snapshot(), page.items);
						}
					}
					const generation = publicationListingDigest([page.generation, registry.references, anchors]);
					return cursor.page(items, generation, page.nextCursor);
				});
				this.#require(context);
				return result;
			}, context.signal);
		} catch (error) {
			return this.#recoveryPageFailure(context, error);
		}
	}

	#requireRecording(
		captured: OperationRegistrySnapshot,
		active: OperationRegistrySnapshot,
		records: readonly AuthoringRecord[],
	): void {
		if (
			!isDeepStrictEqual(captured.references, active.references) ||
			records.some(
				(record) =>
					record.state === "committed" && !isDeepStrictEqual(captured.inspect(record), active.inspect(record)),
			)
		) {
			throw new InputValidationError("Recovery cursor generation is no longer current");
		}
	}

	#recoveryPageFailure(context: AuthoringContext, error: unknown): never {
		// Only classify signal-only rejection after the admitted native scope has drained, never wrappers or aggregates.
		const { signal } = context;
		if (
			signal.aborted &&
			(error === signal.reason ||
				LockCancelledError.wasCancelledBySignal(error, signal) ||
				BindingReadCancelledError.signalOf(error) === signal)
		) {
			this.#require(context);
		}
		throw errorCause(error);
	}

	#pageScope(context: AuthoringContext, kind: "bindings" | "operations", input: ReturnType<typeof recoveryPageInput>) {
		return {
			storageId: this.#root.identity.storageId,
			sessionId: context.sessionId,
			consumerId: context.consumerId,
			workspaceId: context.workspaceId,
			kind,
			limit: input.limit,
			...(input.status === undefined ? {} : { status: input.status }),
		};
	}

	operations(context: AuthoringContext): Promise<readonly OperationReceipt[]> {
		this.#require(context);
		return this.#root.run(async (scope) => {
			const records = await this.#locked(scope, async () => {
				const scoped: AuthoringRecord[] = [];
				await this.#namespace.visitAuthoring(
					scope,
					{ sessionId: context.sessionId, consumerId: context.consumerId },
					(record) => {
						scoped.push(record);
					},
				);
				return scoped;
			});
			this.#require(context);
			return records.map((record) => this.#inspection(context, record));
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
		return this.#mutate(context, context.signal, async (scope) => {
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
						get revision() {
							return context.branchRevision?.() ?? 0;
						},
						beforeCommit: () => {
							context.admitRecording(key);
							mode = "completion";
						},
						committed: (proven) => {
							canonical = proven;
							context.consume(bindingChange(proven));
						},
					},
					this.#options.publication,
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
		});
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
			const projected = await context.bindings(scope);
			const { changes } = await this.#mergeBindings(context, scope, projected);
			this.#require(context);
			if (changes.length === 0) {
				return false;
			}

			const recorded = new Set(context.recordedOperations().map((operation) => operationKeyDigest(operation)));
			const retries = await pMap(
				changes,
				async (change) => {
					if (change.origin.sessionId !== context.sessionId || recorded.has(operationKeyDigest(change.operation))) {
						return false;
					}
					const record = await this.#record(change.operation, scope);
					this.#require(context);
					if (
						!isAuthoringRecord(record) ||
						record.state !== "committed" ||
						!isDeepStrictEqual(bindingChange(record), change)
					) {
						throw new StorageRecordError(
							"binding operation",
							new InputValidationError("Committed binding changed during reconciliation"),
						);
					}
					if (context.record(record, "inspect", context.signal).status === "recorded") {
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

	#require(context: Pick<AuthoringContext, "signal" | "requireAdmission">): void {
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
		return this.#locked(scope, () => this.#namespace.read(key, scope));
	}

	async #locked<Value>(scope: LockScope, use: () => Promise<Value>, existingPath?: string): Promise<Value> {
		const path = existingPath ?? join(this.#root.paths.locks, "operations.lock");
		const lock = await this.#root.locks.acquire(path, {
			...(scope.signal ? { signal: scope.signal } : {}),
			...(existingPath === undefined ? {} : { existingOnly: true }),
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
