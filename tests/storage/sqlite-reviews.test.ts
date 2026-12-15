import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodeReviewCommit,
	reviewAnnotationId,
	ReviewConflictError,
	reviewDigest,
} from "../../src/domain/review-journal.ts";
import type { ReviewCommit, ReviewDraft, ReviewHead } from "../../src/domain/review-journal.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { decodeStorageIdentity } from "../../src/domain/storage-model.ts";
import { SqlitePublications } from "../../src/storage/sqlite-publications.ts";
import { reviewSchema, SqliteReviews } from "../../src/storage/sqlite-reviews.ts";
import type { ReviewJournalKey } from "../../src/storage/sqlite-reviews.ts";
import { allocation, binding, identity } from "../domain/storage-model-fixtures.ts";

const journal: ReviewJournalKey = { kind: "draft-review", scopeId: reviewDigest("reviews") };
const documents: ReviewJournalKey = { kind: "document", scopeId: reviewDigest("documents") };
const draft: ReviewDraft = { ref: allocation.ref, bindingGeneration: binding.generation, userComment: "private\0text" };
const other = { ...draft, ref: { ...draft.ref, version: 2 } };

function open(database: Readonly<Pick<DatabaseSync, "exec" | "prepare">>) {
	database.exec(reviewSchema);
	database.exec("BEGIN IMMEDIATE");
	return new SqliteReviews(database);
}

function change(head: ReviewHead, action: "save" | "submit" | "discard", body: ReviewDraft = draft): ReviewCommit {
	const { scope, revision, commit } = head;
	const { ref, bindingGeneration, userComment } = body;
	const operationId = newOperationId();
	const annotationId = reviewAnnotationId(scope, operationId);
	const point = { leafDigest: reviewDigest("leaf"), ancestryDigest: reviewDigest("ancestry") };
	return decodeReviewCommit(
		{
			schemaVersion: 1,
			scope,
			...(commit === undefined ? {} : { previous: commit }),
			ref,
			bindingGeneration,
			operation: {
				action,
				operationId,
				revision: revision + 1,
				digest: reviewDigest(operationId),
				...(action === "submit" ? { annotationId } : {}),
			},
			...(action === "save" ? { payloadDigest: reviewDigest(body) } : {}),
			...(action === "submit"
				? {
						submitted: {
							bindingGeneration,
							anchor: { kind: "document" },
							annotation: { id: annotationId, ref, kind: "document", userComment, submittedFrom: "trusted-shell" },
							...(scope === documents.scopeId ? { submissionPoint: point } : {}),
						},
					}
				: {}),
		},
		scope,
	);
}

function entry(value: ReviewCommit) {
	return { id: reviewDigest(value), value };
}

describe("review journals in SQLite", () => {
	it("clears discarded draft text from freed pages in the live database", async () => {
		await using directory = await mkdtempDisposable(join(tmpdir(), "review-draft-"));
		const path = join(directory.path, "reviews.sqlite");
		using database = new DatabaseSync(path);
		database.exec("PRAGMA secure_delete = OFF");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const marker = "private review text ".repeat(30);
		const body = { ...draft, userComment: marker.repeat(24) };
		const save = change(store.reviewHead(journal), "save", body);
		store.appendReview({ key: journal, next: save, draft: body }, () => {});
		const saved = await readFile(path, "latin1");
		expect(saved).toContain(marker);
		const discard = change(store.reviewHead(journal), "discard", body);
		store.appendReview({ key: journal, next: discard, draft: undefined }, () => {});
		const discarded = await readFile(path, "latin1");
		expect(discarded).not.toContain(marker);
	});

	it("keeps receipts after replacing a private draft and removes only the old version's text", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		expect(reviews.head(journal)).toStrictEqual({ schemaVersion: 1, scope: journal.scopeId, revision: 0 });
		const first = change(reviews.head(journal), "save");
		reviews.append(journal, first, draft);
		reviews.append(journal, change(reviews.head(journal), "save", other), other);
		const replacement = { ...draft, userComment: "replacement" };
		reviews.append(journal, change(reviews.head(journal), "save", replacement), replacement);
		expect(reviews.draft(journal, draft.ref)).toStrictEqual(replacement);
		const discard = change(reviews.head(journal), "discard");
		reviews.append(journal, discard);
		database.exec("COMMIT");
		const reopened = open(database);
		expect({
			head: reopened.head(journal),
			saved: reopened.operation(journal, first.operation.operationId),
			foreign: reopened.operation(documents, first.operation.operationId),
			discarded: reopened.draft(journal, draft.ref),
			retained: reopened.draft(journal, other.ref),
		}).toStrictEqual({
			head: { schemaVersion: 1, scope: journal.scopeId, revision: 4, commit: reviewDigest(discard) },
			saved: first.operation,
			foreign: undefined,
			discarded: undefined,
			retained: other,
		});
		expect(
			database
				.prepare("SELECT draft FROM review_commit WHERE draft IS NOT NULL")
				.all()
				.map((row) => row["draft"]),
		).toStrictEqual([JSON.stringify(other)]);
	});

	it("pages submissions by exclusive revision both across versions and for one version", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const submissions = [draft, other, draft].map((body) => {
			reviews.append(journal, change(reviews.head(journal), "save", body), body);
			const next = change(reviews.head(journal), "submit", body);
			reviews.append(journal, next);
			return entry(next);
		});
		expect(reviews.draft(journal, draft.ref)).toBeUndefined();
		expect(reviews.submitted(journal, { limit: 2 })).toStrictEqual([submissions[2], submissions[1]]);
		expect(reviews.submitted(journal, { limit: 101, before: 4 })).toStrictEqual([submissions[0]]);
		expect(reviews.submitted(journal, { limit: 2, ref: draft.ref })).toStrictEqual([submissions[2], submissions[0]]);
		expect(reviews.submitted(journal, { limit: 1, before: 6, ref: draft.ref })).toStrictEqual([submissions[0]]);
	});

	it("rejects stale revisions, wrong predecessors and reused operation IDs before replacing a draft", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(journal), "save");
		reviews.append(journal, first, draft);
		const next = change(reviews.head(journal), "discard");
		const stale = { ...next, previous: reviewDigest("foreign") };
		const duplicate = { ...next, operation: { ...next.operation, operationId: first.operation.operationId } };
		expect(() => {
			reviews.append(journal, first, draft);
		}).toThrow(ReviewConflictError);
		expect(() => {
			reviews.append(journal, stale);
		}).toThrow(ReviewConflictError);
		expect(() => {
			reviews.append(journal, duplicate);
		}).toThrow(ReviewConflictError);
		expect(reviews.draft(journal, draft.ref)).toStrictEqual(draft);
		expect(reviews.operation(journal, next.operation.operationId)).toBeUndefined();
	});

	it.each([
		{ action: "save", body: undefined, expected: draft },
		{ action: "save", body: { ...draft, userComment: "changed" }, expected: draft },
		{ action: "save", body: other, expected: other },
		{ action: "discard", body: draft, expected: draft },
	] as const)("rejects an inconsistent $action payload %o", ({ action, body, expected }) => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const head = reviews.head(journal);
		const next = { ...change(head, action, expected), ref: draft.ref };
		expect(() => {
			reviews.append(journal, next, body);
		}).toThrow(InputValidationError);
		expect(reviews.head(journal)).toStrictEqual(head);
	});

	it("rejects a commit for a different owner", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(journal), "save");
		expect(() => {
			reviews.append({ ...journal, scopeId: reviewDigest("other") }, first, draft);
		}).toThrow(StorageRecordError);
	});

	it("binds document receipts to one version and requires a submission point", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents), "submit");
		const wrongKind = { ...documents, kind: "draft-review" } as const;
		expect(() => {
			reviews.append(wrongKind, first);
		}).toThrow(InputValidationError);
		reviews.append(documents, first);
		expect(reviews.operation(documents, first.operation.operationId, draft.ref)).toStrictEqual(first.operation);
		expect(() => reviews.operation(documents, first.operation.operationId, other.ref)).toThrow(StorageRecordError);
		const foreign = change(reviews.head(documents), "submit", other);
		expect(() => {
			reviews.append(documents, foreign);
		}).toThrow(InputValidationError);
		expect(reviews.submitted(documents, { limit: 1 })).toStrictEqual([entry(first)]);
	});

	it.each([{ limit: 0 }, { limit: 102 }, { limit: 1, before: -1 }, { limit: 2, before: 1.5 }])(
		"rejects an invalid page %o",
		(request) => {
			using database = new DatabaseSync(":memory:");
			const reviews = open(database);
			expect(() => reviews.submitted(journal, request)).toThrow(InputValidationError);
		},
	);

	it.each([1, 2])("prevents deletion of committed revision %i", (revision) => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents), "submit");
		reviews.append(documents, first);
		const second = change(reviews.head(documents), "submit");
		reviews.append(documents, second);
		database.exec("COMMIT");
		const remove = database.prepare("DELETE FROM review_commit WHERE revision = ?");
		expect(() => remove.run(revision)).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR" }));
		expect(reviews.submitted(documents, { limit: 2 })).toStrictEqual([entry(second), entry(first)]);
	});

	it("prevents moving the latest receipt to another journal", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(journal), "save");
		reviews.append(journal, first, draft);
		const move = database.prepare("UPDATE review_commit SET record = json_set(record, '$.scope', ?)");
		expect(() => move.run(reviewDigest("another owner"))).toThrow(
			expect.objectContaining({ code: "ERR_SQLITE_ERROR" }),
		);
		expect(reviews.operation(journal, first.operation.operationId)).toStrictEqual(first.operation);
	});

	it("detects a missing or replaced current draft", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		reviews.append(journal, change(reviews.head(journal), "save"), draft);
		database.prepare("UPDATE review_commit SET draft = ?").run(JSON.stringify(other));
		expect(() => reviews.draft(journal, draft.ref)).toThrow(StorageRecordError);
		database.exec("UPDATE review_commit SET draft = NULL");
		expect(() => reviews.draft(journal, draft.ref)).toThrow(StorageRecordError);
	});

	it("rejects an oversized draft without hiding its operation or other drafts", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const saved = change(reviews.head(journal), "save");
		reviews.append(journal, saved, draft);
		reviews.append(journal, change(reviews.head(journal), "save", other), other);
		database.exec("UPDATE review_commit SET draft = draft || printf('%*s', 131073, '') WHERE revision = 1");
		expect(() => reviews.draft(journal, draft.ref)).toThrow(StorageRecordError);
		expect(reviews.operation(journal, saved.operation.operationId)).toStrictEqual(saved.operation);
		expect(reviews.draft(journal, other.ref)).toStrictEqual(other);
	});

	it("checks a damaged receipt on lookup without decoding it for an unrelated page or operation", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents), "submit");
		reviews.append(documents, first);
		const next = change(reviews.head(documents), "submit");
		reviews.append(documents, next);
		database.exec(
			"UPDATE review_commit SET record = json_set(record, '$.submitted.annotation.userComment', 'changed') WHERE revision = 1",
		);
		expect(reviews.operation(documents, next.operation.operationId)).toStrictEqual(next.operation);
		expect(reviews.submitted(documents, { limit: 1 })).toStrictEqual([entry(next)]);
		expect(() => reviews.operation(documents, first.operation.operationId)).toThrow(StorageRecordError);
		expect(() => reviews.submitted(documents, { limit: 1, before: 2 })).toThrow(StorageRecordError);
	});
});
