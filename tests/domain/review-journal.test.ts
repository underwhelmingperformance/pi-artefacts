import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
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
