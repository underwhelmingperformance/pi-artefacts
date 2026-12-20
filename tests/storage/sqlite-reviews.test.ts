import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { SubmittedAnnotationAnchor } from "../../src/domain/annotation-resolution.ts";
import { exactReviewMutationDigest } from "../../src/domain/exact-review-draft.ts";
import type { ExactReviewDraftState } from "../../src/domain/exact-review-draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { referenceRef } from "../../src/domain/retained-reference.ts";
import {
	decodeReviewCommit,
	reviewAnnotationId,
	REVIEW_RECORD_MAXIMUM_BYTES,
	ReviewConflictError,
	reviewDigest,
} from "../../src/domain/review-journal.ts";
import type { ReviewCommit, ReviewHead } from "../../src/domain/review-journal.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { decodeStorageIdentity } from "../../src/domain/storage-model.ts";
import { STATIC_HTML_LIMITS } from "../../src/export/static-html-types.ts";
import { ManagedDirectory } from "../../src/storage/managed-descendants.ts";
import { PublicationConnection } from "../../src/storage/publication-connection.ts";
import { ReviewJournals } from "../../src/storage/review-journals.ts";
import type { SavedPinPlacement } from "../../src/storage/review-journals.ts";
import { SqlitePublications } from "../../src/storage/sqlite-publications.ts";
import { reviewSchema, SqliteReviews } from "../../src/storage/sqlite-reviews.ts";
import { allocation, binding, identity } from "../domain/storage-model-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const documents = reviewDigest("documents");
const draftScope = reviewDigest("private draft");
const draft = { ref: allocation.ref, bindingGeneration: binding.generation, userComment: "Private text" };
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

function privateDraft(state: ExactReviewDraftState) {
	const record = {
		schemaVersion: 1 as const,
		scope: draftScope,
		generation: binding.generation,
		operationId: newOperationId(),
		state,
	};
	return { ...record, digest: exactReviewMutationDigest(record) };
}

function change(
	head: ReviewHead,
	body: Pick<ReviewCommit, "ref" | "bindingGeneration"> & { readonly userComment: string } = draft,
	anchor: SubmittedAnnotationAnchor = comment,
	operationId = newOperationId(),
): ReviewCommit {
	const { scope, revision, commit } = head;
	const { ref, bindingGeneration, userComment } = body;
	const annotationId = reviewAnnotationId(scope, operationId);
	return decodeReviewCommit(
		{
			schemaVersion: 1,
			scope,
			...(commit === undefined ? {} : { previous: commit }),
			ref,
			bindingGeneration,
			operation: {
				action: "submit",
				operationId,
				revision: revision + 1,
				digest: reviewDigest(operationId),
				annotationId,
			},
			submitted: {
				bindingGeneration,
				anchor,
				annotation: { id: annotationId, ref, kind: anchor.kind, userComment, submittedFrom: "trusted-shell" },
				submissionPoint: { leafDigest: reviewDigest("leaf"), ancestryDigest: reviewDigest("ancestry") },
			},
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
				const next = change(snapshot.head, draft, pin);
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
					records: [{ id: commitId, value: original }],
				});
			});
		});
	});

	it("replays only the last identical choice and rejects competing updates at the same revision", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const original = change(reviews.head(documents), draft, pin);
		reviews.append(documents, original);
		const commitId = reviewDigest(original);
		const targetScope = reviewDigest("later");
		const input = {
			sourceScope: documents,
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
			const original = change(reviews.head(documents), draft, pin);
			reviews.append(documents, original);
			return reviewDigest(original);
		};
		const first = add();
		const second = add();
		const missing = add();
		const omitted = add();
		const base = { sourceScope: documents, targetScope, expectedRevision: 0, target: other.ref };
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
		const original = change(reviews.head(documents), draft, anchor);
		reviews.append(documents, original);
		const commitId = reviewDigest(original);
		const targetScope = reviewDigest("later");
		const input = { sourceScope: documents, targetScope, commitId, target, expectedRevision: 0, match: manual };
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
		const save = privateDraft({ status: "saved", revision: 1, userComment: marker.repeat(24), target: comment });
		store.replaceExactReviewDraft(save, () => {});
		const saved = await readFile(path, "latin1");
		expect(saved).toContain(marker);
		store.replaceExactReviewDraft(privateDraft({ status: "empty", revision: 2 }), () => {});
		const discarded = await readFile(path, "latin1");
		expect(discarded).not.toContain(marker);
	});

	it("commits the annotation and consumes its exact draft together only after approval", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		const storage = decodeStorageIdentity(identity);
		await using writer = await PublicationConnection.open(directory, storage);
		await using reader = await PublicationConnection.open(directory, storage);
		const saved = privateDraft({ status: "saved", revision: 1, userComment: draft.userComment, target: comment });
		await writer.replaceExactReviewDraft(saved, () => {});
		const initial = { schemaVersion: 1, scope: documents, revision: 0 } as const;
		const next = change(initial);
		const { operation } = next;
		const request = { scopeId: documents, next, savedDraft: { scope: draftScope, revision: 1 } };
		const observe = async () => ({
			head: await reader.reviewHead(documents),
			operation: await reader.reviewOperation(documents, operation.operationId, draft.ref),
			draft: await reader.exactReviewDraft(draftScope),
			submissions: await reader.reviewSubmissions(documents, { limit: 10 }),
		});
		const denied = new Error("Changed branch");
		await expect(
			writer.appendReview(request, () => {
				throw denied;
			}),
		).rejects.toBe(denied);
		await expect(observe()).resolves.toStrictEqual({
			head: initial,
			operation: undefined,
			draft: saved.state,
			submissions: { entries: [] },
		});
		await expect(writer.appendReview(request, () => {})).resolves.toStrictEqual(operation);
		await expect(reader.appendReview({ ...request, next: change(initial) }, () => {})).rejects.toStrictEqual(
			new ReviewConflictError("revision"),
		);
		await expect(observe()).resolves.toStrictEqual({
			head: { ...initial, revision: 1, commit: reviewDigest(next) },
			operation,
			draft: { status: "empty", revision: 2 },
			submissions: { entries: [entry(next)] },
		});
	});

	it("pages a long history by exclusive revision and retains the oldest receipt", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const body = { ...draft, userComment: "界".repeat(16_384) };
		const submissions = Array.from({ length: 257 }, () => {
			const next = change(reviews.head(documents), body);
			reviews.append(documents, next);
			return entry(next);
		});
		expect(Buffer.byteLength(body.userComment) * submissions.length).toBeGreaterThan(8_388_608);
		expect(reviews.submitted(documents, { limit: 2 })).toStrictEqual({
			entries: submissions.slice(-2).toReversed(),
			position: { id: submissions[254]!.id, revision: 255 },
		});
		expect(reviews.submitted(documents, { limit: 100, before: 3 })).toStrictEqual({
			entries: submissions.slice(0, 2).toReversed(),
		});
		const first = submissions.at(0)?.value.operation;
		assert.ok(first);
		expect(reviews.operation(documents, first.operationId, draft.ref)).toStrictEqual(first);
	});

	it("rejects stale revisions, wrong predecessors and reused operation IDs", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents));
		reviews.append(documents, first);
		const head = reviews.head(documents);
		const next = change(head);
		const stale = { ...next, previous: reviewDigest("foreign") };
		const duplicate = change(head, draft, comment, first.operation.operationId);
		expect(() => reviews.append(documents, first)).toThrow(new ReviewConflictError("revision"));
		expect(() => reviews.append(documents, stale)).toThrow(new ReviewConflictError("revision"));
		expect(() => reviews.append(documents, duplicate)).toThrow(new ReviewConflictError("operation"));
		expect(reviews.head(documents)).toStrictEqual(head);
		expect(reviews.operation(documents, next.operation.operationId, draft.ref)).toBeUndefined();
	});

	it("rejects a commit for a different owner", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents));
		expect(() => reviews.append(reviewDigest("other"), first)).toThrow(StorageRecordError);
	});

	it("preserves a full source of JSON-escaped text alongside a full comment", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const anchor = { ...quote, exact: "\u0001".repeat(STATIC_HTML_LIMITS.sourceBytes) };
		const body = { ...draft, userComment: "界".repeat(16_384) };
		const next = change(reviews.head(documents), body, anchor);
		reviews.append(documents, next);
		database.exec("COMMIT");
		const reopened = open(database);
		expect(reopened.submitted(documents, { limit: 1 })).toStrictEqual({ entries: [entry(next)] });
	});

	it("binds document receipts to one version", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents));
		reviews.append(documents, first);
		expect(reviews.operation(documents, first.operation.operationId, draft.ref)).toStrictEqual(first.operation);
		expect(() => reviews.operation(documents, first.operation.operationId, other.ref)).toThrow(StorageRecordError);
		const foreign = change(reviews.head(documents), other);
		expect(() => {
			reviews.append(documents, foreign);
		}).toThrow(InputValidationError);
		expect(reviews.submitted(documents, { limit: 1 })).toStrictEqual({ entries: [entry(first)] });
	});

	it.each([{ limit: 0 }, { limit: 101 }, { limit: 1, before: -1 }, { limit: 2, before: 1.5 }])(
		"rejects an invalid page %o",
		(request) => {
			using database = new DatabaseSync(":memory:");
			const reviews = open(database);
			expect(() => reviews.submitted(documents, request)).toThrow(InputValidationError);
		},
	);

	it.each([1, 2])("prevents deletion of committed revision %i", (revision) => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents));
		reviews.append(documents, first);
		const second = change(reviews.head(documents));
		reviews.append(documents, second);
		database.exec("COMMIT");
		const remove = database.prepare("DELETE FROM review_commit WHERE revision = ?");
		expect(() => remove.run(revision)).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR" }));
		expect(reviews.submitted(documents, { limit: 2 })).toStrictEqual({ entries: [entry(second), entry(first)] });
	});

	it("retains only the Add receipt when the annotation content is removed", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const original = change(reviews.head(documents), draft, quote);
		reviews.append(documents, original);
		const { submitted: _, ...receipt } = original;
		const id = reviewDigest(original);

		database.prepare("DELETE FROM review_annotation WHERE commit_id = ?").run(id);
		const row = database.prepare("SELECT id, record FROM review_commit").get();
		expect({ ...row }).toStrictEqual({ id, record: JSON.stringify(receipt) });
		expect(() => reviews.head(documents)).toThrow(StorageRecordError);
		expect(() => reviews.operation(documents, original.operation.operationId, draft.ref)).toThrow(StorageRecordError);
		expect(() => reviews.submitted(documents, { limit: 1 })).toThrow(StorageRecordError);
	});

	it.each(["$.scope", "$.operation.digest"])("prevents changes to %s in an Add receipt", (field) => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents));
		reviews.append(documents, first);
		const update = database.prepare("UPDATE review_commit SET record = json_set(record, ?, ?)");
		expect(() => update.run(field, reviewDigest("changed"))).toThrow(
			expect.objectContaining({ code: "ERR_SQLITE_ERROR" }),
		);
		expect(reviews.operation(documents, first.operation.operationId, draft.ref)).toStrictEqual(first.operation);
	});

	it("rejects oversized stored content even when the comment is short", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const original = change(reviews.head(documents));
		reviews.append(documents, original);
		database
			.prepare("UPDATE review_annotation SET content = content || ?")
			.run(" ".repeat(REVIEW_RECORD_MAXIMUM_BYTES));
		expect(() => reviews.submitted(documents, { limit: 1 })).toThrow(StorageRecordError);
	});

	it("checks a damaged annotation on lookup without decoding it for an unrelated page or operation", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents));
		reviews.append(documents, first);
		const next = change(reviews.head(documents));
		reviews.append(documents, next);
		database
			.prepare(
				"UPDATE review_annotation SET content = json_set(content, '$.userComment', 'changed') WHERE commit_id = ?",
			)
			.run(reviewDigest(first));
		expect(reviews.operation(documents, next.operation.operationId, draft.ref)).toStrictEqual(next.operation);
		expect(reviews.submitted(documents, { limit: 1 })).toStrictEqual({
			entries: [entry(next)],
			position: { id: reviewDigest(first), revision: 1 },
		});
		expect(() => reviews.operation(documents, first.operation.operationId, draft.ref)).toThrow(StorageRecordError);
		expect(() => reviews.submitted(documents, { limit: 1, before: 2 })).toThrow(StorageRecordError);
	});
});
