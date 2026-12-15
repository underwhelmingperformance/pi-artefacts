import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { ReferenceLimitError } from "../../src/domain/retained-reference.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { inspectPins, replacePins } from "./active-use-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

describe("active-use revisions", () => {
	it("acquires and releases a pin beyond 4096 simultaneous uses without pruning earlier pins", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const first = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref))));
			const records = Array.from({ length: 4096 }, () => ({ ...first.record, id: randomUUID() }));
			replacePins(root, records);
			await root.run((scope) =>
				uses.fenced(scope, async (fence) => {
					const pin = uses.prepare(version.ref);
					const receipt = await fence.acquire(pin);
					const identity = { schemaVersion: 1, storageId: root.identity.storageId };
					await expect(fence.inspect(4095, 2)).resolves.toStrictEqual({
						...identity,
						revision: 4097,
						records: [records.at(-1), receipt.record],
					});
					await expect(fence.acquire(pin)).resolves.toStrictEqual(receipt);
					await expect(fence.release(pin)).resolves.toStrictEqual({ revision: 4098 });
					using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"), { readOnly: true });
					expect(
						database
							.prepare("SELECT record FROM active_use ORDER BY revision")
							.all()
							.map((row) => row["record"]),
					).toStrictEqual(records.map((record) => JSON.stringify(record)));
				}),
			);
		});
	});

	it("rejects changed pin evidence on replay, release and deletion checks", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const pin = uses.prepare(version.ref);
			await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)));
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			database.exec(`CREATE TEMP TABLE damaged AS SELECT revision, record FROM active_use;
				DELETE FROM active_use;
				INSERT INTO active_use(revision, record, checksum) SELECT revision, record, 'changed' FROM damaged`);
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.release(pin)))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			await expect(
				root.run((scope) => uses.fenced(scope, (fence) => fence.assertUnpinned(version.ref))),
			).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it("rolls back every removal and the revision if reaping fails partway through a page", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			await root.run((scope) =>
				uses.fenced(scope, async (fence) => {
					await fence.acquire(uses.prepare(version.ref));
					await fence.acquire(uses.prepare(version.ref));
				}),
			);
			await root.close();
			const before = inspectPins(root);
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			database.exec(`CREATE TRIGGER fail_second BEFORE DELETE ON active_use WHEN old.revision = 2
				BEGIN SELECT RAISE(ABORT, 'Cannot remove second pin'); END`);
			const restarted = await StoreRoot.open(root.path);
			try {
				await expect(
					restarted.run((scope) => new ActiveUses(restarted).fenced(scope, (fence) => fence.reap())),
				).rejects.toBeInstanceOf(StorageIoError);
				expect(inspectPins(restarted)).toStrictEqual(before);
			} finally {
				await restarted.close();
			}
		});
	});

	it("checks safe revisions before acquisition, release and reaping but permits exact replay", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const pin = uses.prepare(version.ref);
			const receipt = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)));
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			database.prepare("UPDATE store SET pin_revision = ?").run(Number.MAX_SAFE_INTEGER);
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)))).resolves.toStrictEqual({
				...receipt,
				revision: Number.MAX_SAFE_INTEGER,
			});
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.release(pin)))).rejects.toStrictEqual(
				new ReferenceLimitError("revision", Number.MAX_SAFE_INTEGER),
			);
			await expect(
				root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref)))),
			).rejects.toStrictEqual(new ReferenceLimitError("revision", Number.MAX_SAFE_INTEGER));
			await root.close();
			const restarted = await StoreRoot.open(root.path);
			try {
				await expect(
					restarted.run((scope) => new ActiveUses(restarted).fenced(scope, (fence) => fence.reap())),
				).rejects.toStrictEqual(new ReferenceLimitError("revision", Number.MAX_SAFE_INTEGER));
				expect(inspectPins(restarted)).toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					records: [receipt.record],
					revision: Number.MAX_SAFE_INTEGER,
				});
			} finally {
				await restarted.close();
			}
		});
	});
});
