import { describe, expect, it } from "vitest";

import { frameCommand } from "../../src/browser/rendition-messages.ts";
import { PickSession } from "../../src/browser/viewer-pick-session.ts";

const geometry = { viewport: "800:400", clip: [0, 0, 800, 400], origin: [0, 0] } as const;
const initial = { key: "first", ...geometry };
const route = { navigation: "nav", version: "2" };
const envelope = { ...route, channel: "a".repeat(64) };

describe("element selection", () => {
	it("accepts only the geometry that the current frame acknowledged", () => {
		let serial = 6;
		const session = new PickSession(() => ++serial);
		const command = { ...envelope, ...session.send(initial) };
		expect(frameCommand(command, route)).toStrictEqual({
			...envelope,
			kind: "pick",
			pick: 7,
			revision: 8,
			...geometry,
		});
		expect([session.matches("first", 8), session.acknowledge(6, 8), session.acknowledge(7, 9)]).toStrictEqual([
			false,
			false,
			false,
		]);
		expect(session.acknowledge(7, 8)).toBe(true);
		expect([session.matches("first", 8), session.matches("first", 9), session.matches("moved", 8)]).toStrictEqual([
			true,
			false,
			false,
		]);
		expect(session.send(initial)).toBeUndefined();
	});

	it("sends the latest viewport after acknowledgement and ignores delayed replies", () => {
		let serial = 3;
		const session = new PickSession(() => ++serial);
		session.send(initial);
		session.acknowledge(4, 5);
		const moved = { ...geometry, origin: [0, 12] } as const;
		const command = { ...envelope, ...session.send({ key: "second", ...moved }) };
		expect(frameCommand(command, route)).toStrictEqual({
			...envelope,
			kind: "pick-viewport",
			pick: 4,
			revision: 6,
			...moved,
		});
		expect(session.send({ key: "intermediate", ...geometry })).toBeUndefined();
		expect([session.acknowledge(4, 5), session.matches("first", 5), session.matches("second", 6)]).toStrictEqual([
			false,
			true,
			false,
		]);
		session.acknowledge(4, 6);
		expect([session.matches("first", 5), session.matches("second", 6)]).toStrictEqual([false, true]);
		expect(session.send({ ...initial, key: "outside", clip: undefined })).toStrictEqual({
			kind: "pick-viewport",
			pick: 4,
			revision: 7,
			...geometry,
			clip: "outside",
		});
	});
});
