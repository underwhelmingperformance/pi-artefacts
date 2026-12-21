import { isDeepStrictEqual } from "node:util";

import type { ReadonlyDeep } from "type-fest";

import type { BindingSnapshot, OperationId } from "../api/types.ts";
import {
	appDataInspectionSelection,
	appDataOperationId,
	appDataOperationRequest,
} from "../domain/app-data-selection.ts";
import type { AppDataSelection } from "../domain/app-data-selection.ts";
import { AppDataConflictError, appDataDigest, parseAppDataGet } from "../domain/app-data.ts";
import type { AppDataGet, AppDataPage, AppDataRemovalOperation } from "../domain/app-data.ts";
import { validateInput } from "../domain/input-errors.ts";
import { sameReference } from "../domain/retained-reference.ts";
import type { AppDataGrantApprovalPresenter, AppDataGrantApprovalRequest } from "../server/app-data-grant-approval.ts";
import { AppDataAuthorityError, AppDataService } from "../service/app-data-service.ts";
import type { AppDataInspection, PageDataGrant } from "../service/app-data-service.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../service/authoring-service.ts";
import { AppDataBackups, backupDocuments } from "../storage/app-data-backup.ts";
import type { AppDataBackupIo, AppDataBackupReceipt } from "../storage/app-data-backup.ts";
import { AppDataRemovalUncertainError, AppDataStore } from "../storage/app-data-store.ts";
import type { AppDataRemovalResult, AppDataStoreOptions } from "../storage/app-data-store.ts";
import { AtomicFileError } from "../storage/atomic-errors.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import type { ManagedDirectoryIo } from "../storage/managed-descendants.ts";
import { PublicationNamespace } from "../storage/publication-namespace.ts";
import type { CommittedPredecessor, PublicationOperationLimits } from "../storage/publication-namespace.ts";
import {
	checkedSelectedPublishedReferenceEvidence,
	PublishedReferenceMissingError,
} from "../storage/retained-reference-metadata.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import { isOriginatingBinding } from "./active-branch-binding-projection.ts";
import { publicationDisplay } from "./artefact-title.ts";
import type { PublicationDisplay } from "./artefact-title.ts";
import { branchExtends } from "./branch-selection.ts";
import type { PiCommandOrigin } from "./branch-selection.ts";
import type { PiRegistryBranch, PiRegistryContext } from "./registry-append.ts";

export interface AppDataInspectionPresentation {
	readonly success: (inspection: AppDataInspection, title: string) => void;
	readonly failure: (error: unknown) => void;
}

export interface AppDataBackupPresentation {
	readonly isCurrentUi: () => boolean;
	readonly success: (
		receipt: AppDataBackupReceipt | undefined,
		title: string,
		admission: Pick<PiCommandOrigin, "signal" | "requireOrigin">,
	) => Promise<void>;
	readonly failure: (error: unknown) => void;
}

export type AppDataRemovalDecision = "approved" | "cancelled" | "expired";

export interface AppDataRemovalRequest {
	readonly display: PublicationDisplay & {
		readonly selection: AppDataSelection;
		readonly operationId: OperationId;
		readonly documentCount: number;
	};
	readonly signal: Readonly<AbortSignal>;
	readonly requireCurrent: () => void;
	readonly diagnose: (error: Readonly<Error>) => void;
	/** Call admit synchronously inside the display fence. Return only after that scope has drained. */
	readonly admitForm: (admit: () => void, signal: Readonly<AbortSignal>) => Promise<void>;
}

export interface AppDataRemovalPresentation {
	readonly isCurrentUi: () => boolean;
	/** Pi Cancel aborts with AppDataRemovalCancelledError. A failed selector aborts with its own error. */
	readonly cancellation?: Readonly<AbortSignal>;
	readonly reviewPrevious?: (previous: {
		readonly title: string;
		readonly removedAt: number;
		readonly documentCount: number;
		readonly canReview: boolean;
		readonly signal: Readonly<AbortSignal>;
	}) => Promise<boolean>;
	readonly confirm: (request: AppDataRemovalRequest) => Promise<AppDataRemovalDecision>;
	/** Dismiss and join the Pi selector, returning an independent rejection if it failed. */
	readonly drainTerminal?: () => Promise<Readonly<Error> | undefined>;
	readonly success: (outcome: AppDataRemovalResult | "missing" | "expired" | "not-removed", title: string) => void;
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

function isAppDataAuthorityDenial(error: unknown): boolean {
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
		if (stage === "delivery" && isAppDataAuthorityDenial(error)) {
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
					isAppDataAuthorityDenial(cause)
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
	| { readonly status: "missing" | "not-removed" }
	| { readonly status: "failed"; readonly error: Error };

export interface AppDataGrantPresentation {
	readonly isCurrentUi: () => boolean;
	readonly cancellation: Readonly<AbortSignal>;
	readonly confirm: AppDataGrantApprovalPresenter;
}

export type PageDataConfirmation = (
	selection: AppDataSelection,
	signal: Readonly<AbortSignal>,
	publication: PublicationDisplay,
) => Promise<boolean>;

interface AgentAppDataGrant {
	readonly publication: PublicationDisplay;
	readonly origin: PiRegistryBranch;
	readonly selection: AppDataSelection;
}

type AgentAppDataRead<Snapshot> = (
	service: Readonly<Pick<AppDataService, "get" | "list">>,
	signal: Readonly<AbortSignal>,
) => Promise<Snapshot>;

export interface PiPageDataOrigin extends PiCommandOrigin {
	readonly currentBranch: () => PiRegistryBranch;
}

interface AppDataCommandSelection {
	readonly selection: AppDataSelection;
	readonly root: StoreRoot;
	readonly namespace: PublicationNamespace;
	readonly binding: BindingSnapshot;
	readonly admission: PiCommandOrigin;
	readonly requireSelection: () => void;
	readonly requireUnadvanced: (advances: readonly CommittedPredecessor[]) => void;
}

export interface PiAppDataOptions {
	readonly appDataBackup?: AppDataBackupIo & { readonly newOperationId: () => OperationId };
	readonly appDataRemoval?: {
		readonly newOperationId: () => OperationId;
		readonly store?: AppDataStoreOptions;
		readonly onDiagnostic?: () => void | Promise<void>;
	};
	readonly appDataInspection?: {
		readonly directoryIo?: ManagedDirectoryIo;
	};
}

export interface PiAgentReadOrigin {
	readonly origin: PiRegistryBranch;
	readonly projector: PiCommandOrigin["projector"];
	readonly cancellation: Readonly<AbortSignal>;
	readonly requireRecipient: () => void;
	readonly requireRegistry: () => void;
}

interface PiAppDataHost {
	readonly root: Promise<StoreRoot>;
	readonly limits: PublicationOperationLimits;
	readonly admitCommand: (ctx: PiRegistryContext, isCurrentUi?: () => boolean) => PiCommandOrigin;
	readonly admitPage: (
		ctx: PiRegistryContext,
		granted: PiRegistryBranch,
		isCurrentUi: () => boolean,
		signal: Readonly<AbortSignal>,
	) => PiPageDataOrigin;
	readonly admitAgentRead: (
		ctx: PiRegistryContext,
		granted: PiRegistryBranch,
		toolSignal?: Readonly<AbortSignal>,
	) => PiAgentReadOrigin;
	readonly consumed: (binding: BindingSnapshot, origin: PiRegistryBranch) => boolean;
	readonly available: (advance: CommittedPredecessor, origin: PiRegistryBranch) => boolean;
	readonly diagnose: (error: Readonly<Error>) => Promise<void>;
}

export class PiAppData {
	readonly #host: PiAppDataHost;
	readonly #options: PiAppDataOptions;
	readonly #commands = new Set<Promise<void>>();
	readonly #pendingRemovals = new Map<string, AppDataRemovalOperation>();
	#grant: AgentAppDataGrant | undefined;

	constructor(host: PiAppDataHost, options: PiAppDataOptions) {
		this.#host = host;
		this.#options = options;
	}

	revoke(): void {
		this.#grant = undefined;
	}

	async drain(): Promise<void> {
		await Promise.all(this.#commands);
	}

	async #selectAppData(
		admission: PiCommandOrigin | PiPageDataOrigin,
		selection: AppDataSelection,
	): Promise<AppDataCommandSelection> {
		const { origin, projector, requireOrigin, signal } = admission;
		const { bindingId, expectedBindingGeneration, ref } = selection;
		const root = await this.#host.root;
		requireOrigin();
		const namespace = new PublicationNamespace(root, this.#host.limits);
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
		const requireSelection = (advances: readonly CommittedPredecessor[] = []): void => {
			requireOrigin();
			// A checkout can commit after a new conversation entry and before Pi records the binding change.
			const branch = "currentBranch" in admission ? admission.currentBranch() : origin;
			if (
				this.#host.consumed(binding, branch) ||
				advances.some((candidate) => this.#host.available(candidate, branch))
			) {
				throw new AppDataAuthorityError();
			}
		};
		return { selection, root, namespace, binding, admission, requireSelection, requireUnadvanced: requireSelection };
	}

	#withAppDataSelectedReference(
		checked: AppDataCommandSelection,
		use?: (scope: LockScope, title: string) => void | Promise<void>,
		options?: {
			readonly requireHead?: true;
			readonly onHeadAdvanced?: () => void;
			readonly signal?: Readonly<AbortSignal>;
			readonly onReleaseFailure?: (error: Readonly<Error>) => void;
		},
	): Promise<PublicationDisplay> {
		const { selection, root, namespace, binding, admission, requireUnadvanced } = checked;
		// Another binding can advance the head without advancing this selection. Check both under the writer fence.
		return root.run(
			(scope) =>
				namespace.withCommittedBindingAdvances(
					binding,
					scope,
					async (advances, fenceScope) => {
						requireUnadvanced(advances);
						const { head, version } = await checkedSelectedPublishedReferenceEvidence(
							root,
							selection.ref,
							fenceScope,
							this.#options.appDataInspection?.directoryIo,
						);
						if (options?.requireHead === true && !sameReference(head, selection.ref)) {
							if (options.onHeadAdvanced !== undefined) {
								requireUnadvanced(advances);
								options.onHeadAdvanced();
								return publicationDisplay(version);
							}
							throw new AppDataAuthorityError();
						}
						requireUnadvanced(advances);
						await use?.(fenceScope, version.title);
						return publicationDisplay(version);
					},
					admission.requireOrigin,
					options?.onReleaseFailure,
				),
			options?.signal ?? admission.signal,
		);
	}

	#withEnabledAppDataHead(checked: AppDataCommandSelection): Promise<void>;
	#withEnabledAppDataHead<Value>(
		checked: AppDataCommandSelection,
		use: (scope: LockScope, publication: PublicationDisplay) => Value | Promise<Value>,
	): Promise<Value>;
	#withEnabledAppDataHead<Value>(
		checked: AppDataCommandSelection,
		use?: (scope: LockScope, publication: PublicationDisplay) => Value | Promise<Value>,
	): Promise<Value | undefined> {
		const { root, namespace, binding, selection, admission, requireUnadvanced } = checked;
		return root.run(
			(scope) =>
				namespace.withCommittedBindingAdvances(
					binding,
					scope,
					async (advances, fenceScope) => {
						requireUnadvanced(advances);
						const { version, head } = await checkedSelectedPublishedReferenceEvidence(
							root,
							selection.ref,
							fenceScope,
							this.#options.appDataInspection?.directoryIo,
						);
						if (!sameReference(head, selection.ref) || version.appData !== true) {
							throw new AppDataAuthorityError();
						}
						requireUnadvanced(advances);
						return use?.(fenceScope, publicationDisplay(version));
					},
					admission.requireOrigin,
				),
			admission.signal,
		);
	}

	async #confirmAppDataGrant(
		checked: AppDataCommandSelection,
		publication: PublicationDisplay,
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
				await this.#withEnabledAppDataHead(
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
		const display = Object.freeze({ selection: checked.selection, ...publication });
		const [review] = await Promise.allSettled([
			Promise.try(() =>
				confirm(
					Object.freeze({
						display,
						signal,
						requireCurrent,
						admitForm,
						diagnose: (failure: Readonly<Error>) => {
							void this.#host.diagnose(failure);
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

	async #requestGrant(
		ctx: PiRegistryContext,
		input: unknown,
		isCurrentUi: () => boolean,
		cancellation: Readonly<AbortSignal>,
		confirm: (checked: AppDataCommandSelection, publication: PublicationDisplay) => Promise<boolean>,
	): Promise<(AppDataCommandSelection & { readonly publication: PublicationDisplay }) | undefined> {
		const origin = this.#host.admitCommand(ctx, isCurrentUi);
		const admission: PiCommandOrigin = {
			...origin,
			signal: AbortSignal.any([origin.signal, cancellation]),
			requireOrigin: () => {
				origin.requireOrigin();
				cancellation.throwIfAborted();
			},
		};
		admission.requireOrigin();
		const selection = appDataInspectionSelection(input);
		Object.freeze(selection.ref);
		Object.freeze(selection);
		const drained = Promise.withResolvers<void>();
		this.#commands.add(drained.promise);
		try {
			const checked = await this.#selectAppData(admission, selection);
			const publication = await this.#withEnabledAppDataHead(checked, (_scope, value) => value);
			checked.requireSelection();
			if (!(await confirm(checked, publication))) {
				return undefined;
			}
			checked.requireSelection();
			await this.#withEnabledAppDataHead(checked);
			return { ...checked, publication };
		} finally {
			this.#commands.delete(drained.promise);
			drained.resolve();
		}
	}

	async grantPageData(
		ctx: PiRegistryContext,
		input: unknown,
		isCurrentUi: () => boolean,
		confirm: PageDataConfirmation,
		lifetime: Readonly<AbortSignal>,
	): Promise<PageDataGrant> {
		const checked = await this.#requestGrant(
			ctx,
			input,
			isCurrentUi,
			lifetime,
			({ selection, admission }, publication) => confirm(selection, admission.signal, publication),
		);
		if (!checked) {
			throw new AppDataAuthorityError();
		}
		checked.requireSelection();
		return this.#pageGrant(checked.selection, lifetime, (signal) =>
			this.#host.admitPage(ctx, checked.admission.origin, isCurrentUi, signal),
		);
	}

	#pageService(checked: AppDataCommandSelection): AppDataService {
		const { selection, admission } = checked;
		const store = new AppDataStore(checked.root, {
			withMutationFence: (write) => this.#withEnabledAppDataHead(checked, write),
		});
		return new AppDataService(store, {
			admit: async (access) => {
				if (access === "read") {
					await this.#withEnabledAppDataHead(checked);
				}
				return {
					ref: selection.ref,
					bindingId: selection.bindingId,
					bindingGeneration: selection.expectedBindingGeneration,
					authority: appDataDigest(["pi-page-data-v1", admission.origin.sessionId]),
					recheck: () => {
						checked.requireSelection();
						return true;
					},
				};
			},
		});
	}

	#pageGrant(
		selection: AppDataSelection,
		lifetime: Readonly<AbortSignal>,
		admit: (signal: Readonly<AbortSignal>) => PiPageDataOrigin,
	): PageDataGrant {
		const revoked = new AbortController();
		const signal = AbortSignal.any([lifetime, revoked.signal]);
		const calls = new Set<Promise<void>>();
		const request = async <Result>(
			use: (service: AppDataService, signal: Readonly<AbortSignal>) => Promise<Result>,
			caller?: Readonly<AbortSignal>,
		): Promise<Result> => {
			if (signal.aborted) {
				throw new AppDataAuthorityError();
			}
			const cancellation = caller ? AbortSignal.any([signal, caller]) : signal;
			cancellation.throwIfAborted();
			const drained = Promise.withResolvers<void>();
			calls.add(drained.promise);
			this.#commands.add(drained.promise);
			try {
				const admission = admit(cancellation);
				admission.requireOrigin();
				const checked = await this.#selectAppData(admission, selection);
				const [result] = await Promise.allSettled([use(this.#pageService(checked), cancellation)]);
				if (result.status === "rejected" && !(result.reason instanceof AppDataConflictError)) {
					throw errorCause(result.reason);
				}
				await this.#withEnabledAppDataHead(checked);
				checked.requireSelection();
				if (result.status === "rejected") {
					throw errorCause(result.reason);
				}
				return result.value;
			} catch (error) {
				if (isAppDataAuthorityDenial(error) || (error instanceof AuthoringAdmissionError && !cancellation.aborted)) {
					revoked.abort();
				}
				throw error;
			} finally {
				this.#commands.delete(drained.promise);
				calls.delete(drained.promise);
				drained.resolve();
			}
		};
		return {
			signal,
			get: (input, caller) => request((service, active) => service.get(input, active), caller),
			list: (input, caller) => request((service, active) => service.list(input, active), caller),
			create: (input, caller) => request((service, active) => service.create(input, active), caller),
			update: (input, caller) => request((service, active) => service.update(input, active), caller),
			delete: (input, caller) => request((service, active) => service.delete(input, active), caller),
			close: async () => {
				revoked.abort();
				await Promise.all(calls);
			},
		};
	}

	async agentAccess(ctx: PiRegistryContext, origin: PiRegistryBranch) {
		const grant = this.#grant;
		if (!grant || !branchExtends(grant.origin, origin)) {
			return void 0;
		}
		let verified = false;
		// Revocation must not wait for a read that may still own the writer fence.
		if (ctx.isIdle()) {
			const drained = Promise.withResolvers<void>();
			this.#commands.add(drained.promise);
			try {
				const checked = await this.#selectAppData(this.#host.admitCommand(ctx), grant.selection);
				await this.#withEnabledAppDataHead(checked);
				checked.requireSelection();
				verified = true;
			} catch (error) {
				if (error instanceof AppDataAuthorityError && this.#grant === grant) {
					this.revoke();
					return void 0;
				}
			} finally {
				this.#commands.delete(drained.promise);
				drained.resolve();
			}
			if (this.#grant !== grant) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
		}
		return {
			verified,
			...grant.publication,
			version: grant.selection.ref.version,
			revoke: () => {
				if (this.#grant !== grant) {
					throw new AuthoringAdmissionError("stale_runtime");
				}
				this.revoke();
			},
		};
	}

	async grantAgentAppData(ctx: PiRegistryContext, input: unknown, present: AppDataGrantPresentation): Promise<boolean> {
		const previous = this.#grant;
		const checked = await this.#requestGrant(
			ctx,
			input,
			present.isCurrentUi,
			present.cancellation,
			(candidate, publication) => this.#confirmAppDataGrant(candidate, publication, present.confirm),
		);
		if (!checked) {
			return false;
		}
		checked.requireSelection();
		if (this.#grant !== previous) {
			throw new AppDataAuthorityError();
		}
		this.#grant = { origin: checked.admission.origin, selection: checked.selection, publication: checked.publication };
		return true;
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
		const grant = this.#grant;
		if (!grant || !isDeepStrictEqual(grant.selection, selection)) {
			throw new AppDataAuthorityError();
		}
		const {
			origin,
			projector,
			cancellation,
			requireRecipient: checkRecipient,
			requireRegistry,
		} = this.#host.admitAgentRead(ctx, grant.origin, toolSignal);
		const read = new AbortController();
		const abortRead = () => {
			// Storage scopes wrap non-Error reasons. Share one Error so cancellation checks can compare by identity.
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
			checkRecipient();
			if (signal.aborted) {
				guardFailure ??= new AuthoringCallCancelledError(errorCause(signal.reason));
				throw guardFailure;
			}
			if (this.#grant !== grant) {
				throw new AppDataAuthorityError();
			}
		};
		const requireOrigin = () => {
			requireRecipient();
			requireRegistry();
		};
		try {
			requireOrigin();
			const checked = await this.#selectAppData({ origin, projector, signal, requireOrigin }, selection);
			await this.#withEnabledAppDataHead(checked);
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
			await this.#withEnabledAppDataHead(checked);
			requireRecipient();
			if (snapshot instanceof AppDataConflictError) {
				throw snapshot;
			}
			return disclose(snapshot);
		} catch (error) {
			// Independent storage failures take precedence over cancellation.
			const reason: unknown = signal.reason;
			if (signal.aborted && isAgentAppDataCancellation(error, reason, guardFailure)) {
				throw guardFailure ?? new AuthoringCallCancelledError(errorCause(reason));
			}
			if (
				(error instanceof AppDataAuthorityError || error instanceof PublishedReferenceMissingError) &&
				this.#grant === grant
			) {
				this.#grant = undefined;
			}
			throw error;
		} finally {
			cancellation.removeEventListener("abort", abortRead);
		}
	}

	async inspectAppData(ctx: PiRegistryContext, input: unknown, present: AppDataInspectionPresentation): Promise<void> {
		const admission = this.#host.admitCommand(ctx);
		const { requireOrigin, signal } = admission;
		let presented = false;
		let readFailureDuringFinalScan: Error | undefined = undefined;
		try {
			requireOrigin();
			const selection = appDataInspectionSelection(input);
			const { bindingId, expectedBindingGeneration, ref } = selection;
			const checked = await this.#selectAppData(admission, selection);
			const { root, namespace, binding, requireSelection, requireUnadvanced } = checked;
			const { title } = await this.#withAppDataSelectedReference(checked);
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
			// A committed advance from this generation remains visible after the data lock is released.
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
							presented = true;
							if (inspection.status === "rejected") {
								present.failure(inspection.reason);
							} else {
								present.success(inspection.value, title);
							}
						},
						requireOrigin,
					),
				signal,
			);
		} catch (error) {
			if (presented) {
				void this.#host.diagnose(errorCause(error));
				return;
			}
			requireOrigin();
			try {
				present.failure(error);
			} finally {
				if (readFailureDuringFinalScan !== undefined) {
					void this.#host.diagnose(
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
		const admission = this.#host.admitCommand(ctx, present.isCurrentUi);
		const { requireOrigin, signal } = admission;
		let committed: AppDataBackupReceipt | undefined = undefined;
		let title = "";
		try {
			requireOrigin();
			const dependencies = this.#options.appDataBackup;
			if (dependencies === undefined) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			const { selection, operationId = dependencies.newOperationId() } = appDataOperationRequest(input);
			const checked = await this.#selectAppData(admission, selection);
			const { root, requireSelection } = checked;
			const backups = new AppDataBackups(root, dependencies);
			await this.#withAppDataSelectedReference(checked, async (scope, selectedTitle) => {
				title = selectedTitle;
				committed = await backups.replay(selection, operationId, scope, requireSelection);
			});
			if (committed === undefined) {
				const id = selection.ref.artefactId;
				const snapshot = await new AppDataStore(root).backupHeader(id, requireSelection, signal);
				await this.#withAppDataSelectedReference(checked, async (scope) => {
					committed = await backups.replay(selection, operationId, scope, requireSelection);
					if (committed !== undefined || snapshot === undefined) {
						return;
					}
					const header = {
						schemaVersion: 1 as const,
						storageId: root.identity.storageId,
						operationId,
						selection,
						...snapshot,
					};
					const database = root.publications(scope);
					const documents = backupDocuments(header, (request) => {
						scope.signal?.throwIfAborted();
						requireSelection();
						return database.appDataRead(id, request);
					});
					committed = await backups.publish({ ...header, documents }, scope, requireSelection);
				});
			}
		} catch (error) {
			if (committed === undefined) {
				requireOrigin();
				present.failure(error);
				return;
			}
			void this.#host.diagnose(errorCause(error));
		}
		// A release failure or cancellation after visibility does not undo the receipt.
		requireOrigin();
		await present.success(committed, title, admission);
	}

	async #confirmAppDataRemoval(
		checked: AppDataCommandSelection,
		operationId: OperationId,
		publication: PublicationDisplay & { readonly documentCount: number },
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
			const display = Object.freeze({ selection: checked.selection, operationId, ...publication });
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
		this.#commands.add(drained.promise);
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
				if (
					Error.isError(selectorFailure) &&
					!(terminalFailure === undefined && selectorFailure instanceof AppDataRemovalCancelledError) &&
					!reportedFailures.some((failure) => isAppDataRemovalRevocation(failure, selectorFailure, "work"))
				) {
					void this.#diagnoseAppDataRemoval(selectorFailure);
				}
			} finally {
				this.#commands.delete(drained.promise);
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
		const admission = this.#host.admitCommand(ctx, present.isCurrentUi);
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
		let pending: AppDataRemovalOperation | undefined = undefined;
		const diagnostics: Readonly<Error>[] = [];
		const recordDiagnostic = (failure: Readonly<Error>) => {
			diagnostics.push(failure);
		};
		try {
			requireOrigin();
			const dependencies = this.#options.appDataRemoval;
			if (dependencies === undefined) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			const { selection, operationId } = appDataOperationRequest(input);
			Object.freeze(selection.ref);
			Object.freeze(selection);
			const authority = appDataDigest(["app-data-removal-authority-v1", origin.sessionId, selection]);
			const earlier = this.#pendingRemovals.get(authority);
			pending = operationId === undefined || operationId === earlier?.operationId ? earlier : undefined;
			const selected = await this.#selectAppData(admission, selection);
			checked = selected;
			const { root, requireSelection } = selected;
			const { artefactId } = selection.ref;
			const store = new AppDataStore(root, dependencies.store);
			// Check the exact selection before reading, without waiting for the data lock under the writer fence.
			let receiptOnly = pending !== undefined && operationId === undefined;
			const onHeadAdvanced = () => {
				receiptOnly = true;
			};
			await this.#withAppDataSelectedReference(selected, undefined, {
				requireHead: true,
				onHeadAdvanced,
			});
			if (!pending && operationId === undefined && present.reviewPrevious) {
				const last = await store.lastRemoval(artefactId, authority, requireSelection, signal);
				if (last) {
					const { title } = await this.#withAppDataSelectedReference(selected, undefined, {
						requireHead: true,
						onHeadAdvanced,
					});
					requireSelection();
					const review = await present.reviewPrevious({
						title,
						removedAt: last.removedAt,
						documentCount: last.receipt.documentCount,
						canReview: !receiptOnly,
						signal,
					});
					if (!review || receiptOnly) {
						return;
					}
					requireSelection();
				}
			}
			if (receiptOnly && !pending && operationId === undefined) {
				throw new AppDataAuthorityError();
			}
			const operation = pending ?? {
				operationId: operationId ?? validateInput(() => appDataOperationId(dependencies.newOperationId())),
				authority,
			};
			const preview = await store.previewRemoval(
				artefactId,
				operation,
				requireSelection,
				signal,
				receiptOnly ? "receipt-only" : "preview",
			);
			if (receiptOnly && preview.status !== "replayed") {
				if (!pending || preview.status !== "missing") {
					throw new AppDataAuthorityError();
				}
				delivery.result = { status: "not-removed" };
			} else if (preview.status === "unconfirmed") {
				const publication = await this.#withAppDataSelectedReference(selected, undefined, { requireHead: true });
				const decision = await this.#confirmAppDataRemoval(
					selected,
					operation.operationId,
					{ ...publication, documentCount: preview.receipt.documentCount },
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
						present.success("expired", publication.title);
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
									pending = operation;
									this.#pendingRemovals.set(authority, operation);
								},
								releaseFailed: recordDiagnostic,
							});
						} catch (error) {
							const failure = errorCause(error);
							if (failure instanceof AppDataRemovalUncertainError) {
								this.#pendingRemovals.set(authority, operation);
							}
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
			// Receipts and unverified replacements describe a past operation even if the head has advanced.
			const committed = result.status === "removed" || result.status === "replayed";
			const uncertain = result.status === "failed" && result.error instanceof AppDataRemovalUncertainError;
			await this.#withAppDataSelectedReference(
				checked,
				(_scope, title) => {
					presented = true;
					if (committed) {
						present.success(result, title);
					} else if (result.status === "failed") {
						present.failure(result.error);
					} else {
						present.success(result.status, title);
					}
					if (pending && result.status !== "failed" && this.#pendingRemovals.get(pending.authority) === pending) {
						this.#pendingRemovals.delete(pending.authority);
					}
				},
				{
					...(committed || uncertain || result.status === "not-removed" ? {} : { requireHead: true }),
					onReleaseFailure: diagnose,
				},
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
			const denied = isAppDataAuthorityDenial(failure);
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

	async #diagnoseAppDataRemoval(error: Readonly<Error>): Promise<void> {
		void this.#host.diagnose(error);
		try {
			await this.#options.appDataRemoval?.onDiagnostic?.();
		} catch {
			// The redacted sink is independent of typed diagnostics and result delivery.
		}
	}
}
