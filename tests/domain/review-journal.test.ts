import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { SubmittedAnnotationAnchor } from "../../src/domain/annotation-resolution.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import {
	consumeExactReviewDraft,
	exactReviewMutationDigest,
	prepareExactReviewDraft,
} from "../../src/domain/exact-review-draft.ts";
import type { DraftTarget } from "../../src/domain/exact-review-draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	checkReviewAppend,
	reviewConfirmation,
	prepareReviewRevision,
	replayReviewRevision,
	revisionPredecessor,
} from "../../src/domain/review-change.ts";
import {
	decodeReviewCommit,
	discardReviewInput,
	reviewAnnotationId,
	reviewDigest,
	reviewReadInput,
	reviewScope,
	saveReviewInput,
	submitReviewInput,
} from "../../src/domain/review-journal.ts";
import { reviewOwner } from "../../src/domain/review-owner.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { allocation, binding, identity, operation } from "./storage-model-fixtures.ts";

const owner = { sessionId: "session", workspaceId: "workspace", branchId: "concrete-branch", bindingId: binding.id };
const scope = reviewScope(identity.storageId, owner);
const draft = { ref: allocation.ref, bindingGeneration: binding.generation, userComment: "Unicode 🦊 comment\n" };
const save = {
	operationId: operation.operationId,
	expectedRevision: 0,
	ref: allocation.ref,
	expectedBindingGeneration: binding.generation,
	userComment: draft.userComment,
};
const annotationId = reviewAnnotationId(scope, operation.operationId);
const commit = {
	schemaVersion: 1,
	scope,
	operation: {
		operationId: operation.operationId,
		revision: 1,
		action: "submit",
		digest: "a".repeat(64),
		annotationId,
	},
	ref: draft.ref,
	bindingGeneration: draft.bindingGeneration,
	submitted: {
		bindingGeneration: draft.bindingGeneration,
		anchor: { kind: "document" },
		submissionPoint: { leafDigest: reviewDigest("leaf"), ancestryDigest: reviewDigest("ancestry") },
		annotation: {
			id: annotationId,
			ref: draft.ref,
			kind: "document",
			userComment: draft.userComment,
			submittedFrom: "trusted-shell",
		},
	},
};

const invalidSaves = [
	{ ...save, operationId: "bad" },
	{ ...save, expectedRevision: -1 },
	{ ...save, expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
	{ ...save, expectedBindingGeneration: undefined },
	{ ...save, ref: { ...save.ref, version: 0 } },
	{ ...save, ref: { ...save.ref, unexpected: true } },
	{ ...save, userComment: "" },
	{ ...save, userComment: "\uD800" },
	{ ...save, userComment: "x".repeat(16_385) },
	{ ...save, quotedContext: "document-controlled" },
	{ ...save, authoriseSubmit: () => true },
];

describe("review journal checked records", () => {
	it("owns canonical detached requests and owner identity", () => {
		const input = { ...save, ref: { ...save.ref } };
		const parsed = saveReviewInput(input);
		input.ref.version = 999;
		expect(parsed).toStrictEqual(save);
		expect(reviewOwner(owner)).toStrictEqual(owner);
		expect(submitReviewInput({ expectedRevision: 1, operationId: operation.operationId })).toStrictEqual({
			operationId: operation.operationId,
			expectedRevision: 1,
		});
		const discard = {
			operationId: operation.operationId,
			expectedRevision: 2,
			ref: draft.ref,
			expectedBindingGeneration: binding.generation,
		};
		expect(discardReviewInput(discard)).toStrictEqual(discard);
		expect(() => discardReviewInput({ ...discard, userComment: "Not a save" })).toThrow(InputValidationError);
	});

	it.each(invalidSaves)("rejects malformed or oversized save %#", (input) => {
		expect(() => saveReviewInput(input)).toThrow(InputValidationError);
	});

	it.each([
		{},
		{ ...owner, branchId: "" },
		{ ...owner, sessionId: "x".repeat(257) },
		{ ...owner, bindingId: "invalid" },
		{ ...owner, extra: true },
	])("rejects malformed ownership %#", (input) => {
		expect(() => reviewOwner(input)).toThrow(InputValidationError);
	});

	it("decodes immutable submitted originals", () => {
		expect(decodeReviewCommit(commit, scope)).toStrictEqual(commit);
		const next = { ...commit, previous: reviewDigest(commit), operation: { ...commit.operation, revision: 2 } };
		expect(decodeReviewCommit(next, scope)).toStrictEqual(next);
	});

	it.each([
		{ action: "save", extra: { payloadDigest: reviewDigest(draft) } },
		{ action: "discard", extra: {} },
	])("rejects a private $action in the annotation journal", ({ action, extra }) => {
		const input = {
			schemaVersion: 1,
			scope,
			operation: { operationId: operation.operationId, revision: 1, action, digest: reviewDigest(draft) },
			ref: draft.ref,
			bindingGeneration: draft.bindingGeneration,
			...extra,
		};
		expect(() => decodeReviewCommit(input, scope)).toThrow(StorageRecordError);
	});

	it("requires the original submission point for document comments", () => {
		const { bindingGeneration, annotation, anchor } = commit.submitted;
		const input = { ...commit, submitted: { bindingGeneration, annotation, anchor } };
		expect(() => decodeReviewCommit(input, scope)).toThrow(StorageRecordError);
	});

	it.each([
		{ ...commit, bindingGeneration: "bad" },
		{ ...commit, operation: { ...commit.operation, annotationId: reviewAnnotationId(scope, newOperationId()) } },
		{ ...commit, ref: { ...draft.ref, version: 999 } },
		{ ...commit, schemaVersion: 2 },
		{ ...commit, scope: "other" },
		{ ...commit, previous: "bad" },
		{ ...commit, operation: { ...commit.operation, revision: 0 } },
		{ ...commit, operation: { ...commit.operation, revision: 2 } },
		{ ...commit, operation: { ...commit.operation, action: "discard" } },
		{ ...commit, operation: { ...commit.operation, action: "edit" } },
		{ ...commit, operation: { ...commit.operation, action: "delete" } },
		{ ...commit, payloadDigest: undefined },
		{ ...commit, userComment: draft.userComment },
	])("rejects inconsistent bounded commits %#", (input) => {
		expect(() => decodeReviewCommit(input, scope)).toThrow(StorageRecordError);
	});

	it("checks bounded cursor and limit reads", () => {
		expect(reviewReadInput({ ref: draft.ref })).toStrictEqual({ ref: draft.ref, limit: 50 });
		const input = { ref: draft.ref, cursor: "cursor", limit: 2 };
		expect(reviewReadInput(input)).toStrictEqual(input);
	});

	it.each([
		{ expectedBindingGeneration: binding.generation },
		{ ref: draft.ref, limit: 0 },
		{ ref: draft.ref, limit: 101 },
		{ ref: draft.ref, cursor: "x".repeat(2049) },
		{ ref: draft.ref, expectedBindingGeneration: binding.generation },
	])("rejects malformed pages %#", (input) => {
		expect(() => reviewReadInput(input)).toThrow(InputValidationError);
	});

	it("binds stable annotation identities to store, exact owner and operation", () => {
		expect(reviewAnnotationId(scope, operation.operationId)).toStrictEqual(annotationId);
		const identities = [
			annotationId,
			reviewAnnotationId(reviewScope(identity.storageId, { ...owner, branchId: "other" }), operation.operationId),
			reviewAnnotationId(reviewScope("other-store", owner), operation.operationId),
			reviewAnnotationId(scope, newOperationId()),
		];
		expect(new Set(identities).size).toBe(4);
	});
});

function submission(anchor: SubmittedAnnotationAnchor) {
	const annotation = { ...commit.submitted.annotation, kind: anchor.kind };
	const submitted = { ...commit.submitted, anchor, annotation };
	return decodeReviewCommit({ ...commit, submitted }, scope);
}

describe("review journal changes", () => {
	const original = submission({ kind: "document" });
	const head = { id: reviewDigest(original), revision: 1 };
	const update = {
		action: "edit",
		annotationId,
		userComment: "Revised",
		expectedRevision: 1,
		scopeId: scope,
		ref: draft.ref,
		bindingGeneration: binding.generation,
		operationId: draftIdentifier("operation", "operation_22222222-2222-4222-8222-222222222222"),
		digest: reviewDigest("edit"),
	} as const;
	const edit = {
		action: update.action,
		operationId: update.operationId,
		annotationId,
		revision: 2,
		digest: update.digest,
	};
	const receipt = {
		schemaVersion: 1,
		scope,
		previous: head.id,
		operation: edit,
		ref: draft.ref,
		bindingGeneration: binding.generation,
		edit: {
			targetDigest: reviewDigest([original.submitted.anchor, original.submitted.submissionPoint]),
			commentDigest: reviewDigest([update.operationId, update.userComment]),
		},
	} as const;

	it("binds an edit to the original target, the new text and the latest commit", () => {
		const previous = revisionPredecessor(update, head);
		const target = { value: original };
		expect(prepareReviewRevision(update, previous, target)).toStrictEqual({ target, receipt });
		expect(replayReviewRevision(update, receipt)).toStrictEqual(edit);
	});

	it.each([
		{ userComment: "Changed" },
		{ bindingGeneration: draftIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222") },
		{ ref: { ...draft.ref, version: 2 } },
		{ expectedRevision: 2 },
	])("rejects a different edit with the same operation ID %#", (change) => {
		expect(() => replayReviewRevision({ ...update, ...change }, receipt)).toThrow(
			expect.objectContaining({ name: "ReviewConflictError", kind: "operation" }),
		);
	});

	it("checks the predecessor before the version of a submission", () => {
		const latest = { id: head.id, value: original };
		const next = { ...original, ref: { ...draft.ref, version: 2 } };
		expect(() => {
			checkReviewAppend(next, latest);
		}).toThrow(expect.objectContaining({ name: "ReviewConflictError", kind: "revision" }));
		expect(() => {
			checkReviewAppend({ ...next, previous: head.id, operation: { ...next.operation, revision: 2 } }, latest);
		}).toThrow(InputValidationError);
	});

	it("requires the exact operation to confirm a lost reply", () => {
		const change = { scopeId: scope, next: original };
		const confirmation = reviewConfirmation(update);
		expect({
			submission: reviewConfirmation(change).matches(original.operation),
			revision: confirmation.matches(edit),
			other: confirmation.matches({ ...edit, digest: reviewDigest("other") }),
		}).toStrictEqual({ submission: true, revision: true, other: false });
	});
});

describe("submitting a saved review draft", () => {
	const point = { nodeId: reviewDigest("node"), position: { x: 0.25, y: 0.6 } };
	const pin = { kind: "pin", ...point, structure: reviewDigest("structure") } as const;
	const quote = { kind: "quote", start: 3, exact: "🦊", prefix: "fox" } as const;
	const passage = { kind: "quote", start: 3, end: 5, digest: reviewDigest(quote.exact) } as const;
	const document = { kind: "document" } as const;
	const draftScope = reviewDigest("private draft");
	const input = { ...save, operationId: newOperationId(), expectedRevision: 3 };
	const otherGeneration = draftIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222");

	function saved(target: DraftTarget, request = input) {
		return prepareExactReviewDraft(draftScope, { action: "save", input: request, target });
	}

	it.each([
		{ anchor: document, target: document },
		{ anchor: pin, target: { kind: "pin", point } },
		{ anchor: quote, target: passage },
	] as const)("clears the matching $anchor.kind draft under the submission operation", ({ anchor, target }) => {
		const cleared = {
			schemaVersion: 1,
			scope: draftScope,
			generation: binding.generation,
			operationId: commit.operation.operationId,
			state: { status: "empty", revision: 5 },
		} as const;
		expect(consumeExactReviewDraft(saved(target), 4, submission(anchor))).toStrictEqual({
			...cleared,
			digest: exactReviewMutationDigest(cleared),
		});
	});

	it.each([
		{ reason: "revision", anchor: document, current: saved(document, { ...input, expectedRevision: 2 }) },
		{
			reason: "generation",
			anchor: document,
			current: saved(document, { ...input, expectedBindingGeneration: otherGeneration }),
		},
		{ reason: "text", anchor: document, current: saved(document, { ...input, userComment: "Other" }) },
		{ reason: "quote text", anchor: quote, current: saved({ ...passage, digest: reviewDigest("🦉") }) },
		{ reason: "quote range", anchor: quote, current: saved({ ...passage, end: 6 }) },
		{ reason: "target kind", anchor: quote, current: saved(document) },
		{
			reason: "element",
			anchor: pin,
			current: saved({ kind: "pin", point: { ...point, nodeId: reviewDigest("other") } }),
		},
		{
			reason: "pin position",
			anchor: pin,
			current: saved({ kind: "pin", point: { ...point, position: { x: 0.25, y: 0.8 } } }),
		},
	])("rejects a change to the draft $reason", ({ current, anchor }) => {
		const next = submission(anchor);
		expect(() => consumeExactReviewDraft(current, 4, next)).toThrow(
			expect.objectContaining({ name: "ReviewConflictError", kind: "draft" }),
		);
	});
});
