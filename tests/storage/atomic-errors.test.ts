import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { AtomicFileError, hasFileErrorCode } from "../../src/storage/atomic-errors.ts";

function unsafeNativeError(fault: "has-trap" | "code-getter" | "revoked-prototype"): Error {
	const failure = new Error("original");
	const sentinel = new Error("inspection trap");
	if (fault === "has-trap") {
		Object.setPrototypeOf(
			failure,
			new Proxy(Error.prototype, {
				has: () => {
					throw sentinel;
				},
			}),
		);
	} else if (fault === "code-getter") {
		Object.defineProperty(failure, "code", {
			get: () => {
				throw sentinel;
			},
		});
	} else {
		const revoked = Proxy.revocable(Error.prototype, {});
		Object.setPrototypeOf(failure, revoked.proxy);
		revoked.revoke();
	}
	return failure;
}

describe(hasFileErrorCode, () => {
	it.each(["ENOENT", "EEXIST"])("recognises native, foreign and typed %s errors", (code) => {
		const native = Object.assign(new Error("native"), { code });
		const foreign: unknown = runInNewContext("new Error('foreign')");
		Object.defineProperty(foreign, "code", { value: code });
		const typed = Object.assign(new AtomicFileError("io", "/record"), { code });
		expect([
			hasFileErrorCode(native, code),
			hasFileErrorCode(foreign, code),
			hasFileErrorCode(typed, code),
			hasFileErrorCode(native, "other"),
			hasFileErrorCode(foreign, "other"),
		]).toStrictEqual([true, true, true, false, false]);
	});

	it.each([undefined, 0, "ENOENT", { code: "ENOENT" }, new Error("no code")])(
		"rejects a value without a native errno code: %s",
		(value) => {
			expect(hasFileErrorCode(value, "ENOENT")).toBe(false);
		},
	);

	it("does not inspect non-Errors or proxies impersonating Errors", () => {
		const traps: string[] = [];
		const counterfeit = {
			get code(): string {
				traps.push("code");
				return "ENOENT";
			},
		};
		const proxy = new Proxy(Object.assign(new Error("proxy"), { code: "ENOENT" }), {
			getPrototypeOf: (target) => {
				traps.push("getPrototypeOf");
				return Reflect.getPrototypeOf(target);
			},
			has: () => {
				traps.push("has");
				return true;
			},
			get: () => {
				traps.push("get");
				return "ENOENT";
			},
		});
		expect([hasFileErrorCode(counterfeit, "ENOENT"), hasFileErrorCode(proxy, "ENOENT")]).toStrictEqual([false, false]);
		expect(traps).toStrictEqual([]);
	});

	it("rejects a revoked Error proxy without inspecting it", () => {
		const revoked = Proxy.revocable(new Error("revoked"), {});
		revoked.revoke();
		expect(hasFileErrorCode(revoked.proxy, "ENOENT")).toBe(false);
	});

	it.each(["has-trap", "code-getter", "revoked-prototype"] as const)(
		"rejects unsafe native errno classification through a %s",
		(fault) => {
			expect(hasFileErrorCode(unsafeNativeError(fault), "ENOENT")).toBe(false);
		},
	);
});
