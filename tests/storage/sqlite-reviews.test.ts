import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { SubmittedAnnotationAnchor } from "../../src/domain/annotation-resolution.ts";
import { BindingCreateConflictError } from "../../src/domain/binding-create.ts";
import { exactReviewMutationDigest } from "../../src/domain/exact-review-draft.ts";
import type { ExactReviewDraftState } from "../../src/domain/exact-review-draft.ts";
import type { FeedbackRecord, FeedbackSelection } from "../../src/domain/feedback.ts";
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
import type { SavedPlacement } from "../../src/domain/review-placement.ts";
import type { ReviewReply } from "../../src/domain/review-reply.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { decodeStorageIdentity } from "../../src/domain/storage-model.ts";
import { STATIC_HTML_LIMITS } from "../../src/export/static-html-types.ts";
import { ManagedDirectory } from "../../src/storage/managed-descendants.ts";
import { PublicationConnection } from "../../src/storage/publication-connection.ts";
import { ReviewJournals } from "../../src/storage/review-journals.ts";
import { SqlitePublications } from "../../src/storage/sqlite-publications.ts";
import { reviewSchema, SqliteReviews } from "../../src/storage/sqlite-reviews.ts";
import { allocation, binding, identity } from "../domain/storage-model-fixtures.ts";
import { createProposal } from "./binding-create-fixtures.ts";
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

const suggestedQuote = {
	kind: "quote",
	source: "candidate",
	range: { start: 7, end: 7 + quote.exact.length },
} as const;
const selectedQuote = { kind: "quote", source: "manual", range: { start: 0, end: 3 } } as const;
const placements = [
	{ anchor: pin, suggested: candidate, selected: manual },
	{ anchor: quote, suggested: suggestedQuote, selected: selectedQuote },
] as const;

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

function revisionInput(original: ReviewCommit, expectedRevision: number) {
	const operationId = newOperationId();
	return {
		scopeId: original.scope,
		ref: original.ref,
		bindingGeneration: original.bindingGeneration,
		annotationId: original.operation.annotationId,
		expectedRevision,
		operationId,
		digest: reviewDigest(operationId),
	};
}

function edit(original: ReviewCommit, expectedRevision: number) {
	return { ...revisionInput(original, expectedRevision), action: "edit" as const, userComment: "Revised" };
}

function edited(original: ReviewCommit, userComment: string) {
	const { submitted } = original;
	const annotation = { ...submitted.annotation, userComment };
	return { id: reviewDigest(original), value: { ...original, submitted: { ...submitted, annotation } } };
}

function batch(uuid: string) {
	const parsed = parseIdentifier("batch", `batch_${uuid}`);
	assert.ok(parsed.ok);
	return parsed.value;
}

const anotherBatch = batch("22222222-2222-4222-8222-222222222222");

function send(expectedRevision: number, comments: readonly ReviewCommit[]): FeedbackSelection {
	return {
		scopeId: documents,
		batchId: batch("11111111-1111-4111-8111-111111111111"),
		ref: draft.ref,
		bindingId: binding.id,
		bindingGeneration: binding.generation,
		sessionId: binding.feedback.sessionId,
		leafId: "leaf",
		ancestryDigest: reviewDigest("ancestry"),
		expectedRevision,
		annotationIds: comments.map((item) => item.operation.annotationId),
	};
}

function frozenPair(reviews: SqliteReviews) {
	const first = change(reviews.head(documents));
	reviews.append(documents, first);
	const second = change(reviews.head(documents));
	reviews.append(documents, second);
	const selection = send(2, [first, second]);
	const record = reviews.freezeFeedback(selection);
	return { first, second, record };
}

function deliver(reviews: SqliteReviews, record: FeedbackRecord) {
	return reviews.deliverFeedback(documents, record.selection.batchId, "entry");
}

function replyInput(selection: FeedbackSelection, annotation: ReviewCommit): ReviewReply {
	return {
		selection,
		entryId: "entry",
		annotationId: annotation.operation.annotationId,
		operation: { ...allocation.operation, operationId: newOperationId() },
		text: "<b>Literal reply</b>\nSecond line",
	};
}

function deliveredThread(store: SqlitePublications) {
	const first = change(store.reviewHead(documents));
	store.appendReview({ scopeId: documents, next: first }, () => {});
	const second = change(store.reviewHead(documents));
	store.appendReview({ scopeId: documents, next: second }, () => {});
	const selection = send(2, [first, second]);
	store.freezeFeedback(selection, () => {});
	store.deliverFeedback({ scopeId: documents, batchId: selection.batchId, entryId: "entry" }, () => {});
	return { first: replyInput(selection, first), second: replyInput(selection, second) };
}

describe("replies to sent comments", () => {
	it("checks delivery and authority in the worker and returns the same receipt on retry", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-replies-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		const storage = decodeStorageIdentity(identity);
		await using writer = await PublicationConnection.open(directory, storage);
		await using reader = await PublicationConnection.open(directory, storage);
		const next = change(await writer.reviewHead(documents));
		await writer.appendReview({ scopeId: documents, next }, () => {});
		const selection = send(1, [next]);
		const input = replyInput(selection, next);
		const { batchId, bindingId } = selection;
		const { operation, annotationId, text } = input;
		const observe = () => reader.replies(documents, annotationId, undefined, 1);
		await writer.freezeFeedback(selection, () => {});
		const pending = await reader.feedbackDestination(batchId);
		await expect(writer.reply(input, () => {})).rejects.toStrictEqual(new ReviewConflictError("authority"));
		await writer.deliverFeedback({ scopeId: documents, batchId, entryId: "entry" }, () => {});
		const delivered = await reader.feedbackDestination(batchId);
		const denied = new Error("Changed branch");
		const deny = () => {
			throw denied;
		};
		await expect(writer.reply(input, deny)).rejects.toBe(denied);
		expect({ pending, delivered, afterDenial: await observe() }).toStrictEqual({
			pending: undefined,
			delivered: selection,
			afterDenial: { items: [] },
		});
		const saved = await writer.reply(input, () => {});
		const reply = parseIdentifier("reply", saved.replyId);
		assert.ok(reply.ok);
		const receipt = {
			operationId: operation.operationId,
			replyId: reply.value,
			batchId,
			bindingId,
			annotationId,
			text,
		};
		await expect(reader.reply(input, deny)).rejects.toBe(denied);
		expect({ saved, retry: await reader.reply(input, () => {}), page: await observe() }).toStrictEqual({
			saved: receipt,
			retry: receipt,
			page: { items: [receipt] },
		});
	});

	it("restricts replies to the delivered selection, session and annotation", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const { first } = deliveredThread(store);
		const { selection, operation } = first;
		const privateComment = change(store.reviewHead(documents));
		store.appendReview({ scopeId: documents, next: privateComment }, () => {});
		for (const difference of [
			{ entryId: "other" },
			{ selection: { ...selection, leafId: "elsewhere" } },
			{ selection: { ...selection, batchId: anotherBatch } },
			{ selection: { ...selection, scopeId: draftScope } },
			{ operation: { ...operation, sessionId: "other" } },
			{ annotationId: privateComment.operation.annotationId },
		]) {
			expect(() => store.reply({ ...first, ...difference }, () => {})).toThrow(new ReviewConflictError("authority"));
		}
		expect(store.replies(documents, privateComment.operation.annotationId, undefined, 10)).toStrictEqual({ items: [] });
	});

	it("pages each thread newest first and rejects a cursor from another thread", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const { first, second } = deliveredThread(store);
		const oldest = store.reply(first, () => {});
		const otherThread = store.reply(second, () => {});
		const latest = store.reply({ ...first, operation: { ...first.operation, consumerId: "other" } }, () => {});
		const reopened = new SqlitePublications(database, decodeStorageIdentity(identity));
		const page = reopened.replies(documents, first.annotationId, undefined, 1);
		expect({
			page,
			older: reopened.replies(documents, first.annotationId, page.next, 1),
			other: reopened.replies(documents, second.annotationId, undefined, 10),
			foreign: reopened.replies(draftScope, first.annotationId, undefined, 10),
		}).toStrictEqual({
			page: { items: [latest], next: latest.replyId },
			older: { items: [oldest] },
			other: { items: [otherThread] },
			foreign: { items: [] },
		});
		expect(() => reopened.replies(documents, first.annotationId, otherThread.replyId, 1)).toThrow(InputValidationError);
	});

	it("rejects operation reuse across replies and authoring mutations in both directions", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const { first, second } = deliveredThread(store);
		const proposal = createProposal();
		const input = { ...first, operation: proposal.operation };
		const saved = store.reply(input, () => {});
		expect(() => store.reserveCreate(proposal)).toThrow(new BindingCreateConflictError("operation"));
		for (const difference of [{ text: "Changed" }, { annotationId: second.annotationId }]) {
			expect(() => store.reply({ ...input, ...difference }, () => {})).toThrow(new ReviewConflictError("operation"));
		}
		const reserved = store.reserveCreate(createProposal());
		expect(() => store.reply({ ...first, operation: reserved.operation }, () => {})).toThrow(
			new ReviewConflictError("operation"),
		);
		expect(store.replies(documents, first.annotationId, undefined, 10)).toStrictEqual({ items: [saved] });
	});

	it.each(["", "bad\u0000text", "x".repeat(16_385)])("validates plain reply text (%#)", (text) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const { first } = deliveredThread(store);
		expect(() => store.reply({ ...first, text }, () => {})).toThrow(InputValidationError);
	});
});

describe("review journals in SQLite", () => {
	it("preserves an operation conflict even if the caller repeats the previous digest", async () => {
		await withReferenceStore(async (root) => {
			const journals = new ReviewJournals(root);
			const owner = { bindingId: binding.id, sessionId: "session", workspaceId: "space", branchId: "v1" };
			const { snapshot, update } = await root.run(async (scope) => {
				const page = await journals.inspectDocumentPage(owner, scope, { limit: 1, continuation: undefined });
				const original = change(page.snapshot.head);
				const revision = edit(original, 1);
				await page.snapshot.run(scope, async (journal) => {
					await journal.append(
						original,
						() => {},
						() => {},
					);
					await journal.revise(revision, () => {});
				});
				return { snapshot: page.snapshot, update: revision };
			});
			await expect(
				root.run((scope) =>
					snapshot.run(scope, (journal) => journal.revise({ ...update, userComment: "Different" }, () => {})),
				),
			).rejects.toStrictEqual(new ReviewConflictError("operation"));
		});
	});

	it.each(placements)(
		"commits a $anchor.kind choice only while the target binding is current",
		async ({ anchor, suggested, selected }) => {
			await withReferenceStore(async (root) => {
				const journals = new ReviewJournals(root);
				const sourceOwner = { bindingId: binding.id, sessionId: "session", workspaceId: "space", branchId: "v1" };
				const owner = { ...sourceOwner, branchId: "v2" };
				const original = await root.run(async (scope) => {
					const { snapshot } = await journals.inspectDocumentPage(sourceOwner, scope, {
						limit: 1,
						continuation: undefined,
					});
					const next = change(snapshot.head, draft, anchor);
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
				const input = { commitId, sourceOwner, target: other.ref, expectedRevision: 0, match: suggested };
				const first = { revision: 1, match: suggested };
				await expect(root.run((scope) => journals.savePlacement(owner, scope, input, () => {}))).resolves.toStrictEqual(
					first,
				);
				const moved = { ...input, expectedRevision: 1, match: selected };
				const denied = new ReviewConflictError("binding");
				await expect(
					root.run((scope) =>
						journals.savePlacement(owner, scope, moved, () => {
							throw denied;
						}),
					),
				).rejects.toBe(denied);
				await root.run(async (scope) => {
					await expect(journals.placements(owner, scope, [commitId])).resolves.toStrictEqual(
						new Map([[commitId, first]]),
					);
					await expect(journals.placements({ ...owner, branchId: "v3" }, scope, [commitId])).resolves.toStrictEqual(
						new Map(),
					);
					await expect(journals.inspectDocumentHistory(sourceOwner, draft.ref, scope, 1)).resolves.toStrictEqual({
						records: [{ id: commitId, value: original }],
					});
				});
			});
		},
	);

	it.each(placements)(
		"replays only the last identical $anchor.kind choice and rejects competing updates",
		({ anchor, suggested, selected }) => {
			using database = new DatabaseSync(":memory:");
			const reviews = open(database);
			const original = change(reviews.head(documents), draft, anchor);
			reviews.append(documents, original);
			const commitId = reviewDigest(original);
			const targetScope = reviewDigest("later");
			const input = {
				sourceScope: documents,
				targetScope,
				commitId,
				target: other.ref,
				expectedRevision: 0,
				match: suggested,
			};
			reviews.savePlacement(input);
			expect(() => reviews.savePlacement({ ...input, match: selected })).toThrow(new ReviewConflictError("revision"));
			const moved = { ...input, expectedRevision: 1, match: selected };
			const second = { revision: 2, match: selected };
			expect(reviews.savePlacement(moved)).toStrictEqual(second);
			expect(reviews.savePlacement(moved)).toStrictEqual(second);
			expect(() => reviews.savePlacement(input)).toThrow(new ReviewConflictError("revision"));
			expect(reviews.placements(targetScope, [commitId])).toStrictEqual(new Map([[commitId, second]]));
		},
	);

	it("reads only the requested placements from a committed page", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const targetScope = reviewDigest("later");
		const add = (anchor: SubmittedAnnotationAnchor) => {
			const original = change(reviews.head(documents), draft, anchor);
			reviews.append(documents, original);
			return reviewDigest(original);
		};
		const first = add(pin);
		const second = add(quote);
		const missing = add(pin);
		const omitted = add(pin);
		const base = { sourceScope: documents, targetScope, expectedRevision: 0, target: other.ref };
		reviews.savePlacement({ ...base, commitId: first, match: candidate });
		reviews.savePlacement({ ...base, commitId: second, match: selectedQuote });
		reviews.savePlacement({ ...base, commitId: omitted, match: manual });
		database.exec("COMMIT");
		const reopened = open(database);
		expect(reopened.placements(targetScope, [second, missing, first])).toStrictEqual(
			new Map<string, SavedPlacement>([
				[first, { revision: 1, match: candidate }],
				[second, { revision: 1, match: selectedQuote }],
			]),
		);
	});

	it.each([
		{ reason: "document comment", anchor: comment, match: manual, target: other.ref },
		{ reason: "pin choice on a quote", anchor: quote, match: manual, target: other.ref },
		{ reason: "quote choice on a pin", anchor: pin, match: selectedQuote, target: other.ref },
		{ reason: "same version", anchor: pin, match: manual, target: draft.ref },
		{
			reason: "different artefact",
			match: manual,
			anchor: pin,
			target: referenceRef({ ...other.ref, artefactId: "artefact_22222222-2222-4222-8222-222222222222" }),
		},
	] as const)("rejects a placement for a $reason", ({ anchor, target, match }) => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const original = change(reviews.head(documents), draft, anchor);
		reviews.append(documents, original);
		const commitId = reviewDigest(original);
		const targetScope = reviewDigest("later");
		const input = { sourceScope: documents, targetScope, commitId, target, expectedRevision: 0, match };
		expect(() => reviews.savePlacement(input)).toThrow(InputValidationError);
		expect(reviews.placements(targetScope, [commitId])).toStrictEqual(new Map());
	});

	it.each([
		{ start: -1, end: 1 },
		{ start: 1, end: 1 },
		{ start: 2, end: 1 },
		{ start: 0.5, end: 1 },
		{ start: 0, end: Number.MAX_SAFE_INTEGER + 1 },
	])("rejects an invalid quote placement range $start to $end", (range) => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const original = change(reviews.head(documents), draft, quote);
		reviews.append(documents, original);
		const commitId = reviewDigest(original);
		const targetScope = reviewDigest("later");
		const match = { ...selectedQuote, range };
		const input = { sourceScope: documents, targetScope, commitId, target: other.ref, expectedRevision: 0, match };
		expect(() => reviews.savePlacement(input)).toThrow(InputValidationError);
		expect(reviews.placements(targetScope, [commitId])).toStrictEqual(new Map());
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

	it("requires approval for both freezing feedback and recording delivery in the worker", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-feedback-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		const storage = decodeStorageIdentity(identity);
		await using writer = await PublicationConnection.open(directory, storage);
		await using reader = await PublicationConnection.open(directory, storage);
		const next = change(await writer.reviewHead(documents));
		await writer.appendReview({ scopeId: documents, next }, () => {});
		const selection = send(1, [next]);
		const frozen = { selection, annotations: [next.submitted] };
		const receipt = { scopeId: documents, batchId: selection.batchId, entryId: "entry" };
		const observe = () => reader.feedback(documents, selection.batchId);
		const denied = new Error("Changed branch");
		const deny = () => {
			throw denied;
		};

		await expect(writer.freezeFeedback(selection, deny)).rejects.toBe(denied);
		const afterDenial = await observe();
		const approved = await writer.freezeFeedback(selection, () => {});
		await expect(writer.deliverFeedback(receipt, deny)).rejects.toBe(denied);
		expect({ afterDenial, approved, pending: await observe() }).toStrictEqual({
			afterDenial: undefined,
			approved: frozen,
			pending: frozen,
		});

		const delivered = { ...frozen, entryId: receipt.entryId };
		expect({
			receipt: await writer.deliverFeedback(receipt, () => {}),
			retry: await reader.freezeFeedback(selection, () => {}),
			saved: await observe(),
		}).toStrictEqual({ receipt: delivered, retry: delivered, saved: delivered });
	});

	it("rolls back release of all pending comments when the worker loses authority", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-feedback-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		const storage = decodeStorageIdentity(identity);
		await using writer = await PublicationConnection.open(directory, storage);
		await using reader = await PublicationConnection.open(directory, storage);
		const next = change(await writer.reviewHead(documents));
		await writer.appendReview({ scopeId: documents, next }, () => {});
		const selection = send(1, [next]);
		const frozen = await writer.freezeFeedback(selection, () => {});
		const request = { scopeId: documents, batchId: selection.batchId };
		const denied = new Error("Changed branch");
		await expect(
			writer.releaseFeedback(request, () => {
				throw denied;
			}),
		).rejects.toBe(denied);
		await expect(reader.feedback(documents, selection.batchId)).resolves.toStrictEqual(frozen);
		await writer.releaseFeedback(request, () => {});
		expect({
			feedback: await reader.feedback(documents, selection.batchId),
			comments: await reader.reviewSubmissions(documents, { limit: 1 }),
		}).toStrictEqual({ feedback: undefined, comments: { entries: [entry(next)] } });
	});

	it("edits and reselects released comments under a fresh batch ID", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const { first, second, record } = frozenPair(reviews);
		const { selection } = record;
		reviews.releaseFeedback(documents, selection.batchId);
		database.exec("COMMIT");
		const reopened = open(database);
		expect(() => reopened.freezeFeedback(selection)).toThrow(new ReviewConflictError("operation"));
		expect(() => deliver(reopened, record)).toThrow(new ReviewConflictError("operation"));
		const update = edit(first, 2);
		reopened.revise(update);
		const fresh = { ...send(3, [second, first]), batchId: anotherBatch };
		const expected = {
			selection: fresh,
			annotations: [second.submitted, edited(first, update.userComment).value.submitted],
		};
		expect({
			frozen: reopened.freezeFeedback(fresh),
			original: reopened.feedback(documents, selection.batchId),
		}).toStrictEqual({ frozen: expected, original: undefined });
	});

	it("refuses to release a foreign selection or a delivered batch", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const { record } = frozenPair(reviews);
		const { batchId } = record.selection;
		expect(() => {
			reviews.releaseFeedback(draftScope, batchId);
		}).toThrow(new ReviewConflictError("operation"));
		const delivered = deliver(reviews, record);
		expect(() => {
			reviews.releaseFeedback(documents, batchId);
		}).toThrow(new ReviewConflictError("operation"));
		expect(reviews.feedback(documents, batchId)).toStrictEqual(delivered);
	});

	it("edits a pin without changing the Add receipt, original anchor or placement", () => {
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
		const placement = reviews.savePlacement(input);
		const update = edit(original, 1);
		const { action, operationId, annotationId, digest, userComment } = update;
		const receipt = { operationId, revision: 2, action, annotationId, digest };
		expect(reviews.revise(update)).toStrictEqual(receipt);
		database.exec("COMMIT");
		const reopened = open(database);
		expect({
			add: reopened.operation(documents, original.operation.operationId, draft.ref),
			edit: reopened.operation(documents, operationId, draft.ref),
			page: reopened.submitted(documents, { limit: 1 }),
			placements: reopened.placements(targetScope, [commitId]),
		}).toStrictEqual({
			add: original.operation,
			edit: receipt,
			page: { entries: [edited(original, userComment)] },
			placements: new Map([[commitId, placement]]),
		});
		expect(reopened.savePlacement({ ...input, expectedRevision: 1, match: manual })).toStrictEqual({
			revision: 2,
			match: manual,
		});
	});

	it("retains exact retries without restoring edited or deleted text", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const original = change(reviews.head(documents), draft, quote);
		reviews.append(documents, original);
		const update = edit(original, 1);
		const first = reviews.revise(update);
		const again = { ...edit(original, 2), userComment: "Revised again" };
		reviews.revise(again);
		expect(reviews.revise(update)).toStrictEqual(first);
		expect(reviews.submitted(documents, { limit: 1 })).toStrictEqual({
			entries: [edited(original, again.userComment)],
		});
		const remove = { ...revisionInput(original, 3), action: "delete" as const };
		const { action, operationId, annotationId, digest } = remove;
		const deletion = { action, operationId, annotationId, digest, revision: 4 };
		expect(reviews.revise(remove)).toStrictEqual(deletion);
		expect({
			remove: reviews.revise(remove),
			update: reviews.revise(update),
			original: reviews.operation(documents, original.operation.operationId, draft.ref),
			deletion: reviews.operation(documents, operationId, draft.ref),
			entries: reviews.submitted(documents, { limit: 1 }),
		}).toStrictEqual({
			remove: deletion,
			update: first,
			original: original.operation,
			deletion,
			entries: { entries: [] },
		});
	});

	it("freezes the selected comments in request order and preserves their original identities", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents), draft, quote);
		reviews.append(documents, first);
		const second = change(reviews.head(documents), draft, pin);
		reviews.append(documents, second);
		const third = change(reviews.head(documents));
		reviews.append(documents, third);
		const update = edit(first, 3);
		reviews.revise(update);
		const revised = edited(first, update.userComment);
		const selection = send(4, [second, first]);
		const { batchId } = selection;
		const frozen = { selection, annotations: [second.submitted, revised.value.submitted] };
		expect(reviews.freezeFeedback(selection)).toStrictEqual(frozen);
		expect(reviews.submitted(documents, { limit: 3 })).toStrictEqual({
			entries: [entry(third), { ...entry(second), feedback: { batchId } }, { ...revised, feedback: { batchId } }],
		});
		const later = edit(third, 4);
		reviews.revise(later);
		database.exec("COMMIT");
		const reopened = open(database);
		expect({
			stored: reopened.feedback(documents, batchId),
			retry: reopened.freezeFeedback(selection),
		}).toStrictEqual({ stored: frozen, retry: frozen });
		const entryId = "entry";
		reopened.deliverFeedback(documents, batchId, entryId);
		expect(reopened.submitted(documents, { limit: 3 })).toStrictEqual({
			entries: [
				edited(third, later.userComment),
				{ ...entry(second), feedback: { batchId, entryId } },
				{ ...revised, feedback: { batchId, entryId } },
			],
		});
	});

	it("records the same entry on a retry and refuses a different receipt", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const { record } = frozenPair(reviews);
		const { selection } = record;
		const delivered = { ...record, entryId: "entry" };
		expect(deliver(reviews, record)).toStrictEqual(delivered);
		database.exec("COMMIT");
		const reopened = open(database);
		expect(deliver(reopened, record)).toStrictEqual(delivered);
		expect(() => reopened.deliverFeedback(documents, selection.batchId, "different")).toThrow(
			new ReviewConflictError("operation"),
		);
		expect(reopened.freezeFeedback(selection)).toStrictEqual(delivered);
	});

	it.each([
		{ state: "pending", prepare: (_reviews: SqliteReviews, record: FeedbackRecord) => record },
		{ state: "sent", prepare: deliver },
	])("prevents changes to $state feedback", ({ prepare }) => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const { first, second, record } = frozenPair(reviews);
		const expected = prepare(reviews, record);
		const { selection } = record;
		expect(() => reviews.revise(edit(first, 2))).toThrow(new ReviewConflictError("revision"));
		expect(() => reviews.revise({ ...revisionInput(second, 2), action: "delete" })).toThrow(
			new ReviewConflictError("revision"),
		);
		expect(() => reviews.freezeFeedback({ ...selection, batchId: anotherBatch })).toThrow(
			new ReviewConflictError("revision"),
		);
		expect(reviews.feedback(documents, selection.batchId)).toStrictEqual(expected);
		expect(reviews.feedback(documents, anotherBatch)).toBeUndefined();
	});

	it.each([
		{ state: "pending", prepare: (_reviews: SqliteReviews, record: FeedbackRecord) => record },
		{ state: "sent", prepare: deliver },
	])("prevents direct removal of a $state batch member", ({ prepare }) => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const { record } = frozenPair(reviews);
		const expected = prepare(reviews, record);
		expect(() => {
			database.exec("DELETE FROM review_feedback_member");
		}).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR" }));
		expect(reviews.feedback(documents, record.selection.batchId)).toStrictEqual(expected);
	});

	it("refuses changes to the selection order or destination when retrying a batch", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const { first, second, record } = frozenPair(reviews);
		const { selection } = record;
		expect(() => reviews.freezeFeedback(send(2, [second, first]))).toThrow(new ReviewConflictError("operation"));
		expect(() => reviews.freezeFeedback({ ...selection, leafId: "elsewhere" })).toThrow(
			new ReviewConflictError("operation"),
		);
		expect(reviews.feedback(documents, selection.batchId)).toStrictEqual(record);
	});

	it("rolls back the selection and its locks together before approval", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const original = change(reviews.head(documents));
		reviews.append(documents, original);
		const selection = send(1, [original]);
		database.exec("COMMIT; BEGIN IMMEDIATE");
		reviews.freezeFeedback(selection);
		database.exec("ROLLBACK");
		const reopened = open(database);
		expect(reopened.feedback(documents, selection.batchId)).toBeUndefined();
		const update = edit(original, 1);
		reopened.revise(update);
		expect(reopened.submitted(documents, { limit: 1 })).toStrictEqual({
			entries: [edited(original, update.userComment)],
		});
	});

	it.each([
		"DELETE FROM review_annotation",
		"UPDATE review_annotation SET content = json_set(content, '$.userComment', 'changed')",
		"UPDATE review_feedback SET record = json_set(record, '$.leafId', 'changed')",
		"UPDATE review_feedback SET entry_id = 'different'",
		"DELETE FROM review_feedback",
	])("protects the frozen comments and receipt against %s", (sql) => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const { record } = frozenPair(reviews);
		const delivered = deliver(reviews, record);
		expect(() => {
			database.exec(sql);
		}).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR" }));
		expect(reviews.feedback(documents, record.selection.batchId)).toStrictEqual(delivered);
	});

	it("rejects the whole selection when a comment is stale, missing, deleted or from another review", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents));
		reviews.append(documents, first);
		const second = change(reviews.head(documents));
		reviews.append(documents, second);
		const foreign = change(reviews.head(draftScope));
		reviews.append(draftScope, foreign);
		const stale = send(2, [first]);
		reviews.revise({ ...revisionInput(second, 2), action: "delete" });
		const missing = change(reviews.head(documents));
		for (const selection of [stale, send(3, [first, second]), send(3, [first, foreign]), send(3, [first, missing])]) {
			expect(() => reviews.freezeFeedback(selection)).toThrow(new ReviewConflictError("revision"));
			expect(reviews.feedback(documents, selection.batchId)).toBeUndefined();
		}
		const selection = send(3, [first]);
		expect(() => reviews.freezeFeedback({ ...selection, ref: other.ref })).toThrow(
			new ReviewConflictError("authority"),
		);
		expect(reviews.freezeFeedback(selection)).toStrictEqual({ selection, annotations: [first.submitted] });
	});

	it("confines batch lookup and delivery to the original review", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const { record } = frozenPair(reviews);
		const { selection } = record;
		const foreign = change(reviews.head(draftScope));
		reviews.append(draftScope, foreign);
		expect(reviews.feedback(draftScope, selection.batchId)).toBeUndefined();
		expect(() => reviews.deliverFeedback(draftScope, selection.batchId, "entry")).toThrow(
			new ReviewConflictError("operation"),
		);
		expect(() => reviews.freezeFeedback({ ...send(1, [foreign]), scopeId: draftScope })).toThrow(
			new ReviewConflictError("operation"),
		);
		expect(reviews.feedback(documents, selection.batchId)).toStrictEqual(record);
	});

	it("keeps the previous comment readable if an edit would exceed the record limit", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const size = STATIC_HTML_LIMITS.outputBytes + REVIEW_RECORD_MAXIMUM_BYTES - 8192;
		const original = change(reviews.head(documents), draft, { ...quote, exact: "x".repeat(size) });
		reviews.append(documents, original);
		const head = reviews.head(documents);
		const update = { ...edit(original, 1), userComment: "a".repeat(16_384) };
		expect(() => reviews.revise(update)).toThrow(InputValidationError);
		expect(reviews.head(documents)).toStrictEqual(head);
		expect(reviews.operation(documents, original.operation.operationId, draft.ref)).toStrictEqual(original.operation);
		expect(reviews.submitted(documents, { limit: 1 })).toStrictEqual({ entries: [entry(original)] });
	});

	it.each(placements)(
		"reports a stale placement when the original $anchor.kind has been deleted",
		({ anchor, selected }) => {
			using database = new DatabaseSync(":memory:");
			const reviews = open(database);
			const original = change(reviews.head(documents), draft, anchor);
			reviews.append(documents, original);
			const input = {
				sourceScope: documents,
				targetScope: reviewDigest("later"),
				commitId: reviewDigest(original),
				target: other.ref,
				expectedRevision: 0,
				match: selected,
			};
			reviews.savePlacement(input);
			reviews.revise({ ...revisionInput(original, 1), action: "delete" });
			expect(reviews.placements(input.targetScope, [input.commitId])).toStrictEqual(new Map());
			expect(() => reviews.savePlacement(input)).toThrow(new ReviewConflictError("revision"));
		},
	);

	it("rejects further changes to deleted annotations", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const original = change(reviews.head(documents), draft, quote);
		reviews.append(documents, original);
		reviews.revise({ ...revisionInput(original, 1), action: "delete" });
		const head = reviews.head(documents);
		expect(() => reviews.revise(edit(original, 2))).toThrow(new ReviewConflictError("revision"));
		expect(() => reviews.revise({ ...revisionInput(original, 2), action: "delete" })).toThrow(
			new ReviewConflictError("revision"),
		);
		expect(reviews.head(documents)).toStrictEqual(head);
	});

	it("keeps immutable receipts without storing the comment or quotation after deletion", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const original = change(reviews.head(documents), draft, quote);
		reviews.append(documents, original);
		const update = edit(original, 1);
		reviews.revise(update);
		reviews.revise({ ...revisionInput(original, 2), action: "delete" });
		expect(database.prepare("SELECT * FROM review_annotation").all()).toStrictEqual([]);
		const records = database.prepare("SELECT record FROM review_commit").all();
		for (const text of [draft.userComment, update.userComment, quote.exact]) {
			expect(JSON.stringify(records)).not.toContain(text);
		}
		expect(() => {
			database.exec("DELETE FROM review_commit WHERE action = 'delete'");
		}).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR" }));
		expect(() => {
			database.exec("UPDATE review_commit SET record = record WHERE action = 'edit'");
		}).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR" }));
	});

	it("pages by Add revision across edits, deletions and subsequent Adds", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const add = () => {
			const next = change(reviews.head(documents));
			reviews.append(documents, next);
			return next;
		};
		const first = add();
		const second = add();
		const third = add();
		const update = edit(first, 3);
		reviews.revise(update);
		reviews.revise({ ...revisionInput(second, 4), action: "delete" });
		const fourth = add();
		expect(reviews.submitted(documents, { limit: 2 })).toStrictEqual({
			entries: [entry(fourth), entry(third)],
			position: { id: reviewDigest(first), revision: 1 },
		});
		expect(reviews.submitted(documents, { limit: 1, before: 3 })).toStrictEqual({
			entries: [edited(first, update.userComment)],
		});
	});

	it("revises the selected annotation without reading unrelated content", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents));
		reviews.append(documents, first);
		const second = change(reviews.head(documents));
		reviews.append(documents, second);
		database.prepare("DELETE FROM review_annotation WHERE commit_id = ?").run(reviewDigest(second));
		const update = edit(first, 2);
		const receipt = reviews.revise(update);
		expect(reviews.operation(documents, update.operationId, draft.ref)).toStrictEqual(receipt);
		expect(reviews.submitted(documents, { limit: 1, before: 2 })).toStrictEqual({
			entries: [edited(first, update.userComment)],
		});
		expect(() => reviews.submitted(documents, { limit: 1 })).toThrow(StorageRecordError);
	});

	it("rejects stale changes and retries with different inputs", () => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents));
		reviews.append(documents, first);
		const second = change(reviews.head(documents));
		reviews.append(documents, second);
		const update = edit(first, 2);
		const receipt = reviews.revise(update);
		const head = reviews.head(documents);
		expect(() => reviews.revise(edit(first, 2))).toThrow(new ReviewConflictError("revision"));
		for (const difference of [
			{ userComment: "Different" },
			{ digest: reviewDigest("different") },
			{ annotationId: second.operation.annotationId },
			{ expectedRevision: 3 },
			{ operationId: first.operation.operationId },
		]) {
			expect(() => reviews.revise({ ...update, ...difference })).toThrow(new ReviewConflictError("operation"));
		}
		expect(reviews.revise(update)).toStrictEqual(receipt);
		expect(reviews.head(documents)).toStrictEqual(head);
	});

	it.each([
		"DELETE FROM review_annotation",
		"UPDATE review_annotation SET content = json_set(content, '$.userComment', 'damaged')",
		"UPDATE review_annotation SET content = json_set(content, '$.anchor.exact', 'Other')",
	])("checks current edited content before use or replacement after %s", (sql) => {
		using database = new DatabaseSync(":memory:");
		const reviews = open(database);
		const first = change(reviews.head(documents), draft, quote);
		reviews.append(documents, first);
		const update = edit(first, 1);
		reviews.revise(update);
		database.exec(sql);
		expect(() => reviews.submitted(documents, { limit: 1 })).toThrow(StorageRecordError);
		expect(() => reviews.operation(documents, first.operation.operationId, draft.ref)).toThrow(StorageRecordError);
		expect(() => reviews.revise(update)).toThrow(StorageRecordError);
		expect(() => reviews.revise({ ...revisionInput(first, 2), action: "delete" })).toThrow(StorageRecordError);
		expect(() => reviews.revise(edit(first, 2))).toThrow(StorageRecordError);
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
