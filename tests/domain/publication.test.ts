import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import {
	decodePublicationRecord,
	decodePublicationRegistry,
	ownPublication,
	PublicationConflictError,
	publicationRecordId,
} from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { decodeBindingSnapshot, DEFAULT_STORAGE_MODEL_LIMITS } from "../../src/domain/storage-model.ts";
import { publicationInput } from "../storage/publication-fixtures.ts";
import { binding, identity, publishedManifest } from "./storage-model-fixtures.ts";

const input = publicationInput();
const limits = DEFAULT_STORAGE_MODEL_LIMITS;
const nullValue: unknown = JSON.parse("null");
function own(value: unknown) {
	return ownPublication(value, identity.storageId, limits);
}

const invalidInputs: readonly [string, unknown][] = [
	["unknown field", { ...input, registry: { status: "recorded" } }],
	["invalid operation", { ...input, operationId: "../escape" }],
	["unknown request field", { ...input, request: { ...input.request, registry: {} } }],
	[
		"unsupported draft source",
		{ ...input, request: { ...input.request, source: { kind: "draft", draftId: "draft" } } },
	],
	["malformed source", { ...input, request: { ...input.request, source: { kind: "files", files: [] } } }],
	["invalid base", { ...input, request: { ...input.request, base_version: 0 } }],
	["fractional base", { ...input, request: { ...input.request, base_version: 1.5 } }],
	["explicit undefined base", { ...input, request: { ...input.request, base_version: undefined } }],
	["invalid description", { ...input, request: { ...input.request, versionDescription: "\uD800" } }],
	["oversized title", { ...input, request: { ...input.request, title: "x".repeat(65_537) } }],
	["caller binding snapshot", { ...input, currentBinding: undefined }],
	[
		"invalid generation",
		{
			...input,
			request: { ...input.request, expectedBindingGeneration: "invalid" },
		},
	],
	["invalid origin generation", { ...input, origin: { ...input.origin, bindingGeneration: "invalid" } }],
	[
		"wrong feedback session",
		{
			...input,
			currentBinding: { ...binding, feedback: { ...binding.feedback, sessionId: "other" } },
		},
	],
	["wrong bundle digest", { ...input, bundle: { ...input.bundle, digest: "a".repeat(64) } }],
	["malformed bundle digest", { ...input, bundle: { ...input.bundle, digest: "invalid" } }],
	["empty workspace", { ...input, initialArtefact: { ...input.initialArtefact, workspaceId: "" } }],
	["empty initial session", { ...input, initialArtefact: { ...input.initialArtefact, sessionId: "" } }],
	["invalid admission anchor", { ...input, origin: { ...input.origin, anchorEntryId: "\u0000" } }],
	["malformed initial format", { ...input, initialArtefact: { ...input.initialArtefact, format: "svg" } }],
	[
		"mutable shared bytes",
		{
			...input,
			request: {
				...input.request,
				source: {
					kind: "files",
					files: [{ path: "index.html", content: { kind: "bytes", data: new Uint8Array(new SharedArrayBuffer(1)) } }],
				},
			},
		},
	],
];

describe("publication registry outcomes", () => {
	const { operation } = own(input);
	const recordId = publicationRecordId(operation);

	it.each([
		{ status: "recorded", recordId, persistence: "session-managed" },
		{ status: "pending", recordId, reason: "transition" },
		{ status: "pending", recordId, reason: "stale-branch" },
		{ status: "pending", recordId, reason: "append-failed" },
	])("decodes a detached actual protocol outcome %j", (outcome) => {
		const decoded = decodePublicationRegistry(outcome, operation);
		expect(decoded).toStrictEqual(outcome);
		expect(decoded).not.toBe(outcome);
	});

	it.each([
		{ status: "recorded", recordId: "unrelated", persistence: "session-managed" },
		{ status: "recorded", recordId, persistence: "disk-flushed" },
		{ status: "recorded", recordId, persistence: "session-managed", reason: "transition" },
		{ status: "pending", recordId, reason: "not-attempted" },
		{ status: "pending", recordId, reason: "transition", signal: new AbortController().signal },
	])("rejects invented or unscoped outcomes %j", (outcome) => {
		expect(() => decodePublicationRegistry(outcome, operation)).toThrow(InputValidationError);
	});

	it.each([0, -1, 1.5, undefined])("rejects an invalid retained base assertion %s", (base) => {
		const [version] = publishedManifest().versions;
		const record = {
			schemaVersion: 1,
			kind: "publish",
			operation,
			origin: input.origin,
			binding,
			requestDigest: own(input).requestDigest,
			state: "committed",
			result: {
				version,
				successorBinding: {
					...binding,
					generation: "generation_22222222-2222-4222-8222-222222222222",
					selectedVersion: version.ref,
				},
			},
		};
		expect(decodePublicationRecord(record, operation, limits)).toStrictEqual(record);
		expect(() => decodePublicationRecord({ ...record, base_version: base }, operation, limits)).toThrow(
			StorageRecordError,
		);
	});
});

function terminalRecord(code: "conflict" | "source_changed" = "conflict") {
	const { operation } = own(input);
	const [version] = publishedManifest().versions;
	return {
		schemaVersion: 1,
		kind: "publish",
		operation,
		origin: input.origin,
		binding,
		requestDigest: own(input).requestDigest,
		state: "failed",
		failure: { code, message: "Stored original failure detail", retryable: false, operationId: operation.operationId },
		result: {
			version,
			successorBinding: {
				...binding,
				generation: "generation_22222222-2222-4222-8222-222222222222",
				selectedVersion: version.ref,
			},
		},
	} as const;
}

describe("publication terminal outcome validation", () => {
	it.each(["conflict", "source_changed"] as const)("retains the original %s failure DTO", (code) => {
		const record = terminalRecord(code);
		expect(decodePublicationRecord(record, record.operation, limits)).toStrictEqual(record);
	});

	it.each([
		undefined,
		{ ...terminalRecord().failure, code: "io" },
		{ ...terminalRecord().failure, retryable: true },
		{ ...terminalRecord().failure, operationId: "operation_22222222-2222-4222-8222-222222222222" },
		{ ...terminalRecord().failure, message: "\uD800" },
		{ ...terminalRecord().failure, cause: new Error("Live error must not enter the record") },
	])("rejects malformed serialised failure %j", (failure) => {
		const record = terminalRecord();
		expect(() => decodePublicationRecord({ ...record, failure }, record.operation, limits)).toThrow(StorageRecordError);
	});

	it.each(["reserved", "capturing", "committed"])("rejects a failure on %s state", (state) => {
		const record = terminalRecord();
		expect(() => decodePublicationRecord({ ...record, state }, record.operation, limits)).toThrow(StorageRecordError);
	});
});

describe("publication entry validation", () => {
	it.each(invalidInputs)("rejects %s", (_name, value) => {
		expect(() => own(value)).toThrow(InputValidationError);
	});

	it("owns mutable bytes, admission fields and metadata before returning from entry validation", () => {
		const bytes = new TextEncoder().encode("original");
		const bundleBytes = new TextEncoder().encode("export {};");
		const metadata: { title: string; anchorEntryId: string } = {
			title: input.initialArtefact.title,
			anchorEntryId: input.origin.anchorEntryId,
		};
		const value = {
			...input,
			origin: { ...input.origin, anchorEntryId: metadata.anchorEntryId },
			initialArtefact: { ...input.initialArtefact, title: metadata.title },
			request: {
				...input.request,
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "bytes", data: bytes } }] },
			},
			bundle: { ...input.bundle, files: [{ path: "runtime.js", content: { kind: "bytes", data: bundleBytes } }] },
		};
		const captured = own(value);
		bytes.fill(0);
		bundleBytes.fill(0);
		value.origin.anchorEntryId = "changed";
		value.initialArtefact.title = "changed";
		expect(OwnedFiles.filesOf(captured.files)).toStrictEqual(
			OwnedFiles.filesOf(new OwnedFiles([{ path: "index.html", content: { kind: "utf8", text: "original" } }])),
		);
		expect(captured.origin).toStrictEqual(input.origin);
		expect(captured.initialArtefact).toStrictEqual(input.initialArtefact);
		expect(OwnedFiles.filesOf(captured.bundleFiles)).toStrictEqual(
			OwnedFiles.filesOf(new OwnedFiles(input.bundle.files)),
		);
	});

	it("fingerprints semantic bytes and normalised paths equally for owned, byte and text input", () => {
		const owned = own(input);
		const bytes = new TextEncoder().encode(input.request.source.files[0].content.text);
		const equivalent = {
			...input,
			request: {
				...input.request,
				source: { kind: "files", files: [{ path: "./index.html", content: { kind: "bytes", data: bytes } }] },
			},
		};
		const capability = {
			...input,
			request: { ...input.request, source: { kind: "files", files: owned.files } },
			bundle: { files: owned.bundleFiles, digest: owned.bundleDigest },
		};
		expect([own(equivalent).requestDigest, own(capability).requestDigest]).toStrictEqual([
			owned.requestDigest,
			owned.requestDigest,
		]);
	});

	it("enforces configured file and byte limits, including pre-owned sources", () => {
		const owned = own(input);
		const capability = { ...input, request: { ...input.request, source: { kind: "files", files: owned.files } } };
		expect(() => ownPublication(input, identity.storageId, { ...limits, versionBytes: 1 })).toThrow(InputLimitError);
		expect(() => ownPublication(capability, identity.storageId, { ...limits, versionBytes: 1 })).toThrow(
			InputLimitError,
		);
	});

	it("rejects accessors without invoking caller code", () => {
		const value = { ...input };
		Object.defineProperty(value, "request", {
			enumerable: true,
			get: () => {
				throw new Error("Must not invoke getter");
			},
		});
		expect(() => own(value)).toThrow(InputValidationError);
	});

	it("keeps advanced admission separate from the stable public request digest", () => {
		const value = {
			...input,
			origin: { ...input.origin, bindingGeneration: "generation_22222222-2222-4222-8222-222222222222" },
		};
		const original = own(input);
		const advanced = own(value);
		expect({ request: advanced.request, origin: advanced.origin, digest: advanced.requestDigest }).toStrictEqual({
			request: original.request,
			origin: value.origin,
			digest: original.requestDigest,
		});
	});
});

function currentRecord() {
	const owned = own(input);
	const [version] = publishedManifest().versions;
	return {
		schemaVersion: 1,
		kind: "publish",
		operation: owned.operation,
		requestDigest: owned.requestDigest,
		origin: owned.origin,
		binding,
		initialArtefact: input.initialArtefact,
		state: "reserved",
		result: {
			version,
			successorBinding: decodeBindingSnapshot({
				...binding,
				generation: "generation_22222222-2222-4222-8222-222222222222",
				selectedVersion: version.ref,
			}),
		},
	};
}

describe("publication record format", () => {
	it.each([{}, { base_version: 1 }, { base_version: 7 }])(
		"preserves the complete current record with original head assertion %j",
		(base) => {
			const record = { ...currentRecord(), ...base };
			expect(decodePublicationRecord(record, record.operation, limits)).toStrictEqual(record);
		},
	);

	it.each(["schemaVersion", "kind", "operation", "requestDigest", "origin", "binding", "state", "result"])(
		"requires current record field %s",
		(field) => {
			const record = currentRecord();
			const incomplete = Object.fromEntries(Object.entries(record).filter(([name]) => name !== field));
			expect(() => decodePublicationRecord(incomplete, record.operation, limits)).toThrow(StorageRecordError);
		},
	);

	it.each([
		["schemaVersion", undefined],
		["kind", undefined],
		["kind", "attach"],
		["kind", nullValue],
		["state", undefined],
		["requestDigest", undefined],
		["result", {}],
		["unknown", true],
	] as const)("rejects malformed current field %s: %j", (field, value) => {
		const record = currentRecord();
		expect(() => decodePublicationRecord({ ...record, [field]: value }, record.operation, limits)).toThrow(
			StorageRecordError,
		);
	});

	it.each([undefined, nullValue, "1", 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
		"rejects present invalid original head assertion %j rather than treating it as omitted",
		(base) => {
			const record = currentRecord();
			expect(() => decodePublicationRecord({ ...record, base_version: base }, record.operation, limits)).toThrow(
				StorageRecordError,
			);
		},
	);
});

function throwingRoot(original: unknown): object {
	return new Proxy(
		{},
		{
			getPrototypeOf() {
				throw original;
			},
		},
	);
}

function nativeError(value: unknown): Error {
	if (!Error.isError(value)) {
		throw new TypeError("Expected a native error", { cause: value });
	}
	return value;
}

function captureFailure(action: () => unknown): Error {
	try {
		action();
	} catch (error) {
		return nativeError(error);
	}
	throw new Error("Expected publication validation to fail");
}

function revokedValue(): object {
	const revocable = Proxy.revocable({}, {});
	revocable.revoke();
	return revocable.proxy;
}

function poisonedPrototype(): object {
	return new Proxy(
		{},
		{
			getPrototypeOf() {
				throw new Error("Prototype classification failed");
			},
		},
	);
}

function poisonedNativeError(): Error {
	const error = new Error("Native error with a poisoned prototype");
	Object.setPrototypeOf(error, poisonedPrototype());
	return error;
}

const nativeFailures: readonly [string, () => unknown][] = [
	["native Error", () => new Error("Native reflection failure")],
	["foreign Error", (): unknown => runInNewContext('new Error("Foreign reflection failure")')],
	["native Error with a poisoned prototype", poisonedNativeError],
];
const arbitraryFailures: readonly [string, () => unknown][] = [
	["revoked proxy", revokedValue],
	["poisoned prototype", (): unknown => Object.create(poisonedPrototype())],
	["plain object", () => ({ reason: "Reflection failure" })],
	["typed error prototype imitation", (): unknown => Object.create(InputValidationError.prototype)],
	["number", () => 42],
	["string", () => "Reflection failure"],
	["symbol", () => Symbol("Reflection failure")],
];

const publicationBoundaries = [
	{
		name: "ownPublication",
		inspect: (value: unknown) => ownPublication(value, identity.storageId, limits),
		expected: {
			name: "InputValidationError",
			message: "Unable to validate publication input",
			record: undefined,
		},
		fallback: "Input inspection threw a non-Error value",
	},
	{
		name: "decodePublicationRecord",
		inspect: (value: unknown) => decodePublicationRecord(value, own(input).operation, limits),
		expected: {
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "publication operation",
		},
		fallback: "Record decoding failed",
	},
];

function failureProjection(error: Readonly<Error>) {
	return {
		name: error.name,
		message: error.message,
		record: error instanceof StorageRecordError ? error.record : undefined,
	};
}

describe.each(publicationBoundaries)("$name root reflection failures", ({ inspect, expected, fallback }) => {
	it.each(nativeFailures)("retains the immediate %s cause", (_name, makeOriginal) => {
		const original = makeOriginal();
		const error = captureFailure(() => inspect(throwingRoot(original)));
		expect({ ...failureProjection(error), nativeCause: Error.isError(error.cause) }).toStrictEqual({
			...expected,
			nativeCause: true,
		});
		expect(Object.is(error.cause, original)).toBe(true);
	});

	it.each(arbitraryFailures)("retains the nested original %s", (_name, makeOriginal) => {
		const original = makeOriginal();
		const error = captureFailure(() => inspect(throwingRoot(original)));
		const cause = nativeError(error.cause);
		expect({
			...failureProjection(error),
			cause: failureProjection(cause),
		}).toStrictEqual({
			...expected,
			cause: { name: "Error", message: fallback, record: undefined },
		});
		expect(Object.is(cause.cause, original)).toBe(true);
	});

	it.each([
		["object", () => ({})],
		["native typed error", () => new InputValidationError("Proxied typed error")],
	] as const)("wraps a proxy around %s without inspecting its prototype", (_name, makeTarget) => {
		let prototypeInspections = 0;
		const original = new Proxy(makeTarget(), {
			getPrototypeOf() {
				prototypeInspections += 1;
				return InputValidationError.prototype;
			},
		});
		const error = captureFailure(() => inspect(throwingRoot(original)));
		const cause = nativeError(error.cause);
		expect({
			...failureProjection(error),
			cause: failureProjection(cause),
			prototypeInspections,
		}).toStrictEqual({
			...expected,
			cause: { name: "Error", message: fallback, record: undefined },
			prototypeInspections: 0,
		});
		expect(Object.is(cause.cause, original)).toBe(true);
	});
});

function typedFailureProjection(error: Readonly<Error>) {
	return {
		name: error.name,
		message: error.message,
		...(error instanceof InputValidationError ? { cause: error.cause } : {}),
		...(error instanceof InputLimitError ? { limit: error.limit, maximum: error.maximum, actual: error.actual } : {}),
		...(error instanceof PublicationConflictError ? { kind: error.kind } : {}),
	};
}

describe("ownPublication typed reflection failures", () => {
	it.each([
		{
			error: new InputValidationError("Invalid reflected input", { cause: "original detail" }),
			expected: { name: "InputValidationError", message: "Invalid reflected input", cause: "original detail" },
		},
		{
			error: new InputLimitError("files", 3, 4),
			expected: {
				name: "InputLimitError",
				message: "Input exceeds the files limit.",
				limit: "files",
				maximum: 3,
				actual: 4,
			},
		},
		{
			error: new PublicationConflictError("generation"),
			expected: {
				name: "PublicationConflictError",
				message: "Publication conflicts with the admitted operation, head or binding generation",
				kind: "generation",
			},
		},
	])("passes through $expected.name with metadata", ({ error: original, expected }) => {
		const error = captureFailure(() => ownPublication(throwingRoot(original), identity.storageId, limits));
		expect(Object.is(error, original)).toBe(true);
		expect(typedFailureProjection(error)).toStrictEqual(expected);
	});
});

describe("decodePublicationRecord typed reflection failures", () => {
	it.each(["version info", "publication operation"])("wraps an inner %s error with publication context", (record) => {
		const cause = new Error("Stored detail");
		const original = new StorageRecordError(record, cause);
		const error = captureFailure(() => decodePublicationRecord(throwingRoot(original), own(input).operation, limits));
		expect(failureProjection(error)).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "publication operation",
		});
		expect(Object.is(error, original)).toBe(false);
		expect(Object.is(error.cause, original)).toBe(true);
		expect(Object.is(original.cause, cause)).toBe(true);
	});

	it("retains publication context around a nested version decoder error", () => {
		const owned = own(input);
		const original = new StorageRecordError("version info", new Error("Stored version detail"));
		const error = captureFailure(() =>
			decodePublicationRecord(
				{
					schemaVersion: 1,
					kind: "publish",
					operation: owned.operation,
					origin: owned.origin,
					binding,
					requestDigest: owned.requestDigest,
					state: "reserved",
					result: { version: throwingRoot(original), successorBinding: binding },
				},
				owned.operation,
				limits,
			),
		);
		expect(failureProjection(error)).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "publication operation",
		});
		expect(Object.is(error.cause, original)).toBe(true);
	});
});
