import assert from "node:assert/strict";

import { beforeAll, describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	artefactToolOutputSchema,
	artefactToolParameters,
	validateArtefactToolInput,
	validateArtefactToolOutput,
} from "../../src/pi/artefact-tool-schema.ts";
import { loadSdkPublicExport } from "./artefact-tool-fixture.ts";

const operationId = "operation_11800000-0000-8000-8000-000000000001";
const bindingId = "binding_11800000-0000-8000-8000-000000000001";
const artefactId = "artefact_11800000-0000-8000-8000-000000000001";
const generation = "generation_11800000-0000-8000-8000-000000000001";
const binding = {
	id: bindingId,
	artefactId,
	generation,
	draft: {
		id: "draft_11800000-0000-8000-8000-000000000001",
		directory: "/store/drafts/authoring",
		entryFile: "index.html",
	},
	feedback: { kind: "pi", sessionId: "session", bindingId },
};
const receipt = {
	operationId,
	binding,
	registry: { status: "recorded", recordId: "record", persistence: "session-managed" },
};
const operation = {
	operationId,
	origin: { sessionId: "session", consumerId: "artefact-tool" },
	requestDigest: "a".repeat(64),
	kind: "create",
	status: "committed",
	receipt,
};
const failure = {
	schemaVersion: 1,
	ok: false,
	error: { code: "missing", message: "Missing", retryable: false, operationId },
};
const state: { check?: (schema: unknown, value: unknown) => boolean } = {};
function hasCheck(value: unknown): value is { readonly Check: (schema: unknown, input: unknown) => boolean } {
	return typeof value === "object" && value !== null && "Check" in value && typeof value.Check === "function";
}
function check(schema: unknown, value: unknown): boolean {
	assert.ok(state.check !== undefined);
	return state.check(schema, value);
}

describe("artefact tool portable schemas", () => {
	beforeAll(async () => {
		const value = await loadSdkPublicExport("typebox", "./value");
		assert.ok(hasCheck(value));
		state.check = value.Check;
	});

	it.each([
		{ action: "create", format: "html", title: "Title 😀", description: "Description" },
		{ action: "create", format: "html", title: "", description: "", operation_id: operationId },
		{ action: "attach", ref: { artefactId, version: 1 }, mode: "reference" },
		{ action: "attach", ref: { artefactId, version: 1 }, mode: "copy", operation_id: operationId },
		{ action: "checkout", bindingId, expectedBindingGeneration: generation, ref: { artefactId, version: 2 } },
		{ action: "bindings" },
		{ action: "operations" },
		{ action: "bindings", limit: 100, cursor: "opaque_cursor" },
		{ action: "operations", limit: 50, status: "committed", cursor: "opaque_cursor" },
		{ action: "operation", operation_id: operationId },
		{ action: "reconcile", operation_id: operationId },
	])("accepts implemented input with the released TypeBox checker %#", (input) => {
		expect(check(artefactToolParameters, input)).toBe(true);
		expect(() => {
			validateArtefactToolInput(input);
		}).not.toThrow();
	});

	it.each([
		{ action: "publish" },
		{ action: "read" },
		{ action: "open" },
		{ action: "list" },
		{ action: "create", format: "markdown", title: "", description: "" },
		{ action: "create", format: "html", title: "", description: "", feedback: "consumer" },
		{ action: "attach", mode: "copy", ref: { artefactId, version: 0 } },
		{ action: "checkout", bindingId, expectedBindingGeneration: "bad", ref: { artefactId, version: 1 } },
		{ action: "bindings", cursor: "invalid cursor" },
		{ action: "bindings", limit: 0 },
		{ action: "bindings", limit: 101 },
		{ action: "bindings", status: "committed" },
		{ action: "operations", status: "invalid" },
		{ action: "operations", cursor: "x".repeat(257) },
		{ action: "operations", signal: {} },
		{ action: "operation" },
		{ action: "reconcile", operation_id: "bad" },
	])("rejects unsupported or malformed input with both checkers %#", (input) => {
		expect(check(artefactToolParameters, input)).toBe(false);
		expect(() => {
			validateArtefactToolInput(input);
		}).toThrow(InputValidationError);
	});

	it.each([
		{ schemaVersion: 1, ok: true, action: "create", value: receipt },
		{ schemaVersion: 1, ok: true, action: "attach", value: receipt },
		{ schemaVersion: 1, ok: true, action: "checkout", value: receipt },
		{ schemaVersion: 1, ok: true, action: "bindings", value: { items: [binding] } },
		{ schemaVersion: 1, ok: true, action: "operations", value: { items: [operation] } },
		{ schemaVersion: 1, ok: true, action: "bindings", value: { items: [binding], nextCursor: "opaque_cursor" } },
		{ schemaVersion: 1, ok: true, action: "operations", value: { items: [operation], nextCursor: "opaque_cursor" } },
		{ schemaVersion: 1, ok: true, action: "operation", value: operation },
		{ schemaVersion: 1, ok: true, action: "reconcile", value: operation },
		failure,
	])("validates serialised output with the released TypeBox checker %#", (output) => {
		const serialised = JSON.stringify(output);
		const wire: unknown = JSON.parse(serialised);
		expect(check(artefactToolOutputSchema, wire)).toBe(true);
		expect(() => {
			validateArtefactToolOutput(wire);
		}).not.toThrow();
	});

	it.each([
		{ schemaVersion: 1, ok: true, action: "create", value: { ...receipt, extra: true } },
		{ schemaVersion: 1, ok: true, action: "bindings", value: { items: [{ ...binding, generation: "bad" }] } },
		{
			schemaVersion: 1,
			ok: true,
			action: "create",
			value: { ...receipt, binding: { ...binding, draft: { ...binding.draft, entryFile: "index.md" } } },
		},
		{ schemaVersion: 1, ok: true, action: "operation", value: { ...operation, kind: "publish" } },
		{ schemaVersion: 1, ok: true, action: "operations", value: { items: [{ ...operation, status: "unknown" }] } },
		{ schemaVersion: 1, ok: true, action: "bindings", value: { items: Array.from({ length: 101 }, () => binding) } },
		{
			schemaVersion: 1,
			ok: true,
			action: "operations",
			value: { items: Array.from({ length: 101 }, () => operation) },
		},
		{ schemaVersion: 1, ok: true, action: "bindings", value: { items: [], nextCursor: "x".repeat(257) } },
		{ schemaVersion: 1, ok: true, action: "create" },
		{ ...failure, error: { ...failure.error, cause: "internal-error" } },
	])("rejects invalid structured output with both checkers %#", (output) => {
		expect(check(artefactToolOutputSchema, output)).toBe(false);
		expect(() => {
			validateArtefactToolOutput(output);
		}).toThrow(InputValidationError);
	});

	it("rejects accessor fields after hooks without invoking them", () => {
		let accessed = false;
		const input = Object.defineProperty({ action: "bindings" }, "action", {
			enumerable: true,
			get() {
				accessed = true;
				return "bindings";
			},
		});
		expect(() => {
			validateArtefactToolInput(input);
		}).toThrow(InputValidationError);
		expect(accessed).toBe(false);
	});
});
