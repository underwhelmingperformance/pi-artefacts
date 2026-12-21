import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import {
	AppDataConflictError,
	appDataPage,
	parseAppDataMutation,
	parseAppDataList,
} from "../../src/domain/app-data.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { decodeStorageIdentity } from "../../src/domain/storage-model.ts";
import { backupDocuments } from "../../src/storage/app-data-backup.ts";
import { SqlitePublications } from "../../src/storage/sqlite-publications.ts";
import { allocation, binding, identity } from "../domain/storage-model-fixtures.ts";

const { artefactId } = allocation.ref;
const incarnation = "00000000-0000-4000-8000-000000000001";

async function collect<Value>(values: AsyncIterable<Value>) {
	const items: Value[] = [];
	for await (const item of values) {
		items.push(item);
	}
	return items;
}

function deny(): never {
	throw new AppDataConflictError("state");
}

function approve() {}

function create(key: string, first = false) {
	const mutation = parseAppDataMutation("create", {
		key,
		value: "x".repeat(2048),
		operationId: newOperationId(),
		...(first ? {} : { incarnation }),
	});
	return { artefactId, authorityScope: "fixture", mutation, newIncarnation: incarnation };
}

function prepareRemoval(store: SqlitePublications, first = create("A", true)) {
	store.mutateAppData(first, approve);
	const mutation = parseAppDataMutation("update", {
		key: "A",
		incarnation,
		revision: 1,
		value: "updated",
		operationId: newOperationId(),
	});
	store.mutateAppData({ ...first, mutation }, approve);
	const operation = { operationId: newOperationId(), authority: "a".repeat(64) };
	const preview = store.appDataPreview(artefactId, operation, false);
	assert.equal(preview.status, "unconfirmed");
	const change = { artefactId, operation, approvedDigest: preview.digest, removedAt: 2 };
	return { change, receipt: preview.receipt };
}

function retire(store: SqlitePublications) {
	const removal = prepareRemoval(store);
	store.removeAppData(removal.change, approve);
	return removal;
}

function recreate(store: SqlitePublications) {
	const removal = retire(store);
	store.mutateAppData({ ...create("B", true), newIncarnation: "00000000-0000-4000-8000-000000000002" }, approve);
	return removal;
}

describe("application documents in SQLite", () => {
	it("reads the same number of rows for live data after deleting earlier keys", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		store.mutateAppData(create("Z", true), approve);

		function list(revision: number) {
			using spies = new DisposableStack();
			const prepare = database.prepare.bind(database);
			let rows = 0;
			const executions: (() => number)[] = [];
			spies.use(vi.spyOn(database, "prepare")).mockImplementation((sql) => {
				const statement = prepare(sql);
				const iterate = statement.iterate.bind(statement);
				spies.use(vi.spyOn(statement, "iterate")).mockImplementation((...args) =>
					iterate(...args).map((row) => {
						rows += 1;
						return row;
					}),
				);
				for (const method of ["get", "iterate", "all"] as const) {
					const spy = spies.use(vi.spyOn(statement, method));
					executions.push(() => spy.mock.calls.length);
				}
				return statement;
			});
			const page = store.appDataRead(artefactId, parseAppDataList({ limit: 1 }));
			expect(store.appDataRead(artefactId, "Z")).toStrictEqual(page);
			expect(store.appDataInspection(artefactId)).toStrictEqual({ incarnation, revision, documentCount: 1 });
			expect(page).toStrictEqual({
				storageId: identity.storageId,
				artefactId,
				incarnation,
				revision,
				documents: [{ key: "Z", revision: 1, value: "x".repeat(2048) }],
			});
			return { rows, queries: executions.reduce((count, calls) => count + calls(), 0) };
		}

		const baseline = list(1);
		for (let index = 0; index < 100; index += 1) {
			const key = `A${index}`;
			const change = create(key);
			const { revision } = store.mutateAppData(change, approve);
			const mutation = parseAppDataMutation("delete", { key, incarnation, revision, operationId: newOperationId() });
			store.mutateAppData({ ...change, mutation }, approve);
		}
		expect(list(201)).toStrictEqual(baseline);
	});

	it("enumerates usage across a full page of artefacts", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const ids = Array.from({ length: 129 }, (_, index) => {
			const id = parseIdentifier("artefact", `artefact_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
			assert.ok(id.ok);
			store.mutateAppData({ ...create("A", true), artefactId: id.value }, approve);
			return id.value;
		});
		const first = store.appDataCandidates("");
		expect(first).toStrictEqual(ids.slice(0, 128));
		const last = first.at(-1);
		assert.ok(last);
		expect(store.appDataCandidates(last)).toStrictEqual(ids.slice(128));
	});

	it("finds only the last checked removal for the requested authority in commit order", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const { change } = recreate(store);
		const { authority } = change.operation;
		const operation = { authority, operationId: newOperationId() };
		const preview = store.appDataPreview(artefactId, operation, false);
		assert.equal(preview.status, "unconfirmed");
		store.removeAppData({ artefactId, operation, approvedDigest: preview.digest, removedAt: 1 }, approve);
		expect({
			latest: store.appDataLastRemoval(artefactId, authority),
			other: store.appDataLastRemoval(artefactId, "b".repeat(64)),
		}).toStrictEqual({ latest: { removedAt: 1, receipt: preview.receipt }, other: undefined });
		database.exec("DROP TRIGGER preserve_app_data_removal");
		database.exec("UPDATE app_data_removal SET record=json_set(record,'$.documentCount',0)");
		expect(() => store.appDataLastRemoval(artefactId, authority)).toThrow(StorageRecordError);
	});

	it("checks the removal count against only the retired incarnation on replay", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const { change, receipt } = recreate(store);
		database.exec("DROP TRIGGER preserve_app_data_commit");
		database.exec("UPDATE app_data_commit SET record=json_remove(record,'$.digest') WHERE key='B'");
		expect(store.removeAppData(change, approve)).toStrictEqual({ status: "replayed", receipt });
		database.exec("DROP TRIGGER preserve_app_data_removal");
		database.exec("UPDATE app_data_removal SET record=json_set(record,'$.documentCount',0)");
		expect(() => store.appDataPreview(artefactId, change.operation, true)).toThrow(StorageRecordError);
		expect(() => store.removeAppData(change, approve)).toThrow(StorageRecordError);
	});

	it("rejects reads, removal retries and recreation when a retired document remains", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const removal = retire(store);
		database
			.prepare("INSERT INTO app_data_document (artefact,incarnation,record) VALUES (?,?,?)")
			.run(artefactId, incarnation, JSON.stringify({ key: "A", revision: 2, value: "retired" }));
		expect(() => store.removeAppData(removal.change, approve)).toThrow(StorageRecordError);
		expect(() => store.appDataInspection(artefactId)).toThrow(StorageRecordError);
		expect(() => store.appDataRead(artefactId, "A")).toThrow(StorageRecordError);
		const change = { ...create("A", true), newIncarnation: "00000000-0000-4000-8000-000000000002" };
		expect(() => store.mutateAppData(change, deny)).toThrow(StorageRecordError);
		expect(store.appDataReceipt(change)).toBeUndefined();
	});

	it.each([
		[
			"missing superseded revision",
			"DROP TRIGGER retain_app_data_commit; DELETE FROM app_data_commit WHERE key='A' AND revision=1",
		],
		[
			"update before creation",
			"DROP TRIGGER preserve_app_data_commit; UPDATE app_data_commit SET record=json_set(record,'$.action','update') WHERE key='A' AND revision=1",
		],
		[
			"duplicate creation",
			"DROP TRIGGER preserve_app_data_commit; UPDATE app_data_commit SET record=json_set(record,'$.action','create') WHERE key='A' AND revision=2",
		],
		[
			"incorrect removal count",
			"DROP TRIGGER preserve_app_data_removal; UPDATE app_data_removal SET record=json_set(record,'$.documentCount',0)",
		],
		["unrecorded retirement", "DROP TRIGGER retain_app_data_removal; DELETE FROM app_data_removal"],
	])("rejects retired history with %s during usage reporting", (_kind, damage) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		recreate(store);
		expect(store.appDataUsage(artefactId)).toBeGreaterThan(0);
		database.exec(damage);
		expect(() => store.appDataUsage(artefactId)).toThrow(StorageRecordError);
	});

	it("requires new removal approval if an earlier receipt changes", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const { change } = prepareRemoval(store);
		const before = store.appDataRead(artefactId, "A");
		database.exec("DROP TRIGGER preserve_app_data_commit");
		database
			.prepare("UPDATE app_data_commit SET record=json_set(record,'$.operation',?) WHERE revision=1")
			.run("a".repeat(64));

		expect(() => store.removeAppData(change, approve)).toThrow(AppDataConflictError);
		expect(store.appDataRead(artefactId, "A")).toStrictEqual(before);
	});

	it("preserves documents when a revision disappears after removal approval", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const { change } = prepareRemoval(store);
		const before = store.appDataRead(artefactId, "A");
		database.exec("DROP TRIGGER retain_app_data_commit; DELETE FROM app_data_commit WHERE revision=1");

		expect(() => store.removeAppData(change, approve)).toThrow(StorageRecordError);
		expect(() => store.appDataPreview(artefactId, change.operation, false)).toThrow(StorageRecordError);
		expect(store.appDataRead(artefactId, "A")).toStrictEqual(before);
	});

	it("rejects reads when a document is newer than the recorded head", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		store.mutateAppData(create("A", true), approve);
		store.mutateAppData(create("B"), approve);
		const first = parseAppDataList({ limit: 1 });
		const page = appDataPage(store.appDataRead(artefactId, first), first);
		assert.ok(page.nextCursor !== undefined);
		const next = parseAppDataList({ limit: 1, cursor: page.nextCursor });
		store.mutateAppData(create("C"), approve);
		database.exec("DROP TRIGGER preserve_app_data_commit; UPDATE app_data_commit SET rowid=4 WHERE id=2");

		expect(() => store.appDataRead(artefactId, "C")).toThrow(StorageRecordError);
		expect(() => store.appDataRead(artefactId, next)).toThrow(StorageRecordError);
		expect(() => store.appDataInspection(artefactId)).toThrow(StorageRecordError);
	});

	it("excludes deleted keys from backups and usage even if their old documents reappear", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const first = create("A", true);
		store.mutateAppData(first, approve);
		database.exec("CREATE TEMP TABLE previous AS SELECT * FROM app_data_document");
		const mutation = parseAppDataMutation("delete", {
			key: "A",
			incarnation,
			revision: 1,
			operationId: newOperationId(),
		});
		store.mutateAppData({ ...first, mutation }, approve);
		database.exec(`
			DROP TRIGGER preserve_app_data_commit;
			UPDATE app_data_commit SET superseded_by=NULL WHERE revision=1;
			INSERT INTO app_data_document(artefact,incarnation,record) SELECT artefact,incarnation,record FROM previous;
		`);

		expect(() => store.appDataUsage(artefactId)).toThrow(StorageRecordError);
		expect(() => store.appDataInspection(artefactId)).toThrow(StorageRecordError);
	});

	it("rejects a document from a retired incarnation even after removal approval", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		recreate(store);
		const operation = { operationId: newOperationId(), authority: "b".repeat(64) };
		const preview = store.appDataPreview(artefactId, operation, false);
		assert.equal(preview.status, "unconfirmed");
		const change = { artefactId, operation, approvedDigest: preview.digest, removedAt: 2 };
		database
			.prepare("INSERT INTO app_data_document (artefact,incarnation,record) VALUES (?,?,?)")
			.run(artefactId, incarnation, JSON.stringify({ key: "A", revision: 2, value: "retired" }));
		const records = () => database.prepare("SELECT * FROM app_data_document ORDER BY key").all();
		const before = records();
		expect(() => store.appDataUsage(artefactId)).toThrow(StorageRecordError);
		expect(() => store.appDataPreview(artefactId, operation, false)).toThrow(StorageRecordError);
		expect(() => store.removeAppData(change, approve)).toThrow(StorageRecordError);
		expect(records()).toStrictEqual(before);
	});

	it("backs up live documents and replays receipts past 256 KiB and 128 keys", async () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const first = create("A", true);

		const original = store.mutateAppData(first, approve);
		for (let index = 1; index <= 130; index += 1) {
			store.mutateAppData(create(`B${index}`), approve);
		}
		expect(store.mutateAppData(first, approve)).toStrictEqual(original);
		expect(store.appDataInspection(artefactId)).toStrictEqual({ incarnation, revision: 131, documentCount: 131 });
		const snapshot = store.appDataBackupHeader(artefactId);
		assert.ok(snapshot);
		const selection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: allocation.ref };
		const header = {
			schemaVersion: 1 as const,
			storageId: identity.storageId,
			operationId: newOperationId(),
			selection,
			...snapshot,
		};
		const documents = backupDocuments(header, (request) => Promise.resolve(store.appDataRead(artefactId, request)));
		await expect(collect(documents)).resolves.toStrictEqual(
			["A", ...Array.from({ length: 130 }, (_, index) => `B${index + 1}`)]
				.map((key, index) => ({ key, revision: index + 1, value: "x".repeat(2048) }))
				.toSorted((left, right) => left.key.localeCompare(right.key)),
		);
	});

	it("checks backup documents as each page is read", async () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		store.mutateAppData(create("A", true), approve);
		store.mutateAppData(create("B"), approve);
		database.exec("DELETE FROM app_data_document WHERE key='B'");
		const snapshot = store.appDataBackupHeader(artefactId);
		assert.ok(snapshot);
		expect(snapshot).toStrictEqual({ incarnation, revision: 2, documentCount: 1 });
		const selection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: allocation.ref };
		const header = {
			schemaVersion: 1 as const,
			storageId: identity.storageId,
			operationId: newOperationId(),
			selection,
			...snapshot,
		};
		const documents = backupDocuments(header, (request) => Promise.resolve(store.appDataRead(artefactId, request)));
		await expect(collect(documents)).rejects.toThrow(StorageRecordError);
	});

	it("refuses to combine pages from different database revisions in a backup", async () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		store.mutateAppData(create("A", true), approve);
		for (let index = 0; index < 16; index += 1) {
			store.mutateAppData(create(`B${index}`), approve);
		}
		const snapshot = store.appDataBackupHeader(artefactId);
		assert.ok(snapshot);
		const selection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: allocation.ref };
		const header = {
			schemaVersion: 1 as const,
			storageId: identity.storageId,
			operationId: newOperationId(),
			selection,
			...snapshot,
		};
		const documents = backupDocuments(header, (request) => Promise.resolve(store.appDataRead(artefactId, request)));
		await documents.next();
		store.mutateAppData(create("C"), approve);
		await expect(collect(documents)).rejects.toStrictEqual(new AppDataConflictError("state"));
	});

	it("keeps scoped receipts after 1,500 updates and retirement", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const initial = create("A", true);
		const original = store.mutateAppData(initial, approve);
		for (let revision = 1; revision <= 1500; revision += 1) {
			const mutation = parseAppDataMutation("update", {
				key: "A",
				incarnation,
				revision,
				value: revision,
				operationId: newOperationId(),
			});
			store.mutateAppData({ ...initial, mutation }, approve);
		}
		const operation = { operationId: newOperationId(), authority: "a".repeat(64) };
		const preview = store.appDataPreview(artefactId, operation, false);
		assert.equal(preview.status, "unconfirmed");
		const removal = { artefactId, operation, approvedDigest: preview.digest, removedAt: 2 };
		const receipt = { operationId: operation.operationId, incarnation, revision: 1501, documentCount: 1 };
		expect(store.removeAppData(removal, approve)).toStrictEqual({ status: "removed", receipt });
		expect(store.removeAppData(removal, approve)).toStrictEqual({ status: "replayed", receipt });
		expect(store.mutateAppData(initial, approve)).toStrictEqual(original);
		expect(store.appDataInspection(artefactId)).toBeUndefined();
	});

	it("rolls back documents and receipts when the final approval fails", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const initial = create("A", true);

		expect(() => store.mutateAppData(initial, deny)).toThrow(AppDataConflictError);
		expect(store.appDataReceipt(initial)).toBeUndefined();
		store.mutateAppData(initial, approve);
		const operation = { operationId: newOperationId(), authority: "a".repeat(64) };
		const preview = store.appDataPreview(artefactId, operation, false);
		assert.equal(preview.status, "unconfirmed");
		expect(() =>
			store.removeAppData({ artefactId, operation, approvedDigest: preview.digest, removedAt: 2 }, deny),
		).toThrow(AppDataConflictError);
		expect(store.appDataPreview(artefactId, operation, false)).toStrictEqual(preview);
	});

	it("rejects incomplete backups and removal previews when another key is still readable", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		store.mutateAppData(create("A", true), approve);
		store.mutateAppData(create("B"), approve);
		const before = store.appDataRead(artefactId, "B");
		database.exec("DELETE FROM app_data_document WHERE key='A'");

		expect(store.appDataRead(artefactId, "B")).toStrictEqual(before);
		expect(() => store.appDataInspection(artefactId)).toThrow(StorageRecordError);
		const operation = { operationId: newOperationId(), authority: "a".repeat(64) };
		expect(() => store.appDataPreview(artefactId, operation, false)).toThrow(StorageRecordError);
		expect(() => store.appDataUsage(artefactId)).toThrow(StorageRecordError);
		expect(() => store.mutateAppData(create("A"), approve)).toThrow(StorageRecordError);
	});

	it.each(["document", "removal"] as const)("includes a stranded %s in the usage scan", (kind) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const seed = {
			document: () => store.mutateAppData(create("A", true), approve),
			removal: () => retire(store),
		};
		seed[kind]();
		database.exec(
			"PRAGMA foreign_keys=OFF; DROP TRIGGER retain_app_data_commit; DELETE FROM app_data_commit; PRAGMA foreign_keys=ON",
		);

		expect(store.appDataCandidates("")).toStrictEqual([artefactId]);
		expect(() => store.appDataUsage(artefactId)).toThrow(StorageRecordError);
	});

	it("rejects an empty artefact ID at the start of the usage scan", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		store.mutateAppData(create("A", true), approve);
		database.exec("INSERT INTO app_data_commit(artefact,record) SELECT '',record FROM app_data_commit");
		expect(() => store.appDataCandidates("")).toThrow(StorageRecordError);
	});

	it.each(["the last write", "superseded", "from an earlier removal"] as const)(
		"refuses to recreate removed data if a missing creation receipt was %s",
		(kind) => {
			using database = new DatabaseSync(":memory:");
			const store = new SqlitePublications(database, decodeStorageIdentity(identity));
			const initial = create("A", true);
			function removeAfterCreation(first: Readonly<ReturnType<typeof create>>) {
				store.mutateAppData(first, approve);
				const operation = { operationId: newOperationId(), authority: "a".repeat(64) };
				const preview = store.appDataPreview(artefactId, operation, false);
				assert.equal(preview.status, "unconfirmed");
				store.removeAppData({ artefactId, operation, approvedDigest: preview.digest, removedAt: 2 }, approve);
			}
			function removeAfterUpdate() {
				store.removeAppData(prepareRemoval(store, initial).change, approve);
			}
			const seed = {
				"the last write": () => {
					removeAfterCreation(initial);
				},
				superseded: removeAfterUpdate,
				"from an earlier removal": () => {
					removeAfterUpdate();
					removeAfterCreation({ ...create("B", true), newIncarnation: "00000000-0000-4000-8000-000000000002" });
				},
			};
			seed[kind]();
			database.exec("PRAGMA foreign_keys=OFF; DROP TRIGGER retain_app_data_commit");
			database.prepare("DELETE FROM app_data_commit WHERE incarnation=? AND revision=1").run(incarnation);
			database.exec("PRAGMA foreign_keys=ON");
			const retry = { ...initial, newIncarnation: "00000000-0000-4000-8000-000000000003" };
			expect(() => store.mutateAppData(retry, approve)).toThrow(StorageRecordError);
		},
	);

	it("rejects a stranded removal when the recreated documents are intact", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		recreate(store);
		const current = store.appDataInspection(artefactId);
		database.exec("PRAGMA foreign_keys=OFF; DROP TRIGGER retain_app_data_commit");
		database.prepare("DELETE FROM app_data_commit WHERE incarnation=?").run(incarnation);
		database.exec("PRAGMA foreign_keys=ON");

		expect(store.appDataInspection(artefactId)).toStrictEqual(current);
		expect(() => store.appDataUsage(artefactId)).toThrow(StorageRecordError);
	});

	it("checks a document's own receipt when another key has a newer revision", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const first = create("A", true);
		store.mutateAppData(first, approve);
		store.mutateAppData(create("B"), approve);
		const other = store.appDataRead(artefactId, "B");
		database.exec("DROP TRIGGER preserve_app_data_commit");
		database.exec("UPDATE app_data_commit SET record=json_remove(record,'$.digest') WHERE key='A'");
		const mutation = parseAppDataMutation("update", {
			key: "A",
			incarnation,
			revision: 1,
			value: "updated",
			operationId: newOperationId(),
		});

		expect(store.appDataRead(artefactId, "B")).toStrictEqual(other);
		expect(() => store.appDataRead(artefactId, "A")).toThrow(StorageRecordError);
		expect(() => store.appDataInspection(artefactId)).toThrow(StorageRecordError);
		expect(() => store.mutateAppData({ ...first, mutation }, approve)).toThrow(StorageRecordError);
	});

	it("checks historical receipts when reporting usage", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		store.mutateAppData(create("A", true), approve);
		store.mutateAppData(create("B"), approve);
		database.exec("DROP TRIGGER preserve_app_data_commit");
		database.exec("UPDATE app_data_commit SET record=json_remove(record,'$.digest') WHERE revision=1");
		expect(() => store.appDataUsage(artefactId)).toThrow(StorageRecordError);
	});

	it.each([
		{ kind: "missing", damage: "DELETE FROM app_data_document", change: create("A") },
		{
			kind: "stale",
			damage: "UPDATE app_data_document SET record=json_set(record,'$.revision',1,'$.value','stale')",
			change: {
				...create("A"),
				mutation: parseAppDataMutation("update", {
					key: "A",
					incarnation,
					revision: 1,
					value: "new",
					operationId: newOperationId(),
				}),
			},
		},
	])("rejects a $kind document on reads and writes", ({ damage, change }) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		const first = create("A", true);
		store.mutateAppData(first, approve);
		const mutation = parseAppDataMutation("update", {
			key: "A",
			incarnation,
			revision: 1,
			value: "updated",
			operationId: newOperationId(),
		});
		store.mutateAppData({ ...first, mutation }, approve);
		database.exec(damage);
		expect(() => store.appDataRead(artefactId, "A")).toThrow(StorageRecordError);
		expect(() => store.appDataRead(artefactId, parseAppDataList({ limit: 1 }))).toThrow(StorageRecordError);
		expect(() => store.appDataInspection(artefactId)).toThrow(StorageRecordError);
		expect(() => store.mutateAppData(change, approve)).toThrow(StorageRecordError);
	});

	it.each([
		"UPDATE app_data_commit SET rowid=3",
		"UPDATE app_data_commit SET record=json_set(record,'$.action','update')",
		"UPDATE app_data_removal SET record=json_set(record,'$.documentCount',0)",
		"DELETE FROM app_data_removal",
		"DELETE FROM app_data_commit",
	])("prevents changes to retired receipts (%s)", (sql) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, decodeStorageIdentity(identity));
		store.mutateAppData(create("A", true), approve);
		const operation = { operationId: newOperationId(), authority: "a".repeat(64) };
		const preview = store.appDataPreview(artefactId, operation, false);
		assert.equal(preview.status, "unconfirmed");
		const change = { artefactId, operation, approvedDigest: preview.digest, removedAt: 2 };
		store.removeAppData(change, approve);
		const usage = store.appDataUsage(artefactId);
		expect(() => {
			database.exec(sql);
		}).toThrow(Error);
		expect(store.appDataUsage(artefactId)).toBe(usage);
		expect(store.removeAppData(change, approve)).toStrictEqual({ status: "replayed", receipt: preview.receipt });
	});
});
