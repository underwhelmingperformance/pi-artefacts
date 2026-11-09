import { describe, expect, it, vi } from "vitest";

import { DarwinFilesystem } from "../../src/storage/darwin-filesystem.ts";

function nativeOutput(parameters: readonly unknown[]): object {
	const [, output] = parameters;
	if (typeof output !== "object" || output === null) {
		throw new Error("The native invocation must receive an output object");
	}
	return output;
}

function filesystemResult(name: unknown, flags: unknown): DarwinFilesystem {
	return new DarwinFilesystem({
		invoke: (...parameters) => {
			Object.assign(nativeOutput(parameters), { f_fstypename: name, f_flags: flags });
			return Promise.resolve(0);
		},
	});
}

describe("darwin native filesystem information", () => {
	it.each([
		["apfs", 0x10_00, { filesystem: "apfs", local: true }],
		["hfs", 0x10_01, { filesystem: "hfs", local: true }],
		["apfs", 0, { filesystem: "apfs", local: false }],
		["nfs", 0, { filesystem: "nfs", local: false }],
		["macfuse", 0x10_00, { filesystem: "macfuse", local: true }],
	] as const)("decodes %s with mount flags %i", async (name, flags, expected) => {
		await expect(filesystemResult(name, flags).probe("/store")).resolves.toStrictEqual(expected);
	});

	it.each([
		[undefined, 0x10_00],
		["", 0x10_00],
		["apfs\0nfs", 0x10_00],
		["apfs ", 0x10_00],
		["apfs", undefined],
		["apfs", -1],
		["apfs", 0.5],
		["apfs", 0x1_00_00_00_00],
	])("rejects invalid native name %s or flags %s", async (name, flags) => {
		await expect(filesystemResult(name, flags).probe("/store")).rejects.toBeInstanceOf(TypeError);
	});

	it("does not share output storage between simultaneous calls", async () => {
		const firstStarted = Promise.withResolvers<object>();
		const secondStarted = Promise.withResolvers<object>();
		const firstCompleted = Promise.withResolvers<number>();
		const secondCompleted = Promise.withResolvers<number>();
		const invoke = vi
			.fn<(...parameters: readonly unknown[]) => Promise<number>>()
			.mockImplementationOnce((...parameters) => {
				firstStarted.resolve(nativeOutput(parameters));
				return firstCompleted.promise;
			})
			.mockImplementationOnce((...parameters) => {
				secondStarted.resolve(nativeOutput(parameters));
				return secondCompleted.promise;
			});
		const filesystem = new DarwinFilesystem({ invoke });
		const first = filesystem.probe("/first");
		const second = filesystem.probe("/second");
		const initial = await firstStarted.promise;
		const later = await secondStarted.promise;
		Object.assign(later, { f_fstypename: "hfs", f_flags: 0x10_00 });
		secondCompleted.resolve(0);
		Object.assign(initial, { f_fstypename: "apfs", f_flags: 0 });
		firstCompleted.resolve(0);
		await expect(Promise.all([first, second])).resolves.toStrictEqual([
			{ filesystem: "apfs", local: false },
			{ filesystem: "hfs", local: true },
		]);
	});
});
