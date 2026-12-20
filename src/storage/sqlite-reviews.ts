import { Buffer } from "node:buffer";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { parseIdentifier } from "../api/identifiers.ts";
import type {
	AnnotationId,
	BatchId,
	Generation,
	OperationId,
	ReplyId,
	ReplyReceipt,
	VersionRef,
} from "../api/types.ts";
import { elementPinPoint } from "../domain/annotation-resolution.ts";
import type { SubmittedAnnotationAnchor } from "../domain/annotation-resolution.ts";
import { decodeExactReviewDraft, exactReviewMutationDigest } from "../domain/exact-review-draft.ts";
import type { DraftTarget, ExactReviewDraftRecord } from "../domain/exact-review-draft.ts";
import { decodeFeedbackSelection } from "../domain/feedback.ts";
import type { FeedbackRecord, FeedbackSelection } from "../domain/feedback.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import type { PinPlacement } from "../domain/pin-placement.ts";
import { referenceRef, referenceText, sameReference } from "../domain/retained-reference.ts";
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
import { replyReceipt } from "../domain/review-reply.ts";
import type { ReviewReply } from "../domain/review-reply.ts";
import { quoteRange } from "../domain/review-text.ts";
import type { QuoteRange } from "../domain/review-text.ts";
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

interface ReplyThread {
	readonly commit: string;
	readonly selection: FeedbackSelection;
}

export interface ReplyPage {
	readonly items: readonly ReplyReceipt[];
	readonly next?: ReplyId;
}

interface FeedbackStatus {
	readonly batchId: BatchId;
	readonly entryId?: string;
}

export interface ReviewCommitEntry {
	readonly feedback?: FeedbackStatus;
	readonly id: string;
	readonly value: ReviewCommit;
}

export interface SavedPlacement {
	readonly revision: number;
	readonly match:
		| Extract<PinPlacement["match"], { kind: "confirmed" }>
		| { readonly kind: "quote"; readonly source: "candidate" | "manual"; readonly range: QuoteRange };
}

export interface PlacementChange {
	readonly sourceScope: string;
	readonly targetScope: string;
	readonly commitId: string;
	readonly target: VersionRef;
	readonly expectedRevision: number;
	readonly match: SavedPlacement["match"];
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
	CREATE TABLE IF NOT EXISTS review_feedback (
		record TEXT NOT NULL CHECK (json_valid(record)),
		batch_id TEXT AS (json_extract(record, '$.batchId')) NOT NULL UNIQUE,
		entry_id TEXT CHECK (octet_length(entry_id) BETWEEN 1 AND 1024),
		released INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1) AND (released = 0 OR entry_id IS NULL))
	) STRICT;
	CREATE TABLE IF NOT EXISTS review_feedback_member (
		commit_id TEXT PRIMARY KEY REFERENCES review_annotation(commit_id),
		batch_id TEXT NOT NULL REFERENCES review_feedback(batch_id)
	) STRICT;
	CREATE INDEX IF NOT EXISTS feedback_members ON review_feedback_member(batch_id);
	CREATE TRIGGER IF NOT EXISTS index_feedback AFTER INSERT ON review_feedback BEGIN
		INSERT INTO review_feedback_member(commit_id, batch_id)
		SELECT (SELECT id FROM review_commit WHERE scope = json_extract(NEW.record, '$.scopeId')
			AND annotation_id = selected.value AND action = 'submit'), NEW.batch_id
		FROM json_each(NEW.record, '$.annotationIds') AS selected;
	END;
	CREATE TRIGGER IF NOT EXISTS preserve_feedback BEFORE UPDATE ON review_feedback
	WHEN OLD.record <> NEW.record OR OLD.entry_id IS NOT NULL OR OLD.released = 1 BEGIN
		SELECT RAISE(ABORT, 'Cannot change a feedback selection or receipt');
	END;
	CREATE TRIGGER IF NOT EXISTS retain_feedback BEFORE DELETE ON review_feedback BEGIN
		SELECT RAISE(ABORT, 'Cannot remove a feedback batch');
	END;
	CREATE TRIGGER IF NOT EXISTS release_feedback AFTER UPDATE OF released ON review_feedback
	WHEN NEW.released = 1 BEGIN
		DELETE FROM review_feedback_member WHERE batch_id = NEW.batch_id;
	END;
	CREATE TRIGGER IF NOT EXISTS preserve_feedback_member BEFORE UPDATE ON review_feedback_member BEGIN
		SELECT RAISE(ABORT, 'Cannot move a selected annotation');
	END;
	CREATE TRIGGER IF NOT EXISTS retain_feedback_member BEFORE DELETE ON review_feedback_member
	WHEN NOT EXISTS (SELECT 1 FROM review_feedback WHERE batch_id = OLD.batch_id AND released = 1) BEGIN
		SELECT RAISE(ABORT, 'Cannot remove a selected annotation');
	END;
	CREATE TRIGGER IF NOT EXISTS preserve_feedback_content BEFORE UPDATE ON review_annotation
	WHEN EXISTS (SELECT 1 FROM review_feedback_member WHERE commit_id = OLD.commit_id) BEGIN
		SELECT RAISE(ABORT, 'Cannot change a selected annotation');
	END;
	CREATE TABLE IF NOT EXISTS review_reply (
		sequence INTEGER PRIMARY KEY,
		commit_id TEXT NOT NULL REFERENCES review_feedback_member(commit_id),
		operation_key TEXT NOT NULL UNIQUE CHECK (octet_length(operation_key) = 64),
		operation_id TEXT NOT NULL CHECK (octet_length(operation_id) <= 64),
		reply_id TEXT NOT NULL UNIQUE CHECK (octet_length(reply_id) <= 64),
		text TEXT NOT NULL CHECK (octet_length(text) BETWEEN 1 AND 65536)
	) STRICT;
	CREATE INDEX IF NOT EXISTS review_thread ON review_reply(commit_id, sequence);
	CREATE TRIGGER IF NOT EXISTS preserve_reply BEFORE UPDATE ON review_reply BEGIN
		SELECT RAISE(ABORT, 'Cannot change a reply');
	END;
	CREATE TRIGGER IF NOT EXISTS retain_reply BEFORE DELETE ON review_reply BEGIN
		SELECT RAISE(ABORT, 'Cannot delete a reply');
	END;
	CREATE TABLE IF NOT EXISTS review_placement (
		target_scope TEXT NOT NULL,
		source_commit TEXT NOT NULL REFERENCES review_commit(id),
		revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
		source TEXT NOT NULL CHECK (source IN ('candidate', 'manual')),
		node_id TEXT CHECK (octet_length(node_id) = 64),
		x REAL CHECK (x BETWEEN 0 AND 1),
		y REAL CHECK (y BETWEEN 0 AND 1),
		quote_start INTEGER CHECK (quote_start >= 0),
		quote_end INTEGER CHECK (quote_end BETWEEN quote_start + 1 AND 9007199254740991),
		CHECK (
			(node_id IS NOT NULL AND x IS NOT NULL AND y IS NOT NULL AND quote_start IS NULL AND quote_end IS NULL)
			OR (node_id IS NULL AND x IS NULL AND y IS NULL AND quote_start IS NOT NULL AND quote_end IS NOT NULL)
		),
		PRIMARY KEY (target_scope, source_commit)
	) STRICT;
	CREATE INDEX IF NOT EXISTS review_placement_source ON review_placement(source_commit);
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
	review_annotation.commit_id IS NOT NULL AS has_content,
	member.batch_id, feedback.entry_id,
	CASE WHEN octet_length(content) <= ${quoteRecordMaximum} THEN content END AS content
	FROM review_commit AS original LEFT JOIN review_annotation ON review_annotation.commit_id = original.id
	LEFT JOIN review_feedback_member AS member ON member.commit_id = original.id
	LEFT JOIN review_feedback AS feedback ON feedback.batch_id = member.batch_id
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
	readonly feedback?: FeedbackStatus;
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

function delivery(value: unknown) {
	return value === null ? {} : { entryId: referenceText(value) };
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
		if (row["batch_id"] === null) {
			return { ...original, value };
		}
		const batch = parseIdentifier("batch", row["batch_id"]);
		if (!batch.ok) {
			throw new InputValidationError("Invalid feedback batch");
		}
		return { ...original, value, feedback: { batchId: batch.value, ...delivery(row["entry_id"]) } };
	} catch (error) {
		throw new StorageRecordError(scopeId, errorCause(error));
	}
}

function entry(scopeId: string, row: Row): ReviewCommitEntry {
	const { id, value, feedback } = decode(scopeId, row);
	if (!value) {
		throw new StorageRecordError(scopeId, new InputValidationError("Missing annotation"));
	}
	return { id, value, ...(feedback && { feedback }) };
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

function placement(revision: unknown, match: unknown): SavedPlacement {
	const fields = fixedDataFields(match, [
		["kind", "source", "point"],
		["kind", "source", "range"],
	]);
	const kind = fields.get("kind");
	const source = fields.get("source");
	if (
		typeof revision !== "number" ||
		!Number.isSafeInteger(revision) ||
		revision < 1 ||
		(source !== "manual" && source !== "candidate")
	) {
		throw new InputValidationError("Invalid confirmed placement");
	}
	if (kind === "confirmed") {
		return { revision, match: { kind, source, point: elementPinPoint(fields.get("point")) } };
	}
	if (kind === "quote") {
		return { revision, match: { kind, source, range: quoteRange(fields.get("range")) } };
	}
	throw new InputValidationError("Expected a confirmed pin or quote placement.");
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

	#position(scopeId: string) {
		const latest = this.#database
			.prepare(`SELECT CASE WHEN octet_length(id) = 64 THEN id END AS id, revision FROM review_commit
				WHERE scope = ? ORDER BY revision DESC LIMIT 1`)
			.get(scopeId);
		return latest && journalPosition(scopeId, latest);
	}

	#feedback(batchId: BatchId): Omit<FeedbackRecord, "annotations"> | undefined {
		if (!parseIdentifier("batch", batchId).ok) {
			throw new InputValidationError("Invalid feedback batch identifier");
		}
		const row = this.#database
			.prepare(`SELECT ${boundedRecord}, entry_id FROM review_feedback WHERE batch_id = ? AND released = 0`)
			.get(batchId);
		if (!row) {
			return undefined;
		}
		try {
			const selection = decodeFeedbackSelection(JSON.parse(recordText(row["record"])));
			if (selection.batchId !== batchId) {
				throw new InputValidationError("Unexpected feedback batch");
			}
			return { selection, ...delivery(row["entry_id"]) };
		} catch (error) {
			throw new StorageRecordError(batchId, errorCause(error));
		}
	}

	#annotations(selection: FeedbackSelection, expectedBatch?: BatchId) {
		const { scopeId, ref } = selection;
		return selection.annotationIds.map((id) => {
			const current = this.#current(scopeId, id);
			if (!current?.value || current.feedback?.batchId !== expectedBatch) {
				throw new ReviewConflictError("revision");
			}
			if (!sameReference(ref, current.value.ref)) {
				throw new ReviewConflictError("authority");
			}
			return current.value.submitted;
		});
	}

	feedback(scopeId: string, batchId: BatchId): FeedbackRecord | undefined {
		reviewHash(scopeId);
		const record = this.#feedback(batchId);
		if (record?.selection.scopeId !== scopeId) {
			return undefined;
		}
		try {
			return { ...record, annotations: this.#annotations(record.selection, batchId) };
		} catch (error) {
			throw new StorageRecordError(batchId, errorCause(error));
		}
	}

	feedbackDestination(batchId: BatchId): FeedbackSelection | undefined {
		const record = this.#feedback(batchId);
		return record?.entryId === undefined ? undefined : record.selection;
	}

	hasReply(key: string): boolean {
		return this.#database.prepare("SELECT 1 FROM review_reply WHERE operation_key = ?").get(key) !== undefined;
	}

	#thread(scopeId: string, annotationId: AnnotationId): ReplyThread | undefined {
		const row = this.#database
			.prepare(`SELECT member.commit_id, member.batch_id FROM review_commit AS original
				JOIN review_feedback_member AS member ON member.commit_id = original.id
				WHERE original.scope = ? AND original.annotation_id = ? AND original.action = 'submit'`)
			.get(reviewHash(scopeId), annotationId);
		if (!row) {
			return undefined;
		}
		const batch = parseIdentifier("batch", row["batch_id"]);
		if (!batch.ok) {
			throw new StorageRecordError(scopeId, new InputValidationError("Invalid feedback batch"));
		}
		const selection = this.feedbackDestination(batch.value);
		if (!selection) {
			return undefined;
		}
		if (selection.scopeId !== scopeId || !selection.annotationIds.includes(annotationId)) {
			throw new StorageRecordError(scopeId, new InputValidationError("Invalid feedback membership"));
		}
		return { commit: reviewHash(row["commit_id"]), selection };
	}

	reply({ selection, annotationId, operation, text }: ReviewReply, key: string): ReplyReceipt {
		const thread = this.#thread(selection.scopeId, annotationId);
		if (!thread || operation.sessionId !== selection.sessionId || !isDeepStrictEqual(thread.selection, selection)) {
			throw new ReviewConflictError("authority");
		}
		const receipt = replyReceipt(selection, annotationId, key, operation.operationId, text);
		const existing = this.#database
			.prepare("SELECT commit_id, reply_id, operation_id, text FROM review_reply WHERE operation_key = ?")
			.get(key);
		if (existing) {
			if (
				existing["commit_id"] !== thread.commit ||
				existing["reply_id"] !== receipt.replyId ||
				existing["operation_id"] !== operation.operationId ||
				existing["text"] !== text
			) {
				throw new ReviewConflictError("operation");
			}
			return receipt;
		}
		this.#database
			.prepare(
				"INSERT INTO review_reply(commit_id, operation_key, operation_id, reply_id, text) VALUES (?, ?, ?, ?, ?)",
			)
			.run(thread.commit, key, operation.operationId, receipt.replyId, text);
		return receipt;
	}

	#replyRows(commit: string, before: ReplyId | undefined, limit: number) {
		const query = "SELECT operation_key, operation_id, reply_id, text FROM review_reply WHERE commit_id = ?";
		const order = "ORDER BY sequence DESC LIMIT ?";
		if (before === undefined) {
			return this.#database.prepare(`${query} ${order}`).all(commit, limit);
		}
		if (
			!parseIdentifier("reply", before).ok ||
			!this.#database.prepare("SELECT 1 FROM review_reply WHERE commit_id = ? AND reply_id = ?").get(commit, before)
		) {
			throw new InputValidationError("Invalid reply cursor");
		}
		return this.#database
			.prepare(`${query} AND sequence < (SELECT sequence FROM review_reply WHERE reply_id = ?) ${order}`)
			.all(commit, before, limit);
	}

	replies(scopeId: string, annotationId: AnnotationId, before: ReplyId | undefined, limit: number): ReplyPage {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !parseIdentifier("annotation", annotationId).ok) {
			throw new InputValidationError("Invalid reply page");
		}
		const thread = this.#thread(scopeId, annotationId);
		if (!thread && before === undefined) {
			return { items: [] };
		}
		if (!thread) {
			throw new InputValidationError("Invalid reply cursor");
		}
		const { selection, commit } = thread;
		const rows = this.#replyRows(commit, before, limit + 1);
		const items = rows.slice(0, limit).map((row) => {
			try {
				const receipt = replyReceipt(selection, annotationId, row["operation_key"], row["operation_id"], row["text"]);
				if (receipt.replyId !== row["reply_id"]) {
					throw new InputValidationError("Invalid reply identity");
				}
				return receipt;
			} catch (error) {
				throw new StorageRecordError(commit, errorCause(error));
			}
		});
		const last = items.at(-1);
		return rows.length > limit && last ? { items, next: last.replyId } : { items };
	}

	freezeFeedback(input: FeedbackSelection): FeedbackRecord {
		const selection = decodeFeedbackSelection(input);
		const { scopeId, batchId } = selection;
		const existing = this.#feedback(batchId);
		if (existing) {
			if (!isDeepStrictEqual(existing.selection, selection)) {
				throw new ReviewConflictError("operation");
			}
			return { ...existing, annotations: this.#annotations(selection, batchId) };
		}
		if (this.#database.prepare("SELECT 1 FROM review_feedback WHERE batch_id = ? AND released = 1").get(batchId)) {
			throw new ReviewConflictError("operation");
		}
		if (this.#position(scopeId)?.revision !== selection.expectedRevision) {
			throw new ReviewConflictError("revision");
		}
		const annotations = this.#annotations(selection);
		this.#database.prepare("INSERT INTO review_feedback(record) VALUES (?)").run(JSON.stringify(selection));
		return { selection, annotations };
	}

	deliverFeedback(scopeId: string, batchId: BatchId, entryId: string): FeedbackRecord {
		referenceText(entryId);
		const frozen = this.feedback(scopeId, batchId);
		if (!frozen || (frozen.entryId !== undefined && frozen.entryId !== entryId)) {
			throw new ReviewConflictError("operation");
		}
		if (frozen.entryId !== undefined) {
			return frozen;
		}
		this.#database.prepare("UPDATE review_feedback SET entry_id = ? WHERE batch_id = ?").run(entryId, batchId);
		return { ...frozen, entryId };
	}

	releaseFeedback(scopeId: string, batchId: BatchId): void {
		const record = this.#feedback(batchId);
		if (record?.selection.scopeId !== reviewHash(scopeId) || record.entryId !== undefined) {
			throw new ReviewConflictError("operation");
		}
		this.#database.prepare("UPDATE review_feedback SET released = 1 WHERE batch_id = ?").run(batchId);
	}

	placements(targetScope: string, commitIds: readonly string[]): ReadonlyMap<string, SavedPlacement> {
		const rows = this.#database
			.prepare(`SELECT source_commit, revision, source, node_id, x, y, quote_start, quote_end FROM review_placement
				WHERE target_scope = ? AND source_commit IN (SELECT value FROM json_each(?))`)
			.all(reviewHash(targetScope), JSON.stringify(commitIds.map((id) => reviewHash(id))));
		const result = new Map<string, SavedPlacement>();
		for (const row of rows) {
			try {
				const { source, node_id: nodeId } = row;
				const match =
					nodeId === null
						? { kind: "quote", source, range: { start: row["quote_start"], end: row["quote_end"] } }
						: { kind: "confirmed", source, point: { nodeId, position: { x: row["x"], y: row["y"] } } };
				result.set(reviewHash(row["source_commit"]), placement(row["revision"], match));
			} catch (error) {
				throw new StorageRecordError(targetScope, errorCause(error));
			}
		}
		return result;
	}

	savePlacement(input: PlacementChange): SavedPlacement {
		const { expectedRevision, targetScope } = input;
		if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
			throw new InputValidationError("Invalid placement revision");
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
		if (value.ref.artefactId !== target.artefactId || value.ref.version >= target.version) {
			throw new InputValidationError("A placement requires a later version of the same artefact.");
		}
		const next = placement(expectedRevision + 1, input.match);
		if (value.submitted.anchor.kind !== (next.match.kind === "quote" ? "quote" : "pin")) {
			throw new InputValidationError("The placement must match the original annotation type.");
		}
		const current = this.placements(targetScope, [commitId]).get(commitId);
		if (isDeepStrictEqual(current, next)) {
			return next;
		}
		if ((current?.revision ?? 0) !== expectedRevision) {
			throw new ReviewConflictError("revision");
		}
		const { match } = next;
		const coordinates: Record<string, number | string> =
			match.kind === "quote" ? { ...match.range } : { nodeId: match.point.nodeId, ...match.point.position };
		this.#database
			.prepare(`INSERT INTO review_placement(
					target_scope, source_commit, revision, source, node_id, x, y, quote_start, quote_end
				) VALUES (:targetScope, :commitId, :revision, :source, :nodeId, :x, :y, :start, :end)
				ON CONFLICT(target_scope, source_commit) DO UPDATE SET revision = excluded.revision,
					source = excluded.source, node_id = excluded.node_id, x = excluded.x, y = excluded.y,
					quote_start = excluded.quote_start, quote_end = excluded.quote_end`)
			.run({ targetScope, commitId, revision: next.revision, source: match.source, ...coordinates });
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
		const head = this.#position(scopeId);
		if (!head || head.revision !== expectedRevision) {
			throw new ReviewConflictError("revision");
		}
		const current = this.#current(scopeId, annotationId);
		if (!current?.value || current.feedback) {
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
			this.#database.prepare("DELETE FROM review_placement WHERE source_commit = ?").run(id);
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
