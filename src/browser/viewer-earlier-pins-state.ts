import type {
	EarlierAuthorityLoss,
	EarlierCapability,
	EarlierComment,
	EarlierPin,
	EarlierQuote,
	EarlierResult,
	PlacementResult,
	QuotePlacementResult,
} from "./viewer-earlier-pins-input.ts";

interface Continuation {
	readonly view: string;
	readonly cursor: string;
}

interface Batch {
	readonly pins: readonly EarlierComment[];
	readonly continuation?: Continuation;
}

type Resting =
	| { readonly kind: "open"; readonly status: string }
	| { readonly kind: "paged"; readonly status: string; readonly batch: Batch };

interface Waiting {
	readonly kind: "waiting";
	readonly status: string;
}

type IdlePresentation = Resting | Waiting | { readonly kind: "closed"; readonly resting: Resting };
type RetiredPresentation = Waiting | { readonly kind: "closed" | "open" };

export interface EarlierRead {
	readonly capability: EarlierCapability;
	readonly page:
		| { readonly kind: "newest"; readonly view: string }
		| ({ readonly kind: "continuation" } & Continuation);
}

type EarlierState =
	| { readonly kind: "idle"; readonly presentation: IdlePresentation }
	| { readonly kind: "reading"; readonly read: EarlierRead; readonly prior: Resting }
	| {
			readonly kind: "draining";
			readonly read: EarlierRead;
			readonly cancellationRequested: boolean;
			readonly presentation: RetiredPresentation;
	  }
	| {
			readonly kind: "loss-pending";
			readonly read: EarlierRead;
			readonly reason: EarlierAuthorityLoss;
			readonly prior: Resting;
	  };

export interface EarlierContext {
	readonly visible: boolean;
	readonly capability: EarlierCapability | undefined;
	readonly selectedIdle: boolean;
}

type PlacementEvent =
	| { readonly kind: "placement"; readonly pin: EarlierPin; readonly result: PlacementResult }
	| { readonly kind: "quote-placement"; readonly quote: EarlierQuote; readonly result: QuotePlacementResult };

export type EarlierEvent =
	| { readonly kind: "clear" | "hide" | "collapse" | "disclosure" | "sync" | "resume" | "page" }
	| PlacementEvent
	| { readonly kind: "settled"; readonly read: EarlierRead; readonly result: EarlierResult };

export type EarlierEffect =
	| { readonly kind: "read" | "abort"; readonly read: EarlierRead }
	| { readonly kind: "resume" }
	| { readonly kind: "lose-authority"; readonly reason: EarlierAuthorityLoss };

interface Transition {
	readonly state: EarlierState;
	readonly effect?: EarlierEffect;
}

type Disclosure = "comments" | "earlier";

const emptyPins: readonly EarlierComment[] = [];
const blank: Resting = { kind: "open", status: "" };
const reading = "Reading earlier comments…";
export const initialEarlierState: EarlierState = { kind: "idle", presentation: { kind: "closed", resting: blank } };

function idle(presentation: IdlePresentation): EarlierState {
	return { kind: "idle", presentation };
}

export function earlierDisclosureClosed(
	current: Readonly<Record<Disclosure, boolean>>,
	records: readonly { readonly disclosure: Disclosure; readonly wasOpen: boolean }[],
): boolean {
	const open = { ...current };
	// Mutation records give the old value only; walk backwards from the final attributes.
	for (const { disclosure, wasOpen } of records.toReversed()) {
		if (wasOpen && !open[disclosure]) {
			return true;
		}
		open[disclosure] = wasOpen;
	}
	return false;
}

function admitPager(
	state: EarlierState,
	context: EarlierContext,
): { readonly resting: Resting; readonly capability: EarlierCapability } | undefined {
	if (state.kind !== "idle" || !context.visible || !context.capability || !context.selectedIdle) {
		return undefined;
	}
	const { presentation } = state;
	return presentation.kind === "open" || presentation.kind === "paged"
		? { resting: presentation, capability: context.capability }
		: undefined;
}

function displayOf(state: EarlierState): Resting | Waiting {
	if (state.kind === "reading" || state.kind === "loss-pending") {
		return { ...state.prior, status: reading };
	}
	if (state.kind === "draining") {
		return state.presentation.kind === "waiting" ? state.presentation : blank;
	}
	return state.presentation.kind === "closed" ? state.presentation.resting : state.presentation;
}

export function earlierPresentation(state: EarlierState, context: EarlierContext) {
	const display = displayOf(state);
	const batch = display.kind === "paged" ? display.batch : undefined;
	return {
		pins: batch?.pins ?? emptyPins,
		status: display.status,
		more: batch?.continuation !== undefined,
		disabled: admitPager(state, context) === undefined,
	};
}

function close(state: EarlierState, reset: boolean): EarlierState {
	if (state.kind === "reading") {
		// Losing presentation rights does not free a live read that may still consume its cursor.
		return { kind: "draining", read: state.read, cancellationRequested: false, presentation: { kind: "closed" } };
	}
	if (state.kind === "draining") {
		return { ...state, presentation: { kind: "closed" } };
	}
	if (state.kind === "loss-pending" || reset || state.presentation.kind === "waiting") {
		return initialEarlierState;
	}
	return state.presentation.kind === "closed" ? state : idle({ kind: "closed", resting: state.presentation });
}

function cancel(state: EarlierState): Transition {
	if (state.kind !== "draining" || state.cancellationRequested) {
		return { state };
	}
	return {
		state: { ...state, cancellationRequested: true },
		effect: { kind: "abort", read: state.read },
	};
}

function queueResume(state: EarlierState): Transition {
	if ((state.kind === "idle" && state.presentation.kind === "waiting") || state.kind === "loss-pending") {
		return { state, effect: { kind: "resume" } };
	}
	return { state };
}

function sync(state: EarlierState, context: EarlierContext): Transition {
	if (
		state.kind !== "idle" &&
		state.read.capability !== context.capability &&
		(state.kind !== "draining" || !state.cancellationRequested)
	) {
		const retired = close(state, false);
		if (!context.visible || (state.kind === "draining" && state.presentation.kind === "closed")) {
			return cancel(retired);
		}
		return retired.kind === "draining"
			? cancel({ ...retired, presentation: { kind: "open" } })
			: { state: idle(blank) };
	}
	return context.visible ? queueResume(state) : { state: close(state, false) };
}

function disclose(state: EarlierState, context: EarlierContext): Transition {
	if (!context.visible) {
		return sync(state, context);
	}
	const waiting: Waiting = {
		kind: "waiting",
		status: context.capability ? reading : "Pair with Pi to read earlier comments.",
	};
	if (state.kind === "idle") {
		if (state.presentation.kind === "closed") {
			const { resting } = state.presentation;
			return sync(idle(resting.kind === "paged" ? resting : waiting), context);
		}
		if (state.presentation.kind === "waiting") {
			return sync(idle(waiting), context);
		}
	}
	if (state.kind === "draining" && state.presentation.kind !== "open") {
		return sync({ ...state, presentation: waiting }, context);
	}
	return sync(state, context);
}

function startRead(resting: Resting, capability: EarlierCapability, freshView: () => string): Transition {
	const continuation = resting.kind === "paged" ? resting.batch.continuation : undefined;
	const read: EarlierRead = {
		capability,
		page: continuation ? { kind: "continuation", ...continuation } : { kind: "newest", view: freshView() },
	};
	return { state: { kind: "reading", read, prior: resting }, effect: { kind: "read", read } };
}

function loseAuthority(reason: EarlierAuthorityLoss): Transition {
	return { state: idle(blank), effect: { kind: "lose-authority", reason } };
}

function resume(state: EarlierState, context: EarlierContext, freshView: () => string): Transition {
	if (state.kind === "loss-pending") {
		if (!context.visible || state.read.capability !== context.capability) {
			return sync(state, context);
		}
		return context.selectedIdle ? loseAuthority(state.reason) : { state };
	}
	if (
		state.kind === "idle" &&
		state.presentation.kind === "waiting" &&
		context.visible &&
		context.capability &&
		context.selectedIdle
	) {
		return startRead(blank, context.capability, freshView);
	}
	return { state };
}

function settle(state: EarlierState, read: EarlierRead, result: EarlierResult, context: EarlierContext): Transition {
	if ((state.kind !== "reading" && state.kind !== "draining") || state.read !== read) {
		return { state };
	}
	if (!context.visible) {
		return { state: initialEarlierState };
	}
	if (state.kind === "draining") {
		if (state.presentation.kind === "closed") {
			return { state: initialEarlierState };
		}
		return queueResume(idle(state.presentation.kind === "waiting" ? state.presentation : blank));
	}
	if (read.capability !== context.capability) {
		return { state: idle(blank) };
	}
	if (result.kind === "binding-changed" || result.kind === "unavailable") {
		return context.selectedIdle
			? loseAuthority(result.kind)
			: { state: { kind: "loss-pending", read, prior: state.prior, reason: result.kind } };
	}
	if (result.kind === "page") {
		const continuation = result.cursor === undefined ? undefined : { view: read.page.view, cursor: result.cursor };
		const emptyStatus =
			continuation || read.page.kind === "continuation"
				? "No comments in this part of checked history."
				: "No comments in checked history.";
		const status = result.pins.length > 0 ? "" : emptyStatus;
		const batch = { pins: result.pins, ...(continuation ? { continuation } : {}) };
		return { state: idle({ kind: "paged", status, batch }) };
	}
	if (result.kind === "conflict") {
		// The slot refusal happens before the checked continuation can be consumed.
		const label = read.page.kind === "continuation" ? "More earlier comments" : "Newest earlier comments";
		return { state: idle({ ...state.prior, status: `An earlier read is still finishing. Try again with ${label}.` }) };
	}
	return {
		state: idle({ kind: "open", status: "Could not read checked history. Start again with Newest earlier comments." }),
	};
}

function applyPlacement(state: EarlierState, event: PlacementEvent, context: EarlierContext): Transition {
	if (state.kind !== "idle" || state.presentation.kind !== "paged" || !context.visible || !context.capability) {
		return { state };
	}
	const { batch } = state.presentation;
	const original = event.kind === "placement" ? event.pin : event.quote;
	if (!batch.pins.includes(original)) {
		return { state };
	}
	const { result } = event;
	if (result.kind === "binding-changed" || result.kind === "unavailable") {
		return loseAuthority(result.kind);
	}
	function replace(updated: EarlierComment, status: string): Transition {
		const pins = batch.pins.map((row) => (row === original ? updated : row));
		return { state: idle({ kind: "paged", status, batch: { ...batch, pins } }) };
	}
	if (event.kind === "placement" && result.kind === "placed") {
		const { kind, annotationId, version, comment, delivery } = event.pin;
		const updated = {
			kind,
			annotationId,
			version,
			comment,
			...(delivery ? { delivery } : {}),
			placement: result.placement,
			point: result.point,
		};
		return replace(updated, "Pin placed on this version.");
	}
	if (event.kind === "quote-placement" && result.kind === "placed-quote") {
		const match = { kind: "confirmed" as const, range: result.range };
		return replace({ ...event.quote, placement: result.placement, match }, "Passage placed on this version.");
	}
	const target = event.kind === "placement" ? "pin" : "passage";
	const message =
		result.kind === "stale" ? "This placement is out of date." : `Could not verify the ${target} placement.`;
	return { state: idle({ kind: "open", status: `${message} Start again with Newest earlier comments.` }) };
}

export function transitionEarlier(
	state: EarlierState,
	event: EarlierEvent,
	context: EarlierContext,
	freshView: () => string,
): Transition {
	switch (event.kind) {
		case "quote-placement":
		case "placement": {
			return applyPlacement(state, event, context);
		}
		case "settled": {
			return settle(state, event.read, event.result, context);
		}
		case "collapse":
		case "hide": {
			return { state: close(state, event.kind === "hide") };
		}
		case "clear": {
			return cancel(close(state, true));
		}
		case "sync": {
			return sync(state, context);
		}
		case "disclosure": {
			return disclose(state, context);
		}
		case "resume": {
			return resume(state, context, freshView);
		}
		case "page": {
			const input = admitPager(state, context);
			return input ? startRead(input.resting, input.capability, freshView) : { state };
		}
		default: {
			throw new TypeError("Unexpected Earlier comments event.");
		}
	}
}
