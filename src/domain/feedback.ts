import { Buffer } from "node:buffer";

import { parseIdentifier } from "../api/identifiers.ts";
import type { AnnotationId, BatchId, BindingId, Generation, VersionRef } from "../api/types.ts";
import { arrayValues, fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import { referenceRef, referenceText } from "./retained-reference.ts";
import { REVIEW_RECORD_MAXIMUM_BYTES, reviewHash } from "./review-journal.ts";
import type { SubmittedReview } from "./review-journal.ts";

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

export interface FeedbackRecord {
	readonly selection: FeedbackSelection;
	readonly annotations: readonly SubmittedReview[];
	readonly entryId?: string;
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
