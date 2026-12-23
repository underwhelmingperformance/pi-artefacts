import assert from "node:assert/strict";
import { readdir, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { setImmediate } from "node:timers/promises";

import pMap from "p-map";
import { describe, expect, it, vi } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { VersionRef } from "../../src/api/types.ts";
import { reviewAnnotationId, ReviewConflictError, reviewDigest } from "../../src/domain/review-journal.ts";
import type { ReplyPage } from "../../src/domain/review-reply.ts";
import { STATIC_HTML_LIMITS } from "../../src/export/static-html-types.ts";
import { transformReviewRendition } from "../../src/export/static-html.ts";
import type { ReviewContent } from "../../src/export/static-html.ts";
import { ExactReviewSession } from "../../src/pi/exact-review-session.ts";
import { commentPageSize } from "../../src/protocol/viewer-comments.ts";
import { InertPreviewError } from "../../src/server/inert-preview.ts";
import type { LocalApprovalResponse } from "../../src/server/local-approval-view.ts";
import { listenNodeLocalApproval } from "../../src/server/node-local-approval.ts";
import { originalRendition } from "../../src/server/original-pin.ts";
import { PrivateReviewFormError } from "../../src/server/private-review-form.ts";
import type { ConfirmViewerReviewPairing } from "../../src/server/private-review-pairing.ts";
import { ViewerComments } from "../../src/server/viewer-comments.ts";
import type { RunViewerComments } from "../../src/server/viewer-comments.ts";
import { DocumentAnnotationSubmissionUnverifiedError } from "../../src/service/document-annotations.ts";
import { nodeKernelLockIo } from "../../src/storage/kernel-lock-io.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { PublishedReads } from "../../src/storage/published-reads.ts";
import { ReviewJournals } from "../../src/storage/review-journals.ts";
import type { ReviewJournalOptions } from "../../src/storage/review-journals.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { allocation, binding } from "../domain/storage-model-fixtures.ts";
import { elements, htmlElement } from "../render/fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "../storage/retained-reference-fixtures.ts";
import { reviewQueries } from "../storage/review-queries.ts";
import { publishedPreviewFixture } from "./published-preview-fixture.ts";

const origin = new URL("http://127.0.0.1:4321");
const capability = "a".repeat(64);
const ticket = "b".repeat(64);
const code = "cccc0001";
const replacementTicket = "d".repeat(64);
const replacementCode = "eeee0002";
const replacementCapability = "f".repeat(64);
function operationId(last: string) {
	const parsed = parseIdentifier("operation", `operation_12345678-1234-4234-8234-123456789ab${last}`);
	assert.ok(parsed.ok);
	return parsed.value;
}
function feedbackBatchId(last: string) {
	const parsed = parseIdentifier("batch", `batch_12345678-1234-4234-8234-123456789ab${last}`);
	assert.ok(parsed.ok);
	return parsed.value;
}
const operation = operationId("c");
const nextOperation = operationId("d");
const unavailable = { kind: "error", reason: "unavailable" };

type Session = Parameters<Parameters<RunViewerComments>[1]>[0]["session"];
type Delivery = (
	signal: Readonly<AbortSignal> | undefined,
	result: LocalApprovalResponse,
	disconnected: Readonly<AbortSignal>,
) => Promise<boolean>;

function transport() {
	const responses = new Map<Readonly<AbortSignal>, boolean>();
	const deliver: Delivery = (_signal, _result, disconnected) => {
		const sent = !disconnected.aborted;
		responses.set(disconnected, sent);
		return Promise.resolve(sent);
	};
	return { deliver, responses };
}

function nativeHistoricalHeadBarrier(
	root: StoreRoot,
	historical: string,
): {
	readonly options: ReviewJournalOptions;
	readonly arm: () => void;
	readonly entered: Promise<Readonly<AbortSignal>>;
	readonly release: () => void;
	readonly drained: () => boolean;
} {
	const entered = Promise.withResolvers<Readonly<AbortSignal>>();
	const release = Promise.withResolvers<void>();
	let armed = false;
	let drained = false;
	return {
		options: reviewQueries(root, (store, scope) => ({
			reviewHead: async (scopeId) => {
				const head = await store.reviewHead(scopeId);
				if (armed && `review-${scopeId}.lock` === historical) {
					armed = false;
					assert.ok(scope.signal instanceof AbortSignal);
					entered.resolve(scope.signal);
					await release.promise;
					drained = true;
				}
				return head;
			},
		})),
		arm: () => {
			armed = true;
		},
		entered: entered.promise,
		release: release.resolve,
		drained: () => drained,
	};
}

function nativeReferenceCloseBarrier() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let armed = false;
	const locks = new KernelLocks(undefined, undefined, {
		...nodeKernelLockIo,
		open: async (path, flags, mode) => {
			const handle = await nodeKernelLockIo.open(path, flags, mode);
			if (basename(path) !== "references.lock") {
				return handle;
			}
			return {
				fd: handle.fd,
				stat: handle.stat.bind(handle),
				close: async () => {
					if (armed) {
						armed = false;
						entered.resolve();
						await release.promise;
					}
					await handle.close();
				},
			};
		},
	});
	return {
		locks,
		entered: entered.promise,
		arm: (status: number) => {
			armed = status === 200;
		},
		release: release.resolve,
	};
}

function pairedDrainTransport(ioDrained: () => boolean) {
	const reading = new AbortController().signal;
	const closing = new AbortController().signal;
	const deliveries: { status: number; reply: unknown; ioDrained: boolean }[] = [];
	const deliver: Delivery = (_signal, { status, body }, connection) => {
		if (connection === reading || connection === closing) {
			deliveries.push({ status, reply: JSON.parse(body) as unknown, ioDrained: ioDrained() });
		}
		return Promise.resolve(!connection.aborted);
	};
	return { reading, closing, deliveries, deliver };
}

function pauseResponse(deliver: Delivery, connection: Readonly<AbortSignal>) {
	const responding = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const delivery: Delivery = async (...args) => {
		if (args[2] === connection) {
			responding.resolve();
			await release.promise;
		}
		return deliver(...args);
	};
	return { deliver: delivery, responding: responding.promise, resume: release.resolve };
}

function fixture(
	deliver?: Delivery,
	admit?: (signal: Readonly<AbortSignal>) => Promise<void>,
	extraTokens: readonly string[] = [],
	content?: ReviewContent,
	annotations?: Session | NonNullable<Session["earlierAnnotations"]>,
	viewerOrigin = origin,
	quotePlacement?: Pick<Session, "originalAnnotation" | "confirmEarlierQuote">,
) {
	const revoked = new AbortController();
	const pairing = Promise.withResolvers<ConfirmViewerReviewPairing>();
	const expiry = Promise.withResolvers<() => void>();
	const removePairing = vi.fn<() => void>();
	const onOffer = vi.fn<(candidate: string | undefined) => void>();
	const pairingBinding = vi.fn<Session["withAnnotationPairingBinding"]>((effect, authority) => {
		authority.requireCurrent();
		effect();
		return Promise.resolve();
	});
	let revision = 0;
	const commits = new Set<string>();
	const requireDelivery = vi.fn<Session["requireDelivery"]>(() => {
		revoked.signal.throwIfAborted();
	});
	const submit = vi.fn<Session["submitDocument"]>(async (input, authority) => {
		authority.requireCurrent();
		if (!commits.has(input.operationId)) {
			if (input.expectedRevision !== revision) {
				throw new ReviewConflictError("revision");
			}
			commits.add(input.operationId);
			revision++;
		}
		await Promise.resolve();
		return { operationId: input.operationId, revision };
	});
	const readDraft = vi.fn<Session["read"]>();
	const earlierDraft = vi.fn<Session["earlierDraft"]>();
	const mutateDraft = vi.fn<Session["mutate"]>();
	const feedback = vi.fn<Session["feedback"]>();
	const replies = vi.fn<Session["replies"]>();
	const recipient = { canSend: false };
	const replay = vi.fn<Session["replayDocument"]>();
	const read = vi.fn<Session["documentAnnotations"]>(async (_input, authority, present) => {
		await Promise.resolve();
		authority.requireCurrent();
		const page = { items: [], revision };
		present(page);
		return page;
	});
	const tokens = [
		capability,
		ticket,
		"c".repeat(64),
		replacementTicket,
		"e".repeat(64),
		replacementCapability,
		...extraTokens,
	].values();
	const operations = [operation, nextOperation, operationId("e"), operationId("f"), operationId("0")].values();
	const session =
		typeof annotations === "object"
			? annotations
			: {
					requireDelivery,
					canSaveDrafts: true,
					destination: "Harbour review",
					get canSend() {
						return recipient.canSend;
					},
					viewerDraftSelection: {
						owner: "0".repeat(64),
						ref: allocation.ref,
						expectedBindingGeneration: binding.generation,
					},
					read: readDraft,
					earlierDraft,
					mutate: mutateDraft,
					withAnnotationPairingBinding: pairingBinding,
					documentAnnotations: read,
					feedback,
					replies,
					...(annotations === undefined ? {} : { earlierAnnotations: annotations }),
					...quotePlacement,
					replayDocument: replay,
					reviseDocument: vi.fn<Session["reviseDocument"]>((input) =>
						Promise.resolve({ operationId: input.operationId, revision: input.expectedRevision + 1 }),
					),
					replayDocumentRevision: vi.fn<Session["replayDocumentRevision"]>(),
					submitDocument: submit,
				};
	const run = vi.fn<RunViewerComments>(async (signal, use) => {
		await admit?.(signal);
		signal.throwIfAborted();
		await use({
			session,
			signal: AbortSignal.any([signal, revoked.signal]),
			onOffer,
			onPairing: (confirm) => {
				pairing.resolve(confirm);
				return removePairing;
			},
		});
	});
	const viewer = new ViewerComments(
		viewerOrigin.origin,
		{
			monotonicNow: () => 0,
			scheduleExpiry: (expire) => {
				expiry.resolve(expire);
				return () => {};
			},
			capability: () => tokens.next().value ?? "",
			newOperationId: () => {
				const next = operations.next();
				assert.ok(next.done !== true);
				return next.value;
			},
			run,
		},
		content,
		session.earlierAnnotations !== undefined,
	);
	const confirmCode = async (value = code) => (await pairing.promise)(value);
	return {
		viewer,
		confirmCode,
		confirm: async (value = code) => {
			const result = await confirmCode(value);
			return typeof result === "object" ? result.isCurrent() || undefined : result;
		},
		pairingBinding,
		onOffer,
		removePairing,
		expire: async () => {
			const expire = await expiry.promise;
			expire();
		},
		revoke: (kind: "authority" | "binding" = "authority") => {
			revoked.abort(new ReviewConflictError(kind));
		},
		read,
		readDraft,
		earlierDraft,
		mutateDraft,
		recipient,
		feedback,
		replies,
		replay,
		submit,
		requireDelivery,
		run,
		async start(preparedTicket = ticket) {
			assert.deepEqual(await this.post({ action: "prepare" }), { kind: "prepared", ticket: preparedTicket });
			return this.post({ action: "start", ticket: preparedTicket });
		},
		advance: () => {
			revision++;
		},
		async post(fields: Readonly<Record<string, string>>, disconnected = new AbortController().signal) {
			const { handled, response } = this.request(fields, disconnected);
			await handled;
			const result = await response;
			const parsed: unknown = JSON.parse(result.body);
			return parsed;
		},
		request(fields: Readonly<Record<string, string>>, disconnected = new AbortController().signal) {
			const body = new URLSearchParams(fields).toString();
			const response = Promise.withResolvers<LocalApprovalResponse>();
			const handled = viewer.handle({
				method: "POST",
				target: "/viewer/comments",
				disconnected,
				rawHeaders: [
					"Host",
					viewerOrigin.host,
					"Origin",
					viewerOrigin.origin,
					"Content-Type",
					"application/x-www-form-urlencoded",
					"Content-Length",
					String(body.length),
				],
				readBody: () => Promise.resolve(body),
				respond: (result, signal?: Readonly<AbortSignal>) => {
					response.resolve(result);
					return deliver?.(signal, result, disconnected) ?? Promise.resolve(!disconnected.aborted);
				},
			});
			return { handled, response: response.promise };
		},
	};
}

function nativeReviewSession(root: StoreRoot, ref: VersionRef, journals?: ReviewJournals, canSaveDrafts = true) {
	const { signal } = new AbortController();
	const proof = {
		ancestors: [],
		point: {
			file: { path: "/fixture/session.jsonl", dev: "1", ino: "2", birthtimeNs: "3" },
			point: { leafId: "persisted-leaf", ancestryDigest: "f".repeat(64), sessionId: "session" },
		},
		recheck: (): undefined => {},
	};
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
	return new ExactReviewSession(
		root,
		{
			key: { ...proof.point, bindingId: binding.id, ref },
			generation: binding.generation,
			workspaceId: "workspace",
			selectedVersion: ref,
			canSaveDrafts,
		},
		{
			signal,
			requireOrigin: () => {
				signal.throwIfAborted();
			},
			observe: () => Promise.resolve(proof),
			useBinding: (scope, use) =>
				namespace.withCommittedBindingAdvances(binding, scope, (_advances, locked) => use(locked)),
		},
		proof,
		journals,
	);
}

async function savedDocumentId(session: Readonly<ExactReviewSession>) {
	const page = await session.documentAnnotations(
		{ limit: 1 },
		{
			signal: session.signal,
			requireCurrent: () => {
				session.requireDelivery();
			},
		},
	);
	const [item] = page.items;
	assert.ok(item?.kind === "document");
	return item.id;
}

const totalContext = { text: "Total", digest: "c".repeat(64), unique: false };

async function seedNativeEarlierPin(root: StoreRoot, ref: VersionRef, comment: string, nodeId = "1".repeat(64)) {
	const session = nativeReviewSession(root, ref);
	const { annotationId } = await session.submitDocument(
		{
			operationId: operation,
			expectedRevision: 0,
			userComment: comment,
			pin: {
				kind: "pin",
				context: totalContext,
				structure: "f".repeat(64),
				nodeId,
				position: { x: 0.2, y: 0.75 },
			},
		},
		{
			signal: session.signal,
			requireCurrent: () => {
				session.requireDelivery();
			},
		},
	);
	assert.ok(annotationId !== undefined);
	return { kind: "pin", annotationId, comment, version: ref.version };
}

interface LoopbackReviewRequest {
	readonly inspected: PromiseWithResolvers<void>;
	readonly settled: PromiseWithResolvers<void>;
	readonly started: (result: LocalApprovalResponse) => void;
}

async function loopbackReview(session: Readonly<Session>) {
	const dispatch: { next?: LoopbackReviewRequest } = {};
	const listener = await listenNodeLocalApproval(async (exchange) => {
		const { next: request } = dispatch;
		assert.ok(request !== undefined);
		delete dispatch.next;
		try {
			await viewer.handle({
				...exchange,
				readBody: (length) => {
					const body = exchange.readBody(length);
					// The paired handler makes its admission decision in the continuation of this body read.
					void body.then(
						(read) => {
							queueMicrotask(request.inspected.resolve);
							return read;
						},
						() => {},
					);
					return body;
				},
				respond: (result, signal) => {
					const delivery = exchange.respond(result, signal);
					request.started(result);
					return delivery;
				},
			});
		} finally {
			request.settled.resolve();
		}
	}, PrivateReviewFormError);
	const { viewer, confirm } = fixture(undefined, undefined, [], undefined, session, new URL(listener.origin));
	const pending: Promise<unknown>[] = [];
	function post(fields: Readonly<Record<string, string>>, afterReplyStarted?: (status: number) => void) {
		assert.equal(dispatch.next, undefined);
		const inspected = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<void>();
		let responding = false;
		dispatch.next = {
			inspected,
			settled,
			started: ({ status }) => {
				responding = true;
				afterReplyStarted?.(status);
			},
		};
		const reply = (async () => {
			const response = await fetch(new URL("/viewer/comments", listener.origin), {
				method: "POST",
				headers: { Origin: listener.origin, Connection: "close", "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(fields),
			});
			const body: unknown = await response.json();
			return { status: response.status, body };
		})();
		pending.push(Promise.allSettled([reply]));
		return {
			reply,
			settled: settled.promise,
			async replyDuringAdmission() {
				await Promise.race([inspected.promise, reply]);
				return responding ? reply : undefined;
			},
		};
	}
	return {
		post,
		async exchange(fields: Readonly<Record<string, string>>) {
			const { reply, settled } = post(fields);
			const response = await reply;
			await settled;
			return response;
		},
		confirm,
		async close() {
			await Promise.all([viewer.close(), listener.close()]);
			await Promise.all(pending);
		},
	};
}

function blockedAdmission() {
	const opening = Promise.withResolvers<void>();
	const cancelled = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { deliver, responses } = transport();
	const review = fixture(deliver, (signal) => {
		signal.addEventListener(
			"abort",
			() => {
				cancelled.resolve();
			},
			{ once: true },
		);
		opening.resolve();
		return release.promise;
	});
	return { review, responses, opening: opening.promise, cancelled: cancelled.promise, release: release.resolve };
}

function replyId() {
	const id = parseIdentifier("reply", "reply_12345678-1234-8234-8234-123456789abc");
	assert.ok(id.ok);
	return id.value;
}

function replyPage(page: ReplyPage): Session["replies"] {
	return (_id, _before, _limit, authority, present) => {
		authority.requireCurrent();
		present(page);
		return Promise.resolve(page);
	};
}

describe("viewer feedback", () => {
	const first = reviewAnnotationId("fixture", operation);
	const second = reviewAnnotationId("fixture", nextOperation);
	const reserved = reviewAnnotationId("fixture", operationId("e"));
	const delivered = reviewAnnotationId("fixture", operationId("f"));
	const batchId = feedbackBatchId("c");
	const pending = { batchId: feedbackBatchId("f"), status: "pending" } as const;
	const sent = { batchId: feedbackBatchId("e"), status: "sent" } as const;
	const send = { action: "send", operation, capability, revision: "4", annotationIds: [second, first].join(",") };
	const check = { action: "check-send", capability, batchId: pending.batchId };
	const retry = { ...check, action: "retry-send" };
	const released = { status: "released" } as const;
	const stale = { kind: "error", reason: "stale" };
	const conflict = { kind: "error", reason: "conflict" };

	function feedbackReview(deliver?: Delivery) {
		const review = fixture(deliver);
		review.recipient.canSend = true;
		const annotation = { kind: "document", ref: allocation.ref, submittedFrom: "trusted-shell" } as const;
		const page = {
			revision: 4,
			items: [
				{ ...annotation, id: first, userComment: "First" },
				{ ...annotation, id: second, userComment: "Second" },
				{ ...annotation, id: reserved, userComment: "Reserved", feedback: pending },
				{ ...annotation, id: delivered, userComment: "Sent", feedback: sent },
			],
		} as const;
		review.read.mockImplementation((_input, authority, present) => {
			authority.requireCurrent();
			present(page);
			return Promise.resolve(page);
		});
		return {
			...review,
			async pair() {
				await review.start();
				assert.strictEqual(await review.confirm(), true);
				return review.post({ action: "pair", ticket });
			},
		};
	}

	const feedbackPage = {
		kind: "page",
		capability,
		operation,
		canSend: true,
		destination: "Harbour review",
		revision: 4,
		comments: [
			{ kind: "document", annotationId: first, comment: "First" },
			{ kind: "document", annotationId: second, comment: "Second" },
			{ kind: "document", annotationId: reserved, comment: "Reserved", feedback: pending },
			{ kind: "document", annotationId: delivered, comment: "Sent", feedback: sent },
		],
	};

	it.each([
		{ revision: 3, added: {} },
		{ revision: 4, added: { addedAnnotationId: second } },
	])("identifies a private comment only at its added revision ($revision)", async ({ revision, added }) => {
		const review = feedbackReview();
		try {
			await review.pair();
			const prior = operationId("0");
			review.replay.mockResolvedValueOnce({ operationId: prior, revision, annotationId: second });
			const result = await review.post({
				action: "add",
				operation: prior,
				capability,
				revision: String(revision - 1),
				comment: "Second",
			});
			expect(result).toStrictEqual({ ...feedbackPage, saved: true, ...added });
		} finally {
			await review.viewer.close();
		}
	});

	it("reports the feedback batch for each selected comment", async () => {
		const review = feedbackReview();
		try {
			await expect(review.pair()).resolves.toStrictEqual(feedbackPage);
		} finally {
			await review.viewer.close();
		}
	});

	const thread = { action: "replies", capability, annotationId: delivered };
	const receipt = {
		bindingId: binding.id,
		batchId: sent.batchId,
		annotationId: delivered,
		operationId: operation,
		replyId: replyId(),
		text: "<p>Reply</p>\n",
	};

	it("returns only the reply text and continuation for a sent comment on the delivered page", async () => {
		const review = feedbackReview();
		try {
			review.recipient.canSend = false;
			await review.pair();
			review.replies
				.mockImplementationOnce(replyPage({ items: [receipt], next: receipt.replyId }))
				.mockImplementationOnce(replyPage({ items: [] }));
			expect({
				private: await review.post({ ...thread, annotationId: first }),
				pending: await review.post({ ...thread, annotationId: reserved }),
				unseen: await review.post({ ...thread, annotationId: reviewAnnotationId("other", operation) }),
				unpaired: await review.post({ ...thread, capability: replacementCapability }),
				newest: await review.post(thread),
				older: await review.post({ ...thread, before: receipt.replyId }),
				requests: review.replies.mock.calls.map(([annotationId, before, limit]) => ({ annotationId, before, limit })),
			}).toStrictEqual({
				private: stale,
				pending: stale,
				unseen: stale,
				unpaired: unavailable,
				newest: { kind: "replies", comments: [receipt.text], next: receipt.replyId },
				older: { kind: "replies", comments: [] },
				requests: [
					{ annotationId: delivered, before: undefined, limit: commentPageSize },
					{ annotationId: delivered, before: receipt.replyId, limit: commentPageSize },
				],
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("reads the original sent thread only while its earlier page is delivered", async () => {
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const row = { kind: "document", version: 1, annotationId: delivered, comment: "Question" } as const;
		const prior = {
			version: row.version,
			annotationId: row.annotationId,
			comment: row.comment,
			match: { kind: row.kind },
			resolvedAgainst: { artefactId: binding.artefactId, version: 2 },
			bindingGeneration: binding.generation,
			feedback: sent,
		} as const;
		let items = [prior, { ...prior, annotationId: reserved, feedback: pending }];
		const review = fixture(deliver, undefined, [], {}, (_input, authority, _targets, present) => {
			authority.requireCurrent();
			const page = { items };
			present(page);
			return Promise.resolve(page);
		});
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			const earlier = { action: "earlier", capability, view: "1".repeat(64) };
			review.replies.mockImplementation(replyPage({ items: [receipt] }));
			deliver.mockResolvedValueOnce(false);
			await review.post(earlier);
			const lost = await review.post(thread);
			const shown = await review.post(earlier);
			const result = await review.post(thread);
			const unconfirmed = await review.post({ ...thread, annotationId: reserved });
			items = [];
			await review.post(earlier);
			expect({
				lost,
				unconfirmed,
				shown,
				result,
				replaced: await review.post(thread),
				requests: review.replies.mock.calls.map(([source]) => source),
			}).toStrictEqual({
				lost: stale,
				unconfirmed: stale,
				shown: {
					kind: "earlier",
					pins: [
						{ ...row, delivery: "sent" },
						{ ...row, annotationId: reserved, delivery: "pending" },
					],
				},
				result: { kind: "replies", comments: [receipt.text] },
				replaced: stale,
				requests: [prior],
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("changes the readable threads only when a new comment page reaches the viewer", async () => {
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const review = feedbackReview(deliver);
		try {
			await review.pair();
			review.read.mockImplementation((_input, _authority, present) => {
				const page = { items: [], revision: 4 };
				present(page);
				return Promise.resolve(page);
			});
			review.replies.mockImplementation(replyPage({ items: [receipt] }));
			const read = { action: "read", capability, cursor: "older" };
			deliver.mockResolvedValueOnce(false);
			await review.post(read);
			const lost = await review.post(thread);
			await review.post(read);
			expect({ lost, replaced: await review.post(thread) }).toStrictEqual({
				lost: { kind: "replies", comments: [receipt.text] },
				replaced: stale,
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("withholds replies if the binding changes before delivery", async () => {
		const review = feedbackReview();
		try {
			await review.pair();
			review.replies.mockRejectedValueOnce(new ReviewConflictError("binding"));
			await expect(review.post(thread)).resolves.toStrictEqual({ kind: "error", reason: "binding-changed" });
		} finally {
			await review.viewer.close();
		}
	});

	it.each([{ annotationId: reserved }, { batchId: pending.batchId }])(
		"withholds replies for a different thread %j",
		async (change) => {
			const review = feedbackReview();
			try {
				await review.pair();
				review.replies.mockImplementation(replyPage({ items: [{ ...receipt, ...change }] }));
				await expect(review.post(thread)).resolves.toStrictEqual(stale);
			} finally {
				await review.viewer.close();
			}
		},
	);

	it("refuses a different selection or mutation for the same stale Send", async () => {
		const review = feedbackReview();
		try {
			await review.pair();
			review.feedback.mockRejectedValueOnce(new ReviewConflictError("revision"));
			expect({
				unseen: await review.post({ ...send, annotationIds: reviewAnnotationId("other", operation) }),
				reserved: await review.post({ ...send, annotationIds: [first, reserved].join(",") }),
				delivered: await review.post({ ...send, annotationIds: delivered }),
				old: await review.post({ ...send, revision: "3" }),
				unissued: await review.post({ ...send, operation: nextOperation }),
				original: await review.post(send),
				replay: await review.post(send),
				changed: await review.post({ ...send, annotationIds: second }),
				add: await review.post({ action: "add", capability, operation, revision: "4", comment: "Other" }),
				attempts: review.feedback.mock.calls.map(([input]) => input),
			}).toStrictEqual({
				unseen: stale,
				reserved: stale,
				delivered: stale,
				old: stale,
				unissued: stale,
				original: stale,
				replay: stale,
				changed: conflict,
				add: conflict,
				attempts: [{ action: "send", batchId, expectedRevision: 4, annotationIds: [second, first] }],
			});
		} finally {
			await review.viewer.close();
		}
	});

	it.each(["started", "not-started"] as const)("reports a delivered Ask Pi request once (%s)", async (reply) => {
		const review = feedbackReview();
		const ask = { ...send, action: "ask" };
		try {
			await review.pair();
			review.feedback.mockResolvedValueOnce({ status: "sent", reply });
			expect({
				result: await review.post(ask),
				retry: await review.post(ask),
				requests: review.feedback.mock.calls.map(([input]) => input),
			}).toStrictEqual({
				result: { kind: "feedback", status: reply },
				retry: unavailable,
				requests: [{ action: "ask", batchId, expectedRevision: 4, annotationIds: [second, first] }],
			});
		} finally {
			await review.viewer.close();
		}
	});

	it.each(["sent", "pending"] as const)("reports %s after Pi advances the branch and ends pairing", async (status) => {
		const review = feedbackReview();
		try {
			await review.pair();
			review.feedback.mockImplementationOnce((_input, authority) => {
				authority.requireCurrent();
				review.revoke();
				return Promise.resolve({ status });
			});
			await expect(review.post(send)).resolves.toStrictEqual({ kind: "feedback", status });
			await expect(review.post(send)).resolves.toStrictEqual(unavailable);
			expect(review.feedback.mock.calls.map(([input]) => input)).toStrictEqual([
				{ action: "send", batchId, expectedRevision: 4, annotationIds: [second, first] },
			]);
		} finally {
			await review.viewer.close();
		}
	});

	it("ends pairing on an uncertain delivery without reporting failure or resubmitting", async () => {
		const review = feedbackReview();
		try {
			await review.pair();
			review.feedback.mockRejectedValueOnce(new Error("Private feedback"));
			await expect(review.post(send)).resolves.toStrictEqual({ kind: "feedback", status: "pending" });
			await expect(review.post(send)).resolves.toStrictEqual(unavailable);
			expect(review.feedback.mock.calls.map(([input]) => input)).toStrictEqual([
				{ action: "send", batchId, expectedRevision: 4, annotationIds: [second, first] },
			]);
		} finally {
			await review.viewer.close();
		}
	});

	it("checks the binding before confirming that the comments are private again", async () => {
		const review = feedbackReview();
		try {
			await review.pair();
			review.feedback.mockResolvedValueOnce(released);
			review.pairingBinding.mockRejectedValueOnce(new ReviewConflictError("binding"));
			await expect(review.post(check)).resolves.toStrictEqual({ kind: "error", reason: "binding-changed" });
		} finally {
			await review.viewer.close();
		}
	});

	it("ends pairing after a lost Send response without attempting a second response", async () => {
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const review = feedbackReview(deliver);
		try {
			await review.pair();
			deliver.mockClear().mockRejectedValueOnce(new Error("Disconnected"));
			review.feedback.mockResolvedValueOnce({ status: "sent" });
			await review.post(send);
			expect(deliver.mock.calls.map(([, response]) => JSON.parse(response.body) as unknown)).toStrictEqual([
				{ kind: "feedback", status: "sent" },
			]);
			await expect(review.post(send)).resolves.toStrictEqual(unavailable);
		} finally {
			await review.viewer.close();
		}
	});

	it("refuses Retry and a queued Send while confirming release of a pending batch", async () => {
		const connection = new AbortController().signal;
		const delivery = pauseResponse(transport().deliver, connection);
		const review = feedbackReview(delivery.deliver);
		try {
			await review.pair();
			review.feedback.mockResolvedValueOnce(released);
			const checking = review.post(check, connection);
			await delivery.responding;
			const early = review.post(retry);
			const queued = review.post(send);
			delivery.resume();
			await expect(Promise.all([checking, early, queued])).resolves.toStrictEqual([
				{ kind: "feedback", status: "released" },
				{ kind: "error", reason: "invalid" },
				stale,
			]);
			expect(review.feedback.mock.calls.map(([input]) => input)).toStrictEqual([
				{ action: "check-send", batchId: pending.batchId },
			]);
		} finally {
			delivery.resume();
			await review.viewer.close();
		}
	});

	it("drains an active Send before acknowledging Close and reports the committed status", async () => {
		const entered = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let drained = false;
		const delivery = pairedDrainTransport(() => drained);
		const review = feedbackReview(delivery.deliver);
		try {
			await review.pair();
			review.feedback.mockImplementationOnce(async (_input, authority) => {
				authority.requireCurrent();
				authority.signal.addEventListener(
					"abort",
					() => {
						aborted.resolve();
					},
					{ once: true },
				);
				entered.resolve();
				await release.promise;
				drained = true;
				return { status: "sent" };
			});
			const sending = review.post(send, delivery.reading);
			await entered.promise;
			const closing = review.post({ action: "close", capability }, delivery.closing);
			await aborted.promise;
			release.resolve();
			await Promise.all([sending, closing]);
			expect(delivery.deliveries).toStrictEqual([
				{ status: 200, reply: { kind: "feedback", status: "sent" }, ioDrained: true },
				{ status: 200, reply: { kind: "closed" }, ioDrained: true },
			]);
		} finally {
			release.resolve();
			await review.viewer.close();
		}
	});

	it.each(["sent", "pending"] as const)("ends pairing when Check reports %s", async (status) => {
		const review = feedbackReview();
		try {
			await review.pair();
			review.feedback.mockResolvedValueOnce({ status });
			expect({
				unknown: await review.post({ ...check, batchId }),
				sent: await review.post({ ...check, batchId: sent.batchId }),
				forged: await review.post({ ...check, capability: replacementCapability }),
				checked: await review.post(check),
				replayed: await review.post(check),
				attempts: review.feedback.mock.calls.map(([input]) => input),
			}).toStrictEqual({
				unknown: stale,
				sent: stale,
				forged: unavailable,
				checked: { kind: "feedback", status },
				replayed: unavailable,
				attempts: [{ action: "check-send", batchId: pending.batchId }],
			});
		} finally {
			await review.viewer.close();
		}
	});

	it.each([true, false])(
		"requires a new page and explicit selection after release with delivery %j",
		async (deliveredReply) => {
			const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
			const review = feedbackReview(deliver);
			try {
				await review.pair();
				review.feedback.mockResolvedValueOnce(released).mockResolvedValueOnce({ status: "sent" });
				deliver.mockResolvedValueOnce(deliveredReply);
				await expect(review.post(check)).resolves.toStrictEqual({ kind: "feedback", status: "released" });
				expect({
					retry: await review.post(retry),
					repeat: await review.post(check),
					previous: await review.post(send),
					forged: await review.post({ ...send, operation: nextOperation }),
					attempts: review.feedback.mock.calls.map(([input]) => input),
				}).toStrictEqual({
					retry: { kind: "error", reason: "invalid" },
					repeat: stale,
					previous: stale,
					forged: stale,
					attempts: [{ action: "check-send", batchId: pending.batchId }],
				});

				const page = {
					revision: 4,
					items: [
						{
							kind: "document",
							ref: allocation.ref,
							submittedFrom: "trusted-shell",
							id: reserved,
							userComment: "Reserved",
						},
					],
				} as const;
				review.read.mockImplementationOnce((_input, authority, present) => {
					authority.requireCurrent();
					present(page);
					return Promise.resolve(page);
				});
				await expect(review.post({ action: "read", capability })).resolves.toStrictEqual({
					kind: "page",
					capability,
					operation: nextOperation,
					canSend: true,
					destination: "Harbour review",
					revision: 4,
					comments: [{ kind: "document", annotationId: reserved, comment: "Reserved" }],
				});
				expect({
					expired: await review.post({ ...send, annotationIds: reserved }),
					offPage: await review.post({ ...send, operation: nextOperation }),
					fresh: await review.post({ ...send, operation: nextOperation, annotationIds: reserved }),
					attempts: review.feedback.mock.calls.map(([input]) => input),
				}).toStrictEqual({
					expired: stale,
					offPage: stale,
					fresh: { kind: "feedback", status: "sent" },
					attempts: [
						{ action: "check-send", batchId: pending.batchId },
						{ action: "send", batchId: feedbackBatchId("d"), expectedRevision: 4, annotationIds: [reserved] },
					],
				});
			} finally {
				await review.viewer.close();
			}
		},
	);
});

describe("viewer comments", () => {
	it("withdraws the shortcut when another tab prepares and keeps it off after the first tab closes", async () => {
		const review = fixture();
		try {
			await review.start();
			expect(review.onOffer.mock.calls).toStrictEqual([[code]]);
			await review.post({ action: "prepare" });
			expect(review.onOffer.mock.lastCall).toStrictEqual([undefined]);
			await review.post({ action: "close", ticket });
			await expect(review.post({ action: "start", ticket: replacementTicket })).resolves.toStrictEqual({
				kind: "pair",
				ticket: replacementTicket,
				code: "eeee0002",
			});
			expect(review.onOffer.mock.calls).toStrictEqual([[code], [undefined], [undefined]]);
		} finally {
			await review.viewer.close();
		}
	});

	it("bounds outstanding Close acknowledgements without refusing a prepared tab's withdrawal", async () => {
		const tokens = Array.from({ length: 6 }, (_, index) => (index + 16).toString(16).repeat(32));
		const pendingTickets = [
			"c".repeat(64),
			replacementTicket,
			"e".repeat(64),
			replacementCapability,
			...tokens.slice(0, 4),
		];
		const release = Promise.withResolvers<boolean>();
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const reviewing = fixture(deliver, undefined, tokens);
		try {
			await expect(reviewing.post({ action: "prepare" })).resolves.toStrictEqual({ kind: "prepared", ticket });
			const closing = await pMap(
				pendingTickets,
				async (pending) => {
					await expect(reviewing.post({ action: "prepare" })).resolves.toStrictEqual({
						kind: "prepared",
						ticket: pending,
					});
					const delivery = Promise.withResolvers<void>();
					deliver.mockImplementationOnce(() => {
						delivery.resolve();
						return release.promise;
					});
					const result = reviewing.post({ action: "close", ticket: pending });
					await delivery.promise;
					return { result };
				},
				{ concurrency: 1 },
			);
			await expect(reviewing.post({ action: "prepare" })).resolves.toStrictEqual({ kind: "error", reason: "conflict" });
			await expect(reviewing.post({ action: "close", ticket })).resolves.toStrictEqual({ kind: "closed" });
			release.resolve(true);
			await expect(Promise.all(closing.map(({ result }) => result))).resolves.toStrictEqual(
				pendingTickets.map(() => ({ kind: "closed" })),
			);
			await expect(reviewing.post({ action: "prepare" })).resolves.toStrictEqual({
				kind: "prepared",
				ticket: tokens[5],
			});
		} finally {
			release.resolve(true);
			await reviewing.viewer.close();
		}
	});

	it("refuses excess Close retries while the original acknowledgement drains", async () => {
		const { review, responses, opening, cancelled, release } = blockedAdmission();
		const original = new AbortController();
		const overflow = new AbortController();
		const retries = Array.from({ length: 8 }, () => new AbortController().signal);
		const request = { action: "close", ticket };
		try {
			await expect(review.post({ action: "prepare" })).resolves.toStrictEqual({ kind: "prepared", ticket });
			const starting = review.post({ action: "start", ticket });
			await opening;
			const closing = review.post(request, original.signal);
			await cancelled;
			const waiting = retries.map((signal) => review.post(request, signal));
			const excess = review.post(request, overflow.signal);
			try {
				await expect(review.post({ action: "start", ticket })).resolves.toStrictEqual(unavailable);
				expect([overflow.signal, original.signal, ...retries].filter((signal) => responses.has(signal))).toStrictEqual([
					overflow.signal,
				]);
				await expect(excess).resolves.toStrictEqual({ kind: "error", reason: "conflict" });
			} finally {
				release();
				await Promise.all([starting, closing, excess, ...waiting]);
			}
			await expect(Promise.all([closing, ...waiting])).resolves.toStrictEqual(
				[original.signal, ...retries].map(() => ({ kind: "closed" })),
			);
		} finally {
			release();
			await review.viewer.close();
		}
	});

	it("releases a disconnected Close retry before the original acknowledgement drains", async () => {
		const { review, responses, opening, cancelled, release } = blockedAdmission();
		const original = new AbortController();
		const lost = new AbortController();
		const replacement = new AbortController();
		const overflow = new AbortController();
		const others = Array.from({ length: 7 }, () => new AbortController().signal);
		const request = { action: "close", ticket };
		try {
			await expect(review.post({ action: "prepare" })).resolves.toStrictEqual({ kind: "prepared", ticket });
			const starting = review.post({ action: "start", ticket });
			await opening;
			const closing = review.post(request, original.signal);
			await cancelled;
			const { handled } = review.request(request, lost.signal);
			let detached = false;
			const observeDisconnection = async () => {
				await handled;
				detached = true;
			};
			const disconnected = observeDisconnection();
			const waiting = others.map((signal) => review.post(request, signal));
			try {
				await expect(review.post({ action: "start", ticket })).resolves.toStrictEqual(unavailable);
				const detachedBeforeAbort = detached;
				lost.abort();
				await review.post({ action: "start", ticket });
				expect([detachedBeforeAbort, detached]).toStrictEqual([false, true]);
				const retrying = review.post(request, replacement.signal);
				const excess = review.post(request, overflow.signal);
				try {
					await expect(review.post({ action: "start", ticket })).resolves.toStrictEqual(unavailable);
					expect(
						[overflow.signal, original.signal, lost.signal, replacement.signal, ...others].filter((signal) =>
							responses.has(signal),
						),
					).toStrictEqual([overflow.signal]);
					await expect(excess).resolves.toStrictEqual({ kind: "error", reason: "conflict" });
				} finally {
					release();
					await Promise.all([retrying, excess]);
				}
				expect({
					closed: await closing,
					retried: await retrying,
					lostReplied: responses.has(lost.signal),
				}).toStrictEqual({
					closed: { kind: "closed" },
					retried: { kind: "closed" },
					lostReplied: false,
				});
			} finally {
				release();
				await Promise.all([starting, closing, disconnected, ...waiting]);
			}
		} finally {
			release();
			await review.viewer.close();
		}
	});

	it("holds Close retry slots until their HTTP responses settle", async () => {
		const original = new AbortController();
		const nextOriginal = new AbortController();
		const { deliver } = transport();
		const response = pauseResponse(deliver, original.signal);
		const nextResponse = pauseResponse(response.deliver, nextOriginal.signal);
		const retries = Array.from({ length: 8 }, () => new AbortController().signal);
		const { deliver: deliverRetries, paused } = retries.reduce<{
			readonly deliver: Delivery;
			readonly paused: readonly ReturnType<typeof pauseResponse>[];
		}>(
			(previous, signal) => {
				const pause = pauseResponse(previous.deliver, signal);
				return { deliver: pause.deliver, paused: [...previous.paused, pause] };
			},
			{ deliver: nextResponse.deliver, paused: [] },
		);
		const settle = () => {
			for (const pause of paused) {
				pause.resume();
			}
		};
		const review = fixture(deliverRetries);
		const request = { action: "close", ticket };
		const nextRequest = { action: "close", ticket: replacementTicket };
		try {
			await expect(review.post({ action: "prepare" })).resolves.toStrictEqual({ kind: "prepared", ticket });
			const closing = review.post(request, original.signal);
			await response.responding;
			const pending = retries.map((signal) => review.post(request, signal));
			let nextClosing: Promise<unknown> = Promise.resolve();
			try {
				await Promise.all(paused.map(({ responding }) => responding));
				const duringDelivery = await review.post(request);
				response.resume();
				const closed = await closing;
				const afterOriginal = await review.post(request);
				await expect(review.post({ action: "prepare" })).resolves.toStrictEqual({
					kind: "prepared",
					ticket: replacementTicket,
				});
				nextClosing = review.post(nextRequest, nextOriginal.signal);
				await nextResponse.responding;
				const whileRetriesSettle = await review.post(nextRequest);
				settle();
				const retried = await Promise.all(pending);
				const afterRetries = await review.post(nextRequest);
				nextResponse.resume();
				const nextClosed = await nextClosing;
				expect({
					duringDelivery,
					closed,
					afterOriginal,
					whileRetriesSettle,
					retried,
					afterRetries,
					nextClosed,
				}).toStrictEqual({
					duringDelivery: { kind: "error", reason: "conflict" },
					closed: { kind: "closed" },
					afterOriginal: unavailable,
					whileRetriesSettle: { kind: "error", reason: "conflict" },
					retried: retries.map(() => ({ kind: "closed" })),
					afterRetries: { kind: "closed" },
					nextClosed: { kind: "closed" },
				});
			} finally {
				response.resume();
				settle();
				nextResponse.resume();
				await Promise.all([closing, nextClosing, ...pending]);
			}
		} finally {
			await review.viewer.close();
		}
	});

	it.each(["expire", "revoke"] as const)("stops delivering after %s", async (stop) => {
		const review = fixture();
		try {
			const offer = { kind: "pair", code, ticket };
			const start = await review.start();
			const pending = await review.post({ action: "pair", ticket });
			assert.strictEqual(review.read.mock.calls.length, 0);
			assert.strictEqual(await review.confirm(), true);
			const paired = await review.post({ action: "pair", ticket });
			await review[stop]();
			const revoked = await review.post({ action: "read", capability });
			expect({ start, pending, paired, revoked, reads: review.read.mock.calls.length }).toStrictEqual({
				start: offer,
				pending: offer,
				paired: { kind: "page", capability, operation, revision: 0, comments: [] },
				revoked: unavailable,
				reads: 1,
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("requires reopening when a local advance cancels a paired review", async () => {
		const review = fixture();
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			review.revoke("binding");
			const read = await review.post({ action: "read", capability });
			const start = await review.post({ action: "prepare" });
			expect({ read, start }).toStrictEqual({
				read: { kind: "error", reason: "binding-changed" },
				start: { kind: "error", reason: "binding-changed" },
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("admits Add after the first page's native work drains", async () => {
		const delivered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const review = fixture(deliver);
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			const page = review.read.getMockImplementation();
			assert.ok(page !== undefined);
			review.read.mockImplementationOnce(async (...args) => {
				const result = await page(...args);
				await release.promise;
				return result;
			});
			deliver.mockImplementationOnce(() => {
				delivered.resolve();
				return Promise.resolve(true);
			});
			const firstPage = review.post({ action: "pair", ticket });
			await delivered.promise;
			const submitted = Promise.withResolvers<void>();
			review.requireDelivery.mockImplementationOnce(() => {
				submitted.resolve();
			});
			const add = review.post({ action: "add", capability, operation, revision: "0", comment: "Follow-up" });
			await submitted.promise;
			release.resolve();
			const [first, saved] = await Promise.all([firstPage, add]);
			expect({ first, saved }).toStrictEqual({
				first: { kind: "page", capability, operation, revision: 0, comments: [] },
				saved: { kind: "page", capability, operation: nextOperation, revision: 1, comments: [], saved: true },
			});
		} finally {
			release.resolve();
			await review.viewer.close();
		}
	});

	it("refuses a superseded draft response and checks the binding again before returning private text", async () => {
		const review = fixture();
		const load = { action: "draft", capability };
		const state = { status: "saved", revision: 2, userComment: "Other tab", target: { kind: "document" } } as const;
		review.mutateDraft.mockResolvedValueOnce({ operationId: nextOperation, revision: 1 });
		review.readDraft.mockImplementationOnce((authority, present) => {
			authority.requireCurrent();
			present(state);
			return Promise.resolve(state);
		});
		review.readDraft.mockRejectedValueOnce(new ReviewConflictError("binding"));
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			const save = { action: "save-draft", capability, operation: nextOperation, revision: "0", comment: "Private" };
			expect({
				superseded: await review.post(save),
				changed: await review.post(load),
				closed: await review.post(load),
			}).toStrictEqual({
				superseded: { kind: "error", reason: "conflict" },
				changed: { kind: "error", reason: "binding-changed" },
				closed: { kind: "error", reason: "binding-changed" },
			});
		} finally {
			await review.viewer.close();
		}
	});

	it.each([
		{
			label: "a matching quote",
			saved: {
				status: "saved",
				revision: 7,
				userComment: "Private note",
				target: { kind: "quote", start: 4, end: 6, digest: reviewDigest("🌍") },
			},
			expected: {
				status: "saved",
				userComment: "Private note",
				target: { kind: "quote", start: 4, end: 6, exact: "🌍" },
			},
		},
		{
			label: "an unmatched quote",
			saved: {
				status: "saved",
				revision: 3,
				userComment: "Other note",
				target: { kind: "quote", start: 4, end: 6, digest: reviewDigest("!!") },
			},
			expected: { status: "saved", userComment: "Other note", target: { kind: "lost" } },
		},
		{ label: "no draft", saved: undefined, expected: { status: "empty" } },
	] as const)("looks up an earlier draft only on a paired request with $label", async ({ saved, expected }) => {
		const review = fixture(undefined, undefined, [], { text: "Pre 🌍!" });
		const request = { action: "earlier-draft", capability };
		const owner = "0".repeat(64);
		const empty = { status: "empty", revision: 0 } as const;
		review.readDraft.mockImplementation((authority, present) => {
			authority.requireCurrent();
			present(empty);
			return Promise.resolve(empty);
		});
		review.earlierDraft.mockImplementationOnce((authority, present) => {
			authority.requireCurrent();
			present(saved);
			return Promise.resolve();
		});
		review.earlierDraft.mockRejectedValueOnce(new ReviewConflictError("binding"));
		try {
			await review.start();
			const unpaired = await review.post(request);
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			const load = { action: "draft", capability };
			const current = { kind: "draft", owner, draft: empty };
			expect({
				unpaired,
				initial: await review.post(load),
				other: await review.post({ ...request, capability: replacementCapability }),
				result: await review.post(request),
				current: await review.post(load),
				changed: await review.post(request),
				mutations: review.mutateDraft.mock.calls,
			}).toStrictEqual({
				unpaired: unavailable,
				initial: { ...current, operation: nextOperation },
				other: unavailable,
				result: { kind: "earlier-draft", owner, draft: expected },
				current: { ...current, operation: operationId("e") },
				changed: { kind: "error", reason: "binding-changed" },
				mutations: [],
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("allows annotations with a temporary draft at a point that Pi cannot reopen", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const session = nativeReviewSession(root, version.ref, undefined, false);
			const review = fixture(undefined, undefined, [], undefined, session);
			const { owner } = session.viewerDraftSelection;
			const comment = "Check the total";
			const mutation = { capability, operation, revision: "0" };
			const add = { action: "add", ...mutation, comment };
			const page = { kind: "page", capability, operation, revision: 0, comments: [] };
			try {
				await review.start();
				assert.strictEqual(await review.confirm(), true);
				expect({
					paired: await review.post({ action: "pair", ticket }),
					draft: await review.post({ action: "draft", capability }),
					earlier: await review.post({ action: "earlier-draft", capability }),
					save: await review.post({ action: "save-draft", ...mutation, comment }),
					discard: await review.post({ action: "discard-draft", ...mutation }),
					consume: await review.post({ ...add, draftRevision: "1" }),
					retry: await review.post({ ...add, operation: operationId("f"), draftRevision: "1" }),
					read: await review.post({ action: "read", capability }),
					added: await review.post(add),
				}).toStrictEqual({
					paired: page,
					draft: { kind: "temporary-draft", owner },
					earlier: unavailable,
					save: unavailable,
					discard: unavailable,
					consume: unavailable,
					retry: { kind: "error", reason: "attempt-unavailable" },
					read: page,
					added: {
						...page,
						operation: nextOperation,
						revision: 1,
						comments: [{ kind: "document", annotationId: await savedDocumentId(session), comment }],
						saved: true,
					},
				});
			} finally {
				await review.viewer.close();
			}
		});
	});

	it("saves, retries and discards a private draft only for a paired viewer", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const session = nativeReviewSession(root, version.ref);
			const review = fixture(undefined, undefined, [], { text: "Pre 🌍!" }, session);
			const load = { action: "draft", capability };
			const comment = "Check the world";
			const range = { start: 4, end: 6 };
			const save = {
				action: "save-draft",
				capability,
				operation: nextOperation,
				revision: "0",
				comment,
				quote: JSON.stringify({ ...range, digest: reviewDigest("🌍") }),
			};
			const discard = { action: "discard-draft", capability, operation: operationId("f"), revision: "1" };
			try {
				await review.start();
				expect({ load: await review.post(load), save: await review.post(save) }).toStrictEqual({
					load: unavailable,
					save: unavailable,
				});
				assert.strictEqual(await review.confirm(), true);
				await review.post({ action: "pair", ticket });
				const { owner } = session.viewerDraftSelection;
				expect(owner).toMatch(/^[0-9a-f]{64}$/u);
				const reply = { kind: "draft", owner };
				const invalidQuote = JSON.stringify({ ...range, digest: reviewDigest("!!") });
				const saved = {
					...reply,
					draft: {
						status: "saved",
						revision: 1,
						userComment: comment,
						target: { kind: "quote", ...range, exact: "🌍" },
					},
				};
				const conflict = { kind: "error", reason: "conflict" };
				expect({
					empty: await review.post(load),
					mismatch: await review.post({ ...save, quote: invalidQuote }),
					saved: await review.post(save),
					replayed: await review.post(save),
					changed: await review.post({ ...save, comment: "Changed" }),
					stale: await review.post({ ...discard, revision: "0" }),
					unpaired: await review.post({ ...discard, capability: replacementCapability }),
					discarded: await review.post(discard),
					stored: await session.read(),
					annotations: await review.post({ action: "read", capability }),
				}).toStrictEqual({
					empty: { ...reply, operation: nextOperation, draft: { status: "empty", revision: 0 } },
					mismatch: { kind: "error", reason: "invalid" },
					saved: { ...saved, operation: operationId("e") },
					replayed: { ...saved, operation: operationId("f") },
					changed: conflict,
					stale: conflict,
					unpaired: unavailable,
					discarded: { ...reply, operation: operationId("0"), draft: { status: "empty", revision: 2 } },
					stored: { status: "empty", revision: 2 },
					annotations: { kind: "page", capability, operation, revision: 0, comments: [] },
				});
			} finally {
				await review.viewer.close();
			}
		});
	});

	it.each([
		{ kind: "pin", point: { nodeId: "1".repeat(64), position: { x: 0.25, y: 1 } } },
		{ kind: "quote", start: 0, end: 5, digest: reviewDigest("Total") },
	])("keeps private text when a saved $kind no longer matches the rendition", async (target) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const session = nativeReviewSession(root, version.ref);
			const userComment = "Do not publish this";
			await session.mutate({
				action: "save",
				input: {
					operationId: operation,
					expectedRevision: 0,
					ref: version.ref,
					expectedBindingGeneration: binding.generation,
					userComment,
				},
				target,
			});
			const review = fixture(undefined, undefined, [], { text: "Other" }, session);
			try {
				await review.start();
				assert.strictEqual(await review.confirm(), true);
				await review.post({ action: "pair", ticket });
				await expect(review.post({ action: "draft", capability })).resolves.toStrictEqual({
					kind: "draft",
					operation: nextOperation,
					owner: session.viewerDraftSelection.owner,
					draft: { status: "saved", revision: 1, userComment, target: { kind: "lost" } },
				});
				await expect(session.read()).resolves.toStrictEqual({ status: "saved", revision: 1, userComment, target });
			} finally {
				await review.viewer.close();
			}
		});
	});

	it("derives quote evidence from the preview and includes the range in the Add identity", async () => {
		const text = "Pre café 🌍\nand\n🧑‍🚀";
		const review = fixture(undefined, undefined, [], { text });
		const comment = "Please check the wording";
		const add = (start: number, end: number, exact = text.slice(start, end)) =>
			review.post({
				action: "add",
				capability,
				operation,
				revision: "0",
				comment,
				quote: JSON.stringify({ start, end, digest: reviewDigest(exact) }),
			});
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			const invalid = { kind: "error", reason: "invalid" };
			expect({
				mismatch: await add(4, 16, "different"),
				combining: await add(4, 8),
				joined: await add(17, 19),
				outside: await add(0, 23),
				saved: await add(4, 16),
				changed: await add(4, 12),
			}).toStrictEqual({
				mismatch: invalid,
				combining: invalid,
				joined: invalid,
				outside: invalid,
				saved: { kind: "page", capability, operation: nextOperation, revision: 1, comments: [], saved: true },
				changed: { kind: "error", reason: "conflict" },
			});
			expect(review.submit.mock.calls.map(([input]) => input)).toStrictEqual([
				{
					operationId: operation,
					expectedRevision: 0,
					userComment: comment,
					quote: { kind: "quote", start: 4, exact: "café 🌍\nand", prefix: "Pre ", suffix: "\n🧑‍🚀" },
				},
			]);
		} finally {
			await review.viewer.close();
		}
	});

	it("identifies document comments, quotes and pins outside the preview", async () => {
		const review = fixture(undefined, undefined, [], { text: "Pre 🌍!" });
		const checked = parseIdentifier("artefact", "artefact_12345678-1234-4234-8234-123456789abc");
		assert.ok(checked.ok);
		const annotationId = reviewAnnotationId("fixture", nextOperation);
		const pinId = reviewAnnotationId("fixture", operationId("e"));
		const point = { nodeId: "1".repeat(64), position: { x: 0.25, y: 1 } };
		const annotation = {
			ref: { artefactId: checked.value, version: 1 },
			submittedFrom: "trusted-shell" as const,
			userComment: "Check this",
		};
		const page = {
			items: [
				{ ...annotation, id: reviewAnnotationId("fixture", operation), kind: "document" },
				{
					...annotation,
					id: annotationId,
					kind: "quote",
					quote: { kind: "quote", start: 4, exact: "🌍", prefix: "Pre ", suffix: "!" },
				},
				{
					...annotation,
					id: pinId,
					kind: "pin",
					pin: {
						kind: "pin",
						structure: "f".repeat(64),
						...point,
						authorId: { text: "chart", digest: "a".repeat(64), unique: true },
						context: totalContext,
					},
				},
			],
			revision: 3,
		} as const;
		review.read.mockImplementationOnce((_input, authority, present) => {
			authority.requireCurrent();
			present(page);
			return Promise.resolve(page);
		});
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await expect(review.post({ action: "pair", ticket })).resolves.toStrictEqual({
				kind: "page",
				capability,
				operation,
				revision: 3,
				comments: [
					{ kind: "document", annotationId: reviewAnnotationId("fixture", operation), comment: "Check this" },
					{ kind: "quote", annotationId, comment: "Check this", start: 4, end: 6, exact: "🌍" },
					{
						kind: "pin",
						annotationId: pinId,
						comment: "Check this",
						point,
						locatable: false,
						elementId: "chart",
						context: "Total",
					},
				],
			});
		} finally {
			await review.viewer.close();
		}
	});

	it.each([true, false])(
		"records checked pin evidence in the Add identity when ID uniqueness is %j",
		async (unique) => {
			const authorId = { text: "chart", digest: "c".repeat(64), unique };
			const nodeId = "1".repeat(64);
			const context = { text: "Available document context", digest: "d".repeat(64), unique: false };
			const review = fixture(undefined, undefined, [], {
				targets: new Map([[nodeId, { structure: "f".repeat(64), label: "Chart", authorId, context }]]),
			});
			const point = { nodeId, position: { x: 0.25, y: 1 } };
			const comment = "Separate user comment";
			const add = { action: "add", capability, operation, revision: "0", comment, pin: JSON.stringify(point) };
			try {
				await review.start();
				assert.strictEqual(await review.confirm(), true);
				await review.post({ action: "pair", ticket });
				const unknown = await review.post({ ...add, pin: JSON.stringify({ ...point, nodeId: "2".repeat(64) }) });
				const outside = await review.post({ ...add, pin: JSON.stringify({ ...point, position: { x: 0.25, y: 1.1 } }) });
				const saved = await review.post(add);
				const changed = await review.post({ ...add, pin: JSON.stringify({ ...point, position: { x: 0, y: 1 } }) });
				expect({ unknown, outside, saved, changed }).toStrictEqual({
					unknown: { kind: "error", reason: "invalid" },
					outside: { kind: "error", reason: "invalid" },
					saved: { kind: "page", capability, operation: nextOperation, revision: 1, comments: [], saved: true },
					changed: { kind: "error", reason: "conflict" },
				});
				expect(review.submit.mock.calls.map(([input]) => input)).toStrictEqual([
					{
						operationId: operation,
						expectedRevision: 0,
						userComment: comment,
						pin: { kind: "pin", structure: "f".repeat(64), ...point, authorId, context },
					},
				]);
			} finally {
				await review.viewer.close();
			}
		},
	);

	it("identifies checked pin annotations independently of their index or matching text and point", async () => {
		const nodeId = "1".repeat(64);
		const review = fixture(undefined, undefined, [], {
			targets: new Map([[nodeId, { structure: "f".repeat(64), label: "Chart" }]]),
		});
		const checked = parseIdentifier("artefact", "artefact_12345678-1234-4234-8234-123456789abc");
		assert.ok(checked.ok);
		const point = { nodeId, position: { x: 0.25, y: 1 } };
		const first = reviewAnnotationId("fixture", operation);
		const second = reviewAnnotationId("fixture", nextOperation);
		const items = [first, second].map((id) => ({
			id,
			ref: { artefactId: checked.value, version: 1 },
			kind: "pin" as const,
			userComment: "Equal comments",
			submittedFrom: "trusted-shell" as const,
			pin: {
				kind: "pin" as const,
				structure: "f".repeat(64),
				...point,
				authorId: { text: "shared", digest: "d".repeat(64), unique: false },
			},
		}));
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			const readPage = (ordered: Awaited<ReturnType<Session["documentAnnotations"]>>["items"]) => {
				review.read.mockImplementationOnce(async (_input, authority, present) => {
					await Promise.resolve();
					authority.requireCurrent();
					const page = { items: ordered, revision: 2 };
					present(page);
					return page;
				});
				return review.post({ action: "read", capability });
			};
			const expected = {
				kind: "page",
				capability,
				operation,
				revision: 2,
			};
			const comments = [
				{ kind: "pin", annotationId: first, comment: "Equal comments", point, locatable: true },
				{ kind: "pin", annotationId: second, comment: "Equal comments", point, locatable: true },
			];
			await expect(readPage(items)).resolves.toStrictEqual({ ...expected, comments });
			await expect(readPage(items.toReversed())).resolves.toStrictEqual({
				...expected,
				comments: comments.toReversed(),
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("edits and deletes only issued comments and replays exact revisions after pairing again", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const session = nativeReviewSession(root, version.ref);
			const review = fixture(undefined, undefined, [], undefined, session);
			try {
				await review.start();
				assert.strictEqual(await review.confirm(), true);
				await review.post({ action: "pair", ticket });
				const add = { action: "add", capability, operation, revision: "0", comment: "Original" };
				await review.post(add);
				const annotationId = await savedDocumentId(session);
				const edit = {
					action: "edit",
					capability,
					operation: nextOperation,
					revision: "1",
					annotationId,
					comment: "Correction",
				};
				const remove = { action: "delete", capability, operation: operationId("e"), revision: "2", annotationId };
				const conflict = { kind: "error", reason: "conflict" };
				const edited = {
					kind: "page",
					capability,
					operation: remove.operation,
					revision: 2,
					saved: true,
					comments: [{ kind: "document", annotationId, comment: edit.comment }],
				};
				const deleted = { ...edited, operation: operationId("f"), revision: 3, comments: [] };
				expect({
					unpaired: await review.post({ ...edit, capability: replacementCapability }),
					unseen: await review.post({ ...edit, annotationId: reviewAnnotationId("other", operation) }),
					reusedAdd: await review.post({ ...edit, operation }),
					edited: await review.post(edit),
					reusedEdit: await review.post({ ...add, operation: nextOperation, revision: "1" }),
					changed: await review.post({ ...edit, comment: "Different" }),
					retry: await review.post(edit),
					deleted: await review.post(remove),
				}).toStrictEqual({
					unpaired: unavailable,
					unseen: { kind: "error", reason: "stale" },
					reusedAdd: conflict,
					edited,
					reusedEdit: conflict,
					changed: conflict,
					retry: edited,
					deleted,
				});
				await review.start(replacementTicket);
				assert.strictEqual(await review.confirm(replacementCode), true);
				await review.post({ action: "pair", ticket: replacementTicket });
				const recovered = { ...deleted, operation: operationId("0"), capability: replacementCapability };
				const previous = { ...edit, capability: replacementCapability };
				const missing = { kind: "error", reason: "attempt-unavailable" };
				expect({
					recoveredEdit: await review.post(previous),
					changed: await review.post({ ...previous, comment: "Other text" }),
					recoveredDelete: await review.post({ ...remove, capability: replacementCapability }),
					unknown: await review.post({ ...previous, operation: operationId("1") }),
				}).toStrictEqual({ recoveredEdit: recovered, changed: missing, recoveredDelete: recovered, unknown: missing });
			} finally {
				await review.viewer.close();
			}
		});
	});

	it("keeps the last delivered page when a continuation fails and requires a new operation after pairing", async () => {
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const review = fixture(deliver);
		const annotationId = reviewAnnotationId("fixture", operation);
		const other = reviewAnnotationId("fixture", nextOperation);
		const issue = (id: typeof annotationId) => {
			review.read.mockImplementationOnce((_input, authority, present) => {
				authority.requireCurrent();
				const page = {
					revision: 2,
					items: [
						{ kind: "document", ref: allocation.ref, id, submittedFrom: "trusted-shell", userComment: "Original" },
					],
				} as const;
				present(page);
				return Promise.resolve(page);
			});
		};
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			issue(annotationId);
			await review.post({ action: "pair", ticket });
			issue(other);
			deliver.mockResolvedValueOnce(false);
			await review.post({ action: "read", capability, cursor: "older" });
			const remove = { action: "delete", capability, revision: "2", annotationId, operation };
			await expect(review.post({ ...remove, annotationId: other })).resolves.toStrictEqual({
				kind: "error",
				reason: "stale",
			});
			review.read.mockImplementationOnce((_input, authority, present) => {
				authority.requireCurrent();
				const page = { revision: 3, items: [] };
				present(page);
				return Promise.resolve(page);
			});
			await expect(review.post(remove)).resolves.toStrictEqual({
				kind: "page",
				capability,
				operation: nextOperation,
				revision: 3,
				saved: true,
				comments: [],
			});
			await review.start(replacementTicket);
			assert.strictEqual(await review.confirm(replacementCode), true);
			issue(annotationId);
			await review.post({ action: "pair", ticket: replacementTicket });
			await expect(review.post({ ...remove, capability: replacementCapability })).resolves.toStrictEqual({
				kind: "error",
				reason: "attempt-unavailable",
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("refuses a stale deletion and returns the latest comments on refresh", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const session = nativeReviewSession(root, version.ref);
			const review = fixture(undefined, undefined, [], undefined, session);
			try {
				await review.start();
				assert.strictEqual(await review.confirm(), true);
				await review.post({ action: "pair", ticket });
				const comment = "Original";
				await review.post({ action: "add", capability, operation, revision: "0", comment });
				const annotationId = await savedDocumentId(session);
				const remove = { action: "delete", capability, operation: nextOperation, revision: "1", annotationId };
				await session.submitDocument(
					{ operationId: operationId("1"), expectedRevision: 1, userComment: "Later" },
					{
						signal: session.signal,
						requireCurrent: () => {
							session.requireDelivery();
						},
					},
				);
				const latestId = await savedDocumentId(session);
				const stale = { kind: "error", reason: "stale" };
				expect({
					rejected: await review.post(remove),
					refresh: await review.post({ action: "read", capability }),
					retry: await review.post(remove),
				}).toStrictEqual({
					rejected: stale,
					refresh: {
						kind: "page",
						capability,
						operation: operationId("e"),
						revision: 2,
						comments: [
							{ kind: "document", annotationId: latestId, comment: "Later" },
							{ kind: "document", annotationId, comment },
						],
					},
					retry: stale,
				});
			} finally {
				await review.viewer.close();
			}
		});
	});

	it("replays a committed Add after the page read reports a revision conflict", async () => {
		const review = fixture();
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			const comment = "Add this draft once";
			const add = { action: "add", capability, operation, revision: "0", draftRevision: "3", comment };
			review.read.mockRejectedValueOnce(new ReviewConflictError("revision"));
			const conflict = await review.post(add);
			const retried = await review.post(add);
			const submission = { operationId: operation, expectedRevision: 0, draftRevision: 3, userComment: comment };
			expect({ conflict, retried, submissions: review.submit.mock.calls.map(([input]) => input) }).toStrictEqual({
				conflict: { kind: "error", reason: "conflict" },
				retried: { kind: "page", capability, operation: nextOperation, revision: 1, comments: [], saved: true },
				submissions: [submission, submission],
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("replays the original submission after its browser connection closes after commit", async () => {
		const review = fixture();
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			const connection = new AbortController();
			const commit = review.submit.getMockImplementation();
			assert.ok(commit !== undefined);
			review.submit.mockImplementationOnce(async (input, authority) => {
				const receipt = await commit(input, authority);
				connection.abort();
				return receipt;
			});
			const comment = "A comment about the whole artefact";
			const add = { action: "add", capability, operation, revision: "0", comment };
			const disconnected = await review.post(add, connection.signal);
			const refreshed = await review.post({ action: "read", capability });
			const changed = await review.post({ ...add, revision: "1" });
			expect({ disconnected, refreshed, changed }).toStrictEqual({
				disconnected: unavailable,
				refreshed: { kind: "page", capability, operation, revision: 1, comments: [] },
				changed: { kind: "error", reason: "conflict" },
			});
			review.submit.mockRejectedValueOnce(new DocumentAnnotationSubmissionUnverifiedError());
			await expect(review.post(add)).resolves.toStrictEqual({ kind: "error", reason: "unverified" });
			await expect(review.post(add)).resolves.toStrictEqual({
				kind: "page",
				capability,
				operation: nextOperation,
				revision: 1,
				comments: [],
				saved: true,
			});
			const submission = { operationId: operation, expectedRevision: 0, userComment: comment };
			expect(review.submit.mock.calls.map(([input]) => input)).toStrictEqual([submission, submission, submission]);
		} finally {
			await review.viewer.close();
		}
	});

	it.each([
		{
			receipt: { operationId: nextOperation, revision: 1 },
			expected: { kind: "page", capability, operation, revision: 1, comments: [], saved: true },
		},
		{ receipt: undefined, expected: { kind: "error", reason: "attempt-unavailable" } },
	])(
		"checks the journal without submitting an operation from an older pairing: $receipt",
		async ({ receipt, expected }) => {
			const review = fixture();
			try {
				await review.start();
				assert.strictEqual(await review.confirm(), true);
				await review.post({ action: "pair", ticket });
				review.advance();
				review.replay.mockResolvedValueOnce(receipt);
				const result = await review.post({
					action: "add",
					capability,
					operation: nextOperation,
					revision: "0",
					comment: "Recover the original submission",
				});
				expect({
					result,
					attempts: review.replay.mock.calls.map(([input]) => input),
					submitted: review.submit.mock.calls,
				}).toStrictEqual({
					result: expected,
					attempts: [
						{ operationId: nextOperation, expectedRevision: 0, userComment: "Recover the original submission" },
					],
					submitted: [],
				});
			} finally {
				await review.viewer.close();
			}
		},
	);

	it("keeps the original tab authorised until Pi pairs its replacement", async () => {
		const review = fixture();
		try {
			await review.start();
			const confirmation = await review.confirmCode();
			assert.ok(typeof confirmation === "object");
			const presentable = confirmation.isCurrent();
			await review.post({ action: "pair", ticket });
			const offer = await review.start(replacementTicket);
			const waiting = await review.post({ action: "pair", ticket: replacementTicket });
			const original = await review.post({ action: "read", capability });
			assert.strictEqual(await review.confirm(replacementCode), true);
			const revoked = await review.post({ action: "read", capability });
			const supersededClose = await review.post({ action: "close", ticket });
			const paired = await review.post({ action: "pair", ticket: replacementTicket });
			const pendingOffer = { kind: "pair", code: replacementCode, ticket: replacementTicket };
			expect({
				offer,
				waiting,
				original,
				revoked,
				supersededClose,
				paired,
				presentable,
				superseded: confirmation.isCurrent(),
			}).toStrictEqual({
				presentable: true,
				superseded: false,
				offer: pendingOffer,
				waiting: pendingOffer,
				original: { kind: "page", capability, operation, revision: 0, comments: [] },
				revoked: unavailable,
				supersededClose: unavailable,
				paired: {
					kind: "page",
					capability: replacementCapability,
					operation: nextOperation,
					revision: 0,
					comments: [],
				},
			});
		} finally {
			await review.viewer.close();
		}
	});

	it.each([
		{
			cause: "expiry",
			stop: (review: Readonly<Pick<ReturnType<typeof fixture>, "expire">>) => review.expire(),
			result: undefined,
		},
		{
			cause: "close",
			stop: (review: Readonly<Pick<ReturnType<typeof fixture>, "post">>) => review.post({ action: "close", ticket }),
			result: { kind: "closed" },
		},
	])("cancels a pending first-page response on $cause", async ({ stop, result }) => {
		const started = Promise.withResolvers<{ readonly signal: Readonly<AbortSignal> | undefined }>();
		const release = Promise.withResolvers<boolean>();
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const review = fixture(deliver);
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			deliver.mockImplementationOnce((signal) => {
				started.resolve({ signal });
				return release.promise;
			});
			const read = review.post({ action: "pair", ticket });
			try {
				const { signal } = await started.promise;
				assert.ok(signal !== undefined);
				const stopped = Promise.withResolvers<"aborted">();
				signal.addEventListener(
					"abort",
					() => {
						stopped.resolve("aborted");
					},
					{ once: true },
				);
				const finished = stop(review);
				const first = await Promise.race([stopped.promise, finished]);
				release.resolve(false);
				expect({ first, response: await finished }).toStrictEqual({ first: "aborted", response: result });
			} finally {
				release.resolve(false);
				await read;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it.each([
		{
			closeBy: "ticket",
			initial: [],
			request: { action: "pair", ticket },
			closeRequest: { action: "close", ticket },
			alternate: { action: "close", capability },
			wrongKind: { action: "close", capability: ticket },
		},
		{
			closeBy: "capability",
			initial: [{ action: "pair", ticket }],
			request: { action: "read", capability },
			closeRequest: { action: "close", capability },
			alternate: { action: "close", ticket },
			wrongKind: { action: "close", ticket: capability },
		},
	] as const)("retries a lost Close by $closeBy and preserves a later offer", async (example) => {
		const { initial, request, closeRequest, alternate, wrongKind } = example;
		const draining = Promise.withResolvers<Readonly<AbortSignal>>();
		const release = Promise.withResolvers<void>();
		const original = new AbortController();
		const retried = new AbortController();
		const { deliver, responses } = transport();
		const response = pauseResponse(deliver, original.signal);
		const delivery = vi.fn<Delivery>(response.deliver);
		const review = fixture(delivery);
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await Promise.all(initial.map((first) => review.post(first)));
			const page = review.read.getMockImplementation();
			assert.ok(page !== undefined);
			review.read.mockImplementationOnce(async (...args) => {
				const result = await page(...args);
				draining.resolve(args[1].signal);
				await release.promise;
				args[1].requireCurrent();
				return result;
			});
			delivery.mockResolvedValueOnce(false);
			const interrupted = review.post(request);
			try {
				const signal = await draining.promise;
				const offer = await review.start(replacementTicket);
				const queued = Promise.withResolvers<void>();
				review.requireDelivery.mockImplementationOnce(() => {
					queued.resolve();
				});
				const followUp = review.post(request);
				await queued.promise;
				const aborted = Promise.withResolvers<"aborted">();
				signal.addEventListener(
					"abort",
					() => {
						aborted.resolve("aborted");
					},
					{ once: true },
				);
				const closing = review.post(closeRequest, original.signal);
				await expect(Promise.race([aborted.promise, closing])).resolves.toBe("aborted");
				const retry = review.post(closeRequest, retried.signal);
				const wrongClose = await review.post(alternate);
				const wrongKindClose = await review.post(wrongKind);
				const waiting = await review.post({ action: "pair", ticket: replacementTicket });
				const earlyConfirmation = await review.confirm(replacementCode);
				const responsesBeforeDrain = [original.signal, retried.signal].map((connection) =>
					delivery.mock.calls.some((call) => call[2] === connection),
				);
				release.resolve();
				await response.responding;
				const retriedClose = await retry;
				const cancelledFollowUp = await followUp;
				const confirmed = await review.confirm(replacementCode);
				const retryAfterDrain = await review.post(closeRequest);
				const oldTicket = await review.post({ action: "pair", ticket });
				const oldCapability = await review.post({ action: "read", capability });
				const oldAdd = await review.post({ action: "add", capability, operation, revision: "0", comment: "Closed" });
				original.abort();
				response.resume();
				const closed = await closing;
				const sent = [responses.get(original.signal), responses.get(retried.signal)];
				const oldClose = await review.post(closeRequest);
				const paired = await review.post({ action: "pair", ticket: replacementTicket });
				const replay = await review.post({
					action: "add",
					capability: replacementCapability,
					operation,
					revision: "0",
					comment: "The closed tab's operation",
				});
				const pendingOffer = { kind: "pair", code: replacementCode, ticket: replacementTicket };
				expect({
					offer,
					waiting,
					earlyConfirmation,
					responsesBeforeDrain,
					closed,
					sent,
					retriedClose,
					retryAfterDrain,
					wrongClose,
					wrongKindClose,
					cancelledFollowUp,
					confirmed,
					oldTicket,
					oldCapability,
					oldAdd,
					oldClose,
					paired,
					replay,
					admissions: review.run.mock.calls.map(([admission]) => admission.aborted),
					reads: review.read.mock.calls.length,
					submitted: review.submit.mock.calls,
				}).toStrictEqual({
					offer: pendingOffer,
					waiting: pendingOffer,
					earlyConfirmation: false,
					responsesBeforeDrain: [false, false],
					closed: { kind: "closed" },
					sent: [false, true],
					retriedClose: { kind: "closed" },
					retryAfterDrain: { kind: "closed" },
					wrongClose: unavailable,
					wrongKindClose: unavailable,
					cancelledFollowUp: unavailable,
					confirmed: true,
					oldTicket: { kind: "error", reason: "invalid" },
					oldCapability: unavailable,
					oldAdd: unavailable,
					oldClose: unavailable,
					paired: {
						kind: "page",
						capability: replacementCapability,
						operation: nextOperation,
						revision: 0,
						comments: [],
					},
					replay: { kind: "error", reason: "attempt-unavailable" },
					admissions: [false],
					reads: initial.length + 2,
					submitted: [],
				});
			} finally {
				release.resolve();
				response.resume();
				await interrupted;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it.each([
		{
			state: "prepared",
			ready: (review: Readonly<Pick<ReturnType<typeof fixture>, "post">>) => review.post({ action: "prepare" }),
			readyReply: { kind: "prepared", ticket },
			nextTicket: replacementTicket,
			nextCode: "eeee0001",
			admissions: 1,
		},
		{
			state: "pending",
			ready: (review: Readonly<Pick<ReturnType<typeof fixture>, "start">>) => review.start(),
			readyReply: { kind: "pair", ticket, code },
			nextTicket: "e".repeat(64),
			nextCode: "ffff0001",
			admissions: 2,
		},
	] as const)("retries an immediate $state withdrawal while its reply is pending across reopening", async (example) => {
		const original = new AbortController();
		const retried = new AbortController();
		const response = pauseResponse(transport().deliver, original.signal);
		const retryResponse = pauseResponse(response.deliver, retried.signal);
		const review = fixture(retryResponse.deliver);
		try {
			await expect(example.ready(review)).resolves.toStrictEqual(example.readyReply);
			const request = { action: "close", ticket };
			const closing = review.post(request, original.signal);
			try {
				await response.responding;
				const retryBeforeReopening = await review.post(request);
				const offer = await review.start(example.nextTicket);
				const retrying = review.post(request, retried.signal);
				await retryResponse.responding;
				const withdrawn = await review.post({ action: "start", ticket });
				const pending = await review.post({ action: "pair", ticket: example.nextTicket });
				response.resume();
				const closed = await closing;
				const settled = await review.post(request);
				retryResponse.resume();
				const retryAfterReopening = await retrying;
				const newOffer = { kind: "pair", ticket: example.nextTicket, code: example.nextCode };
				expect({
					retryBeforeReopening,
					offer,
					retryAfterReopening,
					withdrawn,
					pending,
					closed,
					settled,
					admissions: review.run.mock.calls.length,
				}).toStrictEqual({
					retryBeforeReopening: { kind: "closed" },
					offer: newOffer,
					retryAfterReopening: { kind: "closed" },
					withdrawn: unavailable,
					pending: newOffer,
					closed: { kind: "closed" },
					settled: unavailable,
					admissions: example.admissions,
				});
			} finally {
				response.resume();
				retryResponse.resume();
				await closing;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it.each([
		{ state: "pending", confirm: () => Promise.resolve(), confirmed: undefined },
		{ state: "paired", confirm: (confirm: ReturnType<typeof fixture>["confirm"]) => confirm(), confirmed: true },
	])("acknowledges the sole $state tab's Close before native release and waits to reopen", async (example) => {
		const releasing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const review = fixture();
		const run = review.run.getMockImplementation();
		assert.ok(run !== undefined);
		review.run.mockImplementationOnce(async (...args) => {
			await run(...args);
			releasing.resolve();
			await release.promise;
		});
		try {
			await review.start();
			assert.strictEqual(await example.confirm(review.confirm), example.confirmed);
			const request = { action: "close", ticket };
			const closing = review.post(request);
			await releasing.promise;
			await expect(Promise.race([closing, setImmediate("draining")])).resolves.toStrictEqual({ kind: "closed" });
			const [oldClose, oldPair, oldRead] = await Promise.all([
				review.post(request),
				review.post({ action: "pair", ticket }),
				review.post({ action: "read", capability }),
			]);
			const preparing = review.post({ action: "prepare" });
			await expect(Promise.race([preparing, setImmediate("draining")])).resolves.toBe("draining");
			const competing = review.post({ action: "prepare" });
			await expect(Promise.race([competing, setImmediate("draining")])).resolves.toStrictEqual({
				kind: "error",
				reason: "conflict",
			});
			expect({ oldClose, oldPair, oldRead, admissions: review.run.mock.calls.length }).toStrictEqual({
				oldClose: unavailable,
				oldPair: { kind: "error", reason: "invalid" },
				oldRead: unavailable,
				admissions: 1,
			});
			release.resolve();
			const independentTicket = "e".repeat(64);
			const prepared = await preparing;
			const offer = await review.post({ action: "start", ticket: independentTicket });
			const staleClose = await review.post(request);
			expect({ prepared, offer, staleClose, admissions: review.run.mock.calls.length }).toStrictEqual({
				prepared: { kind: "prepared", ticket: independentTicket },
				offer: { kind: "pair", code: "ffff0001", ticket: independentTicket },
				staleClose: unavailable,
				admissions: 2,
			});
		} finally {
			release.resolve();
			await review.viewer.close();
		}
	});

	it.each([
		{
			work: "only a delivered offer",
			finishContinue: (release: () => void) => {
				release();
			},
			beforeOfferDrain: { kind: "closed" },
			continued: { kind: "pair", code: replacementCode, ticket: replacementTicket },
		},
		{
			work: "a delivered offer and an in-flight Continue",
			finishContinue: () => {},
			beforeOfferDrain: "draining",
			continued: unavailable,
		},
	])("withdraws the last pending tab with $work while the paired tab's Close and retry drain", async (example) => {
		const reading = Promise.withResolvers<Readonly<AbortSignal>>();
		const releaseRead = Promise.withResolvers<void>();
		const queued = Promise.withResolvers<void>();
		const releaseQueue = Promise.withResolvers<boolean>();
		const offering = Promise.withResolvers<void>();
		const releaseOffer = Promise.withResolvers<void>();
		const original = new AbortController();
		const retried = new AbortController();
		const { deliver, responses } = transport();
		const delivery = vi.fn<Delivery>(deliver);
		const review = fixture(delivery);
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			await review.start(replacementTicket);
			review.pairingBinding.mockImplementationOnce(async (effect) => {
				offering.resolve();
				await releaseOffer.promise;
				effect();
			});
			const continuing = review.post({ action: "pair", ticket: replacementTicket });
			await offering.promise;
			example.finishContinue(releaseOffer.resolve);
			const followUp = new AbortController();
			const page = review.read.getMockImplementation();
			assert.ok(page !== undefined);
			review.read.mockImplementationOnce(async (...args) => {
				reading.resolve(args[1].signal);
				await releaseRead.promise;
				return page(...args);
			});
			const read = review.post({ action: "read", capability });
			const signal = await reading.promise;
			const reached = Promise.withResolvers<void>();
			review.requireDelivery.mockImplementationOnce(() => {
				reached.resolve();
			});
			const queuedRead = review.post({ action: "read", capability }, followUp.signal);
			await reached.promise;
			delivery.mockImplementationOnce((_signal, _result, disconnected) => {
				assert.equal(disconnected, followUp.signal);
				queued.resolve();
				return releaseQueue.promise;
			});
			const request = { action: "close", capability };
			const closing = review.post(request, original.signal);
			await queued.promise;
			assert.equal(signal.aborted, true);
			const admission = review.run.mock.lastCall?.[0];
			assert.ok(admission !== undefined);
			assert.equal(admission.aborted, false);
			original.abort();
			const withdrawing = review.post({ action: "close", ticket: replacementTicket });
			const beforeOfferDrain = await Promise.race([withdrawing, setImmediate("draining")]);
			releaseOffer.resolve();
			const continued = await continuing;
			const withdrawn = await Promise.race([withdrawing, setImmediate("draining")]);
			expect({ beforeOfferDrain, continued, withdrawn }).toStrictEqual({
				beforeOfferDrain: example.beforeOfferDrain,
				continued: example.continued,
				withdrawn: { kind: "closed" },
			});
			assert.equal(admission.aborted, true);
			const retry = review.post(request, retried.signal);
			const alternate = await review.post({ action: "close", ticket });
			const shutdown = review.viewer.close();
			releaseRead.resolve();
			await expect(read).resolves.toStrictEqual(unavailable);
			await expect(Promise.race([shutdown, setImmediate("draining")])).resolves.toBe("draining");
			expect([
				responses.get(original.signal),
				responses.get(retried.signal),
				review.removePairing.mock.calls.length,
			]).toStrictEqual([undefined, undefined, 0]);
			releaseQueue.resolve(true);
			const [closed, retriedClose, cancelledRead] = await Promise.all([closing, retry, queuedRead, shutdown]);
			expect({
				closed,
				retriedClose,
				alternate,
				cancelledRead,
				sent: [responses.get(original.signal), responses.get(retried.signal)],
				removed: review.removePairing.mock.calls.length,
			}).toStrictEqual({
				closed: { kind: "closed" },
				retriedClose: { kind: "closed" },
				alternate: unavailable,
				cancelledRead: unavailable,
				sent: [false, true],
				removed: 1,
			});
		} finally {
			releaseOffer.resolve();
			releaseRead.resolve();
			releaseQueue.resolve(true);
			await review.viewer.close();
		}
	});

	it("does not preserve offers superseded by Pi confirmation when the paired tab closes", async () => {
		const review = fixture();
		try {
			await review.start();
			await review.start(replacementTicket);
			assert.strictEqual(await review.confirm(), true);
			const closed = await review.post({ action: "close", ticket });
			const confirmed = await review.confirm(replacementCode);
			const superseded = await review.post({ action: "start", ticket: replacementTicket });
			expect({
				closed,
				confirmed,
				superseded,
				admissions: review.run.mock.calls.map(([signal]) => signal.aborted),
			}).toStrictEqual({ closed: { kind: "closed" }, confirmed: false, superseded: unavailable, admissions: [true] });
		} finally {
			await review.viewer.close();
		}
	});

	it("preserves an applicable Start while the paired tab closes", async () => {
		const verifying = Promise.withResolvers<Readonly<AbortSignal>>();
		const issue = Promise.withResolvers<void>();
		const issued = Promise.withResolvers<void>();
		const releaseFence = Promise.withResolvers<void>();
		const started = Promise.withResolvers<Readonly<AbortSignal>>();
		const release = Promise.withResolvers<boolean>();
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const review = fixture(deliver);
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await expect(review.post({ action: "prepare" })).resolves.toStrictEqual({
				kind: "prepared",
				ticket: replacementTicket,
			});
			review.pairingBinding.mockImplementationOnce(async (effect, authority) => {
				verifying.resolve(authority.signal);
				await issue.promise;
				effect();
				issued.resolve();
				await releaseFence.promise;
			});
			const start = review.post({ action: "start", ticket: replacementTicket });
			try {
				const verifyingSignal = await Promise.race([
					verifying.promise,
					start.then(() => assert.fail("Start did not enter the binding fence")),
				]);
				const closed = await review.post({ action: "close", ticket });
				assert.equal(verifyingSignal.aborted, false);
				deliver.mockClear();
				deliver.mockImplementationOnce((signal) => {
					assert.ok(signal !== undefined);
					started.resolve(signal);
					return release.promise;
				});
				issue.resolve();
				await issued.promise;
				assert.equal(deliver.mock.calls.length, 1);
				const signal = await started.promise;
				releaseFence.resolve();
				release.resolve(!signal.aborted);
				const offer = await start;
				const confirmed = await review.confirm(replacementCode);
				const paired = await review.post({ action: "pair", ticket: replacementTicket });
				expect({ closed, offer, confirmed, paired, aborted: signal.aborted }).toStrictEqual({
					closed: { kind: "closed" },
					offer: { kind: "pair", code: replacementCode, ticket: replacementTicket },
					confirmed: true,
					paired: { kind: "page", capability: replacementCapability, operation, revision: 0, comments: [] },
					aborted: false,
				});
			} finally {
				issue.resolve();
				releaseFence.resolve();
				release.resolve(false);
				await start;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it("prepares a withdrawable ticket without running native admission or offering a code", async () => {
		const review = fixture();
		try {
			const unsolicited = await review.post({ action: "start", ticket });
			const prepared = await review.post({ action: "prepare" });
			const pending = await review.post({ action: "pair", ticket });
			const closed = await review.post({ action: "close", ticket });
			const withdrawn = await review.post({ action: "start", ticket });
			expect({
				unsolicited,
				prepared,
				pending,
				closed,
				withdrawn,
				admissions: review.run.mock.calls.length,
			}).toStrictEqual({
				unsolicited: unavailable,
				prepared: { kind: "prepared", ticket },
				pending: { kind: "error", reason: "invalid" },
				closed: { kind: "closed" },
				withdrawn: unavailable,
				admissions: 0,
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("rejects unpaired reads, adds and capability closes while Start opens admission", async () => {
		const { review, responses, opening, release } = blockedAdmission();
		const connections = Array.from({ length: 3 }, () => new AbortController().signal);
		try {
			await expect(review.post({ action: "prepare" })).resolves.toStrictEqual({ kind: "prepared", ticket });
			const starting = review.post({ action: "start", ticket });
			await opening;
			const requests = [
				{ action: "read", capability },
				{ action: "add", capability, operation, revision: "0", comment: "Not paired" },
				{ action: "close", capability },
			] as const;
			const denied = requests.map((request, index) => review.post(request, connections[index]));
			try {
				await expect(review.post({ action: "pair", ticket })).resolves.toStrictEqual({
					kind: "error",
					reason: "invalid",
				});
				expect(connections.map((signal) => responses.get(signal))).toStrictEqual([true, true, true]);
				await expect(Promise.all(denied)).resolves.toStrictEqual(requests.map(() => unavailable));
				expect([review.read.mock.calls, review.submit.mock.calls]).toStrictEqual([[], []]);
			} finally {
				release();
				await Promise.all([starting, ...denied]);
			}
			await expect(starting).resolves.toStrictEqual({ kind: "pair", code, ticket });
		} finally {
			release();
			await review.viewer.close();
		}
	});

	it.each([
		{ stop: "close", beforeClose: () => {} },
		{
			stop: "disconnect",
			beforeClose: (disconnect: () => void, signal: Readonly<AbortSignal>) => {
				disconnect();
				assert.equal(signal.aborted, true);
			},
		},
	])("retries a withdrawal while admission drains after $stop", async ({ beforeClose }) => {
		const admission = Promise.withResolvers<Readonly<AbortSignal>>();
		const release = Promise.withResolvers<void>();
		const retried = new AbortController();
		const { deliver, responses } = transport();
		const review = fixture(deliver, (signal) => {
			admission.resolve(signal);
			return release.promise;
		});
		const connection = new AbortController();
		const original = new AbortController();
		const otherTicket = "c".repeat(64);
		assert.deepEqual(await review.post({ action: "prepare" }), { kind: "prepared", ticket });
		assert.deepEqual(await review.post({ action: "prepare" }), { kind: "prepared", ticket: otherTicket });
		const start = review.post({ action: "start", ticket }, connection.signal);
		try {
			const signal = await admission.promise;
			const cancelled = Promise.withResolvers<"aborted">();
			signal.addEventListener(
				"abort",
				() => {
					cancelled.resolve("aborted");
				},
				{ once: true },
			);
			beforeClose(() => {
				connection.abort();
			}, signal);
			const request = { action: "close", ticket };
			const closing = review.post(request, original.signal);
			await expect(Promise.race([cancelled.promise, closing])).resolves.toBe("aborted");
			await expect(start).resolves.toStrictEqual(unavailable);
			original.abort();
			const retry = review.post(request, retried.signal);
			const withdrawn = await review.post({ action: "start", ticket });
			const beforeDrain = [responses.get(original.signal), responses.get(retried.signal)];
			release.resolve();
			const [closed, retriedClose] = await Promise.all([closing, retry]);
			const remaining = await review.post({ action: "start", ticket: otherTicket });
			expect({
				beforeDrain,
				closed,
				retriedClose,
				withdrawn,
				remaining,
				admissions: review.run.mock.calls.length,
			}).toStrictEqual({
				beforeDrain: [undefined, undefined],
				closed: { kind: "closed" },
				retriedClose: { kind: "closed" },
				withdrawn: unavailable,
				remaining: { kind: "pair", code: "dddd0002", ticket: otherTicket },
				admissions: 2,
			});
		} finally {
			release.resolve();
			await start;
			await review.viewer.close();
		}
	});

	it.each([{ spareTickets: [] }, { spareTickets: [replacementTicket] }])(
		"withdraws a prepared ticket during another tab's cancelled admission (spare tickets: $spareTickets.length)",
		async ({ spareTickets }) => {
			const admitted = Promise.withResolvers<Readonly<AbortSignal>>();
			const release = Promise.withResolvers<void>();
			const other = new AbortController();
			const { deliver, responses } = transport();
			const review = fixture(deliver, (signal) => {
				admitted.resolve(signal);
				return release.promise;
			});
			const otherTicket = "c".repeat(64);
			assert.deepEqual(await review.post({ action: "prepare" }), { kind: "prepared", ticket });
			assert.deepEqual(await review.post({ action: "prepare" }), { kind: "prepared", ticket: otherTicket });
			await pMap(
				spareTickets,
				async (spareTicket) => {
					assert.deepEqual(await review.post({ action: "prepare" }), { kind: "prepared", ticket: spareTicket });
				},
				{ concurrency: 1 },
			);
			const first = review.post({ action: "start", ticket });
			try {
				const signal = await admitted.promise;
				const original = new AbortController();
				const closing = review.post({ action: "close", ticket }, original.signal);
				await expect(first).resolves.toStrictEqual(unavailable);
				assert.equal(signal.aborted, true);
				const withdrawing = review.post({ action: "close", ticket: otherTicket }, other.signal);
				await expect(review.post({ action: "start", ticket: otherTicket })).resolves.toStrictEqual(unavailable);
				const beforeDrain = [responses.get(original.signal), responses.get(other.signal)];
				release.resolve();
				expect({ beforeDrain, first: await closing, other: await withdrawing }).toStrictEqual({
					beforeDrain: [undefined, true],
					first: { kind: "closed" },
					other: { kind: "closed" },
				});
			} finally {
				release.resolve();
				await first;
				await review.viewer.close();
			}
		},
	);

	it("starts another prepared tab after a cancelled admission drains", async () => {
		const admitted = Promise.withResolvers<Readonly<AbortSignal>>();
		const release = Promise.withResolvers<void>();
		const review = fixture(undefined, (signal) => {
			admitted.resolve(signal);
			return release.promise;
		});
		const otherTicket = "c".repeat(64);
		assert.deepEqual(await review.post({ action: "prepare" }), { kind: "prepared", ticket });
		assert.deepEqual(await review.post({ action: "prepare" }), { kind: "prepared", ticket: otherTicket });
		const first = review.post({ action: "start", ticket });
		try {
			const signal = await admitted.promise;
			const closing = review.post({ action: "close", ticket });
			await expect(first).resolves.toStrictEqual(unavailable);
			assert.equal(signal.aborted, true);
			const other = review.post({ action: "start", ticket: otherTicket });
			const pair = await review.post({ action: "pair", ticket: otherTicket });
			expect({ pair, admissions: review.run.mock.calls.length }).toStrictEqual({
				pair: { kind: "error", reason: "invalid" },
				admissions: 1,
			});
			release.resolve();
			expect({ closed: await closing, offer: await other, admissions: review.run.mock.calls.length }).toStrictEqual({
				closed: { kind: "closed" },
				offer: { kind: "pair", code: "dddd0002", ticket: otherTicket },
				admissions: 2,
			});
		} finally {
			release.resolve();
			await first;
			await review.viewer.close();
		}
	});

	it.each([
		{ tab: "same", nextTicket: ticket, nextCode: "dddd0001" },
		{ tab: "different", nextTicket: "c".repeat(64), nextCode: "dddd0002" },
	])(
		"starts the $tab prepared tab only after disconnected Start verification drains",
		async ({ nextTicket, nextCode }) => {
			const verifying = Promise.withResolvers<Readonly<AbortSignal>>();
			const release = Promise.withResolvers<void>();
			const connection = new AbortController();
			const otherTicket = "c".repeat(64);
			const review = fixture();
			try {
				assert.deepEqual(await review.post({ action: "prepare" }), { kind: "prepared", ticket });
				assert.deepEqual(await review.post({ action: "prepare" }), { kind: "prepared", ticket: otherTicket });
				review.pairingBinding.mockImplementationOnce(async (effect, authority) => {
					verifying.resolve(authority.signal);
					await release.promise;
					effect();
				});
				const first = review.post({ action: "start", ticket }, connection.signal);
				try {
					const signal = await Promise.race([
						verifying.promise,
						first.then(() => assert.fail("Start did not enter the binding fence")),
					]);
					connection.abort();
					assert.equal(signal.aborted, true);
					const next = review.post({ action: "start", ticket: nextTicket });
					const pending = await review.post({ action: "pair", ticket: nextTicket });
					expect({
						pending,
						admissions: review.run.mock.calls.length,
						removed: review.removePairing.mock.calls.length,
					}).toStrictEqual({ pending: { kind: "error", reason: "invalid" }, admissions: 1, removed: 0 });
					release.resolve();
					expect({ first: await first, next: await next, admissions: review.run.mock.calls.length }).toStrictEqual({
						first: unavailable,
						next: { kind: "pair", code: nextCode, ticket: nextTicket },
						admissions: 2,
					});
				} finally {
					release.resolve();
					await first;
				}
			} finally {
				await review.viewer.close();
			}
		},
	);

	it("lets successive disconnected Starts release the same ticket while its prior offer drains", async () => {
		const previous = new AbortController();
		const { deliver, responses } = transport();
		const offer = pauseResponse(deliver, previous.signal);
		const review = fixture(offer.deliver);
		const request = { action: "start", ticket };
		try {
			await expect(review.start()).resolves.toStrictEqual({ kind: "pair", code, ticket });
			const draining = review.post(request, previous.signal);
			try {
				await offer.responding;
				previous.abort();
				await pMap(
					Array.from({ length: 3 }, () => new AbortController()),
					async (connection) => {
						const retrying = review.post(request, connection.signal);
						const duplicate = new AbortController();
						const competing = review.post(request, duplicate.signal);
						try {
							await review.post({ action: "pair", ticket: replacementTicket });
							expect(
								[previous.signal, connection.signal, duplicate.signal].map((signal) => responses.get(signal)),
							).toStrictEqual([undefined, undefined, true]);
							await expect(competing).resolves.toStrictEqual(unavailable);
						} finally {
							connection.abort();
						}
						await expect(retrying).resolves.toStrictEqual(unavailable);
					},
					{ concurrency: 1 },
				);
				const retry = review.post(request);
				offer.resume();
				const pair = { kind: "pair", code, ticket };
				expect({
					replies: await Promise.all([draining, retry]),
					admissions: review.run.mock.calls.length,
				}).toStrictEqual({
					replies: [pair, pair],
					admissions: 1,
				});
			} finally {
				offer.resume();
				await draining;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it("withdraws only the closing tab while another Start waits for admission", async () => {
		const admission = Promise.withResolvers<Readonly<AbortSignal>>();
		const release = Promise.withResolvers<void>();
		const review = fixture(undefined, (signal) => {
			admission.resolve(signal);
			return release.promise;
		});
		const otherTicket = "c".repeat(64);
		assert.deepEqual(await review.post({ action: "prepare" }), { kind: "prepared", ticket });
		assert.deepEqual(await review.post({ action: "prepare" }), { kind: "prepared", ticket: otherTicket });
		const first = review.post({ action: "start", ticket });
		const second = review.post({ action: "start", ticket: otherTicket });
		try {
			const signal = await admission.promise;
			const cancelled = Promise.withResolvers<"aborted">();
			signal.addEventListener(
				"abort",
				() => {
					cancelled.resolve("aborted");
				},
				{ once: true },
			);
			const closing = review.post({ action: "close", ticket });
			await expect(Promise.race([cancelled.promise, closing])).resolves.toStrictEqual({ kind: "closed" });
			release.resolve();
			const [withdrawn, offer] = await Promise.all([first, second]);
			expect({ withdrawn, offer, admissions: review.run.mock.calls.length }).toStrictEqual({
				withdrawn: unavailable,
				offer: { kind: "pair", code: "dddd0002", ticket: otherTicket },
				admissions: 1,
			});
		} finally {
			release.resolve();
			await Promise.all([first, second]);
			await review.viewer.close();
		}
	});

	it("cancels an admission when the only Start disconnects before the server finishes its reply", async () => {
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const admitted = Promise.withResolvers<Readonly<AbortSignal>>();
		const review = fixture(deliver, (signal) => {
			admitted.resolve(signal);
			return Promise.resolve();
		});
		const connection = new AbortController();
		try {
			await expect(review.post({ action: "prepare" })).resolves.toStrictEqual({ kind: "prepared", ticket });
			deliver.mockImplementationOnce(() => {
				connection.abort();
				return Promise.resolve(false);
			});
			const start = await review.post({ action: "start", ticket }, connection.signal);
			const { aborted } = await admitted.promise;
			const closed = await review.post({ action: "close", ticket });
			const withdrawn = await review.post({ action: "start", ticket });
			expect({ start, aborted, closed, withdrawn }).toStrictEqual({
				start: { kind: "pair", code, ticket },
				aborted: true,
				closed: { kind: "closed" },
				withdrawn: unavailable,
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("closes a pending first offer without confirming it in Pi", async () => {
		const review = fixture();
		try {
			await review.start();
			const closed = await review.post({ action: "close", ticket });
			const confirmed = await review.confirm();
			const page = await review.post({ action: "pair", ticket });
			expect({ closed, confirmed, page }).toStrictEqual({
				closed: { kind: "closed" },
				confirmed: false,
				page: { kind: "error", reason: "invalid" },
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("withdraws an unconfirmed replacement without closing the paired review", async () => {
		const review = fixture();
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			await review.start(replacementTicket);
			const closed = await review.post({ action: "close", ticket: replacementTicket });
			const confirmed = await review.confirm(replacementCode);
			const page = await review.post({ action: "read", capability });
			expect({ closed, confirmed, page }).toStrictEqual({
				closed: { kind: "closed" },
				confirmed: false,
				page: { kind: "page", capability, operation, revision: 0, comments: [] },
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("closes a confirmed pairing after the first comment page fails", async () => {
		const review = fixture();
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			review.read.mockRejectedValue(new Error("Comments unavailable"));
			const firstPage = await review.post({ action: "pair", ticket });
			const wrongTab = await review.post({ action: "close", ticket: replacementTicket });
			const closed = await review.post({ action: "close", ticket });
			const expired = await review.post({ action: "pair", ticket });
			expect({ firstPage, wrongTab, closed, expired }).toStrictEqual({
				firstPage: { kind: "error", reason: "unverified" },
				wrongTab: unavailable,
				closed: { kind: "closed" },
				expired: { kind: "error", reason: "invalid" },
			});
		} finally {
			await review.viewer.close();
		}
	});

	it.each(["start", "pair"] as const)(
		"joins a withdrawn replacement's %s fence before either Close reply",
		async (action) => {
			const entered = Promise.withResolvers<Readonly<AbortSignal>>();
			const release = Promise.withResolvers<void>();
			const cancelled = Promise.withResolvers<"cancelled">();
			const original = new AbortController();
			const retry = new AbortController();
			const { deliver, responses } = transport();
			const review = fixture(deliver);
			try {
				await review.start();
				assert.strictEqual(await review.confirm(), true);
				await review.post({ action: "pair", ticket });
				await review.start(replacementTicket);
				review.pairingBinding.mockImplementationOnce(async (effect, authority) => {
					authority.signal.addEventListener(
						"abort",
						() => {
							cancelled.resolve("cancelled");
						},
						{ once: true },
					);
					entered.resolve(authority.signal);
					await release.promise;
					effect();
				});
				const requesting = review.post({ action, ticket: replacementTicket });
				try {
					const signal = await Promise.race([
						entered.promise,
						requesting.then(() => assert.fail("Pairing response did not enter the binding fence")),
					]);
					const request = { action: "close", ticket: replacementTicket };
					const closing = review.post(request, original.signal);
					await expect(Promise.race([cancelled.promise, closing])).resolves.toBe("cancelled");
					original.abort();
					const retrying = review.post(request, retry.signal);
					const originalPage = await review.post({ action: "read", capability });
					const beforeDrain = [responses.get(original.signal), responses.get(retry.signal)];
					release.resolve();
					const [result, closed, retried] = await Promise.all([requesting, closing, retrying]);
					expect({ aborted: signal.aborted, beforeDrain, result, closed, retried, originalPage }).toStrictEqual({
						aborted: true,
						beforeDrain: [undefined, undefined],
						result: unavailable,
						closed: { kind: "closed" },
						retried: { kind: "closed" },
						originalPage: { kind: "page", capability, operation, revision: 0, comments: [] },
					});
				} finally {
					release.resolve();
					await requesting;
				}
			} finally {
				await review.viewer.close();
			}
		},
	);

	it.each([
		{
			action: "start",
			ready: (review: Readonly<Pick<ReturnType<typeof fixture>, "post">>) => review.post({ action: "prepare" }),
			readyReply: { kind: "prepared", ticket },
		},
		{
			action: "pair",
			ready: (review: Readonly<Pick<ReturnType<typeof fixture>, "start">>) => review.start(),
			readyReply: { kind: "pair", code, ticket },
		},
	] as const)(
		"enqueues $action under the binding fence and releases it before delivery completes",
		async ({ action, ready, readyReply }) => {
			const checked = Promise.withResolvers<{ readonly callbackResult: unknown }>();
			const releaseFence = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const releaseDelivery = Promise.withResolvers<boolean>();
			const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
			const review = fixture(deliver);
			const offer = { kind: "pair", code, ticket };
			try {
				await expect(ready(review)).resolves.toStrictEqual(readyReply);
				deliver.mockClear();
				deliver.mockReturnValueOnce(releaseDelivery.promise);
				review.pairingBinding.mockImplementationOnce(async (effect) => {
					const runEffect: () => unknown = effect;
					const callbackResult = runEffect();
					checked.resolve({ callbackResult });
					await Promise.resolve(callbackResult);
					await releaseFence.promise;
					released.resolve();
				});
				const requesting = review.post({ action, ticket });
				try {
					const { callbackResult } = await Promise.race([
						checked.promise,
						requesting.then(() => assert.fail("Pairing response did not enter the binding fence")),
					]);
					expect({ callbackResult, bodies: deliver.mock.calls.map(([, response]) => response.body) }).toStrictEqual({
						callbackResult: undefined,
						bodies: [JSON.stringify(offer)],
					});
					releaseFence.resolve();
					await released.promise;
					// A committed advance can still happen before the enqueued response reaches the browser.
					review.pairingBinding.mockRejectedValueOnce(new ReviewConflictError("binding"));
					const confirmed = await review.confirm();
					releaseDelivery.resolve(false);
					expect({ confirmed, reply: await requesting, responses: deliver.mock.calls.length }).toStrictEqual({
						confirmed: undefined,
						reply: offer,
						responses: 1,
					});
					await expect(review.post({ action: "pair", ticket })).resolves.toStrictEqual({
						kind: "error",
						reason: "binding-changed",
					});
				} finally {
					releaseFence.resolve();
					releaseDelivery.resolve(false);
					await requesting;
				}
			} finally {
				await review.viewer.close();
			}
		},
	);

	it("drains an enqueued Start without replying again when the binding fence fails", async () => {
		const enqueued = Promise.withResolvers<Readonly<AbortSignal>>();
		const cancelled = Promise.withResolvers<"cancelled">();
		const releaseDelivery = Promise.withResolvers<boolean>();
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const review = fixture(deliver);
		const connection = new AbortController();
		try {
			await expect(review.post({ action: "prepare" })).resolves.toStrictEqual({ kind: "prepared", ticket });
			deliver.mockClear();
			deliver.mockImplementationOnce((signal) => {
				assert.ok(signal !== undefined);
				signal.addEventListener(
					"abort",
					() => {
						cancelled.resolve("cancelled");
					},
					{ once: true },
				);
				enqueued.resolve(signal);
				return releaseDelivery.promise;
			});
			review.pairingBinding.mockImplementationOnce((effect) => {
				effect();
				return Promise.reject(new ReviewConflictError("binding"));
			});
			const requesting = review.post({ action: "start", ticket }, connection.signal);
			try {
				await Promise.race([enqueued.promise, requesting.then(() => assert.fail("Start did not enqueue the offer"))]);
				await expect(Promise.race([cancelled.promise, requesting])).resolves.toBe("cancelled");
				await expect(review.post({ action: "pair", ticket })).resolves.toStrictEqual({
					kind: "error",
					reason: "binding-changed",
				});
				const closing = review.viewer.close();
				const removedBeforeDrain = review.removePairing.mock.calls.length;
				releaseDelivery.reject(new Error("Delivery failed"));
				const reply = await requesting;
				await closing;
				const responses = deliver.mock.calls.filter((call) => call[2] === connection.signal).length;
				expect({ reply, responses, removedBeforeDrain, removed: review.removePairing.mock.calls.length }).toStrictEqual(
					{
						reply: { kind: "pair", code, ticket },
						responses: 1,
						removedBeforeDrain: 0,
						removed: 1,
					},
				);
			} finally {
				releaseDelivery.resolve(false);
				await requesting;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it("opens the paired page if Pi confirms before the pending Continue callback runs", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const review = fixture();
		try {
			await review.start();
			review.pairingBinding.mockImplementationOnce(async (effect) => {
				entered.resolve();
				await release.promise;
				effect();
			});
			const continuing = review.post({ action: "pair", ticket });
			try {
				await Promise.race([
					entered.promise,
					continuing.then(() => assert.fail("Continue did not enter the binding fence")),
				]);
				assert.strictEqual(await review.confirm(), true);
				release.resolve();
				await expect(continuing).resolves.toStrictEqual({
					kind: "page",
					capability,
					operation,
					revision: 0,
					comments: [],
				});
			} finally {
				release.resolve();
				await continuing;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it("bounds offer checks even if tabs withdraw before their checks drain", async () => {
		const tokens = Array.from({ length: 13 }, (_, index) => (index + 16).toString(16).padStart(64, "0"));
		const nextTicket = "1".repeat(64);
		const review = fixture(undefined, undefined, [...tokens, nextTicket, "2".repeat(64)]);
		const release = Promise.withResolvers<void>();
		const requests: Promise<unknown>[] = [];
		try {
			await review.start();
			await expect(review.confirm()).resolves.toBe(true);
			await pMap(
				[replacementTicket, "e".repeat(64), replacementCapability, ...tokens],
				async (pendingTicket) => {
					await expect(review.post({ action: "prepare" })).resolves.toStrictEqual({
						kind: "prepared",
						ticket: pendingTicket,
					});
					const entered = Promise.withResolvers<Readonly<AbortSignal>>();
					review.pairingBinding.mockImplementationOnce(async (_effect, { signal }) => {
						entered.resolve(signal);
						await release.promise;
					});
					requests.push(review.post({ action: "start", ticket: pendingTicket }));
					const signal = await entered.promise;
					requests.push(review.post({ action: "close", ticket: pendingTicket }));
					await expect(review.post({ action: "pair", ticket: pendingTicket })).resolves.toStrictEqual({
						kind: "error",
						reason: "invalid",
					});
					assert.equal(signal.aborted, true);
				},
				{ concurrency: 1 },
			);
			await expect(review.post({ action: "prepare" })).resolves.toStrictEqual({ kind: "prepared", ticket: nextTicket });
			await expect(review.post({ action: "start", ticket: nextTicket })).resolves.toStrictEqual({
				kind: "error",
				reason: "conflict",
			});
		} finally {
			release.resolve();
			await Promise.all(requests);
			await review.viewer.close();
		}
	});

	it("joins an enqueued pending Continue on paired Close without disturbing a replacement tab", async () => {
		const enqueued = Promise.withResolvers<Readonly<AbortSignal>>();
		const release = Promise.withResolvers<boolean>();
		const cancelled = Promise.withResolvers<"cancelled">();
		const { deliver, responses } = transport();
		const delivery = vi.fn<Delivery>(deliver);
		const review = fixture(delivery);
		const closeConnection = new AbortController();
		try {
			await review.start();
			delivery.mockImplementationOnce((signal) => {
				assert.ok(signal !== undefined);
				signal.addEventListener(
					"abort",
					() => {
						cancelled.resolve("cancelled");
					},
					{ once: true },
				);
				enqueued.resolve(signal);
				return release.promise;
			});
			const continuing = review.post({ action: "pair", ticket });
			try {
				const signal = await Promise.race([
					enqueued.promise,
					continuing.then(() => assert.fail("Continue did not enqueue the pending offer")),
				]);
				assert.strictEqual(await review.confirm(), true);
				const replacement = await review.start(replacementTicket);
				const closing = review.post({ action: "close", capability }, closeConnection.signal);
				await expect(Promise.race([cancelled.promise, closing])).resolves.toBe("cancelled");
				const pending = await review.post({ action: "pair", ticket: replacementTicket });
				const closedBeforeDrain = responses.get(closeConnection.signal);
				release.resolve(!signal.aborted);
				expect({
					aborted: signal.aborted,
					result: await continuing,
					closedBeforeDrain,
					closed: await closing,
					pending,
				}).toStrictEqual({
					aborted: true,
					result: { kind: "pair", code, ticket },
					closedBeforeDrain: undefined,
					closed: { kind: "closed" },
					pending: replacement,
				});
			} finally {
				release.resolve(false);
				await continuing;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it.each(["start", "pair"] as const)("joins a cancelled %s fence before releasing admission", async (action) => {
		const entered = Promise.withResolvers<Readonly<AbortSignal>>();
		const release = Promise.withResolvers<void>();
		const review = fixture();
		try {
			await review.start();
			review.pairingBinding.mockImplementationOnce(async (effect, authority) => {
				entered.resolve(authority.signal);
				await release.promise;
				effect();
			});
			const requesting = review.post({ action, ticket });
			try {
				const signal = await Promise.race([
					entered.promise,
					requesting.then(() => assert.fail("Pairing response did not enter the binding fence")),
				]);
				const closing = review.viewer.close();
				await expect(review.post({ action: "pair", ticket })).resolves.toStrictEqual(unavailable);
				const removedBeforeDrain = review.removePairing.mock.calls.length;
				release.resolve();
				const result = await requesting;
				await closing;
				expect({
					aborted: signal.aborted,
					removedBeforeDrain,
					result,
					removed: review.removePairing.mock.calls.length,
				}).toStrictEqual({ aborted: true, removedBeforeDrain: 0, result: unavailable, removed: 1 });
			} finally {
				release.resolve();
				await requesting;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it("applies pairing in the binding fence and allows only one confirmation at a time", async () => {
		const entered = Promise.withResolvers<void>();
		const apply = Promise.withResolvers<void>();
		const applied = Promise.withResolvers<void>();
		const leave = Promise.withResolvers<void>();
		const review = fixture();
		try {
			const offer = await review.start();
			review.pairingBinding.mockClear();
			review.pairingBinding.mockImplementationOnce(async (effect) => {
				entered.resolve();
				await apply.promise;
				effect();
				applied.resolve();
				await leave.promise;
			});
			const confirming = review.confirm();
			try {
				await Promise.race([
					entered.promise,
					confirming.then(() => assert.fail("Confirmation did not enter its fence")),
				]);
				const duplicate = await review.confirm();
				const attempts = review.pairingBinding.mock.calls.length;
				const before = await review.post({ action: "pair", ticket });
				apply.resolve();
				await applied.promise;
				const inside = await review.post({ action: "pair", ticket });
				leave.resolve();
				const confirmed = await confirming;
				expect({
					duplicate,
					before,
					inside,
					confirmed,
					attempts,
				}).toStrictEqual({
					duplicate: undefined,
					before: offer,
					inside: { kind: "page", capability, operation, revision: 0, comments: [] },
					confirmed: true,
					attempts: 1,
				});
			} finally {
				apply.resolve();
				leave.resolve();
				await confirming;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it("retries withdrawal while its confirmation drains without closing the paired tab", async () => {
		const entered = Promise.withResolvers<Readonly<AbortSignal>>();
		const release = Promise.withResolvers<void>();
		const originalClose = new AbortController();
		const retried = new AbortController();
		const { deliver, responses } = transport();
		const review = fixture(deliver);
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			await review.start(replacementTicket);
			review.pairingBinding.mockImplementationOnce(async (effect, authority) => {
				entered.resolve(authority.signal);
				await release.promise;
				effect();
			});
			const confirming = review.confirm(replacementCode);
			try {
				const signal = await Promise.race([
					entered.promise,
					confirming.then(() => assert.fail("Replacement confirmation did not enter its fence")),
				]);
				const aborted = Promise.withResolvers<"aborted">();
				signal.addEventListener(
					"abort",
					() => {
						aborted.resolve("aborted");
					},
					{ once: true },
				);
				const request = { action: "close", ticket: replacementTicket };
				const closing = review.post(request, originalClose.signal);
				try {
					await expect(Promise.race([aborted.promise, closing])).resolves.toBe("aborted");
					originalClose.abort();
					const retry = review.post(request, retried.signal);
					const original = await review.post({ action: "read", capability });
					const responsesBeforeDrain = [responses.get(originalClose.signal), responses.get(retried.signal)];
					release.resolve();
					const [confirmed, closed, retriedClose] = await Promise.all([confirming, closing, retry]);
					expect({
						responsesBeforeDrain,
						original,
						confirmed,
						closed,
						retriedClose,
						removed: review.removePairing.mock.calls.length,
					}).toStrictEqual({
						responsesBeforeDrain: [undefined, undefined],
						original: { kind: "page", capability, operation, revision: 0, comments: [] },
						confirmed: undefined,
						closed: { kind: "closed" },
						retriedClose: { kind: "closed" },
						removed: 0,
					});
				} finally {
					release.resolve();
					await closing;
				}
			} finally {
				release.resolve();
				await confirming;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it("drains a cancelled confirmation before releasing admission and suppresses its result", async () => {
		const entered = Promise.withResolvers<Readonly<AbortSignal>>();
		const release = Promise.withResolvers<void>();
		const review = fixture();
		try {
			await review.start();
			review.pairingBinding.mockImplementationOnce(async (effect, authority) => {
				effect();
				entered.resolve(authority.signal);
				await release.promise;
			});
			const confirming = review.confirm();
			try {
				const signal = await Promise.race([
					entered.promise,
					confirming.then(() => assert.fail("Confirmation did not enter its fence")),
				]);
				const closing = review.viewer.close();
				await expect(review.post({ action: "pair", ticket })).resolves.toStrictEqual(unavailable);
				const removedBeforeDrain = review.removePairing.mock.calls.length;
				release.resolve();
				const confirmed = await confirming;
				await closing;
				expect({
					aborted: signal.aborted,
					removedBeforeDrain,
					confirmed,
					removed: review.removePairing.mock.calls.length,
				}).toStrictEqual({
					aborted: true,
					removedBeforeDrain: 0,
					confirmed: undefined,
					removed: 1,
				});
			} finally {
				release.resolve();
				await confirming;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it("reports a superseded binding at confirmation without starting the first read", async () => {
		const review = fixture();
		try {
			await review.start();
			const superseded = new ReviewConflictError("binding");
			review.pairingBinding.mockRejectedValueOnce(
				new AggregateError([superseded], "Confirm failed", { cause: superseded }),
			);
			const confirmed = await review.confirm();
			const pair = await review.post({ action: "pair", ticket });
			expect({ confirmed, pair, reads: review.read.mock.calls.length }).toStrictEqual({
				confirmed: undefined,
				pair: { kind: "error", reason: "binding-changed" },
				reads: 0,
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("reports a superseded binding when review admission refuses it", async () => {
		const review = fixture(undefined, () => Promise.reject(new ReviewConflictError("binding")));
		try {
			await expect(review.start()).resolves.toStrictEqual({
				kind: "error",
				reason: "binding-changed",
			});
		} finally {
			await review.viewer.close();
		}
	});

	it.each([
		{ action: "pair", method: "read", request: { action: "pair", ticket } },
		{
			action: "add",
			method: "submit",
			request: { action: "add", capability, operation, revision: "0", comment: "Do not reroute" },
		},
	] as const)("ends review when $action finds a superseded binding", async ({ method, request }) => {
		const review = fixture();
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			const superseded = new ReviewConflictError("binding");
			review[method].mockRejectedValueOnce(
				new AggregateError([superseded], "Review work failed", { cause: superseded }),
			);
			const rejected = await review.post(request);
			const later = await review.post({ action: "read", capability });
			expect({ rejected, later }).toStrictEqual({
				rejected: { kind: "error", reason: "binding-changed" },
				later: { kind: "error", reason: "binding-changed" },
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("checks authority without opening a Comments page or changing an exact Add refusal", async () => {
		const review = fixture();
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			const middle = { items: [], revision: 0, nextCursor: "oldest-page" };
			review.read.mockImplementationOnce((_input, _authority, present) => {
				present(middle);
				return Promise.resolve(middle);
			});
			const page = { kind: "page", capability, operation, comments: [], revision: 0 };
			await expect(review.post({ action: "read", capability, cursor: "middle-page" })).resolves.toStrictEqual({
				...page,
				cursor: "oldest-page",
			});
			review.advance();
			const add = { action: "add", capability, operation, revision: "0", comment: "A refused Add" };
			const stale = { kind: "error", reason: "stale" };
			const refused = await review.post(add);
			const bindingsBeforeCheck = review.pairingBinding.mock.calls.length;
			const checked = await review.post({ action: "check", capability });
			const retried = await review.post(add);
			expect({
				refused,
				checked,
				retried,
				bindingChecks: review.pairingBinding.mock.calls.length - bindingsBeforeCheck,
				reads: review.read.mock.calls.map(([input]) => input),
				submissions: review.submit.mock.calls.length,
				replays: review.replay.mock.calls.length,
			}).toStrictEqual({
				refused: stale,
				checked: { kind: "checked" },
				retried: stale,
				bindingChecks: 1,
				reads: [{ limit: 10 }, { limit: 10, cursor: "middle-page" }],
				submissions: 1,
				replays: 0,
			});
			const older = await review.post({ action: "read", capability, cursor: middle.nextCursor });
			expect({ older, read: review.read.mock.calls.at(-1)?.[0] }).toStrictEqual({
				older: { ...page, operation: nextOperation, revision: 1 },
				read: { limit: 10, cursor: "oldest-page" },
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("checks only the live paired capability and accepts no Comments fields", async () => {
		const review = fixture();
		try {
			const check = { action: "check", capability };
			const unopened = await review.post(check);
			await review.start();
			const offered = await review.post(check);
			const pairing = await review.confirmCode();
			assert.ok(typeof pairing === "object");
			const checking = review.pairingBinding.mock.calls.length;
			const invalid = { kind: "error", reason: "invalid" };
			const withTicket = await review.post({ action: "check", ticket });
			const withCursor = await review.post({ ...check, cursor: "older" });
			const withAddFields = await review.post({ ...check, operation, revision: "0", comment: "Not an Add" });
			const otherCapability = await review.post({ ...check, capability: replacementCapability });
			expect({ unopened, offered, withTicket, withCursor, withAddFields, otherCapability }).toStrictEqual({
				unopened: unavailable,
				offered: unavailable,
				withTicket: invalid,
				withCursor: invalid,
				withAddFields: invalid,
				otherCapability: unavailable,
			});
			expect(review.pairingBinding).toHaveBeenCalledTimes(checking);
			const checked = await review.post(check);
			const pairingCurrent = pairing.isCurrent();
			const closed = await review.post({ action: "close", capability });
			const ended = await review.post(check);
			expect({ checked, pairingCurrent, closed, ended, reads: review.read.mock.calls.length }).toStrictEqual({
				checked: { kind: "checked" },
				pairingCurrent: true,
				closed: { kind: "closed" },
				ended: unavailable,
				reads: 0,
			});
		} finally {
			await review.viewer.close();
		}
	});

	it.each([
		{ kind: "binding", outcome: { kind: "error", reason: "binding-changed" } },
		{ kind: "authority", outcome: unavailable },
	] as const)("returns a typed refusal when the check fence rejects $kind", async ({ kind, outcome }) => {
		const review = fixture();
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			review.pairingBinding.mockRejectedValueOnce(new ReviewConflictError(kind));
			const check = { action: "check", capability };
			await expect(review.post(check)).resolves.toStrictEqual(outcome);
			await expect(review.post(check)).resolves.toStrictEqual(outcome);
			expect(review.read).not.toHaveBeenCalled();
		} finally {
			await review.viewer.close();
		}
	});

	it("rechecks the binding for each quotation while the previous match drains", async () => {
		const row = { annotationId: reviewAnnotationId(capability, operation), version: 1, comment: "Which total?" };
		const exact = "Total";
		const annotation = {
			...row,
			resolvedAgainst: { artefactId: binding.artefactId, version: 2 },
			bindingGeneration: binding.generation,
			match: { kind: "quote", anchor: { kind: "quote", start: 0, exact } },
		} as const;
		const review = fixture(
			undefined,
			undefined,
			[],
			{ text: "Total or Total" },
			(_input, authority, _targets, present) => {
				authority.requireCurrent();
				const page = { items: [annotation] };
				present(page);
				return Promise.resolve(page);
			},
			origin,
			{
				originalAnnotation: vi.fn<NonNullable<Session["originalAnnotation"]>>(),
				confirmEarlierQuote: vi.fn<NonNullable<Session["confirmEarlierQuote"]>>(),
			},
		);
		const release = Promise.withResolvers<void>();
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			await expect(review.post({ action: "earlier", capability, view: "1".repeat(64) })).resolves.toStrictEqual({
				kind: "earlier",
				pins: [{ ...row, kind: "quote", exact, placement: replacementTicket, match: { kind: "ambiguous", count: 2 } }],
			});
			const match = { action: "quote-match", capability, placement: replacementTicket, index: "0" };
			review.pairingBinding.mockImplementationOnce(async (effect, authority) => {
				authority.requireCurrent();
				effect();
				await release.promise;
			});
			const first = review.request(match);
			const response = await first.response;
			const initial: unknown = JSON.parse(response.body);
			const next = review.post({ ...match, index: "1" });
			const excess = await review.post(match);
			release.resolve();
			await first.handled;
			expect({ initial, next: await next, excess }).toStrictEqual({
				initial: { kind: "quote-match", index: 0, range: { start: 0, end: 5, exact } },
				next: { kind: "quote-match", index: 1, range: { start: 9, end: 14, exact } },
				excess: { kind: "error", reason: "conflict" },
			});
			review.pairingBinding.mockRejectedValueOnce(new ReviewConflictError("binding"));
			await expect(review.post({ ...match, index: "1" })).resolves.toStrictEqual({
				kind: "error",
				reason: "binding-changed",
			});
		} finally {
			release.resolve();
			await review.viewer.close();
		}
	});

	it("delivers the matched point only to the paired Earlier recipient and binds its cursor to the view", async () => {
		const pin = { annotationId: reviewAnnotationId(capability, operation), version: 1, comment: "A prior pin" };
		const targets = new Map([
			[
				"a".repeat(64),
				{ structure: "f".repeat(64), label: "Total", context: { text: "Total", digest: "c".repeat(64), unique: true } },
			],
		]);
		const placement = {
			...pin,
			resolvedAgainst: { artefactId: binding.artefactId, version: 2 },
			bindingGeneration: binding.generation,
			match: { kind: "unique", point: { nodeId: "a".repeat(64), position: { x: 0, y: 1 } } },
		} as const;
		const pages = [{ items: [], nextCursor: "private cursor" }, { items: [placement] }].values();
		const earlier = vi.fn<NonNullable<Session["earlierAnnotations"]>>(async (_input, authority, inventory, present) => {
			assert.deepStrictEqual(inventory, targets);
			await Promise.resolve();
			authority.requireCurrent();
			const page = pages.next().value;
			assert.ok(page !== undefined);
			present(page);
			return page;
		});
		const review = fixture(undefined, undefined, [], { targets }, earlier);
		try {
			await review.start();
			const fields = { action: "earlier", capability, view: "1".repeat(64) };
			await expect(review.post(fields)).resolves.toStrictEqual(unavailable);
			expect(earlier).not.toHaveBeenCalled();
			assert.strictEqual(await review.confirm(), true);
			const cursor = replacementTicket;
			await expect(review.post(fields)).resolves.toStrictEqual({ kind: "earlier", pins: [], cursor });
			expect({
				otherView: await review.post({ ...fields, view: "2".repeat(64), cursor }),
				otherRecipient: await review.post({ ...fields, capability: "3".repeat(64), cursor }),
				continuation: await review.post({ ...fields, cursor }),
				inputs: earlier.mock.calls.map(([input]) => input),
			}).toStrictEqual({
				otherView: { kind: "error", reason: "invalid" },
				otherRecipient: unavailable,
				continuation: { kind: "earlier", pins: [{ ...pin, kind: "pin", point: placement.match.point }] },
				inputs: [{}, { cursor: "private cursor" }],
			});
		} finally {
			await review.viewer.close();
		}
	});

	it.each([
		{ action: "check", capability },
		{ action: "earlier", capability, view: "1".repeat(64) },
	])("drains active $action work before acknowledging Close without delivering success", async (fields) => {
		const entered = Promise.withResolvers<Readonly<AbortSignal>>();
		const release = Promise.withResolvers<void>();
		const { deliver, responses } = transport();
		const review = fixture(deliver, undefined, [], undefined, async (_input, authority, _inventory, present) => {
			entered.resolve(authority.signal);
			await release.promise;
			const page = { items: [] };
			present(page);
			return page;
		});
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			review.pairingBinding.mockImplementationOnce(async (effect, authority) => {
				entered.resolve(authority.signal);
				await release.promise;
				effect();
			});
			const checking = review.post(fields);
			try {
				const signal = await Promise.race([
					entered.promise,
					checking.then(() => assert.fail("The paired read did not enter admitted work")),
				]);
				const aborted = Promise.withResolvers<void>();
				signal.addEventListener(
					"abort",
					() => {
						aborted.resolve();
					},
					{ once: true },
				);
				const connection = new AbortController();
				const closing = review.post({ action: "close", capability }, connection.signal);
				await Promise.race([aborted.promise, closing.then(() => assert.fail("Close did not abort the check"))]);
				const acknowledgedBeforeDrain = responses.get(connection.signal);
				release.resolve();
				expect({ acknowledgedBeforeDrain, checked: await checking, closed: await closing }).toStrictEqual({
					acknowledgedBeforeDrain: undefined,
					checked: unavailable,
					closed: { kind: "closed" },
				});
			} finally {
				release.resolve();
				await checking;
			}
		} finally {
			await review.viewer.close();
		}
	});

	it.each(["<main></main>", "<div style='display:none'>Loading</div>", "<svg><path/></svg>"])(
		"explains a script-dependent original document with %s",
		async (content) => {
			const snapshot = publishedPreviewFixture(`${content}<script>draw()</script>`);
			const comment = {
				annotationId: reviewAnnotationId(capability, operation),
				version: 1,
				comment: "Check the chart",
				resolvedAgainst: { ...snapshot.version.ref, version: 2 },
				match: { kind: "document" },
			} as const;
			const html = await originalRendition(comment, { snapshot, document: true });
			assert.ok(html !== undefined);
			const messages = elements(html, ["p"]).filter(({ attributes }) => attributes["role"] === "status");
			expect(messages.map(({ text }) => text)).toStrictEqual([
				"Scripts are off. If content is missing, ask Pi to add a static version.",
			]);
		},
	);

	it("explains when the original whole artefact cannot be displayed as text", async () => {
		const snapshot = publishedPreviewFixture(new Uint8Array([255]));
		const comment = {
			annotationId: reviewAnnotationId(capability, operation),
			version: 1,
			comment: "Review this publication",
			resolvedAgainst: { ...snapshot.version.ref, version: 2 },
			match: { kind: "document" },
		} as const;
		const html = await originalRendition(comment, { snapshot, document: true });
		assert.ok(html !== undefined);
		expect(elements(html, ["p", "script"])).toStrictEqual([
			htmlElement("p", { role: "status" }, "Binary or invalid UTF-8 file. Ask Pi for a UTF-8 text copy."),
		]);
	});

	it.each([
		{ reason: "oversized HTML", suffix: "x".repeat(STATIC_HTML_LIMITS.sourceBytes) },
		{ reason: "a missing local image", suffix: '<img src="absent.png">' },
	])("shows exact source for a whole-artefact comment when $reason prevents a preview", async ({ suffix }) => {
		const source = `\n</code></pre><script>check("A&B")</script>\r\n${suffix}`;
		const snapshot = publishedPreviewFixture(source, [{ path: "theme.css", mediaType: "text/css", data: "body{}" }]);
		const pin = {
			annotationId: reviewAnnotationId(capability, operation),
			version: 1,
			comment: "Check the whole artefact",
			resolvedAgainst: { ...snapshot.version.ref, version: 2 },
			match: { kind: "document" },
		} as const;
		const original = { snapshot, document: true } as const;
		const html = await originalRendition(pin, original);
		assert.ok(html !== undefined);
		expect(elements(html, ["pre", "script", "img"])).toStrictEqual([htmlElement("pre", {}, source)]);

		const [, asset] = snapshot.files;
		assert.ok(asset !== undefined);
		asset.data.fill(0);
		await expect(originalRendition(pin, original)).rejects.toBeInstanceOf(InertPreviewError);
	});

	it("serves the marked original once to the paired viewer and revokes outstanding tickets", async () => {
		await withReferenceStore(async (root) => {
			const html =
				'<details><summary>Section</summary><p id="original-pin">Total</p></details><pre>\n\n\nFirst line</pre><script>secret()</script>';
			const { version } = await seedReferenceVersion(root, html);
			const { version: selected } = await seedReferenceVersion(root, "No targets here");
			const snapshot = await root.run((scope) => new PublishedReads(root).read({ ref: version.ref }, scope));
			const { targets } = await transformReviewRendition(snapshot);
			const nodeId = targets?.entries().find(([, target]) => target.label === "Total")?.[0];
			assert.ok(nodeId !== undefined);
			const pin = await seedNativeEarlierPin(root, version.ref, "Check the total", nodeId);
			const interrupted = "4".repeat(64);
			const last = "5".repeat(64);
			const review = fixture(
				undefined,
				undefined,
				[interrupted, last],
				{ targets: new Map(), text: "No targets here" },
				nativeReviewSession(root, selected.ref),
			);
			const get = async (token: string, host = origin.host, delivered = true) => {
				const reply = Promise.withResolvers<LocalApprovalResponse>();
				await review.viewer.handleOriginal(
					{
						method: "GET",
						target: `/rendition?original=${token}`,
						rawHeaders: ["Host", host],
						disconnected: new AbortController().signal,
						readBody: () => Promise.resolve(""),
						respond: (response) => {
							reply.resolve(response);
							return Promise.resolve(delivered);
						},
					},
					token,
				);
				return reply.promise;
			};
			try {
				await review.start();
				assert.strictEqual(await review.confirm(), true);
				await review.post({ action: "pair", ticket });
				const read = { action: "earlier", capability, view: "8".repeat(64) };
				await expect(review.post(read)).resolves.toStrictEqual({
					kind: "earlier",
					pins: [{ ...pin, placement: replacementTicket }],
				});
				const open = { action: "original", capability, placement: replacementTicket };
				expect({
					other: await review.post({ ...open, capability: "9".repeat(64) }),
					suppliedVersion: await review.post({ ...open, version: "1" }),
					unknown: await review.post({ ...open, placement: "7".repeat(64) }),
				}).toStrictEqual({
					other: unavailable,
					suppliedVersion: { kind: "error", reason: "invalid" },
					unknown: { kind: "error", reason: "stale" },
				});
				const first = "e".repeat(64);
				const check = { action: "check", capability, original: replacementCapability };
				const unverified = { kind: "error", reason: "unverified" };
				const denied = { status: 404, body: JSON.stringify(unavailable) };
				const refused = async (token: string, host?: string) => {
					const { status, body } = await get(token, host);
					return { status, body };
				};
				expect({
					first: await review.post(open),
					second: await review.post(open),
					replaced: await refused(first),
					wrongHost: await refused(replacementCapability, "other.example"),
					pending: await review.post(check),
					malformed: await review.post({ ...check, original: "invalid" }),
				}).toStrictEqual({
					first: { kind: "original", version: 1, ticket: first },
					second: { kind: "original", version: 1, ticket: replacementCapability },
					replaced: denied,
					wrongHost: denied,
					pending: unverified,
					malformed: { kind: "error", reason: "invalid" },
				});
				const response = await get(replacementCapability);
				const nodes = elements(response.body, ["details", "p", "pre", "script"]);
				expect({
					status: response.status,
					policy: response.headers["Content-Security-Policy"],
					nodes: nodes.map(({ tag, attributes, text }) => ({
						tag,
						open: attributes["open"],
						id: attributes["id"],
						text,
					})),
					repeated: await refused(replacementCapability),
					served: await review.post(check),
					wrongTicket: await review.post({ ...check, original: first }),
				}).toStrictEqual({
					status: 200,
					policy: `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors ${origin.origin}; sandbox;`,
					nodes: [
						{ tag: "details", open: "", id: undefined, text: "SectionTotal" },
						{ tag: "p", open: undefined, id: "original-pin", text: "Total" },
						{ tag: "pre", open: undefined, id: undefined, text: "\nFirst line" },
					],
					repeated: denied,
					served: { kind: "checked" },
					wrongTicket: unverified,
				});
				const issued = await review.post(open);
				const replaced = await review.post(check);
				const attempted = await get(interrupted, origin.host, false);
				expect({
					issued,
					replaced,
					attempted: attempted.status,
					checked: await review.post({ ...check, original: interrupted }),
					repeated: await refused(interrupted),
					next: await review.post(open),
					close: await review.post({ action: "close", capability }),
					revoked: await refused(last),
				}).toStrictEqual({
					issued: { kind: "original", version: 1, ticket: interrupted },
					replaced: unverified,
					attempted: 200,
					checked: unverified,
					repeated: denied,
					next: { kind: "original", version: 1, ticket: last },
					close: { kind: "closed" },
					revoked: denied,
				});
			} finally {
				await review.viewer.close();
			}
		});
	});

	it("places an earlier pin only with the paired tab's current choice and restores it on the next read", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			const { version: selected } = await seedReferenceVersion(root, "Updated chart");
			const pin = await seedNativeEarlierPin(root, original.ref, "Which total?");
			const first = "1".repeat(64);
			const second = "2".repeat(64);
			const target = { label: "Total", structure: "f".repeat(64), context: totalContext };
			const targets = new Map([
				[first, target],
				[second, target],
			]);
			const review = fixture(
				undefined,
				undefined,
				["5".repeat(64)],
				{ targets },
				nativeReviewSession(root, selected.ref),
			);
			try {
				await review.start();
				assert.strictEqual(await review.confirm(), true);
				await review.post({ action: "pair", ticket });
				const read = { action: "earlier", capability, view: "8".repeat(64) };
				await expect(review.post(read)).resolves.toStrictEqual({
					kind: "earlier",
					pins: [{ ...pin, placement: replacementTicket, candidates: [first, second], position: { x: 0.2, y: 0.75 } }],
				});
				const place = {
					action: "place",
					capability,
					placement: replacementTicket,
					choice: JSON.stringify({ kind: "candidate", nodeId: second }),
				};
				const other = await review.post({ ...place, capability: "9".repeat(64) });
				const invalid = await review.post({
					...place,
					choice: JSON.stringify({ kind: "candidate", nodeId: "6".repeat(64) }),
				});
				const confirmed = await review.post(place);
				const stale = await review.post(place);
				expect({ other, invalid, confirmed, stale }).toStrictEqual({
					other: unavailable,
					invalid: { kind: "error", reason: "invalid" },
					confirmed: {
						kind: "placed",
						point: { nodeId: second, position: { x: 0.2, y: 0.75 } },
						placement: "e".repeat(64),
					},
					stale: { kind: "error", reason: "stale" },
				});
				const point = { nodeId: first, position: { x: 0.3, y: 0.5 } };
				const moved = await review.post({
					...place,
					placement: "e".repeat(64),
					choice: JSON.stringify({ kind: "manual", point }),
				});
				expect(moved).toStrictEqual({ kind: "placed", point, placement: replacementCapability });
				await expect(review.post({ ...read, view: "7".repeat(64) })).resolves.toStrictEqual({
					kind: "earlier",
					pins: [{ ...pin, point, placement: "5".repeat(64) }],
				});
			} finally {
				await review.viewer.close();
			}
		});
	});

	it("drains native historical metadata before acknowledging paired Close", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			const { version: selected } = await seedReferenceVersion(root, "Later review");
			const pin = await seedNativeEarlierPin(root, original.ref, "Keep this original pin in checked history");
			const locks = await readdir(root.paths.locks);
			const owner = locks.find((path) => path.startsWith("review-"));
			assert.ok(owner !== undefined);
			const ownerLock = join(root.paths.locks, owner);
			await unlink(join(root.versionPath(original.ref), "files", "index.html"));

			const io = nativeHistoricalHeadBarrier(root, owner);
			const journals = new ReviewJournals(root, io.options);
			const connections = pairedDrainTransport(io.drained);
			const { deliveries } = connections;
			const review = fixture(
				connections.deliver,
				undefined,
				[],
				undefined,
				nativeReviewSession(root, selected.ref, journals),
			);
			const pending: Promise<unknown>[] = [];
			try {
				await review.start();
				assert.strictEqual(await review.confirm(), true);
				await expect(review.post({ action: "pair", ticket })).resolves.toStrictEqual({
					kind: "page",
					capability,
					operation,
					revision: 0,
					comments: [],
				});
				const fields = { action: "earlier", capability, view: "1".repeat(64) };
				await expect(review.post(fields)).resolves.toStrictEqual({
					kind: "earlier",
					pins: [{ ...pin, placement: replacementTicket }],
				});
				io.arm();
				const reading = review.post(fields, connections.reading);
				pending.push(reading);
				const signal = await Promise.race([
					io.entered,
					reading.then(() => assert.fail("Earlier bypassed native metadata")),
				]);
				assert.equal(signal.aborted, false);
				const aborted = Promise.withResolvers<void>();
				signal.addEventListener(
					"abort",
					() => {
						aborted.resolve();
					},
					{ once: true },
				);
				const closing = review.post({ action: "close", capability }, connections.closing);
				pending.push(closing);
				await Promise.race([
					aborted.promise,
					closing.then(() => assert.fail("Close did not abort the admitted native read")),
				]);
				expect({ aborted: signal.aborted, held: await root.locks.probe(ownerLock), deliveries }).toStrictEqual({
					aborted: true,
					held: "held",
					deliveries: [],
				});
				io.release();
				const [earlierReply, closeReply] = await Promise.all([reading, closing]);
				expect({
					earlierReply,
					closeReply,
					deliveries,
					lock: await root.locks.probe(ownerLock),
					oldRecipient: await review.post(fields),
					prepared: await review.post({ action: "prepare" }),
				}).toStrictEqual({
					earlierReply: unavailable,
					closeReply: { kind: "closed" },
					deliveries: [
						{ status: 404, reply: unavailable, ioDrained: true },
						{ status: 200, reply: { kind: "closed" }, ioDrained: true },
					],
					lock: "free",
					oldRecipient: unavailable,
					prepared: { kind: "prepared", ticket: replacementCapability },
				});
			} finally {
				io.release();
				await Promise.allSettled(pending);
				await review.viewer.close();
			}
		});
	});

	it.each([
		{ first: "save", second: "check" },
		{ first: "check", second: "save" },
	] as const)(
		"admits an autosave and a pick check while a Comments read drains, with $first first",
		async ({ first, second }) => {
			const barrier = nativeReferenceCloseBarrier();
			await withReferenceStore(
				async (root) => {
					const { version } = await seedReferenceVersion(root);
					const session = nativeReviewSession(root, version.ref);
					const review = await loopbackReview(session);
					try {
						await review.exchange({ action: "prepare" });
						await review.exchange({ action: "start", ticket });
						assert.equal(await review.confirm(), true);
						await review.exchange({ action: "pair", ticket });
						const read = review.post({ action: "read", capability }, barrier.arm);
						await Promise.race([
							barrier.entered,
							read.settled.then(() => assert.fail("Comments finished before the retention lock closed")),
						]);
						await expect(read.reply).resolves.toStrictEqual({
							status: 200,
							body: { kind: "page", capability, operation, revision: 0, comments: [] },
						});

						const comment = "Use the newly selected target";
						const requests = {
							save: { action: "save-draft", capability, operation: nextOperation, revision: "0", comment },
							check: { action: "check", capability },
						};
						const order: string[] = [];
						const post = (kind: keyof typeof requests) =>
							review.post(requests[kind], () => {
								order.push(kind);
							});
						const firstRequest = post(first);
						const firstReply = await firstRequest.replyDuringAdmission();
						const secondRequest = post(second);
						const secondReply = await secondRequest.replyDuringAdmission();
						const excessSave = await review.post(requests.save).replyDuringAdmission();
						const excessCheck = await review.post(requests.check).replyDuringAdmission();
						barrier.release();

						const replies = await Promise.all([firstRequest.reply, secondRequest.reply]);
						const conflict = { status: 409, body: { kind: "error", reason: "conflict" } };
						const draft = { status: "saved", revision: 1, userComment: comment, target: { kind: "document" } };
						const expected = {
							save: {
								status: 200,
								body: { kind: "draft", owner: session.viewerDraftSelection.owner, operation: nextOperation, draft },
							},
							check: { status: 200, body: { kind: "checked" } },
						};
						expect({ firstReply, secondReply, excessSave, excessCheck, order, replies }).toStrictEqual({
							firstReply: undefined,
							secondReply: undefined,
							excessSave: conflict,
							excessCheck: conflict,
							order: [first, second],
							replies: [expected[first], expected[second]],
						});
					} finally {
						barrier.release();
						await review.close();
					}
				},
				{ locks: barrier.locks },
			);
		},
	);

	it("saves selected Add while a replied Earlier drains and overlapping Earlier is refused on native loopback", async () => {
		const barrier = nativeReferenceCloseBarrier();
		const { locks } = barrier;
		await withReferenceStore(
			async (root) => {
				const { version: original } = await seedReferenceVersion(root);
				const { version: selected } = await seedReferenceVersion(root, "Selected review");
				const pin = await seedNativeEarlierPin(root, original.ref, "Checked historical pin");
				const session = nativeReviewSession(root, selected.ref);
				const review = await loopbackReview(session);
				const referenceLock = join(root.paths.locks, "references.lock");
				try {
					assert.deepStrictEqual(await review.exchange({ action: "prepare" }), {
						status: 200,
						body: { kind: "prepared", ticket },
					});
					await expect(review.exchange({ action: "start", ticket })).resolves.toStrictEqual({
						status: 200,
						body: { kind: "pair", code, ticket },
					});
					assert.equal(await review.confirm(), true);
					const empty = { kind: "page", capability, operation, revision: 0, comments: [] };
					await expect(review.exchange({ action: "pair", ticket })).resolves.toStrictEqual({
						status: 200,
						body: empty,
					});

					const earlier = { action: "earlier", capability, view: "1".repeat(64) };
					const originalRead = review.post(earlier, barrier.arm);
					await Promise.race([
						barrier.entered,
						originalRead.settled.then(() =>
							assert.fail("Earlier settled without entering post-reply retention release"),
						),
					]);
					await expect(originalRead.reply).resolves.toStrictEqual({
						status: 200,
						body: { kind: "earlier", pins: [{ ...pin, placement: replacementTicket }] },
					});
					await expect(locks.probe(referenceLock)).resolves.toBe("held");

					const reopened = { ...earlier, view: "2".repeat(64) };
					const replacement = review.post(reopened);
					const earlierBeforeDrain = await replacement.replyDuringAdmission();
					const comment = "Save this selected comment";
					const add = review.post({ action: "add", capability, operation, revision: "0", comment });
					const addBeforeDrain = await add.replyDuringAdmission();
					const lockBeforeDrain = await locks.probe(referenceLock);
					barrier.release();
					await Promise.all([originalRead.settled, replacement.settled, add.settled, replacement.reply]);
					const saved = {
						kind: "page",
						capability,
						operation: nextOperation,
						revision: 1,
						comments: [{ kind: "document", annotationId: await savedDocumentId(session), comment }],
					};
					expect({
						earlierBeforeDrain,
						addBeforeDrain,
						lockBeforeDrain,
						lockAfterDrain: await locks.probe(referenceLock),
						add: await add.reply,
						selected: await review.exchange({ action: "read", capability }),
						retried: await review.exchange(reopened),
					}).toStrictEqual({
						earlierBeforeDrain: { status: 409, body: { kind: "error", reason: "conflict" } },
						addBeforeDrain: undefined,
						lockBeforeDrain: "held",
						lockAfterDrain: "free",
						add: { status: 200, body: { ...saved, saved: true } },
						selected: { status: 200, body: saved },
						retried: { status: 200, body: { kind: "earlier", pins: [{ ...pin, placement: "e".repeat(64) }] } },
					});
				} finally {
					barrier.release();
					await review.close();
				}
			},
			{ locks },
		);
	});

	it("restores the newest page when another annotation invalidates the cursor", async () => {
		const review = fixture();
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			review.advance();
			review.read.mockRejectedValueOnce(new ReviewConflictError("revision"));
			const cursor = "previous-page";
			await expect(review.post({ action: "read", capability, cursor })).resolves.toStrictEqual({
				kind: "page",
				capability,
				operation,
				comments: [],
				revision: 1,
				newest: true,
			});
			expect(review.read.mock.calls.map(([input]) => input)).toStrictEqual([
				{ limit: 10 },
				{ limit: 10, cursor },
				{ limit: 10 },
			]);
			const comment = "A comment after refreshing the list";
			await expect(
				review.post({ action: "add", capability, operation, revision: "1", comment }),
			).resolves.toStrictEqual({
				kind: "page",
				capability,
				operation: nextOperation,
				comments: [],
				revision: 2,
				saved: true,
			});
		} finally {
			await review.viewer.close();
		}
	});

	it("does not retire an issued Add operation when a later read response is lost", async () => {
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const review = fixture(deliver);
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			review.advance();
			deliver.mockResolvedValueOnce(false);
			await review.post({ action: "read", capability });
			const comment = "The last displayed page used the original operation";
			await expect(
				review.post({ action: "add", capability, operation, revision: "0", comment }),
			).resolves.toStrictEqual({
				kind: "error",
				reason: "stale",
			});
			expect(review.submit.mock.calls.map(([input]) => input)).toStrictEqual([
				{ operationId: operation, expectedRevision: 0, userComment: comment },
			]);
			await expect(review.post({ action: "read", capability })).resolves.toStrictEqual({
				kind: "page",
				capability,
				operation: nextOperation,
				revision: 1,
				comments: [],
			});
		} finally {
			await review.viewer.close();
		}
	});

	it.each([
		{ kind: "revision", fields: {}, submitted: {} },
		{ kind: "draft", fields: { draftRevision: "2" }, submitted: { draftRevision: 2 } },
	] as const)("replays a lost $kind refusal before issuing a fresh operation", async ({ kind, fields, submitted }) => {
		const deliver = vi.fn<Delivery>(() => Promise.resolve(true));
		const review = fixture(deliver);
		try {
			await review.start();
			assert.strictEqual(await review.confirm(), true);
			await review.post({ action: "pair", ticket });
			review.submit.mockRejectedValueOnce(new ReviewConflictError(kind));
			const comment = "Preserve this text when comments change";
			const add = {
				action: "add",
				capability,
				operation,
				revision: "0",
				comment,
				...fields,
			};
			const stale = { kind: "error", reason: "stale" };
			deliver.mockResolvedValueOnce(false);
			await expect(review.post(add)).resolves.toStrictEqual(stale);
			await expect(review.post(add)).resolves.toStrictEqual(stale);
			await expect(review.post({ ...add, comment: "Different text" })).resolves.toStrictEqual({
				kind: "error",
				reason: "conflict",
			});
			expect(review.submit.mock.calls.map(([input]) => input)).toStrictEqual([
				{
					operationId: operation,
					expectedRevision: 0,
					userComment: comment,
					...submitted,
				},
			]);
			await expect(review.post({ action: "read", capability })).resolves.toStrictEqual({
				kind: "page",
				capability,
				operation: nextOperation,
				revision: 0,
				comments: [],
			});
		} finally {
			await review.viewer.close();
		}
	});
});
