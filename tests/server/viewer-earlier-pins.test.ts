import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import {
	decodeEarlierCapability,
	decodeEarlierResult,
	decodeOriginalResult,
	decodePlacementResult,
	decodeQuoteMatch,
	decodeQuotePlacement,
} from "../../src/browser/viewer-earlier-pins-input.ts";
import {
	earlierDisclosureClosed,
	earlierPresentation,
	initialEarlierState,
	transitionEarlier,
} from "../../src/browser/viewer-earlier-pins-state.ts";
import type {
	EarlierContext,
	EarlierEffect,
	EarlierEvent,
	EarlierRead,
} from "../../src/browser/viewer-earlier-pins-state.ts";
import type { ElementPinPoint } from "../../src/domain/annotation-resolution.ts";

function capabilityToken(character: string) {
	const token = decodeEarlierCapability(character.repeat(64));
	assert.ok(token !== undefined);
	return token;
}

function annotationId(value: string) {
	const id = parseIdentifier("annotation", value);
	assert.ok(id.ok);
	return id.value;
}

const capability = capabilityToken("a");
const replacement = capabilityToken("b");
const firstView = "1".repeat(64);
const nextView = "2".repeat(64);
const cursor = "3".repeat(64);
const pin = {
	kind: "pin" as const,
	annotationId: annotationId("annotation_189cabd2-baf7-43c7-bc26-70b9a129b814"),
	version: 2,
	comment: "<em>Plain text</em>",
};
const placement = "4".repeat(64);
const target = { nodeId: "5".repeat(64), position: { x: 0, y: 1 } };
const offered = {
	...pin,
	delivery: "sent" as const,
	placement,
	candidates: [target.nodeId],
	position: target.position,
};
const other = { ...pin, annotationId: annotationId("annotation_189cabd2-baf7-43c7-bc26-70b9a129b815") };
const placed = { kind: "placed" as const, placement: "6".repeat(64), point: target };
const restart = "Could not read checked history. Start again with Newest earlier comments.";
const reading = "Reading earlier comments…";

const passage = { start: 5, end: 10, exact: "café!" };
const ambiguous = { ...pin, kind: "quote", exact: "Hello", placement, match: { kind: "ambiguous", count: 3 } } as const;
const confirmed = { kind: "placed-quote", range: passage, placement: placed.placement } as const;

function transitions() {
	let state = initialEarlierState;
	let context: EarlierContext = { visible: false, capability, selectedIdle: true };
	const views = [firstView, nextView];
	function send(event: EarlierEvent, changes: Partial<EarlierContext> = {}): EarlierEffect | undefined {
		context = { ...context, ...changes };
		const { state: next, effect } = transitionEarlier(state, event, context, () => {
			const view = views.shift();
			assert.ok(view !== undefined);
			return view;
		});
		state = next;
		return effect;
	}
	function started(event: "resume" | "page" = "resume"): EarlierRead {
		const effect = send({ kind: event });
		assert.ok(effect?.kind === "read");
		return effect.read;
	}
	function open(): EarlierRead {
		expect(send({ kind: "disclosure" }, { visible: true })).toStrictEqual({ kind: "resume" });
		return started();
	}
	return { send, started, open, display: () => earlierPresentation(state, context) };
}

function pageWithChoice() {
	const owner = transitions();
	owner.send({ kind: "settled", read: owner.open(), result: { kind: "page", pins: [offered, other], cursor } });
	return owner;
}

describe(transitionEarlier, () => {
	it("keeps the original passage and attaches the confirmed range only to the chosen row", () => {
		const owner = transitions();
		owner.send({ kind: "settled", read: owner.open(), result: { kind: "page", pins: [ambiguous, other], cursor } });
		const event = { kind: "quote-placement", quote: ambiguous, result: confirmed } as const;
		expect([
			owner.send(event),
			owner.send({ ...event, result: { kind: "stale" } }),
			owner.display(),
			owner.started("page"),
		]).toStrictEqual([
			undefined,
			undefined,
			{
				pins: [{ ...ambiguous, placement: confirmed.placement, match: { kind: "confirmed", range: passage } }, other],
				status: "Passage placed on this version.",
				more: true,
				disabled: false,
			},
			{ capability, page: { kind: "continuation", view: firstView, cursor } },
		]);
	});

	it("ignores a late quote placement after the page changes", () => {
		const owner = transitions();
		owner.send({ kind: "settled", read: owner.open(), result: { kind: "page", pins: [ambiguous], cursor } });
		owner.send({ kind: "settled", read: owner.started("page"), result: { kind: "page", pins: [other] } });
		expect([
			owner.send({ kind: "quote-placement", quote: ambiguous, result: { kind: "binding-changed" } }),
			owner.display(),
		]).toStrictEqual([undefined, { pins: [other], status: "", more: false, disabled: false }]);
	});

	it("replaces the chosen pin and keeps its neighbours and continuation", () => {
		const owner = pageWithChoice();
		expect([
			owner.send({ kind: "placement", pin: offered, result: placed }),
			owner.send({ kind: "placement", pin: offered, result: { kind: "stale" } }),
			owner.display(),
			owner.started("page"),
		]).toStrictEqual([
			undefined,
			undefined,
			{
				pins: [{ ...pin, delivery: "sent", point: target, placement: placed.placement }, other],
				status: "Pin placed on this version.",
				more: true,
				disabled: false,
			},
			{ capability, page: { kind: "continuation", view: firstView, cursor } },
		]);
	});

	it("ignores placement results for a different row, a hidden page or a page being replaced", () => {
		const owner = pageWithChoice();
		const event = { kind: "placement" as const, pin: offered, result: { kind: "binding-changed" as const } };
		expect([
			owner.send({ ...event, pin: { ...offered } }),
			owner.send(event, { visible: false }),
			owner.send({ kind: "collapse" }),
			owner.send(event, { visible: true }),
			owner.send({ kind: "disclosure" }),
			owner.display(),
			owner.started("page"),
			owner.send(event),
			owner.display(),
		]).toStrictEqual([
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ pins: [offered, other], status: "", more: true, disabled: false },
			{ capability, page: { kind: "continuation", view: firstView, cursor } },
			undefined,
			{ pins: [offered, other], status: reading, more: true, disabled: true },
		]);
	});

	it.each(["binding-changed", "unavailable"] as const)("withdraws authority on %s during placement", (reason) => {
		const owner = pageWithChoice();
		expect([owner.send({ kind: "placement", pin: offered, result: { kind: reason } }), owner.display()]).toStrictEqual([
			{ kind: "lose-authority", reason },
			{ pins: [], status: "", more: false, disabled: false },
		]);
	});

	it.each([
		["stale", "This placement is out of date."],
		["unverified", "Could not verify the pin placement."],
	] as const)("starts a fresh view when the placement is %s", (kind, message) => {
		const owner = pageWithChoice();
		expect([
			owner.send({ kind: "placement", pin: offered, result: { kind } }),
			owner.display(),
			owner.started("page"),
		]).toStrictEqual([
			undefined,
			{ pins: [], status: `${message} Start again with Newest earlier comments.`, more: false, disabled: false },
			{ capability, page: { kind: "newest", view: nextView } },
		]);
	});

	it("queues only explicit disclosure and yields to selected actions before resuming", () => {
		const owner = transitions();
		expect([
			owner.display(),
			owner.send({ kind: "sync" }, { visible: true }),
			owner.send({ kind: "resume" }),
		]).toStrictEqual([{ pins: [], status: "", more: false, disabled: true }, undefined, undefined]);
		expect([
			owner.send({ kind: "disclosure" }, { capability: undefined }),
			owner.display(),
			owner.send({ kind: "resume" }),
		]).toStrictEqual([
			{ kind: "resume" },
			{ pins: [], status: "Pair with Pi to read earlier comments.", more: false, disabled: true },
			undefined,
		]);
		expect([
			owner.send({ kind: "sync" }, { capability, selectedIdle: false }),
			owner.send({ kind: "resume" }),
			owner.send({ kind: "sync" }, { selectedIdle: true }),
			owner.started(),
			owner.display(),
		]).toStrictEqual([
			{ kind: "resume" },
			undefined,
			{ kind: "resume" },
			{ capability, page: { kind: "newest", view: firstView } },
			{ pins: [], status: reading, more: false, disabled: true },
		]);
	});

	it.each(["comments", "earlier"] as const)(
		"retires on a coalesced close of %s and waits for its live drain",
		(disclosure) => {
			const owner = transitions();
			const old = owner.open();
			const closed = earlierDisclosureClosed({ comments: true, earlier: true }, [
				{ disclosure, wasOpen: true },
				{ disclosure, wasOpen: false },
			]);
			expect(closed).toBe(true);
			expect([
				owner.send({ kind: "collapse" }),
				owner.send({ kind: "sync" }),
				owner.send({ kind: "resume" }),
				owner.display(),
				owner.send({ kind: "disclosure" }),
				owner.send({ kind: "page" }),
			]).toStrictEqual([
				undefined,
				undefined,
				undefined,
				{ pins: [], status: "", more: false, disabled: true },
				undefined,
				undefined,
			]);
			const released = owner.send({ kind: "settled", read: old, result: { kind: "unavailable" } });
			const current = owner.started();
			expect([
				released,
				current,
				owner.send({ kind: "settled", read: old, result: { kind: "page", pins: [pin], cursor } }),
				owner.display(),
			]).toStrictEqual([
				{ kind: "resume" },
				{ capability, page: { kind: "newest", view: nextView } },
				undefined,
				{ pins: [], status: reading, more: false, disabled: true },
			]);
			owner.send({ kind: "settled", read: current, result: { kind: "page", pins: [pin] } });
			expect(owner.display()).toStrictEqual({ pins: [pin], status: "", more: false, disabled: false });
		},
	);

	it("does not mistake a final open or an open attribute value change for a close", () => {
		expect(
			earlierDisclosureClosed({ comments: true, earlier: true }, [
				{ disclosure: "earlier", wasOpen: false },
				{ disclosure: "earlier", wasOpen: true },
			]),
		).toBe(false);
	});

	it("keeps the same checked continuation on conflict but rejects settlement from the previous same-view request", () => {
		const owner = transitions();
		const newest = owner.open();
		owner.send({ kind: "settled", read: newest, result: { kind: "page", pins: [pin], cursor } });
		owner.send({ kind: "collapse" }, { visible: false });
		owner.send({ kind: "disclosure" }, { visible: true });
		const more = owner.started("page");
		const continuation = { capability, page: { kind: "continuation", view: firstView, cursor } };
		expect(more).toStrictEqual(continuation);
		owner.send({ kind: "settled", read: more, result: { kind: "conflict" } });
		expect(owner.display()).toStrictEqual({
			pins: [pin],
			status: "An earlier read is still finishing. Try again with More earlier comments.",
			more: true,
			disabled: false,
		});
		const retry = owner.started("page");
		expect(retry).not.toBe(more);
		expect([
			retry,
			owner.send({ kind: "settled", read: more, result: { kind: "page", pins: [] } }),
			owner.display(),
		]).toStrictEqual([continuation, undefined, { pins: [pin], status: reading, more: true, disabled: true }]);
		owner.send({ kind: "settled", read: retry, result: decodeEarlierResult({ kind: "earlier", pins: [pin, pin] }, 4) });
		expect([
			owner.display(),
			owner.send({ kind: "sync" }),
			owner.send({ kind: "disclosure" }),
			owner.started("page"),
		]).toStrictEqual([
			{ pins: [], status: restart, more: false, disabled: false },
			undefined,
			undefined,
			{ capability, page: { kind: "newest", view: nextView } },
		]);
	});

	it("keeps empty pages paged and distinguishes terminal continuation from terminal newest", () => {
		const owner = transitions();
		const newest = owner.open();
		owner.send({ kind: "settled", read: newest, result: { kind: "page", pins: [], cursor } });
		const part = "No comments in this part of checked history.";
		expect(owner.display()).toStrictEqual({ pins: [], status: part, more: true, disabled: false });
		const more = owner.started("page");
		owner.send({ kind: "settled", read: more, result: { kind: "page", pins: [] } });
		expect(owner.display()).toStrictEqual({ pins: [], status: part, more: false, disabled: false });
		owner.send({ kind: "collapse" }, { visible: false });
		expect(owner.send({ kind: "disclosure" }, { visible: true })).toBeUndefined();
		const next = owner.started("page");
		expect(next).toStrictEqual({ capability, page: { kind: "newest", view: nextView } });
		owner.send({ kind: "settled", read: next, result: { kind: "page", pins: [] } });
		expect(owner.display()).toStrictEqual({
			pins: [],
			status: "No comments in checked history.",
			more: false,
			disabled: false,
		});
	});

	it.each(["binding-changed", "unavailable"] as const)(
		"defers %s for a selected action and emits only once",
		(reason) => {
			const owner = transitions();
			const read = owner.open();
			expect([
				owner.send({ kind: "settled", read, result: { kind: reason } }, { selectedIdle: false }),
				owner.send({ kind: "resume" }),
				owner.send({ kind: "page" }),
				owner.send({ kind: "sync" }, { selectedIdle: true }),
				owner.send({ kind: "resume" }),
				owner.send({ kind: "clear" }, { visible: false, capability: undefined }),
				owner.send({ kind: "resume" }),
			]).toStrictEqual([
				undefined,
				undefined,
				undefined,
				{ kind: "resume" },
				{ kind: "lose-authority", reason },
				undefined,
				undefined,
			]);
		},
	);

	it.each(["sync", "clear"] as const)("abandons settled authority loss after %s and permits re-pairing", (kind) => {
		const owner = transitions();
		const read = owner.open();
		owner.send({ kind: "settled", read, result: { kind: "unavailable" } }, { selectedIdle: false });
		expect(owner.send({ kind }, { capability: undefined, visible: kind !== "clear" })).toBeUndefined();
		expect(owner.send({ kind: "resume" }, { capability: replacement, selectedIdle: true })).toBeUndefined();
		owner.send({ kind: "collapse" }, { visible: false });
		expect(owner.send({ kind: "disclosure" }, { visible: true })).toStrictEqual({ kind: "resume" });
		expect(owner.started()).toStrictEqual({ capability: replacement, page: { kind: "newest", view: nextView } });
	});

	it("checks live authority again at settlement, even without an intervening control sync", () => {
		const owner = transitions();
		const read = owner.open();
		expect([
			owner.send({ kind: "settled", read, result: { kind: "page", pins: [pin], cursor } }, { capability: replacement }),
			owner.display(),
			owner.send({ kind: "resume" }),
			owner.started("page"),
		]).toStrictEqual([
			undefined,
			{ pins: [], status: "", more: false, disabled: false },
			undefined,
			{ capability: replacement, page: { kind: "newest", view: nextView } },
		]);
	});

	it("forgets queued opening and deferred authority loss at collapse even when finally visible", () => {
		const owner = transitions();
		expect([
			owner.send({ kind: "disclosure" }, { visible: true }),
			owner.send({ kind: "collapse" }),
			owner.send({ kind: "resume" }),
		]).toStrictEqual([{ kind: "resume" }, undefined, undefined]);
		const read = owner.open();
		expect([
			owner.send({ kind: "settled", read, result: { kind: "unavailable" } }, { selectedIdle: false }),
			owner.send({ kind: "collapse" }),
			owner.send({ kind: "sync" }, { selectedIdle: true }),
			owner.send({ kind: "resume" }),
		]).toStrictEqual([undefined, undefined, undefined, undefined]);
		expect(owner.open()).toStrictEqual({ capability, page: { kind: "newest", view: nextView } });
	});

	it("resets for hidden Preview without aborting; authority withdrawal aborts without settling", () => {
		const owner = transitions();
		const old = owner.open();
		expect([
			owner.send({ kind: "hide" }, { visible: false }),
			owner.display(),
			owner.send({ kind: "sync" }, { capability: undefined }),
			owner.send({ kind: "clear" }),
		]).toStrictEqual([
			undefined,
			{ pins: [], status: "", more: false, disabled: true },
			{ kind: "abort", read: old },
			undefined,
		]);
		expect([
			owner.send({ kind: "disclosure" }, { visible: true, capability: replacement }),
			owner.send({ kind: "resume" }),
			owner.send({ kind: "settled", read: old, result: { kind: "binding-changed" } }),
			owner.started(),
		]).toStrictEqual([
			undefined,
			undefined,
			{ kind: "resume" },
			{ capability: replacement, page: { kind: "newest", view: nextView } },
		]);
	});

	it("publishes successful Earlier rows during a selected action, then clears the retained page on hide", () => {
		const owner = transitions();
		const read = owner.open();
		expect([
			owner.send({ kind: "settled", read, result: { kind: "page", pins: [pin], cursor } }, { selectedIdle: false }),
			owner.display(),
			owner.send({ kind: "sync" }, { selectedIdle: true }),
			owner.display(),
		]).toStrictEqual([
			undefined,
			{ pins: [pin], status: "", more: true, disabled: true },
			undefined,
			{ pins: [pin], status: "", more: true, disabled: false },
		]);
		expect([
			owner.send({ kind: "hide" }, { visible: false }),
			owner.display(),
			owner.send({ kind: "sync" }),
			owner.send({ kind: "disclosure" }, { visible: true }),
			owner.started(),
		]).toStrictEqual([
			undefined,
			{ pins: [], status: "", more: false, disabled: true },
			undefined,
			{ kind: "resume" },
			{ capability, page: { kind: "newest", view: nextView } },
		]);
	});
});

describe(decodeEarlierCapability, () => {
	it.each([undefined, 123, {}, "", "a".repeat(63), "A".repeat(64), `${"a".repeat(64)}\n`])("rejects %j", (value) => {
		expect(decodeEarlierCapability(value)).toBeUndefined();
	});

	it("accepts a lowercase token", () => {
		expect(decodeEarlierCapability("a".repeat(64))).toBe("a".repeat(64));
	});
});

describe(decodeEarlierResult, () => {
	const document = { ...other, kind: "document", placement };
	const exact = "Old text";
	const quote = { ...pin, kind: "quote", exact };
	const range = { start: 4, end: 12, exact };

	it.each([
		{ kind: "missing" },
		{ kind: "ambiguous", count: 2 },
		{ kind: "unique", range },
		{ kind: "confirmed", range: { ...range, exact: "New text" } },
	])("keeps earlier document comments and a $kind passage on the same page", (match) => {
		const pins = [
			{ ...document, delivery: "pending" },
			{ ...quote, placement: placed.placement, match, delivery: "sent" },
		];
		expect(decodeEarlierResult({ kind: "earlier", pins, cursor }, 4)).toStrictEqual({ kind: "page", pins, cursor });
	});

	it.each([
		{ ...pin, delivery: "unknown" },
		{ ...pin, kind: undefined },
		{ ...pin, kind: "unknown" },
		{ ...pin, exact },
		{ ...document, point: target },
		{ ...document, placement: "invalid" },
		{ ...document, comment: "" },
		{ ...document, comment: "\uD800" },
		quote,
		{ ...quote, exact: " ", match: { kind: "missing" } },
		{ ...quote, exact: "\uD800", match: { kind: "missing" } },
		{ ...quote, candidates: [target.nodeId], match: { kind: "missing" } },
	])("rejects an invalid earlier comment %#", (row) => {
		expect(decodeEarlierResult({ kind: "earlier", pins: [row] }, 4, () => true)).toStrictEqual({ kind: "restart" });
	});

	it.each([
		{ kind: "unknown" },
		{ kind: "missing", range },
		{ kind: "ambiguous", count: 1 },
		{ kind: "ambiguous", count: 2.5 },
		{ kind: "ambiguous", count: 2, range },
		{ kind: "unique", range: { ...range, exact: "New text" } },
		{ kind: "confirmed", range: { ...range, end: 11 } },
		{ kind: "confirmed", range: { ...range, extra: true } },
	])("rejects an invalid passage match %#", (match) => {
		const pins = [{ ...quote, match }];
		expect(decodeEarlierResult({ kind: "earlier", pins }, 4)).toStrictEqual({ kind: "restart" });
	});

	it("rejects a placement shared by a pin and a document comment", () => {
		expect(decodeEarlierResult({ kind: "earlier", pins: [offered, document] }, 4, () => true)).toStrictEqual({
			kind: "restart",
		});
	});

	it.each([{ ...pin, placement }, { ...pin, placement, point: target }, offered])(
		"keeps the checked placement offer %#",
		(row) => {
			const pins = [row];
			expect(decodeEarlierResult({ kind: "earlier", pins }, 4, () => true)).toStrictEqual({ kind: "page", pins });
		},
	);

	it("checks every candidate at the original position even when there are more candidates than pins per page", () => {
		const candidates = Array.from({ length: 11 }, (_, index) => index.toString(16).repeat(64));
		const pins = [{ ...offered, candidates }];
		const reply = { kind: "earlier", pins };
		const checked: ElementPinPoint[] = [];
		const accepted = decodeEarlierResult(reply, 4, (point) => {
			checked.push(point);
			return true;
		});
		expect(accepted).toStrictEqual({ kind: "page", pins });
		expect(checked).toStrictEqual(candidates.map((nodeId) => ({ nodeId, position: target.position })));
		expect(decodeEarlierResult(reply, 4, ({ nodeId }) => nodeId !== "a".repeat(64))).toStrictEqual({ kind: "restart" });
		expect(decodeEarlierResult(reply, 4)).toStrictEqual({ kind: "restart" });
	});

	it.each(
		[
			[{ ...pin, placement: "bad" }],
			[{ ...pin, candidates: [target.nodeId], position: target.position }],
			[{ ...pin, placement, candidates: [target.nodeId] }],
			[{ ...offered, position: { x: -1, y: 0.5 } }],
			[{ ...pin, position: target.position }],
			[{ ...offered, point: target }],
			[{ ...offered, candidates: target.nodeId }],
			[{ ...offered, candidates: [] }],
			[{ ...offered, candidates: ["bad"] }],
			[{ ...offered, candidates: [target.nodeId, target.nodeId] }],
			[offered, { ...other, placement }],
		].map((pins) => ({ pins })),
	)("rejects inconsistent placement offers %#", ({ pins }) => {
		expect(decodeEarlierResult({ kind: "earlier", pins }, 4, () => true)).toStrictEqual({ kind: "restart" });
	});

	it("admits an earlier pin only at a checked point in this preview", () => {
		const point = { nodeId: "a".repeat(64), position: { x: 0, y: 1 } };
		const pins = [{ ...pin, point }];
		const reply = { kind: "earlier", pins };
		expect(decodeEarlierResult(reply, 4, (value) => value.nodeId === point.nodeId)).toStrictEqual({
			kind: "page",
			pins,
		});
		expect(decodeEarlierResult(reply, 4, () => false)).toStrictEqual({ kind: "restart" });
		expect(
			decodeEarlierResult(
				{ ...reply, pins: [{ ...pin, point: { ...point, position: { x: -1, y: 1 } } }] },
				4,
				() => true,
			),
		).toStrictEqual({ kind: "restart" });
	});

	it("constructs a checked page and keeps the checked cursor", () => {
		expect(decodeEarlierResult({ kind: "earlier", pins: [{ ...pin, extra: "ignored" }], cursor }, 4)).toStrictEqual({
			kind: "page",
			pins: [pin],
			cursor,
		});
	});

	it.each(["conflict", "binding-changed", "unavailable"] as const)("keeps the recognised %s outcome", (reason) => {
		expect(decodeEarlierResult({ kind: "error", reason }, 4)).toStrictEqual({ kind: reason });
	});

	/* eslint-disable unicorn/no-null -- Null is an untrusted JSON value the decoder must check. */
	it.each([
		undefined,
		null,
		{ kind: "page" },
		{ kind: "error", reason: "stale" },
		{ kind: "error", reason: "unknown" },
		{ kind: "earlier", pins: null },
		{ kind: "earlier", pins: Array.from({ length: 11 }, () => pin) },
		{ kind: "earlier", pins: [], cursor: null },
		{ kind: "earlier", pins: [], cursor: "A".repeat(64) },
		{ kind: "earlier", pins: [pin, pin] },
		{ kind: "earlier", pins: [null] },
		...[
			{ annotationId: "annotation_invalid" },
			{ version: 0 },
			{ version: 4 },
			{ version: 1.5 },
			{ version: Number.MAX_SAFE_INTEGER + 1 },
			{ version: "2" },
			{ comment: 7 },
			{ comment: "x".repeat(16_385) },
		].map((change) => ({ kind: "earlier", pins: [{ ...pin, ...change }] })),
	])("restarts on unchecked result %#", (value) => {
		expect(decodeEarlierResult(value, 4)).toStrictEqual({ kind: "restart" });
	});
	/* eslint-enable unicorn/no-null */
});

describe(decodePlacementResult, () => {
	it("accepts a checked point in the current preview and the next placement token", () => {
		expect([
			decodePlacementResult(placed, ({ nodeId }) => nodeId === target.nodeId),
			decodePlacementResult(placed, () => false),
		]).toStrictEqual([placed, { kind: "unverified" }]);
	});

	it.each(["binding-changed", "unavailable", "stale", "unverified"] as const)("keeps %s", (reason) => {
		expect(decodePlacementResult({ kind: "error", reason }, () => true)).toStrictEqual({ kind: reason });
	});

	it.each([
		undefined,
		{ kind: "error", reason: "invalid" },
		{ ...placed, placement: "bad" },
		{ ...placed, point: { ...target, nodeId: "bad" } },
		{ ...placed, point: { ...target, position: { x: 2, y: 0 } } },
	])("cannot verify reply %#", (value) => {
		expect(decodePlacementResult(value, () => true)).toStrictEqual({ kind: "unverified" });
	});
});

describe(decodeOriginalResult, () => {
	const original = { kind: "original", version: pin.version, ticket: firstView };

	it("accepts the checked original version", () => {
		expect(decodeOriginalResult(original, pin.version)).toStrictEqual(original);
	});

	it.each([{ ...original, version: 3 }, { ...original, ticket: "../preview" }, undefined])(
		"rejects invalid original preview replies %#",
		(value) => {
			expect(decodeOriginalResult(value, pin.version)).toStrictEqual({ kind: "failed" });
		},
	);
});

describe(decodeQuoteMatch, () => {
	const candidate = { kind: "quote-match", index: 1, range: { ...passage, exact: ambiguous.exact } };

	it("checks the requested index and original passage", () => {
		expect(decodeQuoteMatch(candidate, 1, ambiguous.exact)).toStrictEqual(candidate);
	});

	it.each([
		{ ...candidate, index: 0 },
		{ ...candidate, range: passage },
		{ ...candidate, range: { ...candidate.range, end: 8 } },
		{ ...candidate, range: { ...candidate.range, extra: true } },
		{ ...candidate, placement },
		undefined,
	])("rejects an unrelated or malformed candidate %#", (value) => {
		expect(decodeQuoteMatch(value, 1, ambiguous.exact)).toStrictEqual({ kind: "unverified" });
	});
});

describe(decodeQuotePlacement, () => {
	it("accepts confirmation for the selected passage", () => {
		expect(decodeQuotePlacement(confirmed, passage)).toStrictEqual(confirmed);
	});

	it.each([
		{ ...confirmed, placement: "bad" },
		{ ...confirmed, range: { ...passage, start: 6, end: 11 } },
		{ ...confirmed, range: { ...passage, exact: "Hello" } },
		{ ...confirmed, range: { ...passage, extra: 1 } },
		{ ...confirmed, index: 1 },
		undefined,
	])("rejects an unrelated or malformed confirmation %#", (value) => {
		expect(decodeQuotePlacement(value, passage)).toStrictEqual({ kind: "unverified" });
	});

	it.each(["binding-changed", "unavailable", "stale"])("reports %s while choosing or saving a passage", (reason) => {
		const reply = { kind: "error", reason };
		expect([decodeQuoteMatch(reply, 1, ambiguous.exact), decodeQuotePlacement(reply, passage)]).toStrictEqual([
			{ kind: reason },
			{ kind: reason },
		]);
	});
});
