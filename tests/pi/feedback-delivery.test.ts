import assert from "node:assert/strict";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import { PiFeedbackDelivery, PiFeedbackDeliveryError } from "../../src/pi/feedback-delivery.ts";
import type { PiFeedbackTarget } from "../../src/pi/feedback-delivery.ts";
import { registryFixture } from "./publication-registry-fixture.ts";

function feedback(sessionId: string, leafId: string): PiFeedbackTarget {
	const batch = parseIdentifier("batch", "batch_11111111-1111-4111-8111-111111111111");
	assert.ok(batch.ok);
	return {
		sessionId,
		leafId,
		message: {
			customType: "pi-artefacts:feedback",
			content: "Please enlarge the labels.",
			display: true,
			details: { batchId: batch.value, payloadDigest: "a".repeat(64), title: "Chart" },
		},
	};
}

function fixture(failAfterAppend = false) {
	const manager = SessionManager.inMemory(import.meta.dirname);
	const target = feedback(manager.getSessionId(), manager.appendCustomEntry("origin"));
	const calls: unknown[] = [];
	let idle = true;
	const context = { sessionManager: manager, isIdle: () => idle };
	const failure = new Error("Pi subscriber failed");
	const delivery = new PiFeedbackDelivery(
		{
			sendMessage(message, options) {
				calls.push({ message, options });
				if (failAfterAppend) {
					manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
					throw failure;
				}
			},
		},
		context,
	);
	return {
		calls,
		delivery,
		failure,
		manager,
		target,
		becomeBusy() {
			idle = false;
		},
		switchSession() {
			context.sessionManager = SessionManager.inMemory(import.meta.dirname);
		},
		append() {
			const { customType, content, display, details } = target.message;
			manager.appendCustomMessageEntry(customType, content, display, details);
		},
	};
}

type Change = (state: ReadonlyDeep<ReturnType<typeof fixture>>) => void;

function failed(run: () => unknown) {
	try {
		run();
	} catch (error) {
		assert.ok(error instanceof PiFeedbackDeliveryError);
		return { stage: error.stage, cause: error.cause };
	}
	throw new Error("Expected a Pi feedback delivery failure");
}

describe("feedback delivery to Pi", () => {
	it("uses the start time for a truncated session title", () => {
		const { manager, delivery } = fixture();
		const started = delivery.destination;
		manager.appendSessionInfo("Demo 🔍".slice(0, -1));
		expect(delivery.destination).toBe(started);
	});

	it("appends a visible custom message without starting a turn and finds it after reopening the session", async () => {
		const session = await registryFixture(true);
		const { manager, original, errors } = session;
		try {
			const origin = manager.appendMessage({ role: "user", content: "Review", timestamp: 1 });
			const target = feedback(manager.getSessionId(), origin);
			const delivery = new PiFeedbackDelivery(original.pi, original.ctx);
			delivery.send(target, () => {});
			const entry = manager.getLeafEntry();
			assert.ok(entry);
			expect(entry).toStrictEqual({
				type: "custom_message",
				id: entry.id,
				parentId: origin,
				timestamp: entry.timestamp,
				...target.message,
			});
			expect({ idle: original.ctx.isIdle(), errors }).toStrictEqual({ idle: true, errors: [] });
			manager.appendCustomEntry("later");
			const file = manager.getSessionFile();
			assert.ok(file !== undefined);
			const saved = SessionManager.open(file, manager.getSessionDir());
			const reopened = new PiFeedbackDelivery(original.pi, { sessionManager: saved, isIdle: () => true });
			expect(reopened.observe(target)).toBe(entry.id);
		} finally {
			await session.close();
		}
	});

	it("does not infer a receipt from a void return or send again during observation", () => {
		const { calls, delivery, target } = fixture();
		delivery.send(target, () => {
			calls.push("check");
		});
		expect(delivery.observe(target)).toBeUndefined();
		expect(calls).toStrictEqual(["check", { message: target.message, options: { triggerTurn: false } }]);
	});

	it("ignores an unrelated incomplete batch elsewhere in the transcript", () => {
		const state = fixture();
		const { delivery, manager, target } = state;
		state.append();
		const delivered = manager.getLeafId();
		manager.appendCustomMessageEntry(target.message.customType, "Other feedback", true, {
			batchId: "batch_22222222-2222-4222-8222-222222222222",
		});
		expect(delivery.observe(target)).toBe(delivered);
	});

	it("reconciles an append after Pi throws without issuing a second send", () => {
		const { calls, delivery, failure, manager, target } = fixture(true);
		expect(
			failed(() => {
				delivery.send(target, () => {});
			}),
		).toStrictEqual({ stage: "send", cause: failure });
		expect(delivery.observe(target)).toBe(manager.getLeafId());
		expect(calls).toStrictEqual([{ message: target.message, options: { triggerTurn: false } }]);
	});

	it.each<[string, Change]>([
		[
			"Pi becomes busy",
			(state) => {
				state.becomeBusy();
			},
		],
		[
			"the session changes",
			(state) => {
				state.switchSession();
			},
		],
		[
			"the leaf changes",
			(state) => {
				state.manager.appendCustomEntry("later");
			},
		],
		[
			"authority is revoked",
			() => {
				throw new Error("Authority revoked");
			},
		],
	])("refuses to send when %s", (_description, change) => {
		const state = fixture();
		const refused = failed(() => {
			state.delivery.send(state.target, () => {
				change(state);
			});
		});
		expect({ stage: refused.stage, calls: state.calls }).toStrictEqual({ stage: "validate", calls: [] });
	});

	it.each<[string, Change]>([
		[
			"sibling",
			(state) => {
				state.append();
				state.manager.branch(state.target.leafId);
			},
		],
		[
			"duplicate",
			(state) => {
				state.append();
				state.manager.branch(state.target.leafId);
				state.append();
			},
		],
		[
			"wrong parent",
			(state) => {
				state.manager.appendCustomEntry("intervening");
				state.append();
			},
		],
		[
			"different session",
			(state) => {
				state.append();
				state.switchSession();
			},
		],
	])("rejects a %s during reconciliation", (_description, change) => {
		const state = fixture();
		change(state);
		const { calls, delivery, target } = state;
		const observed = failed(() => delivery.observe(target));
		const sent = failed(() => {
			delivery.send(target, () => {});
		});
		expect({ observation: observed.stage, send: sent.stage, calls }).toStrictEqual({
			observation: "observe",
			send: "validate",
			calls: [],
		});
	});

	it.each([
		["content", { content: "Other text" }, {}],
		["visibility", { display: false }, {}],
		["digest", {}, { payloadDigest: "b".repeat(64) }],
		["different title", {}, { title: "Another chart" }],
		["extra metadata", {}, { extra: true }],
		["missing batch", {}, { batchId: undefined }],
		["missing digest", {}, { payloadDigest: undefined }],
	] as const)("rejects an inexact message (%s)", (_description, change, metadata) => {
		const { delivery, manager, target } = fixture();
		const { customType, content, display } = { ...target.message, ...change };
		manager.appendCustomMessageEntry(customType, content, display, { ...target.message.details, ...metadata });
		expect(failed(() => delivery.observe(target)).stage).toBe("observe");
	});
});
