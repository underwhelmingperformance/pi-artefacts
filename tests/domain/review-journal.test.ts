import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodeReviewCommit,
	decodeReviewHead,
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
const commit = {
	schemaVersion: 1,
	scope,
	operation: { operationId: operation.operationId, revision: 1, action: "save", digest: "a".repeat(64) },
	ref: draft.ref,
	bindingGeneration: draft.bindingGeneration,
	payloadDigest: reviewDigest(draft),
};
const head = { schemaVersion: 1, scope, revision: 1, commit: reviewDigest(commit) };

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

	it("decodes a small head", () => {
		expect(decodeReviewHead(head, scope)).toStrictEqual(head);
	});

	it("decodes a digest-only save and immutable submitted original", () => {
		expect(decodeReviewCommit(commit, scope)).toStrictEqual(commit);
		const operationId = newOperationId();
		const annotationId = reviewAnnotationId(scope, operationId);
		const submitted = {
			schemaVersion: 1,
			scope,
			previous: head.commit,
			operation: { operationId, revision: 2, action: "submit", digest: "b".repeat(64), annotationId },
			ref: draft.ref,
			bindingGeneration: draft.bindingGeneration,
			submitted: {
				bindingGeneration: draft.bindingGeneration,
				anchor: { kind: "document" },
				annotation: {
					id: annotationId,
					ref: draft.ref,
					kind: "document",
					userComment: draft.userComment,
					submittedFrom: "trusted-shell",
				},
			},
		};
		expect(decodeReviewCommit(submitted, scope)).toStrictEqual(submitted);
		expect(() => decodeReviewCommit({ ...submitted, bindingGeneration: "bad" }, scope)).toThrow(StorageRecordError);
		expect(() =>
			decodeReviewCommit(
				{
					...submitted,
					operation: { ...submitted.operation, annotationId: reviewAnnotationId(scope, newOperationId()) },
				},
				scope,
			),
		).toThrow(StorageRecordError);
		expect(() => decodeReviewCommit({ ...submitted, ref: { ...draft.ref, version: 999 } }, scope)).toThrow(
			StorageRecordError,
		);
	});

	it.each([
		{ ...commit, schemaVersion: 2 },
		{ ...commit, scope: "other" },
		{ ...commit, previous: "bad" },
		{ ...commit, operation: { ...commit.operation, revision: 0 } },
		{ ...commit, operation: { ...commit.operation, revision: 2 } },
		{ ...commit, operation: { ...commit.operation, action: "discard" } },
		{ ...commit, payloadDigest: undefined },
		{ ...commit, userComment: draft.userComment },
	])("rejects inconsistent bounded commits %#", (input) => {
		expect(() => decodeReviewCommit(input, scope)).toThrow(StorageRecordError);
	});

	it.each([
		{ ...head, revision: 0 },
		{ ...head, scope: "other" },
		{ ...head, revision: -1 },
		{ ...head, commit: "bad" },
	])("rejects invalid heads %#", (input) => {
		expect(() => decodeReviewHead(input, scope)).toThrow(StorageRecordError);
	});

	it("checks bounded existing cursor/limit reads", () => {
		expect(reviewReadInput({ ref: draft.ref })).toStrictEqual({ ref: draft.ref, limit: 50 });
		expect(
			reviewReadInput({ expectedBindingGeneration: binding.generation, cursor: "cursor", limit: 2 }),
		).toStrictEqual({ expectedBindingGeneration: binding.generation, cursor: "cursor", limit: 2 });
	});

	it.each([
		{ ref: draft.ref, limit: 0 },
		{ ref: draft.ref, limit: 101 },
		{ ref: draft.ref, cursor: "x".repeat(2049) },
		{ ref: draft.ref, expectedBindingGeneration: binding.generation },
	])("rejects malformed pages %#", (input) => {
		expect(() => reviewReadInput(input)).toThrow(InputValidationError);
	});

	it("binds stable annotation identities to store, exact owner and operation", () => {
		const annotationId = reviewAnnotationId(scope, operation.operationId);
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
