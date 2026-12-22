import { assert, describe, expect, it } from "vitest";

import { decodeCommentReply, decodeFeedbackReply } from "../../src/browser/viewer-comment-reply.ts";
import { ViewerFeedback } from "../../src/browser/viewer-feedback.ts";

const capability = "c".repeat(64);
const operation = "operation_12345678-1234-4234-8234-123456789abc";
const batchId = "batch_12345678-1234-4234-8234-123456789abc";
const ids = [1, 2, 3, 4].map((index) => `annotation_${index}2345678-1234-4234-8234-123456789abc`);

function fixture(canSend = true) {
	const comments = [
		{ kind: "quote", exact: "Text", start: 6, end: 10, comment: "First", annotationId: ids[0] },
		{
			kind: "document",
			comment: "Sent",
			annotationId: ids[1],
			feedback: { batchId: batchId.replace("1234", "5234"), status: "sent" },
		},
		{ kind: "document", comment: "Pending", annotationId: ids[2], feedback: { batchId, status: "pending" } },
		{
			kind: "pin",
			locatable: false,
			point: { nodeId: "e".repeat(64), position: { x: 0.25, y: 1 } },
			context: "Heading",
			elementId: "chapter",
			comment: "Last",
			annotationId: ids[3],
		},
	];
	const page = decodeCommentReply({
		kind: "page",
		capability,
		operation,
		revision: 4,
		comments,
		...(canSend ? { canSend: true } : {}),
	});
	if (page?.kind !== "page") {
		throw new Error("Invalid comment page");
	}
	return page;
}

describe(ViewerFeedback, () => {
	it("cannot send or check comments without a Pi recipient", () => {
		const page = fixture(false);
		const feedback = new ViewerFeedback();
		const selected = new Set(page.comments.map((row) => row.annotationId));
		expect({ check: feedback.check(page, page.comments[2]), preview: feedback.preview(page, selected) }).toStrictEqual({
			check: undefined,
			preview: undefined,
		});
	});

	it("previews only unsent comments in page order and admits a single confirmation", () => {
		const page = fixture();
		const feedback = new ViewerFeedback();
		const preview = feedback.preview(page, new Set(page.comments.map((row) => row.annotationId).toReversed()));
		expect({ preview, send: feedback.confirm(page), repeat: feedback.confirm(page) }).toStrictEqual({
			preview: [page.comments[0], page.comments[3]],
			send: { action: "send", capability, operation, revision: 4, annotationIds: [ids[0], ids[3]] },
			repeat: undefined,
		});
	});

	it.each(["started", "not-started"] as const)("reports a reply request separately from delivery (%s)", (status) => {
		const page = fixture();
		const feedback = new ViewerFeedback();
		const [row] = page.comments;
		assert.isDefined(row);
		feedback.preview(page, new Set([row.annotationId]));
		const request = feedback.confirm(page, "ask");
		assert.isDefined(request);
		const reply = decodeFeedbackReply({ kind: "feedback", status });
		expect({ request, outcome: feedback.receive(request, reply), again: feedback.confirm(page, "ask") }).toStrictEqual({
			request: { action: "ask", capability, operation, revision: 4, annotationIds: [row.annotationId] },
			outcome: status,
			again: undefined,
		});
	});

	it("refuses an empty selection or confirmation after refresh or cancellation", () => {
		const page = fixture();
		const feedback = new ViewerFeedback();
		const selected = new Set(page.comments.map((row) => row.annotationId));
		expect(feedback.preview(page, new Set())).toBeUndefined();
		feedback.preview(page, selected);
		expect([feedback.confirm(fixture()), feedback.confirm(page)]).toStrictEqual([undefined, undefined]);
		feedback.preview(page, selected);
		feedback.reset();
		expect(feedback.confirm(page)).toBeUndefined();
	});

	it.each([
		{ reply: undefined, outcome: "unknown" },
		{ reply: { kind: "feedback", status: "released" }, outcome: "unknown" },
		{ reply: { kind: "error", reason: "stale" }, outcome: "stale" },
		{ reply: { kind: "error", reason: "binding-changed" }, outcome: "binding-changed" },
		{ reply: { kind: "feedback", status: "sent" }, outcome: "sent" },
		{ reply: { kind: "feedback", status: "pending" }, outcome: "pending" },
	] as const)("ends confirmation after a Send reply of $reply", ({ reply, outcome }) => {
		const page = fixture();
		const feedback = new ViewerFeedback();
		feedback.preview(page, new Set(page.comments.map((row) => row.annotationId)));
		const send = feedback.confirm(page);
		assert.isDefined(send);
		expect([feedback.receive(send, reply), feedback.confirm(page)]).toStrictEqual([outcome, undefined]);
	});

	it.each([
		{ status: "released", outcome: "released" },
		{ status: "sent", outcome: "confirmed" },
	] as const)("ends a $status delivery check without authorising another Send", ({ status, outcome }) => {
		const page = fixture();
		const feedback = new ViewerFeedback();
		const check = feedback.check(page, page.comments[2]);
		expect(check).toStrictEqual({ action: "check-send", capability, batchId });
		assert.isDefined(check);
		const reply = { kind: "feedback", status } as const;
		expect({
			unconfirmed: feedback.confirm(page),
			outcome: feedback.receive(check, reply),
			repeat: feedback.receive(check, reply),
			after: feedback.confirm(page),
		}).toStrictEqual({
			unconfirmed: undefined,
			outcome,
			repeat: undefined,
			after: undefined,
		});
	});

	it("drops late replies and never checks private or sent rows", () => {
		const page = fixture();
		const feedback = new ViewerFeedback();
		expect(page.comments.slice(0, 2).map((row) => feedback.check(page, row))).toStrictEqual([undefined, undefined]);
		const check = feedback.check(page, page.comments[2]);
		assert.isDefined(check);
		feedback.reset();
		feedback.check(page, page.comments[2]);
		expect(feedback.receive(check, { kind: "feedback", status: "released" })).toBeUndefined();
		expect(feedback.confirm(page)).toBeUndefined();
	});
});
