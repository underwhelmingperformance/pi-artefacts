import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { AnnotationResolution, AnnotationSnapshot, VersionRef } from "../../src/api/types.ts";
import {
	matchQuote,
	QuoteMatcher,
	resolveAnnotation,
	submittedAnnotationAnchor,
} from "../../src/domain/annotation-resolution.ts";
import type {
	AnnotationDocument,
	OriginalAnnotationAnchor,
	PinEvidence,
	QuoteMatch,
} from "../../src/domain/annotation-resolution.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { confirmPinPlacement, placePin } from "../../src/domain/pin-placement.ts";
import { ReviewText } from "../../src/domain/review-text.ts";

function identifier<Kind extends "artefact" | "annotation" | "generation">(
	kind: Kind,
	uuid = "11111111-1111-4111-8111-111111111111",
) {
	const parsed = parseIdentifier(kind, `${kind}_${uuid}`);
	if (!parsed.ok) {
		throw new Error("Invalid fixture identifier");
	}
	return parsed.value;
}

const originalRef: VersionRef = { artefactId: identifier("artefact"), version: 1 };
const laterRef: VersionRef = { ...originalRef, version: 2 };
const generation = identifier("generation");
const quote: OriginalAnnotationAnchor = { kind: "quote", exact: "hello", start: 0 };
const nodeId = "a".repeat(64);
const structure = "f".repeat(64);
const pin = { kind: "pin", structure, nodeId, position: { x: 0.25, y: 0.75 } } satisfies OriginalAnnotationAnchor;
const first = { nodeId: "b".repeat(64), position: pin.position };
const second = { nodeId: "c".repeat(64), position: pin.position };
const revenue = { text: "Revenue", digest: "c".repeat(64), unique: true };
const chart = { text: "chart", digest: "d".repeat(64), unique: true };
const pinEvidence = { structure, authorId: chart, context: revenue };
const anchored = { ...pin, ...pinEvidence };
const placementScope = {
	annotationId: identifier("annotation"),
	resolvedAgainst: laterRef,
	bindingGeneration: generation,
};

function annotation(kind: AnnotationSnapshot["kind"]): AnnotationSnapshot {
	return {
		id: identifier("annotation"),
		ref: { ...originalRef },
		kind,
		userComment: "My comment, not document text",
		quotedContext: "Original document-controlled context",
		submittedFrom: "trusted-shell",
	};
}

function document(textNodes: readonly string[], overrides: Partial<AnnotationDocument> = {}): AnnotationDocument {
	const text = new ReviewText();
	for (const node of textNodes) {
		text.append(node);
	}
	return { ref: originalRef, text: text.value, elements: [], ...overrides };
}

function expected(status: AnnotationResolution["status"], target: AnnotationDocument): AnnotationResolution {
	return {
		annotationId: identifier("annotation"),
		resolvedAgainst: { ...target.ref },
		...(target.bindingGeneration === undefined ? {} : { bindingGeneration: target.bindingGeneration }),
		status,
	};
}

function ambiguousCandidates(match: QuoteMatch) {
	if (match.kind !== "ambiguous") {
		throw new Error(`Expected ambiguous candidates, got ${match.kind}`);
	}
	return match.candidates;
}

describe(matchQuote, () => {
	it.each([
		{ exact: "cafe", textNodes: ["cafe", "\u0301"] },
		{ exact: "🚀", textNodes: ["🧑‍", "🚀"] },
		{ exact: "🧑", textNodes: ["🧑", "‍🚀"] },
	])("rejects a partial grapheme in $textNodes", ({ exact, textNodes }) => {
		const target = document(textNodes, { ref: laterRef });
		const anchor = { ...quote, exact };
		expect(resolveAnnotation(annotation("quote"), anchor, target)).toStrictEqual(expected("missing", target));
		expect(matchQuote(anchor, target)).toStrictEqual({ kind: "missing" });
	});

	it("returns the UTF-16 range of the only complete occurrence across nodes", () => {
		const target = document(["🧑‍🚀\ncafe\u0301 ", "🚀", "\n", "cafe", "\u0301"], { ref: laterRef });
		expect(matchQuote({ ...quote, exact: "🚀\ncafe\u0301" }, target)).toStrictEqual({
			kind: "unique",
			range: { start: 12, end: 20 },
		});
	});

	it("returns overlapping candidates in document order regardless of the old offset", () => {
		const target = document(["banana"], { ref: laterRef });
		const candidates = ambiguousCandidates(matchQuote({ ...quote, exact: "ana", start: 3 }, target));
		expect({
			count: candidates.count,
			ranges: [-1, 0, 0.5, 1, 2].map((index) => candidates.at(index)),
		}).toStrictEqual({
			count: 2,
			ranges: [undefined, { start: 1, end: 4 }, undefined, { start: 3, end: 6 }, undefined],
		});
	});

	it("distinguishes overlapping matches by their repeated prefix and suffix", () => {
		const target = document(["aaaaaaaaa"], { ref: laterRef });
		const anchor = { ...quote, exact: "aaa", prefix: "aaa", suffix: "aaa" };
		expect(matchQuote(anchor, target)).toStrictEqual({ kind: "unique", range: { start: 3, end: 6 } });
	});

	it("uses the intersection of matching evidence even when the suffix has changed", () => {
		const target = document(["one hello two hello one hello"], {
			ref: laterRef,
			elements: [
				{ stableId: "chosen", start: 14, end: 19 },
				{ stableId: "chosen", start: 0, end: 20 },
				{ stableId: "chosen", start: 24, end: 28 },
			],
		});
		const anchor = { ...quote, prefix: "one ", suffix: "!", stableId: "chosen" };
		expect(matchQuote(anchor, target)).toStrictEqual({ kind: "unique", range: { start: 4, end: 9 } });
	});

	it("keeps both candidates when the prefix and suffix disagree", () => {
		const target = document(["one hello! two hello?"], { ref: laterRef });
		const candidates = ambiguousCandidates(matchQuote({ ...quote, prefix: "one ", suffix: "?" }, target));
		expect({ count: candidates.count, first: candidates.at(0), second: candidates.at(1) }).toStrictEqual({
			count: 2,
			first: { start: 4, end: 9 },
			second: { start: 15, end: 20 },
		});
	});

	it("matches whole graphemes independently for each quotation on the page", () => {
		const matcher = new QuoteMatcher(document(["🚀 🧑‍🚀 🚀"]));
		const rocket = { ...quote, exact: "🚀" };
		const candidates = ambiguousCandidates(matcher.match(rocket));
		const located = matcher.match({ ...rocket, prefix: " " });
		const astronaut = matcher.match({ ...quote, exact: "🧑‍🚀" });
		expect({
			located,
			astronaut,
			count: candidates.count,
			first: candidates.has({ start: 0, end: 2 }),
			partial: candidates.has({ start: 6, end: 8 }),
			last: candidates.has({ start: 9, end: 11 }),
			wrongEnd: candidates.has({ start: 9, end: 10 }),
			outside: candidates.has({ start: 11, end: 13 }),
		}).toStrictEqual({
			located: { kind: "unique", range: { start: 9, end: 11 } },
			astronaut: { kind: "unique", range: { start: 3, end: 8 } },
			count: 2,
			first: true,
			partial: false,
			last: true,
			wrongEnd: false,
			outside: false,
		});
	});

	it("rejects an empty quotation", () => {
		expect(() => matchQuote({ ...quote, exact: "" }, document(["hello"], { ref: laterRef }))).toThrow(
			InputValidationError,
		);
	});
});

describe(resolveAnnotation, () => {
	it.each([originalRef, laterRef])("reports no positional anchor for a whole-document comment against %j", (ref) => {
		const target = document([], { ref, bindingGeneration: generation });
		expect(resolveAnnotation(annotation("document"), { kind: "document" }, target)).toStrictEqual(
			expected("not-applicable", target),
		);
	});

	it.each([
		{ label: "original position", textNodes: ["hello"], ref: originalRef, status: "exact" },
		{ label: "moved text", textNodes: ["before hello"], ref: laterRef, status: "relocated" },
		{ label: "same offset in another version", textNodes: ["hello"], ref: laterRef, status: "relocated" },
		{ label: "missing text", textNodes: ["goodbye"], ref: laterRef, status: "missing" },
		{ label: "empty document", textNodes: [], ref: laterRef, status: "missing" },
	] as const)("resolves $label", ({ textNodes, ref, status }) => {
		const target = document(textNodes, { ref });
		expect(resolveAnnotation(annotation("quote"), quote, target)).toStrictEqual(expected(status, target));
	});

	it("resolves a passage containing a paragraph boundary in the review text", () => {
		const text = new ReviewText();
		text.append("A");
		text.boundary("p");
		text.append("B");
		const target = { ref: originalRef, text: text.value, elements: [] };
		expect(resolveAnnotation(annotation("quote"), { kind: "quote", start: 0, exact: "A\nB" }, target)).toStrictEqual(
			expected("exact", target),
		);
	});

	it("matches Unicode across text nodes using DOM-compatible offsets without normalising recorded text", () => {
		const target = document(["😀 pre ", "cafe", "\u0301 🌍", " end"], { bindingGeneration: generation });
		const anchor: OriginalAnnotationAnchor = { kind: "quote", exact: "cafe\u0301 🌍", start: 7 };
		expect(resolveAnnotation(annotation("quote"), anchor, target)).toStrictEqual(expected("exact", target));
	});

	it.each([
		{ label: "Unicode normalisation", textNodes: ["café 🌍"], exact: "cafe\u0301 🌍" },
		{ label: "whitespace folding", textNodes: ["cafe", "\u0301\n🌍"], exact: "cafe\u0301 🌍" },
		{ label: "inserted text-node separators", textNodes: ["hello", "world"], exact: "hello world" },
	])("does not match through $label", ({ textNodes, exact }) => {
		const target = document(textNodes);
		const anchor: OriginalAnnotationAnchor = { kind: "quote", exact, start: 0 };
		expect(resolveAnnotation(annotation("quote"), anchor, target)).toStrictEqual(expected("missing", target));
	});

	it.each([
		{ label: "no evidence", anchor: quote },
		{ label: "stale context", anchor: { ...quote, prefix: "gone", suffix: "gone" } },
		{ label: "missing stable ID", anchor: { ...quote, stableId: "gone" } },
	])("keeps duplicates ambiguous with $label, even when one retains the old offset", ({ anchor }) => {
		const target = document(["hello hello"], { ref: laterRef });
		expect(resolveAnnotation(annotation("quote"), anchor, target)).toStrictEqual(expected("ambiguous", target));
	});

	it("uses verified original position only against the original version", () => {
		const target = document(["hello hello"]);
		expect(resolveAnnotation(annotation("quote"), { ...quote, start: 6 }, target)).toStrictEqual(
			expected("exact", target),
		);
	});

	it("includes overlapping quote candidates", () => {
		const target = document(["banana"], { ref: laterRef });
		const anchor: OriginalAnnotationAnchor = { kind: "quote", exact: "ana", start: 1 };
		expect(resolveAnnotation(annotation("quote"), anchor, target)).toStrictEqual(expected("ambiguous", target));
	});

	it.each([
		{ prefix: "second " },
		{ suffix: "!" },
		{ prefix: "second ", suffix: "!" },
		{ stableId: "chosen" },
		{ stableId: "chosen", prefix: "second ", suffix: "!" },
	])("uses distinguishing context/stable-ID evidence %j", (evidence) => {
		const target = document(["first hello? second ", "hel", "lo!"], {
			ref: laterRef,
			elements: [{ stableId: "chosen", start: 13, end: 26 }],
		});
		expect(resolveAnnotation(annotation("quote"), { ...quote, ...evidence }, target)).toStrictEqual(
			expected("relocated", target),
		);
	});

	it("does not resolve conflicting stable-ID and context evidence by arbitrary priority", () => {
		const target = document(["one hello two hello"], {
			ref: laterRef,
			elements: [{ stableId: "chosen", start: 0, end: 9 }],
		});
		expect(
			resolveAnnotation(annotation("quote"), { ...quote, stableId: "chosen", prefix: "two " }, target),
		).toStrictEqual(expected("ambiguous", target));
	});

	it("requires both supplied context sides to agree on a candidate", () => {
		const target = document(["one hello! two hello?"], { ref: laterRef });
		expect(resolveAnnotation(annotation("quote"), { ...quote, prefix: "one ", suffix: "?" }, target)).toStrictEqual(
			expected("ambiguous", target),
		);
	});

	it("does not guess among repeated stable identifiers containing duplicate quotes", () => {
		const target = document(["hello hello"], {
			ref: laterRef,
			elements: [
				{ stableId: "chosen", start: 0, end: 5 },
				{ stableId: "chosen", start: 6, end: 11 },
			],
		});
		expect(resolveAnnotation(annotation("quote"), { ...quote, stableId: "chosen" }, target)).toStrictEqual(
			expected("ambiguous", target),
		);
	});

	it("relocates unique text when context and element identity have disappeared", () => {
		const target = document(["hello"], { ref: laterRef });
		expect(
			resolveAnnotation(annotation("quote"), { ...quote, stableId: "gone", prefix: "old", suffix: "old" }, target),
		).toStrictEqual(expected("relocated", target));
	});

	it.each([
		{
			label: "original element",
			ref: originalRef,
			elements: [{ nodeId, start: 0, end: 0 }],
			status: "exact",
		},
		{
			label: "reused node key in a later version",
			ref: laterRef,
			elements: [{ nodeId, start: 4, end: 4 }],
			status: "not-applicable",
		},
		{ label: "missing exact node", ref: originalRef, elements: [], status: "missing" },
		{
			label: "duplicate author IDs in the original version",
			ref: originalRef,
			elements: [
				{ nodeId, stableId: "chart", start: 0, end: 0 },
				{ nodeId: "b".repeat(64), stableId: "chart", start: 4, end: 4 },
			],
			status: "exact",
		},
	] as const)("resolves a pin with $label independently of viewport geometry", ({ ref, elements, status }) => {
		const target = document(["text"], { ref, elements, bindingGeneration: generation });
		expect(resolveAnnotation(annotation("pin"), pin, target)).toStrictEqual(expected(status, target));
	});

	it.each([
		{ x: 0, y: 0 },
		{ x: 1, y: 1 },
	])("accepts normalised pin boundary positions %j", (position) => {
		const target = document([], { elements: [{ nodeId, start: 0, end: 0 }] });
		expect(resolveAnnotation(annotation("pin"), { ...pin, position }, target)).toStrictEqual(expected("exact", target));
	});

	it.each([
		{ x: -0.1, y: 0 },
		{ x: 0, y: 1.1 },
		{ x: Number.NaN, y: 0 },
		{ x: 0, y: Number.POSITIVE_INFINITY },
	])("rejects non-normalised pin positions %j rather than clamping the original", (position) => {
		expect(() => resolveAnnotation(annotation("pin"), { ...pin, position }, document([]))).toThrow(
			new InputValidationError("Pin coordinates must be finite values between zero and one."),
		);
	});

	it("rejects a mismatched original anchor kind", () => {
		expect(() => resolveAnnotation(annotation("pin"), quote, document([]))).toThrow(
			new InputValidationError("Annotation and original anchor kinds must agree."),
		);
	});

	it("rejects empty quote text instead of matching every offset", () => {
		expect(() => resolveAnnotation(annotation("quote"), { ...quote, exact: "" }, document(["hello"]))).toThrow(
			new InputValidationError("Quote text must not be empty."),
		);
	});

	it("does not apply an anchor to another artefact with identical text and stable IDs", () => {
		const target = document(["hello"], {
			ref: { ...laterRef, artefactId: identifier("artefact", "22222222-1111-4111-8111-111111111111") },
		});
		expect(resolveAnnotation(annotation("quote"), quote, target)).toStrictEqual(expected("not-applicable", target));
	});

	it("preserves recorded provenance and reports each exact target and generation in detached results", () => {
		const recorded = Object.freeze(annotation("quote"));
		Object.freeze(recorded.ref);
		const anchor = Object.freeze({ ...quote, prefix: "original context" });
		const original = document(["hello"]);
		const later = document(["new hello"], { ref: laterRef, bindingGeneration: generation });
		const originalResult = resolveAnnotation(recorded, anchor, original);
		const laterResult = resolveAnnotation(recorded, anchor, later);
		expect({ originalResult, laterResult, recorded, anchor }).toStrictEqual({
			originalResult: expected("exact", original),
			laterResult: expected("relocated", later),
			recorded: annotation("quote"),
			anchor: { kind: "quote", exact: "hello", start: 0, prefix: "original context" },
		});
		expect(originalResult.resolvedAgainst).not.toBe(original.ref);
		expect(laterResult.resolvedAgainst).not.toBe(later.ref);
	});
});

describe(submittedAnnotationAnchor, () => {
	it.each([{}, { prefix: "before " }, { suffix: "\n" }, { stableId: "note" }])(
		"preserves an original quote with evidence %j",
		(evidence) => {
			const anchor = { ...quote, ...evidence };
			expect(submittedAnnotationAnchor(anchor)).toStrictEqual(anchor);
		},
	);

	it.each([
		{ exact: "" },
		{ exact: "\uD800" },
		{ start: -1 },
		{ start: 0.5 },
		{ start: Number.MAX_SAFE_INTEGER + 1 },
		{ start: "0" },
		{ stableId: undefined },
		{ prefix: false },
		{ suffix: "\uDC00" },
		{ nodeId },
	])("rejects malformed quote evidence %#", (evidence) => {
		expect(() => submittedAnnotationAnchor({ ...quote, ...evidence })).toThrow(InputValidationError);
	});
});

describe(placePin, () => {
	it.each([{}, { structure: "short" }, { structure: "g".repeat(64) }])(
		"requires a structural digest for a submitted pin %j",
		(evidence) => {
			expect(() => submittedAnnotationAnchor({ kind: "pin", nodeId, position: pin.position, ...evidence })).toThrow(
				InputValidationError,
			);
		},
	);

	it.each([pin, anchored])("preserves the image digest for %j", (base) => {
		const anchor = { ...base, images: "c".repeat(64) };
		expect(submittedAnnotationAnchor(anchor)).toStrictEqual(anchor);
	});

	it.each(["short", "g".repeat(64), undefined])("rejects an invalid image digest %j", (images) => {
		expect(() => submittedAnnotationAnchor({ ...pin, images })).toThrow(InputValidationError);
	});

	it.each([{}, { authorId: chart }, { context: revenue }])("preserves the pin scope with %j", (evidence) => {
		const anchor = { ...pin, ...evidence, scope: "a".repeat(64) };
		expect(submittedAnnotationAnchor(anchor)).toStrictEqual(anchor);
	});

	it.each(["short", "g".repeat(64), undefined])("rejects an invalid pin scope %j", (scope) => {
		expect(() => submittedAnnotationAnchor({ ...pin, context: revenue, scope })).toThrow(InputValidationError);
	});

	it.each([
		{ authorId: { ...chart, text: "a".repeat(129) } },
		{ authorId: { ...chart, text: "bad\nvalue" } },
		{ authorId: { ...chart, digest: "short" } },
		{ authorId: { ...chart, unique: "yes" } },
		{ stableId: "chart" },
	])("rejects invalid author ID evidence %j", (evidence) => {
		expect(() => submittedAnnotationAnchor({ ...pin, ...evidence })).toThrow(InputValidationError);
	});

	it.each([
		{ targetId: { authorId: chart }, status: "unique" },
		{ targetId: { authorId: { ...chart, unique: false } }, status: "unique" },
		{ targetId: { authorId: { digest: "e".repeat(64), unique: true } }, status: "ambiguous" },
		{ targetId: { authorId: { digest: "e".repeat(64), unique: false } }, status: "ambiguous" },
		{ targetId: {}, status: "ambiguous" },
	] as const)("checks unique text against an original duplicate ID and $targetId", ({ targetId, status }) => {
		const anchor = { ...pin, authorId: { ...chart, unique: false }, context: revenue };
		const target = {
			ref: laterRef,
			bindingGeneration: generation,
			pinTargets: new Map([[first.nodeId, { structure, ...targetId, context: revenue }]]),
		};
		const matches = {
			unique: { kind: "unique", point: first },
			ambiguous: { kind: "ambiguous", candidates: [first.nodeId], position: pin.position },
		};
		expect(placePin(annotation("pin"), anchor, target)).toStrictEqual({ ...placementScope, match: matches[status] });
	});

	it.each([
		{ context: "x".repeat(160) },
		{ context: { text: "Total" } },
		{ context: { ...revenue, text: "a".repeat(161) } },
		{ context: { ...revenue, text: "bad\nvalue" } },
	])("rejects inconsistent context evidence %j", (evidence) => {
		expect(() => submittedAnnotationAnchor({ ...pin, ...evidence })).toThrow(InputValidationError);
	});

	it.each([
		{
			label: "consistent evidence",
			targets: [
				[first.nodeId, pinEvidence],
				[second.nodeId, { structure, context: revenue }],
			],
			match: { kind: "unique", point: first },
		},
		{
			label: "repeated evidence",
			targets: [
				[second.nodeId, pinEvidence],
				[first.nodeId, pinEvidence],
			],
			match: { kind: "ambiguous", candidates: [second.nodeId, first.nodeId], position: pin.position },
		},
		{
			label: "conflicting evidence",
			targets: [
				[first.nodeId, { structure, authorId: chart }],
				[second.nodeId, { structure, context: revenue }],
			],
			match: { kind: "ambiguous", candidates: [first.nodeId, second.nodeId], position: pin.position },
		},
		{
			label: "an ID reused for different content",
			targets: [
				[first.nodeId, { ...pinEvidence, context: { text: "Expenses", digest: "e".repeat(64), unique: true } }],
			],
			match: { kind: "ambiguous", candidates: [first.nodeId], position: pin.position },
		},
		{
			label: "a reused node key without supporting evidence",
			targets: [[nodeId, { structure }]],
			match: { kind: "missing" },
		},
	] as const)("places a pin against $label", ({ targets, match }) => {
		const target = {
			ref: laterRef,
			bindingGeneration: generation,
			pinTargets: new Map<string, PinEvidence>(targets),
		};
		const recorded = annotation("pin");
		expect(placePin(recorded, anchored, target)).toStrictEqual({ ...placementScope, match });
	});

	it.each([
		{ original: { authorId: chart }, revised: pinEvidence },
		{ original: { context: revenue }, revised: { structure, context: revenue } },
	])("matches the only original evidence $original", ({ original, revised }) => {
		const target = { ref: laterRef, pinTargets: new Map([[first.nodeId, revised]]) };
		const placement = placePin(annotation("pin"), { ...pin, ...original }, target);
		expect(placement).toStrictEqual({
			annotationId: identifier("annotation"),
			resolvedAgainst: laterRef,
			match: { kind: "unique", point: first },
		});
	});

	it.each([
		{ original: {}, revised: { authorId: chart } },
		{ original: { authorId: chart }, revised: {} },
	])("requires confirmation when only one version supplies an ID %j", ({ original, revised }) => {
		const target = {
			ref: laterRef,
			pinTargets: new Map([[first.nodeId, { structure, context: revenue, ...revised }]]),
		};
		const placement = placePin(annotation("pin"), { ...pin, context: revenue, ...original }, target);
		expect(placement).toStrictEqual({
			annotationId: identifier("annotation"),
			resolvedAgainst: laterRef,
			match: { kind: "ambiguous", candidates: [first.nodeId], position: pin.position },
		});
	});

	it.each([
		{ original: { ...revenue, unique: false }, revised: revenue },
		{ original: revenue, revised: { ...revenue, unique: false } },
	])("requires confirmation for repeated text without an author ID: %j", ({ original, revised }) => {
		const target = {
			ref: laterRef,
			bindingGeneration: generation,
			pinTargets: new Map([[first.nodeId, { structure, context: revised }]]),
		};
		const placement = placePin(annotation("pin"), { ...pin, context: original }, target);
		expect(placement).toStrictEqual({
			...placementScope,
			match: { kind: "ambiguous", candidates: [first.nodeId], position: pin.position },
		});
	});

	it("uses a matching unique ID to distinguish repeated text", () => {
		const evidence = { structure, authorId: chart, context: { ...revenue, unique: false } };
		const target = { ref: laterRef, bindingGeneration: generation, pinTargets: new Map([[first.nodeId, evidence]]) };
		expect(placePin(annotation("pin"), { ...pin, ...evidence }, target)).toStrictEqual({
			...placementScope,
			match: { kind: "unique", point: first },
		});
	});

	it("keeps original evidence and each version's placement independent after confirmation and manual placement", () => {
		const recorded = Object.freeze(annotation("pin"));
		const anchor = Object.freeze({ ...pin, position: Object.freeze({ ...pin.position }), context: revenue });
		const target = {
			ref: laterRef,
			bindingGeneration: generation,
			pinTargets: new Map([
				[first.nodeId, pinEvidence],
				[second.nodeId, pinEvidence],
			]),
		};
		const later = { ref: { ...laterRef, version: 4 }, pinTargets: new Map([[nodeId, { structure }]]) };
		const ambiguous = placePin(recorded, anchor, target);
		const confirmed = confirmPinPlacement(ambiguous, target, { kind: "candidate", nodeId: second.nodeId });
		const missing = placePin(recorded, anchor, later);
		const point = { nodeId, position: { x: 1, y: 0 } };
		const manual = confirmPinPlacement(missing, later, { kind: "manual", point });
		const scope = { annotationId: recorded.id, resolvedAgainst: later.ref };
		expect({ recorded, anchor, ambiguous, confirmed, missing, manual }).toStrictEqual({
			recorded: annotation("pin"),
			anchor: { ...pin, context: revenue },
			ambiguous: {
				...placementScope,
				match: { kind: "ambiguous", candidates: [first.nodeId, second.nodeId], position: pin.position },
			},
			confirmed: { ...placementScope, match: { kind: "confirmed", source: "candidate", point: second } },
			missing: { ...scope, match: { kind: "missing" } },
			manual: { ...scope, match: { kind: "confirmed", source: "manual", point } },
		});
	});

	it.each([
		{ label: "the original version", ref: laterRef },
		{ label: "a previous version", ref: originalRef },
		{
			label: "another artefact",
			ref: { artefactId: identifier("artefact", "22222222-1111-4111-8111-111111111111"), version: 3 },
		},
	])("rejects placement on $label", ({ ref }) => {
		const recorded = { ...annotation("pin"), ref: laterRef };
		expect(() => placePin(recorded, anchored, { ref, pinTargets: new Map() })).toThrow(InputValidationError);
	});

	it.each([
		{ label: "a non-candidate", changed: {}, choice: { kind: "candidate", nodeId } },
		{ label: "a missing target", changed: {}, choice: { kind: "manual", point: second } },
		{
			label: "an invalid position",
			changed: {},
			choice: { kind: "manual", point: { ...first, position: { x: -1, y: 0 } } },
		},
		{ label: "another version", choice: { kind: "manual", point: first }, changed: { ref: originalRef } },
		{
			label: "a changed binding",
			choice: { kind: "manual", point: first },
			changed: { bindingGeneration: identifier("generation", "22222222-1111-4111-8111-111111111111") },
		},
	] as const)("rejects confirmation with $label", (row) => {
		const target = {
			ref: laterRef,
			bindingGeneration: generation,
			pinTargets: new Map([
				[first.nodeId, { structure, context: revenue }],
				[nodeId, { structure }],
			]),
		};
		const placement = placePin(annotation("pin"), anchored, target);
		const current = { ...target, ...row.changed };
		expect(() => confirmPinPlacement(placement, current, row.choice)).toThrow(InputValidationError);
	});
});
