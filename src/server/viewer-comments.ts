import { isDeepStrictEqual } from "node:util";

import { parseIdentifier } from "../api/identifiers.ts";
import type { AnnotationId, BatchId, Generation, OperationId, ReplyId, VersionRef } from "../api/types.ts";
import { QuoteMatcher } from "../domain/annotation-resolution.ts";
import type { OriginalAnnotationAnchor, QuoteMatch } from "../domain/annotation-resolution.ts";
import type {
	DraftRequestAuthority,
	DraftTarget,
	ExactReviewDraftMutation,
	ExactReviewDraftState,
} from "../domain/exact-review-draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import type { PinChoice, PinTargets } from "../domain/pin-placement.ts";
import { ReviewConflictError, reviewDigest } from "../domain/review-journal.ts";
import type { ReviewReceipt } from "../domain/review-journal.ts";
import type { ReplyPage } from "../domain/review-reply.ts";
import { quoteAt } from "../domain/review-text.ts";
import type { ReviewContent } from "../export/static-html.ts";
import { commentPageSize } from "../protocol/viewer-comments.ts";
import type {
	EarlierCommentSummary,
	Reply,
	ViewerCommentRow,
	ViewerDraftInput,
	ViewerDraftReply,
	ViewerEarlierDraftInput,
	ViewerEarlierDraftReply,
	ViewerTemporaryDraftReply,
} from "../protocol/viewer-comments.ts";
import type { FeedbackRequest, FeedbackResult } from "../service/annotation-feedback.ts";
import { DocumentAnnotationCursorError } from "../service/document-annotations.ts";
import type {
	DocumentAnnotationPage,
	EarlierAnnotation,
	EarlierAnnotations,
	OriginalAnnotation,
	ReviseDocumentAnnotationInput,
	SubmitDocumentAnnotationInput,
} from "../service/document-annotations.ts";
import { previewResponse, renditionPolicy } from "./inert-preview.ts";
import type { PreviewResponse } from "./inert-preview.ts";
import { headersMatch } from "./local-approval.ts";
import type { LocalApprovalExchange, LocalApprovalHost } from "./local-approval.ts";
import { originalRendition } from "./original-pin.ts";
import { maxPendingReviewTabs, PrivateReviewPairing } from "./private-review-pairing.ts";
import type { ConfirmViewerReviewPairing, ViewerReviewPairingResult } from "./private-review-pairing.ts";
import { formLength, reviewConflict, revisionConflict } from "./review-form-input.ts";
import { viewerCommentBodyLimit, viewerCommentInput } from "./viewer-comment-input.ts";

interface ViewerAnnotationSession {
	readonly replies: (
		source: AnnotationId | EarlierAnnotation,
		before: ReplyId | undefined,
		limit: number,
		authority: DraftRequestAuthority,
		present: (page: ReplyPage) => undefined,
	) => Promise<ReplyPage>;
	readonly feedback: (input: unknown, authority: DraftRequestAuthority) => Promise<FeedbackResult>;
	readonly canSend: boolean;
	readonly destination: string | undefined;
	readonly canSaveDrafts: boolean;
	readonly viewerDraftSelection: {
		readonly owner: string;
		readonly ref: VersionRef;
		readonly expectedBindingGeneration: Generation;
	};
	readonly read: (
		authority: DraftRequestAuthority,
		present: (state: ExactReviewDraftState) => undefined,
	) => Promise<ExactReviewDraftState>;
	readonly earlierDraft: (
		authority: DraftRequestAuthority,
		present: (state: Extract<ExactReviewDraftState, { status: "saved" }> | undefined) => undefined,
	) => Promise<void>;
	readonly mutate: (request: ExactReviewDraftMutation, authority: DraftRequestAuthority) => Promise<ReviewReceipt>;
	readonly originalAnnotation?: (
		pin: EarlierAnnotation,
		authority: DraftRequestAuthority,
	) => Promise<OriginalAnnotation>;
	readonly confirmEarlierQuote?: (
		item: EarlierAnnotation,
		choice: Pick<Extract<Input, { readonly action: "place-quote" }>, "source" | "range" | "digest">,
		authority: DraftRequestAuthority,
		text: string,
	) => Promise<EarlierAnnotation>;
	readonly confirmEarlierPin?: (
		pin: EarlierAnnotation,
		choice: PinChoice,
		authority: DraftRequestAuthority,
		pinTargets: PinTargets,
	) => Promise<EarlierAnnotation>;
	readonly earlierAnnotations?: (
		input: { readonly cursor?: string },
		authority: DraftRequestAuthority,
		pinTargets: PinTargets,
		present: (page: EarlierAnnotations) => undefined,
	) => Promise<EarlierAnnotations>;
	readonly requireDelivery: (authority?: DraftRequestAuthority) => void;
	readonly withAnnotationPairingBinding: (effect: () => undefined, authority: DraftRequestAuthority) => Promise<void>;
	readonly documentAnnotations: (
		input: { readonly limit: number; readonly cursor?: string },
		authority: DraftRequestAuthority,
		present: (page: DocumentAnnotationPage) => undefined,
	) => Promise<DocumentAnnotationPage>;
	readonly submitDocument: (
		input: SubmitDocumentAnnotationInput,
		authority: DraftRequestAuthority,
	) => Promise<ReviewReceipt>;
	readonly reviseDocument: (
		input: ReviseDocumentAnnotationInput,
		authority: DraftRequestAuthority,
	) => Promise<ReviewReceipt>;
	readonly replayDocumentRevision: (
		input: ReviseDocumentAnnotationInput,
		authority: DraftRequestAuthority,
	) => Promise<ReviewReceipt | undefined>;
	readonly replayDocument: (
		input: SubmitDocumentAnnotationInput,
		authority: DraftRequestAuthority,
	) => Promise<ReviewReceipt | undefined>;
}

interface ViewerCommentScope {
	readonly session: ViewerAnnotationSession;
	readonly signal: Readonly<AbortSignal>;
	readonly onPairing: (confirm: ConfirmViewerReviewPairing) => () => void;
	readonly onOffer?: (code: string | undefined) => void;
}

export type RunViewerComments = (
	signal: Readonly<AbortSignal>,
	use: (scope: ViewerCommentScope) => Promise<void>,
) => Promise<void>;

export class UnsafeReviewSessionPathError extends Error {
	override readonly name = "UnsafeReviewSessionPathError";
	constructor(cause: Readonly<Error>) {
		super("The session path is not canonical", { cause });
	}
}

export interface ViewerCommentHost extends Pick<LocalApprovalHost, "monotonicNow" | "scheduleExpiry"> {
	readonly capability: () => string;
	readonly newOperationId: () => OperationId;
	readonly run: RunViewerComments;
}

type DocumentSubmission = SubmitDocumentAnnotationInput | ReviseDocumentAnnotationInput;

interface DeliveredPage {
	readonly revision: number;
	readonly annotations: ReadonlyMap<AnnotationId, ViewerCommentRow["feedback"]>;
}

interface IssuedOperation {
	readonly owner: string;
	readonly id: OperationId;
	readonly firstRevision: number;
	latestRevision: number;
	delivered?: DeliveredPage;
	submission?: {
		readonly input: DocumentSubmission | Exclude<FeedbackRequest, { readonly action: "check-send" }>;
		outcome: "unknown" | "stale";
	};
}

type Input =
	| NonNullable<ReturnType<typeof viewerCommentInput>>
	| { readonly action: "rendition"; readonly ticket: string; readonly origin: string };
type FeedbackInput = Extract<Input, { readonly action: "send" | "ask" | "check-send" }>;
type SubmissionInput = Extract<Input, { readonly action: "add" | "edit" | "delete" }>;
type AdmittedInput = Exclude<Input, { readonly action: "prepare" | "start" }>;
type CloseInput = Extract<Input, { readonly action: "close" }>;
type AdmissionResult =
	| { readonly scope: ViewerCommentScope; readonly refusal?: never }
	| { readonly scope?: never; readonly refusal: PreviewResponse };
type AmbiguousQuote = Extract<QuoteMatch, { readonly kind: "ambiguous" }>;
type OriginalPreview =
	| { readonly kind: "issued"; readonly ticket: string; readonly html: string }
	| { readonly kind: "served"; readonly ticket: string };

interface ViewerCommentAdmission {
	readonly signal: Readonly<AbortSignal>;
	readonly stop: (reason: unknown, ticket?: string) => void;
	readonly share: (scope: ViewerCommentScope) => void;
	readonly ready: ViewerCompletion<AdmissionResult>;
	readonly drained: ViewerCompletion<void>;
	readonly openingDrain: (ticket: string | undefined) => Promise<void> | undefined;
}

interface ViewerPairingConfirmation {
	readonly ticket: string;
	readonly controller: AbortController;
	readonly drained: Readonly<PromiseWithResolvers<void>>;
}

interface ViewerOfferRequest {
	readonly action: "start" | "pair";
	readonly ticket: string;
	readonly signal: Readonly<AbortSignal>;
	readonly cancel: () => void;
	readonly drained: ViewerCompletion<void>;
}

interface PairedRequest {
	readonly ready?: ViewerCompletion<void>;
	readonly finish: () => void;
}

interface WaitingPairedRequest {
	readonly ready: ViewerCompletion<void>;
	readonly drained: Readonly<PromiseWithResolvers<void>>;
}

const timeoutMs = 2 * 60_000;

function isDraftRequest(input: AdmittedInput): input is ViewerDraftInput | ViewerEarlierDraftInput {
	return (
		input.action === "draft" ||
		input.action === "earlier-draft" ||
		input.action === "save-draft" ||
		input.action === "discard-draft"
	);
}

function pageFeedback(
	input: FeedbackInput,
	operation: OperationId,
	page: Readonly<DeliveredPage>,
): FeedbackRequest | undefined {
	if (input.action === "check-send") {
		const pending = page.annotations
			.values()
			.some((feedback) => feedback?.status === "pending" && feedback.batchId === input.batchId);
		return pending ? { action: input.action, batchId: input.batchId } : undefined;
	}
	const batch = parseIdentifier("batch", operation.replace("operation_", "batch_"));
	if (
		!batch.ok ||
		input.operation !== operation ||
		input.revision !== page.revision ||
		input.annotationIds.some((id) => !page.annotations.has(id) || page.annotations.get(id) !== undefined)
	) {
		return undefined;
	}
	return {
		action: input.action,
		batchId: batch.value,
		expectedRevision: input.revision,
		annotationIds: input.annotationIds,
	};
}

function draftTarget(input: Extract<Input, { readonly action: "add" | "save-draft" }>): DraftTarget {
	if (input.quote !== undefined) {
		return { kind: "quote", ...input.quote };
	}
	return input.pin === undefined ? { kind: "document" } : { kind: "pin", point: input.pin };
}

function jsonReply(
	status: number,
	reply: Reply | ViewerDraftReply | ViewerTemporaryDraftReply | ViewerEarlierDraftReply,
): PreviewResponse {
	const response = previewResponse(status, JSON.stringify(reply), undefined, "application/json; charset=utf-8");
	return { ...response, headers: { ...response.headers, "Cross-Origin-Resource-Policy": "same-origin" } };
}

const unavailable = jsonReply(404, { kind: "error", reason: "unavailable" });
const conflict = jsonReply(409, { kind: "error", reason: "conflict" });
const stale = jsonReply(409, { kind: "error", reason: "stale" });
const invalid = jsonReply(400, { kind: "error", reason: "invalid" });
const unverified = jsonReply(503, { kind: "error", reason: "unverified" });
const authorityChecked = jsonReply(200, { kind: "checked" });
const closed = jsonReply(200, { kind: "closed" });
const bindingChanged = jsonReply(409, { kind: "error", reason: "binding-changed" });
const unsafeSessionPath = jsonReply(409, { kind: "error", reason: "unsafe-session-path" });
const attemptUnavailable = jsonReply(409, { kind: "error", reason: "attempt-unavailable" });

function closeCredential(input: CloseInput): string {
	return "ticket" in input ? `ticket:${input.ticket}` : `capability:${input.capability}`;
}

type ViewerCompletionResult<Value> = { readonly value: Value } | { readonly error: Readonly<Error> };

class ViewerCompletion<Value> {
	// Waiters must be removable while their producer is still draining.
	readonly #waiters = new Set<(result: ViewerCompletionResult<Value>) => void>();
	#result: ViewerCompletionResult<Value> | undefined;

	get value(): Value | undefined {
		return this.#result !== undefined && "value" in this.#result ? this.#result.value : undefined;
	}

	resolve(value: Value): void {
		this.#settle({ value });
	}

	reject(error: Readonly<Error>): void {
		this.#settle({ error });
	}

	#settle(result: ViewerCompletionResult<Value>): void {
		if (this.#result !== undefined) {
			return;
		}
		this.#result = result;
		for (const complete of this.#waiters) {
			complete(result);
		}
	}

	wait(signal?: Readonly<AbortSignal>): Promise<Value | void> {
		if (signal?.aborted === true) {
			return Promise.resolve();
		}
		const result = this.#result;
		if (result !== undefined) {
			return "value" in result ? Promise.resolve(result.value) : Promise.reject(result.error);
		}
		const waiter = Promise.withResolvers<Value | void>();
		const complete = (settled: ViewerCompletionResult<Value>) => {
			detach();
			if ("value" in settled) {
				waiter.resolve(settled.value);
			} else {
				waiter.reject(settled.error);
			}
		};
		const cancel = () => {
			detach();
			waiter.resolve();
		};
		const detach = () => {
			this.#waiters.delete(complete);
			signal?.removeEventListener("abort", cancel);
		};
		this.#waiters.add(complete);
		signal?.addEventListener("abort", cancel, { once: true });
		return waiter.promise;
	}
}

class ViewerRequests<Kind extends string> {
	#active: WaitingPairedRequest | undefined;
	readonly #waiting = new Map<Kind, WaitingPairedRequest>();

	get busy(): boolean {
		return this.#active !== undefined;
	}

	drains(): readonly (Promise<void> | undefined)[] {
		return [this.#active?.drained.promise, ...this.#waiting.values().map(({ drained }) => drained.promise)];
	}

	// Each browser action can follow its previous response before the native operation releases the binding.
	admit(kind: Kind | undefined): PairedRequest | undefined {
		const request = { ready: new ViewerCompletion<void>(), drained: Promise.withResolvers<void>() };
		const finish = () => {
			request.drained.resolve();
			if (this.#active !== request) {
				if (kind !== undefined) {
					this.#waiting.delete(kind);
				}
				return;
			}
			const next = this.#waiting.entries().next().value;
			this.#active = next?.[1];
			if (next !== undefined) {
				this.#waiting.delete(next[0]);
				next[1].ready.resolve();
			}
		};
		if (this.#active === undefined) {
			this.#active = request;
			return { finish };
		}
		if (kind === undefined || this.#waiting.has(kind)) {
			return undefined;
		}
		this.#waiting.set(kind, request);
		return { ready: request.ready, finish };
	}
}

class ViewerCloseAcknowledgements {
	readonly #pending = new Map<string, ViewerCompletion<true>>();
	#activeRetries = 0;

	get blocksPreparation(): boolean {
		return [...this.#pending.values()].filter(({ value }) => value === true).length >= maxPendingReviewTabs;
	}

	retry(exchange: LocalApprovalExchange, input: Input): Promise<void> | undefined {
		if (exchange.disconnected.aborted || input.action !== "close") {
			return undefined;
		}
		const acknowledgement = this.#pending.get(closeCredential(input));
		return acknowledgement === undefined ? undefined : this.#retryResponse(exchange, acknowledgement);
	}

	async #retryResponse(
		exchange: LocalApprovalExchange,
		acknowledgement: Readonly<ViewerCompletion<true>>,
	): Promise<void> {
		if (this.#activeRetries >= maxPendingReviewTabs) {
			await exchange.respond(conflict);
			return;
		}
		this.#activeRetries++;
		try {
			const { disconnected } = exchange;
			if (acknowledgement.value !== true) {
				await acknowledgement.wait(disconnected);
			}
			if (!disconnected.aborted) {
				await exchange.respond(closed);
			}
		} finally {
			this.#activeRetries--;
		}
	}

	async acknowledge(exchange: LocalApprovalExchange, input: CloseInput, drain: Promise<unknown>): Promise<void> {
		const credential = closeCredential(input);
		const acknowledgement = new ViewerCompletion<true>();
		this.#pending.set(credential, acknowledgement);
		try {
			try {
				await drain;
			} catch (error) {
				acknowledgement.reject(Error.isError(error) ? error : new Error("Close drain failed", { cause: error }));
				throw error;
			}
			acknowledgement.resolve(true);
			await exchange.respond(closed);
		} finally {
			this.#pending.delete(credential);
		}
	}
}

class PairedViewerComments {
	readonly #host: ViewerCommentHost;
	readonly #pairing: PrivateReviewPairing;
	readonly #lifetime = new AbortController();
	readonly #deadline: number;
	readonly #cancelExpiry: () => void;
	readonly #starting = new Map<string, ViewerOfferRequest>();
	// Join only the requests that reached this admission, not Starts waiting for it to drain.
	readonly #offerRequests = new Set<ViewerOfferRequest>();
	readonly #closeAcknowledgements: ViewerCloseAcknowledgements;
	readonly #content: ReviewContent;
	readonly #earlierAvailable: boolean;
	readonly #placements = new Map<
		string,
		{ readonly item: EarlierAnnotation; readonly matches: AmbiguousQuote | undefined }
	>();
	#earlierThreads: readonly EarlierAnnotation[] = [];
	#original: OriginalPreview | undefined;
	#earlierContinuation: { readonly view: string; readonly token: string; readonly cursor: string } | undefined;
	#admission: ViewerCommentAdmission | undefined;
	#confirmation: ViewerPairingConfirmation | undefined;
	readonly #requests = new ViewerRequests<"draft" | "comments">();
	readonly #earlierRequests = new ViewerRequests<"quotation">();
	#operation: IssuedOperation | undefined;
	#previous: IssuedOperation | undefined;
	#retired: readonly (IssuedOperation | undefined)[] = [];
	#paired: AbortController | undefined;
	#lastTabClosed = false;
	readonly #done = new ViewerCompletion<void>();

	constructor(
		host: ViewerCommentHost,
		closeAcknowledgements: ViewerCloseAcknowledgements,
		content: ReviewContent,
		earlierAvailable: boolean,
	) {
		this.#content = content;
		this.#earlierAvailable = earlierAvailable;
		this.#host = host;
		this.#closeAcknowledgements = closeAcknowledgements;
		this.#pairing = new PrivateReviewPairing(host.capability, "renewable");
		this.#deadline = host.monotonicNow() + timeoutMs;
		this.#cancelExpiry = host.scheduleExpiry(() => {
			this.stop();
		}, timeoutMs);
	}

	#beginAdmission(): ViewerCommentAdmission {
		const lifetime = new AbortController();
		const ready = new ViewerCompletion<AdmissionResult>();
		const drained = new ViewerCompletion<void>();
		let phase: "opening" | "shared" | { readonly cancelledBy: string } = "opening";
		const admission: ViewerCommentAdmission = {
			signal: lifetime.signal,
			stop: (reason, ticket) => {
				if (lifetime.signal.aborted) {
					return;
				}
				if (phase === "opening" && ticket !== undefined) {
					phase = { cancelledBy: ticket };
				}
				const failure = reviewConflict(reason, "binding") ? bindingChanged : unavailable;
				ready.resolve({ refusal: reason instanceof UnsafeReviewSessionPathError ? unsafeSessionPath : failure });
				lifetime.abort(reason);
			},
			share: (scope) => {
				phase = "shared";
				ready.resolve({ scope });
			},
			ready,
			drained,
			openingDrain: (ticket) =>
				typeof phase === "object" && phase.cancelledBy === ticket ? drained.wait() : undefined,
		};
		this.#admission = admission;
		void this.#run(admission);
		return admission;
	}

	async #run(admission: Readonly<ViewerCommentAdmission>): Promise<void> {
		try {
			await this.#host.run(admission.signal, (scope) => this.#use(scope, admission));
		} catch (error) {
			if (!admission.signal.aborted) {
				this.stop(error);
			}
		} finally {
			if (!admission.signal.aborted) {
				this.stop();
			}
			this.#admission = undefined;
			admission.drained.resolve();
			if (this.#lifetime.signal.aborted) {
				this.#done.resolve();
			}
		}
	}

	waitForDone(signal?: Readonly<AbortSignal>): Promise<void> {
		return this.#done.wait(signal);
	}

	get bindingChanged(): boolean {
		return reviewConflict(this.#lifetime.signal.reason, "binding");
	}

	get lastTabClosed(): boolean {
		return this.#lastTabClosed;
	}

	stop(reason: unknown = new ReviewConflictError("authority"), ticket?: string): void {
		if (this.#lifetime.signal.aborted) {
			return;
		}
		this.#original = undefined;
		this.#lifetime.abort(reason);
		this.#cancelExpiry();
		const admission = this.#admission;
		if (admission === undefined) {
			this.#done.resolve();
			return;
		}
		admission.stop(reason, ticket);
	}

	async #use(scope: ViewerCommentScope, admission: Readonly<ViewerCommentAdmission>): Promise<void> {
		const ended = Promise.withResolvers<void>();
		const lifetime = AbortSignal.any([scope.signal, admission.signal]);
		const finish = () => {
			if (!admission.signal.aborted) {
				this.stop(lifetime.reason);
			}
			ended.resolve();
		};
		if (lifetime.aborted) {
			finish();
			return;
		}
		const remove = scope.onPairing((code) => this.#confirm(code, scope, lifetime));
		// Once available to offer and confirm codes, the scope is shared; only its individual requests belong to tabs.
		admission.share(scope);
		lifetime.addEventListener("abort", finish, { once: true });
		try {
			if (lifetime.aborted) {
				finish();
			}
			await ended.promise;
			await Promise.all([
				...this.#pairedDrains(),
				this.#confirmation?.drained.promise,
				...this.#offerRequests.values().map(({ drained }) => drained.wait()),
			]);
		} finally {
			lifetime.removeEventListener("abort", finish);
			remove();
		}
	}

	async #confirm(
		code: string,
		scope: ViewerCommentScope,
		lifetime: Readonly<AbortSignal>,
	): Promise<ViewerReviewPairingResult> {
		if (this.#confirmation !== undefined) {
			return undefined;
		}
		const ticket = this.#pairing.ticketForCode(code);
		if (lifetime.aborted || ticket === undefined || this.#hasRequests()) {
			return false;
		}
		const attempt: ViewerPairingConfirmation = {
			ticket,
			controller: new AbortController(),
			drained: Promise.withResolvers(),
		};
		this.#confirmation = attempt;
		const signal = AbortSignal.any([lifetime, attempt.controller.signal]);
		const authority: DraftRequestAuthority = {
			signal,
			requireCurrent: () => {
				signal.throwIfAborted();
				this.#requireCurrent(scope);
			},
		};
		const confirmed: { pairing?: AbortController } = {};
		try {
			authority.requireCurrent();
			await scope.session.withAnnotationPairingBinding(() => {
				authority.requireCurrent();
				if (this.#hasRequests() || !this.#pairing.confirm(code, ticket)) {
					return;
				}
				this.#earlierContinuation = undefined;
				this.#earlierThreads = [];
				this.#placements.clear();
				this.#original = undefined;
				confirmed.pairing = new AbortController();
				this.#paired = confirmed.pairing;
				for (const request of [...this.#starting.values(), ...this.#offerRequests]) {
					if (request.ticket !== ticket) {
						request.cancel();
					}
				}
				this.#retired = [this.#operation, this.#previous];
				this.#operation = undefined;
				this.#previous = undefined;
			}, authority);
			authority.requireCurrent();
			const { pairing } = confirmed;
			return pairing === undefined ? false : { isCurrent: () => this.#paired === pairing };
		} catch (error) {
			if (!signal.aborted) {
				this.stop(error);
			}
			return undefined;
		} finally {
			this.#confirmation = undefined;
			attempt.drained.resolve();
		}
	}

	#cancelConfirmation(ticket: string | undefined): Promise<void> | undefined {
		const attempt = this.#confirmation;
		if (attempt === undefined || attempt.ticket !== ticket) {
			return undefined;
		}
		attempt.controller.abort(new ReviewConflictError("authority"));
		return attempt.drained.promise;
	}

	#cancelOffers(ticket: string | undefined): readonly Promise<void>[] {
		if (ticket === undefined) {
			return [];
		}
		this.#starting.get(ticket)?.cancel();
		const drains: Promise<void>[] = [];
		for (const request of this.#offerRequests) {
			if (request.ticket === ticket) {
				request.cancel();
				drains.push(request.drained.wait());
			}
		}
		return drains;
	}

	#hasRequests(): boolean {
		return this.#requests.busy || this.#earlierRequests.busy;
	}

	#available(): boolean {
		if (this.#host.monotonicNow() >= this.#deadline) {
			this.stop();
		}
		return !this.#lifetime.signal.aborted;
	}

	#requireCurrent({ signal, session }: ViewerCommentScope): void {
		this.#available();
		this.#lifetime.signal.throwIfAborted();
		signal.throwIfAborted();
		session.requireDelivery();
	}

	async handle(exchange: LocalApprovalExchange, input: Input): Promise<void> {
		if (!this.#available()) {
			if (this.#lastTabClosed && input.action === "pair") {
				await exchange.respond(invalid);
				return;
			}
			await exchange.respond(this.bindingChanged ? bindingChanged : unavailable);
			return;
		}
		if (input.action === "prepare") {
			const ticket = this.#pairing.prepare(
				(pending) =>
					!this.#starting.has(pending) &&
					!this.#offerRequests.values().some((request) => request.ticket === pending) &&
					this.#pairing.check(pending).status === "prepared",
			);
			this.#admission?.ready.value?.scope?.onOffer?.(this.#pairing.shortcutCode);
			await exchange.respond(ticket === undefined ? unavailable : jsonReply(200, { kind: "prepared", ticket }));
			return;
		}
		if (input.action === "start") {
			await this.#start(exchange, input.ticket);
			return;
		}
		if (input.action === "close" && "ticket" in input && this.#pairing.check(input.ticket).status !== "paired") {
			if (!this.#pairing.withdraw(input.ticket)) {
				await exchange.respond(unavailable);
				return;
			}
			await this.#closeTab(exchange, input, input.ticket);
			return;
		}
		if (input.action === "pair") {
			const { status } = this.#pairing.check(input.ticket);
			if (status === "prepared" || status === "unknown") {
				await exchange.respond(invalid);
				return;
			}
		}
		const admission = this.#admission;
		if (admission === undefined || admission.signal.aborted) {
			await exchange.respond(unavailable);
			return;
		}
		// Pending and paired tickets can only exist once admission has shared its scope.
		const result = admission.ready.value;
		if (!result?.scope || exchange.disconnected.aborted) {
			await exchange.respond(result?.refusal ?? unavailable);
			return;
		}
		await this.#handle(exchange, input, admission, result.scope);
	}

	#closeTab(
		exchange: LocalApprovalExchange,
		input: CloseInput,
		ticket: string | undefined,
		pairedDrains: readonly (Promise<void> | undefined)[] = [],
	): Promise<void> {
		const admission = this.#admission;
		const offers = this.#cancelOffers(ticket);
		const confirmation = this.#cancelConfirmation(ticket);
		if (this.#paired === undefined && !this.#pairing.hasPendingTickets) {
			this.#lastTabClosed = true;
			this.stop(undefined, ticket);
		} else {
			this.#cancelIdleAdmission(ticket);
		}
		const opening = admission?.openingDrain(ticket);
		return this.#closeAcknowledgements.acknowledge(
			exchange,
			input,
			Promise.all([...pairedDrains, ...offers, confirmation, opening]),
		);
	}

	#cancelIdleAdmission(ticket: string | undefined): void {
		const admission = this.#admission;
		if (
			admission === undefined ||
			this.#paired !== undefined ||
			this.#pairing.hasDeliveredOffer ||
			[...this.#starting.values(), ...this.#offerRequests].some(
				({ signal, ticket: pending }) => !signal.aborted && this.#canStart(pending),
			)
		) {
			return;
		}
		this.#pairing.clearUndeliveredOffers();
		admission.stop(new ReviewConflictError("authority"), ticket);
	}

	#pairedDrains(): readonly (Promise<void> | undefined)[] {
		return [...this.#requests.drains(), ...this.#earlierRequests.drains()];
	}

	#canStart(ticket: string): boolean {
		const { status } = this.#pairing.check(ticket);
		return status === "prepared" || status === "pending";
	}

	async #start(exchange: LocalApprovalExchange, ticket: string): Promise<void> {
		if (!this.#canStart(ticket) || exchange.disconnected.aborted || this.#starting.has(ticket)) {
			await exchange.respond(unavailable);
			return;
		}
		const request = this.#offerRequest(exchange, "start", ticket);
		const { signal } = request;
		this.#starting.set(ticket, request);
		const finish = () => {
			if (this.#starting.get(ticket) === request) {
				this.#starting.delete(ticket);
				this.#cancelIdleAdmission(ticket);
			}
		};
		signal.addEventListener("abort", finish, { once: true });
		let admission: ViewerCommentAdmission | undefined = undefined;
		try {
			const previous = this.#admission;
			const previousOffer = this.#offerRequests
				.values()
				.find((offer) => offer.action === "start" && offer.ticket === ticket);
			const drain = previous?.signal.aborted === true ? previous.drained : previousOffer?.drained;
			if (drain !== undefined) {
				await drain.wait(signal);
				if (signal.aborted || !this.#available() || !this.#canStart(ticket)) {
					await exchange.respond(this.bindingChanged ? bindingChanged : unavailable);
					return;
				}
			}
			admission = this.#admission ?? this.#beginAdmission();
			const result = await admission.ready.wait(signal);
			if (!result?.scope || signal.aborted) {
				await exchange.respond(result?.refusal ?? unavailable);
				return;
			}
			await this.#deliverOffer(exchange, result.scope, admission, request);
		} catch (error) {
			if (!signal.aborted && admission?.signal.aborted !== true) {
				this.stop(error);
			}
			await exchange.respond(reviewConflict(error, "binding") ? bindingChanged : unavailable);
		} finally {
			signal.removeEventListener("abort", finish);
			finish();
		}
	}

	#offerRequest(
		exchange: LocalApprovalExchange,
		action: ViewerOfferRequest["action"],
		ticket: string,
	): ViewerOfferRequest {
		const controller = new AbortController();
		return {
			action,
			ticket,
			signal: AbortSignal.any([exchange.disconnected, controller.signal]),
			cancel: () => {
				controller.abort();
			},
			drained: new ViewerCompletion<void>(),
		};
	}

	async #deliverOffer(
		exchange: LocalApprovalExchange,
		scope: ViewerCommentScope,
		admission: Readonly<ViewerCommentAdmission>,
		request: Readonly<ViewerOfferRequest>,
	): Promise<Readonly<AbortController> | undefined> {
		const { action, ticket } = request;
		const signal = AbortSignal.any([scope.signal, admission.signal, request.signal]);
		if (this.#offerRequests.size >= maxPendingReviewTabs * 2) {
			await exchange.respond(conflict, signal);
			return undefined;
		}
		const authority: DraftRequestAuthority = {
			signal,
			requireCurrent: () => {
				signal.throwIfAborted();
				if (this.#admission !== admission || !this.#offerRequests.has(request)) {
					throw new ReviewConflictError("authority");
				}
				this.#requireCurrent(scope);
			},
		};
		this.#offerRequests.add(request);
		try {
			authority.requireCurrent();
			const checked: {
				paired: AbortController | undefined;
				delivery: Promise<boolean | { readonly error: unknown }> | undefined;
			} = { paired: undefined, delivery: undefined };
			try {
				await scope.session.withAnnotationPairingBinding(() => {
					authority.requireCurrent();
					const current = this.#pairing.check(ticket);
					if (action === "pair" && current.status === "paired") {
						checked.paired = this.#paired;
						return;
					}
					const pending = current.status === "pending" ? current.offer : undefined;
					const offer = action === "start" ? this.#pairing.offer(ticket) : pending;
					if (offer !== undefined) {
						// Enqueue under the fence, but confirmation must recheck the binding even for a delivered code.
						checked.delivery = Promise.try(() =>
							exchange.respond(jsonReply(200, { kind: "pair", ...offer }), signal),
						).catch((error: unknown) => ({ error }));
					}
				}, authority);
				authority.requireCurrent();
			} catch (error) {
				if (checked.delivery === undefined) {
					throw error;
				}
				if (!signal.aborted) {
					this.stop(error);
				}
			}
			if (checked.delivery !== undefined) {
				const sent = await checked.delivery;
				if (!signal.aborted) {
					if (typeof sent !== "boolean") {
						this.stop(sent.error);
					} else if (sent) {
						this.#pairing.recordDelivery(ticket);
						scope.onOffer?.(this.#pairing.shortcutCode);
					}
				}
				return undefined;
			}
			if (checked.paired !== undefined) {
				return checked.paired;
			}
			await exchange.respond(action === "start" ? unavailable : invalid, signal);
		} catch (error) {
			if (!signal.aborted) {
				throw error;
			}
			await exchange.respond(reviewConflict(signal.reason, "binding") ? bindingChanged : unavailable);
		} finally {
			this.#offerRequests.delete(request);
			request.drained.resolve();
			if (action === "pair") {
				this.#cancelIdleAdmission(ticket);
			}
		}
		return undefined;
	}

	async #handle(
		exchange: LocalApprovalExchange,
		input: AdmittedInput,
		admission: Readonly<ViewerCommentAdmission>,
		scope: ViewerCommentScope,
	): Promise<void> {
		const delivery = AbortSignal.any([scope.signal, admission.signal, exchange.disconnected]);
		let paired: AbortController | undefined = undefined;
		let request: PairedRequest | undefined = undefined;
		try {
			delivery.throwIfAborted();
			this.#requireCurrent(scope);
			if (input.action === "close") {
				await this.#closeRequest(exchange, input, delivery);
				return;
			}
			if (input.action === "pair") {
				if (this.#pairing.check(input.ticket).status === "pending") {
					if (this.#offerRequests.values().some(({ action, ticket }) => action === "pair" && ticket === input.ticket)) {
						await exchange.respond(conflict, delivery);
						return;
					}
					const confirmed = await this.#deliverOffer(
						exchange,
						scope,
						admission,
						this.#offerRequest(exchange, "pair", input.ticket),
					);
					if (confirmed === undefined) {
						return;
					}
					delivery.throwIfAborted();
					this.#requireCurrent(scope);
					if (this.#paired !== confirmed) {
						await exchange.respond(invalid);
						return;
					}
				}
				if (this.#pairing.check(input.ticket).status !== "paired") {
					await exchange.respond(invalid);
					return;
				}
			}
			paired = this.#paired;
			const rejects =
				input.action === "rendition"
					? this.#original?.kind !== "issued" || input.ticket !== this.#original.ticket
					: input.action !== "pair" && input.capability !== this.#pairing.decision;
			if (paired === undefined || rejects) {
				await exchange.respond(unavailable);
				return;
			}
			const signal = AbortSignal.any([delivery, paired.signal]);
			const authority: DraftRequestAuthority = {
				signal,
				requireCurrent: () => {
					signal.throwIfAborted();
					this.#requireCurrent(scope);
				},
			};
			signal.throwIfAborted();
			const quotation = input.action === "quote-match" || input.action === "place-quote";
			const earlier =
				quotation || input.action === "earlier" || input.action === "place" || input.action === "original";
			request = earlier
				? this.#earlierRequests.admit(quotation ? "quotation" : undefined)
				: this.#requests.admit(isDraftRequest(input) ? "draft" : "comments");
			if (request === undefined) {
				await exchange.respond(conflict, signal);
				return;
			}
			if (request.ready !== undefined) {
				await request.ready.wait(signal);
				authority.requireCurrent();
			}
			if (earlier) {
				this.#original = undefined;
				if (input.action === "original") {
					await this.#openOriginal(exchange, scope.session, input.placement, authority);
				} else if (input.action === "quote-match") {
					await this.#deliverBound(exchange, scope.session, authority, () => this.#quoteMatch(input));
				} else if (input.action === "earlier") {
					await this.#earlierPage(exchange, scope.session, input, authority);
				} else {
					const response = await this.#place(scope.session, input, authority);
					await exchange.respond(response, signal);
				}
				return;
			}
			await this.#pairedRequest(exchange, scope.session, input, authority);
		} catch (error) {
			const changed = reviewConflict(error, "binding");
			if (
				!exchange.disconnected.aborted &&
				(changed || (!admission.signal.aborted && paired?.signal.aborted !== true))
			) {
				this.stop(error);
			}
			await exchange.respond(changed ? bindingChanged : unavailable, paired?.signal);
		} finally {
			request?.finish();
		}
	}

	async #closeRequest(
		exchange: LocalApprovalExchange,
		input: CloseInput,
		signal: Readonly<AbortSignal>,
	): Promise<void> {
		const paired = this.#paired;
		if (
			paired === undefined ||
			("ticket" in input
				? this.#pairing.check(input.ticket).status !== "paired"
				: input.capability !== this.#pairing.decision)
		) {
			await exchange.respond(unavailable, signal);
			return;
		}
		const ticket = this.#pairing.revokePaired();
		this.#paired = undefined;
		// Only the journal may recover a submission from a closed tab.
		this.#operation = undefined;
		this.#previous = undefined;
		this.#retired = [];
		this.#earlierContinuation = undefined;
		this.#earlierThreads = [];
		this.#placements.clear();
		this.#original = undefined;
		// Another pairing cannot be confirmed until the former pairing's active and queued requests drain.
		const drains = this.#pairedDrains();
		paired.abort(new ReviewConflictError("authority"));
		await this.#closeTab(exchange, input, ticket, drains);
	}

	async #pairedRequest(
		exchange: LocalApprovalExchange,
		session: ViewerAnnotationSession,
		input: Exclude<
			AdmittedInput,
			{ readonly action: "close" | "earlier" | "place" | "original" | "quote-match" | "place-quote" }
		>,
		authority: DraftRequestAuthority,
	): Promise<void> {
		if (isDraftRequest(input)) {
			await this.#draft(exchange, session, input, authority);
			return;
		}
		if (
			input.action === "send" ||
			input.action === "ask" ||
			input.action === "check-send" ||
			input.action === "replies"
		) {
			await this.#feedback(exchange, session, input, authority);
			return;
		}
		if (input.action === "add" || input.action === "edit" || input.action === "delete") {
			const response = await this.#submit(session, input, authority);
			if ("status" in response) {
				await exchange.respond(response, authority.signal);
				return;
			}
			await this.#page(exchange, session, authority, input, response);
			return;
		}
		if (input.action === "check") {
			await this.#deliverBound(exchange, session, authority, () => {
				if (
					input.original !== undefined &&
					(this.#original?.kind !== "served" || input.original !== this.#original.ticket)
				) {
					return unverified;
				}
				return authorityChecked;
			});
			return;
		}
		if (input.action === "rendition") {
			const original = this.#original;
			if (original?.kind !== "issued" || original.ticket !== input.ticket) {
				await exchange.respond(unavailable, authority.signal);
				return;
			}
			let sent = false;
			try {
				sent = await this.#deliverBound(exchange, session, authority, () =>
					this.#original === original
						? previewResponse(200, original.html, `${renditionPolicy(input.origin)} sandbox;`)
						: unavailable,
				);
			} finally {
				if (this.#original === original) {
					this.#original = sent ? { kind: "served", ticket: input.ticket } : undefined;
				}
			}
			return;
		}
		await this.#page(exchange, session, authority, input);
	}

	async #deliverBound(
		exchange: LocalApprovalExchange,
		session: ViewerAnnotationSession,
		authority: DraftRequestAuthority,
		reply: () => PreviewResponse,
	): Promise<boolean> {
		const observation: { delivery?: Promise<boolean> } = {};
		let sent: boolean | undefined = undefined;
		try {
			await session.withAnnotationPairingBinding(() => {
				authority.requireCurrent();
				observation.delivery = exchange.respond(reply(), authority.signal);
			}, authority);
		} finally {
			sent = await observation.delivery;
		}
		return sent === true;
	}

	async #openOriginal(
		exchange: LocalApprovalExchange,
		session: ViewerAnnotationSession,
		placement: string,
		authority: DraftRequestAuthority,
	): Promise<void> {
		const pin = this.#placements.get(placement)?.item;
		if (!pin || !session.originalAnnotation) {
			await exchange.respond(stale, authority.signal);
			return;
		}
		let html: string | undefined = undefined;
		try {
			const original = await session.originalAnnotation(pin, authority);
			authority.requireCurrent();
			html = await originalRendition(pin, original);
		} catch (error) {
			if (reviewConflict(error, "binding") || reviewConflict(error, "authority")) {
				throw error;
			}
		}
		authority.requireCurrent();
		if (html === undefined) {
			await exchange.respond(unverified, authority.signal);
			return;
		}
		await this.#deliverBound(exchange, session, authority, () => {
			const ticket = this.#host.capability();
			this.#original = { kind: "issued", ticket, html };
			return jsonReply(200, { kind: "original", ticket, version: pin.version });
		});
	}

	#offerPlacement(item: EarlierAnnotation, matches?: AmbiguousQuote): string {
		const ticket = this.#host.capability();
		this.#placements.set(ticket, { item, matches });
		return ticket;
	}

	#earlierSummary(pin: EarlierAnnotation, offer: boolean, quotes: QuoteMatcher): EarlierCommentSummary {
		const { annotationId, comment, version, match } = pin;
		const row = { annotationId, comment, version, ...(pin.feedback ? { delivery: pin.feedback.status } : {}) };
		if (match.kind === "document" || match.kind === "quote") {
			const original = (matches?: AmbiguousQuote) => (offer ? { placement: this.#offerPlacement(pin, matches) } : {});
			if (match.kind === "document") {
				return { ...row, ...original(), kind: "document" };
			}
			const { anchor, confirmed } = match;
			const summary = { ...row, kind: "quote", exact: anchor.exact } as const;
			if (confirmed) {
				const quote = { ...summary, ...original() };
				const passage = quoteAt(this.#content.text ?? "", confirmed);
				return passage
					? { ...quote, match: { kind: "confirmed", range: { ...confirmed, exact: passage.exact } } }
					: { ...quote, match: { kind: "missing" } };
			}
			const located = quotes.match(anchor);
			const quote = { ...summary, ...original(located.kind === "ambiguous" ? located : undefined) };
			switch (located.kind) {
				case "missing": {
					return { ...quote, match: located };
				}
				case "ambiguous": {
					return { ...quote, match: { kind: "ambiguous", count: located.candidates.count } };
				}
				case "unique": {
					return { ...quote, match: { kind: "unique", range: { ...located.range, exact: anchor.exact } } };
				}
			}
		}
		const summary = { ...row, kind: "pin" } as const;
		const current = match.kind === "unique" || match.kind === "confirmed" ? { point: match.point } : {};
		if (!offer) {
			return { ...summary, ...current };
		}
		const placement = this.#offerPlacement(pin);
		return match.kind === "ambiguous"
			? { ...summary, placement, candidates: match.candidates, position: match.position }
			: { ...summary, placement, ...current };
	}

	#quoteMatch({ placement, index }: Extract<Input, { readonly action: "quote-match" }>): PreviewResponse {
		const offer = this.#placements.get(placement);
		const match = offer?.item.match;
		if (!offer?.matches || match?.kind !== "quote") {
			return stale;
		}
		const range = offer.matches.candidates.at(index);
		return range
			? jsonReply(200, { kind: "quote-match", index, range: { ...range, exact: match.anchor.exact } })
			: invalid;
	}

	async #placeQuote(
		session: ViewerAnnotationSession,
		item: EarlierAnnotation,
		input: Extract<Input, { readonly action: "place-quote" }>,
		authority: DraftRequestAuthority,
	): Promise<PreviewResponse> {
		const { text } = this.#content;
		const { match } = item;
		if (match.kind !== "quote" || text === undefined || !session.confirmEarlierQuote) {
			return stale;
		}
		const { source, range, digest } = input;
		const saved = await session.confirmEarlierQuote(item, { source, range, digest }, authority, text);
		authority.requireCurrent();
		const confirmed = saved.match.kind === "quote" ? saved.match.confirmed : undefined;
		const passage = confirmed && quoteAt(text, confirmed);
		if (!passage || !isDeepStrictEqual(confirmed, range) || reviewDigest(passage.exact) !== digest) {
			return unverified;
		}
		this.#placements.delete(input.placement);
		const placement = this.#offerPlacement(saved);
		return jsonReply(200, { kind: "placed-quote", placement, range: { ...range, exact: passage.exact } });
	}

	async #place(
		session: ViewerAnnotationSession,
		input: Extract<Input, { readonly action: "place" | "place-quote" }>,
		authority: DraftRequestAuthority,
	): Promise<PreviewResponse> {
		const pin = this.#placements.get(input.placement)?.item;
		if (!pin) {
			return stale;
		}
		try {
			if (input.action !== "place") {
				return await this.#placeQuote(session, pin, input, authority);
			}
			const { targets } = this.#content;
			if (!targets || targets.size === 0 || !session.confirmEarlierPin) {
				return stale;
			}
			const saved = await session.confirmEarlierPin(pin, input.choice, authority, targets);
			authority.requireCurrent();
			if (saved.match.kind !== "confirmed") {
				return unverified;
			}
			this.#placements.delete(input.placement);
			const placement = this.#offerPlacement(saved);
			return jsonReply(200, { kind: "placed", placement, point: saved.match.point });
		} catch (error) {
			if (reviewConflict(error, "binding") || reviewConflict(error, "authority")) {
				throw error;
			}
			authority.requireCurrent();
			if (error instanceof InputValidationError) {
				return invalid;
			}
			return revisionConflict(error) ? stale : unverified;
		}
	}

	async #earlierPage(
		exchange: LocalApprovalExchange,
		session: ViewerAnnotationSession,
		{ view, cursor }: Extract<Input, { readonly action: "earlier" }>,
		authority: DraftRequestAuthority,
	): Promise<void> {
		if (!this.#earlierAvailable || session.earlierAnnotations === undefined) {
			await exchange.respond(unavailable, authority.signal);
			return;
		}
		const continuation = this.#earlierContinuation;
		if (cursor !== undefined && (continuation?.view !== view || continuation.token !== cursor)) {
			await exchange.respond(invalid, authority.signal);
			return;
		}
		let delivery: Promise<boolean> | undefined = undefined;
		try {
			await session.earlierAnnotations(
				cursor === undefined || continuation === undefined ? {} : { cursor: continuation.cursor },
				authority,
				this.#content.targets ?? new Map(),
				({ items, nextCursor }) => {
					authority.requireCurrent();
					const token = nextCursor === undefined ? undefined : this.#host.capability();
					this.#earlierContinuation =
						nextCursor === undefined || token === undefined ? undefined : { view, cursor: nextCursor, token };
					this.#placements.clear();
					const canPlace = session.confirmEarlierPin !== undefined && (this.#content.targets?.size ?? 0) > 0;
					const quotes = new QuoteMatcher({ text: this.#content.text ?? "", elements: [] });
					const pins = items.map((pin) =>
						this.#earlierSummary(pin, canPlace || session.originalAnnotation !== undefined, quotes),
					);
					delivery = exchange
						.respond(
							jsonReply(200, { kind: "earlier", pins, ...(token === undefined ? {} : { cursor: token }) }),
							authority.signal,
						)
						.then((delivered) => {
							if (delivered && !authority.signal.aborted) {
								this.#earlierThreads = items.filter((item) => item.feedback?.status === "sent");
							}
							return delivered;
						});
				},
			);
		} catch (error) {
			if (delivery === undefined) {
				if (reviewConflict(error, "binding")) {
					throw error;
				}
				authority.requireCurrent();
				const response = revisionConflict(error) || error instanceof DocumentAnnotationCursorError ? stale : unverified;
				delivery = exchange.respond(response, authority.signal);
			}
		}
		await (delivery ?? exchange.respond(unavailable, authority.signal));
	}

	#anchor(target: DraftTarget): OriginalAnnotationAnchor | undefined {
		if (target.kind === "quote") {
			const quote = quoteAt(this.#content.text ?? "", target);
			return quote !== undefined && reviewDigest(quote.exact) === target.digest ? quote : undefined;
		}
		if (target.kind === "pin") {
			const element = this.#content.targets?.get(target.point.nodeId);
			if (element === undefined) {
				return undefined;
			}
			const { label: _label, ...evidence } = element;
			return { ...evidence, ...target.point, kind: "pin" };
		}
		return target;
	}

	#draftContent(state: ExactReviewDraftState | undefined): ViewerEarlierDraftReply["draft"] {
		if (state?.status !== "saved") {
			return { status: "empty" };
		}
		const { status, userComment } = state;
		const anchor = this.#anchor(state.target);
		if (anchor === undefined) {
			return { status, userComment, target: { kind: "lost" } };
		}
		if (anchor.kind === "quote") {
			const { start, exact } = anchor;
			return { status, userComment, target: { kind: "quote", start, end: start + exact.length, exact } };
		}
		if (anchor.kind === "pin") {
			const { nodeId, position } = anchor;
			return { status, userComment, target: { kind: "pin", point: { nodeId, position } } };
		}
		return { status, userComment, target: anchor };
	}

	async #currentDraft(
		session: ViewerAnnotationSession,
		input: ViewerDraftInput,
		authority: DraftRequestAuthority,
		present: (response: PreviewResponse) => undefined,
	): Promise<void> {
		const { owner, ref, expectedBindingGeneration } = session.viewerDraftSelection;
		if (input.action !== "draft") {
			const request = {
				operationId: input.operation,
				expectedRevision: input.revision,
				ref,
				expectedBindingGeneration,
			};
			if (input.action === "save-draft") {
				const target = draftTarget(input);
				if (this.#anchor(target) === undefined) {
					present(invalid);
					return;
				}
				await session.mutate({ action: "save", input: { ...request, userComment: input.comment }, target }, authority);
			} else {
				await session.mutate({ action: "discard", input: request }, authority);
			}
			authority.requireCurrent();
		}
		await session.read(authority, (state) => {
			if (input.action !== "draft" && state.revision !== input.revision + 1) {
				present(conflict);
				return;
			}
			present(
				jsonReply(200, {
					kind: "draft",
					owner,
					operation: this.#host.newOperationId(),
					draft: { revision: state.revision, ...this.#draftContent(state) },
				}),
			);
		});
	}

	async #draft(
		exchange: LocalApprovalExchange,
		session: ViewerAnnotationSession,
		input: ViewerDraftInput | ViewerEarlierDraftInput,
		authority: DraftRequestAuthority,
	): Promise<void> {
		if (!session.canSaveDrafts) {
			await this.#deliverBound(exchange, session, authority, () =>
				input.action === "draft"
					? jsonReply(200, { kind: "temporary-draft", owner: session.viewerDraftSelection.owner })
					: unavailable,
			);
			return;
		}
		let delivery: Promise<boolean> | undefined = undefined;
		const present = (response: PreviewResponse): undefined => {
			authority.requireCurrent();
			delivery = exchange.respond(response, authority.signal);
		};
		try {
			if (input.action === "earlier-draft") {
				const { owner } = session.viewerDraftSelection;
				await session.earlierDraft(authority, (state) => {
					present(jsonReply(200, { kind: "earlier-draft", owner, draft: this.#draftContent(state) }));
				});
			} else {
				await this.#currentDraft(session, input, authority, present);
			}
		} catch (error) {
			if (delivery === undefined) {
				if (reviewConflict(error, "binding") || reviewConflict(error, "authority")) {
					throw error;
				}
				authority.requireCurrent();
				const response = revisionConflict(error) || reviewConflict(error, "operation") ? conflict : unverified;
				delivery = exchange.respond(response, authority.signal);
			}
		}
		await (delivery ?? exchange.respond(unavailable, authority.signal));
	}

	async #replies(
		exchange: LocalApprovalExchange,
		session: ViewerAnnotationSession,
		input: Extract<Input, { readonly action: "replies" }>,
		batchId: BatchId,
		authority: DraftRequestAuthority,
		earlier?: EarlierAnnotation,
	): Promise<void> {
		let delivery: Promise<boolean> | undefined = undefined;
		const { annotationId, before } = input;
		const present = ({ items, next }: ReplyPage): undefined => {
			authority.requireCurrent();
			if (
				items.length > commentPageSize ||
				items.some((item) => item.annotationId !== annotationId || item.batchId !== batchId) ||
				(next !== undefined && next !== items.at(-1)?.replyId)
			) {
				delivery = exchange.respond(stale, authority.signal);
				return;
			}
			const reply = jsonReply(200, {
				kind: "replies",
				comments: items.map((item) => item.text),
				...(next === undefined ? {} : { next }),
			});
			delivery = exchange.respond(reply, authority.signal);
		};
		try {
			await session.replies(earlier ?? annotationId, before, commentPageSize, authority, present);
		} catch (error) {
			if (delivery === undefined) {
				if (reviewConflict(error, "binding") || reviewConflict(error, "authority")) {
					throw error;
				}
				authority.requireCurrent();
				await exchange.respond(error instanceof InputValidationError ? stale : unverified, authority.signal);
				return;
			}
		}
		await (delivery ?? exchange.respond(unavailable, authority.signal));
	}

	async #feedback(
		exchange: LocalApprovalExchange,
		session: ViewerAnnotationSession,
		input: FeedbackInput | Extract<Input, { readonly action: "replies" }>,
		authority: DraftRequestAuthority,
	): Promise<void> {
		if (input.action !== "replies" && !session.canSend) {
			await exchange.respond(unavailable, authority.signal);
			return;
		}
		const operation = this.#operation;
		const page = operation?.delivered;
		if (
			!operation ||
			!page ||
			operation.owner !== session.viewerDraftSelection.owner ||
			page.revision !== operation.latestRevision
		) {
			await exchange.respond(stale, authority.signal);
			return;
		}

		if (input.action === "replies") {
			const earlier = this.#earlierThreads.find((item) => item.annotationId === input.annotationId);
			const feedback = earlier?.feedback ?? page.annotations.get(input.annotationId);
			const batchId = feedback?.status === "sent" ? feedback.batchId : undefined;
			if (!batchId) {
				await exchange.respond(stale, authority.signal);
				return;
			}
			await this.#replies(exchange, session, input, batchId, authority, earlier);
			return;
		}

		const request = pageFeedback(input, operation.id, page);
		if (request === undefined) {
			await exchange.respond(stale, authority.signal);
			return;
		}
		if (request.action !== "check-send") {
			operation.submission ??= { input: request, outcome: "unknown" };
			if (!isDeepStrictEqual(operation.submission.input, request)) {
				await exchange.respond(conflict, authority.signal);
				return;
			}
			if (operation.submission.outcome === "stale") {
				await exchange.respond(stale, authority.signal);
				return;
			}
		}

		let result: FeedbackResult = { status: "pending" };
		try {
			// Delivery advances Pi past the original branch point. The session checks the new receipt before a reply.
			result = await session.feedback(request, {
				signal: authority.signal,
				requireCurrent: () => {
					this.#available();
					this.#lifetime.signal.throwIfAborted();
					authority.signal.throwIfAborted();
				},
			});
		} catch (error) {
			if (reviewConflict(error, "binding") || reviewConflict(error, "authority")) {
				throw error;
			}
			if (revisionConflict(error) || reviewConflict(error, "operation")) {
				if (input.action !== "check-send" && operation.submission !== undefined) {
					operation.submission.outcome = "stale";
				}
				await exchange.respond(revisionConflict(error) ? stale : conflict, authority.signal);
				return;
			}
		}

		if (result.status === "released" && request.action === "check-send") {
			this.#operation = undefined;
			await this.#deliverBound(exchange, session, authority, () =>
				jsonReply(200, { kind: "feedback", status: "released" }),
			);
			return;
		}

		// Sending advances the Pi branch. Only the status can go back without a fresh pairing.
		this.#lastTabClosed = true;
		this.stop();
		if (!exchange.disconnected.aborted) {
			const status = result.status === "sent" ? (result.reply ?? "sent") : "pending";
			await Promise.try(() => exchange.respond(jsonReply(200, { kind: "feedback", status }))).catch(() => false);
		}
	}

	#submission(input: SubmissionInput): DocumentSubmission | undefined {
		const identity = { operationId: input.operation, expectedRevision: input.revision };
		if (input.action === "delete") {
			return { ...identity, action: input.action, annotationId: input.annotationId };
		}
		if (input.action === "edit") {
			return { ...identity, action: input.action, annotationId: input.annotationId, userComment: input.comment };
		}
		const anchor = this.#anchor(draftTarget(input));
		if (anchor === undefined) {
			return undefined;
		}
		const submission = {
			...identity,
			userComment: input.comment,
			...(input.draftRevision === undefined ? {} : { draftRevision: input.draftRevision }),
		};
		if (anchor.kind === "quote") {
			return { ...submission, quote: anchor };
		}
		return anchor.kind === "pin" ? { ...submission, pin: anchor } : submission;
	}

	async #submit(
		session: ViewerAnnotationSession,
		input: SubmissionInput,
		authority: DraftRequestAuthority,
	): Promise<PreviewResponse | ReviewReceipt> {
		const requested = this.#submission(input);
		if (requested === undefined) {
			return invalid;
		}
		const operation = [this.#operation, this.#previous, ...this.#retired].find(
			(candidate) => candidate?.id === input.operation,
		);
		const issuedHere = operation?.owner === session.viewerDraftSelection.owner;
		if (input.action === "add" && input.draftRevision !== undefined && !session.canSaveDrafts) {
			return issuedHere ? unavailable : attemptUnavailable;
		}
		if (!issuedHere || (input.action !== "add" && this.#retired.includes(operation))) {
			return this.#replay(session, requested, authority);
		}
		if (input.revision < operation.firstRevision || input.revision > operation.latestRevision) {
			return conflict;
		}
		if (input.action !== "add" && operation.submission === undefined) {
			if (input.revision !== operation.latestRevision) {
				return stale;
			}
			if (
				operation.delivered?.revision !== input.revision ||
				!operation.delivered.annotations.has(input.annotationId)
			) {
				return stale;
			}
		}
		operation.submission ??= { input: requested, outcome: "unknown" };
		const { submission } = operation;
		if (!isDeepStrictEqual(submission.input, requested)) {
			return conflict;
		}
		if (submission.outcome === "stale") {
			return stale;
		}
		try {
			return await ("action" in requested
				? session.reviseDocument(requested, authority)
				: session.submitDocument(requested, authority));
		} catch (error) {
			if (reviewConflict(error, "binding")) {
				throw error;
			}
			authority.requireCurrent();
			if (revisionConflict(error) || reviewConflict(error, "draft")) {
				submission.outcome = "stale";
				return stale;
			}
			return unverified;
		}
	}

	async #replay(
		session: ViewerAnnotationSession,
		input: DocumentSubmission,
		authority: DraftRequestAuthority,
	): Promise<PreviewResponse | ReviewReceipt> {
		try {
			const replay =
				"action" in input
					? await session.replayDocumentRevision(input, authority)
					: await session.replayDocument(input, authority);
			authority.requireCurrent();
			return replay ?? attemptUnavailable;
		} catch (error) {
			if (reviewConflict(error, "binding")) {
				throw error;
			}
			authority.requireCurrent();
			return reviewConflict(error, "operation") ? attemptUnavailable : unverified;
		}
	}

	async #page(
		exchange: LocalApprovalExchange,
		session: ViewerAnnotationSession,
		authority: DraftRequestAuthority,
		input: SubmissionInput | Extract<AdmittedInput, { readonly action: "pair" | "read" }>,
		receipt?: ReviewReceipt,
	): Promise<void> {
		let delivery: Promise<void> | undefined = undefined;
		let newest = false;
		const deliver = async (reply: Extract<Reply, { readonly kind: "page" }>) => {
			if (
				(await exchange.respond(jsonReply(200, reply), authority.signal)) &&
				this.#operation?.id === reply.operation
			) {
				this.#operation.delivered = {
					revision: reply.revision,
					annotations: new Map(reply.comments.map(({ annotationId, feedback }) => [annotationId, feedback])),
				};
			}
		};
		const present = (page: DocumentAnnotationPage): undefined => {
			authority.requireCurrent();
			const saved = input.action !== "pair" && input.action !== "read";
			if (saved && this.#operation?.id === input.operation) {
				this.#previous = this.#operation;
				this.#operation = undefined;
			}
			const issued = this.#operation;
			if (issued?.submission?.outcome === "stale") {
				this.#previous = issued;
				this.#operation = undefined;
			}
			// A read can be lost. The browser may still have an earlier revision for this operation.
			this.#operation ??= {
				owner: session.viewerDraftSelection.owner,
				id: this.#host.newOperationId(),
				firstRevision: page.revision,
				latestRevision: page.revision,
			};
			this.#operation.latestRevision = Math.max(this.#operation.latestRevision, page.revision);
			const comments = page.items.map(({ kind, id, userComment, pin, quote, feedback }): ViewerCommentRow => {
				const row = { annotationId: id, comment: userComment, ...(feedback === undefined ? {} : { feedback }) };
				if (kind === "quote") {
					const { start, exact } = quote;
					return { ...row, kind, start, end: start + exact.length, exact };
				}
				if (kind === "pin") {
					const { nodeId, position, authorId, context } = pin;
					return {
						...row,
						kind,
						point: { nodeId, position: { x: position.x, y: position.y } },
						locatable: this.#content.targets?.has(nodeId) === true,
						...(authorId?.unique === true ? { elementId: authorId.text } : {}),
						...(context === undefined ? {} : { context: context.text }),
					};
				}
				return { ...row, kind };
			});
			const destination = session.canSend ? session.destination : undefined;
			const addedAnnotationId =
				input.action === "add" &&
				session.canSend &&
				receipt?.operationId === input.operation &&
				receipt.revision === page.revision &&
				comments.some((row) => row.annotationId === receipt.annotationId && !row.feedback)
					? receipt.annotationId
					: undefined;
			delivery = deliver({
				kind: "page",
				capability: this.#pairing.decision,
				operation: this.#operation.id,
				revision: page.revision,
				...(session.canSend ? { canSend: true } : {}),
				...(destination === undefined ? {} : { destination }),
				comments,
				...(page.nextCursor === undefined ? {} : { cursor: page.nextCursor }),
				...(saved ? { saved: true } : {}),
				...(addedAnnotationId === undefined ? {} : { addedAnnotationId }),
				...(newest ? { newest: true } : {}),
			});
		};
		const cursor = input.action === "read" ? input.cursor : undefined;
		try {
			try {
				await session.documentAnnotations(
					cursor === undefined ? { limit: commentPageSize } : { limit: commentPageSize, cursor },
					authority,
					present,
				);
			} catch (error) {
				if (
					delivery !== undefined ||
					cursor === undefined ||
					(!(error instanceof DocumentAnnotationCursorError) && !revisionConflict(error))
				) {
					throw error;
				}
				authority.requireCurrent();
				newest = true;
				await session.documentAnnotations({ limit: commentPageSize }, authority, present);
			}
		} catch (error) {
			if (delivery === undefined) {
				if (reviewConflict(error, "binding")) {
					throw error;
				}
				authority.requireCurrent();
				await exchange.respond(revisionConflict(error) ? conflict : unverified, authority.signal);
				return;
			}
		}
		await (delivery ?? exchange.respond(unavailable, authority.signal));
	}
}

export class ViewerComments {
	readonly #host: ViewerCommentHost;
	readonly #origin: string;
	readonly #authority: string;
	readonly #content: ReviewContent;
	readonly #earlierAvailable: boolean;
	// The original HTTP response can outlive its admission without keeping native work open.
	readonly #closeAcknowledgements = new ViewerCloseAcknowledgements();
	#current: PairedViewerComments | undefined;
	#preparingAfterClose = false;
	#bindingChanged = false;
	#closed = false;

	constructor(origin: string, host: ViewerCommentHost, content: ReviewContent = {}, earlierAvailable = false) {
		this.#content = content;
		this.#earlierAvailable = earlierAvailable;
		this.#host = host;
		this.#origin = origin;
		this.#authority = new URL(origin).host;
	}

	async handleOriginal(exchange: LocalApprovalExchange, ticket: string): Promise<void> {
		if (
			this.#closed ||
			exchange.method !== "GET" ||
			!headersMatch(exchange.rawHeaders, { host: this.#authority }) ||
			!this.#current
		) {
			await exchange.respond(unavailable);
			return;
		}
		await this.#current.handle(exchange, { action: "rendition", ticket, origin: this.#origin });
	}

	async handle(exchange: LocalApprovalExchange): Promise<void> {
		if (this.#closed || exchange.method !== "POST") {
			await exchange.respond(unavailable);
			return;
		}
		const length = formLength(exchange.rawHeaders, this.#authority, this.#origin, viewerCommentBodyLimit);
		if (length === undefined) {
			await exchange.respond(unavailable);
			return;
		}
		const body = await exchange.readBody(length);
		if (this.#closed || exchange.disconnected.aborted || body.length !== length) {
			await exchange.respond(unavailable);
			return;
		}
		const input = viewerCommentInput(body);
		if (input === undefined) {
			await exchange.respond(invalid);
			return;
		}
		const retry = this.#closeAcknowledgements.retry(exchange, input);
		if (retry !== undefined) {
			await retry;
			return;
		}
		if (input.action === "prepare" && this.#current?.lastTabClosed === true) {
			if (this.#preparingAfterClose) {
				await exchange.respond(conflict);
				return;
			}
			this.#preparingAfterClose = true;
			try {
				await this.#current.waitForDone(exchange.disconnected);
			} finally {
				this.#preparingAfterClose = false;
			}
			if (this.#closed || exchange.disconnected.aborted) {
				await exchange.respond(unavailable);
				return;
			}
		}
		if (this.#bindingChanged) {
			await exchange.respond(bindingChanged);
			return;
		}
		if (input.action === "prepare" && this.#closeAcknowledgements.blocksPreparation) {
			await exchange.respond(conflict);
			return;
		}
		if (this.#current === undefined && input.action === "prepare") {
			const review = new PairedViewerComments(
				this.#host,
				this.#closeAcknowledgements,
				this.#content,
				this.#earlierAvailable,
			);
			this.#current = review;
			void this.#release(review);
		}
		if (this.#current === undefined) {
			await exchange.respond(input.action === "pair" ? invalid : unavailable);
			return;
		}
		await this.#current.handle(exchange, input);
	}

	async #release(review: PairedViewerComments): Promise<void> {
		await review.waitForDone();
		this.#bindingChanged = review.bindingChanged;
		this.#current = undefined;
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#current?.stop();
		await this.#current?.waitForDone();
	}
}
