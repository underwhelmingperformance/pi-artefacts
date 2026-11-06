import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import {
	decodeAllocationClaim,
	decodeArtefactManifest,
	decodeStorageIdentity,
	operationKeyDigest,
	parseOperationKey,
} from "../../src/domain/storage-model.ts";
import { allocation, emptyManifest, identity, operation, publishedManifest } from "./storage-model-fixtures.ts";

function recordFailure(decode: () => unknown): StorageRecordError {
	try {
		decode();
	} catch (error) {
		if (error instanceof StorageRecordError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected invalid storage record");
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
	const error = new Error("Original inspection failure");
	Object.setPrototypeOf(error, reflectionFailure(Symbol("Classification failure")));
	return error;
}

describe("storage disk models", () => {
	it("rejects persisted Markdown manifests", () => {
		const manifest = publishedManifest();
		expect(() => decodeArtefactManifest({ ...manifest, format: "markdown" }, identity.storageId, manifest.id)).toThrow(
			StorageRecordError,
		);
	});

	it("rejects persisted Markdown draft entry snapshots", () => {
		const manifest = publishedManifest();
		const [publication] = manifest.publications;
		const draft = {
			id: "draft_11111111-1111-4111-8111-111111111111",
			directory: "/local/draft",
			entryFile: "index.html",
		};
		const withDraft = {
			...manifest,
			publications: [{ ...publication, binding: { ...publication.binding, draft } }],
		};
		expect(decodeArtefactManifest(withDraft, identity.storageId, manifest.id)).toStrictEqual(withDraft);
		const error = recordFailure(() =>
			decodeArtefactManifest(
				{
					...manifest,
					publications: [
						{ ...publication, binding: { ...publication.binding, draft: { ...draft, entryFile: "index.md" } } },
					],
				},
				identity.storageId,
				manifest.id,
			),
		);
		expect(error).toBeInstanceOf(StorageRecordError);
		expect(error.cause).toBeInstanceOf(InputValidationError);
		expect(error.cause).toStrictEqual(new InputValidationError("Invalid draft snapshot"));
	});

	it("decodes detached identity, allocation and manifest snapshots", () => {
		expect(decodeStorageIdentity(identity)).toStrictEqual(identity);
		expect(decodeAllocationClaim(allocation, operation.storageId, allocation.ref)).toStrictEqual(allocation);
		const manifest = publishedManifest();
		expect(decodeArtefactManifest(manifest, identity.storageId, manifest.id)).toStrictEqual(manifest);
		const snapshot = decodeArtefactManifest(manifest, identity.storageId, manifest.id);
		manifest.versions[0]?.files.push({ path: "later", mediaType: "text/plain", bytes: 0, sha256: "a".repeat(64) });
		expect(snapshot).toStrictEqual(publishedManifest());
	});

	it.each([
		{ ...identity, schemaVersion: 2 },
		{ ...identity, storageId: "../escape" },
		{ ...identity, extra: true },
		JSON.parse("null"),
	])("rejects incompatible storage identity %#", (record) => {
		expect(() => decodeStorageIdentity(record)).toThrow(StorageRecordError);
	});

	it("preserves parsing errors as typed causes", () => {
		const error = recordFailure(() => decodeStorageIdentity("not a record"));
		expect(error).toBeInstanceOf(StorageRecordError);
		expect(error.cause).toBeInstanceOf(Error);
	});

	it.each([
		{ label: "native Error", create: () => new Error("Original inspection failure") },
		{
			label: "foreign Error",
			create: () => {
				const error: unknown = runInNewContext('new Error("Original inspection failure")');
				return error;
			},
		},
		{ label: "native Error with a throwing prototype chain", create: poisonedPrototypeError },
	])("retains a $label as the direct inspection cause", ({ create }) => {
		const thrown = create();
		const error = recordFailure(() => decodeStorageIdentity(reflectionFailure(thrown)));
		expect({ name: error.name, message: error.message, record: error.record }).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "storage identity",
		});
		expect(error.cause).toBe(thrown);
	});

	it.each([
		{
			label: "revoked proxy",
			create: () => {
				const { proxy, revoke } = Proxy.revocable({}, {});
				revoke();
				return proxy;
			},
		},
		{ label: "throwing prototype proxy", create: () => reflectionFailure("Classification failure") },
		{ label: "Error prototype imitation", create: () => Object.create(Error.prototype) as unknown },
		{ label: "proxy around an Error", create: () => new Proxy(new Error("Not a native Error"), {}) },
		{ label: "number", create: () => 42 },
		{ label: "string", create: () => "Original inspection failure" },
		{ label: "symbol", create: () => Symbol("Original inspection failure") },
	])("retains a non-Error $label as a nested inspection cause", ({ create }) => {
		const thrown = create();
		const error = recordFailure(() => decodeStorageIdentity(reflectionFailure(thrown)));
		expect(error.cause).toBeInstanceOf(Error);
		expect({
			name: error.name,
			message: error.message,
			record: error.record,
			cause: { name: error.cause.name, message: error.cause.message },
		}).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "storage identity",
			cause: { name: "Error", message: "Record inspection failed" },
		});
		expect(error.cause.cause).toBe(thrown);
	});

	it("passes through an existing storage record error unchanged", () => {
		const cause = new InputValidationError("Invalid operation scope");
		const original = new StorageRecordError("operation key", cause);
		const error = recordFailure(() => decodeStorageIdentity(reflectionFailure(original)));
		expect(error).toBe(original);
		expect({
			name: error.name,
			message: error.message,
			record: error.record,
			cause: { name: error.cause.name, message: error.cause.message },
		}).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "operation key",
			cause: { name: "InputValidationError", message: "Invalid operation scope" },
		});
		expect(error.cause).toBe(cause);
	});

	it.each([new InputValidationError("Invalid reflected input"), new InputLimitError("files", 1, 2)])(
		"retains a known typed input error as the direct cause %#",
		(original) => {
			const error = recordFailure(() => decodeStorageIdentity(reflectionFailure(original)));
			expect({ name: error.name, message: error.message, record: error.record }).toStrictEqual({
				name: "StorageRecordError",
				message: "Invalid or incompatible storage record",
				record: "storage identity",
			});
			expect(error.cause).toBe(original);
		},
	);

	it.each([
		{ ...allocation, schemaVersion: 0 },
		{ ...allocation, operation: { ...operation, storageId: "22222222-2222-4222-8222-222222222222" } },
		{ ...allocation, ref: { ...allocation.ref, version: 0 } },
		{ ...allocation, ref: { ...allocation.ref, version: Number.MAX_SAFE_INTEGER + 1 } },
	])("rejects unsafe allocation records %#", (record) => {
		expect(() => decodeAllocationClaim(record, identity.storageId, allocation.ref)).toThrow(StorageRecordError);
	});

	it.each([
		{ ...emptyManifest, revision: Number.POSITIVE_INFINITY },
		{ ...emptyManifest, head: allocation.ref },
		{ ...emptyManifest, storageId: "22222222-2222-4222-8222-222222222222" },
		{ ...emptyManifest, format: "svg" },
		{ ...emptyManifest, versions: [publishedManifest().versions[0]], publications: [] },
	])("rejects corrupt or cross-scope manifests %#", (record) => {
		expect(() => decodeArtefactManifest(record, identity.storageId, emptyManifest.id)).toThrow(StorageRecordError);
	});

	it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5])("rejects invalid file sizes %s", (bytes) => {
		const manifest = publishedManifest();
		const [version] = manifest.versions;
		const [file] = version.files;
		file.bytes = bytes;
		expect(() => decodeArtefactManifest(manifest, identity.storageId, manifest.id)).toThrow(StorageRecordError);
	});

	it("accepts exact inventory/byte limits and rejects limit plus one", () => {
		const manifest = publishedManifest();
		expect(
			decodeArtefactManifest(manifest, identity.storageId, manifest.id, { files: 1, versionBytes: 10, versions: 1 }),
		).toStrictEqual(manifest);
		expect(() =>
			decodeArtefactManifest(manifest, identity.storageId, manifest.id, { files: 1, versionBytes: 9, versions: 1 }),
		).toThrow(StorageRecordError);
		const exact = { ...operation, sessionId: "a".repeat(1024) };
		expect(parseOperationKey(exact)).toStrictEqual(exact);
		expect(() => parseOperationKey({ ...exact, sessionId: `${exact.sessionId}a` })).toThrow(StorageRecordError);
	});

	it("preserves case and Unicode spelling and rejects only exact logical conflicts", () => {
		const manifest = publishedManifest();
		const [version] = manifest.versions;
		const [file] = version.files;
		version.files.push({ ...file, path: "INDEX.html" }, { ...file, path: "é.html" }, { ...file, path: "e\u0301.html" });
		expect(decodeArtefactManifest(manifest, identity.storageId, manifest.id)).toStrictEqual(manifest);
		version.files.push({ ...file });
		expect(() => decodeArtefactManifest(manifest, identity.storageId, manifest.id)).toThrow(StorageRecordError);
	});

	it("bounds inventories and rejects exact file/ancestor conflicts without folding names", () => {
		const manifest = publishedManifest();
		const [version] = manifest.versions;
		version.files.push({ path: "INDEX.html", mediaType: "text/html", bytes: 0, sha256: "a".repeat(64) });
		expect(decodeArtefactManifest(manifest, identity.storageId, manifest.id)).toStrictEqual(manifest);
		expect(() =>
			decodeArtefactManifest(manifest, identity.storageId, manifest.id, { files: 1, versionBytes: 100, versions: 20 }),
		).toThrow(StorageRecordError);
		version.files.push({ path: "index.html/child", mediaType: "text/plain", bytes: 0, sha256: "a".repeat(64) });
		expect(() => decodeArtefactManifest(manifest, identity.storageId, manifest.id)).toThrow(StorageRecordError);
	});

	it("retains all publication evidence across newer heads and detaches nested receipt data", () => {
		const manifest = publishedManifest();
		const [first] = manifest.versions;
		const [publication] = manifest.publications;
		const second = { ...first, ref: { ...first.ref, version: 3 }, title: "Later" };
		const newer = {
			...manifest,
			title: "Later",
			head: second.ref,
			versions: [first, second],
			publications: [
				publication,
				{
					...publication,
					operation: { ...operation, consumerId: "other" },
					ref: second.ref,
					binding: { ...publication.binding, selectedVersion: second.ref },
				},
			],
		};
		expect(decodeArtefactManifest(newer, identity.storageId, newer.id)).toStrictEqual(newer);
	});

	it.each([
		{ ...publishedManifest().versions[0], files: [] },
		{
			...publishedManifest().versions[0],
			ref: { ...allocation.ref, artefactId: "binding_11111111-1111-4111-8111-111111111111" },
		},
		{ ...publishedManifest().versions[0], sha256: "not a digest" },
		{ ...publishedManifest().versions[0], createdAt: "2026-02-30T00:00:00.000Z" },
		{
			...publishedManifest().versions[0],
			files: [{ path: "../escape", mediaType: "text/html", bytes: 0, sha256: "a".repeat(64) }],
		},
		{
			...publishedManifest().versions[0],
			files: [{ path: "./index.html", mediaType: "text/html", bytes: 0, sha256: "a".repeat(64) }],
		},
	])("rejects invalid immutable version metadata %#", (version) => {
		const manifest = { ...publishedManifest(), versions: [version] };
		expect(() => decodeArtefactManifest(manifest, identity.storageId, manifest.id)).toThrow(StorageRecordError);
	});

	it("rejects duplicated versions, operations and inconsistent receipt references", () => {
		const manifest = publishedManifest();
		const [version] = manifest.versions;
		const [evidence] = manifest.publications;
		expect(() =>
			decodeArtefactManifest({ ...manifest, versions: [version, version] }, identity.storageId, manifest.id),
		).toThrow(StorageRecordError);
		expect(() =>
			decodeArtefactManifest({ ...manifest, publications: [evidence, evidence] }, identity.storageId, manifest.id),
		).toThrow(StorageRecordError);
		expect(() =>
			decodeArtefactManifest(
				{
					...manifest,
					publications: [
						{ ...evidence, binding: { ...evidence.binding, selectedVersion: { ...version.ref, version: 2 } } },
					],
				},
				identity.storageId,
				manifest.id,
			),
		).toThrow(StorageRecordError);
	});

	it("validates and detaches the complete receipt evidence needed for publication recovery", () => {
		const manifest = publishedManifest();
		const [evidence] = manifest.publications;
		const publication = {
			...evidence,
			binding: {
				...evidence.binding,
				feedback: { ...evidence.binding.feedback, kind: "consumer", consumerId: "owner" },
				draft: {
					id: "draft_11111111-1111-4111-8111-111111111111",
					directory: "/draft",
					entryFile: "index.html",
					sourceVersion: { ...allocation.ref },
				},
			},
			registry: { status: "recorded", recordId: "entry", persistence: "session-managed" },
		};
		const record = { ...manifest, publications: [publication] };
		const decoded = decodeArtefactManifest(record, identity.storageId, record.id);
		expect(decoded).toStrictEqual(record);
		publication.binding.draft.sourceVersion.version = 99;
		expect(decoded.publications[0]?.binding.draft?.sourceVersion).toStrictEqual(allocation.ref);
	});

	it.each([
		{ component: "storageId", value: "22222222-2222-4222-8222-222222222222" },
		{ component: "sessionId", value: "other session" },
		{ component: "consumerId", value: "other consumer" },
		{ component: "operationId", value: "operation_22222222-2222-4222-8222-222222222222" },
	])("separates the $component operation scope component", ({ component, value }) => {
		const changed = { ...operation, [component]: value };
		expect(operationKeyDigest(changed)).not.toBe(operationKeyDigest(operation));
	});

	it("encodes scoped operation tuples without delimiter ambiguity and validates all scope fields", () => {
		const left = { ...operation, sessionId: "a/b", consumerId: "c" };
		const right = { ...operation, sessionId: "a", consumerId: "b/c" };
		expect(parseOperationKey(left)).toStrictEqual(left);
		expect(operationKeyDigest(left)).not.toBe(operationKeyDigest(right));
		expect(operationKeyDigest(left)).toBe(operationKeyDigest({ ...left }));
		for (const invalid of ["", "\u0000", "\uD800"]) {
			expect(() => parseOperationKey({ ...operation, sessionId: invalid })).toThrow(StorageRecordError);
		}
		expect(() => parseOperationKey({ ...operation, operationId: "../escape" })).toThrow(StorageRecordError);
	});
});
