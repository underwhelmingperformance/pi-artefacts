import { describe, expect, it } from "vitest";

import { NativeIntegerCall, NativeSyscallError } from "../../src/storage/native-integer.ts";

function completedCall(result: unknown, errno = 0, failure?: unknown): NativeIntegerCall {
	return new NativeIntegerCall("statfs", {
		start: (complete) => {
			complete(failure, result);
		},
		errno: () => errno,
	});
}

describe("native integer calls", () => {
	it.each([0, 136])("returns the native success result %i", async (result) => {
		await expect(completedCall(result).invoke()).resolves.toBe(result);
	});

	it("captures errno before promise continuations and preserves the typed syscall failure", async () => {
		let errno = 2;
		const call = new NativeIntegerCall("statfs", {
			start: (complete) => {
				complete(undefined, -1);
				errno = 9;
			},
			errno: () => errno,
		});
		await expect(call.invoke()).rejects.toStrictEqual(new NativeSyscallError("statfs", 2));
	});

	it("captures errno for syscalls that report failure with zero", async () => {
		const call = new NativeIntegerCall(
			"proc_pidinfo",
			{
				start: (complete) => {
					complete(undefined, 0);
				},
				errno: () => 3,
			},
			0,
		);
		await expect(call.invoke()).rejects.toStrictEqual(new NativeSyscallError("proc_pidinfo", 3));
	});

	it("preserves the binding's Error identity before inspecting errno", async () => {
		const failure = new Error("Native invocation failed");
		const call = new NativeIntegerCall("statfs", {
			start: (complete) => {
				complete(failure);
			},
			errno: () => {
				throw new Error("Must not replace the original failure");
			},
		});
		await expect(call.invoke()).rejects.toBe(failure);
	});

	it.each([undefined, "0", Number.NaN, 0.5, Number.POSITIVE_INFINITY, -2, 0x80_00_00_00])(
		"rejects the invalid native result %s",
		async (result) => {
			await expect(completedCall(result).invoke()).rejects.toBeInstanceOf(TypeError);
		},
	);

	it.each([0, -1, Number.NaN, 0.5])("rejects invalid failure errno %s", async (errno) => {
		await expect(completedCall(-1, errno).invoke()).rejects.toBeInstanceOf(TypeError);
	});

	it("does not complete before the native callback", async () => {
		const completion = Promise.withResolvers<(failure: unknown, result?: unknown) => void>();
		const pending: string[] = [];
		const call = new NativeIntegerCall("statfs", {
			start: (complete) => {
				completion.resolve(complete);
			},
			errno: () => 0,
		});
		async function observe(): Promise<number> {
			const result = await call.invoke();
			pending.push("completed");
			return result;
		}
		const operation = observe();
		const complete = await completion.promise;
		expect(pending).toStrictEqual([]);
		complete(undefined, 0);
		await expect(operation).resolves.toBe(0);
		expect(pending).toStrictEqual(["completed"]);
	});
});
