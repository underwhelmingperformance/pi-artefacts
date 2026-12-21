import pMap from "p-map";

import type { CreateOrigin } from "../domain/binding-create.ts";
import { DraftAlreadyPublishedError } from "../domain/copy-attachment.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { AuthoringAdmissionError } from "../service/authoring-service.ts";
import type { AuthoringContext, AuthoringService } from "../service/authoring-service.ts";
import type {
	PendingReconciliationScheduler,
	PendingReconciliationSchedulerOptions,
} from "../service/pending-reconciliation-scheduler.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { PublicationOperationMissingError } from "../storage/publication-namespace.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import {
	draftInheritanceRequest,
	inheritanceConsumer,
	inheritanceOperation,
	sourceAdopted,
} from "./binding-inheritance.ts";
import { branchExtends } from "./branch-selection.ts";
import type { PiBranchSelection } from "./branch-selection.ts";
import type { PiRegistryBranch } from "./registry-append.ts";

type RecoveryScheduler = Pick<PendingReconciliationScheduler, "request" | "dispose" | "drain">;

interface RecoveryHost {
	readonly createScheduler: (options: PendingReconciliationSchedulerOptions) => RecoveryScheduler;
	readonly lifetime: Readonly<AbortSignal>;
	readonly root: StoreRoot;
	readonly service: Pick<AuthoringService, "operation" | "attachDraft" | "attach" | "reconcilePending">;
	readonly selection: Pick<PiBranchSelection, "revision" | "selected" | "ready" | "isCompatible">;
	readonly transitioning: () => boolean;
	readonly branch: () => PiRegistryBranch;
	readonly clientSignal: () => Readonly<AbortSignal>;
	readonly project: (
		branch: PiRegistryBranch,
		revision: number,
		scope: LockScope,
	) => Promise<PiBranchSelection["selected"]>;
	readonly context: (consumerId: string, signal: Readonly<AbortSignal>, branch?: PiRegistryBranch) => AuthoringContext;
	readonly available: (record: { readonly origin: CreateOrigin; readonly operation: OperationKey }) => boolean;
	readonly diagnose: (error: Readonly<Error>) => Promise<void>;
}

export class PiOperationRecovery {
	readonly #host: RecoveryHost;
	readonly #scheduler: RecoveryScheduler;
	readonly #skippedDrafts = new Set<OperationKey["operationId"]>();

	constructor(host: RecoveryHost) {
		this.#host = host;
		this.#scheduler = host.createScheduler({
			signal: host.lifetime,
			pass: () => this.#retry(),
			onError: host.diagnose,
		});
	}

	request(): void {
		this.#scheduler.request();
	}

	dispose(): void {
		this.#scheduler.dispose();
	}

	drain(): Promise<void> {
		return this.#scheduler.drain();
	}

	async restore(branch: PiRegistryBranch, revision: number): Promise<void> {
		this.#skippedDrafts.clear();
		const selected = await this.#project(branch, revision);
		try {
			if (selected !== undefined) {
				await this.#inheritBindings(selected.branch, revision, "immediate");
			}
		} finally {
			this.request();
		}
	}

	#project(branch: PiRegistryBranch, revision: number): Promise<PiBranchSelection["selected"]> {
		const { root, project, lifetime } = this.#host;
		return root.run((scope) => project(branch, revision, scope), lifetime);
	}

	async #inheritBindings(
		branch: PiRegistryBranch,
		revision: number,
		recording: "immediate" | "deferred",
	): Promise<boolean> {
		if (this.#host.transitioning()) {
			return true;
		}
		const { root, service } = this.#host;
		const sources = this.#host.selection.selected?.projection.inheritedSources ?? [];
		const retries = await pMap(
			sources,
			async (source) => {
				if (revision !== this.#host.selection.revision || this.#host.lifetime.aborted) {
					throw new AuthoringAdmissionError("stale_runtime");
				}
				if (sourceAdopted(root.identity.storageId, source, branch)) {
					return false;
				}
				const operation = inheritanceOperation(root.identity.storageId, branch.sessionId, source);
				if (this.#skippedDrafts.has(operation.operationId)) {
					return false;
				}
				const signal = AbortSignal.any([this.#host.lifetime, this.#host.clientSignal()]);
				const context = this.#host.context(inheritanceConsumer(source), signal, branch);
				let { origin } = context;
				try {
					// Earlier adoptions in this pass may have appended references to the branch.
					await root.run((scope) => context.bindings(scope), context.signal);
					try {
						// A retry needs the destination's original ancestry, even after navigation.
						({ origin } = await service.operation(context, operation.operationId));
					} catch (error) {
						if (!Error.isError(error) || !(error instanceof PublicationOperationMissingError)) {
							throw errorCause(error);
						}
					}
					if (!this.#host.available({ origin, operation })) {
						return false;
					}
					// A scheduled pass records each committed identity once through automatic reconciliation.
					// Its own pending inspection must not request another immediate pass and reset backoff.
					const attachmentContext: AuthoringContext =
						recording === "immediate"
							? { ...context, origin }
							: {
									...context,
									origin,
									record: (record, _mode, recordingSignal) => context.record(record, "inspect", recordingSignal),
									requestReconciliation: () => {},
								};
					await (source.binding.selectedVersion === undefined
						? service.attachDraft(attachmentContext, draftInheritanceRequest(source), {
								operationId: operation.operationId,
							})
						: service.attach(
								attachmentContext,
								{ mode: "reference", ref: source.binding.selectedVersion, feedback: "pi" },
								{ operationId: operation.operationId },
							));
					return false;
				} catch (error) {
					const current =
						!context.signal.aborted &&
						revision === this.#host.selection.revision &&
						branchExtends(branch, this.#host.branch());
					if (error instanceof DraftAlreadyPublishedError) {
						if (!current || this.#host.transitioning()) {
							return false;
						}
						const first = this.#skippedDrafts.size === 0;
						this.#skippedDrafts.add(operation.operationId);
						if (first) {
							void this.#host.diagnose(error);
						}
						return false;
					}
					if (!current) {
						throw errorCause(error);
					}
					void this.#host.diagnose(errorCause(error));
					// The branch may have changed while the failed operation drained.
					await root.run((scope) => context.bindings(scope), context.signal);
					return this.#host.available({ origin, operation });
				}
			},
			{ concurrency: 1 },
		);
		return retries.some(Boolean);
	}

	async #retry(): Promise<boolean> {
		const { revision } = this.#host.selection;
		try {
			return await this.#reconcileBranch();
		} catch (error) {
			if (
				error instanceof AuthoringAdmissionError &&
				(revision !== this.#host.selection.revision || this.#host.transitioning())
			) {
				return true;
			}
			const { lifetime } = this.#host;
			if (
				lifetime.aborted &&
				((error instanceof LockCancelledError && error.wasCancelledBy(lifetime.reason)) ||
					(error instanceof AuthoringAdmissionError &&
						error.reason === "stale_runtime" &&
						error.cause === lifetime.reason))
			) {
				return false;
			}
			throw error;
		}
	}

	async #reconcileBranch(): Promise<boolean> {
		if (this.#host.lifetime.aborted) {
			return false;
		}
		if (this.#host.transitioning()) {
			return true;
		}
		const branch = this.#host.branch();
		if (!this.#host.selection.isCompatible(branch)) {
			return true;
		}
		const { revision } = this.#host.selection;
		const selected = await this.#project(branch, revision);
		if (
			selected === undefined ||
			revision !== this.#host.selection.revision ||
			!this.#host.selection.ready ||
			!branchExtends(selected.branch, this.#host.branch())
		) {
			return true;
		}
		const inheritedPending = await this.#inheritBindings(selected.branch, revision, "deferred");
		const pending = await this.#host.service.reconcilePending(
			this.#host.context("pi-artefacts:reconciliation", this.#host.lifetime),
		);
		return inheritedPending || pending;
	}
}
