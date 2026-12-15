import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodeDurableReference,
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

function referenceFailureProjection(result: unknown, original: unknown) {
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
		message: "Invalid retained reference",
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

describe("retained reference decoding", () => {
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
	])("preserves root reflection $label causes in decodeDurableReference", ({ create, expected }) => {
		const thrown = create();
		const input = new Proxy(
			{},
			{
				getPrototypeOf: () => {
					throw thrown;
				},
			},
		);
		const result = failure(() => decodeDurableReference(input, identity.storageId));
		expect(referenceFailureProjection(result, thrown)).toStrictEqual({
			name: "StorageRecordError",
			message: "Invalid or incompatible storage record",
			record: "retained references",
			...expected,
		});
	});

	it("passes a root reflection StorageRecordError through decodeDurableReference unchanged", () => {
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
		const result = failure(() => decodeDurableReference(input, identity.storageId));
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

	it("passes a root reflection ReferenceLimitError through decodeDurableReference unchanged", () => {
		const thrown = new ReferenceLimitError("snapshotBytes", 128);
		const input = new Proxy(
			{},
			{
				getPrototypeOf: () => {
					throw thrown;
				},
			},
		);
		const result = failure(() => decodeDurableReference(input, identity.storageId));
		expect(result).toBe(thrown);
		expect(result).toStrictEqual(new ReferenceLimitError("snapshotBytes", 128));
		expect({ name: thrown.name, message: thrown.message, limit: thrown.limit, maximum: thrown.maximum }).toStrictEqual({
			name: "ReferenceLimitError",
			message: "Retained reference capacity is exhausted",
			limit: "snapshotBytes",
			maximum: 128,
		});
	});

	it("decodes a detached reference with a canonical target", () => {
		const decoded = decodeDurableReference(pending, identity.storageId);
		expect(decoded).toStrictEqual(pending);
		expect(decoded).not.toBe(pending);
		expect(decoded.target.ref).not.toBe(pending.target.ref);
	});

	it.each(lastGoodOwners)("decodes the exact $label last-good owner and durable reference", ({ owner }) => {
		const input = {
			id: "last-good",
			owner,
			target: { kind: "published", ref: allocation.ref, libraryBundleId: "b".repeat(64) },
		};
		expect(parseReferenceOwner(owner, identity.storageId)).toStrictEqual(owner);
		expect(decodeDurableReference(input, identity.storageId)).toStrictEqual(input);
	});

	it.each([undefined, jsonNull, "", "invalid", allocation.ref.artefactId])(
		"rejects an explicitly provided invalid last-good binding %s",
		(bindingId) => {
			const owner = { kind: "last-good", viewerId: "version-viewer", bindingId, promotionId: "promotion" };
			expect(failure(() => parseReferenceOwner(owner, identity.storageId))).toStrictEqual(
				new InputValidationError("Invalid reference owner identifier"),
			);
			const input = { ...pending, owner };
			expect(failure(() => decodeDurableReference(input, identity.storageId))).toStrictEqual(
				recordFailure("Invalid reference owner identifier"),
			);
		},
	);

	it.each(lastGoodOwners)("rejects extra fields on the $label last-good owner", ({ owner }) => {
		expect(failure(() => parseReferenceOwner({ ...owner, extra: true }, identity.storageId))).toStrictEqual(
			new InputValidationError("Unexpected or missing input fields."),
		);
	});

	it("rejects active-use pins as durable owners", () => {
		const owner = { kind: "active-use", operation: allocation.operation };
		expect(failure(() => decodeDurableReference({ ...pending, owner }, identity.storageId))).toStrictEqual(
			recordFailure("Invalid reference owner evidence"),
		);
	});

	it("does not accept pending protection with a non-operation owner", () => {
		const owner = { kind: "last-good", viewerId: "viewer", promotionId: "promotion" };
		expect(failure(() => decodeDurableReference({ ...pending, owner }, identity.storageId))).toStrictEqual(
			recordFailure("Invalid retained target evidence"),
		);
	});

	it.each(["id", "viewerId", "promotionId"])("bounds %s owner evidence in UTF-8 bytes", (field) => {
		expect(failure(() => decodeDurableReference(oversizedIdentity(field), identity.storageId))).toStrictEqual(
			recordFailure("Expected bounded reference identity"),
		);
	});

	it.each([0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects unsafe configurable limits %s", (records) => {
		expect(failure(() => parseReferenceLimits({ records, snapshotBytes: 100, namespaceEntries: 2 }))).toStrictEqual(
			new InputValidationError("Reference limits must be positive safe integers"),
		);
	});
});
