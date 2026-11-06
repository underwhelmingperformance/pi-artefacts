import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { errorCause } from "../../src/storage/errors.ts";

function revokedProxy(): unknown {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

function hostileProxy(): unknown {
	return new Proxy(
		{},
		{
			getPrototypeOf: () => {
				throw new Error("Must not traverse thrown values");
			},
			get: () => {
				throw new Error("Must not inspect or render thrown values");
			},
		},
	);
}

const foreignError: unknown = runInNewContext('new Error("Original failure")');
const nullValue: unknown = JSON.parse("null");

describe("storage errorCause", () => {
	it.each([
		{ kind: "native Error", value: new Error("Original failure") },
		{ kind: "foreign Error", value: foreignError },
	])("preserves $kind directly without reflection or rendering", ({ value }) => {
		const result = errorCause(value);
		expect({
			name: result.name,
			message: result.message,
			hasCause: Object.hasOwn(result, "cause"),
		}).toStrictEqual({ name: "Error", message: "Original failure", hasCause: false });
		expect(result).toBe(value);
	});

	it.each([
		{ kind: "revoked proxy", value: revokedProxy() },
		{ kind: "hostile proxy", value: hostileProxy() },
		{ kind: "ordinary object", value: { detail: "Original failure" } },
		{ kind: "null", value: nullValue },
		{ kind: "undefined", value: undefined },
		{ kind: "string", value: "Original failure" },
		{ kind: "number", value: 42 },
		{ kind: "boolean", value: false },
		{ kind: "bigint", value: 42n },
		{ kind: "symbol", value: Symbol("Original failure") },
	])("preserves $kind in a native Error cause without reflection or rendering", ({ value }) => {
		const result = errorCause(value);
		expect({
			name: result.name,
			message: result.message,
			hasCause: Object.hasOwn(result, "cause"),
		}).toStrictEqual({
			name: "Error",
			message: "Non-error thrown by filesystem operation",
			hasCause: true,
		});
		expect(result).toBeInstanceOf(Error);
		expect(result.cause).toBe(value);
	});
});
