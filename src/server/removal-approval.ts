import { parseIdentifier } from "../api/identifiers.ts";
import { appDataInspectionSelection } from "../domain/app-data-selection.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import {
	removalApprovalAcknowledgement,
	removalApprovalForm,
	removalApprovalResponse,
	removalCancellationAcknowledgement,
} from "./removal-approval-view.ts";
import type { RemovalApprovalDisplay, RemovalApprovalResponse } from "./removal-approval-view.ts";

export type { RemovalApprovalDisplay } from "./removal-approval-view.ts";

export type RemovalApprovalDecision = "approved" | "cancelled" | "expired";

export interface RemovalApprovalRequest {
	readonly display: RemovalApprovalDisplay;
	readonly signal: Readonly<AbortSignal>;
	readonly requireCurrent: () => void;
	/** Report an owned failure independently of the decision and its delivery; the opener can call this late. */
	readonly diagnose: (error: Readonly<Error>) => void;
	/** Call admit synchronously inside the checked display fence; return only after that scope has drained. */
	readonly admitForm: (admit: () => void, signal: Readonly<AbortSignal>) => Promise<void>;
}

export type RemovalApprovalPresenter = (request: RemovalApprovalRequest) => Promise<RemovalApprovalDecision>;

export interface RemovalApprovalHost {
	/** The opener owns cleanup and is not joined. Use the exact signal reason for cancellation. */
	readonly open: (url: string, signal: Readonly<AbortSignal>, requireCurrent: () => void) => Promise<void>;
	readonly monotonicNow: () => number;
	readonly scheduleExpiry: (expire: () => void, delayMs: number) => () => void;
}

export interface RemovalApprovalExchange {
	readonly method: string;
	readonly target: string;
	readonly rawHeaders: readonly string[];
	readonly disconnected: Readonly<AbortSignal>;
	readonly readBody: (length: number) => Promise<string>;
	readonly respond: (response: RemovalApprovalResponse) => Promise<boolean>;
}

export type RemovalApprovalListener = (handler: (exchange: RemovalApprovalExchange) => Promise<void>) => Promise<{
	readonly origin: string;
	readonly close: () => Promise<void>;
}>;

export interface RemovalApprovalDependencies extends RemovalApprovalHost {
	readonly listen: RemovalApprovalListener;
	readonly capability: () => string;
}

export class RemovalApprovalError extends Error {
	constructor(message: string, cause?: unknown) {
		super(message, { cause });
		this.name = "RemovalApprovalError";
	}
}

function checkedDisplay(value: unknown): RemovalApprovalDisplay {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["selection", "operationId"]]);
		const operationId = fields.get("operationId");
		const parsed = parseIdentifier(
			"operation",
			typeof operationId === "string" && operationId.length === 46 ? operationId : undefined,
		);
		if (!parsed.ok) {
			throw new InputValidationError("Invalid application data removal operation identifier");
		}
		return { selection: appDataInspectionSelection(fields.get("selection")), operationId: parsed.value };
	});
}

function headersMatch(headers: readonly string[], expected: Readonly<Record<string, string | undefined>>): boolean {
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

function approvalPaths(capability: () => string): { readonly review: string; readonly decision: string } {
	const reviewKey = capability();
	const decisionKey = capability();
	if (
		![reviewKey, decisionKey].every((key) => key.length === 64 && /^[a-f0-9]+$/u.test(key)) ||
		reviewKey === decisionKey
	) {
		throw new RemovalApprovalError("Could not establish distinct approval capabilities");
	}
	return { review: `/review/${reviewKey}`, decision: `/decision/${decisionKey}` };
}

function loopbackHost(origin: string): string {
	const target = URL.parse(origin);
	if (target === null || origin !== target.origin || !origin.startsWith("http://127.0.0.1:") || target.port === "0") {
		throw new RemovalApprovalError("Expected an ephemeral IPv4 loopback approval origin");
	}
	return target.host;
}

function approvalFailure(error: unknown): Error {
	return Error.isError(error) ? error : new RemovalApprovalError("Application data approval failed", error);
}

const REMOVAL_APPROVAL_TIMEOUT_MS = 2 * 60_000;

const unavailable = removalApprovalResponse(404, "No approval is available for this request.");
const acknowledgement = removalApprovalResponse(200, removalApprovalAcknowledgement);
const cancellationAcknowledgement = removalApprovalResponse(200, removalCancellationAcknowledgement);
const removalBody = "decision=remove";
const cancellationBody = "decision=cancel";

type Outcome = RemovalApprovalDecision | Readonly<Error>;
type FormPhase = "waiting" | "admitting" | "issued" | "responding";

export async function presentRemovalApproval(
	request: RemovalApprovalRequest,
	dependencies: RemovalApprovalDependencies,
): Promise<RemovalApprovalDecision> {
	if (request.signal.aborted) {
		return "cancelled";
	}
	const display = checkedDisplay(request.display);
	const paths = approvalPaths(dependencies.capability);
	const deadline = dependencies.monotonicNow() + REMOVAL_APPROVAL_TIMEOUT_MS;
	const lifetime = new AbortController();
	const inactive = new RemovalApprovalError("The application data approval is no longer active");
	const outcome = Promise.withResolvers<Outcome>();
	let listener: Awaited<ReturnType<RemovalApprovalListener>> | undefined = undefined;
	let host: string | undefined = undefined;
	let releaseExpiry: (() => void) | undefined = undefined;
	let phase: FormPhase = "waiting";
	let handedOff = false;
	let submittedRemoval = false;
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
	const releaseRemoval = () => {
		if (handedOff && submittedRemoval && !lifetime.signal.aborted) {
			requireCurrent();
			finish("approved");
		}
	};

	const handle = async (exchange: RemovalApprovalExchange): Promise<void> => {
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
			const form = removalApprovalResponse(
				200,
				removalApprovalForm(display, paths.decision),
				`${origin}${paths.decision}`,
			);
			try {
				let admitted = false;
				await request.admitForm(() => {
					signal.throwIfAborted();
					requireCurrent();
					admitted = true;
				}, signal);
				if (!admitted) {
					throw new RemovalApprovalError("The approval form was not admitted in the checked scope");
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
		if (
			phase !== "issued" ||
			exchange.method !== "POST" ||
			exchange.target !== paths.decision ||
			!headersMatch(exchange.rawHeaders, {
				...common,
				origin,
				"content-type": "application/x-www-form-urlencoded",
				"content-length": String(removalBody.length),
			})
		) {
			await exchange.respond(unavailable);
			return;
		}
		const body = await exchange.readBody(removalBody.length);
		if (
			phase !== "issued" ||
			lifetime.signal.aborted ||
			expireIfElapsed() ||
			exchange.disconnected.aborted ||
			(body !== removalBody && body !== cancellationBody)
		) {
			await exchange.respond(unavailable);
			return;
		}
		phase = "responding";
		try {
			requireCurrent();
			const cancellation = body === cancellationBody;
			const sent = await exchange.respond(cancellation ? cancellationAcknowledgement : acknowledgement);
			if (lifetime.signal.aborted || expireIfElapsed()) {
				return;
			}
			if (!sent || cancellation) {
				cancel();
				return;
			}
			submittedRemoval = true;
			releaseRemoval();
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
					host = loopbackHost(listener.origin);
					const url = `${listener.origin}${paths.review}`;
					void (async () => {
						try {
							requireCurrent();
							await dependencies.open(url, lifetime.signal, requireCurrent);
							if (!lifetime.signal.aborted) {
								requireCurrent();
								handedOff = true;
								releaseRemoval();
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
					: new AggregateError([result, disposal], "Application data approval and listener disposal failed", {
							cause: result,
						});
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
