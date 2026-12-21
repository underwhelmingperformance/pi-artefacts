import { describe, expect, it } from "vitest";

import { decodeFeedbackSelection } from "../../src/domain/feedback.ts";
import { ReviewConflictError, reviewAnnotationId, reviewDigest } from "../../src/domain/review-journal.ts";
import { prepareReviewReply, reviewReplyChange } from "../../src/domain/review-reply.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import { allocation, binding, operation } from "./storage-model-fixtures.ts";

const scopeId = reviewDigest("journal");
const annotationId = reviewAnnotationId(scopeId, operation.operationId);
const selection = decodeFeedbackSelection({
	scopeId,
	batchId: "batch_22222222-2222-4222-8222-222222222222",
	bindingId: binding.id,
	bindingGeneration: binding.generation,
	ref: allocation.ref,
	sessionId: operation.sessionId,
	leafId: "leaf",
	ancestryDigest: reviewDigest("branch"),
	expectedRevision: 1,
	annotationIds: [annotationId],
});
const commit = reviewDigest("submission");
const thread = { commit, selection, annotationId, entryId: "delivery" };
const other = reviewAnnotationId(reviewDigest("other"), operation.operationId);
const text = "A reply";
const input = { selection, annotationId, operation, text, entryId: thread.entryId };
const key = operationKeyDigest(operation);
const previous = {
	commit,
	replyId: "reply_4d3dbd7d-8646-8f61-ab97-86e40e91a3e0",
	operationId: operation.operationId,
	text,
};

describe("review replies", () => {
	it("inserts a reply once and replays an exact retry", () => {
		const next = prepareReviewReply({ ...thread, selection: decodeFeedbackSelection(selection) }, input, key);
		expect({
			next,
			first: reviewReplyChange(undefined, next),
			retry: reviewReplyChange(previous, next),
		}).toStrictEqual({
			next: {
				commit,
				receipt: {
					replyId: previous.replyId,
					operationId: operation.operationId,
					bindingId: binding.id,
					batchId: selection.batchId,
					annotationId,
					text,
				},
			},
			first: "insert",
			retry: "replay",
		});
	});

	it.each([
		{ delivered: undefined, request: input },
		{ delivered: { ...thread, entryId: "other" }, request: input },
		{ delivered: { ...thread, annotationId: other }, request: { ...input, annotationId: other } },
		{ delivered: { ...thread, annotationId: other }, request: input },
		{ delivered: thread, request: { ...input, operation: { ...operation, sessionId: "other" } } },
		{ delivered: thread, request: { ...input, selection: { ...selection, leafId: "other" } } },
	])("checks delivery and authority before deriving the receipt (%#)", ({ delivered, request }) => {
		expect(() => prepareReviewReply(delivered, request, "invalid")).toThrow(new ReviewConflictError("authority"));
	});

	it.each([
		{ commit: reviewDigest("other") },
		{ replyId: "reply_22222222-2222-4222-8222-222222222222" },
		{ operationId: "operation_22222222-2222-4222-8222-222222222222" },
		{ text: "Changed" },
	])("rejects a conflicting reply for the same operation key (%#)", (change) => {
		const next = prepareReviewReply(thread, input, key);
		expect(() => reviewReplyChange({ ...previous, ...change }, next)).toThrow(new ReviewConflictError("operation"));
	});
});
