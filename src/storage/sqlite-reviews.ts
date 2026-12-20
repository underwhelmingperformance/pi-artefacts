import { Buffer } from "node:buffer";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { parseIdentifier } from "../api/identifiers.ts";
import type { AnnotationId, Generation, OperationId, VersionRef } from "../api/types.ts";
import { elementPinPoint } from "../domain/annotation-resolution.ts";
import type { SubmittedAnnotationAnchor } from "../domain/annotation-resolution.ts";
import { decodeExactReviewDraft, exactReviewMutationDigest } from "../domain/exact-review-draft.ts";
import type { DraftTarget, ExactReviewDraftRecord } from "../domain/exact-review-draft.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import type { PinPlacement } from "../domain/pin-placement.ts";
import { referenceRef, sameReference } from "../domain/retained-reference.ts";
import {
	decodeReviewCommit,
	decodeReviewRevisionReceipt,
	decodeReviewSubmissionReceipt,
	decodeStoredReviewCommit,
	REVIEW_RECORD_MAXIMUM_BYTES,
	ReviewConflictError,
	reviewDigest,
	reviewHash,
	reviewPlainComment,
} from "../domain/review-journal.ts";
import type {
	ReviewCommit,
	ReviewHead,
	ReviewOperation,
	ReviewReceipt,
	ReviewRevisionReceipt,
} from "../domain/review-journal.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { STATIC_HTML_LIMITS } from "../export/static-html-types.ts";
import { errorCause } from "./errors.ts";

export const REVIEW_DRAFT_SCOPE_BATCH = 100;

export interface SavedDraftSubmission {
	readonly scope: string;
	readonly revision: number;
}

export interface ReviewChange {
	readonly scopeId: string;
	readonly next: ReviewCommit;
	readonly savedDraft?: SavedDraftSubmission;
}

export type ReviewRevision = {
	readonly scopeId: string;
	readonly ref: VersionRef;
	readonly bindingGeneration: Generation;
	readonly expectedRevision: number;
	readonly operationId: OperationId;
	readonly digest: string;
	readonly annotationId: AnnotationId;
} & ({ readonly action: "edit"; readonly userComment: string } | { readonly action: "delete" });

export interface ReviewSubmissionRequest {
	readonly before?: number;
	readonly limit: number;
}

export interface ReviewJournalPosition {
	readonly id: string;
	readonly revision: number;
}

export interface ReviewSubmissionPage {
	readonly entries: readonly ReviewCommitEntry[];
	readonly position?: ReviewJournalPosition;
}

export interface ReviewCommitEntry {
	readonly id: string;
	readonly value: ReviewCommit;
}

export interface SavedPinPlacement {
	readonly revision: number;
	readonly match: Extract<PinPlacement["match"], { kind: "confirmed" }>;
}

export interface PinPlacementChange {
	readonly sourceScope: string;
	readonly targetScope: string;
	readonly commitId: string;
	readonly target: VersionRef;
	readonly expectedRevision: number;
	readonly match: SavedPinPlacement["match"];
}

export const reviewSchema = `
	CREATE TABLE IF NOT EXISTS exact_review_draft (
		scope TEXT PRIMARY KEY,
		record TEXT NOT NULL CHECK (json_valid(record) AND json_extract(record, '$.scope') IS scope)
	) STRICT;
	CREATE TABLE IF NOT EXISTS review_commit (
		id TEXT PRIMARY KEY,
		record TEXT NOT NULL CHECK (json_valid(record)),
		scope TEXT AS (json_extract(record, '$.scope')) NOT NULL,
		revision INTEGER AS (json_extract(record, '$.operation.revision')) NOT NULL
			CHECK (revision BETWEEN 1 AND 9007199254740991),
		previous TEXT AS (json_extract(record, '$.previous')) UNIQUE REFERENCES review_commit(id),
		operation_id TEXT AS (json_extract(record, '$.operation.operationId')) NOT NULL,
		action TEXT AS (json_extract(record, '$.operation.action')) NOT NULL CHECK (action IN ('submit', 'edit', 'delete')),
		annotation_id TEXT AS (json_extract(record, '$.operation.annotationId')) NOT NULL,
		artefact TEXT AS (json_extract(record, '$.ref.artefactId')) NOT NULL,
		version INTEGER AS (json_extract(record, '$.ref.version')) NOT NULL CHECK (version > 0),
		UNIQUE (scope, revision),
		UNIQUE (scope, operation_id)
	) STRICT;
	CREATE UNIQUE INDEX IF NOT EXISTS review_add ON review_commit(scope, annotation_id) WHERE action = 'submit';
	CREATE UNIQUE INDEX IF NOT EXISTS review_delete ON review_commit(scope, annotation_id) WHERE action = 'delete';
	CREATE INDEX IF NOT EXISTS review_changes ON review_commit(scope, annotation_id, revision);
	CREATE INDEX IF NOT EXISTS review_submissions ON review_commit(scope, revision) WHERE action = 'submit';
	CREATE TABLE IF NOT EXISTS review_annotation (
		commit_id TEXT PRIMARY KEY REFERENCES review_commit(id),
		content TEXT NOT NULL CHECK (json_valid(content))
	) STRICT;
	CREATE TABLE IF NOT EXISTS review_pin_placement (
		target_scope TEXT NOT NULL,
		source_commit TEXT NOT NULL REFERENCES review_commit(id),
		revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
		source TEXT NOT NULL CHECK (source IN ('candidate', 'manual')),
		node_id TEXT NOT NULL CHECK (octet_length(node_id) = 64),
		x REAL NOT NULL CHECK (x BETWEEN 0 AND 1),
		y REAL NOT NULL CHECK (y BETWEEN 0 AND 1),
		PRIMARY KEY (target_scope, source_commit)
	) STRICT;
	CREATE INDEX IF NOT EXISTS review_pin_source ON review_pin_placement(source_commit);
	CREATE TRIGGER IF NOT EXISTS preserve_review_commit BEFORE DELETE ON review_commit BEGIN
		SELECT RAISE(ABORT, 'Cannot delete a review commit');
	END;
	CREATE TRIGGER IF NOT EXISTS preserve_review_identity BEFORE UPDATE ON review_commit BEGIN
		SELECT RAISE(ABORT, 'Cannot change a review commit');
	END;
`;

type Row = Readonly<Record<string, unknown>>;
type Connection = Readonly<Pick<DatabaseSync, "prepare">>;

function draftTarget(anchor: SubmittedAnnotationAnchor): DraftTarget {
	const { kind } = anchor;
	if (kind === "pin") {
		return { kind, point: { nodeId: anchor.nodeId, position: anchor.position } };
	}
	if (kind === "quote") {
		const { start, exact } = anchor;
		return { kind, start, end: start + exact.length, digest: reviewDigest(exact) };
	}
	return { kind };
}

const boundedRecord = `CASE WHEN octet_length(record) <= ${REVIEW_RECORD_MAXIMUM_BYTES} THEN record END AS record`;

// The rendition reserves six bytes per byte of text, enough for JSON Unicode escapes in a full selection.
const quoteRecordMaximum = REVIEW_RECORD_MAXIMUM_BYTES + STATIC_HTML_LIMITS.outputBytes;
const readReceipt = `SELECT CASE WHEN octet_length(id) = 64 THEN id END AS id, ${boundedRecord},
	CASE WHEN octet_length(annotation_id) <= 64 THEN annotation_id END AS annotation_id FROM review_commit`;
const readCommit = `SELECT CASE WHEN octet_length(original.id) = 64 THEN original.id END AS id,
	CASE WHEN octet_length(original.record) <= ${REVIEW_RECORD_MAXIMUM_BYTES} THEN original.record END AS record,
	CASE WHEN octet_length(latest.id) = 64 THEN latest.id END AS latest_id,
	CASE WHEN octet_length(latest.record) <= ${REVIEW_RECORD_MAXIMUM_BYTES} THEN latest.record END AS latest_record,
	commit_id IS NOT NULL AS has_content,
	CASE WHEN octet_length(content) <= ${quoteRecordMaximum} THEN content END AS content
	FROM review_commit AS original LEFT JOIN review_annotation ON commit_id = original.id
	LEFT JOIN review_commit AS latest ON latest.id = (
		SELECT id FROM review_commit WHERE scope = original.scope AND annotation_id = original.annotation_id
		ORDER BY revision DESC LIMIT 1
	) WHERE original.action = 'submit' AND original.scope = ?`;
const visible = `NOT EXISTS (
	SELECT 1 FROM review_commit AS removed WHERE removed.action = 'delete'
		AND removed.scope = original.scope AND removed.annotation_id = original.annotation_id
)`;

type ReviewRecord = ReviewCommit | ExactReviewDraftRecord;

function checkSize(bytes: number, value: ReviewRecord): void {
	const quoted = "submitted" in value && value.submitted.anchor.kind === "quote";
	if (bytes > (quoted ? quoteRecordMaximum : REVIEW_RECORD_MAXIMUM_BYTES)) {
		throw new InputValidationError("Oversized review record");
	}
}

function recordText(text: unknown): string {
	if (typeof text !== "string") {
		throw new InputValidationError("Missing or oversized review record");
	}
	return text;
}

interface Original {
	readonly id: string;
	readonly receipt: Omit<ReviewCommit, "submitted">;
}

interface CurrentReview extends Original {
	readonly receiptBytes: number;
	readonly value?: ReviewCommit;
}

function revisionId(original: Original, receipt: ReviewRevisionReceipt): string {
	return reviewDigest([original.id, original.receipt, receipt]);
}

function checkedRevision(original: Original, id: string, record: unknown): ReviewRevisionReceipt {
	const receipt = decodeReviewRevisionReceipt(JSON.parse(recordText(record)), original.receipt.scope);
	if (
		receipt.operation.annotationId !== original.receipt.operation.annotationId ||
		receipt.operation.revision <= original.receipt.operation.revision ||
		!sameReference(receipt.ref, original.receipt.ref) ||
		id !== revisionId(original, receipt)
	) {
		throw new InputValidationError("Invalid annotation revision");
	}
	return receipt;
}

function editDigests(value: ReviewCommit, operationId: OperationId, userComment: string) {
	const { anchor, submissionPoint } = value.submitted;
	return {
		targetDigest: reviewDigest([anchor, submissionPoint]),
		commentDigest: reviewDigest([operationId, userComment]),
	};
}

function annotationContent(value: ReviewCommit, receiptBytes: number, userComment: string): string {
	const { anchor, submissionPoint } = value.submitted;
	const content = JSON.stringify({ anchor, submissionPoint, userComment });
	checkSize(receiptBytes + Buffer.byteLength(content), value);
	return content;
}

function decode(scopeId: string, row: Row): CurrentReview {
	try {
		const id = reviewHash(row["id"]);
		const record = recordText(row["record"]);
		const receipt = decodeReviewSubmissionReceipt(JSON.parse(record), scopeId);
		const original = { id, receipt, receiptBytes: Buffer.byteLength(record) };
		const latestId = reviewHash(row["latest_id"]);
		const latest = latestId === id ? undefined : checkedRevision(original, latestId, row["latest_record"]);
		if (latest && !("edit" in latest)) {
			if (row["has_content"] !== 0) {
				throw new InputValidationError("Deleted annotation still has content");
			}
			return original;
		}
		const content = recordText(row["content"]);
		const value = decodeStoredReviewCommit(receipt, JSON.parse(content));
		checkSize(original.receiptBytes + Buffer.byteLength(content), value);
		const valid = latest
			? isDeepStrictEqual(
					latest.edit,
					editDigests(value, latest.operation.operationId, value.submitted.annotation.userComment),
				)
			: reviewDigest(value) === id;
		if (!valid) {
			throw new InputValidationError("Invalid review commit identity");
		}
		return { ...original, value };
	} catch (error) {
		throw new StorageRecordError(scopeId, errorCause(error));
	}
}

function entry(scopeId: string, row: Row): ReviewCommitEntry {
	const { id, value } = decode(scopeId, row);
	if (!value) {
		throw new StorageRecordError(scopeId, new InputValidationError("Missing annotation"));
	}
	return { id, value };
}

function checkRevision(input: ReviewRevision): void {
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

function journalPosition(scopeId: string, row: Row): ReviewJournalPosition {
	try {
		const { id, revision } = row;
		if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
			throw new InputValidationError("Invalid annotation position");
		}
		return { id: reviewHash(id), revision };
	} catch (error) {
		throw new StorageRecordError(scopeId, errorCause(error));
	}
}

function placement(revision: unknown, match: unknown): SavedPinPlacement {
	const fields = fixedDataFields(match, [["kind", "source", "point"]]);
	const source = fields.get("source");
	if (
		typeof revision !== "number" ||
		!Number.isSafeInteger(revision) ||
		revision < 1 ||
		fields.get("kind") !== "confirmed" ||
		(source !== "manual" && source !== "candidate")
	) {
		throw new InputValidationError("Invalid confirmed pin placement");
	}
	return { revision, match: { kind: "confirmed", source, point: elementPinPoint(fields.get("point")) } };
}

export class SqliteReviews {
	readonly #database: Connection;

	constructor(database: Connection) {
		this.#database = database;
	}

	exactDraft(id: string): ExactReviewDraftRecord | undefined {
		const row = this.#database
			.prepare(`SELECT ${boundedRecord} FROM exact_review_draft WHERE scope = ?`)
			.get(reviewHash(id));
		if (!row) {
			return undefined;
		}
		try {
			return decodeExactReviewDraft(JSON.parse(recordText(row["record"])), id);
		} catch (error) {
			throw new StorageRecordError(id, errorCause(error));
		}
	}

	lastDraftScope(scopes: readonly string[]): string | undefined {
		if (scopes.length === 0 || scopes.length > REVIEW_DRAFT_SCOPE_BATCH) {
			throw new InputValidationError("Invalid private draft lookup batch size");
		}
		const row = this.#database
			.prepare(`SELECT candidate.value FROM json_each(?) AS candidate
				WHERE EXISTS (SELECT 1 FROM exact_review_draft WHERE scope = candidate.value)
				ORDER BY candidate.key DESC LIMIT 1`)
			.get(JSON.stringify(scopes.map((id) => reviewHash(id))));
		return row && reviewHash(row["value"]);
	}

	replaceExactDraft(input: ExactReviewDraftRecord): ReviewReceipt {
		const record = decodeExactReviewDraft(input, reviewHash(input.scope));
		return this.#replaceDraft(record, this.exactDraft(record.scope));
	}

	#replaceDraft(record: ExactReviewDraftRecord, previous: ExactReviewDraftRecord | undefined): ReviewReceipt {
		const receipt = { operationId: record.operationId, revision: record.state.revision };
		if (previous?.operationId === record.operationId) {
			if (previous.digest !== record.digest) {
				throw new ReviewConflictError("operation");
			}
			return receipt;
		}
		if (record.state.revision !== (previous?.state.revision ?? 0) + 1) {
			throw new ReviewConflictError("revision");
		}
		const text = JSON.stringify(record);
		checkSize(Buffer.byteLength(text), record);
		this.#database
			.prepare(`INSERT INTO exact_review_draft(scope, record) VALUES (?, ?)
				ON CONFLICT(scope) DO UPDATE SET record = excluded.record`)
			.run(record.scope, text);
		return receipt;
	}

	#consumeDraft(value: ReviewCommit, { scope: draftScope, revision }: SavedDraftSubmission): void {
		const { submitted, bindingGeneration: generation } = value;
		const draft = this.exactDraft(draftScope);
		if (
			draft?.state.status !== "saved" ||
			draft.generation !== generation ||
			draft.state.revision !== revision ||
			draft.state.userComment !== submitted.annotation.userComment ||
			!isDeepStrictEqual(draft.state.target, draftTarget(submitted.anchor))
		) {
			throw new ReviewConflictError("draft");
		}
		const next = {
			schemaVersion: 1 as const,
			scope: draftScope,
			operationId: value.operation.operationId,
			generation,
			state: { status: "empty" as const, revision: revision + 1 },
		};
		this.#replaceDraft(decodeExactReviewDraft({ ...next, digest: exactReviewMutationDigest(next) }, draftScope), draft);
	}

	#current(scopeId: string, annotationId: string): CurrentReview | undefined {
		const row = this.#database.prepare(`${readCommit} AND original.annotation_id = ?`).get(scopeId, annotationId);
		return row && decode(scopeId, row);
	}

	#receipt(scopeId: string, row: Row) {
		try {
			const current = this.#current(scopeId, recordText(row["annotation_id"]));
			if (!current) {
				throw new InputValidationError("Missing original annotation");
			}
			const id = reviewHash(row["id"]);
			const value = id === current.id ? current.receipt : checkedRevision(current, id, row["record"]);
			return { id, value };
		} catch (error) {
			throw new StorageRecordError(scopeId, errorCause(error));
		}
	}

	#latest(scopeId: string) {
		const row = this.#database
			.prepare(`${readReceipt} WHERE scope = ? ORDER BY revision DESC LIMIT 1`)
			.get(reviewHash(scopeId));
		return row && this.#receipt(scopeId, row);
	}

	head(scopeId: string): ReviewHead {
		const latest = this.#latest(scopeId);
		return {
			schemaVersion: 1,
			scope: scopeId,
			revision: latest?.value.operation.revision ?? 0,
			...(latest === undefined ? {} : { commit: latest.id }),
		};
	}

	#operation(scopeId: string, id: OperationId) {
		if (!parseIdentifier("operation", id).ok) {
			throw new InputValidationError("Invalid review operation identifier");
		}
		const row = this.#database
			.prepare(`${readReceipt} WHERE scope = ? AND operation_id = ?`)
			.get(reviewHash(scopeId), id);
		return row && this.#receipt(scopeId, row).value;
	}

	operation(scopeId: string, id: OperationId, ref: VersionRef): ReviewOperation | undefined {
		const value = this.#operation(scopeId, id);
		if (value && !sameReference(value.ref, referenceRef(ref))) {
			throw new StorageRecordError(scopeId, new InputValidationError("Unexpected review version"));
		}
		return value?.operation;
	}

	submitted(scopeId: string, request: ReviewSubmissionRequest): ReviewSubmissionPage {
		const { limit, before } = request;
		if (
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > 100 ||
			(before !== undefined && (!Number.isSafeInteger(before) || before < 1))
		) {
			throw new InputValidationError("Invalid review page");
		}
		const through = before === undefined ? Number.MAX_SAFE_INTEGER : before - 1;
		const rows = this.#database
			.prepare(`${readCommit}
			AND ${visible} AND original.revision <= ? ORDER BY original.revision DESC LIMIT ?`)
			.iterate(reviewHash(scopeId), through, limit);
		const entries = Array.from(rows, (row) => entry(scopeId, row));
		const last = entries.at(-1);
		if (!last || entries.length < limit) {
			return { entries };
		}
		const next = this.#database
			.prepare(`SELECT CASE WHEN octet_length(id) = 64 THEN id END AS id, revision FROM review_commit AS original
				WHERE scope = ? AND original.action = 'submit' AND ${visible} AND revision < ? ORDER BY revision DESC LIMIT 1`)
			.get(scopeId, last.value.operation.revision);
		if (!next) {
			return { entries };
		}
		return { entries, position: journalPosition(scopeId, next) };
	}

	pinPlacements(targetScope: string, commitIds: readonly string[]): ReadonlyMap<string, SavedPinPlacement> {
		const rows = this.#database
			.prepare(`SELECT source_commit, revision, source, node_id, x, y FROM review_pin_placement
				WHERE target_scope = ? AND source_commit IN (SELECT value FROM json_each(?))`)
			.all(reviewHash(targetScope), JSON.stringify(commitIds.map((id) => reviewHash(id))));
		const result = new Map<string, SavedPinPlacement>();
		for (const row of rows) {
			try {
				const point = { nodeId: row["node_id"], position: { x: row["x"], y: row["y"] } };
				const match = { kind: "confirmed", source: row["source"], point };
				result.set(reviewHash(row["source_commit"]), placement(row["revision"], match));
			} catch (error) {
				throw new StorageRecordError(targetScope, errorCause(error));
			}
		}
		return result;
	}

	savePinPlacement(input: PinPlacementChange): SavedPinPlacement {
		const { expectedRevision, targetScope } = input;
		if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
			throw new InputValidationError("Invalid pin placement revision");
		}
		const commitId = reviewHash(input.commitId);
		const sourceScope = reviewHash(input.sourceScope);
		const target = referenceRef(input.target);
		const row = this.#database.prepare(`${readCommit} AND original.id = ?`).get(sourceScope, commitId);
		if (!row || sourceScope === targetScope) {
			throw new InputValidationError("Expected an earlier review submission");
		}
		const { value } = decode(sourceScope, row);
		if (!value) {
			throw new ReviewConflictError("revision");
		}
		if (
			value.submitted.anchor.kind !== "pin" ||
			value.ref.artefactId !== target.artefactId ||
			value.ref.version >= target.version
		) {
			throw new InputValidationError("A pin placement requires a later version of the same artefact.");
		}
		const next = placement(expectedRevision + 1, input.match);
		const current = this.pinPlacements(targetScope, [commitId]).get(commitId);
		if (isDeepStrictEqual(current, next)) {
			return next;
		}
		if ((current?.revision ?? 0) !== expectedRevision) {
			throw new ReviewConflictError("revision");
		}
		const { source, point } = next.match;
		this.#database
			.prepare(`INSERT INTO review_pin_placement(target_scope, source_commit, revision, source, node_id, x, y)
				VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(target_scope, source_commit) DO UPDATE SET revision = excluded.revision,
					source = excluded.source, node_id = excluded.node_id, x = excluded.x, y = excluded.y`)
			.run(targetScope, commitId, next.revision, source, point.nodeId, point.position.x, point.position.y);
		return next;
	}

	revise(input: ReviewRevision): ReviewOperation {
		checkRevision(input);
		const { scopeId, operationId, ref, expectedRevision, action, annotationId, digest, bindingGeneration } = input;
		const operation = { operationId, revision: expectedRevision + 1, action, digest, annotationId };
		const existing = this.#operation(scopeId, operationId);
		if (existing) {
			if (
				!isDeepStrictEqual(existing.operation, operation) ||
				existing.bindingGeneration !== bindingGeneration ||
				!sameReference(existing.ref, ref) ||
				(input.action === "edit" &&
					(!("edit" in existing) || existing.edit.commentDigest !== reviewDigest([operationId, input.userComment])))
			) {
				throw new ReviewConflictError("operation");
			}
			return existing.operation;
		}
		const latest = this.#database
			.prepare(`SELECT CASE WHEN octet_length(id) = 64 THEN id END AS id, revision FROM review_commit
				WHERE scope = ? ORDER BY revision DESC LIMIT 1`)
			.get(scopeId);
		const head = latest && journalPosition(scopeId, latest);
		if (!head || head.revision !== expectedRevision) {
			throw new ReviewConflictError("revision");
		}
		const current = this.#current(scopeId, annotationId);
		if (!current?.value) {
			throw new ReviewConflictError("revision");
		}
		if (!sameReference(ref, current.receipt.ref)) {
			throw new ReviewConflictError("authority");
		}
		const { value, id } = current;
		const receipt = decodeReviewRevisionReceipt(
			{
				schemaVersion: 1,
				scope: scopeId,
				operation,
				ref,
				bindingGeneration,
				previous: head.id,
				...(input.action === "edit" ? { edit: editDigests(value, operationId, input.userComment) } : {}),
			},
			scopeId,
		);
		const content =
			input.action === "edit" ? annotationContent(value, current.receiptBytes, input.userComment) : undefined;
		this.#database
			.prepare("INSERT INTO review_commit(id, record) VALUES (?, ?)")
			.run(revisionId(current, receipt), JSON.stringify(receipt));
		if (content === undefined) {
			this.#database.prepare("DELETE FROM review_pin_placement WHERE source_commit = ?").run(id);
			this.#database.prepare("DELETE FROM review_annotation WHERE commit_id = ?").run(id);
			return operation;
		}
		this.#database.prepare("UPDATE review_annotation SET content = ? WHERE commit_id = ?").run(content, id);
		return operation;
	}

	append(scopeId: string, next: ReviewCommit, savedDraft?: SavedDraftSubmission): ReviewOperation {
		const value = decodeReviewCommit(next, reviewHash(scopeId));
		const latest = this.#latest(scopeId);
		if (value.operation.revision !== (latest?.value.operation.revision ?? 0) + 1 || value.previous !== latest?.id) {
			throw new ReviewConflictError("revision");
		}
		if (latest && !sameReference(value.ref, latest.value.ref)) {
			throw new InputValidationError("Document journal version cannot change");
		}
		if (this.operation(scopeId, value.operation.operationId, value.ref)) {
			throw new ReviewConflictError("operation");
		}
		const { submitted, ...receipt } = value;
		const record = JSON.stringify(receipt);
		const content = annotationContent(value, Buffer.byteLength(record), submitted.annotation.userComment);
		const id = reviewDigest(value);
		if (savedDraft !== undefined) {
			this.#consumeDraft(value, savedDraft);
		}
		this.#database.prepare("INSERT INTO review_commit(id, record) VALUES (?, ?)").run(id, record);
		this.#database.prepare("INSERT INTO review_annotation(commit_id, content) VALUES (?, ?)").run(id, content);
		return value.operation;
	}
}
