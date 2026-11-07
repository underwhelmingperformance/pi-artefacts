import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { DraftConflictError, draftIdentifier } from "../../src/domain/draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { ForeignRuntimeAdmissionError, StorageIoError } from "../../src/storage/errors.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { draftId, draftOwner, withDraft } from "./draft-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const access = { id: draftId, owner: draftOwner };

describe("draft metadata and ownership", () => {
	it.each(["markdown", "md", "svg"])("rejects %s draft formats before allocation", async (format) => {
		await withReferenceStore(async (root) => {
			const before = await readdir(root.path, { recursive: true });
			await expect(root.run((scope) => new Drafts(root).create({ ...access, format }, scope))).rejects.toBeInstanceOf(
				InputValidationError,
			);
			await expect(readdir(root.path, { recursive: true })).resolves.toStrictEqual(before);
		});
	});

	it.each([
		{ method: "reopen", request: { owner: draftOwner } },
		{ method: "collect", request: { owner: draftOwner } },
		{ method: "inspect", request: {} },
	] as const)("leaves draft and lock names unchanged for missing $method queries", async ({ method, request }) => {
		await withDraft(async (root) => {
			const drafts = new Drafts(root);
			const ids = [
				"draft_22222222-2222-4222-8222-222222222222",
				"draft_33333333-3333-4333-8333-333333333333",
				"draft_44444444-4444-4444-8444-444444444444",
			].map((id) => draftIdentifier("draft", id));
			const before = { drafts: await readdir(root.paths.drafts), locks: await readdir(root.paths.locks) };
			await Promise.all(
				ids.map((id) =>
					expect(root.run<unknown>((scope) => drafts[method]({ id, ...request }, scope))).rejects.toBeInstanceOf(
						StorageIoError,
					),
				),
			);
			expect({ drafts: await readdir(root.paths.drafts), locks: await readdir(root.paths.locks) }).toStrictEqual(
				before,
			);
		});
	});

	it("stores checked provenance outside the authored namespace without inventing a source version", async () => {
		await withReferenceStore(async (root) => {
			const draft = await root.run((scope) => new Drafts(root).create({ ...access, format: "html" }, scope));
			const metadata: unknown = JSON.parse(await readFile(join(root.paths.drafts, draft.id, "metadata.json"), "utf8"));
			expect({ metadata, authored: await readdir(draft.directory) }).toStrictEqual({
				metadata: { schemaVersion: 1, storageId: root.identity.storageId, ...access, format: "html" },
				authored: ["index.html"],
			});
			const detached = { ...draft, directory: "/unrelated" };
			await expect(root.run((scope) => new Drafts(root).reopen(access, scope))).resolves.toStrictEqual(draft);
			await expect(
				root.run((scope) => new Drafts(root).collect({ ...access, directory: detached.directory }, scope)),
			).rejects.toBeInstanceOf(InputValidationError);
		});
	});

	it.each([
		{ sessionId: "another-session" },
		{ workspaceId: "another-workspace" },
		{ bindingId: "binding_22222222-2222-4222-8222-222222222222" },
		{ generation: "generation_22222222-2222-4222-8222-222222222222" },
		{ artefactId: "artefact_22222222-2222-4222-8222-222222222222" },
	])("rejects another draft owner %j", async (replacement) => {
		await withReferenceStore(async (root) => {
			const drafts = new Drafts(root);
			await root.run((scope) => drafts.create({ ...access, format: "html" }, scope));
			const request = { id: draftId, owner: { ...draftOwner, ...replacement } };
			await expect(root.run((scope) => drafts.reopen(request, scope))).rejects.toStrictEqual(
				new DraftConflictError(draftId),
			);
			await expect(root.run((scope) => drafts.collect(request, scope))).rejects.toStrictEqual(
				new DraftConflictError(draftId),
			);
			const inspected = await root.run((scope) => drafts.inspect({ id: draftId }, scope));
			expect(inspected.birthOwner).toStrictEqual(draftOwner);
			await expect(root.run((scope) => drafts.reopen(request, scope))).rejects.toStrictEqual(
				new DraftConflictError(draftId),
			);
			await expect(root.run((scope) => drafts.collect(request, scope))).rejects.toStrictEqual(
				new DraftConflictError(draftId),
			);
		});
	});

	it.each(["partial", "unknown"])("preserves and refuses a %s generation root", async (kind) => {
		await withReferenceStore(async (root) => {
			const path = join(root.paths.drafts, draftId);
			await mkdir(path, { mode: 0o700 });
			await writeFile(join(path, kind), "do not overwrite", { mode: 0o600 });
			const drafts = new Drafts(root);
			await expect(root.run((scope) => drafts.create({ ...access, format: "html" }, scope))).rejects.toStrictEqual(
				new DraftConflictError(draftId),
			);
			await expect(root.run((scope) => drafts.reopen(access, scope))).rejects.toBeInstanceOf(StorageRecordError);
			await expect(root.run((scope) => drafts.inspect({ id: draftId }, scope))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			expect({ names: await readdir(path), text: await readFile(join(path, kind), "utf8") }).toStrictEqual({
				names: [kind],
				text: "do not overwrite",
			});
		});
	});

	it("never overwrites a reserved generation and allocates independent fresh generations", async () => {
		await withReferenceStore(async (root) => {
			const drafts = new Drafts(root);
			const old = await root.run((scope) => drafts.create({ ...access, format: "html" }, scope));
			await writeFile(join(old.directory, old.entryFile), "dirty");
			await expect(root.run((scope) => drafts.create({ ...access, format: "html" }, scope))).rejects.toStrictEqual(
				new DraftConflictError(draftId),
			);
			const fresh = await root.run((scope) => drafts.create({ owner: draftOwner, format: "html" }, scope));
			expect({
				distinct: old.id !== fresh.id,
				old: await readFile(join(old.directory, old.entryFile), "utf8"),
				fresh: await readFile(join(fresh.directory, fresh.entryFile), "utf8"),
			}).toStrictEqual({ distinct: true, old: "dirty", fresh: "" });
		});
	});

	it.each([
		{ storageId: "22222222-2222-4222-8222-222222222222" },
		{ id: "draft_22222222-2222-4222-8222-222222222222" },
		{ format: "svg" },
		{ sourceVersion: { artefactId: draftOwner.artefactId, version: 0 } },
	])("rejects corrupt or misplaced metadata %j", async (replacement) => {
		await withReferenceStore(async (root) => {
			await root.run((scope) => new Drafts(root).create({ ...access, format: "html" }, scope));
			await writeFile(
				join(root.paths.drafts, draftId, "metadata.json"),
				JSON.stringify({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					...access,
					format: "html",
					...replacement,
				}),
			);
			await expect(root.run((scope) => new Drafts(root).reopen(access, scope))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			await expect(root.run((scope) => new Drafts(root).inspect({ id: draftId }, scope))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
		});
	});

	it("requires a genuine lifetime admission from its own store", async () => {
		await withDraft(async (root) => {
			const other = await StoreRoot.open(root.path);
			try {
				await expect(
					other.run((scope) => new Drafts(root).create({ ...access, format: "html" }, scope)),
				).rejects.toBeInstanceOf(ForeignRuntimeAdmissionError);
				await expect(other.run((scope) => new Drafts(root).inspect({ id: draftId }, scope))).rejects.toBeInstanceOf(
					ForeignRuntimeAdmissionError,
				);
			} finally {
				await other.close();
			}
		});
	});
});
