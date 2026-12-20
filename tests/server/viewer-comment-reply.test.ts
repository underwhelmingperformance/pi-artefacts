import { describe, expect, it } from "vitest";

import { decodeCommentReply } from "../../src/browser/viewer-comment-reply.ts";

const point = { nodeId: "a".repeat(64), position: { x: 0.25, y: 0.75 } };
const pin = { index: 0, annotationId: "annotation_189cabd2-baf7-43c7-bc26-70b9a129b814", ...point };
const page = {
	kind: "page",
	capability: "c".repeat(64),
	operation: "operation_12345678-1234-4234-8234-123456789abc",
	revision: 1,
	comments: ["Review this", "Review that"],
	pins: [pin],
	saved: true,
};

const quote = {
	index: 1,
	annotationId: "annotation_289cabd2-baf7-43c7-bc26-70b9a129b814",
	start: 2,
	end: 4,
	exact: "🌍",
};

describe(decodeCommentReply, () => {
	it("distinguishes quoted comments and element pins on the same page", () => {
		const reply = { ...page, quotes: [quote] };
		expect(decodeCommentReply(reply, () => true)).toStrictEqual(reply);
	});

	it.each(
		[
			[quote, quote],
			[{ ...quote, index: 0 }],
			[{ ...quote, index: 2 }],
			[{ ...quote, annotationId: pin.annotationId }],
			[{ ...quote, start: -1 }],
			[{ ...quote, end: 3 }],
		].map((quotes) => ({ quotes })),
	)("rejects conflicting or malformed quote placements", ({ quotes }) => {
		expect(decodeCommentReply({ ...page, quotes }, () => true)).toBeUndefined();
	});

	it("rejects even empty pins without an element picker", () => {
		expect(decodeCommentReply({ ...page, pins: [] })).toBeUndefined();
	});

	it("accepts only placements from this preview", () => {
		const result = decodeCommentReply(page, (candidate) => candidate.nodeId === point.nodeId);
		expect(result).toStrictEqual(page);
		expect(decodeCommentReply(page, () => false)).toBeUndefined();
	});

	it.each([
		{ label: "duplicate annotation", pins: [pin, { ...pin, index: 1 }] },
		{
			label: "duplicate index",
			pins: [pin, { ...pin, annotationId: "annotation_289cabd2-baf7-43c7-bc26-70b9a129b814" }],
		},
		{ label: "unknown comment", pins: [{ ...pin, index: 2 }] },
		{ label: "invalid position", pins: [{ ...pin, position: { x: 1.25, y: 0 } }] },
	])("rejects a saved page with $label", ({ pins }) => {
		expect(decodeCommentReply({ ...page, pins }, () => true)).toBeUndefined();
	});
});
