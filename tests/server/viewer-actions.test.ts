import { describe, expect, it } from "vitest";

import { ViewerActions } from "../../src/browser/viewer-actions.ts";

const target = { capability: "paired", view: 1, point: { nodeId: "heading", position: { x: 0, y: 1 } } };

describe("viewer comment requests", () => {
	it("releases an element selection for checking only when its read completes", () => {
		const actions = new ViewerActions<number, typeof target>();
		actions.begin("read", 1);
		actions.deferSelection(target);
		expect(actions.begin("check", 2)).toBe(false);
		expect(actions.finish(2)).toBeUndefined();
		expect(actions.finish(1)).toStrictEqual({ action: "read", handle: 1, selection: target });
		expect(actions.finish(1)).toBeUndefined();
		expect(actions.begin("check", 3)).toBe(true);
	});

	it("drops a withdrawn selection without cancelling the read", () => {
		const actions = new ViewerActions<number, typeof target>();
		actions.begin("read", 1);
		actions.deferSelection(target);
		actions.clearSelection();
		expect(actions.finish(1)).toStrictEqual({ action: "read", handle: 1 });
	});

	it.each(["prepare", "start", "pair", "save-before-add", "add", "check", "save-before-close", "close"] as const)(
		"does not queue a selection or admit a read during %s",
		(action) => {
			const actions = new ViewerActions<number, typeof target>();
			actions.begin(action, 1);
			actions.deferSelection(target);
			expect(actions.begin("read", 2)).toBe(false);
			expect(actions.finish(1)).toStrictEqual({ action, handle: 1 });
		},
	);

	it("transfers a pending save from Add to Close without admitting stale completions", () => {
		const actions = new ViewerActions<number, typeof target>();
		actions.begin("save-before-add", 1);
		expect({
			saving: actions.begin("save-before-close", 2),
			duplicate: actions.begin("save-before-close", 3),
			lateAdd: actions.finish(1),
			closing: actions.begin("close", 4),
			restart: actions.begin("save-before-close", 5),
			lateSave: actions.finish(2),
			finished: actions.finish(4),
		}).toStrictEqual({
			saving: true,
			duplicate: false,
			lateAdd: undefined,
			closing: true,
			restart: false,
			lateSave: undefined,
			finished: { action: "close", handle: 4 },
		});
	});

	it("lets Close replace a read and ignores both late replies after dismissal", () => {
		const actions = new ViewerActions<number, typeof target>();
		actions.begin("read", 1);
		actions.deferSelection(target);
		expect(actions.begin("close", 2)).toBe(true);
		expect(actions.begin("close", 3)).toBe(false);
		expect(actions.cancel()).toBe(2);
		actions.begin("read", 4);
		expect([actions.finish(1), actions.finish(2), actions.finish(4)]).toStrictEqual([
			undefined,
			undefined,
			{ action: "read", handle: 4 },
		]);
	});
});
