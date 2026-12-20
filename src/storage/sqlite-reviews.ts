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
	reviewDraft,
	reviewHash,
} from "../domain/review-journal.ts";
import type {
	ReviewCommit,
	ReviewDraft,
	ReviewHead,
	ReviewOperation,
	ReviewReceipt,
} from "../domain/review-journal.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { STATIC_HTML_LIMITS } from "../export/static-html-types.ts";
import { errorCause } from "./errors.ts";

export interface ReviewJournalKey {
	readonly kind: "draft-review" | "document";
	readonly scopeId: string;
}

export const REVIEW_DRAFT_SCOPE_BATCH = 100;

export interface SavedDraftSubmission {
	readonly scope: string;
	readonly revision: number;
}

export interface ReviewChange {
	readonly key: ReviewJournalKey;
	readonly next: ReviewCommit;
	readonly draft: ReviewDraft | undefined;
	readonly savedDraft?: SavedDraftSubmission;
}

export interface ReviewSubmissionRequest {
	readonly ref?: VersionRef;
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
		draft TEXT CHECK (draft IS NULL OR (action = 'save' AND json_valid(draft))),
		scope TEXT AS (json_extract(record, '$.scope')) NOT NULL,
		revision INTEGER AS (json_extract(record, '$.operation.revision')) NOT NULL
			CHECK (revision BETWEEN 1 AND 9007199254740991),
		previous TEXT AS (json_extract(record, '$.previous')) UNIQUE REFERENCES review_commit(id),
		operation_id TEXT AS (json_extract(record, '$.operation.operationId')) NOT NULL,
		action TEXT AS (json_extract(record, '$.operation.action')) NOT NULL CHECK (action IN ('save', 'discard', 'submit')),
		artefact TEXT AS (json_extract(record, '$.ref.artefactId')) NOT NULL,
		version INTEGER AS (json_extract(record, '$.ref.version')) NOT NULL CHECK (version > 0),
		UNIQUE (scope, revision),
		UNIQUE (scope, operation_id)
	) STRICT;
	CREATE INDEX IF NOT EXISTS review_version ON review_commit(scope, artefact, version, revision);
	CREATE UNIQUE INDEX IF NOT EXISTS review_draft ON review_commit(scope, artefact, version) WHERE draft IS NOT NULL;
	CREATE INDEX IF NOT EXISTS review_submitted ON review_commit(scope, revision) WHERE action = 'submit';
	CREATE INDEX IF NOT EXISTS review_version_submitted ON review_commit(scope, artefact, version, revision)
		WHERE action = 'submit';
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

function scope(key: ReviewJournalKey): string {
	if (key.kind !== "draft-review" && key.kind !== "document") {
		throw new InputValidationError("Invalid review journal kind");
	}
	return reviewHash(key.scopeId);
}

function matchesKind(key: ReviewJournalKey, value: ReviewCommit): boolean {
	return (key.kind === "document") === (value.submitted?.submissionPoint !== undefined);
}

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

function matchesDraft(value: ReviewCommit, body: ReviewDraft | undefined): boolean {
	if (value.operation.action !== "save") {
		return body === undefined;
	}
	return (
		body !== undefined &&
		sameReference(body.ref, value.ref) &&
		body.bindingGeneration === value.bindingGeneration &&
		reviewDigest(body) === value.payloadDigest
	);
}

function boundedReviewText(column: "record" | "draft", maximum = REVIEW_RECORD_MAXIMUM_BYTES): string {
	return `CASE WHEN octet_length(${column}) > ${maximum} THEN 0 ELSE ${column} END AS ${column}`;
}

// The rendition reserves six bytes per byte of text, enough for JSON Unicode escapes in a full selection.
const quoteRecordMaximum = REVIEW_RECORD_MAXIMUM_BYTES + STATIC_HTML_LIMITS.outputBytes;
const receiptColumns = `CASE WHEN octet_length(id) = 64 THEN id END AS id, ${boundedReviewText("record", quoteRecordMaximum)}`;

type ReviewRecord = ReviewCommit | ReviewDraft | ExactReviewDraftRecord;

function checkSize(text: string, value: ReviewRecord): void {
	const quoted = "submitted" in value && value.submitted?.anchor.kind === "quote";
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

function decode(key: ReviewJournalKey, row: Row): ReviewCommitEntry {
	try {
		const { record, id } = row;
		const value = parse(record, (input) => decodeReviewCommit(input, key.scopeId));
		if (typeof id !== "string" || reviewDigest(value) !== id || !matchesKind(key, value)) {
			throw new InputValidationError("Invalid review commit identity or kind");
		}
		return { id, value };
	} catch (error) {
		throw new StorageRecordError(key.scopeId, errorCause(error));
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
			.prepare(`SELECT ${boundedReviewText("record")} FROM exact_review_draft WHERE scope = ?`)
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
		if (!submitted?.submissionPoint) {
			throw new InputValidationError("Only a document annotation can consume a private draft.");
		}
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

	#latest(key: ReviewJournalKey): ReviewCommitEntry | undefined {
		const row = this.#database
			.prepare(`SELECT ${receiptColumns} FROM review_commit WHERE scope = ? ORDER BY revision DESC LIMIT 1`)
			.get(scope(key));
		return row && decode(key, row);
	}

	head(key: ReviewJournalKey): ReviewHead {
		const latest = this.#latest(key);
		return {
			schemaVersion: 1,
			scope: key.scopeId,
			revision: latest?.value.operation.revision ?? 0,
			...(latest === undefined ? {} : { commit: latest.id }),
		};
	}

	operation(key: ReviewJournalKey, id: OperationId, ref?: VersionRef): ReviewOperation | undefined {
		if (!parseIdentifier("operation", id).ok) {
			throw new InputValidationError("Invalid review operation identifier");
		}
		const row = this.#database
			.prepare(`SELECT ${receiptColumns} FROM review_commit WHERE scope = ? AND operation_id = ?`)
			.get(scope(key), id);
		if (!row) {
			return undefined;
		}
		const { value } = decode(key, row);
		if (ref !== undefined && !sameReference(value.ref, referenceRef(ref))) {
			throw new StorageRecordError(key.scopeId, new InputValidationError("Unexpected review version"));
		}
		return value.operation;
	}

	draft(key: ReviewJournalKey, input: VersionRef): ReviewDraft | undefined {
		const ref = referenceRef(input);
		const row = this.#database
			.prepare(`SELECT ${receiptColumns}, ${boundedReviewText("draft")} FROM review_commit
				WHERE scope = ? AND artefact = ? AND version = ? ORDER BY revision DESC LIMIT 1`)
			.get(scope(key), ref.artefactId, ref.version);
		if (!row) {
			return undefined;
		}
		const { value } = decode(key, row);
		try {
			const body = row["draft"] === null ? undefined : parse(row["draft"], reviewDraft);
			if (!matchesDraft(value, body)) {
				throw new InputValidationError("Review draft disagrees with its commit");
			}
			return body;
		} catch (error) {
			throw new StorageRecordError(key.scopeId, errorCause(error));
		}
	}

	submitted(key: ReviewJournalKey, request: ReviewSubmissionRequest): readonly ReviewCommitEntry[] {
		const { limit, before } = request;
		if (
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > 101 ||
			(before !== undefined && (!Number.isSafeInteger(before) || before < 1))
		) {
			throw new InputValidationError("Invalid review page");
		}
		const ref = request.ref === undefined ? undefined : referenceRef(request.ref);
		const through = before === undefined ? Number.MAX_SAFE_INTEGER : before - 1;
		const rows = this.#database
			.prepare(`SELECT ${receiptColumns} FROM review_commit
			WHERE action = 'submit' AND scope = ? ${ref ? "AND artefact = ? AND version = ?" : ""}
			AND revision <= ? ORDER BY revision DESC LIMIT ?`)
			.iterate(scope(key), ...(ref ? [ref.artefactId, ref.version] : []), through, limit);
		return Array.from(rows, (row) => decode(key, row));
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
		const { value } = decode({ kind: "document", scopeId: sourceScope }, row);
		if (
			value.submitted?.anchor.kind !== "pin" ||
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

	append(
		key: ReviewJournalKey,
		next: ReviewCommit,
		draft?: ReviewDraft,
		savedDraft?: SavedDraftSubmission,
	): ReviewOperation {
		const value = decodeReviewCommit(next, scope(key));
		const body = draft === undefined ? undefined : reviewDraft(draft);
		if (!matchesKind(key, value) || !matchesDraft(value, body)) {
			throw new InputValidationError("Review commit does not match the journal or draft");
		}
		const latest = this.#latest(key);
		if (value.operation.revision !== (latest?.value.operation.revision ?? 0) + 1 || value.previous !== latest?.id) {
			throw new ReviewConflictError("revision");
		}
		if (key.kind === "document" && latest && !sameReference(value.ref, latest.value.ref)) {
			throw new InputValidationError("Document journal version cannot change");
		}
		if (this.operation(key, value.operation.operationId)) {
			throw new ReviewConflictError("operation");
		}
		const record = encode(value);
		const id = reviewDigest(value);
		const payload = body && encode(body);
		if (savedDraft !== undefined) {
			this.#consumeDraft(value, savedDraft);
		}
		if (key.kind === "draft-review") {
			this.#database
				.prepare(`UPDATE review_commit SET draft = NULL
				WHERE scope = ? AND artefact = ? AND version = ? AND draft IS NOT NULL`)
				.run(value.scope, value.ref.artefactId, value.ref.version);
		}
		if (payload === undefined) {
			this.#database.prepare("INSERT INTO review_commit(id, record) VALUES (?, ?)").run(id, record);
			return value.operation;
		}
		this.#database.prepare("INSERT INTO review_commit(id, record, draft) VALUES (?, ?, ?)").run(id, record, payload);
		return value.operation;
	}
}
