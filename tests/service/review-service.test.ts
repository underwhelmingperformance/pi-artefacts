import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodeReviewCommit,
	ReviewConflictError,
	reviewAnnotationId,
	reviewDigest,
	reviewDraft,
	reviewScope,
	saveReviewInput,
} from "../../src/domain/review-journal.ts";
import type { ReviewReceipt, SaveReviewDraftInput } from "../../src/domain/review-journal.ts";
import type { ReviewOwner } from "../../src/domain/review-owner.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { ReviewService } from "../../src/service/review-service.ts";
import type { ReviewAdmission } from "../../src/service/review-service.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { PublishedReferenceMissingError } from "../../src/storage/retained-reference-metadata.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { allocation, binding } from "../domain/storage-model-fixtures.ts";
import { CheckoutProtocol, checkoutSource } from "../storage/binding-checkout-fixtures.ts";
import { removePublication, seedReferenceVersion, withReferenceStore } from "../storage/retained-reference-fixtures.ts";
import { reviewQueries } from "../storage/review-queries.ts";
import {
	expectedReview,
	reviewFixture,
	submitFixture,
	withNonRecursiveReviewStore,
} from "./review-service-fixtures.ts";
import type { ReviewFixture } from "./review-service-fixtures.ts";

const privateOwners: readonly Partial<ReviewOwner>[] = [
	{ sessionId: "other-session" },
	{ bindingId: draftIdentifier("binding", "binding_22222222-2222-4222-8222-222222222222") },
	{ branchId: "sibling-leaf" },
	{ workspaceId: "other-workspace" },
];

function admissionFor(fixture: ReadonlyDeep<ReviewFixture>, patch: Partial<ReviewOwner>): ReviewAdmission {
	const owner = { ...fixture.admission.owner, ...patch };
	return {
		owner,
		eligible: fixture.admission.eligible,
		validate: () => ({
			...binding,
			id: owner.bindingId,
			feedback: { ...binding.feedback, bindingId: owner.bindingId },
			selectedVersion: fixture.version.ref,
		}),
	};
}

function invalidSaveCases(fixture: ReadonlyDeep<ReviewFixture>) {
	return [
		{ ...fixture.save, submittedFrom: "trusted-shell" },
		{ ...fixture.save, userComment: "x".repeat(16_385) },
		Object.defineProperty({ ...fixture.save }, "userComment", {
			get: () => {
				throw new Error("must not run");
			},
			enumerable: true,
		}),
	];
}

const mutations = [
	{
		name: "save",
		execute: (service: ReviewService, fixture: ReadonlyDeep<ReviewFixture>) =>
			service.saveDraft(
				{ ...fixture.save, operationId: newOperationId(), expectedRevision: 1, userComment: "changed" },
				fixture.admission,
			),
	},
	{
		name: "submit",
		execute: (service: ReviewService, fixture: ReadonlyDeep<ReviewFixture>) =>
			service.submit({ operationId: newOperationId(), expectedRevision: 1 }, fixture.admission),
	},
	{
		name: "discard",
		execute: (service: ReviewService, fixture: ReadonlyDeep<ReviewFixture>) =>
			service.discardDraft(
				{
					operationId: newOperationId(),
					expectedRevision: 1,
					ref: fixture.version.ref,
					expectedBindingGeneration: binding.generation,
				},
				fixture.admission,
			),
	},
];

function replayMutation(
	fixture: ReadonlyDeep<ReviewFixture>,
	storageId: string,
	action: "save" | "submit" | "discard",
) {
	const operationId = newOperationId();
	const input = { operationId, expectedRevision: 1 };
	const receipt: ReviewReceipt = {
		operationId,
		revision: 2,
		...(action === "submit"
			? { annotationId: reviewAnnotationId(reviewScope(storageId, fixture.admission.owner), operationId) }
			: {}),
	};
	const userComment = "Changed private comment";
	const draft = action === "save" ? { ...fixture.draft, userComment } : undefined;
	return {
		receipt,
		draftRead: { revision: 2, ...(draft === undefined ? {} : { draft }) },
		execute: (service: ReviewService) => {
			if (action === "submit") {
				return service.submit(input, fixture.admission);
			}
			if (action === "save") {
				return service.saveDraft({ ...fixture.save, ...input, userComment }, fixture.admission);
			}
			return service.discardDraft(
				{ ...input, ref: fixture.version.ref, expectedBindingGeneration: binding.generation },
				fixture.admission,
			);
		},
	};
}

interface ReviewWriteHooks {
	readonly beforeAppend?: () => Promise<void>;
	readonly beforeApproval?: () => void;
	readonly afterCommit?: () => void;
}

function observeWrites(root: StoreRoot, hooks: ReviewWriteHooks) {
	return new ReviewService(
		root,
		reviewQueries(root, (queries) => ({
			appendReview: async (input, requireAuthority) => {
				await hooks.beforeAppend?.();
				const operation = await queries.appendReview(input, () => {
					hooks.beforeApproval?.();
					requireAuthority();
				});
				hooks.afterCommit?.();
				return operation;
			},
		})),
	);
}

const discardFailureCases = [
	{
		phase: "beforeApproval",
		expectedResult: () => ({ status: "rejected", reason: new Error("Discard interrupted") }),
		expectedDraft: (fixture: ReadonlyDeep<ReviewFixture>) => ({
			revision: 3,
			draft: { ...fixture.draft, userComment: "Private replacement" },
		}),
	},
	{
		phase: "afterCommit",
		expectedResult: (receipt: ReadonlyDeep<ReviewReceipt>) => ({ status: "fulfilled", value: receipt }),
		expectedDraft: () => ({ revision: 4 }),
	},
] as const;

const unpublishedActions = [
	{
		name: "read",
		binding,
		execute: (service: ReviewService, admission: ReviewAdmission) => service.review({ ref: allocation.ref }, admission),
	},
	{
		name: "save",
		binding: { ...binding, selectedVersion: allocation.ref },
		execute: (service: ReviewService, admission: ReviewAdmission) =>
			service.saveDraft(
				{
					operationId: newOperationId(),
					expectedRevision: 0,
					ref: allocation.ref,
					expectedBindingGeneration: binding.generation,
					userComment: "Unpublished target",
				},
				admission,
			),
	},
];

const lostReceiptActions = [
	{
		name: "read",
		prepare: () => Promise.resolve(),
		execute: (service: ReviewService, fixture: ReadonlyDeep<ReviewFixture>) =>
			service.review({ ref: fixture.version.ref }, fixture.admission),
		expectedDraft: () => ({ revision: 0 }),
	},
	{
		name: "save",
		prepare: () => Promise.resolve(),
		execute: (service: ReviewService, fixture: ReadonlyDeep<ReviewFixture>) =>
			service.saveDraft(fixture.save, fixture.admission),
		expectedDraft: () => ({ revision: 0 }),
	},
	...mutations.map((mutation) => ({
		...mutation,
		name: mutation.name === "save" ? "update" : mutation.name,
		prepare: (fixture: ReadonlyDeep<ReviewFixture>) => fixture.service.saveDraft(fixture.save, fixture.admission),
		expectedDraft: (fixture: ReadonlyDeep<ReviewFixture>) => ({ revision: 1, draft: fixture.draft }),
	})),
];

function reviewHistorySave(fixture: ReadonlyDeep<ReviewFixture>, expectedRevision: number): SaveReviewDraftInput {
	return {
		...fixture.save,
		operationId: newOperationId(),
		expectedRevision,
		userComment: `${expectedRevision}: ${"🦊".repeat(8100)}`,
	};
}

async function seedReviewSaveHistory(
	root: StoreRoot,
	fixture: ReadonlyDeep<ReviewFixture>,
	throughRevision: number,
): Promise<void> {
	const scope = reviewScope(root.identity.storageId, fixture.admission.owner);
	const key = { kind: "draft-review", scopeId: scope } as const;
	await root.run(async (admission) => {
		const queries = root.publications(admission);
		const first = await queries.reviewHead(key);
		assert.ok(first.revision === 1 && first.commit !== undefined);
		await Array.from({ length: throughRevision - first.revision }).reduce(async (before, _, index) => {
			const previous = await before;
			const expectedRevision = first.revision + index;
			const input = saveReviewInput(reviewHistorySave(fixture, expectedRevision));
			const draft = reviewDraft({
				ref: input.ref,
				bindingGeneration: input.expectedBindingGeneration,
				userComment: input.userComment,
			});
			const revision = expectedRevision + 1;
			const saved = decodeReviewCommit(
				{
					schemaVersion: 1,
					scope,
					previous,
					operation: {
						operationId: input.operationId,
						revision,
						action: "save",
						digest: reviewDigest({ scope, action: "save", input }),
					},
					ref: draft.ref,
					bindingGeneration: draft.bindingGeneration,
					payloadDigest: reviewDigest(draft),
				},
				scope,
			);
			await queries.appendReview({ key, next: saved, draft }, () => {});
			return reviewDigest(saved);
		}, Promise.resolve(first.commit));
	});
}

describe("private whole-document review service", () => {
	it("continues beyond 256 edits and replays the oldest receipt after submit and discard", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const original = await fixture.service.saveDraft(fixture.save, fixture.admission);
			const seededRevision = 255;
			await seedReviewSaveHistory(root, fixture, seededRevision);
			const seededDraft = await fixture.service.readDraft(fixture.admission);
			await Array.from({ length: 260 - seededRevision }, (_, index) => index + seededRevision).reduce(
				async (before, revision) => {
					await before;
					await fixture.service.saveDraft(reviewHistorySave(fixture, revision), fixture.admission);
				},
				Promise.resolve(),
			);
			const submitted = await fixture.service.submit(
				{ operationId: newOperationId(), expectedRevision: 260 },
				fixture.admission,
			);
			await fixture.service.saveDraft(
				{ ...fixture.save, operationId: newOperationId(), expectedRevision: 261 },
				fixture.admission,
			);
			await fixture.service.discardDraft(
				{
					operationId: newOperationId(),
					expectedRevision: 262,
					ref: fixture.version.ref,
					expectedBindingGeneration: binding.generation,
				},
				fixture.admission,
			);
			const reopened = new ReviewService(root);
			await expect(reopened.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual(original);
			await expect(
				reopened.saveDraft({ ...fixture.save, userComment: "changed retry" }, fixture.admission),
			).rejects.toStrictEqual(new ReviewConflictError("operation"));
			expect({ seededDraft, discardedDraft: await reopened.readDraft(fixture.admission) }).toStrictEqual({
				seededDraft: {
					revision: seededRevision,
					draft: {
						ref: fixture.version.ref,
						bindingGeneration: fixture.save.expectedBindingGeneration,
						userComment: `${seededRevision - 1}: ${"🦊".repeat(8100)}`,
					},
				},
				discardedDraft: { revision: 263 },
			});
			const page = await reopened.review({ ref: fixture.version.ref, limit: 1 }, fixture.admission);
			expect(page).toStrictEqual({
				items: [
					{
						kind: "annotation",
						value: {
							id: submitted.annotationId,
							ref: fixture.version.ref,
							kind: "document",
							userComment: `259: ${"🦊".repeat(8100)}`,
							submittedFrom: "trusted-shell",
						},
						resolution: {
							annotationId: submitted.annotationId,
							resolvedAgainst: fixture.version.ref,
							status: "not-applicable",
						},
					},
				],
			});
			const ledger = await root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect()));
			expect(ledger.records).toHaveLength(1);
		});
	});

	it("pages immutable submitted originals with scope-bound snapshot cursors", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const receipts: ReviewReceipt[] = [];
			await Array.from({ length: 5 }, (_, index) => index).reduce(async (before, index) => {
				await before;
				await fixture.service.saveDraft(
					{
						...fixture.save,
						operationId: newOperationId(),
						expectedRevision: index * 2,
						userComment: `Original ${index}`,
					},
					fixture.admission,
				);
				receipts.push(
					await fixture.service.submit(
						{ operationId: newOperationId(), expectedRevision: index * 2 + 1 },
						fixture.admission,
					),
				);
			}, Promise.resolve());
			const first = await fixture.service.review({ ref: fixture.version.ref, limit: 2 }, fixture.admission);
			expect(first.nextCursor).toStrictEqual(expect.any(String));
			await fixture.service.saveDraft(
				{ ...fixture.save, operationId: newOperationId(), expectedRevision: 10 },
				fixture.admission,
			);
			await fixture.service.submit({ operationId: newOperationId(), expectedRevision: 11 }, fixture.admission);
			const second = await fixture.service.review(
				{ ref: fixture.version.ref, limit: 2, cursor: first.nextCursor },
				fixture.admission,
			);
			const third = await fixture.service.review(
				{ ref: fixture.version.ref, limit: 2, cursor: second.nextCursor },
				fixture.admission,
			);
			const expected = [4, 3, 2, 1, 0].map((index) => ({
				kind: "annotation",
				value: {
					id: receipts[index]?.annotationId,
					ref: fixture.version.ref,
					kind: "document",
					userComment: `Original ${index}`,
					submittedFrom: "trusted-shell",
				},
				resolution: {
					annotationId: receipts[index]?.annotationId,
					resolvedAgainst: fixture.version.ref,
					status: "not-applicable",
				},
			}));
			expect([...first.items, ...second.items, ...third.items]).toStrictEqual(expected);
			expect(third.nextCursor).toBeUndefined();
			await expect(
				fixture.service.review(
					{ ref: fixture.version.ref, limit: 2, cursor: first.nextCursor },
					admissionFor(fixture, { branchId: "other" }),
				),
			).rejects.toBeInstanceOf(InputValidationError);
		});
	});

	it.each(unpublishedActions)("rejects $name of an unpublished artefact without recursive locking", async (action) => {
		await withNonRecursiveReviewStore(async (root) => {
			const paths = root.artefactPaths(allocation.ref.artefactId);
			await mkdir(paths.directory, { mode: 0o700 });
			await mkdir(paths.versions, { mode: 0o700 });
			const service = new ReviewService(root);
			const admission = {
				owner: { sessionId: "session", workspaceId: "workspace", branchId: "concrete-leaf", bindingId: binding.id },
				eligible: () => true,
				validate: () => action.binding,
			};
			const inspect = () => root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect()));
			const before = await inspect();
			await expect(action.execute(service, admission)).rejects.toStrictEqual(
				new PublishedReferenceMissingError(allocation.ref),
			);
			await expect(service.readDraft(admission)).resolves.toStrictEqual({ revision: 0 });
			await expect(inspect()).resolves.toStrictEqual(before);
		});
	});

	it.each(lostReceiptActions)(
		"rejects $name when an installed version has lost its publication receipt without recursive locking",
		async (action) => {
			await withNonRecursiveReviewStore(async (root) => {
				const fixture = await reviewFixture(root);
				await action.prepare(fixture);
				const inspect = () => root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect()));
				const before = await inspect();
				removePublication(root, fixture.version.ref);
				await expect(action.execute(fixture.service, fixture)).rejects.toStrictEqual(
					new StorageRecordError(
						"published reference",
						new InputValidationError("Installed version has no publication reservation"),
					),
				);
				await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual(
					action.expectedDraft(fixture),
				);
				await expect(inspect()).resolves.toStrictEqual(before);
			});
		},
	);

	it("persists private drafts and excludes them from submitted-only reads", async () => {
		await withReferenceStore(async (root) => {
			const { service, admission, save, draft, version } = await reviewFixture(root);
			await expect(service.readDraft(admission)).resolves.toStrictEqual({ revision: 0 });
			await expect(service.saveDraft(save, admission)).resolves.toStrictEqual({
				operationId: save.operationId,
				revision: 1,
			});
			await expect(service.readDraft(admission)).resolves.toStrictEqual({ revision: 1, draft });
			await expect(service.review({ ref: version.ref }, admission)).resolves.toStrictEqual({ items: [] });
		});
	});

	it("composes per exact version and requires an explicit current-generation save after returning", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const next = await seedReferenceVersion(root, "next");
			const publishedPaths = [fixture.version.ref, next.version.ref].map((ref) =>
				join(root.versionPath(ref), "files", "index.html"),
			);
			const publishedBytes = await Promise.all(publishedPaths.map((path) => readFile(path)));
			const nextGeneration = draftIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222");
			fixture.navigate({ ...binding, selectedVersion: next.version.ref, generation: nextGeneration });
			const beforeNextSave = await fixture.service.readDraft(fixture.admission);
			const nextSave = {
				...fixture.save,
				operationId: newOperationId(),
				expectedRevision: 1,
				ref: next.version.ref,
				expectedBindingGeneration: nextGeneration,
				userComment: "Only version B",
			};
			const nextReceipt = await fixture.service.saveDraft(nextSave, fixture.admission);
			const nextDraft = { ref: next.version.ref, bindingGeneration: nextGeneration, userComment: nextSave.userComment };
			const afterNextSave = await fixture.service.readDraft(fixture.admission);
			const returnedGeneration = draftIdentifier("generation", "generation_33333333-3333-4333-8333-333333333333");
			fixture.navigate({ ...binding, selectedVersion: fixture.version.ref, generation: returnedGeneration });
			const afterReturn = await fixture.service.readDraft(fixture.admission);
			const staleOperations = [
				fixture.service.submit({ operationId: newOperationId(), expectedRevision: 2 }, fixture.admission),
				fixture.service.saveDraft(
					{ ...fixture.save, operationId: newOperationId(), expectedRevision: 2 },
					fixture.admission,
				),
			];
			await expect(Promise.allSettled(staleOperations)).resolves.toStrictEqual([
				{ status: "rejected", reason: new ReviewConflictError("authority") },
				{ status: "rejected", reason: new ReviewConflictError("authority") },
			]);
			expect({
				beforeNextSave,
				nextReceipt,
				afterNextSave,
				afterReturn,
				afterRejectedSubmit: await fixture.service.readDraft(fixture.admission),
			}).toStrictEqual({
				beforeNextSave: { revision: 1 },
				nextReceipt: { operationId: nextSave.operationId, revision: 2 },
				afterNextSave: { revision: 2, draft: nextDraft },
				afterReturn: { revision: 2, draft: fixture.draft },
				afterRejectedSubmit: { revision: 2, draft: fixture.draft },
			});
			const refresh = {
				...fixture.save,
				operationId: newOperationId(),
				expectedRevision: 2,
				expectedBindingGeneration: returnedGeneration,
			};
			await fixture.service.saveDraft(refresh, fixture.admission);
			const receipt = await fixture.service.submit(
				{ operationId: newOperationId(), expectedRevision: 3 },
				fixture.admission,
			);
			expect({
				draft: await fixture.service.readDraft(fixture.admission),
				review: await fixture.service.review({ ref: fixture.version.ref }, fixture.admission),
			}).toStrictEqual({
				draft: { revision: 4 },
				review: expectedReview(fixture, receipt, fixture.version.ref),
			});
			fixture.navigate({ ...binding, selectedVersion: next.version.ref, generation: nextGeneration });
			expect({
				draft: await fixture.service.readDraft(fixture.admission),
				review: await fixture.service.review({ ref: next.version.ref }, fixture.admission),
			}).toStrictEqual({
				draft: { revision: 4, draft: nextDraft },
				review: expectedReview(fixture, receipt, next.version.ref),
			});
			await expect(Promise.all(publishedPaths.map((path) => readFile(path)))).resolves.toStrictEqual(publishedBytes);
		});
	});

	it("discards only the exact selected draft with CAS and preserves retry identity after restart", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const next = await seedReferenceVersion(root, "next");
			fixture.navigate({ ...binding, selectedVersion: next.version.ref });
			await fixture.service.saveDraft(
				{
					...fixture.save,
					operationId: newOperationId(),
					expectedRevision: 1,
					ref: next.version.ref,
					userComment: "Keep B",
				},
				fixture.admission,
			);
			const generation = draftIdentifier("generation", "generation_33333333-3333-4333-8333-333333333333");
			fixture.navigate({ ...binding, selectedVersion: fixture.version.ref, generation });
			const discard = {
				operationId: newOperationId(),
				expectedRevision: 2,
				ref: fixture.version.ref,
				expectedBindingGeneration: generation,
			};
			await expect(
				Promise.allSettled([
					fixture.service.discardDraft({ ...discard, expectedRevision: 1 }, fixture.admission),
					fixture.service.discardDraft({ ...discard, ref: next.version.ref }, fixture.admission),
					fixture.service.discardDraft(
						{ ...discard, expectedBindingGeneration: binding.generation },
						fixture.admission,
					),
				]),
			).resolves.toStrictEqual([
				{ status: "rejected", reason: new ReviewConflictError("revision") },
				{ status: "rejected", reason: new ReviewConflictError("authority") },
				{ status: "rejected", reason: new ReviewConflictError("authority") },
			]);
			const receipt = { operationId: discard.operationId, revision: 3 };
			const inspect = () => root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect()));
			const retained = await inspect();
			expect({
				receipt: await fixture.service.discardDraft(discard, fixture.admission),
				retained: await inspect(),
				draft: await fixture.service.readDraft(fixture.admission),
			}).toStrictEqual({ receipt, retained, draft: { revision: 3 } });
			await expect(
				fixture.service.discardDraft(
					{ ...discard, operationId: newOperationId(), expectedRevision: 3 },
					fixture.admission,
				),
			).rejects.toStrictEqual(new ReviewConflictError("draft"));
			await fixture.service.saveDraft(
				{
					...fixture.save,
					operationId: newOperationId(),
					expectedRevision: 3,
					expectedBindingGeneration: generation,
					userComment: "New A",
				},
				fixture.admission,
			);
			await expect(
				Promise.allSettled([
					fixture.service.discardDraft({ ...discard, expectedRevision: 4 }, fixture.admission),
					fixture.service.saveDraft({ ...fixture.save, operationId: discard.operationId }, fixture.admission),
					fixture.service.saveDraft(fixture.save, fixture.admission),
				]),
			).resolves.toStrictEqual([
				{ status: "rejected", reason: new ReviewConflictError("operation") },
				{ status: "rejected", reason: new ReviewConflictError("operation") },
				{ status: "fulfilled", value: { operationId: fixture.save.operationId, revision: 1 } },
			]);
			await root.close();
			const restarted = await StoreRoot.open(root.path);
			try {
				const service = new ReviewService(restarted);
				const replayed = await service.discardDraft(discard, fixture.admission);
				const returned = await service.readDraft(fixture.admission);
				fixture.navigate({ ...binding, selectedVersion: next.version.ref });
				expect({
					replayed,
					returned,
					next: await service.readDraft(fixture.admission),
					submitted: await service.review({ ref: next.version.ref }, fixture.admission),
				}).toStrictEqual({
					replayed: receipt,
					returned: { revision: 4, draft: { ...fixture.draft, bindingGeneration: generation, userComment: "New A" } },
					next: { revision: 4, draft: { ...fixture.draft, ref: next.version.ref, userComment: "Keep B" } },
					submitted: { items: [] },
				});
			} finally {
				await restarted.close();
			}
		});
	});

	it("explicitly submits immutable originals and resolves exact target versions", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const receipt = await submitFixture(fixture);
			const original = await fixture.service.review(
				{ expectedBindingGeneration: binding.generation },
				fixture.admission,
			);
			expect(original).toStrictEqual(expectedReview(fixture, receipt, fixture.version.ref, true));
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 2 });
			const next = await seedReferenceVersion(root, "next");
			await expect(fixture.service.review({ ref: next.version.ref }, fixture.admission)).resolves.toStrictEqual(
				expectedReview(fixture, receipt, next.version.ref),
			);
			await expect(fixture.service.review({ ref: fixture.version.ref }, fixture.admission)).resolves.toStrictEqual(
				expectedReview(fixture, receipt, fixture.version.ref),
			);
		});
	});

	it("replays both save and submit receipts after later edits and restart", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const receipt = await submitFixture(fixture);
			const submit = { operationId: receipt.operationId, expectedRevision: 1 };
			await expect(fixture.service.submit(submit, fixture.admission)).resolves.toStrictEqual(receipt);
			await expect(fixture.service.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual({
				operationId: fixture.save.operationId,
				revision: 1,
			});
			await root.close();
			const restarted = await StoreRoot.open(root.path);
			try {
				await expect(new ReviewService(restarted).submit(submit, fixture.admission)).resolves.toStrictEqual(receipt);
			} finally {
				await restarted.close();
			}
		});
	});

	it.each(["save", "submit", "discard"] as const)(
		"rejects %s replay when current owner membership expires during committed lookup",
		async (action) => {
			await withReferenceStore(async (root) => {
				const fixture = await reviewFixture(root);
				await fixture.service.saveDraft(fixture.save, fixture.admission);
				const mutation = replayMutation(fixture, root.identity.storageId, action);
				await expect(mutation.execute(fixture.service)).resolves.toStrictEqual(mutation.receipt);
				const key = {
					kind: "draft-review",
					scopeId: reviewScope(root.identity.storageId, fixture.admission.owner),
				} as const;
				const inspect = async () => ({
					head: await root.run((scope) => root.publications(scope).reviewHead(key)),
					draft: await fixture.service.readDraft(fixture.admission),
					review: await fixture.service.review({ ref: fixture.version.ref }, fixture.admission),
					retained: await root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect())),
				});
				const before = await inspect();
				const reading = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const service = new ReviewService(
					root,
					reviewQueries(root, (queries) => ({
						reviewOperation: async (...args) => {
							const operation = await queries.reviewOperation(...args);
							reading.resolve();
							await release.promise;
							return operation;
						},
					})),
				);
				const outcome = Promise.allSettled([mutation.execute(service)]);
				await reading.promise;
				fixture.navigate();
				release.resolve();
				await expect(outcome).resolves.toStrictEqual([
					{ status: "rejected", reason: new ReviewConflictError("authority") },
				]);
				fixture.navigate({ ...binding, selectedVersion: fixture.version.ref });
				await expect(inspect()).resolves.toStrictEqual(before);
			});
		},
	);

	it.each(["save", "submit", "discard"] as const)(
		"replays admitted %s across a later generation without renewing submit approval",
		async (action) => {
			await withReferenceStore(async (root) => {
				const fixture = await reviewFixture(root);
				let approved = true;
				const mutation = replayMutation(
					{ ...fixture, admission: { ...fixture.admission, authoriseSubmit: () => approved } },
					root.identity.storageId,
					action,
				);
				await fixture.service.saveDraft(fixture.save, fixture.admission);
				await expect(mutation.execute(fixture.service)).resolves.toStrictEqual(mutation.receipt);
				const next = await seedReferenceVersion(root, "next");
				fixture.navigate({
					...binding,
					selectedVersion: next.version.ref,
					generation: draftIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222"),
				});
				approved = false;
				await expect(mutation.execute(new ReviewService(root))).resolves.toStrictEqual(mutation.receipt);
				await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 2 });
			});
		},
	);

	it.each(["save", "submit", "discard"] as const)(
		"recovers the exact %s receipt when membership expires after commit and the reply is lost",
		async (action) => {
			await withReferenceStore(async (root) => {
				const fixture = await reviewFixture(root);
				await fixture.service.saveDraft(fixture.save, fixture.admission);
				const mutation = replayMutation(fixture, root.identity.storageId, action);
				const service = observeWrites(root, {
					afterCommit: () => {
						fixture.navigate();
						throw new Error("Lost commit reply");
					},
				});
				await expect(mutation.execute(service)).resolves.toStrictEqual(mutation.receipt);
				fixture.navigate({ ...binding, selectedVersion: fixture.version.ref });
				await expect(mutation.execute(fixture.service)).resolves.toStrictEqual(mutation.receipt);
				await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual(mutation.draftRead);
			});
		},
	);

	it.each(privateOwners)("isolates owner $sessionId $bindingId $branchId $workspaceId", async (patch) => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const other = admissionFor(fixture, patch);
			await expect(fixture.service.readDraft(other)).resolves.toStrictEqual({ revision: 0 });
			await expect(
				fixture.service.discardDraft(
					{
						operationId: newOperationId(),
						expectedRevision: 0,
						ref: fixture.version.ref,
						expectedBindingGeneration: binding.generation,
					},
					other,
				),
			).rejects.toStrictEqual(new ReviewConflictError("draft"));
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({
				revision: 1,
				draft: fixture.draft,
			});
			await fixture.service.submit({ operationId: newOperationId(), expectedRevision: 1 }, fixture.admission);
			await expect(fixture.service.review({ ref: fixture.version.ref }, other)).resolves.toStrictEqual({ items: [] });
		});
	});

	it("rejects a review after checkout commits before the session observes the new binding", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const { sessionId, anchorEntryId } = source.input.origin;
			const admission: ReviewAdmission = {
				owner: {
					sessionId,
					branchId: anchorEntryId,
					workspaceId: source.input.workspaceId,
					bindingId: source.binding.id,
				},
				validate: () => source.binding,
				eligible: (candidate) => gate.eligible(candidate),
			};
			const save = {
				operationId: newOperationId(),
				expectedRevision: 0,
				ref: source.second.version.ref,
				expectedBindingGeneration: source.binding.generation,
				userComment: "Private comment",
			};
			const service = new ReviewService(root);
			await root.run((scope) => new BindingCheckouts(root, gate).checkout(source.input, scope));
			await expect(service.saveDraft(save, admission)).rejects.toStrictEqual(new ReviewConflictError("binding"));
			gate.anchor = "sibling-leaf";
			await expect(service.saveDraft(save, admission)).resolves.toStrictEqual({
				operationId: save.operationId,
				revision: 1,
			});
		});
	});

	it("serialises competing saves with independent review CAS without losing the winner", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const staged = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const first = observeWrites(root, {
				beforeAppend: () => {
					staged.resolve();
					return release.promise;
				},
			}).saveDraft(fixture.save, fixture.admission);
			await staged.promise;
			const second = fixture.service.saveDraft(
				{ ...fixture.save, operationId: newOperationId(), userComment: "competitor" },
				fixture.admission,
			);
			const outcomes = Promise.allSettled([first, second]);
			release.resolve();
			await expect(outcomes).resolves.toStrictEqual([
				{ status: "fulfilled", value: { operationId: fixture.save.operationId, revision: 1 } },
				{ status: "rejected", reason: new ReviewConflictError("revision") },
			]);
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({
				revision: 1,
				draft: fixture.draft,
			});
			await expect(
				fixture.service.saveDraft({ ...fixture.save, userComment: "substitution" }, fixture.admission),
			).rejects.toStrictEqual(new ReviewConflictError("operation"));
		});
	});

	it("updates a saved draft under review CAS without changing the published content", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const update = {
				...fixture.save,
				operationId: newOperationId(),
				expectedRevision: 1,
				userComment: "Revised comment",
			};
			await expect(fixture.service.saveDraft(update, fixture.admission)).resolves.toStrictEqual({
				operationId: update.operationId,
				revision: 2,
			});
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({
				revision: 2,
				draft: { ...fixture.draft, userComment: update.userComment },
			});
			await expect(
				fixture.service.submit({ operationId: newOperationId(), expectedRevision: 1 }, fixture.admission),
			).rejects.toStrictEqual(new ReviewConflictError("revision"));
		});
	});

	it("does not submit or expose another version's draft after checkout", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const next = await seedReferenceVersion(root, "next");
			fixture.navigate({ ...binding, selectedVersion: next.version.ref });
			await expect(
				fixture.service.submit({ operationId: newOperationId(), expectedRevision: 1 }, fixture.admission),
			).rejects.toStrictEqual(new ReviewConflictError("draft"));
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 1 });
			fixture.navigate({ ...binding, selectedVersion: fixture.version.ref });
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({
				revision: 1,
				draft: fixture.draft,
			});
		});
	});

	it("requires a separate trusted submit capability and rechecks it at the commit boundary", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			let approved = true;
			const service = observeWrites(root, {
				beforeApproval: () => {
					approved = false;
				},
			});
			await expect(
				service.submit(
					{ operationId: newOperationId(), expectedRevision: 1 },
					{ ...fixture.admission, authoriseSubmit: () => approved },
				),
			).rejects.toStrictEqual(new ReviewConflictError("authority"));
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({
				revision: 1,
				draft: fixture.draft,
			});
		});
	});

	it.each(mutations)("revalidates $name before the SQLite transaction commits", async ({ execute }) => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const racing = observeWrites(root, {
				beforeApproval: () => {
					fixture.navigate();
				},
			});
			await expect(execute(racing, fixture)).rejects.toStrictEqual(new ReviewConflictError("authority"));
			fixture.navigate({ ...binding, selectedVersion: fixture.version.ref });
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({
				revision: 1,
				draft: fixture.draft,
			});
		});
	});

	it.each(["draft", "submissions", "save replay"] as const)(
		"withholds %s when cancellation arrives during the read",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const fixture = await reviewFixture(root);
				await submitFixture(fixture);
				await fixture.service.saveDraft(
					{ ...fixture.save, operationId: newOperationId(), expectedRevision: 2 },
					fixture.admission,
				);
				const controller = new AbortController();
				const cancelled = new Error("Review closed during read");
				const cancel = <Value>(pending: Promise<Value>) => {
					controller.abort(cancelled);
					return pending;
				};
				const service = new ReviewService(
					root,
					reviewQueries(root, (queries) => ({
						reviewOperation: (...args) => cancel(queries.reviewOperation(...args)),
						reviewDraft: (...args) => cancel(queries.reviewDraft(...args)),
						reviewSubmissions: (...args) => cancel(queries.reviewSubmissions(...args)),
					})),
				);
				const { signal } = controller;
				const read = {
					"save replay": () => service.saveDraft(fixture.save, fixture.admission, { signal }),
					draft: () => service.readDraft(fixture.admission, { signal }),
					submissions: () => service.review({ ref: fixture.version.ref }, fixture.admission, { signal }),
				};
				await expect(read[kind]()).rejects.toBe(cancelled);
			});
		},
	);

	it("rejects a selected-draft read when checkout races its asynchronous payload read", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const next = await seedReferenceVersion(root, "next");
			const service = new ReviewService(
				root,
				reviewQueries(root, (queries) => ({
					reviewDraft: async (...args) => {
						const draft = await queries.reviewDraft(...args);
						fixture.navigate({ ...binding, selectedVersion: next.version.ref });
						return draft;
					},
				})),
			);
			await expect(service.readDraft(fixture.admission)).rejects.toStrictEqual(new ReviewConflictError("authority"));
			fixture.navigate({ ...binding, selectedVersion: fixture.version.ref });
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({
				revision: 1,
				draft: fixture.draft,
			});
		});
	});

	it("drains pending review writes before releasing the runtime and owner locks", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.readDraft(fixture.admission);
			const staged = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const service = observeWrites(root, {
				beforeAppend: () => {
					staged.resolve();
					return release.promise;
				},
			});
			const pending = service.saveDraft(fixture.save, fixture.admission);
			await staged.promise;
			const closing = root.close();
			const locks = [
				join(root.paths.locks, `review-${reviewScope(root.identity.storageId, fixture.admission.owner)}.lock`),
				root.artefactPaths(fixture.version.ref.artefactId).lock,
				join(root.paths.locks, "operations.lock"),
			];
			const probe = () => Promise.all(locks.map((path) => root.locks.probe(path)));
			const staging = await probe();
			release.resolve();
			await expect(pending).resolves.toStrictEqual({ operationId: fixture.save.operationId, revision: 1 });
			await closing;
			expect({ staging, closed: await probe() }).toStrictEqual({
				staging: ["held", "held", "held"],
				closed: ["free", "free", "free"],
			});
			const reopened = await StoreRoot.open(root.path);
			try {
				await expect(new ReviewService(reopened).readDraft(fixture.admission)).resolves.toStrictEqual({
					revision: 1,
					draft: fixture.draft,
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it("rejects selected-version read if admission changes during resolution", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await submitFixture(fixture);
			let current: ReturnType<ReviewAdmission["validate"]> = { ...binding, selectedVersion: fixture.version.ref };
			const validate = () => {
				const result = current;
				current = undefined;
				return result;
			};
			await expect(
				fixture.service.review({ expectedBindingGeneration: binding.generation }, { ...fixture.admission, validate }),
			).rejects.toStrictEqual(new ReviewConflictError("authority"));
		});
	});

	it("rolls back a cancelled save before commit and releases the kernel locks", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const controller = new AbortController();
			const cancelled = new Error("Save cancelled");
			const service = observeWrites(root, {
				beforeApproval: () => {
					controller.abort(cancelled);
				},
			});
			await expect(service.saveDraft(fixture.save, fixture.admission, { signal: controller.signal })).rejects.toBe(
				cancelled,
			);
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 0 });
			await expect(root.locks.probe(root.artefactPaths(fixture.version.ref.artefactId).lock)).resolves.toBe("free");
		});
	});

	it("returns the committed submit receipt after cancellation and a lost reply", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const controller = new AbortController();
			const service = observeWrites(root, {
				afterCommit: () => {
					controller.abort();
					throw new Error("Lost commit reply");
				},
			});
			const input = { operationId: newOperationId(), expectedRevision: 1 };
			const receipt = await service.submit(input, fixture.admission, { signal: controller.signal });
			await expect(fixture.service.submit(input, fixture.admission)).resolves.toStrictEqual(receipt);
			await expect(fixture.service.review({ ref: fixture.version.ref }, fixture.admission)).resolves.toStrictEqual(
				expectedReview(fixture, receipt, fixture.version.ref),
			);
		});
	});

	it.each(discardFailureCases)(
		"keeps discard atomic on failure and cancellation at $phase",
		async ({ phase, expectedResult, expectedDraft }) => {
			await withReferenceStore(async (root) => {
				const fixture = await reviewFixture(root);
				const submitted = await submitFixture(fixture);
				const save = {
					...fixture.save,
					operationId: newOperationId(),
					expectedRevision: 2,
					userComment: "Private replacement",
				};
				await fixture.service.saveDraft(save, fixture.admission);
				const controller = new AbortController();
				const discard = {
					operationId: newOperationId(),
					expectedRevision: 3,
					ref: fixture.version.ref,
					expectedBindingGeneration: binding.generation,
				};
				const service = observeWrites(root, {
					[phase]: () => {
						controller.abort();
						throw new Error("Discard interrupted");
					},
				});
				const receipt = { operationId: discard.operationId, revision: 4 };
				const outcomes = await Promise.allSettled([
					service.discardDraft(discard, fixture.admission, { signal: controller.signal }),
				]);
				expect(outcomes).toStrictEqual([expectedResult(receipt)]);
				await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual(expectedDraft(fixture));
				await expect(fixture.service.discardDraft(discard, fixture.admission)).resolves.toStrictEqual(receipt);
				await expect(fixture.service.review({ ref: fixture.version.ref }, fixture.admission)).resolves.toStrictEqual(
					expectedReview(fixture, submitted, fixture.version.ref),
				);
			});
		},
	);

	it("retains conservatively before failed commit and reconciles stable retention on retry", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const failure = new Error("Review commit failed");
			const failing = observeWrites(root, {
				beforeApproval: () => {
					throw failure;
				},
			});
			await expect(failing.saveDraft(fixture.save, fixture.admission)).rejects.toBe(failure);
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 0 });
			const inspect = () => root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect()));
			const before = await inspect();
			expect(before.records).toHaveLength(1);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			await expect(inspect()).resolves.toStrictEqual(before);
		});
	});

	it("rejects extra fields, accessors and oversized input before IO", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const results = await Promise.allSettled(
				invalidSaveCases(fixture).map((input) => fixture.service.saveDraft(input, fixture.admission)),
			);
			expect(results).toStrictEqual([
				{ status: "rejected", reason: new InputValidationError("Unexpected or missing input fields.") },
				{ status: "rejected", reason: new InputValidationError("Expected a bounded non-empty review comment") },
				{ status: "rejected", reason: new InputValidationError("Expected enumerable string-keyed data fields.") },
			]);
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 0 });
		});
	});
});
