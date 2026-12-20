import { describe, expect, it } from "vitest";

import { frameCommand } from "../../src/browser/rendition-messages.ts";

const route = { navigation: "nav", version: "2" };
const envelope = { ...route, channel: "a".repeat(64) };
const pick = {
	...envelope,
	kind: "pick",
	pick: 5,
	revision: 6,
	viewport: "100:100",
	clip: [10, 20, 40, 50],
	origin: [-20, 5],
};
const locate = { ...envelope, kind: "locate", watch: 1, nodeId: "target", x: 0, y: 1 };
const confirmation = { ...envelope, kind: "confirm-spotlight", request: 1, confirmation: 2 };
const spotlight = {
	...envelope,
	kind: "spotlight",
	request: 1,
	keys: ["first", "second"],
	current: "second",
	x: 0.2,
	y: 0.75,
};

describe("commands from the preview shell", () => {
	it.each([
		pick,
		{ ...pick, kind: "pick-viewport", clip: "outside" },
		locate,
		{ ...envelope, kind: "locate-quote", start: 0, end: 5, exact: "Hello" },
		{ ...envelope, kind: "preview-quote", request: 1, start: 0, end: 5, exact: "Hello" },
		{ ...envelope, kind: "select-quote", request: 2 },
		{ ...envelope, kind: "compare-quote", request: 3 },
		{ ...envelope, kind: "clear-quote" },
		spotlight,
		confirmation,
		{ ...confirmation, kind: "confirm-quote" },
		{ ...spotlight, keys: ["second"] },
		{ ...envelope, kind: "clear-spotlight" },
		{ ...envelope, kind: "watch", watch: 1, keys: ["target"] },
		{ ...envelope, kind: "watch", watch: 1, keys: Array.from({ length: 20 }, (_, index) => String(index)) },
		{ ...envelope, kind: "confirm-focus", request: 1, pick: 2, interaction: 3 },
	])("accepts a complete $kind command", (input) => {
		expect(frameCommand(input, route)).toStrictEqual(input);
	});

	it.each([
		{ ...envelope, kind: "locate-quote", start: -1, end: 1 },
		{ ...envelope, kind: "locate-quote", start: 2, end: 2 },
		{ ...envelope, kind: "preview-quote", request: 0, start: 0, end: 5, exact: "Hello" },
		{ ...envelope, kind: "preview-quote", request: 1, start: 0, end: 4, exact: "Hello" },
		{ ...envelope, kind: "select-quote" },
		{ ...envelope, kind: "compare-quote", request: -1 },
		{ ...pick, navigation: "previous" },
		{ ...pick, version: "1" },
		{ ...pick, channel: "invalid" },
		{ ...pick, origin: [NaN, 5] },
		{ ...pick, clip: [10, 20, 9, 50] },
		{ ...pick, revision: pick.pick },
		{ ...pick, viewport: "100px" },
		{ ...locate, y: 1.01 },
		{ ...spotlight, request: 0 },
		{ ...confirmation, request: 0 },
		{ ...confirmation, confirmation: 1 },
		{ ...confirmation, kind: "confirm-quote", request: 0 },
		{ ...confirmation, kind: "confirm-quote", confirmation: 1 },
		{ ...spotlight, x: undefined },
		{ ...spotlight, y: 1.01 },
		{ ...spotlight, current: "other" },
		{ ...spotlight, keys: ["second", "second"] },
		{ ...spotlight, keys: [0, "second"] },
		{ ...spotlight, keys: [] },
		{ ...envelope, kind: "watch", watch: 1, keys: ["target", 0] },
		{ ...envelope, kind: "watch", watch: 1, keys: Array.from({ length: 21 }, (_, index) => String(index)) },
		{ ...envelope, kind: "confirm-focus", request: 1, pick: 2 },
	])("rejects a mismatched or invalid command %j", (input) => {
		expect(frameCommand(input, route)).toBeUndefined();
	});
});
