import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodeReferenceSnapshot,
	decodeVersionTombstones,
	parseReferenceLimits,
	parseReferenceOwner,
	ReferenceLimitError,
} from "../../src/domain/retained-reference.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { allocation, identity } from "./storage-model-fixtures.ts";

const pending = {
	id: "record",
	owner: { kind: "operation", operation: allocation.operation },
	target: {
		kind: "pending-publication",
		ref: allocation.ref,
		inventoryDigest: "a".repeat(64),
		libraryBundleId: "b".repeat(64),
	},
};
const snapshot = { ...identity, revision: 1, records: [pending] };
const tombstones = { ...identity, revision: 1, refs: [allocation.ref] };
const jsonNull: unknown = JSON.parse("null");
const lastGoodOwners = [
	{
		label: "bound",
		owner: {
			kind: "last-good",
			viewerId: "binding-viewer",
			bindingId: "binding_11111111-1111-4111-8111-111111111111",
			promotionId: "promotion",
		},
	},
	{ label: "unbound", owner: { kind: "last-good", viewerId: "version-viewer", promotionId: "promotion" } },
];

function recordFailure(message: string) {
	return new StorageRecordError("retained references", new InputValidationError(message));
}

function failure(use: () => unknown): unknown {
	try {
		use();
	} catch (error) {
		return error;
	}
	throw new Error("Expected checked decoding to fail");
}

function snapshotFailureProjection(result: unknown, original: unknown) {
	const outer = result instanceof StorageRecordError ? result : undefined;
	const cause = outer?.cause;
	const fallback = cause !== original && cause instanceof InputValidationError ? cause : undefined;
	return {
		name: outer?.name,
		message: outer?.message,
		record: outer?.record,
		causeIsOriginal: cause === original,
		fallback: fallback
			? {
					name: fallback.name,
					message: fallback.message,
					hasCause: Object.hasOwn(fallback, "cause"),
					causeIsOriginal: fallback.cause === original,
				}
			: undefined,
	};
}

const directCause = { causeIsOriginal: true, fallback: undefined };
const nestedCause = {
	causeIsOriginal: false,
	fallback: {
		name: "InputValidationError",
		message: "Invalid reference snapshot",
		hasCause: true,
		causeIsOriginal: true,
	},
};

function oversizedIdentity(field: string) {
	const record = {
		id: "record",
		owner: {
			kind: "last-good",
			viewerId: "viewer",
			bindingId: "binding_11111111-1111-4111-8111-111111111111",
			promotionId: "promotion",
		},
		target: { kind: "published", ref: allocation.ref, libraryBundleId: "b".repeat(64) },
	};
	return field === "id"
		? { ...record, id: "é".repeat(513) }
		: { ...record, owner: { ...record.owner, [field]: "é".repeat(513) } };
}

describe("retained reference checked snapshots", () => {
	it.each([
		{ label: "native Error", expected: directCause, create: () => new Error("native reflection failure") },
		{
			label: "InputValidationError",
			expected: directCause,
			create: () => new InputValidationError("reflection failure"),
		},
		{
			label: "foreign Error",
			expected: directCause,
			create: (): unknown => runInNewContext('new Error("foreign reflection failure")'),
		},
		{
			label: "Error with a poisoned prototype",
			expected: directCause,
			create: () => {
				const error = new Error("original reflection failure");
				Object.setPrototypeOf(
					error,
					new Proxy(
						{},
						{
							getPrototypeOf: () => {
								throw new Error("classification failure");
							},
						},
					),
				);
				return error;
			},
		},
		{
			label: "revoked proxy",
			expected: nestedCause,
			create: () => {
				const { proxy, revoke } = Proxy.revocable({}, {});
				revoke();
				return proxy;
			},
		},
		{ label: "plain object", expected: nestedCause, create: () => ({ reason: "reflection failure" }) },
		{ label: "string", expected: nestedCause, create: () => "reflection failure" },
		{ label: "number", expected: nestedCause, create: () => 42 },
		{ label: "boolean", expected: nestedCause, create: () => false },
		{ label: "bigint", expected: nestedCause, create: () => 42n },
		{ label: "symbol", expected: nestedCause, create: () => Symbol("reflection failure") },
		{ label: "null", expected: nestedCause, create: () => jsonNull },
		{ label: "undefined", expected: nestedCause, create: (): undefined => undefined },
	])("preserves root reflection $label causes in decodeReferenceSnapshot", ({ create, expected }) => {
		const thrown = create();
		const input = new Proxy(
			{},
			{
				getPrototypeOf: () => {
					throw thrown;
				},
			},
		);
		const result = failure(() => decodeReferenceSnapshot(input, identity.storageId, 1));
		expect(snapshotFailureProjection(result, thrown)).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "retained references",
			...expected,
		});
	});

	it("passes a root reflection StorageRecordError through decodeReferenceSnapshot unchanged", () => {
		const cause = new Error("storage reflection failure");
		const thrown = new StorageRecordError("storage identity", cause);
		const input = new Proxy(
			{},
			{
				getPrototypeOf: () => {
					throw thrown;
				},
			},
		);
		const result = failure(() => decodeReferenceSnapshot(input, identity.storageId, 1));
		expect(result).toBe(thrown);
		expect(result).toStrictEqual(new StorageRecordError("storage identity", cause));
		expect({
			name: thrown.name,
			message: thrown.message,
			record: thrown.record,
			causeIsOriginal: thrown.cause === cause,
		}).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "storage identity",
			causeIsOriginal: true,
		});
	});

	it("passes a root reflection ReferenceLimitError through decodeReferenceSnapshot unchanged", () => {
		const thrown = new ReferenceLimitError("snapshotBytes", 128);
		const input = new Proxy(
			{},
			{
				getPrototypeOf: () => {
					throw thrown;
				},
			},
		);
		const result = failure(() => decodeReferenceSnapshot(input, identity.storageId, 1));
		expect(result).toBe(thrown);
		expect(result).toStrictEqual(new ReferenceLimitError("snapshotBytes", 128));
		expect({ name: thrown.name, message: thrown.message, limit: thrown.limit, maximum: thrown.maximum }).toStrictEqual({
			name: "ReferenceLimitError",
			message: "Retained reference capacity is exhausted",
			limit: "snapshotBytes",
			maximum: 128,
		});
	});

	it("decodes complete detached checked snapshots with canonical targets", () => {
		const decoded = decodeReferenceSnapshot(snapshot, identity.storageId, 1);
		expect(decoded).toStrictEqual(snapshot);
		expect(decoded).not.toBe(snapshot);
		expect(decoded.records[0]).not.toBe(pending);
		expect(decodeVersionTombstones(tombstones, identity.storageId, 1)).toStrictEqual(tombstones);
	});

	it.each(lastGoodOwners)("decodes the exact $label last-good owner and durable snapshot", ({ owner }) => {
		const input = {
			...snapshot,
			records: [
				{ id: "last-good", owner, target: { kind: "published", ref: allocation.ref, libraryBundleId: "b".repeat(64) } },
			],
		};
		expect(parseReferenceOwner(owner, identity.storageId)).toStrictEqual(owner);
		expect(decodeReferenceSnapshot(input, identity.storageId, 1)).toStrictEqual(input);
	});

	it.each([undefined, jsonNull, "", "invalid", allocation.ref.artefactId])(
		"rejects an explicitly provided invalid last-good binding %s",
		(bindingId) => {
			const owner = { kind: "last-good", viewerId: "version-viewer", bindingId, promotionId: "promotion" };
			expect(failure(() => parseReferenceOwner(owner, identity.storageId))).toStrictEqual(
				new InputValidationError("Invalid reference owner identifier"),
			);
			const input = { ...snapshot, records: [{ ...pending, owner }] };
			expect(failure(() => decodeReferenceSnapshot(input, identity.storageId, 1))).toStrictEqual(
				recordFailure("Invalid reference owner identifier"),
			);
		},
	);

	it.each(lastGoodOwners)("rejects extra fields on the $label last-good owner", ({ owner }) => {
		expect(failure(() => parseReferenceOwner({ ...owner, extra: true }, identity.storageId))).toStrictEqual(
			new InputValidationError("Unexpected or missing input fields."),
		);
	});

	it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, "1"])("rejects unsafe revision %s", (revision) => {
		expect(failure(() => decodeReferenceSnapshot({ ...snapshot, revision }, identity.storageId, 1))).toStrictEqual(
			recordFailure("Invalid reference snapshot identity or revision"),
		);
	});

	it.each([
		{ field: "storageId", message: "Invalid storage identity" },
		{ field: "schemaVersion", message: "Unsupported storage schema version" },
	])("rejects invalid snapshot $field", ({ field, message }) => {
		expect(
			failure(() => decodeReferenceSnapshot({ ...snapshot, [field]: "invalid" }, identity.storageId, 1)),
		).toStrictEqual(new StorageRecordError("storage identity", new InputValidationError(message)));
	});

	it("rejects duplicated reference identities rather than merging conflicting evidence", () => {
		expect(
			failure(() => decodeReferenceSnapshot({ ...snapshot, records: [pending, pending] }, identity.storageId, 2)),
		).toStrictEqual(recordFailure("Duplicate reference identities"));
	});

	it("rejects duplicated permanent version tombstones", () => {
		expect(
			failure(() =>
				decodeVersionTombstones({ ...tombstones, refs: [allocation.ref, allocation.ref] }, identity.storageId, 2),
			),
		).toStrictEqual(recordFailure("Duplicate version tombstones"));
	});

	it("does not allow a sixth durable active-use kind", () => {
		expect(
			failure(() =>
				decodeReferenceSnapshot(
					{ ...snapshot, records: [{ ...pending, owner: { kind: "active-use", operation: allocation.operation } }] },
					identity.storageId,
					1,
				),
			),
		).toStrictEqual(recordFailure("Invalid reference owner evidence"));
	});

	it("does not accept pending protection with a non-operation owner", () => {
		expect(
			failure(() =>
				decodeReferenceSnapshot(
					{
						...snapshot,
						records: [
							{
								...pending,
								owner: {
									kind: "last-good",
									viewerId: "viewer",
									bindingId: "binding_11111111-1111-4111-8111-111111111111",
									promotionId: "promotion",
								},
							},
						],
					},
					identity.storageId,
					1,
				),
			),
		).toStrictEqual(recordFailure("Invalid retained target evidence"));
	});

	it.each(["id", "viewerId", "promotionId"])("bounds %s owner evidence in UTF-8 bytes", (field) => {
		expect(
			failure(() =>
				decodeReferenceSnapshot({ ...snapshot, records: [oversizedIdentity(field)] }, identity.storageId, 1),
			),
		).toStrictEqual(recordFailure("Expected bounded reference identity"));
	});

	it("enforces record-count limits on both checked snapshots", () => {
		expect(failure(() => decodeReferenceSnapshot(snapshot, identity.storageId, 0))).toStrictEqual(
			new ReferenceLimitError("records", 0),
		);
		expect(failure(() => decodeVersionTombstones(tombstones, identity.storageId, 0))).toStrictEqual(
			new ReferenceLimitError("records", 0),
		);
	});

	it.each([0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects unsafe configurable limits %s", (records) => {
		expect(failure(() => parseReferenceLimits({ records, snapshotBytes: 100, namespaceEntries: 2 }))).toStrictEqual(
			new InputValidationError("Reference limits must be positive safe integers"),
		);
	});
});
