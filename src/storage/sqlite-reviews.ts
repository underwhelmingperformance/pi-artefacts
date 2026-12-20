import { Buffer } from "node:buffer";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { parseIdentifier } from "../api/identifiers.ts";
import type { OperationId, VersionRef } from "../api/types.ts";
import { elementPinPoint } from "../domain/annotation-resolution.ts";
import type { SubmittedAnnotationAnchor } from "../domain/annotation-resolution.ts";
import { decodeExactReviewDraft, exactReviewMutationDigest } from "../domain/exact-review-draft.ts";
import type { DraftTarget, ExactReviewDraftRecord } from "../domain/exact-review-draft.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import type { PinPlacement } from "../domain/pin-placement.ts";
import { referenceRef, sameReference } from "../domain/retained-reference.ts";
import {
	decodeReviewCommit,
	REVIEW_RECORD_MAXIMUM_BYTES,
	ReviewConflictError,
	reviewDigest,
	reviewHash,
} from "../domain/review-journal.ts";
import type { ReviewCommit, ReviewHead, ReviewOperation, ReviewReceipt } from "../domain/review-journal.ts";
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

export interface ReviewSubmissionRequest {
	readonly before?: number;
	readonly limit: number;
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
		action TEXT AS (json_extract(record, '$.operation.action')) NOT NULL CHECK (action = 'submit'),
		artefact TEXT AS (json_extract(record, '$.ref.artefactId')) NOT NULL,
		version INTEGER AS (json_extract(record, '$.ref.version')) NOT NULL CHECK (version > 0),
		UNIQUE (scope, revision),
		UNIQUE (scope, operation_id)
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
	CREATE TRIGGER IF NOT EXISTS preserve_review_commit BEFORE DELETE ON review_commit BEGIN
		SELECT RAISE(ABORT, 'Cannot delete a review commit');
	END;
	CREATE TRIGGER IF NOT EXISTS preserve_review_identity BEFORE UPDATE OF id, record ON review_commit
	WHEN (OLD.id, OLD.scope, OLD.revision, OLD.previous, OLD.operation_id, OLD.action, OLD.artefact, OLD.version)
	     IS NOT
	     (NEW.id, NEW.scope, NEW.revision, NEW.previous, NEW.operation_id, NEW.action, NEW.artefact, NEW.version)
	BEGIN
		SELECT RAISE(ABORT, 'Cannot change a review commit identity');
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

function boundedRecord(maximum = REVIEW_RECORD_MAXIMUM_BYTES): string {
	return `CASE WHEN octet_length(record) > ${maximum} THEN 0 ELSE record END AS record`;
}

// The rendition reserves six bytes per byte of text, enough for JSON Unicode escapes in a full selection.
const quoteRecordMaximum = REVIEW_RECORD_MAXIMUM_BYTES + STATIC_HTML_LIMITS.outputBytes;
const receiptColumns = `CASE WHEN octet_length(id) = 64 THEN id END AS id, ${boundedRecord(quoteRecordMaximum)}`;

type ReviewRecord = ReviewCommit | ExactReviewDraftRecord;

function checkSize(text: string, value: ReviewRecord): void {
	const quoted = "submitted" in value && value.submitted.anchor.kind === "quote";
	if (Buffer.byteLength(text) > (quoted ? quoteRecordMaximum : REVIEW_RECORD_MAXIMUM_BYTES)) {
		throw new InputValidationError("Oversized review record");
	}
}

function parse<Value extends ReviewRecord>(text: unknown, read: (input: unknown) => Value): Value {
	if (typeof text !== "string") {
		throw new InputValidationError("Missing or oversized review record");
	}
	const value = read(JSON.parse(text));
	checkSize(text, value);
	return value;
}

function decode(scopeId: string, row: Row): ReviewCommitEntry {
	try {
		const { record, id } = row;
		const value = parse(record, (input) => decodeReviewCommit(input, scopeId));
		if (typeof id !== "string" || reviewDigest(value) !== id) {
			throw new InputValidationError("Invalid review commit identity");
		}
		return { id, value };
	} catch (error) {
		throw new StorageRecordError(scopeId, errorCause(error));
	}
}

function encode(value: ReviewRecord): string {
	const text = JSON.stringify(value);
	checkSize(text, value);
	return text;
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
			.prepare(`SELECT ${boundedRecord()} FROM exact_review_draft WHERE scope = ?`)
			.get(reviewHash(id));
		if (!row) {
			return undefined;
		}
		try {
			return parse(row["record"], (input) => decodeExactReviewDraft(input, id));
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
		this.#database
			.prepare(`INSERT INTO exact_review_draft(scope, record) VALUES (?, ?)
				ON CONFLICT(scope) DO UPDATE SET record = excluded.record`)
			.run(record.scope, encode(record));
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

	#latest(scopeId: string): ReviewCommitEntry | undefined {
		const row = this.#database
			.prepare(`SELECT ${receiptColumns} FROM review_commit WHERE scope = ? ORDER BY revision DESC LIMIT 1`)
			.get(reviewHash(scopeId));
		return row && decode(scopeId, row);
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

	operation(scopeId: string, id: OperationId, ref: VersionRef): ReviewOperation | undefined {
		if (!parseIdentifier("operation", id).ok) {
			throw new InputValidationError("Invalid review operation identifier");
		}
		const row = this.#database
			.prepare(`SELECT ${receiptColumns} FROM review_commit WHERE scope = ? AND operation_id = ?`)
			.get(reviewHash(scopeId), id);
		if (!row) {
			return undefined;
		}
		const { value } = decode(scopeId, row);
		if (!sameReference(value.ref, referenceRef(ref))) {
			throw new StorageRecordError(scopeId, new InputValidationError("Unexpected review version"));
		}
		return value.operation;
	}

	submitted(scopeId: string, request: ReviewSubmissionRequest): readonly ReviewCommitEntry[] {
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
			.prepare(`SELECT ${receiptColumns} FROM review_commit
			WHERE scope = ? AND revision <= ? ORDER BY revision DESC LIMIT ?`)
			.iterate(reviewHash(scopeId), through, limit);
		return Array.from(rows, (row) => decode(scopeId, row));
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
		const row = this.#database
			.prepare(`SELECT ${receiptColumns} FROM review_commit WHERE id = ? AND scope = ?`)
			.get(commitId, sourceScope);
		if (!row || sourceScope === targetScope) {
			throw new InputValidationError("Expected an earlier review submission");
		}
		const { value } = decode(sourceScope, row);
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
		const record = encode(value);
		const id = reviewDigest(value);
		if (savedDraft !== undefined) {
			this.#consumeDraft(value, savedDraft);
		}
		this.#database.prepare("INSERT INTO review_commit(id, record) VALUES (?, ?)").run(id, record);
		return value.operation;
	}
}
