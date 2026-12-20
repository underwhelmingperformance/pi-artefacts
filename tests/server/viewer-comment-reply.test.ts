import { describe, expect, it } from "vitest";

import {
	decodeCommentReply,
	decodeDraftReply,
	decodeEarlierDraftReply,
} from "../../src/browser/viewer-comment-reply.ts";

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

describe(decodeDraftReply, () => {
	const receipt = { kind: "draft", owner: "e".repeat(64), operation: page.operation };
	const temporary = { kind: "temporary-draft", owner: receipt.owner };
	const empty = { status: "empty", revision: 0 };
	const saved = { status: "saved", revision: 1, userComment: "One\n🌍", target: { kind: "document" } };
	const pinned = { kind: "pin", point };
	const quoted = { kind: "quote", start: quote.start, end: quote.end, exact: quote.exact };
	const limit = saved.userComment.length;

	it.each([
		temporary,
		{ ...receipt, draft: empty },
		{ ...receipt, draft: { ...empty, revision: 2 } },
		{ ...receipt, draft: saved },
		{ ...receipt, draft: { ...saved, target: pinned } },
		{ ...receipt, draft: { ...saved, target: quoted } },
		{ ...receipt, draft: { ...saved, target: { kind: "lost" } } },
		{ kind: "error", reason: "conflict" },
	])("decodes a private draft response %j", (reply) => {
		expect(decodeDraftReply(reply, (candidate) => candidate.nodeId === point.nodeId, limit)).toStrictEqual(reply);
	});

	it.each([
		page,
		{ ...temporary, owner: "invalid" },
		{ ...temporary, draft: empty },
		{ ...temporary, operation: page.operation },
		{ kind: "error", reason: "invalid-draft" },
		{ kind: "error", reason: "conflict", draft: saved },
		{ ...receipt, draft: empty, capability: page.capability },
		{ ...receipt, draft: empty, owner: "g".repeat(64) },
		{ ...receipt, draft: empty, operation: pin.annotationId },
		{ ...receipt, draft: { ...empty, revision: -1 } },
		{ ...receipt, draft: { ...empty, revision: 0.5 } },
		{ ...receipt, draft: { ...empty, revision: 2 ** 53 } },
		{ ...receipt, draft: { ...empty, userComment: "Text" } },
		{ ...receipt, draft: { ...saved, revision: 0 } },
		{ ...receipt, draft: { ...saved, userComment: "" } },
		{ ...receipt, draft: { ...saved, userComment: "Too long" } },
		{ ...receipt, draft: { ...saved, userComment: "a\rb" } },
		{ ...receipt, draft: { ...saved, userComment: "\uD800" } },
	])("rejects an invalid draft receipt %j", (reply) => {
		expect(decodeDraftReply(reply, () => true, limit)).toBeUndefined();
	});

	it.each([
		{ kind: "document", point },
		{ kind: "lost", exact: "Text" },
		{ ...pinned, point: { ...point, nodeId: "bad" } },
		{ ...pinned, point: { ...point, position: { x: 0, y: -1 } } },
		{ ...quoted, end: 3 },
		{ ...quoted, digest: "a".repeat(64) },
		{ kind: "selection" },
	])("rejects a malformed draft target %j", (target) => {
		const reply = { ...receipt, draft: { ...saved, target } };
		expect(decodeDraftReply(reply, () => true, limit)).toBeUndefined();
	});

	it("requires the pinned element to belong to this preview", () => {
		const reply = { ...receipt, draft: { ...saved, target: pinned } };
		expect(decodeDraftReply(reply, () => false, limit)).toBeUndefined();
	});
});

describe(decodeEarlierDraftReply, () => {
	const earlier = { kind: "earlier-draft", owner: "d".repeat(64) };
	const saved = { status: "saved", userComment: "Check", target: { kind: "pin", point } };
	const limit = saved.userComment.length;

	it.each([
		{ ...earlier, draft: { status: "empty" } },
		{ ...earlier, draft: saved },
		{ ...earlier, draft: { ...saved, target: { kind: "lost" } } },
		{ kind: "error", reason: "binding-changed" },
	])("decodes an earlier draft response %j", (reply) => {
		expect(decodeEarlierDraftReply(reply, () => true, limit)).toStrictEqual(reply);
	});

	it.each([
		{ ...earlier, owner: "bad", draft: saved },
		{ ...earlier, operation: page.operation, draft: saved },
		{ ...earlier, draft: { ...saved, revision: 1 } },
		{ ...earlier, draft: { ...saved, userComment: "Too long" } },
		{ ...earlier, draft: { ...saved, target: { kind: "quote", start: 2, end: 3, exact: "🌍" } } },
		{ ...earlier, draft: { ...saved, status: "empty" } },
		{ ...earlier, kind: "draft", operation: page.operation, draft: { ...saved, revision: 1 } },
	])("rejects a malformed or current draft response %j", (reply) => {
		expect(decodeEarlierDraftReply(reply, () => true, limit)).toBeUndefined();
	});

	it("checks an earlier pin against this preview and keeps the two draft responses distinct", () => {
		const reply = { ...earlier, draft: saved };
		expect(decodeEarlierDraftReply(reply, () => false, limit)).toBeUndefined();
		expect(decodeDraftReply(reply, () => true, limit)).toBeUndefined();
	});
});
