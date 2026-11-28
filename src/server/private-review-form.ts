import { exactReviewComment, exactReviewSelection } from "../domain/exact-review-draft.ts";
import type {
	DraftRequestAuthority,
	ExactReviewDraftSelection,
	ExactReviewDraftState,
} from "../domain/exact-review-draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import { approvalResponse } from "./local-approval-view.ts";
import type { LocalApprovalResponse } from "./local-approval-view.ts";
import { headersMatch, loopbackHost } from "./local-approval.ts";
import type { LocalApprovalDependencies, LocalApprovalExchange, LocalApprovalListener } from "./local-approval.ts";
import {
	privateReviewClosed,
	privateReviewCommentUnits,
	privateReviewPage,
	privateReviewPairingPage,
	privateReviewResult,
	privateReviewRetryPage,
	reviewDecisionPath,
} from "./private-review-form-view.ts";
import { PrivateReviewPairing, reviewFormPath } from "./private-review-pairing.ts";
import type { ConfirmReviewPairing } from "./private-review-pairing.ts";

export type PrivateReviewFormAction =
	| { readonly kind: "save"; readonly userComment: string }
	| { readonly kind: "discard" };

export interface PrivateReviewFormRequest {
	readonly selection: ExactReviewDraftSelection;
	readonly initial: "edit" | "discard";
	readonly signal: Readonly<AbortSignal>;
	readonly onPairing: (confirm: ConfirmReviewPairing) => () => void;
	readonly requireCurrent: () => void;
	readonly presentDraft: (
		effect: (state: ExactReviewDraftState) => undefined,
		authority: DraftRequestAuthority,
	) => Promise<void>;
	readonly present: (effect: () => undefined, authority: DraftRequestAuthority) => Promise<void>;
	readonly commit: (
		action: PrivateReviewFormAction,
		expectedRevision: number,
		authority: DraftRequestAuthority,
	) => Promise<void>;
}

export type PrivateReviewFormPresenter = (request: PrivateReviewFormRequest) => Promise<void>;

export class PrivateReviewFormError extends Error {
	override readonly name = "PrivateReviewFormError";

	constructor(message: string, cause?: unknown) {
		super(message, { cause });
	}
}

const formTimeoutMs = 2 * 60_000;
const savePrefix = "decision=save&userComment=";
const discardBody = "decision=discard";
const closeBody = "decision=close";
const pairingPrefix = "pairing=";
const pairingBodyLength = pairingPrefix.length + 64;
// One UTF-16 unit can take three UTF-8 bytes, each escaped as a three-character triplet.
const maxFormBytes = savePrefix.length + privateReviewCommentUnits * 9;
const unavailable = approvalResponse(404, "No private draft form is available for this request.");
const invalid = approvalResponse(
	400,
	"Invalid submission. Return to the form and use a bounded, non-empty draft without control characters.",
);
const conflict = approvalResponse(
	409,
	"This private draft form already has a different submission or an action is in progress.",
);

const superseded = approvalResponse(
	409,
	"The saved draft changed after this form opened. Close the form in Pi and reopen it to see the current draft.",
);

type ApplyResult = "applied" | "superseded" | "unverified";

type IssuedRevision = Readonly<Pick<ExactReviewDraftState, "status" | "revision">>;
type RenderResponse = () => LocalApprovalResponse;
type StartResponse = (render: RenderResponse, onStart?: (response: LocalApprovalResponse) => void) => undefined;

function formLength(headers: readonly string[], host: string, origin: string, maximum: number): number | undefined {
	const index = headers.findIndex(
		(header, position) => position % 2 === 0 && header.toLowerCase() === "content-length",
	);
	const length = index === -1 ? undefined : headers[index + 1];
	if (length === undefined || !/^[1-9][0-9]{0,5}$/u.test(length) || Number(length) > maximum) {
		return undefined;
	}
	return headersMatch(headers, {
		host,
		origin,
		"content-type": "application/x-www-form-urlencoded",
		"content-length": length,
		"transfer-encoding": undefined,
		"content-encoding": undefined,
		expect: undefined,
	})
		? Number(length)
		: undefined;
}

function parseAction(
	body: string,
	initial: PrivateReviewFormRequest["initial"],
	state: IssuedRevision,
): PrivateReviewFormAction | undefined {
	if (initial === "discard") {
		return state.status === "saved" && body === discardBody ? { kind: "discard" } : undefined;
	}
	if (!body.startsWith(savePrefix)) {
		return undefined;
	}
	const value = body.slice(savePrefix.length);
	if (/[^a-zA-Z0-9*_.+%-]/u.test(value)) {
		return undefined;
	}
	try {
		const text = decodeURIComponent(value.replaceAll("+", " ")).replaceAll(/\r\n?/gu, "\n");
		return { kind: "save", userComment: exactReviewComment(text) };
	} catch (error) {
		if (error instanceof URIError || error instanceof InputValidationError) {
			return undefined;
		}
		throw error;
	}
}

function sameAction(left: PrivateReviewFormAction, right: PrivateReviewFormAction): boolean {
	return left.kind === "discard"
		? right.kind === "discard"
		: right.kind === "save" && left.userComment === right.userComment;
}

function revisionConflict(error: unknown): boolean {
	const seen = new Set<AggregateError>();
	while (error instanceof AggregateError && !seen.has(error)) {
		seen.add(error);
		error = error.cause;
	}
	return error instanceof ReviewConflictError && error.kind === "revision";
}

function privateReviewFailure(reason: unknown): Error {
	return Error.isError(reason) ? reason : new PrivateReviewFormError("Private draft form failed", reason);
}

export async function presentPrivateReviewForm(
	request: PrivateReviewFormRequest,
	dependencies: LocalApprovalDependencies,
): Promise<void> {
	if (request.signal.aborted) {
		return;
	}
	const selection = exactReviewSelection(request.selection);
	const { initial } = request;
	if (initial !== "edit" && initial !== "discard") {
		throw new InputValidationError("Invalid private draft form action");
	}
	const pairing = new PrivateReviewPairing(dependencies.capability);
	const decisionPrefix = `capability=${pairing.decision}&`;
	const deadline = dependencies.monotonicNow() + formTimeoutMs;
	const inactive = new PrivateReviewFormError("The private draft form is no longer active");
	const lifetime = new AbortController();
	const outcome = Promise.withResolvers<Error | undefined>();
	let listener: Awaited<ReturnType<LocalApprovalListener>> | undefined = undefined;
	let opening: Promise<void> | undefined = undefined;
	let host: string | undefined = undefined;
	let releaseExpiry: (() => void) | undefined = undefined;
	let removePairing: (() => void) | undefined = undefined;
	let issued: IssuedRevision | undefined = undefined;
	let submission: PrivateReviewFormAction | undefined = undefined;
	let inFlight = 0;
	let closing = false;

	function finish(error?: Readonly<Error>): void {
		if (!lifetime.signal.aborted) {
			outcome.resolve(error);
			lifetime.abort(inactive);
		}
	}
	const cancel = () => {
		finish();
	};
	function active(): boolean {
		if (request.signal.aborted || dependencies.monotonicNow() >= deadline) {
			finish();
		}
		return !lifetime.signal.aborted && !closing;
	}
	function requireActive(): void {
		if (!active()) {
			throw inactive;
		}
	}
	function requireCurrent(): void {
		requireActive();
		request.requireCurrent();
		requireActive();
	}
	const authority: DraftRequestAuthority = { signal: lifetime.signal, requireCurrent: requireActive };

	async function respondPrivately(
		exchange: LocalApprovalExchange,
		present: (start: StartResponse) => Promise<void>,
	): Promise<void> {
		if (exchange.disconnected.aborted) {
			return;
		}
		let delivery: Promise<void> | undefined = undefined;
		let fenced = true;
		async function drain(response: LocalApprovalResponse): Promise<void> {
			try {
				await exchange.respond(response);
			} catch {
				// A write failure does not change the invocation or the recorded submission.
			}
		}
		try {
			await present((render, onStart) => {
				if (fenced && delivery === undefined && active() && !exchange.disconnected.aborted) {
					requireCurrent();
					const response = render();
					requireActive();
					onStart?.(response);
					// Node starts the response synchronously; only its delivery is awaited outside the fence.
					delivery = drain(response);
				}
			});
			if (delivery === undefined && active() && !exchange.disconnected.aborted) {
				throw new PrivateReviewFormError("The private draft response was not started in the checked scope");
			}
		} catch (error) {
			finish(privateReviewFailure(error));
		} finally {
			fenced = false;
			await (delivery ?? drain(unavailable));
		}
	}

	function respondCurrent(
		exchange: LocalApprovalExchange,
		render: RenderResponse,
		onStart?: (response: LocalApprovalResponse) => void,
	): Promise<void> {
		return respondPrivately(exchange, (start) =>
			request.present(() => {
				start(render, onStart);
			}, authority),
		);
	}

	function submitted(origin: string): LocalApprovalResponse {
		return inFlight === 0 ? privateReviewRetryPage(origin, pairing.decision) : conflict;
	}

	function showDraft(exchange: LocalApprovalExchange, origin: string): Promise<void> {
		if (submission !== undefined) {
			return respondCurrent(exchange, () => submitted(origin));
		}
		return respondPrivately(exchange, (start) =>
			request.presentDraft((state) => {
				start(() => {
					if (submission !== undefined) {
						return submitted(origin);
					}
					const { revision, status } = state;
					if (!Number.isSafeInteger(revision) || revision < 0) {
						throw new PrivateReviewFormError("Invalid private draft form revision");
					}
					if (issued !== undefined && issued.revision !== revision) {
						return superseded;
					}
					const draft =
						status === "saved" ? { status, revision, userComment: exactReviewComment(state.userComment) } : state;
					const page = privateReviewPage(selection, initial, draft, origin, pairing.decision);
					issued = { revision, status };
					return page;
				});
			}, authority),
		);
	}

	async function apply(action: PrivateReviewFormAction, revision: number): Promise<ApplyResult> {
		inFlight++;
		try {
			await request.commit(action, revision, authority);
			return "applied";
		} catch (error) {
			return revisionConflict(error) ? "superseded" : "unverified";
		} finally {
			inFlight--;
		}
	}

	async function handle(exchange: LocalApprovalExchange): Promise<void> {
		if (listener === undefined || host === undefined || !active() || exchange.disconnected.aborted) {
			await exchange.respond(unavailable);
			return;
		}
		const { origin } = listener;
		if (
			exchange.method === "GET" &&
			exchange.target === reviewFormPath &&
			headersMatch(exchange.rawHeaders, {
				host,
				origin: undefined,
				"content-type": undefined,
				"content-length": undefined,
				"transfer-encoding": undefined,
				"content-encoding": undefined,
				expect: undefined,
			})
		) {
			const offer = pairing.issue();
			await exchange.respond(offer === undefined ? unavailable : privateReviewPairingPage(origin, offer));
			return;
		}
		const openingDraft = exchange.target === reviewFormPath;
		const state = issued;
		if (
			exchange.method !== "POST" ||
			(!openingDraft && (exchange.target !== reviewDecisionPath || state === undefined))
		) {
			await exchange.respond(unavailable);
			return;
		}
		const maximum = openingDraft
			? pairingBodyLength
			: decisionPrefix.length + (initial === "edit" ? maxFormBytes : discardBody.length);
		const length = formLength(exchange.rawHeaders, host, origin, maximum);
		if (length === undefined) {
			await exchange.respond(unavailable);
			return;
		}
		const submittedBody = await exchange.readBody(length);
		if (!active() || exchange.disconnected.aborted || submittedBody.length !== length) {
			await exchange.respond(unavailable);
			return;
		}
		if (openingDraft) {
			const ticket = submittedBody.startsWith(pairingPrefix) ? submittedBody.slice(pairingPrefix.length) : "";
			const admitted = pairing.check(ticket);
			if (admitted.status === "paired") {
				await showDraft(exchange, origin);
				return;
			}
			await exchange.respond(
				admitted.status === "pending" ? privateReviewPairingPage(origin, admitted.offer) : unavailable,
			);
			return;
		}
		if (state === undefined || !submittedBody.startsWith(decisionPrefix)) {
			await exchange.respond(unavailable);
			return;
		}
		const body = submittedBody.slice(decisionPrefix.length);
		if (body === closeBody) {
			let accepted = false;
			await respondCurrent(
				exchange,
				() => (inFlight === 0 ? privateReviewClosed : conflict),
				(response) => {
					if (response === privateReviewClosed) {
						closing = true;
						accepted = true;
					}
				},
			);
			if (accepted) {
				finish();
			}
			return;
		}
		const action = parseAction(body, initial, state);
		if (action === undefined) {
			await exchange.respond(invalid);
			return;
		}
		requireCurrent();
		if (exchange.disconnected.aborted) {
			return;
		}
		submission ??= action;
		if (!sameAction(submission, action)) {
			await exchange.respond(conflict);
			return;
		}
		const result = await apply(submission, state.revision);
		await respondCurrent(exchange, () =>
			result === "superseded"
				? superseded
				: privateReviewResult(action.kind, result === "applied", origin, pairing.decision),
		);
	}

	request.signal.addEventListener("abort", cancel, { once: true });
	try {
		if (active()) {
			requireCurrent();
			removePairing = request.onPairing((code) => {
				try {
					requireCurrent();
					return pairing.confirm(code);
				} catch (error) {
					finish(privateReviewFailure(error));
					return false;
				}
			});
			const remaining = deadline - dependencies.monotonicNow();
			releaseExpiry = dependencies.scheduleExpiry(cancel, Math.max(0, Math.ceil(remaining)));
			if (active()) {
				listener = await dependencies.listen(async (exchange) => {
					try {
						await handle(exchange);
					} catch (error) {
						finish(privateReviewFailure(error));
						await exchange.respond(unavailable);
					}
				});
			}
			if (listener !== undefined && active()) {
				host = loopbackHost(listener.origin, PrivateReviewFormError);
				const url = `${listener.origin}${reviewFormPath}`;
				opening = (async () => {
					try {
						requireCurrent();
						await dependencies.open(url, lifetime.signal, requireCurrent);
					} catch (error) {
						if (issued === undefined) {
							finish(privateReviewFailure(error));
						}
					}
				})();
			}
		}
	} catch (error) {
		finish(privateReviewFailure(error));
	}
	const failure = await outcome.promise;
	try {
		const [closed] = await Promise.allSettled([Promise.try(() => listener?.close()), opening]);
		if (closed.status === "rejected") {
			const disposal = privateReviewFailure(closed.reason);
			throw failure === undefined
				? disposal
				: new AggregateError([failure, disposal], "Private draft form and listener disposal failed", {
						cause: failure,
					});
		}
	} finally {
		request.signal.removeEventListener("abort", cancel);
		removePairing?.();
		releaseExpiry?.();
	}
	if (failure !== undefined) {
		throw failure;
	}
}
