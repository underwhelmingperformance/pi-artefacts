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
import type { AppDataGet, AppDataPage } from "../domain/app-data.ts";
import type { CreateOrigin } from "../domain/binding-create.ts";
import type { CaptureCleanupPlan } from "../domain/capture-cleanup.ts";
import { exactReviewSelection } from "../domain/exact-review-draft.ts";
import type { ExactReviewDraftSelection } from "../domain/exact-review-draft.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope } from "../domain/publication.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import { operationKeyDigest, parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { bindingChange } from "../domain/stored-operation.ts";
import type { BindingChange } from "../domain/stored-operation.ts";
import { loadOfflineLibraries } from "../offline-libraries/catalogue.ts";
import {
	AuthoringAdmissionError,
	AuthoringCallCancelledError,
	AuthoringService,
} from "../service/authoring-service.ts";
import type { AuthoringContext, AuthoringOptions } from "../service/authoring-service.ts";
import { BindingOperationReads } from "../service/binding-operation-reads.ts";
import { PendingReconciliationScheduler } from "../service/pending-reconciliation-scheduler.ts";
import { staticOpenInput, StaticPreviews } from "../service/static-previews.ts";
import type {
	OpenViewer,
	StaticPreviewDependencies,
	StaticViewerOpen,
	StaticViewerOpenMode,
} from "../service/static-previews.ts";
import { CaptureCleanup, CaptureCleanupConflictError } from "../storage/capture-cleanup.ts";
import type { CaptureCleanupOutcome } from "../storage/capture-cleanup.ts";
import { errorCause } from "../storage/errors.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../storage/publication-namespace.ts";
import { Publications } from "../storage/publications.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import { PiActiveBranchBindingProjection } from "./active-branch-binding-projection.ts";
import type { PiBranchBindingProjection } from "./active-branch-binding-projection.ts";
import { PiAppData } from "./app-data.ts";
import type {
	AppDataBackupPresentation,
	AppDataGrantPresentation,
	AppDataInspectionPresentation,
	AppDataRemovalPresentation,
	PiAgentReadOrigin,
	PiAppDataOptions,
} from "./app-data.ts";
import { UNPUBLISHED_INHERITANCE_CONSUMER } from "./binding-inheritance.ts";
import { branchExtends, PiBranchSelection, registryCurrent } from "./branch-selection.ts";
import type { PiCommandOrigin } from "./branch-selection.ts";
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
	readonly admitPreview: (input: unknown, options?: CallOptions) => StaticViewerOpen;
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

export type PiAuthoringProjector = PiCommandOrigin["projector"];

export interface AdmittedCaptureCleanup {
	readonly signal: AbortSignal;
	readonly requireOrigin: () => void;
	readonly run: (
		copyOperationId: OperationId,
		confirm: (plan: CaptureCleanupPlan) => Promise<string | false>,
	) => Promise<CaptureCleanupOutcome | undefined>;
}

export { AppDataRemovalAuthorityUnavailableError, AppDataRemovalCancelledError } from "./app-data.ts";
export type {
	AppDataBackupPresentation,
	AppDataGrantPresentation,
	AppDataInspectionPresentation,
	AppDataRemovalDecision,
	AppDataRemovalPresentation,
	AppDataRemovalRequest,
} from "./app-data.ts";

export interface PiAuthoringComposition extends PiAppDataOptions {
	readonly staticPreview?: StaticPreviewDependencies;
	readonly nativeReview?: { readonly pointIo: PiSavedPointIo };
	readonly createService?: (root: StoreRoot, options: AuthoringOptions) => PiAuthoringService;
	readonly createProjector?: (root: StoreRoot) => PiAuthoringProjector;
}

type AuthoringPi = Readonly<Pick<ExtensionAPI, "appendEntry" | "on">>;

type BindingAvailability = (record: Pick<BindingChange, "origin" | "operation">, checked?: PiRegistryBranch) => boolean;

interface ActivePrivateReview {
	readonly selection: ExactReviewDraftSelection;
	readonly isCurrent: () => boolean;
	readonly controller: AbortController;
}

function scheduleCloseRetry(retry: () => Promise<void>, milliseconds: number): void {
	setTimeout(() => {
		void retry();
	}, milliseconds).unref();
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
	readonly #consumedBindings = new Map<string, BindingChange>();
	readonly #onDiagnostic: ((error: Readonly<Error>) => void | Promise<void>) | undefined;
	readonly #navigation = new PiTreeNavigation();
	#clients = new AbortController();
	#uiCommands = new AbortController();
	readonly #appData: PiAppData;
	readonly #selection = new PiBranchSelection();
	#service: PiAuthoringService | undefined;
	#projector: PiAuthoringProjector | undefined;
	#recovery: PiOperationRecovery | undefined;
	#closing: Promise<void> | undefined;
	#retryScheduled = false;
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
		this.#appData = new PiAppData(
			{
				root,
				limits: createOptions.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS,
				admitCommand: this.#nativeCommandOrigin.bind(this),
				admitAgentRead: this.#agentReadOrigin.bind(this),
				consumed: this.#bindingConsumed.bind(this),
				available: (advance, origin) => this.#available(advance, origin, origin),
				diagnose: (error) => this.#diagnose(error),
			},
			composition,
		);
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
		this.#appData.revoke();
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
					readGallery: async (query, setResponseGuard, viewerSignal) => {
						// Each navigation has its own run admission, bounded by the original client and branch.
						const current = context(viewerSignal);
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
		const requestPreview = (openInput: unknown, options: unknown, mode: StaticViewerOpenMode) => {
			const input = staticOpenInput(openInput);
			if (mode === "handoff" && input.target.kind === "gallery") {
				throw new InputValidationError("Use admitGalleryLaunch to open a gallery");
			}
			// Capture branch admission before any asynchronous binding lookup or listener startup.
			const callerSignal = callOptionsSignal(options);
			const admitted =
				input.target.kind === "gallery" && input.launch
					? pendingGalleryLaunchContext(callerSignal)
					: context(callerSignal);
			if (dependencies === undefined) {
				throw new InputValidationError("Static viewing is unavailable in this host");
			}
			return openPreview(input, admitted, dependencies, mode);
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
			open: (input, options) => requestPreview(input, options, "open").receipt,
			admitPreview: (input, options) => requestPreview(input, options, "handoff"),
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

	admitViewerClose(ctx: PiRegistryContext & ReadonlyDeep<Pick<ExtensionContext, "mode" | "hasUI" | "ui">>) {
		const { ui, signal: caller } = ctx;
		const host = this.#ctx.signal;
		const { requireOrigin, signal } = this.#nativeCommandOrigin(
			ctx,
			() => ctx.mode === "tui" && ctx.hasUI && ctx.ui === ui && ctx.signal === caller && this.#ctx.signal === host,
		);
		requireOrigin();
		return {
			signal,
			requireOrigin,
			viewers: () => this.#previews.viewers(),
			close: (viewer: OpenViewer) => {
				requireOrigin();
				return this.#previews.close(viewer);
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
				const { operationLimits } = this.#createOptions;
				const cleanup = new CaptureCleanup(root, operationLimits === undefined ? {} : { operationLimits });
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
	): PiCommandOrigin {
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
			if (this.#bindingConsumed(binding, origin)) {
				throw new ReviewConflictError("binding");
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
		);
	}

	#bindingConsumed(binding: BindingSnapshot, origin: PiRegistryBranch): boolean {
		for (const fact of this.#consumedBindings.values()) {
			if (isDeepStrictEqual(fact.expected, binding) && this.#available(fact, origin, origin)) {
				return true;
			}
		}
		return false;
	}

	#agentReadOrigin(
		ctx: PiRegistryContext,
		granted: PiRegistryBranch,
		toolSignal?: Readonly<AbortSignal>,
	): PiAgentReadOrigin {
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
				!branchExtends(granted, origin) ||
				!branchExtends(origin, branchOf(ctx)) ||
				!branchExtends(origin, branchOf(this.#ctx))
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
		};
		const requireRegistry = () => {
			const current = branchOf(this.#ctx);
			if (!this.#selection.isCompatible(current) || !registryCurrent(origin, current)) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
		};
		return { origin, projector, cancellation, requireRecipient, requireRegistry };
	}

	grantAgentAppData(ctx: PiRegistryContext, input: unknown, present: AppDataGrantPresentation): Promise<boolean> {
		return this.#appData.grantAgentAppData(ctx, input, present);
	}

	getAgentAppData<Result>(
		ctx: PiRegistryContext,
		selected: unknown,
		input: unknown,
		disclose: (snapshot: AppDataGet) => Result,
		toolSignal?: Readonly<AbortSignal>,
	): Promise<Result> {
		return this.#appData.getAgentAppData(ctx, selected, input, disclose, toolSignal);
	}

	listAgentAppData<Result>(
		ctx: PiRegistryContext,
		selected: unknown,
		input: unknown,
		disclose: (page: AppDataPage) => Result,
		toolSignal?: Readonly<AbortSignal>,
	): Promise<Result> {
		return this.#appData.listAgentAppData(ctx, selected, input, disclose, toolSignal);
	}

	inspectAppData(ctx: PiRegistryContext, input: unknown, present: AppDataInspectionPresentation): Promise<void> {
		return this.#appData.inspectAppData(ctx, input, present);
	}

	backupAppData(ctx: PiRegistryContext, input: unknown, present: AppDataBackupPresentation): Promise<void> {
		return this.#appData.backupAppData(ctx, input, present);
	}

	removeAppData(ctx: PiRegistryContext, input: unknown, present: AppDataRemovalPresentation): Promise<void> {
		return this.#appData.removeAppData(ctx, input, present);
	}

	requestReconciliation(): void {
		this.#recovery?.request();
	}

	/** Revoke synchronously and drain before lease release; call again to retry failed drainage. */
	close(): Promise<void> {
		this.#appData.revoke();
		this.#lifetime.abort();
		this.#clients.abort();
		this.#recovery?.dispose();
		this.#closing ??= this.#drain();
		return this.#closing;
	}

	async shutdown(): Promise<void> {
		try {
			await this.close();
		} catch (error) {
			// Pi discards this session even when the shutdown handler rejects.
			this.#retryViewerClose(25);
			throw error;
		}
	}

	#retryViewerClose(delay: number): void {
		if (this.#retryScheduled || !this.#previews.awaitingRetry) {
			return;
		}
		this.#retryScheduled = true;
		const schedule = this.#composition.staticPreview?.scheduleCloseRetry ?? scheduleCloseRetry;
		schedule(async () => {
			this.#retryScheduled = false;
			try {
				await this.close();
			} catch (error) {
				if (!this.#previews.awaitingRetry) {
					await this.#diagnose(errorCause(error));
					return;
				}
				this.#retryViewerClose(Math.min(1000, delay * 2));
			}
		}, delay);
	}

	async #drain(): Promise<void> {
		const failures: Error[] = [];
		try {
			await Promise.all([this.#appData.drain(), ...this.#reviewCommands.keys()]);
			await this.#recovery?.drain();
			const root = await this.#root;
			const [viewers] = await Promise.allSettled([this.#previews.drain()]);
			if (viewers.status === "rejected") {
				failures.push(errorCause(viewers.reason));
			}
			// After listener shutdown, a failed pin removal needs a free lease before another runtime can reap the pin.
			if (!this.#previews.awaitingRetry) {
				await root.close();
			}
		} catch (error) {
			failures.push(errorCause(error));
		}
		if (failures.length > 0) {
			this.#closing = undefined;
			throw new AggregateError(failures, "Authoring runtime drainage failed", { cause: failures[0] });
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
		const bindingMerge = (): Pick<AuthoringContext, "eligible" | "consume"> => {
			let lookup: BindingAvailability | undefined = undefined;
			const available: BindingAvailability = (change, checked) => {
				lookup ??= this.#availability(branchOf(this.#ctx));
				return lookup(change, checked);
			};
			return {
				eligible: (change) => available(change, checkedBranch),
				consume: (change) => {
					if (!validate(change.origin) || !available(change)) {
						return;
					}
					const { expected, binding } = change;
					this.#consumedBindings.set(binding.generation, structuredClone(change));
					for (const review of this.#reviewCommands.values()) {
						if (
							review.selection.bindingId === expected?.id &&
							review.selection.expectedBindingGeneration === expected.generation
						) {
							review.controller.abort(new ReviewConflictError("binding"));
							lookup = undefined;
						}
					}
				},
			};
		};
		const consume = (change: BindingChange): void => {
			bindingMerge().consume(change);
		};
		return {
			branchRevision: () => this.#selection.revision,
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
				consume: (record) => {
					if (record.state === "committed") {
						consume(bindingChange(record));
					}
				},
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
			bindingMerge,
			consume,
			recordedOperations: () =>
				checkedBranch.entries.flatMap((entry) =>
					entry.type === "custom" &&
					(entry.customType === BINDING_MUTATION_REFERENCE_TYPE || entry.customType === PUBLICATION_REFERENCE_TYPE)
						? [readRegistryReference(entry.customType, entry.data).operation]
						: [],
				),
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
		const available = this.#availability(branch);
		for (let pass = 0; pass < this.#consumedBindings.size; pass += 1) {
			let advanced = false;
			for (const fact of this.#consumedBindings.values()) {
				const current = bindings.get(fact.binding.id);
				if (isDeepStrictEqual(current, fact.expected) && available(fact)) {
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
		return this.#availability(branch)(record, checked);
	}

	#availability(branch: PiRegistryBranch): BindingAvailability {
		const pending = this.#inactiveOperations(branch);
		const inactive = new Set<string>();
		return (record, checked) => {
			if (!this.#eligible(record.origin, branch, checked)) {
				return false;
			}
			const key = operationKeyDigest(record.operation);
			while (!inactive.has(key)) {
				const next = pending.next();
				if (next.done === true) {
					return true;
				}
				inactive.add(next.value);
			}
			return false;
		};
	}

	*#inactiveOperations(branch: PiRegistryBranch) {
		const active = new Set(branch.entries.map((entry) => entry.id));
		for (const entry of this.#ctx.sessionManager.getEntries()) {
			if (
				entry.type !== "custom" ||
				(entry.customType !== BINDING_MUTATION_REFERENCE_TYPE && entry.customType !== PUBLICATION_REFERENCE_TYPE) ||
				active.has(entry.id)
			) {
				continue;
			}
			const reference = readRegistryReference(entry.customType, entry.data);
			yield operationKeyDigest(reference.operation);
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
	pi.on("session_shutdown", () => current?.shutdown());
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
