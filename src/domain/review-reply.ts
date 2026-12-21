import { isDeepStrictEqual } from "node:util";

import { parseIdentifier } from "../api/identifiers.ts";
import type { AnnotationId, ReplyId, ReplyReceipt } from "../api/types.ts";
import { decodeFeedbackSelection } from "./feedback.ts";
import type { FeedbackSelection } from "./feedback.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import { referenceText } from "./retained-reference.ts";
import { ReviewConflictError, reviewDigest, reviewHash, reviewPlainComment } from "./review-journal.ts";
import { parseOperationKey } from "./storage-model.ts";
import type { OperationKey } from "./storage-model.ts";

export interface ReplyPage {
	readonly items: readonly ReplyReceipt[];
	readonly next?: ReplyId;
}

interface ReplyDestination {
	readonly selection: FeedbackSelection;
	readonly entryId: string;
	readonly annotationId: AnnotationId;
}

export interface ReviewReply extends ReplyDestination {
	readonly operation: OperationKey;
	readonly text: string;
}

export interface ReplyThread extends ReplyDestination {
	readonly commit: string;
}

interface PreparedReply {
	readonly commit: string;
	readonly receipt: ReplyReceipt;
}

interface StoredReply {
	readonly commit: unknown;
	readonly replyId: unknown;
	readonly operationId: unknown;
	readonly text: unknown;
}

export function decodeReviewReply(value: unknown): ReviewReply {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["selection", "entryId", "operation", "annotationId", "text"]]);
		const annotation = parseIdentifier("annotation", fields.get("annotationId"));
		if (!annotation.ok) {
			throw new InputValidationError("Invalid reply target");
		}
		return {
			selection: decodeFeedbackSelection(fields.get("selection")),
			entryId: referenceText(fields.get("entryId")),
			operation: parseOperationKey(fields.get("operation")),
			annotationId: annotation.value,
			text: reviewPlainComment(fields.get("text")),
		};
	});
}

export function replyReceipt(
	{ bindingId, batchId }: FeedbackSelection,
	annotationId: AnnotationId,
	key: unknown,
	operation: unknown,
	value: unknown,
): ReplyReceipt {
	const id = parseIdentifier("operation", operation);
	if (!id.ok) {
		throw new InputValidationError("Invalid reply operation");
	}
	const receipt = { operationId: id.value, bindingId, batchId, annotationId, text: reviewPlainComment(value) };
	const hash = reviewDigest([reviewHash(key), receipt]);
	const reply = parseIdentifier(
		"reply",
		`reply_${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`,
	);
	if (!reply.ok) {
		throw new InputValidationError("Invalid reply identifier");
	}
	return { ...receipt, replyId: reply.value };
}

export function prepareReviewReply(
	thread: ReplyThread | undefined,
	{ selection, entryId, annotationId, operation, text }: ReviewReply,
	key: string,
): PreparedReply {
	if (
		!thread ||
		thread.entryId !== entryId ||
		thread.annotationId !== annotationId ||
		!selection.annotationIds.includes(annotationId) ||
		operation.sessionId !== selection.sessionId ||
		!isDeepStrictEqual(thread.selection, selection)
	) {
		throw new ReviewConflictError("authority");
	}
	return { commit: thread.commit, receipt: replyReceipt(selection, annotationId, key, operation.operationId, text) };
}

export function reviewReplyChange(
	previous: StoredReply | undefined,
	{ commit, receipt }: PreparedReply,
): "insert" | "replay" {
	if (!previous) {
		return "insert";
	}
	if (
		previous.commit !== commit ||
		previous.replyId !== receipt.replyId ||
		previous.operationId !== receipt.operationId ||
		previous.text !== receipt.text
	) {
		throw new ReviewConflictError("operation");
	}
	return "replay";
}
