import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { SubmittedAnnotationAnchor } from "../../src/domain/annotation-resolution.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { referenceRef } from "../../src/domain/retained-reference.ts";
import {
	decodeReviewCommit,
	reviewAnnotationId,
	ReviewConflictError,
	reviewDigest,
} from "../../src/domain/review-journal.ts";
import type { ReviewCommit, ReviewDraft, ReviewHead } from "../../src/domain/review-journal.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { decodeStorageIdentity } from "../../src/domain/storage-model.ts";
import { STATIC_HTML_LIMITS } from "../../src/export/static-html-types.ts";
import { ReviewJournals } from "../../src/storage/review-journals.ts";
import type { SavedPinPlacement } from "../../src/storage/review-journals.ts";
import { SqlitePublications } from "../../src/storage/sqlite-publications.ts";
import { reviewSchema, SqliteReviews } from "../../src/storage/sqlite-reviews.ts";
import type { ReviewJournalKey } from "../../src/storage/sqlite-reviews.ts";
import { allocation, binding, identity } from "../domain/storage-model-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const journal: ReviewJournalKey = { kind: "draft-review", scopeId: reviewDigest("reviews") };
const documents: ReviewJournalKey = { kind: "document", scopeId: reviewDigest("documents") };
const draft: ReviewDraft = { ref: allocation.ref, bindingGeneration: binding.generation, userComment: "private\0text" };
const other = { ...draft, ref: { ...draft.ref, version: 2 } };
const comment = { kind: "document" } as const;
const quote = { kind: "quote", exact: "Selected text", start: 0 } as const;
const pin = {
	kind: "pin",
	structure: reviewDigest("structure"),
	nodeId: reviewDigest("original"),
	position: { x: 0.1, y: 0.75 },
} as const;
const candidate = {
	kind: "confirmed",
	source: "candidate",
	point: { nodeId: reviewDigest("candidate"), position: pin.position },
} as const;
const manual = {
	kind: "confirmed",
	source: "manual",
	point: { nodeId: reviewDigest("manual"), position: { x: 0, y: 0.45 } },
} as const;

function open(database: Readonly<Pick<DatabaseSync, "exec" | "prepare">>) {
	database.exec(reviewSchema);
	database.exec("BEGIN IMMEDIATE");
	return new SqliteReviews(database);
}

function change(
	head: ReviewHead,
	action: "save" | "submit" | "discard",
	body: ReviewDraft = draft,
	anchor: SubmittedAnnotationAnchor = comment,
): ReviewCommit {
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
							anchor,
							annotation: { id: annotationId, ref, kind: anchor.kind, userComment, submittedFrom: "trusted-shell" },
							...(scope === journal.scopeId ? {} : { submissionPoint: point }),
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
	it("commits explicit pin choices only while the target binding is current", async () => {
		await withReferenceStore(async (root) => {
			const journals = new ReviewJournals(root);
			const sourceOwner = { bindingId: binding.id, sessionId: "session", workspaceId: "space", branchId: "v1" };
			const owner = { ...sourceOwner, branchId: "v2" };
			const original = await root.run(async (scope) => {
				const { snapshot } = await journals.inspectDocumentPage(sourceOwner, scope, {
					limit: 1,
					continuation: undefined,
				});
				const next = change(snapshot.head, "submit", draft, pin);
				await snapshot.run(scope, (checked) =>
					checked.append(
						next,
						() => {},
						() => {},
					),
				);
				return next;
			});
			const commitId = reviewDigest(original);
			const input = { commitId, sourceOwner, target: other.ref, expectedRevision: 0, match: candidate };
			const first = { revision: 1, match: candidate };
			await expect(
				root.run((scope) => journals.savePinPlacement(owner, scope, input, () => {})),
			).resolves.toStrictEqual(first);
			const moved = { ...input, expectedRevision: 1, match: manual };
			const denied = new ReviewConflictError("binding");
			await expect(
				root.run((scope) =>
					journals.savePinPlacement(owner, scope, moved, () => {
						throw denied;
					}),
				),
			).rejects.toBe(denied);
			await root.run(async (scope) => {
				await expect(journals.pinPlacements(owner, scope, [commitId])).resolves.toStrictEqual(
					new Map([[commitId, first]]),
				);
				await expect(journals.pinPlacements({ ...owner, branchId: "v3" }, scope, [commitId])).resolves.toStrictEqual(
					new Map(),
				);
				await expect(journals.inspectDocumentHistory(sourceOwner, draft.ref, scope, 1)).resolves.toStrictEqual({
					records: [original],
				});
			});
		});
	});

	it("replays only the last identical choice and rejects competing updates at the same revision", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const original = change(reviews.head(documents), "submit", draft, pin);
		reviews.append(documents, original);
		const commitId = reviewDigest(original);
		const targetScope = reviewDigest("later");
		const input = {
			sourceScope: documents.scopeId,
			targetScope,
			commitId,
			target: other.ref,
			expectedRevision: 0,
			match: candidate,
		};
		reviews.savePinPlacement(input);
		expect(() => reviews.savePinPlacement({ ...input, match: manual })).toThrow(new ReviewConflictError("revision"));
		const moved = { ...input, expectedRevision: 1, match: manual };
		const second = { revision: 2, match: manual };
		expect(reviews.savePinPlacement(moved)).toStrictEqual(second);
		expect(reviews.savePinPlacement(moved)).toStrictEqual(second);
		expect(() => reviews.savePinPlacement(input)).toThrow(new ReviewConflictError("revision"));
		expect(reviews.pinPlacements(targetScope, [commitId])).toStrictEqual(new Map([[commitId, second]]));
	});

	it("reads only the requested placements from a committed page", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const targetScope = reviewDigest("later");
		const add = () => {
			const original = change(reviews.head(documents), "submit", draft, pin);
			reviews.append(documents, original);
			return reviewDigest(original);
		};
		const first = add();
		const second = add();
		const missing = add();
		const omitted = add();
		const base = { sourceScope: documents.scopeId, targetScope, expectedRevision: 0, target: other.ref };
		reviews.savePinPlacement({ ...base, commitId: first, match: candidate });
		reviews.savePinPlacement({ ...base, commitId: second, match: manual });
		reviews.savePinPlacement({ ...base, commitId: omitted, match: manual });
		database.exec("COMMIT");
		const reopened = open(database);
		expect(reopened.pinPlacements(targetScope, [second, missing, first])).toStrictEqual(
			new Map<string, SavedPinPlacement>([
				[first, { revision: 1, match: candidate }],
				[second, { revision: 1, match: manual }],
			]),
		);
	});

	it.each([
		{ reason: "document comment", anchor: comment, target: other.ref },
		{ reason: "quote", anchor: quote, target: other.ref },
		{ reason: "same version", anchor: pin, target: draft.ref },
		{
			reason: "different artefact",
			anchor: pin,
			target: referenceRef({ ...other.ref, artefactId: "artefact_22222222-2222-4222-8222-222222222222" }),
		},
	] as const)("rejects a placement for a $reason", ({ anchor, target }) => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const original = change(reviews.head(documents), "submit", draft, anchor);
		reviews.append(documents, original);
		const commitId = reviewDigest(original);
		const targetScope = reviewDigest("later");
		const input = { sourceScope: documents.scopeId, targetScope, commitId, target, expectedRevision: 0, match: manual };
		expect(() => reviews.savePinPlacement(input)).toThrow(InputValidationError);
		expect(reviews.pinPlacements(targetScope, [commitId])).toStrictEqual(new Map());
	});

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

	it("preserves a full source of JSON-escaped text alongside a full comment", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const anchor = { ...quote, exact: "\u0001".repeat(STATIC_HTML_LIMITS.sourceBytes) };
		const body = { ...draft, userComment: "界".repeat(16_384) };
		const next = change(reviews.head(documents), "submit", body, anchor);
		reviews.append(documents, next);
		database.exec("COMMIT");
		const reopened = open(database);
		expect(reopened.submitted(documents, { limit: 1 })).toStrictEqual([entry(next)]);
	});

	it("requires a submission point for quoted text", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		expect(() => change(reviews.head(journal), "submit", draft, quote)).toThrow(StorageRecordError);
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
