import assert from "node:assert/strict";
import { chmod, mkdir, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import pMap from "p-map";
import { describe, expect, it } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { VersionRef } from "../../src/api/types.ts";
import type { DraftTarget, ExactReviewDraftKey } from "../../src/domain/exact-review-draft.ts";
import type { FeedbackRecord } from "../../src/domain/feedback.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ReviewConflictError, reviewAnnotationId, reviewDigest } from "../../src/domain/review-journal.ts";
import type { ReviewCommit } from "../../src/domain/review-journal.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import type { FeedbackObservation } from "../../src/service/annotation-feedback.ts";
import {
	DocumentAnnotations,
	DocumentAnnotationCursorError,
	DocumentAnnotationSubmissionUnverifiedError,
} from "../../src/service/document-annotations.ts";
import type {
	AnnotationBindingAuthority,
	DocumentAnnotationPage,
	EarlierAnnotation,
} from "../../src/service/document-annotations.ts";
import { ExactReviewDrafts } from "../../src/storage/exact-review-drafts.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider, LockScope } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { ReviewJournals } from "../../src/storage/review-journals.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { allocation, binding } from "../domain/storage-model-fixtures.ts";
import { observePublications } from "../storage/publication-evidence.ts";
import { publicationInput, PublicationProtocol } from "../storage/publication-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "../storage/retained-reference-fixtures.ts";
import { reviewRecords, reviewQueries } from "../storage/review-queries.ts";

function requireCurrent(): void {}

function observeMovedConversation(recheck: () => void) {
	return (): Promise<FeedbackObservation> => Promise.resolve({ kind: "moved", recheck });
}

function observeMissingFeedback(): Promise<FeedbackObservation> {
	return Promise.resolve({
		kind: "absent",
		recheck: requireCurrent,
		send: (validate) => {
			validate();
		},
	});
}

async function reviewLocks(root: StoreRoot) {
	const locks = await readdir(root.paths.locks);
	return locks.filter((entry) => entry.startsWith("review-"));
}

function afterOperation(root: StoreRoot, observe: () => Promise<void>) {
	return new ReviewJournals(
		root,
		reviewQueries(root, (store) => ({
			reviewOperation: async (...args) => {
				const receipt = await store.reviewOperation(...args);
				await observe();
				return receipt;
			},
		})),
	);
}

function lostReceiptJournal(root: StoreRoot) {
	const lost = new Error("Lost commit reply");
	const unavailable = new Error("Receipt unavailable");
	let committed = false;
	const journal = new ReviewJournals(
		root,
		reviewQueries(root, (store) => ({
			appendReview: async (...args) => {
				await store.appendReview(...args);
				committed = true;
				throw lost;
			},
			reviewOperation: (...args) => (committed ? Promise.reject(unavailable) : store.reviewOperation(...args)),
		})),
	);
	return { journal, lost, unavailable };
}

function beforeApproval(root: StoreRoot, observe: () => void) {
	return new ReviewJournals(
		root,
		reviewQueries(root, (store) => ({
			appendReview: (change, approve) =>
				store.appendReview(change, () => {
					observe();
					approve();
				}),
		})),
	);
}

function annotationSelection(ref: VersionRef) {
	return {
		canSaveDrafts: true,
		key: {
			file: { path: "/fixture/session.jsonl", dev: "1", ino: "2", birthtimeNs: "3" },
			point: { leafId: "persisted-leaf", ancestryDigest: "f".repeat(64), sessionId: "session" },
			bindingId: binding.id,
			ref,
		},
		workspaceId: "workspace",
		generation: binding.generation,
	};
}

function inspectTogether(): () => Promise<void> {
	const both = Promise.withResolvers<void>();
	let inspected = 0;
	return () => {
		inspected += 1;
		if (inspected === 2) {
			both.resolve();
		}
		return both.promise;
	};
}

function bindingAuthority(
	root: StoreRoot,
	scope: LockScope,
	beforeBinding?: () => Promise<void>,
): AnnotationBindingAuthority {
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
	return {
		scope,
		requireCurrent,
		useBinding: async (use) => {
			await beforeBinding?.();
			await namespace.withCommittedBindingAdvances(binding, scope, (_advances, locked) => use(locked));
		},
	};
}

function submit(root: StoreRoot, service: DocumentAnnotations, input: unknown, beforeBinding?: () => Promise<void>) {
	return root.run((scope) => service.submit(input, bindingAuthority(root, scope, beforeBinding)));
}

function replay(root: StoreRoot, service: DocumentAnnotations, input: unknown, beforeBinding?: () => Promise<void>) {
	return root.run((scope) => service.replay(input, bindingAuthority(root, scope, beforeBinding)));
}

function readPage(
	root: StoreRoot,
	service: DocumentAnnotations,
	input: unknown,
	present?: (page: DocumentAnnotationPage) => undefined,
) {
	return root.run((scope) => service.page(input, bindingAuthority(root, scope), present));
}

function earlier(root: StoreRoot, service: DocumentAnnotations, cursor?: string) {
	return root.run((scope) =>
		service.earlierAnnotations(cursor === undefined ? {} : { cursor }, bindingAuthority(root, scope), new Map()),
	);
}

const oldAnchor = { kind: "pin", structure: "f".repeat(64), nodeId: "1".repeat(64), position: { x: 0.2, y: 0.75 } };
const quote = { kind: "quote", exact: " cafe\u0301\n🌍 ", start: 2, prefix: "😀", suffix: "!", stableId: "intro" };
const quoteTarget = {
	kind: "quote",
	start: quote.start,
	end: quote.start + quote.exact.length,
	digest: reviewDigest(quote.exact),
} as const;
const pinTarget = { kind: "pin", point: { nodeId: oldAnchor.nodeId, position: oldAnchor.position } } as const;

function privateDraft(root: StoreRoot, key: ExactReviewDraftKey) {
	const drafts = new ExactReviewDrafts(root);
	return {
		read: () => root.run((scope) => drafts.read(key, { scope, requireAuthority: requireCurrent })),
		save(userComment: string, target: DraftTarget, expectedRevision = 0) {
			const input = {
				ref: key.ref,
				expectedBindingGeneration: binding.generation,
				operationId: newOperationId(),
				expectedRevision,
				userComment,
			};
			return root.run((scope) =>
				drafts.mutate(
					key,
					{ action: "save", input, target },
					{ scope, requireAuthority: requireCurrent, committed: () => {} },
				),
			);
		},
	};
}

function addNumberedComments(root: StoreRoot, service: DocumentAnnotations, count: number, start = 0, pinned = false) {
	return pMap(
		Array.from({ length: count }, (_, index) => start + index),
		(expectedRevision) =>
			submit(root, service, {
				expectedRevision,
				operationId: newOperationId(),
				userComment: `Comment ${expectedRevision + 1}`,
				...(pinned ? { pin: oldAnchor } : {}),
			}),
		{ concurrency: 1 },
	);
}

type OwnerLockRefusal = "different inode" | "missing identity" | "non-private mode";

function reviewOwnerIdentity(disagreement: OwnerLockRefusal) {
	const native = new KernelLocks();
	const target = { path: "", refuseAt: 0 };
	let acquisitions = 0;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const refuse = path === target.path && options?.existingOnly === true && ++acquisitions === target.refuseAt;
			const lock = await native.acquire(path, options);
			if (!refuse || disagreement === "non-private mode") {
				return lock;
			}
			return {
				run: (use, signal) => lock.run(use, signal),
				close: () => lock.close(),
				...(disagreement === "different inode"
					? {
							ownedFileIdentity: () => {
								const identity = lock.ownedFileIdentity?.();
								assert.ok(identity !== undefined);
								return { ...identity, inode: `${identity.inode}0` };
							},
						}
					: {}),
			};
		},
	};
	return {
		locks,
		acquisitions: () => acquisitions,
		observe(path: string, refuseAt = 1) {
			target.path = path;
			target.refuseAt = refuseAt;
		},
	};
}

function selectedOwnerModeRefusal(path: string, acquisition: number, disagreement: OwnerLockRefusal) {
	const afterAdmissions = acquisition === 1 ? 0 : 2;
	return (admissions: number) =>
		disagreement === "non-private mode" && admissions === afterAdmissions ? chmod(path, 0o644) : Promise.resolve();
}

describe(DocumentAnnotations, () => {
	it.each([
		{ target: { kind: "document" }, anchor: {} },
		{ target: quoteTarget, anchor: { quote } },
		{ target: pinTarget, anchor: { pin: oldAnchor } },
	] as const)("consumes the saved $target.kind draft only on the first Add", async ({ target, anchor }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const draft = privateDraft(root, selection.key);
			const userComment = "Add this comment";
			await draft.save(userComment, target);
			const base = { expectedRevision: 0, operationId: newOperationId(), userComment, ...anchor };
			const input = { ...base, draftRevision: 1 };
			const receipt = await submit(root, new DocumentAnnotations(root, selection), input);
			await expect(draft.read()).resolves.toStrictEqual({ status: "empty", revision: 2 });
			await draft.save("New work", target, 2);
			const reopened = new DocumentAnnotations(root, selection);
			const recovered = await replay(root, reopened, input);
			const retried = await submit(root, reopened, input);
			expect({ recovered, retried }).toStrictEqual({ recovered: receipt, retried: receipt });
			const conflict = new ReviewConflictError("operation");
			await expect(submit(root, reopened, base)).rejects.toStrictEqual(conflict);
			await expect(replay(root, reopened, { ...input, draftRevision: 3 })).rejects.toStrictEqual(conflict);
			await expect(draft.read()).resolves.toStrictEqual({
				status: "saved",
				revision: 3,
				userComment: "New work",
				target,
			});
		});
	});

	it.each([
		{ target: quoteTarget, change: { userComment: "Changed", quote } },
		{ target: quoteTarget, change: { quote: { ...quote, exact: quote.exact.toUpperCase() } } },
		{ target: quoteTarget, change: { quote: { ...quote, start: 1 } } },
		{ target: { ...quoteTarget, end: quoteTarget.end + 1 }, change: { quote } },
		{ target: pinTarget, change: { pin: { ...oldAnchor, position: { x: 0.3, y: 0.75 } } } },
		{ target: pinTarget, change: {} },
	] as const)("rejects a mismatch with the saved $target.kind draft (%#)", async ({ target, change }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const draft = privateDraft(root, selection.key);
			const service = new DocumentAnnotations(root, selection);
			const userComment = "Original comment";
			await draft.save(userComment, target);
			const input = { operationId: newOperationId(), expectedRevision: 0, draftRevision: 1, userComment, ...change };
			await expect(submit(root, service, input)).rejects.toStrictEqual(new ReviewConflictError("draft"));
			await expect(readPage(root, service, {})).resolves.toStrictEqual({ revision: 0, items: [] });
			await expect(draft.read()).resolves.toStrictEqual({ status: "saved", revision: 1, userComment, target });
		});
	});

	it("rejects a draft replaced after Add inspected the journal", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const draft = privateDraft(root, selection.key);
			const service = new DocumentAnnotations(root, selection);
			const input = {
				operationId: newOperationId(),
				expectedRevision: 0,
				draftRevision: 1,
				userComment: "Text",
				quote,
			};
			await draft.save(input.userComment, quoteTarget);
			const pending = submit(root, service, input, async () => {
				await draft.save(input.userComment, quoteTarget, 1);
			});
			await expect(pending).rejects.toStrictEqual(new ReviewConflictError("draft"));
			await expect(readPage(root, service, {})).resolves.toStrictEqual({ revision: 0, items: [] });
			await expect(draft.read()).resolves.toStrictEqual({
				status: "saved",
				revision: 2,
				userComment: input.userComment,
				target: quoteTarget,
			});
		});
	});

	it("isolates saved drafts by branch and generation and leaves them alone on ordinary Add", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const draft = privateDraft(root, selection.key);
			const base = { operationId: newOperationId(), expectedRevision: 0, userComment: "Review text" };
			const input = { ...base, draftRevision: 1 };
			await draft.save(base.userComment, { kind: "document" });
			const saved = await draft.read();
			const other = annotationSelection(version.ref);
			other.key.point.leafId = "other-leaf";
			await expect(
				submit(root, new DocumentAnnotations(root, other), { ...input, draftScope: "f".repeat(64) }),
			).rejects.toBeInstanceOf(InputValidationError);
			const generation = parseIdentifier("generation", "generation_00000000-0000-4000-a000-ffffffffffff");
			assert.ok(generation.ok);
			const changed = { ...selection, generation: generation.value };
			const conflict = new ReviewConflictError("draft");
			await expect(submit(root, new DocumentAnnotations(root, other), input)).rejects.toStrictEqual(conflict);
			await expect(submit(root, new DocumentAnnotations(root, changed), input)).rejects.toStrictEqual(conflict);
			await submit(root, new DocumentAnnotations(root, selection), base);
			await expect(draft.read()).resolves.toStrictEqual(saved);
		});
	});

	it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, undefined, "1"])(
		"rejects an invalid draft revision (%#)",
		async (draftRevision) => {
			await withReferenceStore(async (root) => {
				const service = new DocumentAnnotations(root, annotationSelection(allocation.ref));
				const input = { operationId: newOperationId(), expectedRevision: 0, userComment: "Comment", draftRevision };
				await expect(submit(root, service, input)).rejects.toBeInstanceOf(InputValidationError);
			});
		},
	);

	it("preserves the exact quote and UTF-16 offset and binds replay to the original selection and branch", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root, "😀 cafe\u0301\n🌍 !");
			const { ref } = version;
			const selection = annotationSelection(ref);
			const operationId = newOperationId();
			const userComment = "Explain this passage";
			const input = { expectedRevision: 0, operationId, userComment, quote };
			const { annotationId } = await submit(root, new DocumentAnnotations(root, selection), input);
			assert.ok(annotationId !== undefined);
			const reopened = new DocumentAnnotations(root, selection);
			await expect(replay(root, reopened, input)).resolves.toStrictEqual({ operationId, annotationId, revision: 1 });
			await expect(readPage(root, reopened, {})).resolves.toStrictEqual({
				revision: 1,
				items: [{ id: annotationId, ref, kind: "quote", userComment, submittedFrom: "trusted-shell", quote }],
			});
			const conflict = new ReviewConflictError("operation");
			await expect(replay(root, reopened, { ...input, quote: { ...quote, start: 1 } })).rejects.toStrictEqual(conflict);
			await expect(
				replay(root, reopened, { ...input, quote: { ...quote, exact: quote.exact.normalize() } }),
			).rejects.toStrictEqual(conflict);
			const other = annotationSelection(ref);
			other.key.point.ancestryDigest = "a".repeat(64);
			await expect(replay(root, new DocumentAnnotations(root, other), input)).rejects.toStrictEqual(conflict);
		});
	});

	it.each([
		{ quote, pin: oldAnchor },
		{ pin: quote },
		{ quote: oldAnchor },
		{ quote: { kind: "document" } },
		{ quote: { ...quote, exact: "" } },
		{ quote: { ...quote, exact: " \n" } },
		{ quote: { ...quote, start: Number.MAX_SAFE_INTEGER } },
	])("rejects an inconsistent quote target %# before a submission", async (target) => {
		await withReferenceStore(async (root) => {
			const service = new DocumentAnnotations(root, annotationSelection(allocation.ref));
			const input = { operationId: newOperationId(), expectedRevision: 0, userComment: "Comment", ...target };
			await expect(submit(root, service, input)).rejects.toBeInstanceOf(InputValidationError);
		});
	});

	it.each(["submit", "revise"] as const)("rejects invalid %s input through its promise", async (method) => {
		await withReferenceStore(async (root) => {
			const service = new DocumentAnnotations(root, annotationSelection(allocation.ref));
			await root.run(async (scope) => {
				await expect(service[method]({}, bindingAuthority(root, scope))).rejects.toBeInstanceOf(InputValidationError);
			});
		});
	});

	it.each([{ action: "edit", userComment: "Replacement" }, { action: "delete" }])(
		"rolls back $action if the paired viewer loses authority before commit",
		async (change) => {
			await withReferenceStore(async (root) => {
				const { version } = await seedReferenceVersion(root);
				const selection = annotationSelection(version.ref);
				const writer = new DocumentAnnotations(root, selection);
				const { annotationId } = await submit(root, writer, {
					operationId: newOperationId(),
					expectedRevision: 0,
					userComment: "Keep me",
				});
				const before = await readPage(root, writer, {});
				const available = new AbortController();
				const denied = new ReviewConflictError("authority");
				const journal = beforeApproval(root, () => {
					available.abort(denied);
				});
				const service = new DocumentAnnotations(root, selection, journal);
				const input = { ...change, annotationId, operationId: newOperationId(), expectedRevision: 1 };
				await expect(
					root.run((scope) =>
						service.revise(input, {
							...bindingAuthority(root, scope),
							requireCurrent: () => {
								available.signal.throwIfAborted();
							},
						}),
					),
				).rejects.toStrictEqual(denied);
				await expect(readPage(root, writer, {})).resolves.toStrictEqual(before);
			});
		},
	);

	it("refuses stale deletes, unexpected fields and changed retries", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const service = new DocumentAnnotations(root, annotationSelection(version.ref));
			const { annotationId } = await submit(root, service, {
				operationId: newOperationId(),
				expectedRevision: 0,
				userComment: "Private",
			});
			const revise = (value: unknown) => root.run((scope) => service.revise(value, bindingAuthority(root, scope)));
			const edit = {
				action: "edit",
				operationId: newOperationId(),
				expectedRevision: 1,
				annotationId,
				userComment: "Edited",
			};
			const remove = { action: "delete", expectedRevision: 1, annotationId, operationId: newOperationId() };
			await revise(edit);
			await expect(revise(remove)).rejects.toStrictEqual(new ReviewConflictError("revision"));
			await expect(revise({ ...remove, userComment: "Extra" })).rejects.toBeInstanceOf(InputValidationError);
			await expect(revise({ ...edit, userComment: "Changed" })).rejects.toStrictEqual(
				new ReviewConflictError("operation"),
			);
		});
	});

	it("shares only the selected comments and checks the conversation before retrying", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const service = new DocumentAnnotations(root, selection);
			const parsed = parseIdentifier("batch", "batch_11111111-1111-4111-8111-111111111111");
			assert.ok(parsed.ok);
			const batchId = parsed.value;
			await submit(root, service, { operationId: newOperationId(), expectedRevision: 0, userComment: "Keep private" });
			const { annotationId } = await submit(root, service, {
				operationId: newOperationId(),
				expectedRevision: 1,
				userComment: "Share this",
			});
			assert.ok(annotationId);
			const before = await readPage(root, service, {});
			const sent: FeedbackRecord[] = [];
			let observe = (record: FeedbackRecord): Promise<FeedbackObservation> =>
				Promise.resolve({
					kind: "absent",
					recheck: requireCurrent,
					send: (validate) => {
						validate();
						sent.push(record);
					},
				});
			const deliver = (input: unknown) =>
				root.run((scope) => service.feedback(input, bindingAuthority(root, scope), observe));
			const send = { action: "send", batchId, expectedRevision: 2, annotationIds: [annotationId] };
			await expect(deliver({ ...send, expectedRevision: 1 })).rejects.toStrictEqual(
				new ReviewConflictError("revision"),
			);
			await expect(deliver(send)).resolves.toStrictEqual({ status: "pending" });
			const pending = await readPage(root, service, {});
			observe = () => Promise.resolve({ kind: "confirmed", entryId: "entry", recheck: requireCurrent });
			const check = await deliver({ action: "check-send", batchId });
			const saved = await readPage(root, new DocumentAnnotations(root, selection), {});
			const page = (status: "pending" | "sent") => ({
				...before,
				items: [{ ...before.items[0], feedback: { batchId, status } }, before.items[1]],
			});
			expect({ pending, check, saved }).toStrictEqual({
				pending: page("pending"),
				check: { status: "sent" },
				saved: page("sent"),
			});
			const scopeId = sent[0]?.selection.scopeId;
			assert.ok(scopeId !== undefined);
			expect(sent).toStrictEqual([
				{
					selection: {
						scopeId,
						batchId,
						ref: version.ref,
						bindingId: binding.id,
						bindingGeneration: selection.generation,
						...selection.key.point,
						expectedRevision: 2,
						annotationIds: [annotationId],
					},
					annotations: [
						{
							bindingGeneration: selection.generation,
							anchor: { kind: "document" },
							annotation: before.items[0],
							submissionPoint: {
								leafDigest: reviewDigest(["pi-artefacts:annotation-leaf:v1", selection.key.point.leafId]),
								ancestryDigest: selection.key.point.ancestryDigest,
							},
						},
					],
				},
			]);
		});
	});

	it.each([
		{ transition: "advance", nextGeneration: binding.generation },
		{ transition: "checkout", nextGeneration: "generation_00000000-0000-4000-a000-ffffffffffff" },
	])("returns absent comments to private editing after $transition", async ({ nextGeneration }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const service = new DocumentAnnotations(root, selection);
			const parsed = parseIdentifier("batch", "batch_11111111-1111-4111-8111-111111111111");
			assert.ok(parsed.ok);
			const batchId = parsed.value;
			const { annotationId } = await submit(root, service, {
				operationId: newOperationId(),
				expectedRevision: 0,
				userComment: "Only here",
			});
			assert.ok(annotationId);
			const deliveries: FeedbackRecord[] = [];
			const observe = (record: FeedbackRecord): Promise<FeedbackObservation> =>
				Promise.resolve({
					kind: "absent",
					recheck: requireCurrent,
					send: () => {
						deliveries.push(record);
					},
				});
			const send = { action: "send", batchId, expectedRevision: 1, annotationIds: [annotationId] };
			await root.run((scope) => service.feedback(send, bindingAuthority(root, scope), observe));
			const generation = parseIdentifier("generation", nextGeneration);
			assert.ok(generation.ok);
			const other = new DocumentAnnotations(root, {
				...selection,
				generation: generation.value,
				key: { ...selection.key, point: { ...selection.key.point, leafId: "later", ancestryDigest: "0".repeat(64) } },
			});
			const check = { action: "check-send", batchId };
			const revoked = new AbortController();
			revoked.abort(new ReviewConflictError("authority"));
			await expect(
				root.run((scope) =>
					other.feedback(
						check,
						bindingAuthority(root, scope),
						observeMovedConversation(() => {
							revoked.signal.throwIfAborted();
						}),
					),
				),
			).rejects.toStrictEqual(new ReviewConflictError("authority"));
			await expect(
				root.run((scope) =>
					other.feedback(check, bindingAuthority(root, scope), observeMovedConversation(requireCurrent)),
				),
			).resolves.toStrictEqual({ status: "released" });
			const change = {
				action: "edit",
				annotationId,
				operationId: newOperationId(),
				expectedRevision: 1,
				userComment: "Edited after release",
			};
			await expect(root.run((scope) => other.revise(change, bindingAuthority(root, scope)))).resolves.toStrictEqual({
				operationId: change.operationId,
				annotationId,
				revision: 2,
			});
			expect(deliveries.map(({ selection: target }) => target.ancestryDigest)).toStrictEqual([
				selection.key.point.ancestryDigest,
			]);
		});
	});

	it("edits and deletes a local comment without reviving it on retry", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const service = new DocumentAnnotations(root, selection);
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Original" };
			const added = await submit(root, service, input);
			const { annotationId } = added;
			assert.ok(annotationId);
			const revise = (value: unknown) => root.run((scope) => service.revise(value, bindingAuthority(root, scope)));
			const edit = {
				action: "edit",
				operationId: newOperationId(),
				expectedRevision: 1,
				annotationId,
				userComment: "Edited",
			};
			const remove = { action: "delete", operationId: newOperationId(), expectedRevision: 2, annotationId };
			const edited = await revise(edit);
			expect(edited).toStrictEqual({ operationId: edit.operationId, annotationId, revision: 2 });
			await expect(readPage(root, service, {})).resolves.toStrictEqual({
				revision: 2,
				items: [
					{
						id: annotationId,
						ref: version.ref,
						kind: "document",
						userComment: edit.userComment,
						submittedFrom: "trusted-shell",
					},
				],
			});
			const removed = await revise(remove);
			expect(removed).toStrictEqual({ operationId: remove.operationId, annotationId, revision: 3 });
			const reader = new DocumentAnnotations(root, selection);
			expect({
				add: await submit(root, reader, input),
				edit: await root.run((scope) => reader.replayRevision(edit, bindingAuthority(root, scope))),
				remove: await revise(remove),
				page: await readPage(root, reader, {}),
			}).toStrictEqual({ add: added, edit: edited, remove: removed, page: { revision: 3, items: [] } });
		});
	});

	it("reopens a checked pin and its exact replay only in the original version journal", async () => {
		await withReferenceStore(async (root) => {
			const original = await seedReferenceVersion(root);
			const later = await seedReferenceVersion(root, "later revision");
			const { ref, libraryBundleId } = original.version;
			const selection = annotationSelection(ref);
			const pin = {
				kind: "pin",
				structure: "f".repeat(64),
				nodeId: "1".repeat(64),
				position: { x: 0.2, y: 0.75 },
				authorId: { digest: "a".repeat(64), unique: false },
				context: { text: "Published section", digest: "b".repeat(64), unique: true },
			};
			const operationId = newOperationId();
			const userComment = "Private to local review";
			const input = { expectedRevision: 0, operationId, userComment, pin };
			const receipt = await submit(root, new DocumentAnnotations(root, selection), input);
			const { annotationId } = receipt;
			assert.ok(annotationId !== undefined);
			const reopened = new DocumentAnnotations(root, selection);
			await expect(replay(root, reopened, input)).resolves.toStrictEqual({ operationId, annotationId, revision: 1 });
			await expect(
				replay(root, reopened, { ...input, pin: { ...pin, position: { x: 0.5, y: 0.75 } } }),
			).rejects.toMatchObject({ name: "ReviewConflictError", kind: "operation" });
			await expect(readPage(root, reopened, {})).resolves.toStrictEqual({
				revision: 1,
				items: [{ id: annotationId, ref, kind: "pin", userComment, submittedFrom: "trusted-shell", pin }],
			});
			const laterJournal = new DocumentAnnotations(root, annotationSelection(later.version.ref));
			const laterPage = await readPage(root, laterJournal, {});
			const laterReplay = await replay(root, laterJournal, input);
			const { records } = await root.run((scope) =>
				new RetainedReferences(root).run(scope, (fence) => fence.inspect()),
			);
			const retained = records.filter(({ owner }) => owner.kind === "review-composition").map(({ target }) => target);
			expect({ laterPage, laterReplay, retained }).toStrictEqual({
				laterPage: { revision: 0, items: [] },
				laterReplay: undefined,
				retained: [{ kind: "published", ref, libraryBundleId }],
			});
		});
	});

	it("matches stored pins against the selected rendition without changing their original evidence", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
			const authorId = { text: "chart", digest: "a".repeat(64), unique: true };
			const revenue = { text: "Revenue", digest: "b".repeat(64), unique: true };
			const repeated = { text: "Total", digest: "c".repeat(64), unique: false };
			const pins = [
				{ ...oldAnchor, authorId, context: revenue },
				{ ...oldAnchor, context: repeated },
				{ ...oldAnchor, context: { text: "Costs", digest: "d".repeat(64), unique: true } },
			];
			await pMap(
				pins,
				(pin, expectedRevision) =>
					submit(root, origin, {
						expectedRevision,
						operationId: newOperationId(),
						userComment: pin.context.text,
						pin,
					}),
				{ concurrency: 1 },
			);
			const before = await readPage(root, origin, {});
			const { version: selected } = await seedReferenceVersion(root, "Selected review");
			const reader = new DocumentAnnotations(root, annotationSelection(selected.ref));
			await readPage(root, reader, {});
			const chart = { nodeId: "a".repeat(64), position: oldAnchor.position };
			const total = { nodeId: "b".repeat(64), position: oldAnchor.position };
			const targets = new Map([
				[chart.nodeId, { structure: oldAnchor.structure, authorId, context: revenue }],
				[total.nodeId, { structure: oldAnchor.structure, context: { ...repeated, unique: true } }],
			]);
			const page = await root.run((scope) => reader.earlierAnnotations({}, bindingAuthority(root, scope), targets));
			const [costsPin, totalPin, chartPin] = before.items;
			assert.ok(costsPin);
			assert.ok(totalPin);
			assert.ok(chartPin);
			const scope = {
				version: original.ref.version,
				resolvedAgainst: selected.ref,
				bindingGeneration: binding.generation,
			};
			expect(page).toStrictEqual({
				items: [
					{ ...scope, annotationId: costsPin.id, comment: "Costs", match: { kind: "missing" } },
					{
						...scope,
						annotationId: totalPin.id,
						comment: "Total",
						match: { kind: "ambiguous", candidates: [total.nodeId], position: oldAnchor.position },
					},
					{ ...scope, annotationId: chartPin.id, comment: "Revenue", match: { kind: "unique", point: chart } },
				],
			});
			await expect(readPage(root, origin, {})).resolves.toStrictEqual(before);
		});
	});

	it("opens the published original at the submitted point before and after moving a pin", async () => {
		await withReferenceStore(async (root) => {
			const text = "<p>Original publication</p>";
			const { version } = await seedReferenceVersion(root, text);
			const origin = new DocumentAnnotations(root, annotationSelection(version.ref));
			await addNumberedComments(root, origin, 1, 0, true);
			await seedReferenceVersion(root, "Intermediate");
			const { version: selected } = await seedReferenceVersion(root, "Selected review");
			const reader = new DocumentAnnotations(root, annotationSelection(selected.ref));
			await readPage(root, reader, {});
			const {
				items: [pin],
			} = await earlier(root, reader);
			assert.ok(pin);
			const open = (item: EarlierAnnotation) =>
				root.run((scope) => reader.originalAnnotation(item, bindingAuthority(root, scope)));
			const original = {
				snapshot: {
					version,
					files: [{ info: version.files[0], data: new TextEncoder().encode(text) }],
					truncated: false,
				},
				point: { nodeId: oldAnchor.nodeId, position: oldAnchor.position },
			};
			const first = await open(pin);
			expect(first).toStrictEqual(original);
			assert.ok("point" in first);
			Object.assign(first.point.position, { x: 0 });
			const point = { nodeId: "a".repeat(64), position: { x: 0.1, y: 0.2 } };
			const targets = new Map([[point.nodeId, { structure: oldAnchor.structure }]]);
			const moved = await root.run((scope) =>
				reader.confirmEarlierPin(pin, { kind: "manual", point }, bindingAuthority(root, scope), targets),
			);
			await expect(open(moved)).resolves.toStrictEqual(original);
			await expect(readPage(root, reader, {})).resolves.toStrictEqual({ revision: 0, items: [] });
		});
	});

	it("refuses an original if the pin changed or review authority expired", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			await addNumberedComments(root, new DocumentAnnotations(root, annotationSelection(version.ref)), 1, 0, true);
			const { version: selected } = await seedReferenceVersion(root, "Selected review");
			const reader = new DocumentAnnotations(root, annotationSelection(selected.ref));
			await readPage(root, reader, {});
			const {
				items: [pin],
			} = await earlier(root, reader);
			assert.ok(pin);
			const open = (item: EarlierAnnotation) =>
				root.run((scope) => reader.originalAnnotation(item, bindingAuthority(root, scope)));
			const expired = new ReviewConflictError("binding");
			const stale = root.run((scope) =>
				reader.originalAnnotation(
					pin,
					bindingAuthority(root, scope, () => Promise.reject(expired)),
				),
			);
			await expect(stale).rejects.toBe(expired);
			await expect(open({ ...pin })).rejects.toStrictEqual(new ReviewConflictError("authority"));
			Object.assign(pin, { version: selected.ref.version });
			await expect(open(pin)).rejects.toStrictEqual(new ReviewConflictError("authority"));
		});
	});

	it("saves the chosen point only on the selected version and detects a conflicting move", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
			const context = { text: "Total", digest: "a".repeat(64), unique: false };
			await submit(root, origin, {
				expectedRevision: 0,
				operationId: newOperationId(),
				userComment: "Explain the total",
				pin: { ...oldAnchor, context },
			});
			const before = await readPage(root, origin, {});
			const { version: selected } = await seedReferenceVersion(root, "Revision");
			const selection = annotationSelection(selected.ref);
			const reader = new DocumentAnnotations(root, selection);
			const first = "a".repeat(64);
			const second = "b".repeat(64);
			const targets = new Map([
				[first, { structure: oldAnchor.structure, context }],
				[second, { structure: oldAnchor.structure, context }],
			]);
			const page = async (service: DocumentAnnotations) => {
				await readPage(root, service, {});
				return root.run((scope) => service.earlierAnnotations({}, bindingAuthority(root, scope), targets));
			};
			const {
				items: [pin],
			} = await page(reader);
			assert.ok(pin);
			const candidate = { kind: "candidate", nodeId: second };
			const manual = { kind: "manual", point: { nodeId: first, position: { x: 0.15, y: 0.4 } } };
			const save = (item: EarlierAnnotation, choice: unknown) =>
				root.run((scope) => reader.confirmEarlierPin(item, choice, bindingAuthority(root, scope), targets));
			const matched = {
				...pin,
				match: { kind: "confirmed", source: "candidate", point: { nodeId: second, position: oldAnchor.position } },
			};
			const moved = { ...pin, match: { kind: "confirmed", source: "manual", point: manual.point } };
			const confirmed = await save(pin, candidate);
			const retried = await save(pin, candidate);
			const restored = await page(new DocumentAnnotations(root, selection));
			expect({ confirmed, retried, restored }).toStrictEqual({
				confirmed: matched,
				retried: matched,
				restored: { items: [matched] },
			});
			await expect(save(pin, manual)).rejects.toStrictEqual(new ReviewConflictError("revision"));
			const changed = await save(confirmed, manual);
			const reopened = await page(new DocumentAnnotations(root, selection));
			const source = await readPage(root, origin, {});
			const { version: later } = await seedReferenceVersion(root, "Third version");
			const subsequent = await page(new DocumentAnnotations(root, annotationSelection(later.ref)));
			expect({ changed, reopened, source, subsequent }).toStrictEqual({
				changed: moved,
				reopened: { items: [moved] },
				source: before,
				subsequent: { items: [{ ...pin, resolvedAgainst: later.ref }] },
			});
		});
	});

	it("requires an issued pin and a valid user choice before saving a position", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
			await addNumberedComments(root, origin, 1, 0, true);
			const { version: selected } = await seedReferenceVersion(root, "Revision");
			const reader = new DocumentAnnotations(root, annotationSelection(selected.ref));
			await readPage(root, reader, {});
			const {
				items: [pin],
			} = await earlier(root, reader);
			assert.ok(pin);
			const nodeId = "a".repeat(64);
			const targets = new Map([[nodeId, { structure: oldAnchor.structure }]]);
			const manual = { kind: "manual", point: { nodeId, position: oldAnchor.position } };
			const save = (item: EarlierAnnotation, choice: unknown) =>
				root.run((scope) => reader.confirmEarlierPin(item, choice, bindingAuthority(root, scope), targets));
			await expect(save({ ...pin }, manual)).rejects.toStrictEqual(new ReviewConflictError("authority"));
			await expect(save(pin, { kind: "candidate", nodeId })).rejects.toBeInstanceOf(InputValidationError);
			await expect(save(pin, { ...manual, nodeId })).rejects.toBeInstanceOf(InputValidationError);
			await expect(earlier(root, reader)).resolves.toStrictEqual({ items: [pin] });
		});
	});

	it("checks the selected quotation against the revised text and preserves the original across competing placements", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root, "😀 café\n🌍 !");
			const origin = new DocumentAnnotations(root, annotationSelection(version.ref));
			await submit(root, origin, {
				expectedRevision: 0,
				operationId: newOperationId(),
				userComment: "New caption",
				quote,
			});
			const text = `New${quote.exact}or${quote.exact}`;
			const { version: revised } = await seedReferenceVersion(root, text);
			const selection = annotationSelection(revised.ref);
			const reader = new DocumentAnnotations(root, selection);
			await readPage(root, reader, {});
			const {
				items: [item],
			} = await earlier(root, reader);
			assert.ok(item);
			const range = { start: text.lastIndexOf(quote.exact), end: text.length };
			const manual = { source: "manual", range: { start: 0, end: 3 }, digest: reviewDigest("New") };
			const confirm = (row: EarlierAnnotation, choice: unknown) =>
				root.run((scope) => reader.confirmEarlierQuote(row, choice, bindingAuthority(root, scope), text));
			await expect(confirm(item, { ...manual, source: "candidate" })).rejects.toBeInstanceOf(InputValidationError);
			await expect(confirm(item, { ...manual, digest: reviewDigest("Old") })).rejects.toBeInstanceOf(
				InputValidationError,
			);
			const placed = await confirm(item, { source: "candidate", range, digest: reviewDigest(quote.exact) });
			expect(placed).toStrictEqual({ ...item, match: { kind: "quote", anchor: quote, confirmed: range } });
			await expect(confirm(item, manual)).rejects.toStrictEqual(new ReviewConflictError("revision"));
			await confirm(placed, manual);
			const reopened = new DocumentAnnotations(root, selection);
			await readPage(root, reopened, {});
			await expect(earlier(root, reopened)).resolves.toStrictEqual({
				items: [{ ...item, match: { kind: "quote", anchor: quote, confirmed: manual.range } }],
			});
		});
	});

	it("distinguishes unconfirmed delivery from private comments after a revision", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root, "😀 café\n🌍 !");
			const origin = new DocumentAnnotations(root, annotationSelection(version.ref));
			const first = await submit(root, origin, {
				expectedRevision: 0,
				operationId: newOperationId(),
				userComment: "Whole page",
			});
			const second = await submit(root, origin, {
				expectedRevision: 1,
				operationId: newOperationId(),
				userComment: "A passage",
				quote,
			});
			const batch = parseIdentifier("batch", "batch_11111111-1111-4111-8111-111111111111");
			assert.ok(batch.ok);
			const batchId = batch.value;
			const send = { action: "send", batchId, expectedRevision: 2, annotationIds: [second.annotationId] };
			const result = await root.run((scope) =>
				origin.feedback(send, bindingAuthority(root, scope), observeMissingFeedback),
			);
			expect(result).toStrictEqual({ status: "pending" });

			const { version: revised } = await seedReferenceVersion(root, "Revised");
			const reader = new DocumentAnnotations(root, annotationSelection(revised.ref));
			await readPage(root, reader, {});
			const scope = {
				version: version.ref.version,
				resolvedAgainst: revised.ref,
				bindingGeneration: binding.generation,
			};
			await expect(earlier(root, reader)).resolves.toStrictEqual({
				items: [
					{
						...scope,
						annotationId: second.annotationId,
						comment: "A passage",
						feedback: { batchId, status: "pending" },
						match: { kind: "quote", anchor: quote },
					},
					{ ...scope, annotationId: first.annotationId, comment: "Whole page", match: { kind: "document" } },
				],
			});
		});
	});

	it("continues earlier comment discovery across an empty version window and a partially read journal", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
			await addNumberedComments(root, origin, 12, 0, true);
			await addNumberedComments(root, origin, 12, 12);
			const versions = await pMap(
				Array.from({ length: 9 }, (_, index) => index + 2),
				(index) => seedReferenceVersion(root, `Published version ${index}`),
				{ concurrency: 1 },
			);
			const newest = versions.at(-1);
			assert.ok(newest !== undefined);
			const selected = annotationSelection(newest.version.ref);
			const target = new DocumentAnnotations(root, selected);
			await readPage(root, target, {});
			const first = await earlier(root, target);
			assert.ok(first.nextCursor !== undefined);
			await expect(earlier(root, new DocumentAnnotations(root, selected), first.nextCursor)).rejects.toBeInstanceOf(
				DocumentAnnotationCursorError,
			);
			const emptyJournalPart = await earlier(root, target, first.nextCursor);
			assert.ok(emptyJournalPart.nextCursor !== undefined);
			const pinPart = await earlier(root, target, emptyJournalPart.nextCursor);
			assert.ok(pinPart.nextCursor !== undefined);
			const oldest = await earlier(root, target, pinPart.nextCursor);
			const pages = [first, emptyJournalPart, pinPart, oldest].map(({ items }) =>
				items.map(({ comment, version }) => ({ comment, version })),
			);
			expect({ pages, exhausted: oldest.nextCursor === undefined }).toStrictEqual({
				pages: [
					[],
					Array.from({ length: 10 }, (_, index) => ({ comment: `Comment ${24 - index}`, version: 1 })),
					Array.from({ length: 10 }, (_, index) => ({ comment: `Comment ${14 - index}`, version: 1 })),
					[4, 3, 2, 1].map((number) => ({ comment: `Comment ${number}`, version: 1 })),
				],
				exhausted: true,
			});
			const refreshed = await earlier(root, target);
			assert.ok(refreshed.nextCursor !== undefined);
			await submit(root, target, { operationId: newOperationId(), expectedRevision: 0, userComment: "Selected only" });
			await expect(earlier(root, target, refreshed.nextCursor)).rejects.toStrictEqual(
				new ReviewConflictError("revision"),
			);
		});
	});

	it("reads document and earlier pins up to the page containing a damaged comment", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
			await addNumberedComments(root, origin, 11, 0, true);
			const { version } = await seedReferenceVersion(root, "Next version");
			const target = new DocumentAnnotations(root, annotationSelection(version.ref));
			await readPage(root, target, {});

			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			database.exec(
				`UPDATE review_annotation SET content = json_set(content, '$.userComment', 'damaged')
				WHERE commit_id IN (SELECT id FROM review_commit WHERE revision = 1)`,
			);

			const expected = Array.from({ length: 10 }, (_, index) => `Comment ${11 - index}`);
			const selected = await readPage(root, origin, { limit: 10 });
			expect(selected.items.map(({ userComment }) => userComment)).toStrictEqual(expected);
			assert.ok(selected.nextCursor !== undefined);
			await expect(readPage(root, origin, { limit: 10, cursor: selected.nextCursor })).rejects.toBeInstanceOf(
				StorageRecordError,
			);

			const first = await earlier(root, target);
			expect(first.items.map(({ comment }) => comment)).toStrictEqual(expected);
			assert.ok(first.nextCursor !== undefined);
			await expect(earlier(root, target, first.nextCursor)).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it("joins a live first owner created during earlier-history admission and returns its committed pin", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
			await addNumberedComments(root, origin, 1, 0, true);
			const page = await readPage(root, origin, {});
			const [old] = page.items;
			assert.ok(old?.pin);
			const pin = { annotationId: old.id, comment: old.userComment, version: old.ref.version };
			const { version: firstReview } = await seedReferenceVersion(root, "Concurrent first review");
			const { version: selected } = await seedReferenceVersion(root, "Selected review");
			const selection = annotationSelection(selected.ref);
			await readPage(root, new DocumentAnnotations(root, selection), {});

			const reviewing = new DocumentAnnotations(root, annotationSelection(firstReview.ref));
			const userComment = "New pin";
			const reader = new ReviewJournals(
				root,
				reviewQueries(root, (store) => ({
					reviewHead: async (key) => {
						await (writing.pending ??= submit(root, reviewing, {
							operationId: newOperationId(),
							expectedRevision: 0,
							userComment,
							pin: oldAnchor,
						}));
						return store.reviewHead(key);
					},
				})),
			);
			const writing: { pending?: ReturnType<typeof submit> } = {};
			const result = await earlier(root, new DocumentAnnotations(root, selection, reader));
			assert.ok(writing.pending);
			const { annotationId } = await writing.pending;
			const missing = {
				resolvedAgainst: selected.ref,
				bindingGeneration: binding.generation,
				match: { kind: "missing" },
			};
			expect(result).toStrictEqual({
				items: [
					{ ...missing, annotationId, comment: userComment, version: firstReview.ref.version },
					{ ...missing, ...pin },
				],
			});
		});
	});

	it("refuses a historical journal with a missing lock without creating a replacement", async () => {
		await withReferenceStore(async (root) => {
			const { version: first } = await seedReferenceVersion(root);
			const origin = new DocumentAnnotations(root, annotationSelection(first.ref));
			await addNumberedComments(root, origin, 1, 0, true);
			const [lock] = await reviewLocks(root);
			assert.ok(lock !== undefined);
			const { version: later } = await seedReferenceVersion(root, "Later");
			const reader = new DocumentAnnotations(root, annotationSelection(later.ref));
			await readPage(root, reader, {});
			const path = join(root.paths.locks, lock);
			await unlink(path);
			const existing = await reviewLocks(root);
			await expect(earlier(root, reader)).rejects.toStrictEqual(new UnsafeStoreEntryError(path));
			await expect(reviewLocks(root)).resolves.toStrictEqual(existing);
		});
	});

	it.each(["different inode", "missing identity"] as const)(
		"refuses an earlier journal with %s from the native descriptor identity provider",
		async (disagreement) => {
			const fixture = reviewOwnerIdentity(disagreement);
			const { locks } = fixture;
			await withReferenceStore(
				async (root) => {
					const { version: original } = await seedReferenceVersion(root);
					await readPage(root, new DocumentAnnotations(root, annotationSelection(original.ref)), {});
					const [owner] = await reviewLocks(root);
					assert.ok(owner !== undefined);
					const path = join(root.paths.locks, owner);
					fixture.observe(path);
					const { version: selected } = await seedReferenceVersion(root, "Selected review");
					const target = new DocumentAnnotations(root, annotationSelection(selected.ref));
					await readPage(root, target, {});
					const result = await earlier(root, target).catch((error: unknown) => error);
					expect({ result, acquisitions: fixture.acquisitions(), released: await locks.probe(path) }).toStrictEqual({
						result: new UnsafeStoreEntryError(path),
						acquisitions: 1,
						released: "free",
					});
				},
				{ locks },
			);
		},
	);

	it.each([
		["initial snapshot", "different inode", 1, 1],
		["final delivery", "different inode", 2, 2],
		["initial snapshot", "missing identity", 1, 1],
		["final delivery", "missing identity", 2, 2],
		["initial snapshot", "non-private mode", 1, 0],
		["final delivery", "non-private mode", 2, 1],
	] as const)("refuses Earlier at the selected %s with %s", async (_phase, disagreement, refuseAt, acquired) => {
		const fixture = reviewOwnerIdentity(disagreement);
		await withReferenceStore(
			async (root) => {
				const { version: original } = await seedReferenceVersion(root);
				const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
				await addNumberedComments(root, origin, 1, 0, true);
				const [historicalOwner] = await reviewLocks(root);
				assert.ok(historicalOwner !== undefined);
				const { version: selected } = await seedReferenceVersion(root, "Selected review");
				const target = new DocumentAnnotations(root, annotationSelection(selected.ref));
				await readPage(root, target, {});
				const owners = await reviewLocks(root);
				const owner = owners.find((directory) => directory !== historicalOwner);
				assert.ok(owner !== undefined);
				const path = join(root.paths.locks, owner);
				fixture.observe(path, refuseAt);
				let admissions = 0;
				const delivered: unknown[] = [];
				const refuseMode = selectedOwnerModeRefusal(path, refuseAt, disagreement);
				await refuseMode(admissions);
				const result = await root
					.run((scope) => {
						const authority = bindingAuthority(root, scope, () => refuseMode(++admissions));
						return target.earlierAnnotations({}, authority, new Map(), (page) => {
							delivered.push(page);
						});
					})
					.catch((error: unknown) => error);
				expect({
					result,
					admissions,
					acquisitions: fixture.acquisitions(),
					delivered,
					released: await root.locks.probe(path),
				}).toStrictEqual({
					result: new UnsafeStoreEntryError(path),
					admissions: refuseAt,
					acquisitions: acquired,
					delivered: [],
					released: "free",
				});
			},
			{ locks: fixture.locks },
		);
	});

	it("does not deliver earlier pins if a selected Add commits before final binding admission", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			const { version: selected } = await seedReferenceVersion(root, "Later route");
			const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
			await addNumberedComments(root, origin, 1, 0, true);
			const originalPage = await readPage(root, origin, {});
			const [old] = originalPage.items;
			assert.ok(old?.pin);
			const pin = { annotationId: old.id, comment: old.userComment, version: old.ref.version };
			const selection = annotationSelection(selected.ref);
			const writer = new DocumentAnnotations(root, selection);
			const reader = new DocumentAnnotations(root, selection);
			await readPage(root, reader, {});
			const prepared = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const delivered: unknown[] = [];
			const admissions = [
				() => Promise.resolve(),
				() => {
					prepared.resolve();
					return release.promise;
				},
			].values();
			const reading = root.run((scope) => {
				const authority = bindingAuthority(root, scope, () => {
					const next = admissions.next().value;
					assert.ok(next !== undefined);
					return next();
				});
				return reader.earlierAnnotations({}, authority, new Map(), (page) => {
					delivered.push(page);
				});
			});
			try {
				await Promise.race([
					prepared.promise,
					reading.then(() => assert.fail("Earlier skipped final binding admission")),
				]);
				await submit(root, writer, {
					operationId: newOperationId(),
					expectedRevision: 0,
					userComment: "Selected only",
				});
			} finally {
				release.resolve();
			}
			await expect(reading).rejects.toStrictEqual(new ReviewConflictError("revision"));
			expect(delivered).toStrictEqual([]);
			await expect(earlier(root, reader)).resolves.toStrictEqual({
				items: [
					{ ...pin, resolvedAgainst: selected.ref, bindingGeneration: binding.generation, match: { kind: "missing" } },
				],
			});
		});
	});

	it("leaves no retention or annotation when authority expires before the database commit", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const available = new AbortController();
			observePublications(root, {
				beforeRetain: () => {
					available.abort(new ReviewConflictError("authority"));
				},
			});
			const retained = new RetainedReferences(root);
			const service = new DocumentAnnotations(
				root,
				annotationSelection(version.ref),
				new ReviewJournals(root),
				retained,
			);
			const inspect = () => root.run((scope) => retained.run(scope, (fence) => fence.inspect()));
			const before = await inspect();
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Cancelled before retention" };
			const pending = root.run((scope) =>
				service.submit(input, {
					...bindingAuthority(root, scope),
					requireCurrent: () => {
						available.signal.throwIfAborted();
					},
				}),
			);
			await expect(pending).rejects.toStrictEqual(new ReviewConflictError("authority"));
			assert.ok(available.signal.aborted);
			expect({ ledger: await inspect(), page: await readPage(root, service, {}) }).toStrictEqual({
				ledger: before,
				page: { revision: 0, items: [] },
			});
		});
	});

	it.each([{}, { draftRevision: 1 }])("retains the version and draft if Add loses approval (%#)", async (source) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const { ref, libraryBundleId } = version;
			const selection = annotationSelection(ref);
			const pageBefore = await readPage(root, new DocumentAnnotations(root, selection), {});
			const available = new AbortController();
			const journal = beforeApproval(root, () => {
				available.abort(new ReviewConflictError("authority"));
			});
			const service = new DocumentAnnotations(root, selection, journal);
			const input = {
				expectedRevision: 0,
				operationId: newOperationId(),
				userComment: "Cancelled before head",
				...source,
			};
			const draft = privateDraft(root, selection.key);
			await draft.save(input.userComment, { kind: "document" });
			const saved = await draft.read();
			const pending = root.run((scope) =>
				service.submit(input, {
					...bindingAuthority(root, scope),
					requireCurrent: () => {
						available.signal.throwIfAborted();
					},
				}),
			);
			await expect(pending).rejects.toStrictEqual(new ReviewConflictError("authority"));
			await expect(draft.read()).resolves.toStrictEqual(saved);
			const { records } = await root.run((scope) =>
				new RetainedReferences(root).run(scope, (fence) => fence.inspect()),
			);
			const retained = records.filter(({ owner }) => owner.kind === "review-composition").map(({ target }) => target);
			expect({ retained, page: await readPage(root, service, {}) }).toStrictEqual({
				retained: [{ kind: "published", ref, libraryBundleId }],
				page: pageBefore,
			});
		});
	});

	it("rejects a replaced database directory before retention and append", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const service = new DocumentAnnotations(root, annotationSelection(version.ref));
			const retained = new RetainedReferences(root);
			const inspect = () => root.run((scope) => retained.run(scope, (fence) => fence.inspect()));
			const before = { ledger: await inspect(), page: await readPage(root, service, {}) };
			const directory = root.paths.database;
			const displaced = join(root.path, "displaced-ledger");
			const replacement = join(root.path, "replacement-ledger");
			const pending = submit(
				root,
				service,
				{ expectedRevision: 0, operationId: newOperationId(), userComment: "No append on changed storage" },
				async () => {
					await rename(directory, displaced);
					await mkdir(directory, { mode: 0o700 });
				},
			);
			try {
				await expect(pending).rejects.toBeInstanceOf(UnsafeStoreEntryError);
				await expect(readdir(directory)).resolves.toStrictEqual([]);
			} finally {
				await rename(directory, replacement);
				await rename(displaced, directory);
			}
			expect({ ledger: await inspect(), page: await readPage(root, service, {}) }).toStrictEqual(before);
		});
	});

	it("returns the same receipt to two identical requests that inspect before either commits", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const service = new DocumentAnnotations(root, annotationSelection(version.ref));
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Identical add" };
			const beforeBinding = inspectTogether();
			const [first, second] = await Promise.all([
				submit(root, service, input, beforeBinding),
				submit(root, service, input, beforeBinding),
			]);
			expect(second).toStrictEqual(first);
			await expect(readPage(root, service, {})).resolves.toStrictEqual({
				revision: 1,
				items: [
					{
						id: first.annotationId,
						ref: version.ref,
						kind: "document",
						userComment: input.userComment,
						submittedFrom: "trusted-shell",
					},
				],
			});
		});
	});

	it("replays only the original committed Add and checks absence without staging or retaining", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const writer = new DocumentAnnotations(root, selection);
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "  Original\ncomment  " };
			const receipt = await submit(root, writer, input);
			await submit(root, writer, { expectedRevision: 1, operationId: newOperationId(), userComment: "Later" });
			const stages: string[] = [];
			const retained = new RetainedReferences(root);
			observePublications(root, {
				beforeRetain: () => {
					stages.push("retention");
				},
			});
			const journals = beforeApproval(root, () => {
				stages.push("journal");
			});
			const reader = new DocumentAnnotations(root, selection, journals, retained);
			const inspect = () => root.run((scope) => retained.run(scope, (fence) => fence.inspect()));
			const before = { ledger: await inspect(), page: await readPage(root, writer, {}) };

			await expect(replay(root, reader, input)).resolves.toStrictEqual(receipt);
			await expect(replay(root, reader, { ...input, userComment: input.userComment.trim() })).rejects.toStrictEqual(
				new ReviewConflictError("operation"),
			);
			await expect(replay(root, reader, { ...input, expectedRevision: 1 })).rejects.toStrictEqual(
				new ReviewConflictError("operation"),
			);
			await expect(
				replay(root, reader, { ...input, expectedRevision: 2, operationId: newOperationId() }),
			).resolves.toBeUndefined();
			expect({ ledger: await inspect(), page: await readPage(root, writer, {}), stages }).toStrictEqual({
				...before,
				stages: [],
			});
		});
	});

	it.each([
		{ missing: "journal and owner lock", prepare: () => {}, error: UnsafeStoreEntryError },
		{
			missing: "owner lock",
			prepare: async (root: StoreRoot, service: DocumentAnnotations) => {
				await readPage(root, service, {});
				const locks = await readdir(root.paths.locks);
				const lock = locks.find((name) => name.startsWith("review-"));
				assert.ok(lock !== undefined);
				await unlink(join(root.paths.locks, lock));
			},
			error: UnsafeStoreEntryError,
		},
	])("does not initialise or report definite absence with a missing $missing", async ({ prepare, error }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const service = new DocumentAnnotations(root, annotationSelection(version.ref));
			await prepare(root, service);
			const entries = async () => {
				const locks = await readdir(root.paths.locks);
				return { journal: reviewRecords(root), locks: locks.toSorted() };
			};
			const before = await entries();
			await expect(
				replay(root, service, { expectedRevision: 0, operationId: newOperationId(), userComment: "Unknown" }),
			).rejects.toBeInstanceOf(error);
			await expect(entries()).resolves.toStrictEqual(before);
		});
	});

	it("rechecks an absent Add when another request commits it before binding admission", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const writer = new DocumentAnnotations(root, selection);
			await readPage(root, writer, {});
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Committed during replay" };
			const committed: { receipt?: Awaited<ReturnType<typeof submit>> } = {};
			const receipt = await replay(root, new DocumentAnnotations(root, selection), input, async () => {
				committed.receipt ??= await submit(root, writer, input);
			});
			assert.ok(committed.receipt !== undefined);
			expect(receipt).toStrictEqual(committed.receipt);
		});
	});

	it("does not return a checked replay if authority expires during binding drainage", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const service = new DocumentAnnotations(root, annotationSelection(version.ref));
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Already committed" };
			await submit(root, service, input);
			const available = new AbortController();
			const failure = new ReviewConflictError("authority");
			const pending = root.run((scope) => {
				const authority = bindingAuthority(root, scope);
				return service.replay(input, {
					scope,
					requireCurrent: () => {
						available.signal.throwIfAborted();
					},
					useBinding: async (use) => {
						await authority.useBinding(use);
						available.abort(failure);
					},
				});
			});
			await expect(pending).rejects.toStrictEqual(failure);
		});
	});

	it("reads a page outside the publication fence and never presents it after the head advances", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const writer = new DocumentAnnotations(root, selection);
			await submit(root, writer, { expectedRevision: 0, operationId: newOperationId(), userComment: "First" });
			const reader = reviewQueries(root, (store) => ({
				reviewSubmissions: async (...args) => {
					const batch = await store.reviewSubmissions(...args);
					assert.equal(await root.locks.probe(join(root.paths.locks, "operations.lock")), "free");
					await submit(root, writer, { expectedRevision: 1, operationId: newOperationId(), userComment: "New head" });

					return batch;
				},
			}));
			const service = new DocumentAnnotations(root, selection, new ReviewJournals(root, reader));
			const pages: DocumentAnnotationPage[] = [];
			const reading = readPage(root, service, {}, (page) => {
				pages.push(page);
			});
			await expect(reading).rejects.toStrictEqual(new ReviewConflictError("revision"));
			expect(pages).toStrictEqual([]);
		});
	});

	it.each(["page", "replay", "submit receipt", "append"] as const)(
		"rejects %s when the database directory changes",
		async (action) => {
			await withReferenceStore(async (root) => {
				const { version } = await seedReferenceVersion(root);
				const service = new DocumentAnnotations(root, annotationSelection(version.ref));
				const first = { expectedRevision: 0, operationId: newOperationId(), userComment: "Original comment" };
				const receipt = await submit(root, service, first);
				const records = root.paths.database;
				const displaced = join(root.path, "displaced-records");
				const replacement = join(root.path, "replacement-records");
				const replaceBeforeBinding = async () => {
					await rename(records, displaced);
					await mkdir(records, { mode: 0o700 });
				};
				const pages: DocumentAnnotationPage[] = [];
				const pending = root.run<unknown>((scope) => {
					const authority = bindingAuthority(root, scope, replaceBeforeBinding);
					const next = { expectedRevision: 1, operationId: newOperationId(), userComment: "Second comment" };
					const requests = {
						page: () =>
							service.page({}, authority, (page) => {
								pages.push(page);
							}),
						replay: () => service.replay(first, authority),
						"submit receipt": () => service.submit(first, authority),
						append: () => service.submit(next, authority),
					};
					return requests[action]();
				});
				try {
					await expect(pending).rejects.toBeInstanceOf(UnsafeStoreEntryError);
					expect({ pages, writes: await readdir(records) }).toStrictEqual({ pages: [], writes: [] });
				} finally {
					await rename(records, replacement);
					await rename(displaced, records);
				}
				await expect(submit(root, service, first)).resolves.toStrictEqual(receipt);
			});
		},
	);

	it("allows publication while reading annotation history", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			await submit(root, new DocumentAnnotations(root, selection), {
				expectedRevision: 0,
				operationId: newOperationId(),
				userComment: "First",
			});
			const artefact = parseIdentifier("artefact", "artefact_22222222-2222-4222-8222-222222222222");
			const unrelated = parseIdentifier("binding", "binding_22222222-2222-4222-8222-222222222222");
			assert.ok(artefact.ok);
			assert.ok(unrelated.ok);
			const publish = async () => {
				const protocol = new PublicationProtocol();
				protocol.binding = {
					...protocol.binding,
					artefactId: artefact.value,
					id: unrelated.value,
					feedback: { ...binding.feedback, bindingId: unrelated.value },
				};
				const request = publicationInput();
				const result = await root.run((scope) =>
					new Publications(root, protocol).publish(
						{
							...request,
							origin: { ...request.origin, bindingId: unrelated.value },
							request: { ...request.request, bindingId: unrelated.value },
						},
						scope,
					),
				);
				return result.version.ref;
			};
			const observed: { publication?: ReturnType<typeof publish> } = {};
			const journals = afterOperation(root, async () => {
				assert.equal(await root.locks.probe(join(root.paths.locks, "operations.lock")), "free");
				await (observed.publication ??= publish());
			});
			const service = new DocumentAnnotations(root, selection, journals);
			const operationId = newOperationId();
			await expect(
				submit(root, service, { expectedRevision: 1, operationId, userComment: "Second" }),
			).resolves.toMatchObject({ operationId, revision: 2 });
			assert.ok(observed.publication);
			await expect(observed.publication).resolves.toStrictEqual({ artefactId: artefact.value, version: 1 });
		});
	});

	it("refuses stale absence after the head advances past an uncommitted annotation", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const competing = new DocumentAnnotations(root, selection);
			await submit(root, competing, { expectedRevision: 0, operationId: newOperationId(), userComment: "First" });
			const input = { expectedRevision: 1, operationId: newOperationId(), userComment: "Interrupted" };
			const failure = new Error("Fixture stopped before approval");
			const interrupted = new DocumentAnnotations(
				root,
				selection,
				beforeApproval(root, () => {
					throw failure;
				}),
			);
			const advance = async () => {
				await expect(submit(root, interrupted, input)).rejects.toBe(failure);
				await submit(root, competing, { expectedRevision: 1, operationId: newOperationId(), userComment: "Competing" });
			};
			const observed: { advance?: Promise<void> } = {};
			const reader = afterOperation(root, async () => {
				await (observed.advance ??= advance());
			});
			const service = new DocumentAnnotations(root, selection, reader);
			await expect(submit(root, service, input)).rejects.toStrictEqual(new ReviewConflictError("revision"));
			await expect(submit(root, competing, input)).rejects.toStrictEqual(new ReviewConflictError("revision"));
			await expect(replay(root, service, input)).resolves.toBeUndefined();
			const page = await readPage(root, competing, {});
			expect({ revision: page.revision, comments: page.items.map((item) => item.userComment) }).toStrictEqual({
				revision: 2,
				comments: ["Competing", "First"],
			});
		});
	});

	it.each([
		{ action: "submit", run: submit },
		{ action: "replay", run: replay },
	])("limits $action to two head changes and returns the original receipt once stable", async ({ run }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const service = new DocumentAnnotations(root, selection);
			const competing = new DocumentAnnotations(root, selection);
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "  Original\ncomment  " };
			const receipt = await submit(root, service, input);
			let attempts = 0;
			const pending = run(root, service, input, async () => {
				assert.ok(attempts < 2);
				const expectedRevision = receipt.revision + attempts;
				attempts += 1;
				await submit(root, competing, {
					expectedRevision,
					operationId: newOperationId(),
					userComment: `Unrelated comment ${attempts}`,
				});
			});
			await expect(pending).rejects.toBeInstanceOf(DocumentAnnotationSubmissionUnverifiedError);
			expect(attempts).toBe(2);
			await expect(run(root, service, input)).resolves.toStrictEqual(receipt);
			const page = await readPage(root, service, {});
			expect({ revision: page.revision, comments: page.items.map(({ userComment }) => userComment) }).toStrictEqual({
				revision: 3,
				comments: ["Unrelated comment 2", "Unrelated comment 1", input.userComment],
			});
		});
	});

	it("recovers the exact receipt if confirmation fails after commit", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const journal = new ReviewJournals(
				root,
				reviewQueries(root, (store) => ({
					appendReview: async (...args) => {
						await store.appendReview(...args);
						throw new Error("Lost confirmation of the annotation");
					},
				})),
			);
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Committed once" };
			const interrupted = new DocumentAnnotations(root, selection, journal);
			const receipt = await submit(root, interrupted, input);
			const reopened = new DocumentAnnotations(root, selection);
			await expect(submit(root, reopened, input)).resolves.toStrictEqual(receipt);
			await expect(readPage(root, reopened, {})).resolves.toStrictEqual({
				revision: 1,
				items: [
					{
						id: receipt.annotationId,
						ref: version.ref,
						kind: "document",
						userComment: input.userComment,
						submittedFrom: "trusted-shell",
					},
				],
			});
			const edit = {
				action: "edit",
				annotationId: receipt.annotationId,
				operationId: newOperationId(),
				userComment: "Edited once",
				expectedRevision: 1,
			};
			const revised = await root.run((scope) => interrupted.revise(edit, bindingAuthority(root, scope)));
			expect(revised).toStrictEqual({ operationId: edit.operationId, annotationId: receipt.annotationId, revision: 2 });
			await expect(root.run((scope) => reopened.revise(edit, bindingAuthority(root, scope)))).resolves.toStrictEqual(
				revised,
			);
		});
	});

	it("preserves both failures when an Add loses its reply and the receipt lookup fails", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const { journal, lost, unavailable } = lostReceiptJournal(root);
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Committed once" };
			const [result] = await Promise.allSettled([
				submit(root, new DocumentAnnotations(root, selection, journal), input),
			]);
			assert.equal(result.status, "rejected");
			assert.ok(result.reason instanceof AggregateError);
			expect(result.reason.errors).toStrictEqual([lost, unavailable]);
			const reader = new DocumentAnnotations(root, selection);
			const receipt = await replay(root, reader, input);
			assert.ok(receipt);
			await expect(submit(root, reader, input)).resolves.toStrictEqual(receipt);
		});
	});

	it("reads only committed annotations, and only in the annotation journal for the same owner", async () => {
		await withReferenceStore(async (root) => {
			const failure = new Error("Fixture stopped before approval");
			const owner = {
				sessionId: "session",
				workspaceId: "workspace",
				branchId: "annotation-scope",
				bindingId: binding.id,
			};
			const blocked = beforeApproval(root, () => {
				throw failure;
			});
			const operationId = newOperationId();
			const request = { limit: 1, continuation: undefined };
			const { snapshot: initial } = await root.run((scope) => blocked.inspectDocumentPage(owner, scope, request));
			const { scope: id } = initial.head;
			const annotationId = reviewAnnotationId(id, operationId);
			const { ref } = allocation;
			const commit: ReviewCommit = {
				schemaVersion: 1,
				scope: id,
				operation: { operationId, revision: 1, digest: "1".repeat(64), action: "submit", annotationId },
				ref,
				bindingGeneration: binding.generation,
				submitted: {
					bindingGeneration: binding.generation,
					anchor: { kind: "document" },
					submissionPoint: { leafDigest: "3".repeat(64), ancestryDigest: "2".repeat(64) },
					annotation: {
						id: annotationId,
						ref,
						userComment: "Only committed text is visible",
						kind: "document",
						submittedFrom: "trusted-shell",
					},
				},
			};
			const pending = root.run((scope) =>
				initial.run(scope, (opened) => opened.append(commit, requireCurrent, requireCurrent)),
			);
			await expect(pending).rejects.toBe(failure);
			const journal = new ReviewJournals(root);
			const idOfStagedRecord = reviewDigest(commit);
			const unissued = { token: idOfStagedRecord, id: idOfStagedRecord, revision: 1 };
			await expect(
				root.run((scope) => journal.inspectDocumentPage(owner, scope, { limit: 1, continuation: unissued })),
			).rejects.toMatchObject({ name: "InputValidationError" });
			await root.run(async (scope) => {
				const { snapshot } = await journal.inspectDocumentPage(owner, scope, request);
				await snapshot.run(scope, (opened) => opened.append(commit, requireCurrent, requireCurrent));
			});
			const { page } = await root.run((scope) => journal.inspectDocumentPage(owner, scope, request));
			const { page: other } = await root.run((scope) =>
				journal.inspectDocumentPage({ ...owner, branchId: "another" }, scope, request),
			);
			expect({ page, other }).toStrictEqual({ page: { items: [commit.submitted] }, other: { items: [] } });
		});
	});

	it("reads only the requested comments and retains the original version", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const reads: unknown[] = [];
			const journals = new ReviewJournals(
				root,
				reviewQueries(root, (store) => ({
					reviewSubmissions: async (...args) => {
						const page = await store.reviewSubmissions(...args);
						reads.push(...page.entries.map(({ value }) => value.submitted.submissionPoint));
						return page;
					},
				})),
			);
			const selection = annotationSelection(version.ref);
			const { leafId, ancestryDigest } = selection.key.point;
			const submissionPoint = { leafDigest: reviewDigest(["pi-artefacts:annotation-leaf:v1", leafId]), ancestryDigest };
			const service = new DocumentAnnotations(root, selection, journals);
			await pMap(
				[0, 1, 2, 3, 4, 5],
				(revision) => {
					const input = {
						expectedRevision: revision,
						operationId: newOperationId(),
						userComment: `Comment ${revision}`,
					};
					return submit(root, service, input);
				},
				{ concurrency: 1 },
			);
			const page = (input: unknown) => readPage(root, service, input);
			const first = await page({ limit: 1 });
			assert.ok(first.nextCursor !== undefined);
			const second = await page({ limit: 1, cursor: first.nextCursor });
			assert.ok(second.nextCursor !== undefined);
			reads.length = 0;
			const third = await page({ limit: 1, cursor: second.nextCursor });
			const checked = reads.splice(0);
			const repeated = await page({ limit: 1, cursor: second.nextCursor });
			const { records } = await root.run((scope) =>
				new RetainedReferences(root).run(scope, (fence) => fence.inspect()),
			);
			const claim = records.find(({ owner }) => owner.kind === "review-composition");
			expect({
				comments: third.items.map(({ userComment }) => userComment),
				repeated,
				originals: checked,
				repeatedReads: reads,
				retained: claim?.target,
			}).toStrictEqual({
				comments: ["Comment 3"],
				repeated: third,
				originals: [submissionPoint],
				repeatedReads: [submissionPoint],
				retained: { kind: "published", ref: version.ref, libraryBundleId: version.libraryBundleId },
			});
		});
	});
});
