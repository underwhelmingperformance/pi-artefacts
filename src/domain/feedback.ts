import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";

import { parseIdentifier } from "../api/identifiers.ts";
import type { AnnotationId, BatchId, BindingId, Generation, VersionRef } from "../api/types.ts";
import { arrayValues, fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import { referenceRef, referenceText, sameReference } from "./retained-reference.ts";
import { REVIEW_RECORD_MAXIMUM_BYTES, ReviewConflictError, reviewHash } from "./review-journal.ts";
import type { ReviewCommit, SubmittedReview } from "./review-journal.ts";

export interface FeedbackSelection {
	readonly scopeId: string;
	readonly batchId: BatchId;
	readonly ref: VersionRef;
	readonly bindingId: BindingId;
	readonly bindingGeneration: Generation;
	readonly sessionId: string;
	readonly leafId: string;
	readonly ancestryDigest: string;
	readonly expectedRevision: number;
	readonly annotationIds: readonly AnnotationId[];
}

interface FeedbackBatch {
	readonly selection: FeedbackSelection;
	readonly entryId?: string;
}

export interface FeedbackRecord extends FeedbackBatch {
	readonly annotations: readonly SubmittedReview[];
}

type FeedbackFreezeState = FeedbackBatch | "released" | { readonly revision: number | undefined };

interface FeedbackFreeze {
	readonly kind: "freeze" | "replay";
	readonly batch: FeedbackBatch;
}

interface FeedbackDelivery {
	readonly kind: "deliver" | "replay";
	readonly record: FeedbackRecord;
}

export function feedbackFreeze(current: FeedbackFreezeState, selection: FeedbackSelection): FeedbackFreeze {
	if (current === "released") {
		throw new ReviewConflictError("operation");
	}
	if ("selection" in current) {
		if (!isDeepStrictEqual(current.selection, selection)) {
			throw new ReviewConflictError("operation");
		}
		return { kind: "replay", batch: current };
	}
	if (current.revision !== selection.expectedRevision) {
		throw new ReviewConflictError("revision");
	}
	return { kind: "freeze", batch: { selection } };
}

interface FeedbackTarget {
	readonly value?: Pick<ReviewCommit, "ref" | "submitted">;
	readonly feedback?: { readonly batchId: BatchId };
}

export function feedbackAnnotation(
	selection: FeedbackSelection,
	kind: FeedbackFreeze["kind"],
	current: FeedbackTarget | undefined,
): SubmittedReview {
	const expectedBatch = kind === "replay" ? selection.batchId : undefined;
	if (!current?.value || current.feedback?.batchId !== expectedBatch) {
		throw new ReviewConflictError("revision");
	}
	if (!sameReference(selection.ref, current.value.ref)) {
		throw new ReviewConflictError("authority");
	}
	return current.value.submitted;
}

export function feedbackDelivery(frozen: FeedbackRecord | undefined, entryId: string): FeedbackDelivery {
	if (!frozen || (frozen.entryId !== undefined && frozen.entryId !== entryId)) {
		throw new ReviewConflictError("operation");
	}
	if (frozen.entryId !== undefined) {
		return { kind: "replay", record: frozen };
	}
	return { kind: "deliver", record: { ...frozen, entryId } };
}

export function feedbackRelease(batch: FeedbackBatch | undefined, scopeId: string): BatchId {
	if (batch?.selection.scopeId !== scopeId || batch.entryId !== undefined) {
		throw new ReviewConflictError("operation");
	}
	return batch.selection.batchId;
}

export function feedbackRevision(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new InputValidationError("Expected the revision of the selected comments.");
	}
	return value;
}

export function feedbackAnnotationIds(value: unknown): readonly AnnotationId[] {
	const ids = new Set<AnnotationId>();
	for (const item of arrayValues(value)) {
		const id = parseIdentifier("annotation", item);
		if (!id.ok || ids.has(id.value)) {
			throw new InputValidationError("Select each annotation only once.");
		}
		ids.add(id.value);
	}
	if (ids.size === 0) {
		throw new InputValidationError("Select at least one annotation.");
	}
	return [...ids];
}

export function decodeFeedbackSelection(value: unknown): FeedbackSelection {
	return validateInput(() => {
		const fields = fixedDataFields(value, [
			[
				"scopeId",
				"batchId",
				"ref",
				"bindingId",
				"bindingGeneration",
				"sessionId",
				"leafId",
				"ancestryDigest",
				"expectedRevision",
				"annotationIds",
			],
		]);
		const batch = parseIdentifier("batch", fields.get("batchId"));
		const binding = parseIdentifier("binding", fields.get("bindingId"));
		const generation = parseIdentifier("generation", fields.get("bindingGeneration"));
		const sessionId = referenceText(fields.get("sessionId"));
		const leafId = referenceText(fields.get("leafId"));
		const expectedRevision = feedbackRevision(fields.get("expectedRevision"));
		if (!batch.ok || !binding.ok || !generation.ok) {
			throw new InputValidationError("Invalid feedback batch or destination.");
		}
		const selection = {
			scopeId: reviewHash(fields.get("scopeId")),
			batchId: batch.value,
			ref: referenceRef(fields.get("ref")),
			bindingId: binding.value,
			bindingGeneration: generation.value,
			sessionId,
			leafId,
			ancestryDigest: reviewHash(fields.get("ancestryDigest")),
			expectedRevision,
			annotationIds: feedbackAnnotationIds(fields.get("annotationIds")),
		};
		if (Buffer.byteLength(JSON.stringify(selection)) > REVIEW_RECORD_MAXIMUM_BYTES) {
			throw new InputValidationError("The feedback selection is too large. Select fewer comments.");
		}
		return selection;
	});
}
