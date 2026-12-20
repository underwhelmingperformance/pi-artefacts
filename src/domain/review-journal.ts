import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { parseIdentifier } from "../api/identifiers.ts";
import type {
	AnnotationId,
	AnnotationSnapshot,
	Generation,
	IdentifierTypes,
	OperationId,
	VersionRef,
} from "../api/types.ts";
import { submittedAnnotationAnchor } from "./annotation-resolution.ts";
import type { SubmittedAnnotationAnchor } from "./annotation-resolution.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import { referenceRef, sameReference } from "./retained-reference.ts";
import { reviewOwner } from "./review-owner.ts";
import type { ReviewOwner } from "./review-owner.ts";
import { StorageRecordError } from "./storage-errors.ts";

export interface ReviewReceipt {
	readonly operationId: OperationId;
	readonly revision: number;
	readonly annotationId?: AnnotationId;
}

export interface ReviewOperation extends ReviewReceipt {
	readonly action: "submit" | "edit" | "delete";
	readonly annotationId: AnnotationId;
	readonly digest: string;
}

export interface ReviewSubmissionPoint {
	readonly leafDigest: string;
	readonly ancestryDigest: string;
}

export interface SubmittedReview {
	readonly bindingGeneration: Generation;
	readonly annotation: AnnotationSnapshot;
	readonly anchor: SubmittedAnnotationAnchor;
	readonly submissionPoint: ReviewSubmissionPoint;
}

export interface ReviewHead {
	readonly schemaVersion: 1;
	readonly scope: string;
	readonly revision: number;
	readonly commit?: string;
}

interface ReviewCommitReceipt {
	readonly schemaVersion: 1;
	readonly scope: string;
	readonly previous?: string;
	readonly operation: ReviewOperation;
	readonly ref: VersionRef;
	readonly bindingGeneration: Generation;
}

export type ReviewRevisionReceipt = ReviewCommitReceipt & { readonly previous: string } & (
		| {
				readonly operation: ReviewOperation & { readonly action: "edit" };
				readonly edit: { readonly targetDigest: string; readonly commentDigest: string };
		  }
		| { readonly operation: ReviewOperation & { readonly action: "delete" } }
	);

interface SubmissionReceipt extends ReviewCommitReceipt {
	readonly operation: ReviewOperation & { readonly action: "submit" };
}

export interface ReviewCommit extends SubmissionReceipt {
	readonly submitted: SubmittedReview;
}

export interface SubmitReviewInput {
	readonly operationId: OperationId;
	readonly expectedRevision: number;
}

export interface DiscardReviewDraftInput extends SubmitReviewInput {
	readonly ref: VersionRef;
	readonly expectedBindingGeneration: Generation;
}

export interface SaveReviewDraftInput extends DiscardReviewDraftInput {
	readonly userComment: string;
}

interface ReviewReadInput {
	readonly ref: VersionRef;
	readonly cursor?: string;
	readonly limit: number;
}

export class ReviewConflictError extends Error {
	override readonly name = "ReviewConflictError";
	readonly kind: "authority" | "binding" | "revision" | "operation" | "draft";
	constructor(kind: ReviewConflictError["kind"]) {
		super("Review authority, operation identity or generation conflicts");
		this.kind = kind;
	}
}

export const REVIEW_RECORD_MAXIMUM_BYTES = 131_072;
export const REVIEW_COMMENT_MAXIMUM_UNITS = 16_384;

function identifier<Kind extends keyof IdentifierTypes>(kind: Kind, value: unknown): IdentifierTypes[Kind] {
	const result = parseIdentifier(kind, value);
	if (!result.ok) {
		throw new InputValidationError("Invalid review identifier");
	}
	return result.value;
}

export function reviewDigest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function reviewScope(storageId: string, owner: ReviewOwner): string {
	return reviewDigest({ storageId, owner: reviewOwner(owner) });
}

export function reviewAnnotationId(scope: string, operationId: OperationId): AnnotationId {
	const hash = reviewDigest({ scope, operationId });
	return identifier(
		"annotation",
		`annotation_${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`,
	);
}

function revision(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new InputValidationError("Invalid review revision");
	}
	return value;
}

export function reviewHash(value: unknown): string {
	if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) {
		throw new InputValidationError("Invalid review digest");
	}
	return value;
}

function reviewComment(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > REVIEW_COMMENT_MAXIMUM_UNITS ||
		!value.isWellFormed() ||
		Buffer.byteLength(value, "utf8") > 65_536
	) {
		throw new InputValidationError("Expected a bounded non-empty review comment");
	}
	return value;
}

export function reviewPlainComment(value: unknown): string {
	const text = reviewComment(value);
	for (const character of text) {
		const code = character.codePointAt(0) ?? 0;
		if ((code < 32 && code !== 10) || (code >= 127 && code <= 159)) {
			throw new InputValidationError("Control characters are not allowed in review text");
		}
	}
	return text;
}

export function saveReviewInput(value: unknown): SaveReviewDraftInput {
	return validateInput(() => {
		const fields = fixedDataFields(value, [
			["operationId", "expectedRevision", "ref", "expectedBindingGeneration", "userComment"],
		]);
		return {
			operationId: identifier("operation", fields.get("operationId")),
			expectedRevision: revision(fields.get("expectedRevision")),
			ref: referenceRef(fields.get("ref")),
			expectedBindingGeneration: identifier("generation", fields.get("expectedBindingGeneration")),
			userComment: reviewComment(fields.get("userComment")),
		};
	});
}

export function discardReviewInput(value: unknown): DiscardReviewDraftInput {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["operationId", "expectedRevision", "ref", "expectedBindingGeneration"]]);
		return {
			operationId: identifier("operation", fields.get("operationId")),
			expectedRevision: revision(fields.get("expectedRevision")),
			ref: referenceRef(fields.get("ref")),
			expectedBindingGeneration: identifier("generation", fields.get("expectedBindingGeneration")),
		};
	});
}

export function submitReviewInput(value: unknown): SubmitReviewInput {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["operationId", "expectedRevision"]]);
		return {
			operationId: identifier("operation", fields.get("operationId")),
			expectedRevision: revision(fields.get("expectedRevision")),
		};
	});
}

export function reviewReadInput(value: unknown): ReviewReadInput {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["ref"], ["ref", "cursor"], ["ref", "limit"], ["ref", "cursor", "limit"]]);
		const limit = fields.get("limit") ?? 50;
		const cursor = fields.get("cursor");
		if (
			typeof limit !== "number" ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > 100 ||
			(fields.has("cursor") && (typeof cursor !== "string" || cursor.length > 2048))
		) {
			throw new InputValidationError("Invalid review page");
		}
		return {
			ref: referenceRef(fields.get("ref")),
			limit,
			...(typeof cursor === "string" ? { cursor } : {}),
		};
	});
}

export function reviewReceipt(operation: ReviewOperation): ReviewReceipt {
	return {
		operationId: operation.operationId,
		revision: operation.revision,
		annotationId: operation.annotationId,
	};
}

function checkedRecord<Value>(use: () => Value): Value {
	try {
		return use();
	} catch (error) {
		throw new StorageRecordError(
			"review record",
			Error.isError(error) ? error : new Error("Review inspection failed", { cause: error }),
		);
	}
}

const receiptFields = ["schemaVersion", "scope", "operation", "ref", "bindingGeneration"];

function commitReceipt(fields: ReadonlyMap<string, unknown>, scope: string): ReviewCommitReceipt {
	const entry = fixedDataFields(fields.get("operation"), [
		["operationId", "revision", "action", "digest", "annotationId"],
	]);
	const action = entry.get("action");
	const currentRevision = revision(entry.get("revision"));
	if (
		fields.get("schemaVersion") !== 1 ||
		fields.get("scope") !== scope ||
		currentRevision === 0 ||
		fields.has("previous") !== currentRevision > 1 ||
		(action !== "submit" && action !== "edit" && action !== "delete")
	) {
		throw new InputValidationError("Invalid review commit");
	}
	const operationId = identifier("operation", entry.get("operationId"));
	const operation: ReviewOperation = {
		operationId,
		revision: currentRevision,
		action,
		digest: reviewHash(entry.get("digest")),
		annotationId: identifier("annotation", entry.get("annotationId")),
	};
	if (action === "submit" && operation.annotationId !== reviewAnnotationId(scope, operationId)) {
		throw new InputValidationError("Invalid review annotation identifier");
	}
	return {
		schemaVersion: 1,
		scope,
		operation,
		ref: referenceRef(fields.get("ref")),
		bindingGeneration: identifier("generation", fields.get("bindingGeneration")),
		...(fields.has("previous") ? { previous: reviewHash(fields.get("previous")) } : {}),
	};
}

function submissionReceipt(fields: ReadonlyMap<string, unknown>, scope: string): SubmissionReceipt {
	const receipt = commitReceipt(fields, scope);
	const { action } = receipt.operation;
	if (action !== "submit") {
		throw new InputValidationError("Expected a review submission");
	}
	return { ...receipt, operation: { ...receipt.operation, action } };
}

export function decodeReviewSubmissionReceipt(value: unknown, scope: string): SubmissionReceipt {
	return checkedRecord(() =>
		submissionReceipt(fixedDataFields(value, [receiptFields, [...receiptFields, "previous"]]), scope),
	);
}

export function decodeReviewRevisionReceipt(value: unknown, scope: string): ReviewRevisionReceipt {
	return checkedRecord(() => {
		const base = [...receiptFields, "previous"];
		const fields = fixedDataFields(value, [base, [...base, "edit"]]);
		const receipt = commitReceipt(fields, scope);
		const { action } = receipt.operation;
		if (receipt.previous === undefined || action === "submit" || fields.has("edit") !== (action === "edit")) {
			throw new InputValidationError("Invalid annotation revision");
		}
		const checked = { ...receipt, previous: receipt.previous };
		if (action === "delete") {
			return { ...checked, operation: { ...receipt.operation, action } };
		}
		const edit = fixedDataFields(fields.get("edit"), [["targetDigest", "commentDigest"]]);
		return {
			...checked,
			operation: { ...receipt.operation, action },
			edit: {
				targetDigest: reviewHash(edit.get("targetDigest")),
				commentDigest: reviewHash(edit.get("commentDigest")),
			},
		};
	});
}

function withAnnotation(receipt: SubmissionReceipt, value: unknown): ReviewCommit {
	const content = fixedDataFields(value, [["anchor", "submissionPoint", "userComment"]]);
	const point = fixedDataFields(content.get("submissionPoint"), [["leafDigest", "ancestryDigest"]]);
	const submissionPoint = {
		leafDigest: reviewHash(point.get("leafDigest")),
		ancestryDigest: reviewHash(point.get("ancestryDigest")),
	};
	const anchor = submittedAnnotationAnchor(content.get("anchor"));
	const { bindingGeneration, ref, operation } = receipt;
	return {
		...receipt,
		submitted: {
			bindingGeneration,
			anchor,
			submissionPoint,
			annotation: {
				id: operation.annotationId,
				ref,
				kind: anchor.kind,
				userComment: reviewComment(content.get("userComment")),
				submittedFrom: "trusted-shell",
			},
		},
	};
}

export function decodeStoredReviewCommit(receipt: SubmissionReceipt, content: unknown): ReviewCommit {
	return checkedRecord(() => withAnnotation(receipt, content));
}

export function decodeReviewCommit(value: unknown, scope: string): ReviewCommit {
	return checkedRecord(() => {
		const base = [...receiptFields, "submitted"];
		const fields = fixedDataFields(value, [base, [...base, "previous"]]);
		const receipt = submissionReceipt(fields, scope);
		const submitted = fixedDataFields(fields.get("submitted"), [
			["bindingGeneration", "annotation", "anchor", "submissionPoint"],
		]);
		const annotation = fixedDataFields(submitted.get("annotation"), [
			["id", "ref", "kind", "userComment", "submittedFrom"],
		]);
		const commit = withAnnotation(receipt, {
			anchor: submitted.get("anchor"),
			submissionPoint: submitted.get("submissionPoint"),
			userComment: annotation.get("userComment"),
		});
		if (
			annotation.get("id") !== receipt.operation.annotationId ||
			!sameReference(referenceRef(annotation.get("ref")), receipt.ref) ||
			submitted.get("bindingGeneration") !== receipt.bindingGeneration ||
			annotation.get("kind") !== commit.submitted.anchor.kind ||
			annotation.get("submittedFrom") !== "trusted-shell"
		) {
			throw new InputValidationError("Review annotation and receipt disagree");
		}
		return commit;
	});
}
