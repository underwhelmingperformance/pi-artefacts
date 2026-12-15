import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodeReviewCommit,
	REVIEW_RECORD_MAXIMUM_BYTES,
	ReviewConflictError,
	reviewAnnotationId,
	reviewDigest,
	reviewReceipt,
	reviewScope,
	saveReviewInput,
} from "../../src/domain/review-journal.ts";
import type { ReviewCommit, ReviewDraft, ReviewReceipt } from "../../src/domain/review-journal.ts";
import type { ReviewOwner } from "../../src/domain/review-owner.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { ReviewService } from "../../src/service/review-service.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import { ReferenceProtectionError } from "../../src/storage/reference-protection.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { ReviewJournals } from "../../src/storage/review-journals.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import {
	expectedReview,
	reviewFixture,
	reviewReleaseFailureLocks,
	submitFixture,
} from "../service/review-service-fixtures.ts";
import { allocateReference, referenceOperation, withReferenceStore } from "./retained-reference-fixtures.ts";
import { reviewQueries } from "./review-queries.ts";

function reviewRows(root: StoreRoot) {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"), { readOnly: true });
	return database
		.prepare("SELECT record, draft FROM review_commit ORDER BY revision")
		.all()
		.map(({ record, draft }) => {
			assert.ok(typeof record === "string" && (draft === null || typeof draft === "string"));
			return { record, draft: draft ?? undefined };
		});
}

function interruptInsert(root: StoreRoot): void {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
	database.exec(`CREATE TRIGGER interrupt_review AFTER INSERT ON review_commit
		BEGIN SELECT RAISE(ABORT, 'Interrupted review'); END`);
}

function resumeInserts(root: StoreRoot): void {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
	database.exec("DROP TRIGGER interrupt_review");
}

function lostReceiptService(root: StoreRoot) {
	const replyFailure = new Error("Lost commit reply");
	const readFailure = new Error("Receipt unavailable");
	let committed = false;
	const service = new ReviewService(
		root,
		reviewQueries(root, (queries) => ({
			appendReview: async (...args) => {
				await queries.appendReview(...args);
				committed = true;
				throw replyFailure;
			},
			reviewOperation: (...args) => (committed ? Promise.reject(readFailure) : queries.reviewOperation(...args)),
		})),
	);
	return { service, replyFailure, readFailure };
}

function noop(): void {}

function seedSubmittedHistory(root: StoreRoot, owner: ReviewOwner, draft: ReviewDraft, count: number) {
	const journals = new ReviewJournals(root);
	const scope = reviewScope(root.identity.storageId, owner);
	const { ref, bindingGeneration, userComment } = draft;

	return root.run((admission) => {
		const append = (
			prepare: (revision: number) => Pick<ReviewCommit, "operation" | "payloadDigest" | "submitted">,
			body?: ReviewDraft,
		) =>
			journals.run(owner, admission, async (journal) => {
				const { commit, revision } = journal.head;
				if (commit === undefined) {
					throw new Error("Expected a committed review before seeding history");
				}
				const fields = prepare(revision);
				await journal.append(
					{ schemaVersion: 1, scope, previous: commit, ref, bindingGeneration, ...fields },
					body,
					noop,
					noop,
				);
				return reviewReceipt(fields.operation);
			});

		return Array.from({ length: count }).reduce<Promise<readonly ReviewReceipt[]>>(async (before) => {
			const prior = await before;
			await append((expectedRevision) => {
				const operationId = newOperationId();
				const input = saveReviewInput({
					operationId,
					expectedRevision,
					ref,
					expectedBindingGeneration: bindingGeneration,
					userComment,
				});
				return {
					operation: {
						operationId,
						revision: expectedRevision + 1,
						action: "save",
						digest: reviewDigest({ scope, action: "save", input }),
					},
					payloadDigest: reviewDigest(draft),
				};
			}, draft);
			const receipt = await append((expectedRevision) => {
				const operationId = newOperationId();
				const input = { operationId, expectedRevision };
				const annotationId = reviewAnnotationId(scope, operationId);
				return {
					operation: {
						operationId,
						revision: expectedRevision + 1,
						action: "submit",
						digest: reviewDigest({ scope, action: "submit", input }),
						annotationId,
					},
					submitted: {
						bindingGeneration,
						anchor: { kind: "document" },
						annotation: { id: annotationId, ref, kind: "document", userComment, submittedFrom: "trusted-shell" },
					},
				};
			});
			return [...prior, receipt];
		}, Promise.resolve([]));
	});
}

describe("checked review journal storage", () => {
	it.each([
		{ action: "retry", patch: {} },
		{ action: "replacement", patch: { userComment: "Explicit replacement after interruption" } },
	])("allows a $action after the first save rolls back", async ({ patch }) => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			interruptInsert(root);
			await expect(fixture.service.saveDraft(fixture.save, fixture.admission)).rejects.toBeInstanceOf(StorageIoError);
			expect(reviewRows(root)).toStrictEqual([]);
			await expect(root.locks.probe(root.artefactPaths(fixture.version.ref.artefactId).lock)).resolves.toBe("free");
			await root.close();
			resumeInserts(root);
			const reopened = await StoreRoot.open(root.path);
			try {
				const service = new ReviewService(reopened);
				await expect(service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 0 });
				await expect(service.review({ ref: fixture.version.ref }, fixture.admission)).resolves.toStrictEqual({
					items: [],
				});
				await expect(service.saveDraft({ ...fixture.save, ...patch }, fixture.admission)).resolves.toStrictEqual({
					operationId: fixture.save.operationId,
					revision: 1,
				});
				await expect(service.readDraft(fixture.admission)).resolves.toStrictEqual({
					revision: 1,
					draft: { ...fixture.draft, ...patch },
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it("preserves both failures when a lost commit reply cannot be recovered until restart", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const { service, replyFailure, readFailure } = lostReceiptService(root);
			const [result] = await Promise.allSettled([service.saveDraft(fixture.save, fixture.admission)]);
			assert.equal(result.status, "rejected");
			assert.ok(result.reason instanceof AggregateError);
			expect(result.reason.errors).toStrictEqual([replyFailure, readFailure]);
			await expect(root.locks.probe(root.artefactPaths(fixture.version.ref.artefactId).lock)).resolves.toBe("free");
			await root.close();
			const reopened = await StoreRoot.open(root.path);
			try {
				const resumed = new ReviewService(reopened);
				await expect(resumed.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual({
					operationId: fixture.save.operationId,
					revision: 1,
				});
				await expect(resumed.readDraft(fixture.admission)).resolves.toStrictEqual({
					revision: 1,
					draft: fixture.draft,
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it("returns the actual receipt after an owner-lock release failure", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const ownerLock = join(
				root.paths.locks,
				`review-${reviewScope(root.identity.storageId, fixture.admission.owner)}.lock`,
			);
			await root.close();
			const locks = reviewReleaseFailureLocks(ownerLock);
			const admitted = await StoreRoot.open(root.path, { locks });
			try {
				const service = new ReviewService(admitted);
				await expect(service.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual({
					operationId: fixture.save.operationId,
					revision: 1,
				});
				await expect(locks.probe(ownerLock)).resolves.toBe("free");
				await expect(service.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual({
					operationId: fixture.save.operationId,
					revision: 1,
				});
			} finally {
				await admitted.close();
			}
		});
	});

	it.each([
		{ fault: "an invalid schema", update: "json_set(record, '$.schemaVersion', 2)" },
		{ fault: "a substituted digest", update: "json_set(record, '$.payloadDigest', lower(hex(zeroblob(32))))" },
		{ fault: "an oversized record", update: "record || printf('%*s', 131073, '')" },
	])("rejects reads, writes and replay after reopening a journal with $fault", async ({ update }) => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			await fixture.service.saveDraft(
				{ ...fixture.save, operationId: newOperationId(), expectedRevision: 1 },
				fixture.admission,
			);
			await root.close();
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			database.exec(`UPDATE review_commit SET record = ${update} WHERE revision = 2`);
			const before = reviewRows(root);
			const reopened = await StoreRoot.open(root.path);
			try {
				const service = new ReviewService(reopened);
				await expect(service.readDraft(fixture.admission)).rejects.toBeInstanceOf(StorageRecordError);
				await expect(service.review({ ref: fixture.version.ref }, fixture.admission)).rejects.toBeInstanceOf(
					StorageRecordError,
				);
				await expect(service.saveDraft(fixture.save, fixture.admission)).rejects.toBeInstanceOf(StorageRecordError);
				await expect(
					service.saveDraft({ ...fixture.save, operationId: newOperationId(), expectedRevision: 2 }, fixture.admission),
				).rejects.toBeInstanceOf(StorageRecordError);
				expect(reviewRows(reopened)).toStrictEqual(before);
			} finally {
				await reopened.close();
			}
		});
	});

	it("keeps accepting bounded originals beyond the former aggregate byte ceiling", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const userComment = "\u0001".repeat(16_000);
			const save = { ...fixture.save, userComment };
			const first = await submitFixture({ ...fixture, save });
			const seeded = await seedSubmittedHistory(root, fixture.admission.owner, { ...fixture.draft, userComment }, 88);
			await fixture.service.saveDraft(
				{ ...save, operationId: newOperationId(), expectedRevision: 178 },
				fixture.admission,
			);
			const last = await fixture.service.submit(
				{ operationId: newOperationId(), expectedRevision: 179 },
				fixture.admission,
			);
			const receipts = [first, ...seeded, last];
			const sizes = reviewRows(root).map(({ record }) => Buffer.byteLength(record));
			expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(8_388_608);
			expect(Math.max(...sizes)).toBeLessThanOrEqual(REVIEW_RECORD_MAXIMUM_BYTES);
			const page = await fixture.service.review({ ref: fixture.version.ref, limit: 3 }, fixture.admission);
			expect(page.items).toStrictEqual(
				[89, 88, 87].map((index) => ({
					kind: "annotation",
					value: {
						id: receipts[index]?.annotationId,
						ref: fixture.version.ref,
						kind: "document",
						userComment,
						submittedFrom: "trusted-shell",
					},
					resolution: {
						annotationId: receipts[index]?.annotationId,
						resolvedAgainst: fixture.version.ref,
						status: "not-applicable",
					},
				})),
			);
			expect(page.nextCursor).toStrictEqual(expect.any(String));
			await expect(
				fixture.service.submit({ operationId: first.operationId, expectedRevision: 1 }, fixture.admission),
			).resolves.toStrictEqual(first);
		});
	});

	it("restores a draft after submit rolls back and rejects the uncommitted cursor and receipt", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const before = reviewRows(root);
			const submit = { operationId: newOperationId(), expectedRevision: 1 };
			const attempts: string[] = [];
			const service = new ReviewService(
				root,
				reviewQueries(root, (queries) => ({
					appendReview: (input, requireAuthority) => {
						attempts.push(reviewDigest(decodeReviewCommit(input.next, input.key.scopeId)));
						return queries.appendReview(input, requireAuthority);
					},
				})),
			);
			interruptInsert(root);
			await expect(service.submit(submit, fixture.admission)).rejects.toBeInstanceOf(StorageIoError);
			const [attemptedId] = attempts;
			assert.ok(typeof attemptedId === "string");
			expect(reviewRows(root)).toStrictEqual(before);
			await root.close();
			resumeInserts(root);
			const reopened = await StoreRoot.open(root.path);
			try {
				const resumed = new ReviewService(reopened);
				const draft = await resumed.readDraft(fixture.admission);
				const review = await resumed.review({ ref: fixture.version.ref }, fixture.admission);
				expect({ draft, review }).toStrictEqual({
					draft: { revision: 1, draft: fixture.draft },
					review: { items: [] },
				});
				await expect(
					resumed.submit(submit, { ...fixture.admission, authoriseSubmit: () => false }),
				).rejects.toStrictEqual(new ReviewConflictError("authority"));
				const cursor = JSON.stringify({
					scope: reviewDigest({
						scope: reviewScope(root.identity.storageId, fixture.admission.owner),
						target: { ref: fixture.version.ref },
						limit: 1,
					}),
					next: attemptedId,
					revision: 2,
				});
				await expect(
					resumed.review({ ref: fixture.version.ref, limit: 1, cursor }, fixture.admission),
				).rejects.toBeInstanceOf(InputValidationError);
				const receipt = await resumed.submit(submit, fixture.admission);
				const replay = await resumed.submit(submit, fixture.admission);
				const page = await resumed.review({ ref: fixture.version.ref, limit: 1, cursor }, fixture.admission);
				const bodies = reviewRows(reopened).map((row) => row.draft);
				expect({ replay, page, bodies }).toStrictEqual({
					replay: receipt,
					page: expectedReview(fixture, receipt, fixture.version.ref),
					bodies: [undefined, undefined],
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it("retires superseded private bodies but preserves receipts and immutable submitted originals", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const receipt = await submitFixture(fixture);
			const original = reviewRows(root);
			await fixture.service.saveDraft(
				{
					...fixture.save,
					operationId: newOperationId(),
					expectedRevision: 2,
					userComment: "Remove this private body",
				},
				fixture.admission,
			);
			await fixture.service.saveDraft(
				{
					...fixture.save,
					operationId: newOperationId(),
					expectedRevision: 3,
					userComment: "Discard this private body",
				},
				fixture.admission,
			);
			await fixture.service.discardDraft(
				{
					operationId: newOperationId(),
					expectedRevision: 4,
					ref: fixture.version.ref,
					expectedBindingGeneration: binding.generation,
				},
				fixture.admission,
			);
			const rows = reviewRows(root);
			expect(rows.slice(0, 2)).toStrictEqual(original);
			expect(rows.map(({ draft }) => draft)).toStrictEqual([undefined, undefined, undefined, undefined, undefined]);
			const records = rows.map(({ record }) => record).join("\n");
			expect(records).not.toContain("Remove this private body");
			expect(records).not.toContain("Discard this private body");
			await expect(
				fixture.service.submit({ operationId: receipt.operationId, expectedRevision: 1 }, fixture.admission),
			).resolves.toStrictEqual(receipt);
		});
	});

	it("rolls back a replacement if SQLite cannot retire the old private text", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const first = await fixture.service.saveDraft(fixture.save, fixture.admission);
			const before = reviewRows(root);
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			database.exec(`CREATE TRIGGER interrupt_retirement AFTER UPDATE OF draft ON review_commit
				BEGIN SELECT RAISE(ABORT, 'Interrupted retirement'); END`);
			const update = {
				...fixture.save,
				operationId: newOperationId(),
				expectedRevision: 1,
				userComment: "Live replacement",
			};
			await expect(fixture.service.saveDraft(update, fixture.admission)).rejects.toBeInstanceOf(StorageIoError);
			const draft = await fixture.service.readDraft(fixture.admission);
			expect({ rows: reviewRows(root), draft }).toStrictEqual({
				rows: before,
				draft: { revision: 1, draft: fixture.draft },
			});
			database.exec("DROP TRIGGER interrupt_retirement");
			await expect(fixture.service.saveDraft(update, fixture.admission)).resolves.toStrictEqual({
				operationId: update.operationId,
				revision: 2,
			});
			await expect(fixture.service.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual(first);
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({
				revision: 2,
				draft: { ...fixture.draft, userComment: update.userComment },
			});
		});
	});

	it.each([
		{ fault: "missing", update: "NULL" },
		{ fault: "corrupt", update: "json_set(draft, '$.userComment', 'Uncommitted substitution')" },
	])("rejects reads and submits with a $fault live payload", async ({ update }) => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			database.exec(`UPDATE review_commit SET draft = ${update}`);
			await expect(fixture.service.readDraft(fixture.admission)).rejects.toBeInstanceOf(StorageRecordError);
			await expect(
				fixture.service.submit({ operationId: newOperationId(), expectedRevision: 1 }, fixture.admission),
			).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it("stores immutable origin, selected generation and recoverable receipt together", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const receipt = await submitFixture(fixture);
			const rows = reviewRows(root);
			const scopeId = reviewScope(root.identity.storageId, fixture.admission.owner);
			const saveDigest = reviewDigest({ scope: scopeId, action: "save", input: saveReviewInput(fixture.save) });
			const submitDigest = reviewDigest({
				scope: scopeId,
				action: "submit",
				input: { operationId: receipt.operationId, expectedRevision: 1 },
			});
			const saved = {
				schemaVersion: 1,
				scope: scopeId,
				operation: { operationId: fixture.save.operationId, revision: 1, action: "save", digest: saveDigest },
				ref: fixture.version.ref,
				bindingGeneration: fixture.draft.bindingGeneration,
				payloadDigest: reviewDigest(fixture.draft),
			};
			const submitted = {
				schemaVersion: 1,
				scope: scopeId,
				previous: reviewDigest(saved),
				operation: {
					operationId: receipt.operationId,
					revision: 2,
					action: "submit",
					digest: submitDigest,
					annotationId: receipt.annotationId,
				},
				ref: fixture.version.ref,
				bindingGeneration: fixture.draft.bindingGeneration,
				submitted: {
					bindingGeneration: fixture.draft.bindingGeneration,
					anchor: { kind: "document" },
					annotation: {
						id: receipt.annotationId,
						ref: fixture.version.ref,
						kind: "document",
						userComment: fixture.save.userComment,
						submittedFrom: "trusted-shell",
					},
				},
			};
			expect(rows.map(({ record, draft }) => ({ record: JSON.parse(record) as unknown, draft }))).toStrictEqual([
				{ record: saved, draft: undefined },
				{ record: submitted, draft: undefined },
			]);
			const ledger = await root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect()));
			expect(ledger.records.map((record) => ({ owner: record.owner, target: record.target }))).toStrictEqual([
				{
					owner: { kind: "review-composition", ...fixture.admission.owner },
					target: { kind: "published", ref: fixture.version.ref, libraryBundleId: fixture.version.libraryBundleId },
				},
			]);
		});
	});

	it("rejects a tombstoned exact version before a private draft is visible", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const { ref } = await root.run((scope) =>
				allocateReference(root, referenceOperation(root), scope, { artefactId: fixture.version.ref.artefactId }),
			);
			await root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.tombstoneUnretained(ref)));
			const admission = { ...fixture.admission, validate: () => ({ ...binding, selectedVersion: ref }) };
			await expect(fixture.service.saveDraft({ ...fixture.save, ref }, admission)).rejects.toStrictEqual(
				new ReferenceProtectionError("tombstoned", ref),
			);
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 0 });
		});
	});
});
