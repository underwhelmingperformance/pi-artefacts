import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { acknowledgeFrame, connectFrame, initialFrame, resetFrame } from "../../src/browser/viewer-frame-connection.ts";
import type { FrameChange, FrameConnection } from "../../src/browser/viewer-frame-connection.ts";

const review = "first";
const channel = "a".repeat(64);
const replacement = "b".repeat(64);
const ready = { kind: "ready", review, channel, viewEpoch: 1 } as const;

function change(frame: FrameConnection, event: FrameChange, visible = true) {
	const next = resetFrame(frame, event);
	assert.ok(next);
	return connectFrame(next, visible, () => replacement);
}

describe("preview frame connection", () => {
	it("offers pairing after load and waits for the paired frame to acknowledge its channel", () => {
		const loaded = change(initialFrame, { kind: "load" });
		expect(loaded).toStrictEqual({ kind: "unpaired", review: undefined, viewEpoch: 1 });
		const paired = change(loaded, { kind: "review", review });
		expect(paired).toStrictEqual({ ...ready, kind: "connecting", channel: replacement });
		const acknowledged = acknowledgeFrame(paired, replacement);
		expect(acknowledged).toStrictEqual({ ...ready, channel: replacement });
	});

	it("preserves a ready channel until the review changes without advancing the view", () => {
		expect(acknowledgeFrame(ready, channel)).toBeUndefined();
		expect(resetFrame(ready, { kind: "review", review })).toBeUndefined();
		const paired = change(ready, { kind: "review", review: "second" });
		expect(paired).toStrictEqual({ kind: "connecting", review: "second", channel: replacement, viewEpoch: 1 });
		expect(change(paired, { kind: "review", review: undefined })).toStrictEqual({
			kind: "unpaired",
			review: undefined,
			viewEpoch: 1,
		});
	});

	it("retains a review through departure but needs another load before reconnecting", () => {
		const departed = change(ready, { kind: "departed" });
		expect(departed).toStrictEqual({ kind: "unloaded", review, viewEpoch: 2 });
		const showing = change(departed, { kind: "mode" });
		expect(showing).toStrictEqual({ kind: "unloaded", review, viewEpoch: 3 });
		const connecting = change(showing, { kind: "load" });
		expect(acknowledgeFrame(connecting, channel)).toBeUndefined();
		expect(acknowledgeFrame(connecting, replacement)).toStrictEqual({ ...ready, channel: replacement, viewEpoch: 4 });
	});

	it("disconnects a hidden preview and retains a review selected while hidden", () => {
		const hidden = change(ready, { kind: "mode" }, false);
		expect(hidden).toStrictEqual({ kind: "disconnected", review, viewEpoch: 2 });
		const changed = change(hidden, { kind: "review", review: "second" }, false);
		expect(changed).toStrictEqual({ kind: "disconnected", review: "second", viewEpoch: 2 });
		const shown = change(changed, { kind: "mode" });
		expect(acknowledgeFrame(shown, replacement)).toStrictEqual({
			...ready,
			review: "second",
			channel: replacement,
			viewEpoch: 3,
		});
	});
});
