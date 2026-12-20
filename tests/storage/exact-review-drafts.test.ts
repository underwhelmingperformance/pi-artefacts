import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { exactReviewMutation } from "../../src/domain/exact-review-draft.ts";
import type { DraftTarget, ExactReviewDraftKey } from "../../src/domain/exact-review-draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { REVIEW_RECORD_MAXIMUM_BYTES, ReviewConflictError, reviewDigest } from "../../src/domain/review-journal.ts";
import type { ReviewReceipt, SaveReviewDraftInput } from "../../src/domain/review-journal.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import { ExactReviewDrafts } from "../../src/storage/exact-review-drafts.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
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

const quote = { kind: "quote", start: 3, end: 5, digest: reviewDigest("🦊") } as const;
const point = { nodeId: "a".repeat(64), position: { x: 0, y: 0.5 } };
const pin = { kind: "pin", point } as const;

describe("exact private review drafts", () => {
	it("offers only the nearest saved ancestor across a long branch until that draft is discarded", async () => {
		await withReferenceStore(async (root) => {
			const store = new ExactReviewDrafts(root);
			const earlier = { ...key, point: { ...key.point, leafId: "earlier" } };
			const parent = { ...key, point: { ...key.point, leafId: "parent" } };
			const gap = Array.from({ length: 1024 }, (_, index) => ({
				leafId: String(index),
				ancestryDigest: reviewDigest(index),
			}));
			const ancestors = [earlier.point, ...gap.slice(0, 512), key.point, parent.point, ...gap.slice(512)];
			const saved = mutation();
			await root.run(async (scope) => {
				const access = { scope, requireAuthority, committed: () => {} };
				await store.mutate(earlier, { action: "save", input: mutation() }, access);
				await store.mutate(key, { action: "save", input: mutation(), target: pin }, access);
				await store.mutate(parent, { action: "save", input: saved, target: quote }, access);
				const current = { ...key, point: { ...key.point, leafId: "current" } };
				const offer = await store.findAncestor(current, ancestors, access);
				const before = await store.read(current, access);
				const input = {
					ref: key.ref,
					operationId: newOperationId(),
					expectedRevision: 1,
					expectedBindingGeneration: binding.generation,
				};
				await store.mutate(parent, { action: "discard", input }, access);
				const after = await store.findAncestor(current, ancestors, access);
				expect({ offer, before, after }).toStrictEqual({
					offer: { status: "saved", revision: 1, userComment: saved.userComment, target: quote },
					before: { status: "empty", revision: 0 },
					after: undefined,
				});
			});
		});
	});

	it("checks authority after searching the entire branch", async () => {
		await withReferenceStore(async (root) => {
			const store = new ExactReviewDrafts(root);
			const authority = new AbortController();
			const denied = new ReviewConflictError("authority");
			function* ancestors() {
				yield key.point;
				authority.abort(denied);
			}
			await root.run(async (scope) => {
				await store.mutate(
					key,
					{ action: "save", input: mutation() },
					{ scope, requireAuthority, committed: () => {} },
				);
				const current = { ...key, point: { ...key.point, leafId: "current" } };
				await expect(
					store.findAncestor(current, ancestors(), {
						scope,
						requireAuthority: () => {
							authority.signal.throwIfAborted();
						},
					}),
				).rejects.toBe(denied);
			});
		});
	});

	it.each([
		{ target: pin, changed: { ...pin, point: { ...point, position: { x: 1, y: 0.5 } } } },
		{ target: quote, changed: { ...quote, digest: reviewDigest("🦉") } },
		{ target: quote, changed: { ...quote, start: 1, end: 3 } },
		{ target: { kind: "document" }, changed: pin },
	] as const)(
		"checks the saved $target.kind target on retry after reopening SQLite (%#)",
		async ({ target, changed }) => {
			await withReferenceStore(async (root) => {
				const input = mutation();
				const save = (store: StoreRoot, destination: DraftTarget) =>
					store.run((scope) =>
						new ExactReviewDrafts(store).mutate(
							key,
							{ action: "save", input, target: destination },
							{ scope, requireAuthority, committed: () => {} },
						),
					);
				const receipt = await save(root, target);
				await root.close();
				const reopened = await StoreRoot.open(root.path);
				try {
					const retry = await save(reopened, target);
					await expect(save(reopened, changed)).rejects.toMatchObject({
						name: "ReviewConflictError",
						kind: "operation",
					});
					const state = await reopened.run((scope) =>
						new ExactReviewDrafts(reopened).read(key, { scope, requireAuthority }),
					);
					expect({ receipt, retry, state }).toStrictEqual({
						receipt: { operationId: input.operationId, revision: 1 },
						retry: { operationId: input.operationId, revision: 1 },
						state: { status: "saved", revision: 1, userComment: input.userComment, target },
					});
				} finally {
					await reopened.close();
				}
			});
		},
	);

	it.each([
		{ kind: "document", point },
		{ kind: "pin", point: { ...point, position: { x: 0, y: 1.1 } } },
		{ kind: "pin", point: { ...point, nodeId: "invalid" } },
		{ ...quote, digest: "B".repeat(64) },
		{ ...quote, digest: "a".repeat(63) },
		{ ...quote, start: -1 },
		{ ...quote, end: quote.start },
		{ ...quote, start: 1.5 },
		{ ...quote, end: Number.MAX_SAFE_INTEGER + 1 },
		{ ...quote, exact: "🦊" },
	])("rejects an invalid $kind draft target (%#)", (target) => {
		expect(() => exactReviewMutation({ action: "save", input: mutation(), target })).toThrow(InputValidationError);
	});

	it("rejects a target on Discard", () => {
		const input = {
			operationId: newOperationId(),
			expectedRevision: 1,
			expectedBindingGeneration: binding.generation,
			ref: key.ref,
		};
		expect(() => exactReviewMutation({ action: "discard", input, target: pin })).toThrow(InputValidationError);
	});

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
				state: { status: "saved", target: { kind: "document" }, revision: 1, userComment: original.userComment },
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
				target: { kind: "document" },
				revision: 1,
				userComment: input.userComment,
			});
		});
	});

	it.each([
		{ damage: "changed target", update: `json_set(record, '$.state.target', json('${JSON.stringify(pin)}'))` },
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
				state: { status: "saved", target: { kind: "document" }, revision: 1, userComment: original.userComment },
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
				reopened: { status: "saved", target: { kind: "document" }, revision: 1, userComment: save.userComment },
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
		["different session", { ...key, point: { ...key.point, sessionId: "other" } }],
		[
			"different binding",
			{ ...key, bindingId: draftIdentifier("binding", "binding_22222222-2222-4222-8222-222222222222") },
		],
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
			const current = { ...other, point: { ...other.point, leafId: "current" } };
			await expect(
				root.run((scope) => store.findAncestor(current, [other.point], { scope, requireAuthority })),
			).resolves.toBeUndefined();
			await expect(root.run((scope) => store.read(key, { scope, requireAuthority }))).resolves.toStrictEqual({
				status: "saved",
				target: { kind: "document" },
				revision: 1,
				userComment: save.userComment,
			});
		});
	});
});
