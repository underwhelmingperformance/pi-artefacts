import { randomUUID } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";
import { isDeepStrictEqual } from "node:util";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import pMap from "p-map";
import type { ReadonlyDeep } from "type-fest";

import type {
	ArtefactSummary,
	BindingReceipt,
	BindingSnapshot,
	CallOptions,
	CheckInput,
	ToolCheckReport,
	OpenReceipt,
	OperationReceipt,
	Page,
	PublicationReceipt,
	PublishedContentUsage,
	ReadSnapshot,
	Scope,
	VersionInfo,
	VersionRef,
} from "../api/types.ts";
import type { AppDataGet, AppDataPage } from "../domain/app-data.ts";
import type { CreateOrigin } from "../domain/binding-create.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope } from "../domain/publication.ts";
import { referenceRef } from "../domain/retained-reference.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { bindingChange } from "../domain/stored-operation.ts";
import type { BindingChange } from "../domain/stored-operation.ts";
import { loadOfflineLibraries } from "../offline-libraries/catalogue.ts";
import type { PageDataGrant } from "../service/app-data-service.ts";
import {
	AuthoringAdmissionError,
	AuthoringCallCancelledError,
	AuthoringReadMissingError,
	AuthoringService,
} from "../service/authoring-service.ts";
import type { AuthoringContext, AuthoringOptions } from "../service/authoring-service.ts";
import { BindingOperationReads } from "../service/binding-operation-reads.ts";
import type { GalleryPage, GalleryQuery } from "../service/gallery-reads.ts";
import { PendingReconciliationScheduler } from "../service/pending-reconciliation-scheduler.ts";
import { PreviewChecks } from "../service/preview-checks.ts";
import type { PreviewCheckHost } from "../service/preview-checks.ts";
import { staticOpenInput, StaticPreviews } from "../service/static-previews.ts";
import type {
	OpenViewer,
	StaticPreviewDependencies,
	StaticViewerOpen,
	StaticViewerOpenMode,
} from "../service/static-previews.ts";
import { ActiveUses } from "../storage/active-uses.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { LibraryBundles } from "../storage/library-bundles.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../storage/publication-namespace.ts";
import type { CommittedPredecessor } from "../storage/publication-namespace.ts";
import { Publications } from "../storage/publications.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import { isOriginatingBinding, PiActiveBranchBindingProjection } from "./active-branch-binding-projection.ts";
import type { PiBranchBindingProjection } from "./active-branch-binding-projection.ts";
import { PiAppData } from "./app-data.ts";
import type {
	AppDataBackupPresentation,
	AppDataGrantPresentation,
	AppDataInspectionPresentation,
	AppDataRemovalPresentation,
	PageDataConfirmation,
	PiAgentReadOrigin,
	PiAppDataOptions,
	PiPageDataOrigin,
} from "./app-data.ts";
import { branchExtends, PiBranchSelection, registryCurrent } from "./branch-selection.ts";
import type { PiCommandOrigin } from "./branch-selection.ts";
import { admitCaptureCleanup } from "./capture-cleanup.ts";
import type { AdmittedCaptureCleanup, PublicationCleanupSource } from "./capture-cleanup.ts";
import { prepareClone } from "./clone-draft.ts";
import type { PrepareClone } from "./clone-draft.ts";
import { PiOperationRecording } from "./operation-recording.ts";
import { PiOperationRecovery } from "./operation-recovery.ts";
import { PiPrivateReview } from "./private-review-commands.ts";
import type { PiRegistryBranch, PiRegistryContext } from "./registry-append.ts";
import {
	BINDING_MUTATION_REFERENCE_TYPE,
	PUBLICATION_REFERENCE_TYPE,
	readRegistryReference,
} from "./registry-reference.ts";
import type { ReplyRequests } from "./reply-requests.ts";
import { boundedReviewBranch, ReviewSavedPointUnavailableError } from "./review-saved-points.ts";
import type { PiSavedPointIo } from "./saved-point-io.ts";
import { PiSessionStatus, publishedSelections } from "./session-status.ts";
import { PiTreeNavigation } from "./tree-navigation.ts";

export type GalleryLaunchResult = "opened" | "failed" | "unavailable";

export interface AdmittedGalleryLaunch {
	readonly launch: () => Promise<GalleryLaunchResult>;
	readonly accept: (result: GalleryLaunchResult) => void;
	/** Awaits the owned drain attempt; cleanup failures are reported by the listener owner. */
	readonly revoke: () => Promise<void>;
}

interface ViewerChoice {
	readonly requireOrigin: () => void;
}

interface BindingViewerChoice extends ViewerChoice {
	readonly selection: BindingSnapshot;
}

interface BindingOverview {
	readonly page: Page<BindingSnapshot>;
	readonly selections: readonly Pick<VersionInfo, "ref" | "title" | "versionDescription">[];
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
	readonly browse: (input: GalleryQuery, options?: CallOptions) => Promise<GalleryPage>;
	readonly list: (input: unknown, options?: unknown) => Promise<Page<ArtefactSummary>>;
	readonly versionTitle: (ref: unknown, options?: CallOptions) => Promise<string | undefined>;
	readonly versions: (input: unknown, options?: unknown) => Promise<Page<VersionInfo>>;
	readonly publishedContentUsage: (input: unknown, options?: unknown) => Promise<PublishedContentUsage>;
	readonly bindings: (options?: CallOptions) => Promise<readonly BindingSnapshot[]>;
	readonly operations: (options?: CallOptions) => Promise<readonly OperationReceipt[]>;
	readonly bindingOverview: (input: unknown, options?: CallOptions) => Promise<BindingOverview>;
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
	| "initialBindingChanges"
>;

export type PiAuthoringProjector = PiCommandOrigin["projector"];

export { AppDataRemovalAuthorityUnavailableError, AppDataRemovalCancelledError } from "./app-data.ts";
export type {
	AppDataBackupPresentation,
	AppDataGrantPresentation,
	AppDataInspectionPresentation,
	AppDataRemovalDecision,
	AppDataRemovalPresentation,
	AppDataRemovalRequest,
	PageDataConfirmation,
} from "./app-data.ts";

export interface PiAuthoringComposition extends PiAppDataOptions {
	readonly checks?: PreviewCheckHost;
	readonly staticPreview?: StaticPreviewDependencies;
	readonly nativeReview?: { readonly pointIo: PiSavedPointIo; readonly replies?: ReplyRequests };
	readonly createService?: (root: StoreRoot, options: AuthoringOptions) => PiAuthoringService;
	readonly createProjector?: (root: StoreRoot) => PiAuthoringProjector;
}

type AuthoringPi = Readonly<Pick<ExtensionAPI, "appendEntry" | "events" | "on" | "sendMessage">>;

type BindingAvailability = (record: Pick<BindingChange, "origin" | "operation">, checked?: PiRegistryBranch) => boolean;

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

function recordedOperations(branch: PiRegistryBranch): readonly OperationKey[] {
	return branch.entries.flatMap((entry) =>
		entry.type === "custom" &&
		(entry.customType === BINDING_MUTATION_REFERENCE_TYPE || entry.customType === PUBLICATION_REFERENCE_TYPE)
			? [readRegistryReference(entry.customType, entry.data).operation]
			: [],
	);
}

function originActive(origin: CreateOrigin, branch: PiRegistryBranch): boolean {
	return (
		origin.sessionId === branch.sessionId &&
		(origin.anchorEntryId === undefined || branch.entries.some((entry) => entry.id === origin.anchorEntryId))
	);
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
	readonly #status: PiSessionStatus;
	#service: PiAuthoringService | undefined;
	#projector: PiAuthoringProjector | undefined;
	#recovery: PiOperationRecovery | undefined;
	#closing: Promise<void> | undefined;
	#retryScheduled = false;
	readonly #previews: StaticPreviews;
	readonly #checks: PreviewChecks | undefined;
	readonly #review: PiPrivateReview | undefined;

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
		this.#status = new PiSessionStatus(
			pi.events,
			() => ctx.sessionManager.getSessionId(),
			() => this.#navigation.changed(ctx.sessionManager),
		);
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
				this.#review?.revokeStaleRecipients();
			},
			diagnose: (error) => this.#diagnose(error),
		});
		const commandHost = {
			root,
			limits: createOptions.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS,
			admitCommand: this.#nativeCommandOrigin.bind(this),
			consumed: this.#bindingConsumed.bind(this),
			available: (advance: CommittedPredecessor, origin: PiRegistryBranch) => this.#available(advance, origin, origin),
		};
		this.#appData = new PiAppData(
			{
				...commandHost,
				admitAgentRead: this.#agentOperationOrigin.bind(this),
				admitPage: this.#pageOperationOrigin.bind(this),
				diagnose: (error) => this.#diagnose(error),
			},
			composition,
		);
		if (composition.nativeReview !== undefined) {
			this.#review = new PiPrivateReview(this, {
				...commandHost,
				pi,
				ctx,
				lifetime: this.#lifetime.signal,
				workspaceId,
				...composition.nativeReview,
			});
		}
		this.#checks = composition.checks === undefined ? undefined : new PreviewChecks(composition.checks);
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
			composition.staticPreview?.now ?? (() => new Date()),
		);
	}

	pinReviewFile(): void {
		this.#review?.pin();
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

	rebuild(replace = false, clone?: PrepareClone): Promise<void> {
		this.pinReviewFile();
		if (replace) {
			this.#consumedBindings.clear();
			this.#revokeClients();
		}
		const branch = branchOf(this.#ctx);
		const revision = this.#selection.begin(replace, branch);
		this.#status.update([]);
		const commands = this.#uiCommands;
		this.#uiCommands = new AbortController();
		commands.abort();
		return this.#rebuild(branch, revision, clone);
	}

	async #rebuild(branch: PiRegistryBranch, revision: number, clone?: PrepareClone): Promise<void> {
		if (this.#review !== undefined) {
			await this.#review.drain();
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
		await this.#recovery.restore(branch, revision, clone);
	}

	async check(consumer: string, input: CheckInput, caller?: Readonly<AbortSignal>): Promise<ToolCheckReport> {
		const service = this.#service;
		const checks = this.#checks;
		if (!service || !checks) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const current = this.#context(
			consumer,
			AbortSignal.any([this.#lifetime.signal, this.#clients.signal]),
			undefined,
			caller,
		);
		current.requireAdmission();
		try {
			const result = await checks.run(
				input,
				async (signal, retain) => {
					const root = await this.#root;
					current.requireAdmission();
					const uses = new ActiveUses(root);
					const pin = uses.prepare(input.ref);
					const close = async () => {
						await root.run((scope) => uses.fenced(scope, (fence) => fence.release(pin)));
					};
					const { record } = await root.run(
						(scope) =>
							uses.fenced(scope, (fence) => {
								retain({ close });
								return fence.acquire(pin);
							}),
						signal,
					);
					const publication = await service.read(current, { target: { kind: "version", ref: record.ref } }, { signal });
					current.requireAdmission();
					return {
						publication,
						readLibraries: (id) => {
							if (id !== record.libraryBundleId) {
								throw new InputValidationError("Library bundle differs from the publication");
							}
							return root.run((scope) => new LibraryBundles(root).readExisting(id, scope), signal);
						},
					};
				},
				current.signal,
			);
			current.requireAdmission();
			return result;
		} catch (error) {
			if (
				current.signal.aborted &&
				(error === current.signal.reason ||
					(error instanceof LockCancelledError && error.wasCancelledBy(current.signal.reason)))
			) {
				current.requireAdmission();
			}
			throw error;
		}
	}

	connect(value: unknown): AuthoringClient {
		return this.#connect(value);
	}

	#connect(value: unknown, choice?: BindingViewerChoice | ViewerChoice): AuthoringClient {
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
		const followedSelection = async (opening: BindingSnapshot, request: Readonly<AbortSignal>) => {
			const current = context(request);
			current.requireAdmission();
			let selected = this.#selectedBinding(opening.id);
			if (selected === undefined) {
				const root = await this.#root;
				await root.run(current.bindings, current.signal);
				current.requireAdmission();
				selected = this.#selectedBinding(opening.id);
			}
			const ref = selected?.selectedVersion;
			if (!selected || !ref || ref.artefactId !== opening.artefactId) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return { selected, ref, current };
		};
		const browse = async (
			query: GalleryQuery,
			callerSignal?: Readonly<AbortSignal>,
			setResponseGuard?: (active: () => boolean) => void,
		) => {
			const current = context(callerSignal);
			current.requireAdmission();
			setResponseGuard?.(current.isBranchActive);
			const result = await service.readGallery(current, query);
			current.requireAdmission();
			return result;
		};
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
					...(choice === undefined || !("selection" in choice)
						? {}
						: { withTransfer: (opener, send) => this.#transferViewer(choice, opener, send) }),
					bindings: admitted.bindings,
					requireAdmission: () => {
						admitted.requireAdmission();
						choice?.requireOrigin();
					},
					openFollowing: (opening) => async (version, requestSignal) => {
						const requireOrigin = () => {
							if (!admitted.isBranchActive() || requestSignal.aborted) {
								throw new AuthoringAdmissionError("stale_runtime");
							}
						};
						requireOrigin();
						const { selected: selection, ref } = await followedSelection(opening, requestSignal);
						requireOrigin();
						if (ref.version !== version) {
							throw new AuthoringAdmissionError("stale_runtime");
						}
						const selected = { selection, requireOrigin };
						const client = this.#connect(consumerId, selected);
						const pending = client.admitPreview(
							{ target: { kind: "binding", bindingId: opening.id }, viewer: "static", launch: false },
							{ signal: requestSignal },
						);
						const { url } = await pending.receipt;
						return {
							deliver: (send) =>
								this.#transferViewer(selected, requestSignal, () => {
									pending.accept();
									return send(url);
								}),
							revoke: pending.revoke,
						};
					},
					follow: (opening, viewerSignal) => ({
						selectedVersion: async (requestSignal) => {
							const active = () => !viewerSignal.aborted && !requestSignal.aborted && admitted.isBranchActive();
							if (active() && !this.#selectedBinding(opening.id)) {
								await followedSelection(opening, AbortSignal.any([viewerSignal, requestSignal]));
							}
							return (): number | undefined => {
								if (!active()) {
									return undefined;
								}
								const ref = this.#selectedBinding(opening.id)?.selectedVersion;
								return ref?.artefactId === opening.artefactId ? ref.version : undefined;
							};
						},
						read: async (displayedVersion, setResponseGuard, requestSignal) => {
							if (!admitted.isBranchActive()) {
								throw new AuthoringAdmissionError("stale_runtime");
							}
							const { selected, ref, current } = await followedSelection(
								opening,
								AbortSignal.any([viewerSignal, requestSignal]),
							);
							const isCurrent = () =>
								!current.signal.aborted &&
								admitted.isBranchActive() &&
								current.isBranchActive() &&
								isDeepStrictEqual(this.#selectedBinding(opening.id), selected);
							setResponseGuard(isCurrent);
							const snapshot =
								ref.version === displayedVersion
									? undefined
									: await service.read(current, { target: { kind: "version", ref } });
							current.requireAdmission();
							return snapshot;
						},
					}),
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
					openGalleryVersion: (ref, requestSignal) =>
						requestPreview(
							{ target: { kind: "version", ref }, viewer: "static" },
							{ signal: requestSignal },
							"handoff",
						),
					readGallery: (query, setResponseGuard, viewerSignal) => browse(query, viewerSignal, setResponseGuard),
					requireSelection: (selected) => {
						const current = this.#selectedBinding(selected.id);
						if (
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
		const requestPreview = (openInput: unknown, options: unknown, mode: StaticViewerOpenMode): StaticViewerOpen => {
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
			if (choice === undefined || !("selection" in choice)) {
				return openPreview(input, admitted, dependencies, mode);
			}
			return openPreview(
				input,
				{
					...admitted,
					bindings: async (scope) => {
						const bindings = await service.bindings({ ...admitted, signal: scope.signal ?? admitted.signal });
						choice.requireOrigin();
						const current = bindings.find((binding) => binding.id === choice.selection.id);
						if (!isDeepStrictEqual(current, choice.selection)) {
							throw new AuthoringAdmissionError("stale_runtime");
						}
						return bindings;
					},
				},
				dependencies,
				mode,
			);
		};
		const admitGalleryLaunch: AuthoringClient["admitGalleryLaunch"] = (scope, options, isOriginActive) => {
			const input = staticOpenInput({ target: { kind: "gallery", scope }, viewer: "static", launch: true });
			const admitted = pendingGalleryLaunchContext(callOptionsSignal(options), isOriginActive);
			const { requireAdmission } = admitted;
			let owned: ReturnType<StaticPreviews["open"]> | false = false;
			return {
				launch: async () => {
					requireAdmission();
					if (dependencies?.prepareLaunch === undefined || dependencies.startGallery === undefined) {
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
			browse: (query, options) => browse(query, callOptionsSignal(options)),
			list: (input, options) =>
				service.list({ signal, sessionId: connected.sessionId, workspaceId: this.#workspaceId }, input, options),
			publishedContentUsage: (input, options) =>
				service.publishedContentUsage(
					{ signal, sessionId: connected.sessionId, workspaceId: this.#workspaceId },
					input,
					options,
				),
			versionTitle: async (target, options) => {
				const ref = referenceRef(target);
				const caller = callOptionsSignal(options);
				const active = caller === undefined ? signal : AbortSignal.any([signal, caller]);
				const root = await this.#root;
				const version = await root.run((scope) => root.publications(scope).version(ref), active);
				return version?.title;
			},
			versions: (input, options) => service.versions({ signal }, input, options),
			bindings: (options) => service.bindings(context(callOptionsSignal(options))),
			operations: (options) => service.operations(context(callOptionsSignal(options))),
			bindingOverview: async (input, options) => {
				const current = context(callOptionsSignal(options));
				const page = await service.bindingsPage({ ...current, recoveryClientId }, input);
				const refs = new Map(
					publishedSelections(page.items).map(({ ref }) => [`${ref.artefactId}:${ref.version}`, ref]),
				);
				if (refs.size === 0) {
					return { page, selections: [] };
				}
				const root = await this.#root;
				const [lookup] = await Promise.allSettled([
					root.run((scope) => {
						const publications = root.publications(scope);
						return pMap(
							refs.values(),
							async (ref) => {
								current.signal.throwIfAborted();
								try {
									const version = await publications.version(ref);
									return version === undefined
										? []
										: [{ ref, title: version.title, versionDescription: version.versionDescription }];
								} catch {
									return [];
								}
							},
							{ concurrency: 1 },
						);
					}, current.signal),
				]);
				current.requireAdmission();
				return { page, selections: lookup.status === "fulfilled" ? lookup.value.flat() : [] };
			},
			bindingsPage: (input, options) =>
				service.bindingsPage({ ...context(callOptionsSignal(options)), recoveryClientId }, input),
			operationsPage: (input, options) =>
				service.operationsPage(
					{
						...context(callOptionsSignal(options)),
						recoveryClientId,
						registrySnapshot: (storageId, caller) => this.#recording.snapshot(storageId, consumerId, caller, connected),
					},
					input,
				),
			operation: (id, options) => service.operation(context(callOptionsSignal(options)), id),
			reconcile: (id, options) => service.reconcile(context(callOptionsSignal(options)), id),
			dispose: () => {
				disposed.abort();
			},
		};
	}

	async #transferViewer(
		choice: BindingViewerChoice,
		signal: Readonly<AbortSignal>,
		send: () => Promise<void>,
	): Promise<void> {
		const root = await this.#root;
		const namespace = new PublicationNamespace(
			root,
			this.#createOptions.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS,
		);
		const { completion } = await root.run(
			(scope) =>
				namespace.withCommittedBindingAdvances(
					choice.selection,
					scope,
					(advances) => {
						choice.requireOrigin();
						const current = branchOf(this.#ctx);
						if (advances.some((advance) => this.#available(advance, current, current))) {
							throw new AuthoringAdmissionError("stale_runtime");
						}
						// Observe an early helper failure, but release the writer lock before waiting for exit.
						return { completion: Promise.allSettled([send()]) };
					},
					choice.requireOrigin,
				),
			signal,
		);
		const [handoff] = await completion;
		if (handoff.status === "rejected") {
			throw errorCause(handoff.reason);
		}
	}

	async admitAgentRevocation(ctx: PiRegistryContext & ReadonlyDeep<Pick<ExtensionContext, "mode" | "hasUI" | "ui">>) {
		const { ui } = ctx;
		const origin = branchOf(ctx);
		const signal = AbortSignal.any([this.#lifetime.signal, this.#clients.signal, this.#uiCommands.signal]);
		const requireOrigin = () => {
			if (
				signal.aborted ||
				ctx.mode !== "tui" ||
				!ctx.hasUI ||
				ctx.ui !== ui ||
				this.sessionTransitioning ||
				!branchExtends(origin, branchOf(ctx)) ||
				!branchExtends(origin, branchOf(this.#ctx))
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
		};
		requireOrigin();
		const access = await this.#appData.agentAccess(ctx, origin);
		requireOrigin();
		if (!access) {
			return void 0;
		}
		return {
			verified: access.verified,
			title: access.title,
			publishedAt: access.publishedAt,
			version: access.version,
			signal,
			requireOrigin,
			revoke: () => {
				requireOrigin();
				access.revoke();
			},
		};
	}

	admitViewerCommand(ctx: PiRegistryContext & ReadonlyDeep<Pick<ExtensionContext, "mode" | "hasUI" | "ui">>) {
		const { ui, signal: caller } = ctx;
		const host = this.#ctx.signal;
		const { requireOrigin, signal } = this.#nativeCommandOrigin(
			ctx,
			() => ctx.mode === "tui" && ctx.hasUI && ctx.ui === ui && ctx.signal === caller && this.#ctx.signal === host,
		);
		requireOrigin();
		const listPublished = async () => {
			const service = this.#service;
			if (service === undefined) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			const bindings = await service.bindings(this.#context("artefact-viewer-command", signal));
			requireOrigin();
			const order = new Map(branchOf(ctx).entries.map(({ id }, index) => [id, index]));
			const projected = this.#selection.selected?.projection.bindings ?? [];
			const recent = new Map(projected.map(({ entryId, binding }) => [binding.generation, order.get(entryId)]));
			const references = new Set(
				projected.filter((fact) => !isOriginatingBinding(fact)).map(({ binding }) => binding.id),
			);
			for (const { kind, binding } of this.#consumedBindings.values()) {
				if (kind === "attach" && binding.selectedVersion !== undefined) {
					references.add(binding.id);
				}
			}
			const counts = new Map<BindingSnapshot["artefactId"], number>();
			const numbers = new Map<BindingSnapshot["id"], number>();
			for (const { id, artefactId } of bindings) {
				if (!references.has(id)) {
					continue;
				}
				const number = (counts.get(artefactId) ?? 0) + 1;
				counts.set(artefactId, number);
				numbers.set(id, number);
			}
			const position = (binding: BindingSnapshot) => recent.get(binding.generation) ?? order.size;
			return publishedSelections(bindings)
				.map(({ binding, ref }) => {
					const reference: number | "original" | undefined = counts.has(binding.artefactId)
						? (numbers.get(binding.id) ?? "original")
						: undefined;
					return { binding, ref, reference };
				})
				.toSorted((left, right) => position(right.binding) - position(left.binding));
		};
		let snapshot: ReturnType<typeof listPublished> | undefined = void 0;
		return {
			signal,
			requireOrigin,
			published: async (offset: number, limit: number, filter?: "original") => {
				requireOrigin();
				snapshot ??= listPublished();
				const items = await snapshot;
				const published =
					filter === "original" ? items.filter(({ reference }) => typeof reference !== "number") : items;
				const root = await this.#root;
				return root.run(async (scope) => {
					requireOrigin();
					const entries = await pMap(
						published.slice(offset, offset + limit),
						async ({ binding, ref, reference }) => {
							requireOrigin();
							const version = await root.publications(scope).version(ref);
							if (version === undefined) {
								throw new AuthoringReadMissingError("selected-version");
							}
							return {
								binding,
								title: version.title,
								version: ref.version,
								createdAt: version.createdAt,
								reference,
							};
						},
						{ concurrency: 1 },
					);
					return { entries, more: offset + limit < published.length };
				}, signal);
			},
			open: (selection: BindingSnapshot | VersionRef): StaticViewerOpen | undefined => {
				requireOrigin();
				if (this.#composition.staticPreview?.prepareLaunch === undefined) {
					return void 0;
				}
				if ("version" in selection) {
					const client = this.#connect("artefact-viewer-command", { requireOrigin });
					return client.admitPreview(
						{ target: { kind: "version", ref: selection }, viewer: "static", launch: true },
						{ signal },
					);
				}
				const client = this.#connect("artefact-viewer-command", { selection, requireOrigin });
				return client.admitPreview(
					{ target: { kind: "binding", bindingId: selection.id }, viewer: "static", launch: true },
					{ signal },
				);
			},
			viewers: () => this.#previews.viewers(),
			close: (viewer: OpenViewer) => {
				requireOrigin();
				return this.#previews.close(viewer);
			},
		};
	}

	admitCaptureCleanup(
		ctx: PiRegistryContext & ReadonlyDeep<Pick<ExtensionContext, "mode" | "hasUI" | "ui">>,
		publication?: PublicationCleanupSource,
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
		return admitCaptureCleanup({
			root: this.#root,
			limits: this.#createOptions.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS,
			sessionId: origin.sessionId,
			publication,
			signal,
			requireOrigin,
		});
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

	#bindingConsumed(binding: BindingSnapshot, origin: PiRegistryBranch): boolean {
		for (const fact of this.#consumedBindings.values()) {
			if (isDeepStrictEqual(fact.expected, binding) && this.#available(fact, origin, origin)) {
				return true;
			}
		}
		return false;
	}

	answer(ctx: PiRegistryContext, operation: OperationKey, input: unknown, toolSignal?: Readonly<AbortSignal>) {
		if (!this.#review) {
			throw new ReviewSavedPointUnavailableError();
		}
		const active = this.#agentOperationOrigin(ctx, boundedReviewBranch(ctx), toolSignal);
		return this.#review.answer(
			{
				origin: active.origin,
				projector: active.projector,
				signal: active.cancellation,
				requireOrigin: () => {
					active.cancellation.throwIfAborted();
					active.requireRecipient();
					active.requireRegistry();
				},
			},
			operation,
			input,
		);
	}

	#agentOperationOrigin(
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

	#pageOperationOrigin(
		ctx: PiRegistryContext,
		granted: PiRegistryBranch,
		isCurrentUi: () => boolean,
		signal: Readonly<AbortSignal>,
	): PiPageDataOrigin {
		const projector = this.#projector;
		if (signal.aborted || !this.#selection.ready || projector === undefined) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const origin = branchOf(ctx);
		const requireOrigin = () => {
			if (signal.aborted || !this.#selection.ready || this.sessionTransitioning || !isCurrentUi()) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			const current = branchOf(ctx);
			const branch = branchOf(this.#ctx);
			if (
				!branchExtends(granted, origin) ||
				!branchExtends(origin, current) ||
				!branchExtends(current, branch) ||
				current.leafId !== branch.leafId ||
				!this.#selection.isCompatible(branch)
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
		};
		return { origin, projector, signal, requireOrigin, currentBranch: () => branchOf(this.#ctx) };
	}

	grantPageData(
		ctx: PiRegistryContext,
		input: unknown,
		isCurrentUi: () => boolean,
		confirm: PageDataConfirmation,
		signal: Readonly<AbortSignal>,
	): Promise<PageDataGrant> {
		const lifetime = AbortSignal.any([this.#lifetime.signal, this.#clients.signal, signal]);
		return this.#appData.grantPageData(ctx, input, isCurrentUi, confirm, lifetime);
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
		this.#status.dispose();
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
			this.#retryClose(25);
			throw error;
		}
	}

	get #awaitingRetry(): boolean {
		return this.#previews.awaitingRetry || this.#checks?.awaitingRetry === true;
	}

	#retryClose(delay: number): void {
		if (this.#retryScheduled || !this.#awaitingRetry) {
			return;
		}
		this.#retryScheduled = true;
		const schedule = this.#composition.staticPreview?.scheduleCloseRetry ?? scheduleCloseRetry;
		schedule(async () => {
			this.#retryScheduled = false;
			try {
				await this.close();
			} catch (error) {
				if (!this.#awaitingRetry) {
					await this.#diagnose(errorCause(error));
					return;
				}
				this.#retryClose(Math.min(1000, delay * 2));
			}
		}, delay);
	}

	async #drain(): Promise<void> {
		const failures: Error[] = [];
		try {
			await Promise.all([this.#appData.drain(), this.#review?.drain()]);
			await this.#recovery?.drain();
			const root = await this.#root;
			const [viewers, checks] = await Promise.allSettled([this.#previews.drain(), this.#checks?.drain()]);
			if (checks.status === "rejected") {
				failures.push(errorCause(checks.reason));
			}
			if (viewers.status === "rejected") {
				failures.push(errorCause(viewers.reason));
			}
			// After listener shutdown, a failed pin removal needs a free lease before another runtime can reap the pin.
			if (!this.#awaitingRetry) {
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
					if (expected !== undefined && this.#review?.revokeBinding(expected) === true) {
						lookup = undefined;
					}
					if (binding.selectedVersion !== undefined) {
						this.#status.update(this.#mergedBindings(available));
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
			bindingsResolved: (resolved) => {
				this.#status.update(resolved);
			},
			consume,
			recordedOperations: () => recordedOperations(checkedBranch),
			...recording,
			eligible: (record) => this.#available(record, branchOf(this.#ctx), checkedBranch),
			requestReconciliation: () => {
				this.requestReconciliation();
			},
		};
	}

	#selectedBinding(id: BindingSnapshot["id"]): BindingSnapshot | undefined {
		const branch = branchOf(this.#ctx);
		const { ready, selected } = this.#selection;
		if (
			!ready ||
			selected === undefined ||
			!this.#selection.isCompatible(branch) ||
			!registryCurrent(selected.branch, branch)
		) {
			return undefined;
		}
		return structuredClone(this.#mergedBindings(this.#availability(branch)).find((binding) => binding.id === id));
	}

	#bindings(branch: PiRegistryBranch): readonly BindingSnapshot[] {
		return structuredClone(this.#mergedBindings(this.#availability(branch)));
	}

	#mergedBindings(available: BindingAvailability): readonly BindingSnapshot[] {
		const bindings = new Map(
			this.#selection.selected?.projection.bindings.map((fact) => [fact.binding.id, fact.binding]),
		);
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
		return [...bindings.values()];
	}

	async #project(
		branch: PiRegistryBranch,
		revision: number,
		scope: LockScope,
	): Promise<{ readonly branch: PiRegistryBranch; readonly projection: PiBranchBindingProjection } | undefined> {
		const projector = this.#projector;
		const service = this.#service;
		if (!projector || !service) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const projection = await projector.project(branch, scope);
		if (this.#lifetime.signal.aborted || revision !== this.#selection.revision) {
			return undefined;
		}
		let changes: readonly BindingChange[] | undefined = void 0;
		if (!this.#selection.ready) {
			try {
				changes = await service.initialBindingChanges(scope, branch.sessionId, recordedOperations(branch));
			} catch (error) {
				if (!this.#lifetime.signal.aborted && revision === this.#selection.revision) {
					void this.#diagnose(errorCause(error));
				}
			}
		}
		if (this.#lifetime.signal.aborted || revision !== this.#selection.revision) {
			return undefined;
		}
		const current = branchOf(this.#ctx);
		const result = this.#selection.install(revision, branch, current, projection);
		if (result === "retry") {
			return this.#project(current, revision, scope);
		}
		if (result !== "ready") {
			return undefined;
		}
		if (changes !== undefined) {
			const available = this.#availability(current);
			for (const change of changes) {
				if (available(change)) {
					this.#consumedBindings.set(change.binding.generation, change);
				}
			}
			this.#status.update(this.#mergedBindings(available));
		}
		return { branch: current, projection };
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
		const manager = this.#ctx.sessionManager;
		if (
			manager instanceof SessionManager &&
			manager.getSessionId() === branch.sessionId &&
			manager.getLeafEntry() === branch.entries.at(-1) &&
			manager.getEntryCount() === branch.entries.length
		) {
			return;
		}
		const active = new Set(branch.entries.map((entry) => entry.id));
		for (const entry of manager.getEntries()) {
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
		readonly readCloneParent?: (path: string) => Promise<string>;
		readonly composition?: PiAuthoringComposition;
		readonly onDiagnostic?: (error: Readonly<Error>) => void | Promise<void>;
	},
): { readonly current: () => PiAuthoringRuntime | undefined } {
	let current: PiAuthoringRuntime | undefined = undefined;
	pi.on("session_start", (event, ctx) => {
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
		return current.rebuild(false, prepareClone(event, ctx, options.readCloneParent, options.createOptions?.drafts));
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
