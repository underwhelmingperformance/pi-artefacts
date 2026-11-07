import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { ActiveUseRecord } from "../../src/domain/active-use.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ReferenceLimitError } from "../../src/domain/retained-reference.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { ActiveUses, DEFAULT_ACTIVE_USE_LIMITS } from "../../src/storage/active-uses.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

function snapshot(root: StoreRoot, records: readonly ActiveUseRecord[], revision = records.length) {
	return { schemaVersion: 1, storageId: root.identity.storageId, revision, records };
}

function seed(root: StoreRoot, value: unknown): Promise<void> {
	return writeFile(join(root.paths.activeUses, "pins.json"), JSON.stringify(value), { mode: 0o600 });
}

function inspect(root: StoreRoot) {
	return root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
}

function invalidUtf8Cause(bytes: Readonly<Uint8Array>): Error {
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch (error) {
		if (error instanceof Error) {
			return error;
		}
	}
	throw new Error("Expected invalid UTF-8");
}

describe("active-use snapshot limits", () => {
	it("reserves the real final default record slot, replays at capacity and never prunes", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const pin = uses.prepare(version.ref);
			const receipt = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)));
			const records = Array.from({ length: DEFAULT_ACTIVE_USE_LIMITS.records - 1 }, () => ({
				...receipt.record,
				id: randomUUID(),
			}));
			await seed(root, snapshot(root, records));
			const expected = { revision: 4096, record: receipt.record };
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)))).resolves.toStrictEqual(
				expected,
			);
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)))).resolves.toStrictEqual(
				expected,
			);
			const before = await readFile(join(root.paths.activeUses, "pins.json"), "utf8");
			await expect(
				root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref)))),
			).rejects.toStrictEqual(new ReferenceLimitError("records", 4096));
			await expect(readFile(join(root.paths.activeUses, "pins.json"), "utf8")).resolves.toBe(before);
		});
	});

	it("supports a configured count and removes only its exact own identity", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root, { limits: { ...DEFAULT_ACTIVE_USE_LIMITS, records: 2 } });
			const first = uses.prepare(version.ref);
			const second = uses.prepare(version.ref);
			const firstReceipt = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(first)));
			const secondReceipt = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(second)));
			await expect(
				root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(uses.prepare(version.ref)))),
			).rejects.toStrictEqual(new ReferenceLimitError("records", 2));
			await root.run((scope) => uses.fenced(scope, (fence) => fence.release(first)));
			await expect(inspect(root)).resolves.toStrictEqual(snapshot(root, [secondReceipt.record], 3));
			expect(firstReceipt.record.id).not.toBe(secondReceipt.record.id);
		});
	});

	it("measures configured replacement capacity in actual serialised UTF-8 bytes", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const pin = uses.prepare(version.ref);
			const first = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)));
			const next = uses.prepare(version.ref);
			const intended = snapshot(root, [first.record, { ...first.record, id: next.id }], 2);
			const exact = Buffer.byteLength(JSON.stringify(intended), "utf8");
			const small = new ActiveUses(root, { limits: { ...DEFAULT_ACTIVE_USE_LIMITS, snapshotBytes: exact - 1 } });
			await expect(root.run((scope) => small.fenced(scope, (fence) => fence.acquire(next)))).rejects.toStrictEqual(
				new ReferenceLimitError("snapshotBytes", exact - 1),
			);
			const fits = new ActiveUses(root, { limits: { ...DEFAULT_ACTIVE_USE_LIMITS, snapshotBytes: exact } });
			await expect(root.run((scope) => fits.fenced(scope, (fence) => fence.acquire(next)))).resolves.toStrictEqual({
				revision: 2,
				record: intended.records[1],
			});
		});
	});

	it("admits the real 8 MiB read boundary and rejects one extra byte without rewriting", async () => {
		await withReferenceStore(async (root) => {
			const value = snapshot(root, []);
			const json = JSON.stringify(value);
			const path = join(root.paths.activeUses, "pins.json");
			const exact = json.padEnd(DEFAULT_ACTIVE_USE_LIMITS.snapshotBytes, " ");
			await writeFile(path, exact, { mode: 0o600 });
			await expect(inspect(root)).resolves.toStrictEqual(value);
			await writeFile(path, `${exact} `);
			await expect(inspect(root)).rejects.toStrictEqual(
				new StorageRecordError(path, new InputValidationError("Missing or oversized ledger snapshot")),
			);
			await expect(readFile(path, "utf8")).resolves.toBe(`${exact} `);
		});
	});

	it("rejects malformed UTF-8 without replacing its bytes", async () => {
		await withReferenceStore(async (root) => {
			const path = join(root.paths.activeUses, "pins.json");
			const bytes = Buffer.from([0xff]);
			await writeFile(path, bytes, { mode: 0o600 });
			await expect(inspect(root)).rejects.toStrictEqual(new StorageRecordError(path, invalidUtf8Cause(bytes)));
			await expect(readFile(path)).resolves.toStrictEqual(bytes);
		});
	});

	it("checks safe revisions before acquisition, release and reaping but permits exact replay", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const pin = uses.prepare(version.ref);
			const receipt = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)));
			await seed(root, snapshot(root, [receipt.record], Number.MAX_SAFE_INTEGER));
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
				await expect(inspect(restarted)).resolves.toStrictEqual(
					snapshot(restarted, [receipt.record], Number.MAX_SAFE_INTEGER),
				);
			} finally {
				await restarted.close();
			}
		});
	});

	it("requires one atomic temp entry on first write and two simultaneous entries for replacement", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root, { limits: { ...DEFAULT_ACTIVE_USE_LIMITS, namespaceEntries: 1 } });
			const pin = uses.prepare(version.ref);
			const receipt = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)));
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)))).resolves.toStrictEqual(
				receipt,
			);
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.release(pin)))).rejects.toStrictEqual(
				new ReferenceLimitError("namespaceEntries", 1),
			);
			await expect(readdir(root.paths.activeUses)).resolves.toStrictEqual(["pins.json"]);
		});
	});

	it("preserves 63 atomic leftovers and refuses replacement at the real namespace boundary", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const pin = uses.prepare(version.ref);
			await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)));
			const names = Array.from({ length: 63 }, () => `.atomic-${randomUUID()}.tmp`);
			await Promise.all(names.map((name) => writeFile(join(root.paths.activeUses, name), "preserve", { mode: 0o600 })));
			const before = await readFile(join(root.paths.activeUses, "pins.json"), "utf8");
			await expect(root.run((scope) => uses.fenced(scope, (fence) => fence.release(pin)))).rejects.toStrictEqual(
				new ReferenceLimitError("namespaceEntries", 64),
			);
			await expect(readFile(join(root.paths.activeUses, "pins.json"), "utf8")).resolves.toBe(before);
			await expect(readdir(root.paths.activeUses)).resolves.toStrictEqual(["pins.json", ...names].toSorted());
			await writeFile(join(root.paths.activeUses, `.atomic-${randomUUID()}.tmp`), "extra", { mode: 0o600 });
			await expect(inspect(root)).rejects.toStrictEqual(new ManagedEntryLimitError(root.paths.activeUses));
		});
	});

	it("preserves partial and unknown namespaces rather than manufacturing an empty snapshot", async () => {
		await withReferenceStore(async (root) => {
			const temporary = `.atomic-${randomUUID()}.tmp`;
			await writeFile(join(root.paths.activeUses, temporary), "partial", { mode: 0o600 });
			await expect(inspect(root)).rejects.toStrictEqual(
				new StorageRecordError(root.paths.activeUses, new InputValidationError("Partial ledger namespace")),
			);
			await writeFile(join(root.paths.activeUses, "unknown"), "unknown", { mode: 0o600 });
			await expect(inspect(root)).rejects.toStrictEqual(new UnsafeStoreEntryError(root.paths.activeUses));
			await expect(readdir(root.paths.activeUses)).resolves.toStrictEqual([temporary, "unknown"]);
		});
	});
});
