import { describe, expect, it } from "vitest";

import { decodeFeedbackSelection } from "../../src/domain/feedback.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { reviewAnnotationId, reviewDigest } from "../../src/domain/review-journal.ts";
import { allocation, binding, operation } from "./storage-model-fixtures.ts";

const scopeId = reviewDigest("journal");
const first = reviewAnnotationId(scopeId, operation.operationId);
const second = reviewAnnotationId(reviewDigest("other"), operation.operationId);
const selection = {
	scopeId,
	batchId: "batch_22222222-2222-4222-8222-222222222222",
	bindingId: binding.id,
	bindingGeneration: binding.generation,
	ref: allocation.ref,
	sessionId: "session",
	leafId: "leaf",
	ancestryDigest: reviewDigest("branch"),
	expectedRevision: 4,
	annotationIds: [second, first],
};

describe("feedback selection", () => {
	it("keeps the selected order and destination when the caller changes its selection", () => {
		const annotationIds = [...selection.annotationIds];
		const result = decodeFeedbackSelection({ ...selection, annotationIds });
		annotationIds.reverse();
		expect(result).toStrictEqual(selection);
	});

	it.each([
		{ annotationIds: [] },
		{ annotationIds: [first, first] },
		{ annotationIds: [binding.id] },
		{ annotationIds: [first, 2] },
		{
			annotationIds: Array.from({ length: 3000 }, (_, index) =>
				reviewAnnotationId(reviewDigest(index), operation.operationId),
			),
		},
		{ sessionId: "one\ntwo" },
		{ bindingGeneration: binding.id },
		{ batchId: operation.operationId },
		{ expectedRevision: 0 },
		{ expectedRevision: 2.5 },
		{ sessionId: "" },
		{ leafId: "" },
		{ ancestryDigest: "invalid" },
		{ scopeId: "invalid" },
		{ ref: { ...allocation.ref, version: 0 } },
		{ comment: "unsaved draft" },
	])("rejects an invalid selection %#", (change) => {
		expect(() => decodeFeedbackSelection({ ...selection, ...change })).toThrow(InputValidationError);
	});
});
