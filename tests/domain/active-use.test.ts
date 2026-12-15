import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { decodeActiveUse } from "../../src/domain/active-use.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ReferenceLimitError } from "../../src/domain/retained-reference.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { allocation } from "./storage-model-fixtures.ts";

const record = {
	id: "22222222-2222-4222-8222-222222222222",
	storageId: allocation.operation.storageId,
	ownerNonce: "33333333-3333-4333-8333-333333333333",
	ownerFile: { device: "1", inode: "2" },
	ref: allocation.ref,
	libraryBundleId: "a".repeat(64),
};
function invalidEvidence(value: unknown, cause: string, location = "active uses") {
	return { value, expected: new StorageRecordError(location, new InputValidationError(cause)) };
}

function reflectionFailure(thrown: unknown): unknown {
	const value = new Proxy(
		{},
		{
			getPrototypeOf() {
				throw thrown;
			},
		},
	);
	try {
		decodeActiveUse(value, record.storageId);
	} catch (error) {
		return error;
	}
	throw new Error("Expected active-use reflection failure");
}

function storageReflectionFailure(thrown: unknown): StorageRecordError {
	const error = reflectionFailure(thrown);
	if (error instanceof StorageRecordError) {
		return error;
	}
	throw error;
}

function referenceLimitReflectionFailure(thrown: unknown): ReferenceLimitError {
	const error = reflectionFailure(thrown);
	if (error instanceof ReferenceLimitError) {
		return error;
	}
	throw error;
}

function revokedValue(): object {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

function poisonedError(prototype: object): Error {
	const error = new Error("Original native reflection failure");
	Object.setPrototypeOf(error, prototype);
	return error;
}

const foreignError: unknown = runInNewContext('new Error("Foreign reflection failure")');
const nullValue: unknown = JSON.parse("null");

describe("active-use evidence", () => {
	it("returns detached checked records including raw runtime and bundle identities", () => {
		const original = structuredClone(record);
		const decoded = decodeActiveUse(record, record.storageId);
		expect(decoded).toStrictEqual(original);
		Object.assign(decoded.ref, { version: 99 });
		Object.assign(decoded.ownerFile, { inode: "99" });
		expect(record).toStrictEqual(original);
	});

	it.each([
		invalidEvidence({ ...record, id: "../bad" }, "Invalid active-use nonce"),
		invalidEvidence(
			{ ...record, ownerNonce: "lease_33333333-3333-4333-8333-333333333333" },
			"Invalid active-use nonce",
		),
		invalidEvidence({ ...record, ownerNonce: "" }, "Invalid active-use nonce"),
		invalidEvidence({ ...record, storageId: "44444444-4444-4444-8444-444444444444" }, "Pin belongs to another store"),
		invalidEvidence({ ...record, ref: { ...record.ref, version: 0 } }, "Invalid retained version reference"),
		invalidEvidence({ ...record, libraryBundleId: "bad" }, "Expected a lower-case SHA-256 library bundle identifier."),
		invalidEvidence({ ...record, unknown: true }, "Unexpected or missing input fields."),
		invalidEvidence({ ...record, ownerFile: { device: "1", inode: "-1" } }, "Invalid runtime lease file identity"),
		invalidEvidence(
			{ ...record, ownerFile: { device: "1", inode: "18446744073709551616" } },
			"Invalid runtime lease file identity",
		),
		invalidEvidence({ ...record, ownerFile: { device: "1", inode: 2 } }, "Invalid runtime lease file identity"),
		invalidEvidence({ ...record, ownerFile: { device: "1", inode: "02" } }, "Invalid runtime lease file identity"),
	])("rejects unknown, copied or ambiguous record evidence %#", async ({ value, expected }) => {
		await expect(Promise.try(() => decodeActiveUse(value, record.storageId))).rejects.toStrictEqual(expected);
	});

	it.each([
		{ name: "native Error", thrown: new Error("Native reflection failure") },
		{ name: "foreign Error", thrown: foreignError },
		{ name: "input validation error", thrown: new InputValidationError("Invalid reflection input") },
		{ name: "native Error with revoked prototype", thrown: poisonedError(revokedValue()) },
		{
			name: "native Error with throwing prototype",
			thrown: poisonedError(
				new Proxy(
					{},
					{
						getPrototypeOf() {
							throw new Error("Secondary classification failure");
						},
					},
				),
			),
		},
	])("retains the original $name as the immediate reflection cause", ({ thrown }) => {
		const error = storageReflectionFailure(thrown);
		expect({
			name: error.name,
			message: error.message,
			record: error.record,
			causeIsOriginal: Object.is(error.cause, thrown),
		}).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "active uses",
			causeIsOriginal: true,
		});
	});

	it.each([
		{ name: "revoked proxy", thrown: revokedValue() },
		{ name: "object", thrown: { reason: "Reflection failure" } },
		{ name: "number", thrown: 42 },
		{ name: "string", thrown: "Reflection failure" },
		{ name: "symbol", thrown: Symbol("Reflection failure") },
		{ name: "null", thrown: nullValue },
		{ name: "undefined", thrown: undefined },
	])("retains a thrown $name in the fallback reflection cause", ({ thrown }) => {
		const error = storageReflectionFailure(thrown);
		expect({
			name: error.name,
			message: error.message,
			record: error.record,
			cause: {
				isInputValidationError: error.cause instanceof InputValidationError,
				name: error.cause.name,
				message: error.cause.message,
				causeIsOriginal: Object.is(error.cause.cause, thrown),
				hasCause: Object.hasOwn(error.cause, "cause"),
			},
		}).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "active uses",
			cause: {
				isInputValidationError: true,
				name: "InputValidationError",
				message: "Invalid active-use record",
				causeIsOriginal: true,
				hasCause: true,
			},
		});
	});

	it("passes through a reflected storage error with its original record and cause", () => {
		const cause = new InputValidationError("Invalid storage identity");
		const thrown = new StorageRecordError("storage identity", cause);
		const error = storageReflectionFailure(thrown);
		expect({
			isOriginal: Object.is(error, thrown),
			name: error.name,
			message: error.message,
			record: error.record,
			causeIsOriginal: Object.is(error.cause, cause),
		}).toStrictEqual({
			isOriginal: true,
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "storage identity",
			causeIsOriginal: true,
		});
	});

	it("passes through a reflected reference limit with its original metadata", () => {
		const thrown = new ReferenceLimitError("revision", 7);
		const error = referenceLimitReflectionFailure(thrown);
		expect({
			isOriginal: Object.is(error, thrown),
			name: error.name,
			message: error.message,
			limit: error.limit,
			maximum: error.maximum,
		}).toStrictEqual({
			isOriginal: true,
			name: "ReferenceLimitError",
			message: "Retained reference capacity is exhausted",
			limit: "revision",
			maximum: 7,
		});
	});
});
