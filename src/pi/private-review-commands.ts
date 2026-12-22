import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { BindingSnapshot } from "../api/types.ts";
import { answerInput } from "../domain/answer-input.ts";
import { exactReviewSelection } from "../domain/exact-review-draft.ts";
import type { ExactReviewDraftSelection } from "../domain/exact-review-draft.ts";
import type { FeedbackSelection } from "../domain/feedback.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import { parseOperationKey } from "../domain/storage-model.ts";
import type { PrivateReviewFormPresenter } from "../server/private-review-form.ts";
import { PublicationNamespace } from "../storage/publication-namespace.ts";
import type { CommittedPredecessor, PublicationOperationLimits } from "../storage/publication-namespace.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import type { PiAuthoringRuntime } from "./authoring-runtime.ts";
import type { PiCommandOrigin } from "./branch-selection.ts";
import { ExactReviewSession } from "./exact-review-session.ts";
import { PiFeedbackDelivery } from "./feedback-delivery.ts";
import type { PiRegistryBranch, PiRegistryContext } from "./registry-append.ts";
import type { ReplyRequests } from "./reply-requests.ts";
import {
	boundedReviewBranch,
	canSelectPointDirectly,
	PiReviewSavedPoints,
	ReviewSavedPointUnavailableError,
} from "./review-saved-points.ts";
import type { PiSavedPointIo } from "./saved-point-io.ts";

interface NativeReviewCommands {
	readonly admit: (
		ctx: PiRegistryContext,
		selection: unknown,
		isCurrentUi?: () => boolean,
	) => Promise<ExactReviewSession>;
	readonly run: (
		ctx: PiRegistryContext,
		selection: ExactReviewDraftSelection,
		isCurrentUi: () => boolean,
		use: (session: ExactReviewSession) => Promise<void>,
		callerSignal?: Readonly<AbortSignal>,
	) => Promise<void>;
}

const presenters = new WeakMap<object, PrivateReviewFormPresenter>();

export function bindPrivateReviewPresenter(host: object, present: PrivateReviewFormPresenter): void {
	presenters.set(host, present);
}

export function privateReviewPresenter(host: object): PrivateReviewFormPresenter | undefined {
	return presenters.get(host);
}

const commandsByRuntime = new WeakMap<Readonly<PiAuthoringRuntime>, NativeReviewCommands>();

export function nativeReviewCommands(runtime: Readonly<PiAuthoringRuntime>): NativeReviewCommands {
	const commands = commandsByRuntime.get(runtime);
	if (commands === undefined) {
		throw new ReviewSavedPointUnavailableError();
	}
	return commands;
}

interface PrivateReviewHost {
	readonly replies?: ReplyRequests;
	readonly pi: Readonly<Pick<ExtensionAPI, "sendMessage">>;
	readonly ctx: PiRegistryContext;
	readonly lifetime: Readonly<AbortSignal>;
	readonly workspaceId: string;
	readonly root: Promise<StoreRoot>;
	readonly limits: PublicationOperationLimits;
	readonly pointIo: PiSavedPointIo;
	readonly admitCommand: (
		ctx: PiRegistryContext,
		isCurrentUi: (() => boolean) | undefined,
		readBranch: (ctx: PiRegistryContext) => PiRegistryBranch,
	) => PiCommandOrigin;
	readonly consumed: (binding: BindingSnapshot, origin: PiRegistryBranch) => boolean;
	readonly available: (advance: CommittedPredecessor, origin: PiRegistryBranch) => boolean;
}

interface ActivePrivateReview {
	readonly selection: ExactReviewDraftSelection;
	readonly isCurrent: () => boolean;
	readonly controller: AbortController;
}

export class PiPrivateReview {
	readonly #host: PrivateReviewHost;
	readonly #savedPoints: PiReviewSavedPoints;
	readonly #commands = new Map<Promise<void>, ActivePrivateReview>();

	constructor(runtime: Readonly<PiAuthoringRuntime>, host: PrivateReviewHost) {
		this.#host = host;
		this.#savedPoints = new PiReviewSavedPoints(() => host.ctx.sessionManager, host.pointIo);
		commandsByRuntime.set(runtime, { admit: this.#admit.bind(this), run: this.#run.bind(this) });
	}

	pin(): void {
		if (this.#host.lifetime.aborted) {
			return;
		}
		this.#savedPoints.pin();
		this.revokeStaleRecipients();
	}

	revokeStaleRecipients(): void {
		for (const { isCurrent, controller } of this.#commands.values()) {
			if (!isCurrent()) {
				controller.abort(new ReviewConflictError("authority"));
			}
		}
	}

	revokeBinding(binding: BindingSnapshot): boolean {
		let revoked = false;
		for (const { selection, controller } of this.#commands.values()) {
			if (selection.bindingId === binding.id && selection.expectedBindingGeneration === binding.generation) {
				controller.abort(new ReviewConflictError("binding"));
				revoked = true;
			}
		}
		return revoked;
	}

	async drain(): Promise<void> {
		await Promise.all(this.#commands.keys());
	}

	async #run(
		ctx: PiRegistryContext,
		selection: ExactReviewDraftSelection,
		isCurrentUi: () => boolean,
		use: (session: ExactReviewSession) => Promise<void>,
		callerSignal?: Readonly<AbortSignal>,
	): Promise<void> {
		this.#host.lifetime.throwIfAborted();
		callerSignal?.throwIfAborted();
		const drained = Promise.withResolvers<void>();
		const controller = new AbortController();
		const signal = callerSignal === undefined ? controller.signal : AbortSignal.any([controller.signal, callerSignal]);
		this.#commands.set(drained.promise, { selection, isCurrent: isCurrentUi, controller });
		try {
			const session = await this.#admit(ctx, selection, isCurrentUi, signal);
			signal.throwIfAborted();
			await use(session);
		} finally {
			this.#commands.delete(drained.promise);
			drained.resolve();
		}
	}

	async answer(admission: PiCommandOrigin, operation: unknown, input: unknown) {
		const checked = answerInput(input);
		const key = parseOperationKey(operation);
		const root = await this.#host.root;
		admission.requireOrigin();
		if (key.sessionId !== admission.origin.sessionId || key.storageId !== root.identity.storageId) {
			throw new ReviewConflictError("authority");
		}
		const destination = await root.run(
			(scope) => root.publications(scope).feedbackDestination(checked.batchId),
			admission.signal,
		);
		admission.requireOrigin();
		if (
			!destination ||
			destination.sessionId !== key.sessionId ||
			!destination.annotationIds.includes(checked.annotationId)
		) {
			throw new ReviewConflictError("authority");
		}
		const session = await this.#open(root, destination, admission);
		return session.answer(key, checked);
	}

	async #admit(
		ctx: PiRegistryContext,
		input: unknown,
		isCurrentUi?: () => boolean,
		lifetime?: Readonly<AbortSignal>,
	): Promise<ExactReviewSession> {
		const selection = exactReviewSelection(input);
		const admission = this.#host.admitCommand(ctx, isCurrentUi, boundedReviewBranch);
		const root = await this.#host.root;
		return this.#open(root, selection, admission, isCurrentUi, lifetime);
	}

	async #open(
		root: StoreRoot,
		selection: ExactReviewDraftSelection | FeedbackSelection,
		admission: PiCommandOrigin,
		isCurrentUi?: () => boolean,
		lifetime?: Readonly<AbortSignal>,
	): Promise<ExactReviewSession> {
		const { origin, projector, requireOrigin } = admission;
		const signal = lifetime === undefined ? admission.signal : AbortSignal.any([admission.signal, lifetime]);
		requireOrigin();
		const { bindingId, ref } = selection;
		const answer = "leafId" in selection;
		const expected = answer ? selection.bindingGeneration : selection.expectedBindingGeneration;
		const query = { bindingId, signal, ...(answer ? { atEntryId: selection.leafId } : {}) };
		const projection = await root.run((scope) => projector.project(origin, scope, query), signal);
		requireOrigin();
		const current = projection.bindings.find((candidate) => candidate.binding.id === bindingId);
		const projected = answer ? projection.bindingAtEntry : current;
		if (!current || !projected || projected.binding.artefactId !== ref.artefactId) {
			throw new ReviewConflictError("authority");
		}
		const { binding } = current;
		if (projected.binding.generation !== expected || projected.binding.draft?.id !== binding.draft?.id) {
			throw new ReviewConflictError("binding");
		}
		const requireCurrent = (): void => {
			signal.throwIfAborted();
			requireOrigin();
			if (this.#host.consumed(binding, origin)) {
				throw new ReviewConflictError("binding");
			}
		};
		const proof = await root.run(() => this.#savedPoints.observe(signal, projected), signal);
		requireCurrent();
		proof.recheck();
		const key = { ...proof.point, bindingId: binding.id, ref };
		const namespace = new PublicationNamespace(root, this.#host.limits);
		return new ExactReviewSession(
			root,
			{
				key,
				generation: projected.binding.generation,
				workspaceId: this.#host.workspaceId,
				selectedVersion: projected.binding.selectedVersion,
				canSaveDrafts: !answer && canSelectPointDirectly(this.#host.ctx.sessionManager.getEntry(key.point.leafId)),
			},
			{
				signal,
				requireOrigin: requireCurrent,
				...(binding.feedback.kind === "pi" &&
				binding.feedback.sessionId === origin.sessionId &&
				binding.feedback.bindingId === binding.id
					? {
							feedback: new PiFeedbackDelivery(this.#host.pi, this.#host.ctx),
							...(this.#host.replies ? { replies: this.#host.replies } : {}),
						}
					: {}),
				observe: (operationSignal, receipt) =>
					this.#savedPoints.observe(signal, receipt ? { receipt } : projected, operationSignal),
				useBinding: (scope, use) =>
					namespace.withCommittedBindingAdvances(
						binding,
						scope,
						(advances, locked) => {
							requireCurrent();
							if (advances.some((candidate) => this.#host.available(candidate, origin))) {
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
}
