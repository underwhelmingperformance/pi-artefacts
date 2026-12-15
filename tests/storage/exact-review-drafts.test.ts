import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { ExactReviewDraftKey } from "../../src/domain/exact-review-draft.ts";
import { REVIEW_RECORD_MAXIMUM_BYTES, ReviewConflictError } from "../../src/domain/review-journal.ts";
import type { ReviewReceipt, SaveReviewDraftInput } from "../../src/domain/review-journal.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import { ExactReviewDrafts } from "../../src/storage/exact-review-drafts.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const key: ExactReviewDraftKey = {
	file: { path: "/sessions/original.jsonl", dev: "1", ino: "2", birthtimeNs: "3" },
	point: { sessionId: "session", leafId: "leaf", ancestryDigest: "a".repeat(64) },
	bindingId: binding.id,
	ref: { artefactId: binding.artefactId, version: 1 },
};
const requireAuthority = () => {};

function mutation() {
	return {
		operationId: newOperationId(),
		expectedRevision: 0,
		expectedBindingGeneration: binding.generation,
		ref: key.ref,
		userComment: "Private draft 🦊",
	};
}

describe("exact private review drafts", () => {
	it("rolls back a failed replacement and keeps the original revision available for retry", async () => {
		await withReferenceStore(async (root) => {
			const store = new ExactReviewDrafts(root);
			const receipts: ReviewReceipt[] = [];
			const save = (input: SaveReviewDraftInput) =>
				root.run((scope) =>
					store.mutate(
						key,
						{ action: "save", input },
						{
							scope,
							requireAuthority,
							committed: (receipt) => {
								receipts.push(receipt);
							},
						},
					),
				);
			const original = mutation();
			const replacement = { ...mutation(), expectedRevision: 1, userComment: "Replacement" };
			await save(original);
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			database.exec(`CREATE TRIGGER interrupt_draft AFTER UPDATE ON exact_review_draft
				BEGIN SELECT RAISE(ABORT, 'Interrupted replacement'); END`);
			await expect(save(replacement)).rejects.toBeInstanceOf(StorageIoError);
			const state = await root.run((scope) => store.read(key, { scope, requireAuthority }));
			database.exec("DROP TRIGGER interrupt_draft");
			await save(replacement);
			expect({ state, receipts }).toStrictEqual({
				state: { status: "saved", revision: 1, userComment: original.userComment },
				receipts: [
					{ operationId: original.operationId, revision: 1 },
					{ operationId: replacement.operationId, revision: 2 },
				],
			});
		});
	});

	it("prevents a replacement from moving a draft to another saved point", async () => {
		await withReferenceStore(async (root) => {
			const store = new ExactReviewDrafts(root);
			const input = mutation();
			await root.run((scope) =>
				store.mutate(key, { action: "save", input }, { scope, requireAuthority, committed: () => {} }),
			);
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			const move = database.prepare("UPDATE exact_review_draft SET record = json_set(record, '$.scope', ?)");
			expect(() => move.run("b".repeat(64))).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR" }));
			await expect(root.run((scope) => store.read(key, { scope, requireAuthority }))).resolves.toStrictEqual({
				status: "saved",
				revision: 1,
				userComment: input.userComment,
			});
		});
	});

	it.each([
		{ damage: "changed text", update: "json_set(record, '$.state.userComment', 'changed')" },
		{ damage: "oversized record", update: `printf('%*s', ${REVIEW_RECORD_MAXIMUM_BYTES}, '') || record` },
	])("rejects a draft with $damage on read and before a replacement", async ({ update }) => {
		await withReferenceStore(async (root) => {
			const store = new ExactReviewDrafts(root);
			const save = (expectedRevision: number) =>
				root.run((scope) =>
					store.mutate(
						key,
						{ action: "save", input: { ...mutation(), expectedRevision } },
						{ scope, requireAuthority, committed: () => {} },
					),
				);
			await save(0);
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
			database.exec(`UPDATE exact_review_draft SET record = ${update}`);
			await expect(root.run((scope) => store.read(key, { scope, requireAuthority }))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			await expect(save(1)).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it.each([
		{ phase: "replacement", saveInput: () => ({ ...mutation(), expectedRevision: 1, userComment: "New text" }) },
		{ phase: "replay", saveInput: (original: SaveReviewDraftInput) => original },
	])("cancels a $phase during final approval without issuing a receipt", async ({ saveInput }) => {
		await withReferenceStore(async (root) => {
			const store = new ExactReviewDrafts(root);
			const controller = new AbortController();
			const cancelled = new ReviewConflictError("authority");
			const receipts: ReviewReceipt[] = [];
			const original = mutation();
			await root.run((scope) =>
				store.mutate(key, { action: "save", input: original }, { scope, requireAuthority, committed: () => {} }),
			);
			const request = { action: "save", input: saveInput(original) } as const;
			using reader = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"), { readOnly: true, timeout: 0 });
			const result = root.run(
				(scope) =>
					store.mutate(key, request, {
						scope,
						requireAuthority: () => {
							expect(() => reader.prepare("SELECT count(*) FROM exact_review_draft").get()).toThrow(
								expect.objectContaining({ errcode: 5 }),
							);
							controller.abort(cancelled);
						},
						committed: (receipt) => {
							receipts.push(receipt);
						},
					}),
				controller.signal,
			);
			await expect(result).rejects.toBe(cancelled);
			const state = await root.run((scope) => store.read(key, { scope, requireAuthority }));
			expect({ state, receipts }).toStrictEqual({
				state: { status: "saved", revision: 1, userComment: original.userComment },
				receipts: [],
			});
		});
	});

	it("replays only the latest exact mutation and prevents resurrection after Discard", async () => {
		await withReferenceStore(async (root) => {
			const store = new ExactReviewDrafts(root);
			const save = mutation();
			const discard = {
				operationId: newOperationId(),
				expectedRevision: 1,
				expectedBindingGeneration: binding.generation,
				ref: key.ref,
			};
			const read = () => root.run((scope) => store.read(key, { scope, requireAuthority }));
			const write = (request: Parameters<ExactReviewDrafts["mutate"]>[1]) =>
				root.run((scope) => store.mutate(key, request, { scope, requireAuthority, committed: () => {} }));
			const saveRequest = { action: "save", input: save } as const;
			const saveReceipt = { operationId: save.operationId, revision: 1 };
			const discardRequest = { action: "discard", input: discard } as const;
			const discardReceipt = { operationId: discard.operationId, revision: 2 };

			await expect(read()).resolves.toStrictEqual({ status: "empty", revision: 0 });
			const saved = [await write(saveRequest), await write(saveRequest)];
			const reopened = await read();
			await expect(write({ action: "save", input: { ...save, userComment: "Different" } })).rejects.toMatchObject({
				name: "ReviewConflictError",
				kind: "operation",
			});
			const discarded = [await write(discardRequest), await write(discardRequest)];
			await expect(write(saveRequest)).rejects.toMatchObject({ name: "ReviewConflictError", kind: "revision" });
			using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"), { readOnly: true });
			const records = database
				.prepare("SELECT json_extract(record, '$.state') AS state FROM exact_review_draft")
				.all()
				.map((row) => row["state"]);
			expect({ saved, reopened, discarded, cleared: await read(), records }).toStrictEqual({
				records: [JSON.stringify({ status: "empty", revision: 2 })],
				saved: [saveReceipt, saveReceipt],
				reopened: { status: "saved", revision: 1, userComment: save.userComment },
				discarded: [discardReceipt, discardReceipt],
				cleared: { status: "empty", revision: 2 },
			});
		});
	});

	it.each([
		["different file path", { ...key, file: { ...key.file, path: "/sessions/copy.jsonl" } }],
		["replacement file instance", { ...key, file: { ...key.file, ino: "4" } }],
		["different leaf", { ...key, point: { ...key.point, leafId: "other" } }],
		["different ancestry", { ...key, point: { ...key.point, ancestryDigest: "b".repeat(64) } }],
		["different version", { ...key, ref: { ...key.ref, version: 2 } }],
	] as const)("does not restore private text for a %s", async (_description, other) => {
		await withReferenceStore(async (root) => {
			const store = new ExactReviewDrafts(root);
			const save = mutation();
			await root.run((scope) =>
				store.mutate(key, { action: "save", input: save }, { scope, requireAuthority, committed: () => {} }),
			);
			await expect(root.run((scope) => store.read(other, { scope, requireAuthority }))).resolves.toStrictEqual({
				status: "empty",
				revision: 0,
			});
			await expect(root.run((scope) => store.read(key, { scope, requireAuthority }))).resolves.toStrictEqual({
				status: "saved",
				revision: 1,
				userComment: save.userComment,
			});
		});
	});
});
