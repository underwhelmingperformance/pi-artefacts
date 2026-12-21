import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";

import { decodeFeedbackSelection } from "../../src/domain/feedback.ts";
import type { FeedbackRecord } from "../../src/domain/feedback.ts";
import { reviewAnnotationId, ReviewConflictError, reviewDigest } from "../../src/domain/review-journal.ts";
import { PiFeedbackDelivery, PiFeedbackDeliveryError } from "../../src/pi/feedback-delivery.ts";
import type { PiFeedbackTarget } from "../../src/pi/feedback-delivery.ts";
import { feedbackProof } from "../../src/pi/feedback-proof.ts";
import { PiReviewSavedPoints, ReviewSavedPointUnavailableError } from "../../src/pi/review-saved-points.ts";
import { nodePiSavedPointIo } from "../../src/pi/saved-point-io.ts";
import { allocation, binding, operation } from "../domain/storage-model-fixtures.ts";

const directories: string[] = [];

async function fixture() {
	const directory = await mkdtemp(join(import.meta.dirname, ".feedback-proof-"));
	directories.push(directory);
	const canonical = await realpath(directory);
	const manager = SessionManager.create(canonical, canonical);
	const path = manager.getSessionFile();
	assert.ok(path !== undefined);
	manager.appendMessage({ role: "user", content: "Review", timestamp: 1 });
	const saved = new PiReviewSavedPoints(() => manager, nodePiSavedPointIo);
	const { signal } = new AbortController();
	const observe = () => saved.observe(signal);
	const origin = await observe();
	const scopeId = reviewDigest("journal");
	const selection = decodeFeedbackSelection({
		...origin.point.point,
		scopeId,
		batchId: "batch_11111111-1111-4111-8111-111111111111",
		bindingId: binding.id,
		bindingGeneration: binding.generation,
		ref: allocation.ref,
		expectedRevision: 1,
		annotationIds: [reviewAnnotationId(scopeId, operation.operationId)],
	});
	const record: FeedbackRecord = { selection, annotations: [] };
	const target: PiFeedbackTarget = {
		sessionId: selection.sessionId,
		leafId: selection.leafId,
		message: {
			customType: "pi-artefacts:feedback",
			content: "Please enlarge the labels.",
			display: true,
			details: { batchId: selection.batchId, payloadDigest: reviewDigest("feedback"), title: "Chart" },
		},
	};
	const delivery = new PiFeedbackDelivery(
		{ sendMessage: () => assert.fail("Observation must not send feedback") },
		{ sessionManager: manager, isIdle: () => true },
	);
	const { customType, content, display, details } = target.message;
	return {
		manager,
		observe,
		origin,
		record,
		target,
		delivery,
		append: () => manager.appendCustomMessageEntry(customType, content, display, details),
		receipt: () => saved.observe(signal, { receipt: selection }),
		otherManager: () => SessionManager.open(path, canonical),
	};
}

describe("persisted feedback at the original Pi destination", () => {
	afterEach(async () => {
		await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
	});

	it("permits a send only at the original saved leaf", async () => {
		const { manager, observe, origin, record, delivery, target } = await fixture();
		expect(feedbackProof(origin, record, delivery, target)).toStrictEqual({ kind: "absent" });
		manager.appendCustomEntry("later");
		const moved = await observe();
		expect(feedbackProof(moved, record, delivery, target)).toStrictEqual({ kind: "moved" });
	});

	it("confirms the direct successor at the leaf and after later entries", async () => {
		const { manager, observe, record, delivery, target, append } = await fixture();
		const entryId = append();
		const confirmed = { kind: "confirmed", entryId };
		expect(feedbackProof(await observe(), record, delivery, target)).toStrictEqual(confirmed);
		manager.appendCustomEntry("later");
		expect(feedbackProof(await observe(), record, delivery, target)).toStrictEqual(confirmed);
	});

	it("recovers a saved receipt on a sibling without treating that sibling as the recipient", async () => {
		const { manager, observe, record, delivery, target, append } = await fixture();
		const entryId = append();
		manager.branch(target.leafId);
		manager.appendMessage({ role: "user", content: "Different branch", timestamp: 2 });
		const proof = await observe();
		expect(feedbackProof(proof, record, delivery, target, "receipt")).toStrictEqual({ kind: "confirmed", entryId });
		expect(() => feedbackProof(proof, record, delivery, target)).toThrow(PiFeedbackDeliveryError);
	});

	it("checks the frozen destination even after a switch away from its ancestry", async () => {
		const { manager, record, delivery, target, append, receipt } = await fixture();
		const entryId = append();
		manager.resetLeaf();
		manager.appendMessage({ role: "user", content: "Another checkout", timestamp: 2 });
		const active = manager.getLeafId();
		const proof = await receipt();
		expect({
			evidence: feedbackProof(proof, record, delivery, target, "receipt"),
			leaf: manager.getLeafId(),
		}).toStrictEqual({ evidence: { kind: "confirmed", entryId }, leaf: active });
	});

	it.each([{ sessionId: "other" }, { leafId: "other" }, { ancestryDigest: reviewDigest("other") }])(
		"rejects a different saved destination %o",
		async (change) => {
			const { observe, record, delivery, target, append } = await fixture();
			append();
			const proof = await observe();
			const other = { ...record, selection: { ...record.selection, ...change } };
			expect(() => feedbackProof(proof, other, delivery, { ...target, ...change })).toThrow(
				new ReviewConflictError("authority"),
			);
		},
	);

	it("rejects an observed entry below an intervening parent", async () => {
		const { manager, observe, record, target, append } = await fixture();
		manager.appendCustomEntry("intervening");
		const entryId = append();
		const proof = await observe();
		expect(() => feedbackProof(proof, record, { observe: () => entryId }, target)).toThrow(
			ReviewSavedPointUnavailableError,
		);
	});

	it("refuses to resend a receipted batch that is missing from the session", async () => {
		const { origin, record, target, delivery } = await fixture();
		const delivered = { ...record, entryId: "previous" };
		expect(() => feedbackProof(origin, delivered, delivery, target)).toThrow(new ReviewConflictError("authority"));
	});

	it("rejects a receipt if the saved leaf changes during observation", async () => {
		const { manager, observe, record, target, append } = await fixture();
		const entryId = append();
		const proof = await observe();
		const delivery = {
			observe() {
				manager.appendCustomEntry("later");
				return entryId;
			},
		};
		expect(() => feedbackProof(proof, record, delivery, target)).toThrow(ReviewSavedPointUnavailableError);
	});

	it.each([
		["pending", () => {}],
		["confirmed", (append: () => string) => append()],
	] as const)("rejects a duplicate on disk when the live batch is %s", async (_state, prepare) => {
		const { observe, record, delivery, target, append, otherManager } = await fixture();
		const other = otherManager();
		prepare(append);
		const { customType, content, display, details } = target.message;
		other.appendCustomMessageEntry(customType, content, display, details);
		const proof = await observe();
		expect(() => feedbackProof(proof, record, delivery, target)).toThrow(ReviewSavedPointUnavailableError);
	});

	it("ignores a different batch on disk but refuses an unidentified batch at the destination", async () => {
		const { observe, record, delivery, target, otherManager } = await fixture();
		const other = otherManager();
		const { customType, content, display, details } = target.message;
		other.appendCustomMessageEntry(customType, content, display, {
			...details,
			batchId: "batch_22222222-2222-4222-8222-222222222222",
		});
		expect(feedbackProof(await observe(), record, delivery, target)).toStrictEqual({ kind: "absent" });
		other.branch(target.leafId);
		other.appendCustomMessageEntry(customType, content, display, {});
		const proof = await observe();
		expect(() => feedbackProof(proof, record, delivery, target)).toThrow(ReviewSavedPointUnavailableError);
	});
});
