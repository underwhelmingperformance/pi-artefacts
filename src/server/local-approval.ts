import {
	approvalAcknowledgement,
	approvalDecisionBody,
	approvalFormPage,
	approvalResponse,
	cancellationAcknowledgement,
	cancellationDecisionBody,
} from "./local-approval-view.ts";
import type { LocalApprovalResponse, LocalApprovalView } from "./local-approval-view.ts";

export type LocalApprovalDecision = "approved" | "cancelled" | "expired";

export interface LocalApprovalRequest<Display> {
	readonly display: Display;
	readonly signal: Readonly<AbortSignal>;
	readonly requireCurrent: () => void;
	/** Report an owned failure independently of the decision and its delivery; the opener can call this late. */
	readonly diagnose: (error: Readonly<Error>) => void;
	/** Call admit synchronously inside the checked display fence; return only after that scope has drained. */
	readonly admitForm: (admit: () => void, signal: Readonly<AbortSignal>) => Promise<void>;
}

export interface LocalApprovalHost {
	/** The opener owns cleanup and is not joined. Use the exact signal reason for cancellation. */
	readonly open: (url: string, signal: Readonly<AbortSignal>, requireCurrent: () => void) => Promise<void>;
	readonly monotonicNow: () => number;
	readonly scheduleExpiry: (expire: () => void, delayMs: number) => () => void;
}

export interface LocalApprovalExchange {
	readonly method: string;
	readonly target: string;
	readonly rawHeaders: readonly string[];
	readonly disconnected: Readonly<AbortSignal>;
	readonly readBody: (length: number) => Promise<string>;
	readonly respond: (response: LocalApprovalResponse, signal?: Readonly<AbortSignal>) => Promise<boolean>;
}

export type LocalApprovalListener = (handler: (exchange: LocalApprovalExchange) => Promise<void>) => Promise<{
	readonly origin: string;
	readonly close: () => Promise<void>;
}>;

export interface LocalApprovalDependencies extends LocalApprovalHost {
	readonly listen: LocalApprovalListener;
	readonly capability: () => string;
}

export type LocalApprovalFailure = new (message: string, cause?: unknown) => Error;

interface LocalApprovalPlan<Display> {
	readonly view: LocalApprovalView<Display>;
	readonly checkDisplay: (value: unknown) => Display;
	readonly Failure: LocalApprovalFailure;
	readonly messages: {
		readonly inactive: string;
		readonly unexpectedFailure: string;
		readonly failureWithDisposal: string;
	};
}

export function headersMatch(
	headers: readonly string[],
	expected: Readonly<Record<string, string | undefined>>,
): boolean {
	const fields = new Map<string, string>();
	for (let index = 0; index < headers.length; index += 2) {
		const name = headers[index]?.toLowerCase();
		if (name !== undefined && Object.hasOwn(expected, name)) {
			const value = headers[index + 1];
			if (value === undefined || value !== expected[name] || fields.has(name)) {
				return false;
			}
			fields.set(name, value);
		}
	}
	return Object.entries(expected).every(([name, value]) => fields.get(name) === value);
}

export function approvalPaths(
	capability: () => string,
	Failure: LocalApprovalFailure,
): { readonly review: string; readonly decision: string } {
	const reviewKey = capability();
	const decisionKey = capability();
	if (
		![reviewKey, decisionKey].every((key) => key.length === 64 && /^[a-f0-9]+$/u.test(key)) ||
		reviewKey === decisionKey
	) {
		throw new Failure("Could not establish distinct approval capabilities");
	}
	return { review: `/review/${reviewKey}`, decision: `/decision/${decisionKey}` };
}

export function loopbackHost(origin: string, Failure: LocalApprovalFailure): string {
	const target = URL.parse(origin);
	if (target === null || origin !== target.origin || !origin.startsWith("http://127.0.0.1:") || target.port === "0") {
		throw new Failure("Expected an ephemeral IPv4 loopback approval origin");
	}
	return target.host;
}

const LOCAL_APPROVAL_TIMEOUT_MS = 2 * 60_000;

const unavailable = approvalResponse(404, "No approval is available for this request.");
const acknowledgement = approvalResponse(200, approvalAcknowledgement);

type Outcome = LocalApprovalDecision | Readonly<Error>;
type FormPhase = "waiting" | "admitting" | "issued" | "responding";

export async function presentLocalApproval<Display>(
	request: LocalApprovalRequest<Display>,
	dependencies: LocalApprovalDependencies,
	plan: LocalApprovalPlan<Display>,
): Promise<LocalApprovalDecision> {
	if (request.signal.aborted) {
		return "cancelled";
	}
	const { view, Failure, messages } = plan;
	const { action } = view;
	if (typeof action !== "string" || !/^[a-z]+$/u.test(action)) {
		throw new Failure("The approval action must be a nonempty string of lowercase ASCII letters");
	}
	const approvalBody = approvalDecisionBody(action);
	if (approvalBody === cancellationDecisionBody) {
		throw new Failure("The approval action is reserved for cancellation");
	}
	const display = plan.checkDisplay(request.display);
	const paths = approvalPaths(dependencies.capability, Failure);
	const deadline = dependencies.monotonicNow() + LOCAL_APPROVAL_TIMEOUT_MS;
	const bodyLengths = new Set([approvalBody.length, cancellationDecisionBody.length]);
	const cancelledAcknowledgement = approvalResponse(200, cancellationAcknowledgement(view.cancellationMessage));
	const lifetime = new AbortController();
	const inactive = new Failure(messages.inactive);
	const outcome = Promise.withResolvers<Outcome>();
	let listener: Awaited<ReturnType<LocalApprovalListener>> | undefined = undefined;
	let host: string | undefined = undefined;
	let releaseExpiry: (() => void) | undefined = undefined;
	let phase: FormPhase = "waiting";
	let handedOff = false;
	let submittedApproval = false;
	const approvalFailure = (error: unknown): Error =>
		Error.isError(error) ? error : new Failure(messages.unexpectedFailure, error);
	const diagnose = (error: Readonly<Error>) => {
		try {
			request.diagnose(error);
		} catch {
			// Diagnostic observers cannot replace the decision or reject the detached opener.
		}
	};
	const finish = (result: Outcome) => {
		if (!lifetime.signal.aborted) {
			outcome.resolve(result);
			lifetime.abort(inactive);
		}
	};
	const cancel = () => {
		finish("cancelled");
	};
	const expire = () => {
		finish("expired");
	};
	const deadlineElapsed = () => dependencies.monotonicNow() >= deadline;
	const expireIfElapsed = (): boolean => {
		if (!deadlineElapsed()) {
			return false;
		}
		expire();
		return true;
	};
	const requireActive = () => {
		if (lifetime.signal.aborted || request.signal.aborted || expireIfElapsed()) {
			throw inactive;
		}
	};
	const requireCurrent = () => {
		requireActive();
		request.requireCurrent();
		requireActive();
	};
	const releaseApproval = () => {
		if (handedOff && submittedApproval && !lifetime.signal.aborted) {
			requireCurrent();
			finish("approved");
		}
	};

	const handle = async (exchange: LocalApprovalExchange): Promise<void> => {
		if (
			host === undefined ||
			listener === undefined ||
			lifetime.signal.aborted ||
			expireIfElapsed() ||
			exchange.disconnected.aborted
		) {
			await exchange.respond(unavailable);
			return;
		}
		const { origin } = listener;
		const common = { host, "transfer-encoding": undefined, "content-encoding": undefined, expect: undefined };
		if (
			phase === "waiting" &&
			exchange.method === "GET" &&
			exchange.target === paths.review &&
			headersMatch(exchange.rawHeaders, {
				...common,
				origin: undefined,
				"content-type": undefined,
				"content-length": undefined,
			})
		) {
			phase = "admitting";
			exchange.disconnected.addEventListener("abort", cancel, { once: true });
			const signal = AbortSignal.any([lifetime.signal, exchange.disconnected]);
			try {
				const form = approvalResponse(
					200,
					approvalFormPage(view, display, paths.decision, action),
					`${origin}${paths.decision}`,
				);
				let admitted = false;
				await request.admitForm(() => {
					signal.throwIfAborted();
					requireCurrent();
					admitted = true;
				}, signal);
				if (!admitted) {
					throw new Failure("The approval form was not admitted in the checked scope");
				}
				signal.throwIfAborted();
				requireCurrent();
				const sent = await exchange.respond(form);
				if (lifetime.signal.aborted || expireIfElapsed()) {
					return;
				}
				if (sent) {
					phase = "issued";
				} else {
					cancel();
				}
			} catch (error) {
				try {
					await exchange.respond(unavailable);
				} finally {
					finish(approvalFailure(error));
				}
			} finally {
				exchange.disconnected.removeEventListener("abort", cancel);
			}
			return;
		}
		if (phase !== "issued" || exchange.method !== "POST" || exchange.target !== paths.decision) {
			await exchange.respond(unavailable);
			return;
		}
		const bodyLength = bodyLengths.values().find((length) =>
			headersMatch(exchange.rawHeaders, {
				...common,
				origin,
				"content-type": "application/x-www-form-urlencoded",
				"content-length": String(length),
			}),
		);
		if (bodyLength === undefined) {
			await exchange.respond(unavailable);
			return;
		}
		const body = await exchange.readBody(bodyLength);
		if (
			phase !== "issued" ||
			lifetime.signal.aborted ||
			expireIfElapsed() ||
			exchange.disconnected.aborted ||
			body.length !== bodyLength ||
			(body !== approvalBody && body !== cancellationDecisionBody)
		) {
			await exchange.respond(unavailable);
			return;
		}
		phase = "responding";
		try {
			requireCurrent();
			const cancellation = body === cancellationDecisionBody;
			const sent = await exchange.respond(cancellation ? cancelledAcknowledgement : acknowledgement);
			if (lifetime.signal.aborted || expireIfElapsed()) {
				return;
			}
			if (!sent || cancellation) {
				cancel();
				return;
			}
			submittedApproval = true;
			releaseApproval();
		} catch (error) {
			try {
				await exchange.respond(unavailable);
			} finally {
				finish(approvalFailure(error));
			}
		}
	};

	request.signal.addEventListener("abort", cancel, { once: true });
	let startupFailure: Error | undefined = undefined;
	try {
		if (request.signal.aborted) {
			cancel();
		} else {
			request.requireCurrent();
			const remaining = deadline - dependencies.monotonicNow();
			releaseExpiry = dependencies.scheduleExpiry(expire, Math.max(0, Math.ceil(remaining)));
			if (!lifetime.signal.aborted && !expireIfElapsed()) {
				listener = await dependencies.listen(handle);
				if (!lifetime.signal.aborted) {
					host = loopbackHost(listener.origin, Failure);
					const url = `${listener.origin}${paths.review}`;
					void (async () => {
						try {
							requireCurrent();
							await dependencies.open(url, lifetime.signal, requireCurrent);
							if (!lifetime.signal.aborted) {
								requireCurrent();
								handedOff = true;
								releaseApproval();
							}
						} catch (error) {
							if (!lifetime.signal.aborted) {
								finish(approvalFailure(error));
							} else if (error !== inactive) {
								diagnose(approvalFailure(error));
							}
						}
					})();
				}
			}
		}
	} catch (error) {
		startupFailure = approvalFailure(error);
		finish(startupFailure);
	}
	// Startup is owned and joined even if cancellation already settled the approval.
	const result = startupFailure ?? (await outcome.promise);
	try {
		const [closed] = await Promise.allSettled([Promise.try(() => listener?.close())]);
		if (closed.status === "rejected") {
			const disposal = approvalFailure(closed.reason);
			const failure =
				typeof result === "string"
					? disposal
					: new AggregateError([result, disposal], messages.failureWithDisposal, { cause: result });
			diagnose(failure);
			throw failure;
		}
	} finally {
		request.signal.removeEventListener("abort", cancel);
		releaseExpiry?.();
	}
	if (typeof result !== "string") {
		throw approvalFailure(result);
	}
	if (result === "approved") {
		if (request.signal.aborted) {
			return "cancelled";
		}
		if (deadlineElapsed()) {
			return "expired";
		}
		request.requireCurrent();
		if (request.signal.aborted) {
			return "cancelled";
		}
		return deadlineElapsed() ? "expired" : "approved";
	}
	return result;
}
