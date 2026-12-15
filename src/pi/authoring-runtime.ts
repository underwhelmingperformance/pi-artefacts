import { createHash, randomUUID } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";
import { isDeepStrictEqual } from "node:util";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import type {
	ArtefactSummary,
	BindingReceipt,
	BindingSnapshot,
	CallOptions,
	OpenReceipt,
	OperationId,
	OperationReceipt,
	Page,
	PublicationReceipt,
	PublishedContentUsage,
	ReadSnapshot,
	Scope,
	VersionInfo,
} from "../api/types.ts";
import { appDataBackupSnapshot } from "../domain/app-data-backup.ts";
import {
	appDataInspectionSelection,
	appDataOperationId,
	appDataOperationRequest,
} from "../domain/app-data-selection.ts";
import type { AppDataSelection } from "../domain/app-data-selection.ts";
import { AppDataConflictError, appDataDigest, parseAppDataGet } from "../domain/app-data.ts";
import type { AppDataGet, AppDataPage } from "../domain/app-data.ts";
import type { CreateOrigin } from "../domain/binding-create.ts";
import type { CaptureCleanupPlan } from "../domain/capture-cleanup.ts";
import { exactReviewSelection } from "../domain/exact-review-draft.ts";
import type { ExactReviewDraftSelection } from "../domain/exact-review-draft.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope } from "../domain/publication.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import { operationKeyDigest, parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { loadOfflineLibraries } from "../offline-libraries/catalogue.ts";
import type { AppDataGrantApprovalPresenter, AppDataGrantApprovalRequest } from "../server/app-data-grant-approval.ts";
import { AppDataAuthorityError, AppDataService } from "../service/app-data-service.ts";
import type { AppDataInspection } from "../service/app-data-service.ts";
import {
	authoringBinding,
	authoringPredecessor,
	AuthoringAdmissionError,
	AuthoringCallCancelledError,
	AuthoringService,
} from "../service/authoring-service.ts";
import type { AuthoringContext, AuthoringRecord, AuthoringOptions } from "../service/authoring-service.ts";
import { BindingOperationReads } from "../service/binding-operation-reads.ts";
import { PendingReconciliationScheduler } from "../service/pending-reconciliation-scheduler.ts";
import { staticOpenInput, StaticPreviews } from "../service/static-previews.ts";
import type { StaticPreviewDependencies, StaticViewerOpenMode } from "../service/static-previews.ts";
import { AppDataBackups } from "../storage/app-data-backup.ts";
import type { AppDataBackupIo, AppDataBackupReceipt } from "../storage/app-data-backup.ts";
import { AppDataRemovalUncertainError, AppDataStore } from "../storage/app-data-store.ts";
import type { AppDataRemovalResult, AppDataStoreOptions } from "../storage/app-data-store.ts";
import { AtomicFileError } from "../storage/atomic-errors.ts";
import type { AtomicFileIo } from "../storage/atomic-file-io.ts";
import { CaptureCleanup, CaptureCleanupConflictError } from "../storage/capture-cleanup.ts";
import type { CaptureCleanupOutcome } from "../storage/capture-cleanup.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import type { ExactReviewDraftWriteIo } from "../storage/exact-review-drafts.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import type { ManagedDirectoryIo } from "../storage/managed-descendants.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../storage/publication-namespace.ts";
import type { CommittedPredecessor } from "../storage/publication-namespace.ts";
import { Publications } from "../storage/publications.ts";
import {
	checkedSelectedPublishedReference,
	checkedSelectedPublishedReferenceEvidence,
	PublishedReferenceMissingError,
	readReferenceManifest,
} from "../storage/retained-reference-metadata.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import { isOriginatingBinding, PiActiveBranchBindingProjection } from "./active-branch-binding-projection.ts";
import type { PiBranchBindingProjection } from "./active-branch-binding-projection.ts";
import { UNPUBLISHED_INHERITANCE_CONSUMER } from "./binding-inheritance.ts";
import { branchExtends, PiBranchSelection, registryCurrent } from "./branch-selection.ts";
import { ExactReviewSession } from "./exact-review-session.ts";
import { PiOperationRecording } from "./operation-recording.ts";
import { PiOperationRecovery } from "./operation-recovery.ts";
import { bindPrivateReviewCommands } from "./private-review-commands.ts";
import type { PiRegistryBranch, PiRegistryContext } from "./registry-append.ts";
import {
	BINDING_MUTATION_REFERENCE_TYPE,
	PUBLICATION_REFERENCE_TYPE,
	readRegistryReference,
} from "./registry-reference.ts";
import { boundedReviewBranch, PiReviewSavedPoints, ReviewSavedPointUnavailableError } from "./review-saved-points.ts";
import type { PiSavedPointIo } from "./saved-point-io.ts";
import { PiTreeNavigation } from "./tree-navigation.ts";

export type GalleryLaunchResult = "opened" | "failed" | "unavailable";

export interface AdmittedGalleryLaunch {
	readonly launch: () => Promise<GalleryLaunchResult>;
	readonly accept: (result: GalleryLaunchResult) => void;
	/** Awaits the owned drain attempt; cleanup failures are reported by the listener owner. */
	readonly revoke: () => Promise<void>;
}

export interface AuthoringClient {
	readonly signal: Readonly<AbortSignal>;
	readonly create: (input: unknown, options: unknown) => Promise<BindingReceipt>;
	readonly attach: (input: unknown, options: unknown) => Promise<BindingReceipt>;
	readonly checkout: (input: unknown, options: unknown) => Promise<BindingReceipt>;
	readonly publish: (input: unknown, options: unknown) => Promise<PublicationReceipt>;
	readonly read: (input: unknown, options?: unknown) => Promise<ReadSnapshot>;
	readonly open: (input: unknown, options?: unknown) => Promise<OpenReceipt>;
	readonly admitGalleryLaunch: (
		scope: Scope,
		options?: CallOptions,
		isOriginActive?: () => boolean,
	) => AdmittedGalleryLaunch;
	readonly list: (input: unknown, options?: unknown) => Promise<Page<ArtefactSummary>>;
	readonly versions: (input: unknown, options?: unknown) => Promise<Page<VersionInfo>>;
	readonly publishedContentUsage: (input: unknown, options?: unknown) => Promise<PublishedContentUsage>;
	readonly bindings: (options?: CallOptions) => Promise<readonly BindingSnapshot[]>;
	readonly operations: (options?: CallOptions) => Promise<readonly OperationReceipt[]>;
	readonly bindingsPage: (input?: unknown, options?: CallOptions) => Promise<Page<BindingSnapshot>>;
	readonly operationsPage: (input?: unknown, options?: CallOptions) => Promise<Page<OperationReceipt>>;
	readonly operation: (id: unknown, options?: CallOptions) => Promise<OperationReceipt>;
	readonly reconcile: (id: unknown, options?: CallOptions) => Promise<OperationReceipt>;
	readonly dispose: () => void;
}

export type PiAuthoringService = Pick<
	AuthoringService,
	| "create"
	| "attach"
	| "attachDraft"
	| "checkout"
	| "publish"
	| "read"
	| "readGallery"
	| "list"
	| "publishedContentUsage"
	| "versions"
	| "bindings"
	| "operations"
	| "bindingsPage"
	| "operationsPage"
	| "operation"
	| "reconcile"
	| "reconcilePending"
>;

export type PiAuthoringProjector = Pick<PiActiveBranchBindingProjection, "project">;

export interface AdmittedCaptureCleanup {
	readonly signal: AbortSignal;
	readonly requireOrigin: () => void;
	readonly run: (
		copyOperationId: OperationId,
		confirm: (plan: CaptureCleanupPlan) => Promise<string | false>,
	) => Promise<CaptureCleanupOutcome | undefined>;
}

export interface AppDataInspectionPresentation {
	readonly success: (inspection: AppDataInspection) => void;
	readonly failure: (error: unknown) => void;
}

export interface AppDataBackupPresentation {
	readonly isCurrentUi: () => boolean;
	readonly success: (receipt: AppDataBackupReceipt | undefined) => void;
	readonly failure: (error: unknown) => void;
}

export type AppDataRemovalDecision = "approved" | "cancelled" | "expired";

export interface AppDataRemovalRequest {
	readonly display: { readonly selection: AppDataSelection; readonly operationId: OperationId };
	readonly signal: Readonly<AbortSignal>;
	readonly requireCurrent: () => void;
	readonly diagnose: (error: Readonly<Error>) => void;
	/** Call admit synchronously inside the checked display fence; return only after that scope has drained. */
	readonly admitForm: (admit: () => void, signal: Readonly<AbortSignal>) => Promise<void>;
}

export interface AppDataRemovalPresentation {
	readonly isCurrentUi: () => boolean;
	/** Pi Cancel aborts with AppDataRemovalCancelledError; selector failure aborts with the failure itself. */
	readonly cancellation?: Readonly<AbortSignal>;
	readonly confirm: (request: AppDataRemovalRequest) => Promise<AppDataRemovalDecision>;
	/** Dismiss and join the Pi selector, returning an independent rejection if it failed. */
	readonly drainTerminal?: () => Promise<Readonly<Error> | undefined>;
	readonly success: (outcome: AppDataRemovalResult | "missing" | "expired") => void;
	readonly failure: (error: Readonly<Error>) => void;
}

export class AppDataRemovalCancelledError extends Error {
	override readonly name = "AppDataRemovalCancelledError";

	constructor() {
		super("Application data removal cancelled in Pi");
	}
}

function isAgentAppDataCancellation(
	error: unknown,
	reason: unknown,
	guardFailure: ReadonlyDeep<AuthoringCallCancelledError> | undefined,
	checked = new Map<AggregateError, boolean>(),
): boolean {
	try {
		if (Object.is(error, reason) || (guardFailure !== undefined && error === guardFailure)) {
			return true;
		}
		if (error instanceof AtomicFileError) {
			return error.kind === "cancelled" && Object.is(error.cause, reason);
		}
		if (error instanceof LockCancelledError) {
			return error.wasCancelledBy(reason);
		}
		if (!(error instanceof AggregateError)) {
			return false;
		}
		const previous = checked.get(error);
		if (previous !== undefined) {
			return previous;
		}
		checked.set(error, false);
		const failures: readonly unknown[] = error.errors;
		const cancelled =
			failures.length > 0 &&
			failures.every((failure) => isAgentAppDataCancellation(failure, reason, guardFailure, checked)) &&
			(error.cause === undefined || isAgentAppDataCancellation(error.cause, reason, guardFailure, checked));
		checked.set(error, cancelled);
		return cancelled;
	} catch {
		return false;
	}
}

function isAppDataRemovalAuthorityDenial(error: unknown): boolean {
	return error instanceof AppDataAuthorityError || error instanceof PublishedReferenceMissingError;
}

function isAppDataRemovalRevocation(
	error: unknown,
	reason: Readonly<Error> | undefined,
	stage: "work" | "form" | "delivery",
	checked = new Map<AggregateError, boolean>(),
): boolean {
	try {
		if (stage !== "work" && error instanceof AuthoringAdmissionError && error.reason === "stale_runtime") {
			return true;
		}
		if (stage === "delivery" && isAppDataRemovalAuthorityDenial(error)) {
			return true;
		}
		if (reason !== undefined && error === reason) {
			return true;
		}
		if (error instanceof AtomicFileError) {
			const cause: unknown = error.cause;
			if (stage === "delivery" && error.kind === "io") {
				// Atomic staging wraps a pre-rename authority guard in an I/O error.
				return (
					(cause instanceof AuthoringAdmissionError && cause.reason === "stale_runtime") ||
					isAppDataRemovalAuthorityDenial(cause)
				);
			}
			return reason !== undefined && error.kind === "cancelled" && cause === reason;
		}
		if (error instanceof LockCancelledError) {
			return reason !== undefined && error.wasCancelledBy(reason);
		}
		if (!(error instanceof AggregateError) || error instanceof AppDataRemovalUncertainError) {
			return false;
		}
		const previous = checked.get(error);
		if (previous !== undefined) {
			return previous;
		}
		checked.set(error, false);
		const failures: readonly unknown[] = error.errors;
		const cancelled =
			failures.length > 0 &&
			failures.every((failure) => isAppDataRemovalRevocation(failure, reason, stage, checked)) &&
			(error.cause === undefined || isAppDataRemovalRevocation(error.cause, reason, stage, checked));
		checked.set(error, cancelled);
		return cancelled;
	} catch {
		return false;
	}
}

export class AppDataRemovalAuthorityUnavailableError extends Error {
	override readonly name = "AppDataRemovalAuthorityUnavailableError";

	constructor() {
		super(
			"Application data removal could not be verified. Retry the same selection, reusing the operation ID if available.",
		);
	}
}

type AppDataRemovalDelivery =
	| AppDataRemovalResult
	| { readonly status: "missing" }
	| { readonly status: "failed"; readonly error: Error };

export interface AppDataGrantPresentation {
	readonly isCurrentUi: () => boolean;
	readonly cancellation: Readonly<AbortSignal>;
	readonly confirm: AppDataGrantApprovalPresenter;
}

interface AgentAppDataGrant {
	readonly origin: PiRegistryBranch;
	readonly selection: AppDataSelection;
}

type AgentAppDataRead<Snapshot> = (
	service: Readonly<Pick<AppDataService, "get" | "list">>,
	signal: Readonly<AbortSignal>,
) => Promise<Snapshot>;

interface AppDataCommandOrigin {
	readonly origin: PiRegistryBranch;
	readonly projector: PiAuthoringProjector;
	readonly signal: Readonly<AbortSignal>;
	readonly requireOrigin: () => void;
}

interface AppDataCommandSelection {
	readonly selection: AppDataSelection;
	readonly root: StoreRoot;
	readonly namespace: PublicationNamespace;
	readonly binding: BindingSnapshot;
	readonly admission: AppDataCommandOrigin;
	readonly requireSelection: () => void;
	readonly requireUnadvanced: (advances: readonly CommittedPredecessor[]) => void;
}

export interface PiAuthoringComposition {
	readonly staticPreview?: StaticPreviewDependencies;
	readonly nativeReview?: { readonly pointIo: PiSavedPointIo; readonly draftIo?: ExactReviewDraftWriteIo };
	readonly createService?: (root: StoreRoot, options: AuthoringOptions) => PiAuthoringService;
	readonly createProjector?: (root: StoreRoot) => PiAuthoringProjector;
	readonly appDataBackup?: AppDataBackupIo & { readonly newOperationId: () => OperationId };
	readonly appDataRemoval?: {
		readonly newOperationId: () => OperationId;
		readonly store?: AppDataStoreOptions;
		readonly onDiagnostic?: () => void | Promise<void>;
	};
	readonly appDataInspection?: {
		readonly recordIo?: AtomicFileIo;
		readonly directoryIo?: ManagedDirectoryIo;
	};
}

type AuthoringPi = Readonly<Pick<ExtensionAPI, "appendEntry" | "on">>;

interface ActivePrivateReview {
	readonly selection: ExactReviewDraftSelection;
	readonly isCurrent: () => boolean;
	readonly controller: AbortController;
}

function callOptionsSignal(value: unknown = {}): Readonly<AbortSignal> | undefined {
	return validateInput(() => {
		const fields = fixedDataFields(value, [[], ["signal"]]);
		const signal = fields.get("signal");
		if (fields.has("signal") && !(signal instanceof AbortSignal)) {
			throw new InputValidationError("Invalid authoring call signal");
		}
		return signal instanceof AbortSignal ? signal : undefined;
	});
}

function branchOf(ctx: PiRegistryContext): PiRegistryBranch {
	const manager = ctx.sessionManager;
	return { sessionId: manager.getSessionId(), leafId: manager.getLeafId(), entries: manager.getBranch() };
}

function originActive(origin: CreateOrigin, branch: PiRegistryBranch): boolean {
	return (
		origin.sessionId === branch.sessionId &&
		(origin.anchorEntryId === undefined || branch.entries.some((entry) => entry.id === origin.anchorEntryId))
	);
}

// Pre-commit retries address the same staged intent and completion reserve by this key.
function captureCleanupOperationKey(target: OperationKey): OperationKey {
	const hash = createHash("sha256")
		.update("pi-artefacts:native-capture-cleanup-operation:v1\0")
		.update(operationKeyDigest(target))
		.digest();
	hash.writeUInt8((hash.readUInt8(6) & 0x0f) | 0x80, 6);
	hash.writeUInt8((hash.readUInt8(8) & 0x3f) | 0x80, 8);
	const hex = hash.toString("hex", 0, 16);
	const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	return parseOperationKey({ ...target, operationId: `operation_${uuid}` });
}

/** Owns one SDK runtime lifetime; branch replacements revoke clients, not canonical operations. */
export class PiAuthoringRuntime {
	readonly #recording: PiOperationRecording;
	readonly #ctx: PiRegistryContext;
	readonly #root: Promise<StoreRoot>;
	readonly #lifetime = new AbortController();
	readonly #workspaceId: string;
	readonly #createOptions: AuthoringOptions;
	readonly #composition: PiAuthoringComposition;
	// Synchronous canonical consumption fences generations before registry recording or native drainage.
	readonly #consumedBindings = new Map<
		string,
		{
			readonly origin: CreateOrigin;
			readonly operation: OperationKey;
			readonly expected?: BindingSnapshot;
			readonly binding: BindingSnapshot;
		}
	>();
	readonly #onDiagnostic: ((error: Readonly<Error>) => void | Promise<void>) | undefined;
	readonly #navigation = new PiTreeNavigation();
	#clients = new AbortController();
	#uiCommands = new AbortController();
	#agentAppDataGrant: AgentAppDataGrant | undefined;
	readonly #selection = new PiBranchSelection();
	#service: PiAuthoringService | undefined;
	#projector: PiAuthoringProjector | undefined;
	#recovery: PiOperationRecovery | undefined;
	#closing: Promise<void> | undefined;
	readonly #removalCommands = new Set<Promise<void>>();
	readonly #grantCommands = new Set<Promise<void>>();
	readonly #reviewCommands = new Map<Promise<void>, ActivePrivateReview>();
	readonly #previews: StaticPreviews;
	readonly #reviewSavedPoints: PiReviewSavedPoints | undefined;

	constructor(
		pi: AuthoringPi,
		ctx: PiRegistryContext,
		root: Promise<StoreRoot>,
		workspaceId: string,
		createOptions: AuthoringOptions = {},
		onDiagnostic?: (error: Readonly<Error>) => void | Promise<void>,
		composition: PiAuthoringComposition = {},
	) {
		this.#ctx = ctx;
		this.#root = root;
		this.#workspaceId = workspaceId;
		this.#createOptions = createOptions;
		this.#composition = composition;
		this.#onDiagnostic = onDiagnostic;
		this.#recording = new PiOperationRecording({
			pi,
			ctx,
			lifetime: this.#lifetime.signal,
			branch: () => branchOf(ctx),
			projected: (id) => this.#selection.selected?.projection.bindings.find((fact) => fact.binding.id === id)?.binding,
			available: (record, branch) => this.#available(record, branch),
			recorded: () => {
				this.#revokeStaleReviewRecipients();
			},
			diagnose: (error) => this.#diagnose(error),
		});
		this.#reviewSavedPoints =
			composition.nativeReview && new PiReviewSavedPoints(() => ctx.sessionManager, composition.nativeReview.pointIo);
		if (this.#reviewSavedPoints !== undefined) {
			bindPrivateReviewCommands(this, {
				admit: this.#admitNativeReview.bind(this),
				run: this.#runNativeReview.bind(this),
			});
		}
		this.#previews = new StaticPreviews(
			(error) => {
				void this.#diagnose(error);
			},
			composition.staticPreview?.scheduleLaunchTimeout ??
				((expire, milliseconds) => {
					const timer = setTimeout(expire, milliseconds);
					return () => {
						clearTimeout(timer);
					};
				}),
		);
	}

	pinReviewFile(): void {
		if (!this.#lifetime.signal.aborted) {
			this.#reviewSavedPoints?.pin();
			this.#revokeStaleReviewRecipients();
		}
	}

	#revokeStaleReviewRecipients(): void {
		for (const { isCurrent, controller } of this.#reviewCommands.values()) {
			if (!isCurrent()) {
				controller.abort(new ReviewConflictError("authority"));
			}
		}
	}

	prepareNavigation(origin: string | null, target: string): void {
		if (this.#navigation.prepare(this.#ctx.sessionManager, origin, target) === "reopen") {
			this.#revokeClients();
		}
	}

	finishNavigation(): Promise<void> {
		if (
			this.#navigation.consumeChange(this.#ctx.sessionManager) ||
			!this.#selection.isCompatible(branchOf(this.#ctx))
		) {
			return this.rebuild(true);
		}
		return Promise.resolve();
	}

	#revokeClients(): void {
		this.#agentAppDataGrant = undefined;
		this.#clients.abort();
		this.#clients = new AbortController();
	}

	get sessionTransitioning(): boolean {
		return (
			(!this.#ctx.isIdle() && this.#ctx.signal === undefined) || this.#navigation.changed(this.#ctx.sessionManager)
		);
	}

	rebuild(replace = false): Promise<void> {
		this.pinReviewFile();
		if (replace) {
			this.#consumedBindings.clear();
			this.#revokeClients();
		}
		const branch = branchOf(this.#ctx);
		const revision = this.#selection.begin(replace, branch);
		const commands = this.#uiCommands;
		this.#uiCommands = new AbortController();
		commands.abort();
		return this.#rebuild(branch, revision);
	}

	async #rebuild(branch: PiRegistryBranch, revision: number): Promise<void> {
		if (this.#reviewCommands.size > 0) {
			await Promise.all(this.#reviewCommands.keys());
		}
		const root = await this.#root;
		if (this.#lifetime.signal.aborted) {
			return;
		}
		this.#service ??=
			this.#composition.createService?.(root, this.#createOptions) ??
			new AuthoringService(root, { loadLibraries: loadOfflineLibraries, ...this.#createOptions });
		if (!this.#projector) {
			if (this.#composition.createProjector) {
				this.#projector = this.#composition.createProjector(root);
			} else {
				// The reader needs publication inspection only; this instance grants no publication mutation authority.
				const publications = new Publications(root, {
					eligible: () => false,
					validate: (): undefined => {},
					consume: () => {},
				});
				this.#projector = new PiActiveBranchBindingProjection(root, new BindingOperationReads(root, publications));
			}
		}
		this.#recovery ??= new PiOperationRecovery({
			createScheduler: (options) => new PendingReconciliationScheduler(options),
			lifetime: this.#lifetime.signal,
			root,
			service: this.#service,
			selection: this.#selection,
			transitioning: () => this.sessionTransitioning,
			branch: () => branchOf(this.#ctx),
			clientSignal: () => this.#clients.signal,
			project: this.#project.bind(this),
			context: this.#context.bind(this),
			available: (record) => this.#available(record, branchOf(this.#ctx)),
			diagnose: (error) => this.#diagnose(error),
		});
		await this.#recovery.restore(branch, revision);
	}

	connect(value: unknown): AuthoringClient {
		if (!this.#selection.ready || this.#lifetime.signal.aborted || !this.#service) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const { consumerId } = parsePublicationScope({
			sessionId: this.#ctx.sessionManager.getSessionId(),
			consumerId: value,
		});
		const service = this.#service;
		const disposed = new AbortController();
		const signal = AbortSignal.any([this.#lifetime.signal, this.#clients.signal, disposed.signal]);
		const connected = branchOf(this.#ctx);
		const recoveryClientId = randomUUID();
		const context = (callerSignal?: Readonly<AbortSignal>) =>
			this.#context(consumerId, signal, connected, callerSignal);
		const dependencies = this.#composition.staticPreview;
		const openPreview = (
			input: ReturnType<typeof staticOpenInput>,
			admitted: ReturnType<typeof context>,
			previewDependencies: StaticPreviewDependencies,
			mode?: StaticViewerOpenMode,
		) =>
			this.#previews.open(
				this.#root,
				input,
				{
					signal,
					admissionSignal: admitted.signal,
					bindings: admitted.bindings,
					requireAdmission: admitted.requireAdmission,
					readPreviousSource: async (ref, setResponseGuard, viewerSignal) => {
						setResponseGuard(admitted.isBranchActive);
						if (!admitted.isBranchActive()) {
							throw new AuthoringAdmissionError("stale_runtime");
						}
						const current = context(viewerSignal);
						setResponseGuard(() => admitted.isBranchActive() && current.isBranchActive());
						current.requireAdmission();
						const result = await service.read(current, { target: { kind: "version", ref }, paths: ["index.html"] });
						current.requireAdmission();
						return result;
					},
					readGallery: async (query, setResponseGuard, startupSignal) => {
						// Each navigation has its own run admission, bounded by the original client and branch.
						const current = context(startupSignal);
						current.requireAdmission();
						// Dispatch can follow run completion, but the client and navigation branch must still be active.
						setResponseGuard(current.isBranchActive);
						const result = await service.readGallery(current, query);
						current.requireAdmission();
						return result;
					},
					requireSelection: (selected) => {
						const branch = branchOf(this.#ctx);
						const current = this.#bindings(branch).find((binding) => binding.id === selected.id);
						if (
							this.#selection.selected === undefined ||
							!registryCurrent(this.#selection.selected.branch, branch) ||
							current?.generation !== selected.generation ||
							!isDeepStrictEqual(current.selectedVersion, selected.selectedVersion)
						) {
							throw new AuthoringAdmissionError("stale_runtime");
						}
					},
				},
				previewDependencies,
				mode,
			);
		const pendingGalleryLaunchContext = (
			callerSignal: Readonly<AbortSignal> | undefined,
			isOriginActive?: () => boolean,
		): ReturnType<typeof context> => {
			const admitted = context(callerSignal);
			const { sessionManager, signal: runSignal } = this.#ctx;
			const sessionId = sessionManager.getSessionId();
			const leafId = sessionManager.getLeafId();
			let originRevoked = false;
			const requireAdmission = (): void => {
				if (signal.aborted) {
					throw new AuthoringAdmissionError("stale_runtime");
				}
				if (callerSignal?.aborted === true) {
					throw new AuthoringCallCancelledError(errorCause(callerSignal.reason));
				}
				const current = this.#ctx.sessionManager;
				originRevoked ||=
					current.getSessionId() !== sessionId ||
					current.getLeafId() !== leafId ||
					this.#ctx.signal !== runSignal ||
					isOriginActive?.() === false;
				if (originRevoked) {
					throw new AuthoringAdmissionError("stale_runtime");
				}
				admitted.requireAdmission();
			};
			return { ...admitted, requireAdmission };
		};
		const admitGalleryLaunch: AuthoringClient["admitGalleryLaunch"] = (scope, options, isOriginActive) => {
			const input = staticOpenInput({ target: { kind: "gallery", scope }, viewer: "static", launch: true });
			const admitted = pendingGalleryLaunchContext(callOptionsSignal(options), isOriginActive);
			const { requireAdmission } = admitted;
			let owned: ReturnType<StaticPreviews["open"]> | false = false;
			return {
				launch: async () => {
					requireAdmission();
					if (dependencies?.launch === undefined || dependencies.startGallery === undefined) {
						return "unavailable";
					}
					owned ||= openPreview(input, admitted, dependencies, "handoff");
					try {
						const { launch } = await owned.receipt;
						return launch === "opened" ? "opened" : "failed";
					} catch (error) {
						// A diagnostic cleanup failure must not mask stale or cancelled admission.
						requireAdmission();
						throw errorCause(error);
					}
				},
				accept: (result) => {
					if (result === "opened" && owned !== false) {
						owned.accept();
						return;
					}
					requireAdmission();
				},
				revoke: async () => {
					// StaticPreviews reports drain failures and keeps failed listeners owned for retried drainage.
					if (owned !== false) {
						await Promise.allSettled([owned.revoke()]);
					}
				},
			};
		};
		return {
			signal,
			create: (input, options) => service.create(context(), input, options),
			attach: (input, options) => service.attach(context(), input, options),
			checkout: (input, options) => service.checkout(context(), input, options),
			publish: (input, options) => service.publish(context(), input, options),
			read: (input, options) =>
				service.read(
					{
						signal,
						bindings: (scope) => service.bindings({ ...context(), signal: scope.signal ?? signal }),
					},
					input,
					options,
				),
			open: (openInput, options) => {
				const input = staticOpenInput(openInput);
				// Capture branch admission before any asynchronous binding lookup or listener startup.
				const callerSignal = callOptionsSignal(options);
				const admitted =
					input.target.kind === "gallery" && input.launch
						? pendingGalleryLaunchContext(callerSignal)
						: context(callerSignal);
				if (dependencies === undefined) {
					throw new InputValidationError("Static viewing is unavailable in this host");
				}
				return openPreview(input, admitted, dependencies).receipt;
			},
			admitGalleryLaunch,
			list: (input, options) =>
				service.list({ signal, sessionId: connected.sessionId, workspaceId: this.#workspaceId }, input, options),
			publishedContentUsage: (input, options) =>
				service.publishedContentUsage(
					{ signal, sessionId: connected.sessionId, workspaceId: this.#workspaceId },
					input,
					options,
				),
			versions: (input, options) => service.versions({ signal }, input, options),
			bindings: (options) => service.bindings(context(callOptionsSignal(options))),
			operations: (options) => service.operations(context(callOptionsSignal(options))),
			bindingsPage: (input, options) =>
				service.bindingsPage({ ...context(callOptionsSignal(options)), recoveryClientId }, input),
			operationsPage: (input, options) =>
				service.operationsPage({ ...context(callOptionsSignal(options)), recoveryClientId }, input),
			operation: (id, options) => service.operation(context(callOptionsSignal(options)), id),
			reconcile: (id, options) => service.reconcile(context(callOptionsSignal(options)), id),
			dispose: () => {
				disposed.abort();
			},
		};
	}

	admitCaptureCleanup(
		ctx: PiRegistryContext & ReadonlyDeep<Pick<ExtensionContext, "mode" | "hasUI" | "ui">>,
	): AdmittedCaptureCleanup {
		if (this.#lifetime.signal.aborted || !this.#selection.ready) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const { sessionManager, signal: callerSignal, ui } = ctx;
		const hostSignal = this.#ctx.signal;
		const signal = AbortSignal.any([
			this.#lifetime.signal,
			this.#clients.signal,
			this.#uiCommands.signal,
			...(callerSignal ? [callerSignal] : []),
			...(hostSignal ? [hostSignal] : []),
		]);
		const origin = branchOf(ctx);
		const { revision } = this.#selection;
		const requireOrigin = (): void => {
			if (
				signal.aborted ||
				!this.#selection.ready ||
				revision !== this.#selection.revision ||
				ctx.mode !== "tui" ||
				!ctx.hasUI ||
				ctx.ui !== ui ||
				!ctx.isIdle() ||
				!this.#ctx.isIdle() ||
				this.sessionTransitioning ||
				ctx.signal !== callerSignal ||
				this.#ctx.signal !== hostSignal ||
				ctx.sessionManager !== sessionManager ||
				this.#ctx.sessionManager !== sessionManager ||
				this.#selection.admitted?.sessionId !== origin.sessionId
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			const current = branchOf(ctx);
			if (
				current.leafId !== origin.leafId ||
				current.entries.length !== origin.entries.length ||
				!branchExtends(origin, current)
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
		};
		requireOrigin();
		return {
			signal,
			requireOrigin,
			run: async (copyOperationId, confirm) => {
				requireOrigin();
				const root = await this.#root;
				requireOrigin();
				const target = {
					storageId: root.identity.storageId,
					sessionId: origin.sessionId,
					consumerId: UNPUBLISHED_INHERITANCE_CONSUMER,
					operationId: copyOperationId,
				};
				const { operationLimits, recordIo } = this.#createOptions;
				const cleanup = new CaptureCleanup(root, {
					...(operationLimits === undefined ? {} : { operationLimits }),
					...(recordIo === undefined ? {} : { recordIo }),
				});
				const recovered = await cleanup.recover(target, requireOrigin, signal);
				if (recovered !== undefined) {
					return recovered;
				}
				const recoverConflict = async (
					conflict: Readonly<CaptureCleanupConflictError>,
				): Promise<CaptureCleanupOutcome | undefined> => {
					try {
						requireOrigin();
						return await cleanup.recover(target, requireOrigin, signal);
					} catch (recoveryError) {
						const cause = errorCause(recoveryError);
						const combined = new AggregateError(
							[conflict, cause],
							"Competing capture cleanup and receipt recovery failed",
							{
								cause,
							},
						);
						throw combined;
					}
				};
				requireOrigin();
				const planned = await cleanup
					.plan({ operation: captureCleanupOperationKey(target), target }, signal)
					.catch(async (error: unknown) => {
						if (!(error instanceof CaptureCleanupConflictError) || error.reason !== "target") {
							throw error;
						}
						const replay = await recoverConflict(error);
						if (replay === undefined) {
							throw error;
						}
						return replay;
					});
				if ("receipt" in planned) {
					return planned;
				}
				requireOrigin();
				try {
					return await cleanup.apply(
						planned,
						async (proposal) => {
							requireOrigin();
							const approval = await confirm(proposal);
							requireOrigin();
							return approval;
						},
						signal,
						requireOrigin,
					);
				} catch (error) {
					if (!(error instanceof CaptureCleanupConflictError) || error.reason !== "competing-target") {
						throw error;
					}
					const replay = await recoverConflict(error);
					if (replay === undefined) {
						throw error;
					}
					return replay;
				}
			},
		};
	}

	#nativeCommandOrigin(
		ctx: PiRegistryContext,
		isCurrentUi?: () => boolean,
		readBranch: (ctx: PiRegistryContext) => PiRegistryBranch = branchOf,
	): AppDataCommandOrigin {
		const projector = this.#projector;
		const commandSignal = AbortSignal.any([this.#lifetime.signal, this.#clients.signal, this.#uiCommands.signal]);
		if (commandSignal.aborted || !this.#selection.ready || projector === undefined) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const callerSignal = ctx.signal;
		const hostSignal = this.#ctx.signal;
		const signal = AbortSignal.any([
			commandSignal,
			...(callerSignal ? [callerSignal] : []),
			...(hostSignal ? [hostSignal] : []),
		]);
		if (signal.aborted) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const origin = readBranch(ctx);
		const requireOrigin = (): void => {
			// Pi invalidates SDK getters after shutdown, including on a rejected storage read.
			if (signal.aborted || !this.#selection.ready) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			const current = readBranch(ctx);
			const branch = readBranch(this.#ctx);
			if (
				!ctx.isIdle() ||
				this.#ctx.signal?.aborted === true ||
				this.sessionTransitioning ||
				(isCurrentUi !== undefined && (!this.#ctx.isIdle() || !isCurrentUi())) ||
				current.leafId !== origin.leafId ||
				branch.leafId !== origin.leafId ||
				!branchExtends(origin, current) ||
				!branchExtends(origin, branch) ||
				!registryCurrent(origin, current) ||
				!registryCurrent(origin, branch) ||
				!this.#selection.isCompatible(branch)
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
		};
		return { origin, projector, signal, requireOrigin };
	}

	async #runNativeReview(
		ctx: PiRegistryContext,
		selection: ExactReviewDraftSelection,
		isCurrentUi: () => boolean,
		use: (session: ExactReviewSession) => Promise<void>,
		callerSignal?: Readonly<AbortSignal>,
	): Promise<void> {
		this.#lifetime.signal.throwIfAborted();
		callerSignal?.throwIfAborted();
		const drained = Promise.withResolvers<void>();
		const controller = new AbortController();
		const signal = callerSignal === undefined ? controller.signal : AbortSignal.any([controller.signal, callerSignal]);
		this.#reviewCommands.set(drained.promise, { selection, isCurrent: isCurrentUi, controller });
		try {
			const session = await this.#admitNativeReview(ctx, selection, isCurrentUi, signal);
			signal.throwIfAborted();
			await use(session);
		} finally {
			this.#reviewCommands.delete(drained.promise);
			drained.resolve();
		}
	}

	async #admitNativeReview(
		ctx: PiRegistryContext,
		input: unknown,
		isCurrentUi?: () => boolean,
		lifetime?: Readonly<AbortSignal>,
	): Promise<ExactReviewSession> {
		const selection = exactReviewSelection(input);
		const admission = this.#nativeCommandOrigin(ctx, isCurrentUi, boundedReviewBranch);
		const { origin, projector, requireOrigin } = admission;
		const signal = lifetime === undefined ? admission.signal : AbortSignal.any([admission.signal, lifetime]);
		const savedPoints = this.#reviewSavedPoints;
		if (savedPoints === undefined) {
			throw new ReviewSavedPointUnavailableError();
		}
		const root = await this.#root;
		requireOrigin();
		const { bindingId, expectedBindingGeneration, ref } = selection;
		const projection = await root.run((scope) => projector.project(origin, scope, { bindingId, signal }), signal);
		requireOrigin();
		const projected = projection.bindings.find((candidate) => candidate.binding.id === bindingId);
		if (projected === undefined || projected.binding.artefactId !== ref.artefactId) {
			throw new ReviewConflictError("authority");
		}
		const { binding } = projected;
		if (binding.generation !== expectedBindingGeneration) {
			throw new ReviewConflictError("binding");
		}
		const requireCurrent = (): void => {
			signal.throwIfAborted();
			requireOrigin();
			for (const fact of this.#consumedBindings.values()) {
				if (isDeepStrictEqual(fact.expected, binding) && this.#available(fact, origin, origin)) {
					throw new ReviewConflictError("binding");
				}
			}
		};
		const proof = await root.run(() => savedPoints.observe(signal, projected), signal);
		requireCurrent();
		proof.recheck();
		const key = { ...proof.point, bindingId: binding.id, ref };
		const namespace = new PublicationNamespace(
			root,
			this.#createOptions.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS,
		);
		return new ExactReviewSession(
			root,
			{ key, generation: binding.generation, workspaceId: this.#workspaceId, selectedVersion: binding.selectedVersion },
			{
				signal,
				requireOrigin: requireCurrent,
				observe: (operationSignal) => savedPoints.observe(signal, projected, operationSignal),
				useBinding: (scope, use) =>
					namespace.withCommittedBindingAdvances(
						binding,
						scope,
						(advances, locked) => {
							requireCurrent();
							if (advances.some((candidate) => this.#available(candidate, origin, origin))) {
								throw new ReviewConflictError("binding");
							}
							return use(locked);
						},
						() => {
							scope.signal?.throwIfAborted();
							if (isCurrentUi?.() === false) {
								throw new ReviewConflictError("authority");
							}
						},
					),
			},
			proof,
			this.#composition.nativeReview?.draftIo,
		);
	}

	async #selectAppData(admission: AppDataCommandOrigin, selection: AppDataSelection): Promise<AppDataCommandSelection> {
		const { origin, projector, requireOrigin, signal } = admission;
		const { bindingId, expectedBindingGeneration, ref } = selection;
		const root = await this.#root;
		requireOrigin();
		const inspectionIo = this.#composition.appDataInspection;
		const namespace = new PublicationNamespace(
			root,
			this.#createOptions.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS,
			inspectionIo?.recordIo,
			inspectionIo?.directoryIo,
		);
		const projection = await root.run((scope) => {
			requireOrigin();
			return projector.project(origin, scope, { bindingId, signal });
		}, signal);
		requireOrigin();
		const projected = projection.bindings.find((fact) => fact.binding.id === bindingId);
		if (
			projected === undefined ||
			!isOriginatingBinding(projected) ||
			projected.binding.generation !== expectedBindingGeneration ||
			projected.binding.selectedVersion === undefined ||
			!sameReference(projected.binding.selectedVersion, ref)
		) {
			throw new AppDataAuthorityError();
		}
		const { binding } = projected;
		const requireSelection = (): void => {
			requireOrigin();
			for (const fact of this.#consumedBindings.values()) {
				if (isDeepStrictEqual(fact.expected, binding) && this.#available(fact, origin, origin)) {
					throw new AppDataAuthorityError();
				}
			}
		};
		const requireUnadvanced = (advances: readonly CommittedPredecessor[]): void => {
			requireSelection();
			if (advances.some((candidate) => this.#available(candidate, origin, origin))) {
				throw new AppDataAuthorityError();
			}
		};
		return { selection, root, namespace, binding, admission, requireSelection, requireUnadvanced };
	}

	#withAppDataSelectedReference(
		checked: AppDataCommandSelection,
		use?: (scope: LockScope) => void | Promise<void>,
		options?: {
			readonly requireHead?: true;
			readonly onHeadAdvanced?: () => void;
			readonly signal?: Readonly<AbortSignal>;
			readonly onReleaseFailure?: (error: Readonly<Error>) => void;
		},
	): Promise<void> {
		const { selection, root, namespace, binding, admission, requireUnadvanced } = checked;
		// Another binding can replace the manifest without advancing this selection. Check both under the writer fence.
		return root.run(
			(scope) =>
				namespace.withCommittedBindingAdvances(
					binding,
					scope,
					async (advances, fenceScope) => {
						requireUnadvanced(advances);
						await checkedSelectedPublishedReference(
							root,
							selection.ref,
							fenceScope,
							this.#composition.appDataInspection?.directoryIo,
						);
						if (options?.requireHead === true) {
							const manifest = await readReferenceManifest(
								root,
								selection.ref,
								fenceScope,
								this.#composition.appDataInspection?.directoryIo,
							);
							if (manifest?.head === undefined || !sameReference(manifest.head, selection.ref)) {
								if (manifest?.head !== undefined && options.onHeadAdvanced !== undefined) {
									requireUnadvanced(advances);
									options.onHeadAdvanced();
									return;
								}
								throw new AppDataAuthorityError();
							}
						}
						requireUnadvanced(advances);
						await use?.(fenceScope);
					},
					admission.requireOrigin,
					options?.onReleaseFailure,
				),
			options?.signal ?? admission.signal,
		);
	}

	#withAgentAppDataHead(checked: AppDataCommandSelection, admit?: () => void): Promise<void> {
		const { root, namespace, binding, selection, admission, requireUnadvanced } = checked;
		return root.run(
			(scope) =>
				namespace.withCommittedBindingAdvances(
					binding,
					scope,
					async (advances, fenceScope) => {
						requireUnadvanced(advances);
						const { version, manifest } = await checkedSelectedPublishedReferenceEvidence(
							root,
							selection.ref,
							fenceScope,
							this.#composition.appDataInspection?.directoryIo,
						);
						if (
							manifest.head === undefined ||
							!sameReference(manifest.head, selection.ref) ||
							version.appData !== true
						) {
							throw new AppDataAuthorityError();
						}
						await namespace.requirePublicationMember(manifest, version, fenceScope, admission.requireOrigin);
						requireUnadvanced(advances);
						admit?.();
					},
					admission.requireOrigin,
				),
			admission.signal,
		);
	}

	async #confirmAppDataGrant(
		checked: AppDataCommandSelection,
		confirm: AppDataGrantApprovalPresenter,
	): Promise<boolean> {
		const lifetime = new AbortController();
		const signal = AbortSignal.any([checked.admission.signal, lifetime.signal]);
		const requireCurrent = () => {
			checked.requireSelection();
			signal.throwIfAborted();
		};
		const form: { drain?: Promise<{ readonly failure?: Error }>; admitted?: true } = {};
		const admitForm: AppDataGrantApprovalRequest["admitForm"] = (admit, requestSignal) => {
			if (form.drain !== undefined) {
				return Promise.reject(new AppDataAuthorityError());
			}
			const formSignal = AbortSignal.any([signal, requestSignal]);
			const requireForm = () => {
				requireCurrent();
				formSignal.throwIfAborted();
			};
			const check = (async () => {
				requireForm();
				await this.#withAgentAppDataHead(
					{ ...checked, admission: { ...checked.admission, signal: formSignal, requireOrigin: requireForm } },
					() => {
						requireForm();
						admit();
					},
				);
				requireForm();
				form.admitted = true;
			})();
			form.drain = (async () => {
				try {
					await check;
				} catch (error) {
					const reason: unknown = formSignal.reason;
					const cancelled =
						formSignal.aborted &&
						(error === reason ||
							error instanceof AuthoringAdmissionError ||
							(Error.isError(reason) && error instanceof LockCancelledError && error.wasCancelledBy(reason)) ||
							(error instanceof AtomicFileError && error.kind === "cancelled" && error.cause === reason));
					if (!cancelled) {
						return { failure: errorCause(error) };
					}
				}
				return {};
			})();
			return check;
		};
		requireCurrent();
		const [review] = await Promise.allSettled([
			Promise.try(() =>
				confirm(
					Object.freeze({
						display: Object.freeze({ selection: checked.selection }),
						signal,
						requireCurrent,
						admitForm,
						diagnose: (failure: Readonly<Error>) => {
							void this.#diagnose(failure);
						},
					}),
				),
			),
		]);
		const admittedBeforeDecision = form.admitted === true;
		const cancelled = signal.aborted;
		lifetime.abort();
		const { failure: formFailure } = (await form.drain) ?? {};
		if (review.status === "rejected") {
			const failure = errorCause(review.reason);
			if (formFailure !== undefined && formFailure !== failure) {
				throw new AggregateError([failure, formFailure], "Application data grant review and form check failed", {
					cause: failure,
				});
			}
			throw failure;
		}
		if (formFailure !== undefined) {
			throw formFailure;
		}
		if (cancelled || review.value !== "approved") {
			return false;
		}
		if (!admittedBeforeDecision) {
			throw new AppDataAuthorityError();
		}
		return true;
	}

	async grantAgentAppData(ctx: PiRegistryContext, input: unknown, present: AppDataGrantPresentation): Promise<boolean> {
		const origin = this.#nativeCommandOrigin(ctx, present.isCurrentUi);
		const admission: AppDataCommandOrigin = {
			...origin,
			signal: AbortSignal.any([origin.signal, present.cancellation]),
			requireOrigin: () => {
				origin.requireOrigin();
				present.cancellation.throwIfAborted();
			},
		};
		admission.requireOrigin();
		const previous = this.#agentAppDataGrant;
		const selection = appDataInspectionSelection(input);
		Object.freeze(selection.ref);
		Object.freeze(selection);
		const drained = Promise.withResolvers<void>();
		this.#grantCommands.add(drained.promise);
		try {
			const checked = await this.#selectAppData(admission, selection);
			await this.#withAgentAppDataHead(checked);
			if (!(await this.#confirmAppDataGrant(checked, present.confirm))) {
				return false;
			}
			await this.#withAgentAppDataHead(checked);
			checked.requireSelection();
			if (this.#agentAppDataGrant !== previous) {
				throw new AppDataAuthorityError();
			}
			this.#agentAppDataGrant = { origin: admission.origin, selection };
			return true;
		} finally {
			this.#grantCommands.delete(drained.promise);
			drained.resolve();
		}
	}

	getAgentAppData<Result>(
		ctx: PiRegistryContext,
		selected: unknown,
		input: unknown,
		disclose: (snapshot: AppDataGet) => Result,
		toolSignal?: Readonly<AbortSignal>,
	): Promise<Result> {
		return this.#readAgentAppData(
			ctx,
			selected,
			() => {
				const key = validateInput(() => parseAppDataGet(input));
				return (service, signal) => service.get({ key }, signal);
			},
			disclose,
			toolSignal,
		);
	}

	listAgentAppData<Result>(
		ctx: PiRegistryContext,
		selected: unknown,
		input: unknown,
		disclose: (page: AppDataPage) => Result,
		toolSignal?: Readonly<AbortSignal>,
	): Promise<Result> {
		return this.#readAgentAppData(
			ctx,
			selected,
			() => (service, signal) => service.list(input, signal),
			disclose,
			toolSignal,
		);
	}

	async #readAgentAppData<Snapshot, Result>(
		ctx: PiRegistryContext,
		selected: unknown,
		prepareRead: () => AgentAppDataRead<Snapshot>,
		disclose: (snapshot: Snapshot) => Result,
		toolSignal?: Readonly<AbortSignal>,
	): Promise<Result> {
		const selection = appDataInspectionSelection(selected);
		const readSnapshot = prepareRead();
		const grant = this.#agentAppDataGrant;
		if (!grant || !isDeepStrictEqual(grant.selection, selection)) {
			throw new AppDataAuthorityError();
		}
		const projector = this.#projector;
		const lifetime = AbortSignal.any([this.#lifetime.signal, this.#clients.signal]);
		if (lifetime.aborted || !this.#selection.ready || projector === undefined) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const run = ctx.signal;
		if (run === undefined || ctx.isIdle() || run !== this.#ctx.signal) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const origin = branchOf(ctx);
		const cancellation = AbortSignal.any([lifetime, run, ...(toolSignal === undefined ? [] : [toolSignal])]);
		const read = new AbortController();
		const abortRead = () => {
			// Owned storage scopes normalise non-Errors; give them one Error reason whose identity survives drainage.
			read.abort(errorCause(cancellation.reason));
		};
		if (cancellation.aborted) {
			abortRead();
		} else {
			cancellation.addEventListener("abort", abortRead, { once: true });
		}
		const { signal } = read;
		let guardFailure: AuthoringCallCancelledError | undefined = undefined;
		const requireRecipient = () => {
			if (
				lifetime.aborted ||
				!this.#selection.ready ||
				ctx.signal !== run ||
				this.#ctx.signal !== run ||
				this.sessionTransitioning ||
				ctx.isIdle() ||
				this.#ctx.isIdle()
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			if (
				!branchExtends(grant.origin, origin) ||
				!branchExtends(origin, branchOf(ctx)) ||
				!branchExtends(origin, branchOf(this.#ctx))
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			if (signal.aborted) {
				guardFailure ??= new AuthoringCallCancelledError(errorCause(signal.reason));
				throw guardFailure;
			}
		};
		const requireOrigin = () => {
			requireRecipient();
			const current = branchOf(this.#ctx);
			if (!this.#selection.isCompatible(current) || !registryCurrent(origin, current)) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			if (this.#agentAppDataGrant !== grant) {
				throw new AppDataAuthorityError();
			}
		};
		try {
			requireOrigin();
			const checked = await this.#selectAppData({ origin, projector, signal, requireOrigin }, selection);
			await this.#withAgentAppDataHead(checked);
			const { ref, bindingId, expectedBindingGeneration } = selection;
			const service = new AppDataService(new AppDataStore(checked.root), {
				admit: (access) =>
					Promise.resolve(
						access === "read"
							? {
									ref,
									bindingId,
									bindingGeneration: expectedBindingGeneration,
									authority: "native-pi-agent-read",
									recheck: () => {
										checked.requireSelection();
										return true;
									},
								}
							: undefined,
					),
			});
			// A cursor conflict also reveals checked state. Drain the data lock before fencing either result.
			const snapshot = await readSnapshot(service, signal).catch((error: unknown) => {
				if (error instanceof AppDataConflictError && error.kind === "cursor") {
					return error;
				}
				throw error;
			});
			await this.#withAgentAppDataHead(checked);
			requireRecipient();
			if (snapshot instanceof AppDataConflictError) {
				throw snapshot;
			}
			return disclose(snapshot);
		} catch (error) {
			// The awaited storage scopes have drained; unrelated failures in the outcome still take precedence.
			const reason: unknown = signal.reason;
			if (signal.aborted && isAgentAppDataCancellation(error, reason, guardFailure)) {
				throw guardFailure ?? new AuthoringCallCancelledError(errorCause(reason));
			}
			if (
				(error instanceof AppDataAuthorityError || error instanceof PublishedReferenceMissingError) &&
				this.#agentAppDataGrant === grant
			) {
				this.#agentAppDataGrant = undefined;
			}
			throw error;
		} finally {
			cancellation.removeEventListener("abort", abortRead);
		}
	}

	async inspectAppData(ctx: PiRegistryContext, input: unknown, present: AppDataInspectionPresentation): Promise<void> {
		const admission = this.#nativeCommandOrigin(ctx);
		const { requireOrigin, signal } = admission;
		let presented = false;
		let readFailureDuringFinalScan: Error | undefined = undefined;
		try {
			requireOrigin();
			const selection = appDataInspectionSelection(input);
			const { bindingId, expectedBindingGeneration, ref } = selection;
			const checked = await this.#selectAppData(admission, selection);
			const { root, namespace, binding, requireSelection, requireUnadvanced } = checked;
			await this.#withAppDataSelectedReference(checked);
			requireSelection();
			const service = new AppDataService(new AppDataStore(root), {
				admit: (access) =>
					Promise.resolve(
						access === "read"
							? {
									ref,
									bindingId,
									bindingGeneration: expectedBindingGeneration,
									authority: "trusted-pi-data-inspection",
									recheck: () => {
										requireSelection();
										return true;
									},
								}
							: undefined,
					),
			});
			const [inspection] = await Promise.allSettled([service.inspect(selection, signal)]);
			requireSelection();
			// The app-data fence is released before taking the operations fence. Metadata is a snapshot;
			// an eligible advance from its exact generation cannot disappear before this final check.
			readFailureDuringFinalScan = inspection.status === "rejected" ? errorCause(inspection.reason) : undefined;
			await root.run(
				(scope) =>
					namespace.withCommittedBindingAdvances(
						binding,
						scope,
						(advances) => {
							// Authority denial and release after the scan are not scan failures.
							readFailureDuringFinalScan = undefined;
							requireUnadvanced(advances);
							// Keep authority current through the synchronous notification for either outcome.
							presented = true;
							if (inspection.status === "rejected") {
								present.failure(inspection.reason);
							} else {
								present.success(inspection.value);
							}
						},
						requireOrigin,
					),
				signal,
			);
		} catch (error) {
			if (presented) {
				void this.#diagnose(errorCause(error));
				return;
			}
			requireOrigin();
			try {
				present.failure(error);
			} finally {
				if (readFailureDuringFinalScan !== undefined) {
					void this.#diagnose(
						new AggregateError(
							[readFailureDuringFinalScan, errorCause(error)],
							"Application data read and final authority scan failed",
							{ cause: readFailureDuringFinalScan },
						),
					);
				}
			}
		}
	}

	async backupAppData(ctx: PiRegistryContext, input: unknown, present: AppDataBackupPresentation): Promise<void> {
		const admission = this.#nativeCommandOrigin(ctx, present.isCurrentUi);
		const { requireOrigin, signal } = admission;
		let committed: AppDataBackupReceipt | undefined = undefined;
		try {
			requireOrigin();
			const dependencies = this.#composition.appDataBackup;
			if (dependencies === undefined) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			const { selection, operationId = dependencies.newOperationId() } = appDataOperationRequest(input);
			const checked = await this.#selectAppData(admission, selection);
			const { root, requireSelection } = checked;
			const backups = new AppDataBackups(root, dependencies);
			await this.#withAppDataSelectedReference(checked, async (scope) => {
				committed = await backups.replay(selection, operationId, scope, requireSelection);
			});
			if (committed === undefined) {
				const snapshot = await new AppDataStore(root).read(
					selection.ref.artefactId,
					requireSelection,
					(state) => (state === undefined ? undefined : appDataBackupSnapshot(state, selection, operationId)),
					signal,
				);
				// The point-in-time snapshot owns no data lock when entering the publication fence.
				await this.#withAppDataSelectedReference(checked, async (scope) => {
					committed = await backups.replay(selection, operationId, scope, requireSelection);
					if (committed === undefined && snapshot !== undefined) {
						committed = await backups.publish(snapshot, scope, requireSelection);
					}
				});
			}
		} catch (error) {
			if (committed === undefined) {
				requireOrigin();
				present.failure(error);
				return;
			}
			void this.#diagnose(errorCause(error));
		}
		// A release failure or cancellation after visibility does not undo the receipt.
		requireOrigin();
		present.success(committed);
	}

	async #confirmAppDataRemoval(
		checked: AppDataCommandSelection,
		operationId: OperationId,
		confirm: AppDataRemovalPresentation["confirm"],
		workSignal: Readonly<AbortSignal>,
		diagnose: (error: Readonly<Error>) => void,
	): Promise<AppDataRemovalDecision> {
		const lifetime = new AbortController();
		const signal = AbortSignal.any([workSignal, lifetime.signal]);
		const requireCurrent = () => {
			if (checked.admission.signal.aborted || lifetime.signal.aborted) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			workSignal.throwIfAborted();
			checked.requireSelection();
		};
		let admitted = false;
		const checks = new Set<Promise<void>>();
		const formFailures = new Set<Error>();
		const admitForm: AppDataRemovalRequest["admitForm"] = (admit, requestSignal) => {
			const formSignal = AbortSignal.any([signal, requestSignal]);
			const requireForm = () => {
				requireCurrent();
				formSignal.throwIfAborted();
			};
			const check = (async () => {
				requireForm();
				await this.#withAppDataSelectedReference(
					checked,
					() => {
						requireForm();
						admit();
					},
					{ requireHead: true, signal: formSignal },
				).catch((error: unknown) => {
					const failure = errorCause(error);
					const reason: unknown = formSignal.reason;
					if (!isAppDataRemovalRevocation(failure, Error.isError(reason) ? reason : undefined, "form")) {
						formFailures.add(failure);
					}
					throw failure;
				});
				requireForm();
				admitted = true;
			})();
			checks.add(check);
			void (async () => {
				await Promise.allSettled([check]);
				checks.delete(check);
			})();
			return check;
		};
		let confirmationFailure: unknown = undefined;
		try {
			requireCurrent();
			const display = Object.freeze({ selection: checked.selection, operationId });
			const decision = await confirm(Object.freeze({ display, signal, requireCurrent, admitForm, diagnose }));
			if (decision !== "approved") {
				return decision;
			}
			requireCurrent();
			if (!admitted) {
				throw new AppDataAuthorityError();
			}
			return decision;
		} catch (error) {
			confirmationFailure = error;
			throw error;
		} finally {
			lifetime.abort();
			// A presenter's decision can discard a form failure, even when it has already drained the check.
			await Promise.allSettled(checks);
			for (const failure of formFailures) {
				if (failure !== confirmationFailure) {
					diagnose(failure);
				}
			}
		}
	}

	async removeAppData(ctx: PiRegistryContext, input: unknown, present: AppDataRemovalPresentation): Promise<void> {
		const drained = Promise.withResolvers<void>();
		this.#removalCommands.add(drained.promise);
		const reportedFailures: Readonly<Error>[] = [];
		const diagnose = (failure: Readonly<Error>) => {
			reportedFailures.push(failure);
			void this.#diagnoseAppDataRemoval(failure);
		};
		let terminalDrain: Promise<Readonly<Error> | undefined> | undefined = undefined;
		const drainTerminal = () =>
			(terminalDrain ??= (async () => {
				try {
					return await present.drainTerminal?.();
				} catch (error) {
					return errorCause(error);
				}
			})());
		try {
			await this.#removeAppData(
				ctx,
				input,
				{
					...present,
					drainTerminal,
					failure: (failure) => {
						reportedFailures.push(failure);
						present.failure(failure);
					},
				},
				diagnose,
			);
		} finally {
			try {
				const terminalFailure = await drainTerminal();
				const selectorFailure: unknown = terminalFailure ?? present.cancellation?.reason;
				// A rejection not already delivered as a work failure is diagnostic-only.
				if (
					Error.isError(selectorFailure) &&
					!(terminalFailure === undefined && selectorFailure instanceof AppDataRemovalCancelledError) &&
					!reportedFailures.some((failure) => isAppDataRemovalRevocation(failure, selectorFailure, "work"))
				) {
					void this.#diagnoseAppDataRemoval(selectorFailure);
				}
			} finally {
				this.#removalCommands.delete(drained.promise);
				drained.resolve();
			}
		}
	}

	async #removeAppData(
		ctx: PiRegistryContext,
		input: unknown,
		present: AppDataRemovalPresentation,
		diagnose: (error: Readonly<Error>) => void,
	): Promise<void> {
		const admission = this.#nativeCommandOrigin(ctx, present.isCurrentUi);
		const { origin, requireOrigin, signal } = admission;
		const { cancellation } = present;
		const workSignal = cancellation === undefined ? signal : AbortSignal.any([signal, cancellation]);
		const confirmationDiagnostics = new Set<Readonly<Error>>();
		const diagnoseUndelivered = (failure: Readonly<Error>) => {
			const reason: unknown = signal.reason;
			if (
				!confirmationDiagnostics.has(failure) &&
				!isAppDataRemovalRevocation(failure, Error.isError(reason) ? reason : undefined, "delivery")
			) {
				diagnose(failure);
			}
		};
		const requireDeliveryOrigin = () => {
			try {
				requireOrigin();
			} catch (error) {
				throw error instanceof AuthoringAdmissionError ? error : new AuthoringAdmissionError("stale_runtime");
			}
		};
		let checked: AppDataCommandSelection | undefined = undefined;
		const delivery: { result?: AppDataRemovalDelivery } = {};
		const diagnostics: Readonly<Error>[] = [];
		const recordDiagnostic = (failure: Readonly<Error>) => {
			diagnostics.push(failure);
		};
		try {
			requireOrigin();
			const dependencies = this.#composition.appDataRemoval;
			if (dependencies === undefined) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			const { selection, operationId } = appDataOperationRequest(input);
			Object.freeze(selection.ref);
			Object.freeze(selection);
			const operation = {
				operationId: operationId ?? validateInput(() => appDataOperationId(dependencies.newOperationId())),
				authority: appDataDigest(["app-data-removal-authority-v1", origin.sessionId, selection]),
			};
			const selected = await this.#selectAppData(admission, selection);
			checked = selected;
			const { root, requireSelection } = selected;
			const { artefactId } = selection.ref;
			const store = new AppDataStore(root, dependencies.store);
			// Check the exact selection before reading, without waiting for the data lock under the writer fence.
			let receiptOnly = false;
			await this.#withAppDataSelectedReference(selected, undefined, {
				requireHead: true,
				...(operationId === undefined
					? {}
					: {
							onHeadAdvanced: () => {
								receiptOnly = true;
							},
						}),
			});
			const preview = await store.previewRemoval(
				artefactId,
				operation,
				requireSelection,
				signal,
				receiptOnly ? "receipt-only" : "preview",
			);
			if (receiptOnly && preview.status !== "replayed") {
				throw new AppDataAuthorityError();
			}
			if (preview.status === "unconfirmed") {
				await this.#withAppDataSelectedReference(selected, undefined, { requireHead: true });
				const decision = await this.#confirmAppDataRemoval(
					selected,
					operation.operationId,
					(form) => present.confirm(form),
					workSignal,
					(failure) => {
						confirmationDiagnostics.add(failure);
						diagnose(failure);
					},
				);
				if (decision === "expired") {
					await present.drainTerminal?.();
					try {
						requireDeliveryOrigin();
					} catch {
						return;
					}
					try {
						present.success("expired");
					} catch (error) {
						diagnose(errorCause(error));
					}
					return;
				}
				if (decision !== "approved") {
					return;
				}
				requireSelection();
				await this.#withAppDataSelectedReference(
					selected,
					async (scope) => {
						try {
							await store.removeUnderOperationsFence(artefactId, operation, preview.digest, scope, requireSelection, {
								committed: (result) => {
									delivery.result = result;
								},
								releaseFailed: recordDiagnostic,
							});
						} catch (error) {
							const failure = errorCause(error);
							// Preserve the work outcome when later drainage adds independent failures.
							delivery.result ??= { status: "failed", error: failure };
							throw failure;
						}
					},
					{ requireHead: true, signal: workSignal, onReleaseFailure: recordDiagnostic },
				);
			} else if (preview.status === "replayed") {
				const { status, receipt, releaseFailure } = preview;
				delivery.result = { status, receipt };
				if (releaseFailure !== undefined) {
					recordDiagnostic(releaseFailure);
				}
			} else {
				delivery.result = preview;
			}
		} catch (error) {
			const failure = errorCause(error);
			if (checked === undefined) {
				try {
					requireDeliveryOrigin();
				} catch (originError) {
					diagnoseUndelivered(failure);
					throw originError;
				}
				present.failure(failure);
				return;
			}
			const { result } = delivery;
			if (result === undefined) {
				delivery.result = { status: "failed", error: failure };
			} else if (result.status !== "failed" || failure !== result.error) {
				recordDiagnostic(failure);
			}
		}
		const reason: unknown = workSignal.reason;
		const cancelled = (failure: Readonly<Error>) =>
			reason instanceof AppDataRemovalCancelledError &&
			cancellation?.reason === reason &&
			isAppDataRemovalRevocation(failure, reason, "work");
		for (const failure of diagnostics) {
			if (!cancelled(failure)) {
				diagnose(failure);
			}
		}
		const { result } = delivery;
		if (result === undefined || checked === undefined || (result.status === "failed" && cancelled(result.error))) {
			return;
		}
		await present.drainTerminal?.();
		let presented = false;
		try {
			// Receipts and unverified replacements report past work, not authority over the latest database.
			const committed = result.status === "removed" || result.status === "replayed";
			const uncertain = result.status === "failed" && result.error instanceof AppDataRemovalUncertainError;
			await this.#withAppDataSelectedReference(
				checked,
				() => {
					presented = true;
					if (committed) {
						present.success(result);
					} else if (result.status === "failed") {
						present.failure(result.error);
					} else {
						present.success(result.status);
					}
				},
				{ ...(committed || uncertain ? {} : { requireHead: true }), onReleaseFailure: diagnose },
			);
		} catch (error) {
			const failure = errorCause(error);
			if (presented) {
				diagnose(failure);
				return;
			}
			if (result.status === "failed") {
				diagnoseUndelivered(result.error);
			}
			const denied = isAppDataRemovalAuthorityDenial(failure);
			if (failure instanceof AuthoringAdmissionError) {
				if (result.status === "failed") {
					throw failure;
				}
				return;
			}
			if (denied && result.status !== "failed") {
				return;
			}
			diagnoseUndelivered(failure);
			// Only the original recipient may see a redacted outcome outside the authority fence.
			try {
				requireDeliveryOrigin();
			} catch (originError) {
				if (result.status === "failed") {
					throw originError;
				}
				return;
			}
			present.failure(denied ? new AppDataAuthorityError() : new AppDataRemovalAuthorityUnavailableError());
		}
	}

	requestReconciliation(): void {
		this.#recovery?.request();
	}

	/** Revoke synchronously and drain before lease release; call again to retry failed drainage. */
	close(): Promise<void> {
		this.#agentAppDataGrant = undefined;
		this.#lifetime.abort();
		this.#clients.abort();
		this.#recovery?.dispose();
		this.#closing ??= this.#drain();
		return this.#closing;
	}

	async #drain(): Promise<void> {
		let failure: Error | undefined = undefined;
		try {
			await Promise.all([...this.#removalCommands, ...this.#grantCommands, ...this.#reviewCommands.keys()]);
			await this.#recovery?.drain();
			const root = await this.#root;
			await this.#previews.drain();
			await root.close();
		} catch (error) {
			this.#closing = undefined;
			failure = errorCause(error);
		}
		if (failure !== undefined) {
			throw new AggregateError([failure], "Authoring runtime drainage failed", { cause: failure });
		}
	}

	#context(
		consumerId: string,
		signal: Readonly<AbortSignal>,
		connected?: PiRegistryBranch,
		callerSignal?: Readonly<AbortSignal>,
	): AuthoringContext & { readonly requireAdmission: () => void; readonly isBranchActive: () => boolean } {
		if (signal.aborted || !this.#selection.ready) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const branch = branchOf(this.#ctx);
		if (connected !== undefined && !branchExtends(connected, branch)) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		if (this.sessionTransitioning) {
			throw new AuthoringAdmissionError(this.#selection.isCompatible(branch) ? "session_busy" : "stale_runtime");
		}
		const selection = this.#selection.admit(branch);
		if (!selection) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const { revision } = this.#selection;
		let selectedBranch = branch;
		let checkedBranch = selection.branch;
		const admittedSignal = this.#ctx.signal;
		// Caller cancellation survives branch-compatible client replacement; branch eligibility is checked separately.
		const recordingAdmissionSignal = AbortSignal.any([
			...(admittedSignal ? [admittedSignal] : []),
			...(callerSignal ? [callerSignal] : []),
		]);
		const recording = this.#recording.admit(recordingAdmissionSignal, (origin) => originActive(origin, selectedBranch));
		const callSignal = AbortSignal.any([signal, recordingAdmissionSignal]);
		const origin: CreateOrigin = {
			sessionId: branch.sessionId,
			consumerId,
			...(branch.leafId === null ? {} : { anchorEntryId: branch.leafId }),
		};
		const isBranchActive = (): boolean =>
			!signal.aborted && !this.sessionTransitioning && branchExtends(selectedBranch, branchOf(this.#ctx));
		const requireAdmission = (): void => {
			if (
				signal.aborted ||
				admittedSignal?.aborted === true ||
				revision !== this.#selection.revision ||
				!this.#selection.ready
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			if (!isBranchActive() || this.#ctx.signal?.aborted === true) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			if (callerSignal?.aborted === true) {
				throw new AuthoringCallCancelledError(errorCause(callerSignal.reason));
			}
		};
		const bindings = async (scope: LockScope): Promise<readonly BindingSnapshot[]> => {
			requireAdmission();
			const current = branchOf(this.#ctx);
			const selected = await this.#project(current, revision, scope);
			if (selected === undefined) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			requireAdmission();
			selectedBranch = selected.branch;
			checkedBranch = selected.branch;
			const advanced = branchOf(this.#ctx);
			if (!branchExtends(selectedBranch, advanced)) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return registryCurrent(checkedBranch, advanced) ? this.#bindings(advanced) : bindings(scope);
		};
		const validate = (original: CreateOrigin): boolean =>
			!callSignal.aborted &&
			revision === this.#selection.revision &&
			this.#selection.ready &&
			this.#ctx.signal?.aborted !== true &&
			!this.sessionTransitioning &&
			branchExtends(selectedBranch, branchOf(this.#ctx)) &&
			this.#eligible(original, branchOf(this.#ctx), checkedBranch);
		const consume = (record: AuthoringRecord): void => {
			if (record.state === "committed" && validate(record.origin) && this.#available(record, branchOf(this.#ctx))) {
				const expected = authoringPredecessor(record);
				const binding = authoringBinding(record);
				this.#consumedBindings.set(
					binding.generation,
					structuredClone({
						origin: record.origin,
						operation: record.operation,
						...(expected ? { expected } : {}),
						binding,
					}),
				);
				for (const review of this.#reviewCommands.values()) {
					if (
						review.selection.bindingId === expected?.id &&
						review.selection.expectedBindingGeneration === expected.generation
					) {
						review.controller.abort(new ReviewConflictError("binding"));
					}
				}
			}
		};
		return {
			sessionId: branch.sessionId,
			consumerId,
			workspaceId: this.#workspaceId,
			signal: callSignal,
			requireAdmission,
			isBranchActive,
			origin,
			validate,
			checkout: {
				eligible: (candidate) => this.#available(candidate, branchOf(this.#ctx)),
				validate: (original, workspaceId) => {
					const current =
						workspaceId === this.#workspaceId && validate(original) ? this.#bindings(branchOf(this.#ctx)) : [];
					const projected = this.#selection.selected?.projection.bindings.find(
						(fact) => fact.binding.id === original.bindingId,
					)?.binding;
					return current.find(
						(binding) =>
							binding.id === original.bindingId &&
							binding.generation === original.bindingGeneration &&
							isDeepStrictEqual(binding, projected),
					);
				},
				consume,
			},
			publication: {
				eligible: (candidate) => this.#available(candidate, branchOf(this.#ctx)),
				validate: (original) => {
					const current = validate(original) ? this.#bindings(branchOf(this.#ctx)) : [];
					const projected = this.#selection.selected?.projection.bindings.find(
						(fact) => fact.binding.id === original.bindingId,
					)?.binding;
					return current.find(
						(binding) =>
							binding.id === original.bindingId &&
							binding.generation === original.bindingGeneration &&
							isDeepStrictEqual(binding, projected),
					);
				},
				consume: () => {},
			},
			bindings,
			consume,
			...recording,
			eligible: (record) => this.#available(record, branchOf(this.#ctx), checkedBranch),
			requestReconciliation: () => {
				this.requestReconciliation();
			},
		};
	}

	#bindings(branch: PiRegistryBranch): readonly BindingSnapshot[] {
		const bindings = new Map(
			this.#selection.selected?.projection.bindings.map((fact) => [fact.binding.id, fact.binding]),
		);
		for (let pass = 0; pass < this.#consumedBindings.size; pass += 1) {
			let advanced = false;
			for (const fact of this.#consumedBindings.values()) {
				if (!this.#available(fact, branch)) {
					continue;
				}
				const current = bindings.get(fact.binding.id);
				if (fact.expected === undefined ? current === undefined : isDeepStrictEqual(current, fact.expected)) {
					bindings.set(fact.binding.id, fact.binding);
					advanced = true;
				}
			}
			if (!advanced) {
				break;
			}
		}
		return structuredClone([...bindings.values()]);
	}

	async #project(
		branch: PiRegistryBranch,
		revision: number,
		scope: LockScope,
	): Promise<{ readonly branch: PiRegistryBranch; readonly projection: PiBranchBindingProjection } | undefined> {
		const projector = this.#projector;
		if (!projector) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const projection = await projector.project(branch, scope);
		if (this.#lifetime.signal.aborted || revision !== this.#selection.revision) {
			return undefined;
		}
		const current = branchOf(this.#ctx);
		const result = this.#selection.install(revision, branch, current, projection);
		if (result === "retry") {
			return this.#project(current, revision, scope);
		}
		return result === "ready" ? { branch: current, projection } : undefined;
	}

	#eligible(origin: CreateOrigin, branch: PiRegistryBranch, checked = this.#selection.selected?.branch): boolean {
		return (
			!this.#lifetime.signal.aborted &&
			!this.#navigation.changed(this.#ctx.sessionManager) &&
			this.#selection.admitted !== undefined &&
			branchExtends(this.#selection.admitted, branch) &&
			checked !== undefined &&
			branch.sessionId === checked.sessionId &&
			originActive(origin, branch) &&
			branchExtends(checked, branch) &&
			registryCurrent(checked, branch)
		);
	}

	#available(
		record: { readonly origin: CreateOrigin; readonly operation: OperationKey },
		branch: PiRegistryBranch,
		checked = this.#selection.selected?.branch,
	): boolean {
		if (!this.#eligible(record.origin, branch, checked)) {
			return false;
		}
		const key = operationKeyDigest(record.operation);
		const active = new Set(branch.entries.map((entry) => entry.id));
		return !this.#ctx.sessionManager.getEntries().some((entry) => {
			if (
				entry.type !== "custom" ||
				(entry.customType !== BINDING_MUTATION_REFERENCE_TYPE && entry.customType !== PUBLICATION_REFERENCE_TYPE) ||
				active.has(entry.id)
			) {
				return false;
			}
			const reference = readRegistryReference(entry.customType, entry.data);
			return operationKeyDigest(reference.operation) === key;
		});
	}

	async #diagnoseAppDataRemoval(error: Readonly<Error>): Promise<void> {
		void this.#diagnose(error);
		try {
			await this.#composition.appDataRemoval?.onDiagnostic?.();
		} catch {
			// The redacted sink is independent of typed diagnostics and result delivery.
		}
	}

	async #diagnose(error: Readonly<Error>): Promise<void> {
		try {
			await this.#onDiagnostic?.(error);
		} catch {
			// Diagnostic consumers cannot change a committed result or interrupt reconciliation.
		}
	}
}

/** Bind authoring admission and shutdown to the current Pi session. */
export function registerPiAuthoringLifecycle(
	pi: AuthoringPi,
	options: {
		readonly openStore: (ctx: PiRegistryContext) => Promise<StoreRoot>;
		readonly workspaceId: string | ((ctx: Readonly<Pick<ExtensionContext, "cwd">>) => string);
		readonly createOptions?: AuthoringOptions;
		readonly composition?: PiAuthoringComposition;
		readonly onDiagnostic?: (error: Readonly<Error>) => void | Promise<void>;
	},
): { readonly current: () => PiAuthoringRuntime | undefined } {
	let current: PiAuthoringRuntime | undefined = undefined;
	pi.on("session_start", (_event, ctx) => {
		if (current) {
			return current.rebuild();
		}
		const workspaceId = typeof options.workspaceId === "string" ? options.workspaceId : options.workspaceId(ctx);
		current = new PiAuthoringRuntime(
			pi,
			ctx,
			options.openStore(ctx),
			workspaceId,
			options.createOptions,
			options.onDiagnostic,
			options.composition,
		);
		return current.rebuild();
	});
	pi.on("session_before_tree", ({ preparation }) => {
		current?.prepareNavigation(preparation.oldLeafId, preparation.targetId);
	});
	pi.on("session_tree", () => current?.finishNavigation());
	pi.on("session_shutdown", () => current?.close());
	if (options.composition?.nativeReview !== undefined) {
		const pin = (): void => {
			current?.pinReviewFile();
		};
		pi.on("context", pin);
		pi.on("turn_start", pin);
	}
	const settle = (): void => {
		current?.pinReviewFile();
		current?.requestReconciliation();
	};
	pi.on("turn_end", settle);
	pi.on("agent_before_settle", settle);
	pi.on("agent_settled", settle);
	return { current: () => current };
}
