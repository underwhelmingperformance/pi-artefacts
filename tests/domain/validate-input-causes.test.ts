import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { InputLimitError, InputValidationError, validateInput } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";

function captureFailure(action: () => unknown): unknown {
	try {
		action();
	} catch (error) {
		return error;
	}
	throw new Error("Expected input rejection.");
}

function validationFailure(action: () => unknown): InputValidationError {
	const error = captureFailure(action);
	if (error instanceof InputValidationError) {
		return error;
	}
	throw new Error("Expected InputValidationError.", { cause: error });
}

function nativeCause(error: Readonly<Error>): Error {
	const { cause } = error;
	if (cause instanceof Error) {
		return cause;
	}
	throw new Error("Expected a native cause wrapper.");
}

function revokedProxy(): unknown {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

const nullValue: unknown = JSON.parse("null");
const foreignError: unknown = runInNewContext('new Error("Foreign inspection failure.")');
const nativeFailures = [
	{ name: "native Error", value: new Error("Inspection failed.") },
	{ name: "foreign Error", value: foreignError },
];
const nonErrorFailures = [
	{ name: "revoked proxy", value: revokedProxy() },
	{ name: "object", value: { reason: "Inspection failed." } },
	{ name: "null", value: nullValue },
	{ name: "symbol", value: Symbol("Inspection failed.") },
	{ name: "string", value: "Inspection failed." },
	{ name: "number", value: 42 },
	{ name: "undefined", value: undefined },
	{
		name: "prototype-trapping object",
		value: new Proxy(
			{},
			{
				getPrototypeOf: () => {
					throw new Error("Unexpected thrown-value inspection.");
				},
			},
		),
	},
];
const boundaries = [
	{
		name: "validateInput",
		reject: (failure: unknown): unknown =>
			validateInput(() => {
				throw failure;
			}),
	},
	{
		name: "OwnedFiles",
		reject: (failure: unknown): unknown =>
			new OwnedFiles([
				new Proxy(
					{},
					{
						getPrototypeOf: () => {
							throw failure;
						},
					},
				),
			]),
	},
];
const validationFailures = [
	{ name: "validation error", error: new InputValidationError("Invalid input.") },
	{ name: "validation subclass", error: new (class extends InputValidationError {})("Invalid input.") },
];
const limitFailures = [
	{ name: "limit error", error: new InputLimitError("files", 1, 2) },
	{ name: "limit subclass", error: new (class extends InputLimitError {})("files", 1, 2) },
];

describe.each(boundaries)("$name cause handling", ({ reject }) => {
	it.each(nativeFailures)("retains the original $name as the direct cause", ({ value }) => {
		const error = validationFailure(() => reject(value));
		expect({ name: error.name, message: error.message, hasCause: Object.hasOwn(error, "cause") }).toStrictEqual({
			name: "InputValidationError",
			message: "Unable to validate input.",
			hasCause: true,
		});
		expect(error.cause).toBe(value);
	});

	it.each(nonErrorFailures)("retains the original $name in a nested native Error cause", ({ value }) => {
		const error = validationFailure(() => reject(value));
		const cause = nativeCause(error);
		expect({
			name: error.name,
			message: error.message,
			hasCause: Object.hasOwn(error, "cause"),
			cause: { name: cause.name, message: cause.message, hasCause: Object.hasOwn(cause, "cause") },
		}).toStrictEqual({
			name: "InputValidationError",
			message: "Unable to validate input.",
			hasCause: true,
			cause: { name: "Error", message: "Input inspection threw a non-Error value.", hasCause: true },
		});
		expect(cause.cause).toBe(value);
	});

	it.each(validationFailures)("preserves $name identity", ({ error }) => {
		const rejection = validationFailure(() => reject(error));
		expect({ name: rejection.name, message: rejection.message, cause: rejection.cause }).toStrictEqual({
			name: "InputValidationError",
			message: "Invalid input.",
			cause: undefined,
		});
		expect(rejection).toBe(error);
	});

	it.each(limitFailures)("preserves $name identity and limit metadata", ({ error }) => {
		const rejection = captureFailure(() => reject(error));
		expect(rejection).toBe(error);
		expect({
			name: error.name,
			message: error.message,
			cause: error.cause,
			limit: error.limit,
			maximum: error.maximum,
			actual: error.actual,
		}).toStrictEqual({
			name: "InputLimitError",
			message: "Input exceeds the files limit.",
			cause: undefined,
			limit: "files",
			maximum: 1,
			actual: 2,
		});
	});

	it.each([
		{ name: "Error", failure: new Error("Classification trap failed.") },
		{ name: "revoked proxy", failure: revokedProxy() },
	])("retains a native Error when typed classification throws $name", ({ failure }) => {
		const original = new Error("Original inspection failure.");
		Object.setPrototypeOf(
			original,
			new Proxy(
				{},
				{
					getPrototypeOf: () => {
						throw failure;
					},
				},
			),
		);
		const error = validationFailure(() => reject(original));
		expect({ name: error.name, message: error.message, hasCause: Object.hasOwn(error, "cause") }).toStrictEqual({
			name: "InputValidationError",
			message: "Unable to validate input.",
			hasCause: true,
		});
		expect(error.cause).toBe(original);
	});
});

describe(validateInput, () => {
	it.each([undefined, nullValue, 0, "validated", { files: [] }])(
		"returns the validated result unchanged (%#)",
		(value) => {
			expect(validateInput(() => value)).toBe(value);
		},
	);
});
