import type { Capabilities, EventBusLike, FailureCode, OfferV1, Result } from "./types.ts";

export const DISCOVER = "pi-artefacts:discover:v1";
export const RUNTIME = "pi-artefacts:runtime:v1";
const maximumWaitMs = 30_000;
const abortedDescriptor = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted");

function data(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function nonemptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isSignal(value: unknown): value is Readonly<AbortSignal> {
	if (!(value instanceof AbortSignal)) {
		return false;
	}
	const aborted: unknown = abortedDescriptor?.get?.call(value);
	return typeof aborted === "boolean";
}

function isAborted(signal: Readonly<AbortSignal>): boolean {
	return abortedDescriptor?.get?.call(signal) !== false;
}

function stringArray(value: unknown, choices: readonly string[]): boolean {
	if (!Array.isArray(value)) {
		return false;
	}
	const length = data(value, "length");
	if (typeof length !== "number" || length > choices.length) {
		return false;
	}
	const seen = new Set<string>();
	for (let index = 0; index < length; index += 1) {
		const item = data(value, String(index));
		if (typeof item !== "string" || !choices.includes(item) || seen.has(item)) {
			return false;
		}
		seen.add(item);
	}
	return true;
}

function isCapabilities(value: unknown): value is Capabilities {
	if (!stringArray(data(value, "formats"), ["html"])) {
		return false;
	}
	if (!stringArray(data(value, "exportFormats"), ["html-static", "html-interactive", "png", "pdf"])) {
		return false;
	}
	const chromium = data(value, "chromium");
	if (chromium !== "available" && chromium !== "unavailable") {
		return false;
	}
	const limits = data(value, "limits");
	for (const key of ["files", "versionBytes", "versions", "readBytes", "feedbackBytes"]) {
		const limit = data(limits, key);
		if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0) {
			return false;
		}
	}
	return true;
}

/** This checks compatibility, not provider identity or trust. Offered getters and methods are not called. */
export function isOfferV1(value: unknown): value is OfferV1 {
	try {
		return (
			data(value, "service") === "pi-artefacts" &&
			data(value, "apiMajor") === 1 &&
			nonemptyString(data(value, "instanceId")) &&
			nonemptyString(data(value, "runtimeId")) &&
			isSignal(data(value, "signal")) &&
			isCapabilities(data(value, "capabilities")) &&
			typeof data(value, "connect") === "function"
		);
	} catch {
		return false;
	}
}

function isAvailableNotice(value: unknown): boolean {
	try {
		return (
			data(value, "service") === "pi-artefacts" &&
			data(value, "apiMajor") === 1 &&
			nonemptyString(data(value, "instanceId")) &&
			nonemptyString(data(value, "runtimeId")) &&
			data(value, "status") === "available"
		);
	} catch {
		return false;
	}
}

type DiscoveryFailureCode = Extract<
	FailureCode,
	"unavailable" | "incompatible" | "ambiguous" | "cancelled" | "invalid_input" | "stale_runtime"
>;

function failure(code: DiscoveryFailureCode): Result<never> {
	const messages: Readonly<Record<DiscoveryFailureCode, string>> = {
		unavailable: "No artefact runtime is available.",
		incompatible: "An incompatible artefact provider responded.",
		ambiguous: "Multiple artefact runtimes responded.",
		cancelled: "Discovery was cancelled.",
		invalid_input: "Discovery wait must be between 0 and 30000 milliseconds.",
		stale_runtime: "The artefact runtime has been disposed.",
	};
	return { ok: false, error: { code, message: messages[code], retryable: code === "unavailable" } };
}

function bindLifetime(offer: OfferV1): OfferV1 {
	const { signal, connect } = offer;
	return {
		service: "pi-artefacts",
		apiMajor: 1,
		instanceId: offer.instanceId,
		runtimeId: offer.runtimeId,
		signal,
		capabilities: offer.capabilities,
		connect(input) {
			if (isAborted(signal)) {
				return failure("stale_runtime");
			}
			return connect.call(offer, input);
		},
	};
}

type OfferCollection =
	| { readonly kind: "offer"; readonly value: OfferV1 }
	| { readonly kind: "empty" | "invalid" | "multiple" | "disposed" };

function collect(bus: EventBusLike): OfferCollection {
	const offers: OfferV1[] = [];
	let accepting = true;
	let incompatible = false;
	try {
		bus.emit(DISCOVER, {
			offer(value: unknown): void {
				if (!accepting) {
					return;
				}
				if (!isOfferV1(value)) {
					incompatible = true;
					return;
				}
				const duplicate = offers.some(
					(candidate) =>
						candidate.instanceId === value.instanceId &&
						candidate.runtimeId === value.runtimeId &&
						candidate.signal === value.signal &&
						candidate.connect === value.connect,
				);
				if (!duplicate) {
					offers.push(value);
				}
			},
		});
	} finally {
		accepting = false;
	}
	if (incompatible) {
		return { kind: "invalid" };
	}
	if (offers.length > 1) {
		return { kind: "multiple" };
	}
	const [offer] = offers;
	if (offer === undefined) {
		return { kind: "empty" };
	}
	if (isAborted(offer.signal)) {
		return { kind: "disposed" };
	}
	return { kind: "offer", value: bindLifetime(offer) };
}

class UnexpectedDiscoveryStateError extends Error {
	readonly state: never;

	constructor(state: never) {
		super("Unexpected artefact discovery state.");
		this.name = "UnexpectedDiscoveryStateError";
		this.state = state;
	}
}

class DiscoveryBusError extends Error {
	constructor(cause: Readonly<Error>) {
		super("The artefact discovery event bus failed.", { cause });
		this.name = "DiscoveryBusError";
	}
}

/**
 * Only synchronous offers count. Availability notices trigger a fresh synchronous discovery.
 * Waiting defaults to zero; explicit waits must be finite and between 0 and 30,000 milliseconds.
 */
export function discover(
	bus: EventBusLike,
	options: { readonly waitMs?: number; readonly signal?: Readonly<AbortSignal> } = {},
): Promise<Result<OfferV1>> {
	const waitMs = options.waitMs ?? 0;
	if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > maximumWaitMs) {
		return Promise.resolve(failure("invalid_input"));
	}
	const { signal } = options;
	if (signal !== undefined && isAborted(signal)) {
		return Promise.resolve(failure("cancelled"));
	}

	const { promise, resolve, reject } = Promise.withResolvers<Result<OfferV1>>();
	let finished = false;
	let collecting = false;
	let timer: ReturnType<typeof setTimeout> | undefined = undefined;
	let retryTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	let unsubscribe: (() => void) | undefined = undefined;

	function cleanup(): void {
		finished = true;
		if (timer !== undefined) {
			clearTimeout(timer);
		}
		if (retryTimer !== undefined) {
			clearTimeout(retryTimer);
		}
		unsubscribe?.();
		signal?.removeEventListener("abort", abort);
	}

	function finish(result: Result<OfferV1>): void {
		if (finished) {
			return;
		}
		cleanup();
		resolve(result);
	}

	function abort(): void {
		finish(failure("cancelled"));
	}

	function fail(error: unknown): void {
		cleanup();
		reject(new DiscoveryBusError(error instanceof Error ? error : new Error("The event bus threw a non-Error value.")));
	}

	function attempt(): void {
		if (finished) {
			return;
		}
		if (collecting) {
			if (waitMs > 0 && retryTimer === undefined) {
				retryTimer = setTimeout(() => {
					retryTimer = undefined;
					attempt();
				}, 0);
			}
			return;
		}
		collecting = true;
		try {
			const result = collect(bus);
			if (finished) {
				return;
			}
			switch (result.kind) {
				case "offer": {
					finish({ ok: true, value: result.value });
					break;
				}
				case "empty": {
					if (waitMs === 0) {
						finish(failure("unavailable"));
					}
					break;
				}
				case "invalid": {
					finish(failure("incompatible"));
					break;
				}
				case "multiple": {
					finish(failure("ambiguous"));
					break;
				}
				case "disposed": {
					finish(failure("stale_runtime"));
					break;
				}
				default: {
					throw new UnexpectedDiscoveryStateError(result);
				}
			}
		} catch (error: unknown) {
			fail(error);
		} finally {
			collecting = false;
		}
	}

	try {
		unsubscribe = bus.on(RUNTIME, (notice) => {
			if (isAvailableNotice(notice)) {
				attempt();
			}
		});
		signal?.addEventListener("abort", abort, { once: true });
		if (signal !== undefined && isAborted(signal)) {
			abort();
			return promise;
		}
		if (waitMs > 0) {
			timer = setTimeout(() => {
				finish(failure("unavailable"));
			}, waitMs);
		}
		attempt();
	} catch (error: unknown) {
		fail(error);
	}
	return promise;
}
