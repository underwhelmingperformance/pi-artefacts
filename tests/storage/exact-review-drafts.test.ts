import { constants } from "node:fs";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { ExactReviewDraftKey } from "../../src/domain/exact-review-draft.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { ExactReviewDrafts } from "../../src/storage/exact-review-drafts.ts";
import type { ExactReviewDraftWriteIo } from "../../src/storage/exact-review-drafts.ts";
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

function changedStageEvidence() {
	let changed = "";
	const unlinked: string[] = [];
	const io: ExactReviewDraftWriteIo = {
		atomic: {
			...nodeAtomicFileIo,
			open: async (path, flags, mode) => {
				const handle = await nodeAtomicFileIo.open(path, flags, mode);
				return {
					...handle,
					close: async () => {
						await handle.close();
						if (path.endsWith(".tmp") && (flags & (constants.O_WRONLY | constants.O_RDWR)) === constants.O_RDONLY) {
							changed = path;
						}
					},
				};
			},
			unlink: async (path) => {
				unlinked.push(path);
				await nodeAtomicFileIo.unlink(path);
			},
		},
		rename: nodeAtomicMetadataIo.rename,
		stat: (path) => {
			const stat = nodeAtomicMetadataIo.lstat(path, { bigint: true });
			return {
				dev: stat.dev,
				ino: path === changed ? stat.ino + 1n : stat.ino,
				mode: stat.mode,
				nlink: stat.nlink,
				isDirectory: () => stat.isDirectory(),
				isFile: () => stat.isFile(),
				isSymbolicLink: () => stat.isSymbolicLink(),
			};
		},
	};
	return { io, unlinked };
}

describe("exact private review drafts", () => {
	it("neither installs nor unlinks a stage when its pathname loses descriptor identity", async () => {
		await withReferenceStore(async (root) => {
			const { io, unlinked } = changedStageEvidence();
			const store = new ExactReviewDrafts(root, io);
			const request = { action: "save", input: mutation() } as const;
			const save = root.run((scope) => store.mutate(key, request, { scope, requireAuthority, committed: () => {} }));
			await expect(save).rejects.toMatchObject({
				name: "AtomicFileError",
				kind: "io",
				cause: {
					name: "AggregateError",
					errors: [
						{ name: "AtomicFileError", kind: "io", cause: { name: "UnsafeStoreEntryError" } },
						{ name: "UnsafeStoreEntryError" },
					],
				},
			});
			const state = await root.run((scope) => store.read(key, { scope, requireAuthority }));
			expect({ state, unlinked }).toStrictEqual({ state: { status: "empty", revision: 0 }, unlinked: [] });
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
			expect({ saved, reopened, discarded, cleared: await read() }).toStrictEqual({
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
