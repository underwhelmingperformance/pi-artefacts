import { describe, expect, it } from "vitest";

import {
	decodeFeedbackSelection,
	feedbackAnnotation,
	feedbackDelivery,
	feedbackFreeze,
	feedbackRelease,
} from "../../src/domain/feedback.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { reviewAnnotationId, ReviewConflictError, reviewDigest } from "../../src/domain/review-journal.ts";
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

describe("feedback batches", () => {
	const requested = decodeFeedbackSelection(selection);
	const pending = { selection: requested };
	const delivered = { ...pending, entryId: "entry" };

	const { ref, batchId } = requested;
	const submitted = {
		bindingGeneration: binding.generation,
		anchor: { kind: "document" },
		submissionPoint: { leafDigest: reviewDigest("leaf"), ancestryDigest: requested.ancestryDigest },
		annotation: { id: first, ref, kind: "document", userComment: "Edit this", submittedFrom: "trusted-shell" },
	} as const;
	const value = { ref, submitted };
	const frozen = { value, feedback: { batchId } };

	it("includes a private annotation on first send and a frozen annotation on replay", () => {
		expect(feedbackAnnotation(requested, "freeze", { value })).toStrictEqual(submitted);
		expect(feedbackAnnotation(requested, "replay", frozen)).toStrictEqual(submitted);
	});

	it.each([
		["freeze", undefined],
		["freeze", {}],
		["freeze", frozen],
		["replay", { value }],
	] as const)("rejects an unavailable annotation on %s %#", (kind, current) => {
		expect(() => feedbackAnnotation(requested, kind, current)).toThrow(new ReviewConflictError("revision"));
	});

	it("rejects a selected comment from another version", () => {
		const other = { ...requested, ref: { ...ref, version: ref.version + 1 } };
		expect(() => feedbackAnnotation(other, "replay", frozen)).toThrow(new ReviewConflictError("authority"));
	});

	it("freezes a new batch at the selected revision", () => {
		expect(feedbackFreeze({ revision: 4 }, requested)).toStrictEqual({ kind: "freeze", batch: pending });
	});

	it.each([undefined, 5])("rejects a new batch at journal revision %s", async (revision) => {
		await expect(Promise.try(() => feedbackFreeze({ revision }, requested))).rejects.toStrictEqual(
			new ReviewConflictError("revision"),
		);
	});

	it.each([pending, delivered])("replays the exact selection with its delivery status %#", (batch) => {
		expect(feedbackFreeze(batch, decodeFeedbackSelection(selection))).toStrictEqual({ kind: "replay", batch });
	});

	it.each([{ annotationIds: [first, second] }, { leafId: "other" }, { expectedRevision: 5 }])(
		"rejects a different selection for the same batch %#",
		async (change) => {
			await expect(Promise.try(() => feedbackFreeze(pending, { ...requested, ...change }))).rejects.toStrictEqual(
				new ReviewConflictError("operation"),
			);
		},
	);

	it("rejects reuse of a released batch", async () => {
		await expect(Promise.try(() => feedbackFreeze("released", requested))).rejects.toStrictEqual(
			new ReviewConflictError("operation"),
		);
	});

	it("records delivery once and replays the same receipt", () => {
		const record = { ...delivered, annotations: [] };
		expect(feedbackDelivery({ ...pending, annotations: [] }, "entry")).toStrictEqual({ kind: "deliver", record });
		expect(feedbackDelivery(record, "entry")).toStrictEqual({ kind: "replay", record });
	});

	it.each([undefined, { ...delivered, annotations: [] }])(
		"rejects delivery without a matching batch %#",
		async (record) => {
			await expect(Promise.try(() => feedbackDelivery(record, "other"))).rejects.toStrictEqual(
				new ReviewConflictError("operation"),
			);
		},
	);

	it("releases a pending batch in the same scope", () => {
		expect(feedbackRelease(pending, scopeId)).toBe(requested.batchId);
	});

	it.each([
		{ batch: undefined, scope: scopeId },
		{ batch: delivered, scope: scopeId },
		{ batch: pending, scope: reviewDigest("other") },
	])("rejects release without a pending batch in this scope %#", async ({ batch, scope }) => {
		await expect(Promise.try(() => feedbackRelease(batch, scope))).rejects.toStrictEqual(
			new ReviewConflictError("operation"),
		);
	});
});
