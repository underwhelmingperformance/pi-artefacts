import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ReferenceConflictError } from "../../src/domain/retained-reference.ts";
import type { DurableReference } from "../../src/domain/retained-reference.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { ReferenceProtectionError } from "../../src/storage/reference-protection.ts";
import { REFERENCE_PAGE_SIZE, referenceSchema, SqliteReferences } from "../../src/storage/sqlite-references.ts";
import { allocation, identity, operation } from "../domain/storage-model-fixtures.ts";

function reference(id: string): DurableReference {
	return {
		id,
		owner: { kind: "operation", operation },
		target: {
			kind: "pending-publication",
			ref: allocation.ref,
			libraryBundleId: "a".repeat(64),
			inventoryDigest: "b".repeat(64),
		},
	};
}

function open(database: Readonly<Pick<DatabaseSync, "exec" | "prepare">>) {
	database.exec(referenceSchema);
	database.exec("BEGIN IMMEDIATE");
	return new SqliteReferences(database, identity.storageId);
}

const first = reference("first");
const second = reference("second");
const next = { ...allocation.ref, version: 2 };

describe("retained references in SQLite", () => {
	it("replays the same evidence at the current revision and rejects a conflicting target", () => {
		using database = new DatabaseSync(":memory:");
		const references = open(database);
		expect(references.reference(first.id)).toBeUndefined();
		expect([references.retain(first), references.retain(second), references.retain(first)]).toStrictEqual([
			{ revision: 1, record: first },
			{ revision: 2, record: second },
			{ revision: 2, record: first },
		]);
		expect(() => references.retain({ ...first, target: { ...first.target, ref: next } })).toThrow(
			new ReferenceConflictError(first.id),
		);
		expect(references.reference(first.id)).toStrictEqual(first);
		expect(references.references(0, 2)).toStrictEqual({ revision: 2, records: [first, second] });
	});

	it("rejects operation owners from a different store", () => {
		using database = new DatabaseSync(":memory:");
		const references = open(database);
		const foreign = { ...operation, storageId: "22222222-2222-4222-8222-222222222222" };
		expect(() => references.retain({ ...first, owner: { kind: "operation", operation: foreign } })).toThrow(
			StorageRecordError,
		);
		expect(references.reference(first.id)).toBeUndefined();
	});

	it("leaves the revision unchanged if the authority check fails", () => {
		using database = new DatabaseSync(":memory:");
		const references = open(database);
		const denied = new Error("Session ended");
		function deny() {
			throw denied;
		}
		expect(() => references.retain(first, deny)).toThrow(denied);
		expect(references.references(0, 1)).toStrictEqual({ revision: 0, records: [] });
		expect(references.retain(second)).toStrictEqual({ revision: 1, record: second });
	});

	it("protects the exact version regardless of which operation runs first", () => {
		using database = new DatabaseSync(":memory:");
		const references = open(database);
		references.retain(first);
		expect(references.retained(allocation.ref)).toBe(true);
		expect(references.retained(next)).toBe(false);
		expect(() => references.tombstone(allocation.ref)).toThrow(
			new ReferenceProtectionError("retained", allocation.ref),
		);
		expect(references.tombstone(next)).toStrictEqual({ revision: 1, ref: next });
		expect(() => references.retain({ ...second, target: { ...second.target, ref: next } })).toThrow(
			new ReferenceProtectionError("tombstoned", next),
		);
	});

	it("replays an earlier tombstone at the current revision", () => {
		using database = new DatabaseSync(":memory:");
		const references = open(database);
		expect(references.tombstoned(next)).toBeUndefined();
		references.tombstone(next);
		const another = { ...next, version: 3 };
		references.tombstone(another);
		expect(references.tombstone(next)).toStrictEqual({ revision: 2, ref: next });
		expect(references.tombstoned(next)).toStrictEqual({ revision: 2, ref: next });
		expect(references.tombstones(0, 2)).toStrictEqual({ revision: 2, refs: [next, another] });
	});

	it("pages by revision past the former snapshot capacity", () => {
		using database = new DatabaseSync(":memory:");
		const references = open(database);
		for (let index = 1; index <= 4097; index += 1) {
			references.retain(reference(String(index)));
			references.tombstone({ ...next, version: index + 1 });
		}
		expect(references.references(4095, 1)).toStrictEqual({ revision: 4097, records: [reference("4096")] });
		expect(references.references(4096, 2)).toStrictEqual({ revision: 4097, records: [reference("4097")] });
		expect(references.tombstones(4096, 2)).toStrictEqual({ revision: 4097, refs: [{ ...next, version: 4098 }] });
		expect(references.tombstones(4097, 2)).toStrictEqual({ revision: 4097, refs: [] });
	});

	it.each([
		[-1, 1],
		[1.5, 1],
		[0, 0],
		[0, REFERENCE_PAGE_SIZE + 1],
	])("rejects an invalid page after %s with limit %s", (after, limit) => {
		using database = new DatabaseSync(":memory:");
		const references = open(database);
		expect(() => references.references(after, limit)).toThrow(InputValidationError);
		expect(() => references.tombstones(after, limit)).toThrow(InputValidationError);
	});

	it("checks the stored reference before replay, protection and inspection", () => {
		using database = new DatabaseSync(":memory:");
		const references = open(database);
		references.retain(first);
		database.exec("UPDATE retained_reference SET checksum = 'changed'");
		expect(() => references.retain(first)).toThrow(StorageRecordError);
		expect(() => references.tombstone(allocation.ref)).toThrow(StorageRecordError);
		expect(() => references.references(0, 1)).toThrow(StorageRecordError);
	});

	it("checks the stored tombstone before replay, protection and inspection", () => {
		using database = new DatabaseSync(":memory:");
		const references = open(database);
		references.tombstone(allocation.ref);
		database.exec("UPDATE version_tombstone SET checksum = 'changed'");
		expect(() => references.tombstone(allocation.ref)).toThrow(StorageRecordError);
		expect(() => references.retain(first)).toThrow(StorageRecordError);
		expect(() => references.tombstones(0, 1)).toThrow(StorageRecordError);
	});
});
