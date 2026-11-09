import { describe, expect, it } from "vitest";

import { validateDarwinFilesystemLayout } from "../../src/storage/darwin-filesystem-layout.ts";

describe("darwin filesystem ABI layout validation", () => {
	it.each([
		{ bytes: 0, nameOffset: 72, flagsOffset: 64 },
		{ bytes: 2160, nameOffset: 72, flagsOffset: 64 },
		{ bytes: 2176, nameOffset: 72, flagsOffset: 64 },
		{ bytes: 2168, nameOffset: 64, flagsOffset: 64 },
		{ bytes: 2168, nameOffset: 72, flagsOffset: 72 },
	])("rejects incompatible measurements %j", async (layout) => {
		const result = Promise.try(() => {
			validateDarwinFilesystemLayout(layout);
		});
		await expect(result).rejects.toBeInstanceOf(TypeError);
		await expect(result).rejects.toStrictEqual(new TypeError("Unsupported Darwin statfs layout"));
	});

	it("accepts the exact supported measurements", () => {
		expect(() => {
			validateDarwinFilesystemLayout({ bytes: 2168, nameOffset: 72, flagsOffset: 64 });
		}).not.toThrow();
	});
});
