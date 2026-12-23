import { describe, expect, it } from "vitest";

import {
	decodeCommentReply,
	decodeDraftReply,
	decodeEarlierDraftReply,
	decodeFeedbackReply,
} from "../../src/browser/viewer-comment-reply.ts";
import { commentPageSize } from "../../src/protocol/viewer-comments.ts";

const point = { nodeId: "a".repeat(64), position: { x: 0.25, y: 0.75 } };
const pin = {
	kind: "pin",
	annotationId: "annotation_189cabd2-baf7-43c7-bc26-70b9a129b814",
	comment: "Review this",
	point,
	locatable: true,
	context: "Demo report",
	elementId: "report",
};
const quote = {
	kind: "quote",
	annotationId: "annotation_289cabd2-baf7-43c7-bc26-70b9a129b814",
	comment: "Review that",
	start: 2,
	end: 4,
	exact: "🌍",
};
const whole = {
	kind: "document",
	annotationId: "annotation_389cabd2-baf7-43c7-bc26-70b9a129b814",
	comment: pin.comment,
};
const page = {
	kind: "page",
	capability: "c".repeat(64),
	operation: "operation_12345678-1234-4234-8234-123456789abc",
	revision: 1,
	comments: [whole, pin, quote],
	saved: true,
};

const batchId = "batch_12345678-1234-4234-8234-123456789abc";

describe(decodeCommentReply, () => {
	const next = "reply_12345678-1234-8234-8234-123456789abc";
	const texts = Array.from({ length: commentPageSize }, (_, index) => String(index));

	it.each([{ comments: [] }, { comments: ["<p>🌍</p>\n"] }, { comments: texts, next }])(
		"accepts literal replies and their continuation %j",
		(fields) => {
			const reply = { kind: "replies", ...fields };
			expect(decodeCommentReply(reply)).toStrictEqual(reply);
		},
	);

	it.each([
		{ comments: texts, next: page.operation },
		{ comments: [], next },
		{ comments: texts, batchId },
		{ comments: [...texts, "extra"] },
		{ comments: [""] },
		{ comments: ["\u001B"] },
		{ comments: ["x".repeat(16_385)] },
		{ comments: [{ text: "private" }] },
	])("rejects malformed replies %#", (fields) => {
		expect(decodeCommentReply({ kind: "replies", ...fields })).toBeUndefined();
	});

	it("identifies the saved comment even when another comment has the same text", () => {
		const reply = { ...page, canSend: true, addedAnnotationId: pin.annotationId };
		expect(decodeCommentReply(reply, () => true)).toStrictEqual(reply);
	});

	it.each([
		{ addedAnnotationId: page.operation },
		{ addedAnnotationId: whole.annotationId, saved: undefined },
		{ addedAnnotationId: pin.annotationId, comments: [whole] },
	])("rejects an invalid saved comment reference %#", (fields) => {
		expect(decodeCommentReply({ ...page, canSend: true, ...fields }, () => true)).toBeUndefined();
	});

	it("accepts a destination only when this page permits sending", () => {
		const reply = { ...page, canSend: true, destination: "Harbour report" };
		expect(decodeCommentReply(reply, () => true)).toStrictEqual(reply);
	});

	it.each([{ destination: "Elsewhere" }, { canSend: true, destination: "" }, { canSend: true, destination: "\u202E" }])(
		"rejects invalid destinations %#",
		(fields) => {
			expect(decodeCommentReply({ ...page, ...fields }, () => true)).toBeUndefined();
		},
	);

	it.each(["pending", "sent"])("keeps the %s batch on each selected row", (status) => {
		const comments = page.comments.map((row) => ({ ...row, feedback: { batchId, status } }));
		const reply = { ...page, comments };
		expect(decodeCommentReply(reply, () => true)).toStrictEqual(reply);
	});

	it.each([
		false,
		{ batchId },
		{ batchId: pin.annotationId, status: "sent" },
		{ batchId, status: "absent" },
		{ batchId, status: "pending", sessionId: "private" },
	])("rejects invalid feedback on a comment %j", (feedback) => {
		expect(decodeCommentReply({ ...page, comments: [{ ...whole, feedback }] })).toBeUndefined();
	});

	it("identifies document comments, pins and quotes on the same page", () => {
		const result = decodeCommentReply(page, (candidate) => candidate.nodeId === point.nodeId);
		expect(result).toStrictEqual(page);
	});

	it("keeps the original point and context available for Send without a picker", () => {
		const unplaced = { ...pin, locatable: false };
		const reply = { ...page, comments: [whole, unplaced, quote] };
		expect(decodeCommentReply(reply)).toStrictEqual(reply);
	});

	it.each([{ pins: [] }, { quotes: [] }])("rejects separate placements on an empty page %j", (placements) => {
		expect(decodeCommentReply({ ...page, ...placements, comments: [] })).toBeUndefined();
	});

	it("keeps pagination metadata with the comment rows", () => {
		const reply = { ...page, cursor: "older" };
		expect(decodeCommentReply(reply, () => true)).toStrictEqual(reply);
	});

	it("requires a picker that recognises every display point", () => {
		expect(decodeCommentReply(page)).toBeUndefined();
		expect(decodeCommentReply(page, () => false)).toBeUndefined();
	});

	it.each([
		{ label: "missing identity", comments: [{ kind: "document", comment: whole.comment }] },
		{ label: "invalid identity", comments: [{ ...quote, annotationId: page.operation }] },
		{ label: "duplicate document", comments: [whole, whole] },
		{ label: "duplicate pin", comments: [pin, pin] },
		{ label: "duplicate quote", comments: [quote, quote] },
		{ label: "shared document and pin identity", comments: [whole, { ...pin, annotationId: whole.annotationId }] },
		{ label: "shared pin and quote identity", comments: [pin, { ...quote, annotationId: pin.annotationId }] },
		{ label: "missing comment", comments: [{ kind: "document", annotationId: whole.annotationId }] },
		{ label: "invalid comment", comments: [{ ...pin, comment: 42 }] },
		{ label: "unknown kind", comments: [{ ...whole, kind: "section" }] },
		{ label: "document with a point", comments: [{ ...whole, point }] },
		{ label: "quote with a point", comments: [{ ...quote, point }] },
		{ label: "pin with a quote", comments: [{ ...quote, kind: "pin" }] },
		{ label: "invalid quote start", comments: [{ ...quote, start: -1 }] },
		{ label: "invalid quote length", comments: [{ ...quote, end: 3 }] },
		{
			label: "missing pin position",
			comments: [{ kind: "pin", annotationId: pin.annotationId, comment: pin.comment, locatable: false }],
		},
		{ label: "invalid node", comments: [{ ...pin, locatable: false, point: { ...point, nodeId: "not-a-node" } }] },
		{ label: "invalid locatable flag", comments: [{ ...pin, locatable: 1 }] },
		{ label: "invalid element ID", comments: [{ ...pin, elementId: "a".repeat(129) }] },
		{ label: "long pin context", comments: [{ ...pin, context: "a".repeat(161) }] },
		{ label: "invalid pin context", comments: [{ ...pin, context: "bad\tcontext" }] },
		{ label: "unrecognised pin field", comments: [{ ...pin, target: "private" }] },
		{ label: "invalid position", comments: [{ ...pin, point: { ...point, position: { x: 1.25, y: 0 } } }] },
	])("rejects a saved page with a $label", ({ comments }) => {
		expect(decodeCommentReply({ ...page, comments }, () => true)).toBeUndefined();
	});
});

describe(decodeFeedbackReply, () => {
	it.each(["pending", "sent", "released"])("accepts %s only as a feedback reply", (status) => {
		const reply = { kind: "feedback", status };
		expect(decodeFeedbackReply(reply)).toStrictEqual(reply);
		expect(decodeCommentReply(reply)).toBeUndefined();
	});

	it("accepts a viewer error", () => {
		const reply = { kind: "error", reason: "binding-changed" };
		expect(decodeFeedbackReply(reply)).toStrictEqual(reply);
	});

	it.each([
		page,
		{ kind: "feedback", status: "busy" },
		{ kind: "feedback", status: "absent" },
		{ kind: "feedback", status: "absent", comments: ["Text"] },
		{ kind: "feedback", status: "released", comments: ["Text"] },
		{ kind: "feedback", status: "pending", comments: ["Text"] },
		{ kind: "feedback", status: "sent", batchId },
		{ kind: "error", reason: "unknown" },
		{ kind: "error", reason: "conflict", sessionId: "private" },
	])("rejects an invalid feedback reply %j", (reply) => {
		expect(decodeFeedbackReply(reply)).toBeUndefined();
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
