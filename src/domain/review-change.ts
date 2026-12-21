import { isDeepStrictEqual } from "node:util";

import { parseIdentifier } from "../api/identifiers.ts";
import type { AnnotationId, BatchId, Generation, OperationId, VersionRef } from "../api/types.ts";
import { InputValidationError } from "./input-errors.ts";
import { referenceRef, sameReference } from "./retained-reference.ts";
import {
	decodeReviewRevisionReceipt,
	ReviewConflictError,
	reviewDigest,
	reviewHash,
	reviewPlainComment,
} from "./review-journal.ts";
import type { ReviewCommit, ReviewOperation, ReviewRevisionReceipt } from "./review-journal.ts";

export interface SavedDraftSubmission {
	readonly scope: string;
	readonly revision: number;
}

export type ReviewChange =
	| ReviewRevision
	| {
			readonly scopeId: string;
			readonly next: ReviewCommit;
			readonly savedDraft?: SavedDraftSubmission;
	  };

export type ReviewRevision = {
	readonly scopeId: string;
	readonly ref: VersionRef;
	readonly bindingGeneration: Generation;
	readonly expectedRevision: number;
	readonly operationId: OperationId;
	readonly digest: string;
	readonly annotationId: AnnotationId;
} & ({ readonly action: "edit"; readonly userComment: string } | { readonly action: "delete" });

type JournalReceipt = Omit<ReviewCommit, "submitted"> | ReviewRevisionReceipt;

interface RevisionTarget {
	readonly value?: ReviewCommit;
	readonly feedback?: { readonly batchId: BatchId };
}

function revisionOperation(input: ReviewRevision): ReviewOperation {
	const { operationId, expectedRevision, action, digest, annotationId } = input;
	return { operationId, revision: expectedRevision + 1, action, digest, annotationId };
}

export function reviewConfirmation(change: ReviewChange) {
	const { ref, operation } = "next" in change ? change.next : { ref: change.ref, operation: revisionOperation(change) };
	return {
		ref,
		operationId: operation.operationId,
		matches: (actual: ReviewOperation) => isDeepStrictEqual(actual, operation),
	};
}

export function checkReviewRevision(input: ReviewRevision): void {
	if (
		!Number.isSafeInteger(input.expectedRevision) ||
		input.expectedRevision < 0 ||
		input.expectedRevision >= Number.MAX_SAFE_INTEGER ||
		!parseIdentifier("annotation", input.annotationId).ok ||
		!parseIdentifier("generation", input.bindingGeneration).ok ||
		!parseIdentifier("operation", input.operationId).ok
	) {
		throw new InputValidationError("Invalid annotation revision");
	}
	reviewHash(input.scopeId);
	reviewHash(input.digest);
	referenceRef(input.ref);
	if (input.action === "edit") {
		reviewPlainComment(input.userComment);
		return;
	}
	if (input.action !== "delete" || "userComment" in input) {
		throw new InputValidationError("Invalid annotation deletion");
	}
}

export function replayReviewRevision(input: ReviewRevision, existing: JournalReceipt): ReviewOperation {
	if (
		!reviewConfirmation(input).matches(existing.operation) ||
		existing.bindingGeneration !== input.bindingGeneration ||
		!sameReference(existing.ref, input.ref) ||
		(input.action === "edit" &&
			(!("edit" in existing) || existing.edit.commentDigest !== reviewDigest([input.operationId, input.userComment])))
	) {
		throw new ReviewConflictError("operation");
	}
	return existing.operation;
}

export function revisionPredecessor(
	input: ReviewRevision,
	head: { readonly revision: number; readonly id: string } | undefined,
): string {
	if (!head || head.revision !== input.expectedRevision) {
		throw new ReviewConflictError("revision");
	}
	return head.id;
}

export function editDigests(value: ReviewCommit, operationId: OperationId, userComment: string) {
	const { anchor, submissionPoint } = value.submitted;
	return {
		targetDigest: reviewDigest([anchor, submissionPoint]),
		commentDigest: reviewDigest([operationId, userComment]),
	};
}

export function prepareReviewRevision<Target extends RevisionTarget>(
	input: ReviewRevision,
	previous: string,
	current: Target | undefined,
) {
	if (!current?.value || current.feedback) {
		throw new ReviewConflictError("revision");
	}
	if (!sameReference(input.ref, current.value.ref)) {
		throw new ReviewConflictError("authority");
	}
	const { scopeId, ref, bindingGeneration } = input;
	const receipt = decodeReviewRevisionReceipt(
		{
			schemaVersion: 1,
			scope: scopeId,
			operation: revisionOperation(input),
			ref,
			bindingGeneration,
			previous,
			...(input.action === "edit" ? { edit: editDigests(current.value, input.operationId, input.userComment) } : {}),
		},
		scopeId,
	);
	return { target: { ...current, value: current.value }, receipt };
}

export function checkReviewAppend(
	next: ReviewCommit,
	latest: { readonly id: string; readonly value: JournalReceipt } | undefined,
): void {
	if (next.operation.revision !== (latest?.value.operation.revision ?? 0) + 1 || next.previous !== latest?.id) {
		throw new ReviewConflictError("revision");
	}
	if (latest && !sameReference(next.ref, latest.value.ref)) {
		throw new InputValidationError("Document journal version cannot change");
	}
}

export function prepareReviewSubmission(next: ReviewCommit, existing: ReviewOperation | undefined) {
	if (existing) {
		throw new ReviewConflictError("operation");
	}
	const { submitted, ...receipt } = next;
	return { submitted, receipt };
}
