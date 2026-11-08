import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { decodeBindingCreateRecord } from "../../src/domain/binding-create.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";

const foreignError: unknown = runInNewContext('new Error("Record reflection failed")');
const nullValue: unknown = JSON.parse("null");

function revokedProxy(): object {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

function reflectionFailure(thrown: unknown): StorageRecordError {
	const record = new Proxy(
		{},
		{
			getPrototypeOf: () => {
				throw thrown;
			},
		},
	);
	try {
		decodeBindingCreateRecord(record);
	} catch (error) {
		if (error instanceof StorageRecordError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected invalid binding create record");
}

describe("decodeBindingCreateRecord reflection failures", () => {
	it.each([
		{ name: "native Error", thrown: new Error("Record reflection failed") },
		{ name: "foreign Error", thrown: foreignError },
	])("preserves the direct $name cause", ({ thrown }) => {
		const error = reflectionFailure(thrown);
		expect({
			name: error.name,
			message: error.message,
			record: error.record,
			cause: { name: error.cause.name, message: error.cause.message, hasCause: Object.hasOwn(error.cause, "cause") },
		}).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "binding create operation",
			cause: { name: "Error", message: "Record reflection failed", hasCause: false },
		});
		expect(error.cause).toBe(thrown);
	});

	it.each([
		{ name: "revoked proxy", thrown: revokedProxy() },
		{ name: "ordinary object", thrown: { reason: "reflection failed" } },
		{ name: "null", thrown: nullValue },
		{ name: "undefined", thrown: undefined },
		{ name: "string", thrown: "reflection failed" },
		{ name: "number", thrown: 42 },
		{ name: "symbol", thrown: Symbol("reflection failed") },
	])("retains the nested $name cause without inspecting it", ({ thrown }) => {
		const error = reflectionFailure(thrown);
		expect({
			name: error.name,
			message: error.message,
			record: error.record,
			cause: {
				name: error.cause.name,
				message: error.cause.message,
				hasCause: Object.hasOwn(error.cause, "cause"),
				retainsOriginal: error.cause.cause === thrown,
			},
		}).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "binding create operation",
			cause: { name: "Error", message: "Invalid create record", hasCause: true, retainsOriginal: true },
		});
	});
});
