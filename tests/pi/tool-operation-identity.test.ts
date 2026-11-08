/// <reference lib="es2022.error" />
/// <reference lib="esnext.error" />

import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { resolveToolOperationKey } from "../../src/pi/tool-operation-identity.ts";

const scope = {
	storageId: "12345678-1234-4234-8234-123456789abc",
	sessionId: "session-a",
	consumerId: "pi",
};
const call = { toolCallId: "native-fixed/1/1" };
const derivedId = "operation_acc79b98-2c21-81a4-978c-11dd91deb71d";
const explicitId = "operation_12345678-1234-4234-8234-123456789abc";
const nullValue: unknown = JSON.parse("null");

function inputFailure(resolve: () => unknown): InputValidationError {
	try {
		resolve();
	} catch (error) {
		if (error instanceof InputValidationError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected invalid tool operation identity input");
}

function reflectionFailure(thrown: unknown): object {
	return new Proxy(
		{},
		{
			getPrototypeOf() {
				throw thrown;
			},
		},
	);
}

function poisonedPrototypeError(): Error {
	const error = new Error("Inspection failed");
	Object.setPrototypeOf(error, reflectionFailure(Symbol("Classification failed")));
	return error;
}

function trappedCall(trap: string, thrown: unknown): object {
	return new Proxy(call, {
		getPrototypeOf(target) {
			if (trap === "prototype") {
				throw thrown;
			}
			return Reflect.getPrototypeOf(target);
		},
		ownKeys(target) {
			if (trap === "keys") {
				throw thrown;
			}
			return Reflect.ownKeys(target);
		},
		getOwnPropertyDescriptor(target, key) {
			if (trap === "descriptor") {
				throw thrown;
			}
			return Reflect.getOwnPropertyDescriptor(target, key);
		},
	});
}

function nativeError(value: unknown): Error {
	if (!Error.isError(value)) {
		throw new TypeError("Expected a native Error wrapper");
	}
	return value;
}

describe(resolveToolOperationKey, () => {
	it("replays a deterministic scoped UUIDv8 identity from detached call context", () => {
		const expected = { ...scope, operationId: derivedId };
		expect(resolveToolOperationKey(scope, call)).toStrictEqual(expected);
		expect(resolveToolOperationKey({ ...scope }, { ...call })).toStrictEqual(expected);
		expect(parseIdentifier("operation", derivedId)).toStrictEqual({ ok: true, value: derivedId });
	});

	it.each([
		{ storageId: "87654321-4321-4321-8321-cba987654321" },
		{ sessionId: "session-b" },
		{ consumerId: "another-consumer" },
	])("isolates the native call in scope %j", (change) => {
		const changedScope = { ...scope, ...change };
		const result = resolveToolOperationKey(changedScope, call);
		expect(result).toStrictEqual({ ...changedScope, operationId: result.operationId });
		expect(result.operationId).not.toBe(derivedId);
		expect(parseIdentifier("operation", result.operationId)).toStrictEqual({ ok: true, value: result.operationId });
	});

	it("keeps scope field boundaries unambiguous", () => {
		const first = resolveToolOperationKey({ ...scope, sessionId: "a/b", consumerId: "c" }, call);
		const second = resolveToolOperationKey({ ...scope, sessionId: "a", consumerId: "b/c" }, call);
		expect(first).toStrictEqual({ ...scope, sessionId: "a/b", consumerId: "c", operationId: first.operationId });
		expect(second).toStrictEqual({ ...scope, sessionId: "a", consumerId: "b/c", operationId: second.operationId });
		expect(first.operationId).not.toBe(second.operationId);
	});

	it.each(["native-fixed", "native-fixed/1", "native-fixed/1/2", "opaque|arbitrary", "呼出し"])(
		"treats %s as a distinct opaque native ID without hierarchy parsing",
		(toolCallId) => {
			const result = resolveToolOperationKey(scope, { toolCallId });
			expect(result).toStrictEqual({ ...scope, operationId: result.operationId });
			expect(result.operationId).not.toBe(derivedId);
			expect(resolveToolOperationKey(scope, { toolCallId })).toStrictEqual(result);
		},
	);

	it.each([1, 2, 3, 4, 5, 6, 7, 8])("preserves a valid explicit UUIDv%i unchanged", (version) => {
		const operationId = `operation_12345678-1234-${version}234-8234-123456789abc`;
		expect(resolveToolOperationKey(scope, { ...call, operation_id: operationId })).toStrictEqual({
			...scope,
			operationId,
		});
	});

	it.each([undefined, nullValue, "", "different-native-call"])(
		"gives the explicit ID precedence over native value %j",
		(toolCallId) => {
			expect(resolveToolOperationKey(scope, { toolCallId, operation_id: explicitId })).toStrictEqual({
				...scope,
				operationId: explicitId,
			});
		},
	);

	it.each([undefined, nullValue, "", 1, "not-an-operation", "operation_12345678-1234-9234-8234-123456789abc"])(
		"rejects a present invalid explicit ID %j instead of deriving a replacement",
		(operation_id) => {
			expect(() => resolveToolOperationKey(scope, { ...call, operation_id })).toThrow(InputValidationError);
		},
	);

	it.each([
		undefined,
		nullValue,
		7,
		"",
		"\u0000",
		"line\nbreak",
		"\u007F",
		"\uD800",
		"x".repeat(1025),
		"é".repeat(513),
	])("rejects invalid or oversized native ID %# without random fallback", (toolCallId) => {
		expect(() => resolveToolOperationKey(scope, { toolCallId })).toThrow(InputValidationError);
	});

	it.each([
		{ storageId: "not-a-storage-id" },
		{ storageId: "12345678-1234-8234-8234-123456789abc" },
		{ sessionId: "" },
		{ sessionId: "\uD800" },
		{ sessionId: "x".repeat(1025) },
		{ consumerId: "\n" },
		{ consumerId: "é".repeat(513) },
	])("validates scope even with an explicit ID: %j", (change) => {
		expect(() => resolveToolOperationKey({ ...scope, ...change }, { ...call, operation_id: explicitId })).toThrow(
			InputValidationError,
		);
	});

	it.each([
		nullValue,
		undefined,
		[],
		{},
		{ ...scope, extra: true },
		{ ...scope, [Symbol("hidden")]: true },
		Object.defineProperty({ ...scope }, "sessionId", {
			get() {
				return scope.sessionId;
			},
		}),
		Object.defineProperty({ ...scope }, "sessionId", { value: "session-a", enumerable: false }),
	])("rejects non-data, missing or unexpected scope fields %#", (value) => {
		expect(() => resolveToolOperationKey(value, call)).toThrow(InputValidationError);
	});

	it.each([
		nullValue,
		undefined,
		[],
		{},
		{ ...call, action: "publish" },
		{ ...call, input: {} },
		{ ...call, signal: new AbortController().signal },
		{ ...call, callback: () => true },
		{ ...call, [Symbol("hidden")]: true },
		Object.defineProperty({ ...call }, "operation_id", {
			get() {
				return explicitId;
			},
			enumerable: true,
		}),
		Object.defineProperty({ ...call }, "toolCallId", { value: call.toolCallId, enumerable: false }),
	])("rejects non-data, missing or unexpected call fields %#", (value) => {
		expect(() => resolveToolOperationKey(scope, value)).toThrow(InputValidationError);
	});

	it.each([
		{ label: "scope", resolve: (value: unknown) => resolveToolOperationKey(value, call) },
		{ label: "call", resolve: (value: unknown) => resolveToolOperationKey(scope, value) },
	])("retains native reflection causes from $label inspection", ({ resolve }) => {
		const thrown = new Error("Inspection failed");
		const value = reflectionFailure(thrown);
		const error = inputFailure(() => resolve(value));
		expect({ name: error.name, cause: error.cause }).toStrictEqual({ name: "InputValidationError", cause: thrown });
	});

	it.each([
		{ label: "foreign Error", create: (): unknown => runInNewContext('new Error("Inspection failed")') },
		{ label: "native Error with poisoned prototype", create: poisonedPrototypeError },
	])("preserves $label before guarded typed classification", ({ create }) => {
		const thrown = create();
		const error = inputFailure(() => resolveToolOperationKey(scope, reflectionFailure(thrown)));
		expect(error.name).toBe("InputValidationError");
		expect(error.cause).toBe(thrown);
	});

	it.each([
		{ label: "symbol", create: () => Symbol("Inspection failed") },
		{ label: "error proxy", create: () => new Proxy(new Error("Inspection failed"), {}) },
		{ label: "throwing proxy", create: () => reflectionFailure("Classification failed") },
		{
			label: "revoked proxy",
			create: () => {
				const { proxy, revoke } = Proxy.revocable({}, {});
				revoke();
				return proxy;
			},
		},
	])("wraps non-native $label reflection causes without unsafe classification", ({ create }) => {
		const thrown = create();
		const error = inputFailure(() => resolveToolOperationKey(scope, reflectionFailure(thrown)));
		const cause = nativeError(error.cause);
		expect({ name: error.name, cause: { name: cause.name, message: cause.message } }).toStrictEqual({
			name: "InputValidationError",
			cause: { name: "Error", message: "Input inspection threw a non-Error value." },
		});
		expect(cause.cause).toBe(thrown);
	});

	it.each(["prototype", "keys", "descriptor"])("contains throwing %s reflection traps", (trap) => {
		const thrown = new Error("Reflection failed");
		const value = trappedCall(trap, thrown);
		expect(inputFailure(() => resolveToolOperationKey(scope, value)).cause).toBe(thrown);
	});
});
