import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { REFERENCE_PAGE_SIZE, SqliteReferences } from "../../src/storage/sqlite-references.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import {
	allocateReference,
	pendingReference,
	referenceOperation,
	withReferenceStore,
} from "./retained-reference-fixtures.ts";

async function prepare(root: StoreRoot) {
	const operation = referenceOperation(root);
	await root.run((scope) => allocateReference(root, operation, scope));
	return pendingReference(operation);
}

function retain(root: StoreRoot, input: unknown) {
	return root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.retainPendingPublication(input)));
}

describe("retained reference inspection", () => {
	it("pages references and tombstones independently at the same revision boundary", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const first = await retain(root, request);
			const second = await retain(root, { ...request, id: "second" });
			const claim = await root.run((scope) => allocateReference(root, referenceOperation(root), scope));
			await root.run((scope) =>
				new RetainedReferences(root).run(scope, async (fence) => {
					await fence.tombstoneUnretained(claim.ref);
					const page = await fence.inspect(0, 1);
					const common = {
						schemaVersion: 1,
						storageId: root.identity.storageId,
						revision: 2,
						historyCoverage: "unknown",
					};
					expect(page).toStrictEqual({
						...common,
						records: [first.record],
						tombstones: { revision: 1, refs: [claim.ref] },
						next: 1,
					});
					await expect(fence.inspect(page.next, 1)).resolves.toStrictEqual({
						...common,
						records: [second.record],
						tombstones: { revision: 1, refs: [] },
					});
				}),
			);
		});
	});

	it.each([0, REFERENCE_PAGE_SIZE + 1])("rejects page size %s", async (limit) => {
		await withReferenceStore(async (root) => {
			await expect(
				root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect(0, limit))),
			).rejects.toBeInstanceOf(InputValidationError);
		});
	});

	it("reads and appends beyond 4096 records and 8 MiB", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const first = await retain(root, request);
			const operation = { ...request.operation, sessionId: "s".repeat(1024), consumerId: "c".repeat(1024) };
			{
				using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
				database.exec("BEGIN IMMEDIATE");
				const records = new SqliteReferences(database, root.identity.storageId);
				for (let index = 2; index <= 4096; index += 1) {
					records.retain({ ...first.record, id: String(index), owner: { kind: "operation", operation } });
				}
				database.exec("COMMIT");
			}
			const final = { ...first.record, id: "final" };
			await expect(retain(root, { ...request, id: final.id })).resolves.toStrictEqual({
				revision: 4097,
				record: final,
			});
			await expect(retain(root, request)).resolves.toStrictEqual({ revision: 4097, record: first.record });
			await expect(root.run((scope) => root.publications(scope).reference(final.id))).resolves.toStrictEqual(final);
		});
	});

	it("rejects a damaged row before replay or inspection", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			await retain(root, request);
			{
				using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
				database.exec("UPDATE retained_reference SET checksum = 'changed'");
			}
			await expect(retain(root, request)).rejects.toBeInstanceOf(StorageRecordError);
			await expect(
				root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect())),
			).rejects.toBeInstanceOf(StorageRecordError);
		});
	});
});
