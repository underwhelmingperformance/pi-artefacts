import { readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { draftAccess, draftId, draftOwner, withDraft } from "./draft-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function removeBeforeDraftLock(root: StoreRoot): KernelLockProvider {
	const lockPath = join(root.paths.locks, `draft-${draftId}.lock`);
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === lockPath) {
				await rm(join(root.paths.drafts, draftId), { recursive: true });
			}
			return root.locks.acquire(path, options);
		},
	};
}

describe("checked draft inspection", () => {
	it("rejects persisted Markdown draft metadata without rewriting its authored bytes", async () => {
		await withReferenceStore(async (root) => {
			const drafts = new Drafts(root);
			const draft = await root.run((scope) => drafts.create({ ...draftAccess, format: "html" }, scope));
			const metadataPath = join(root.paths.drafts, draft.id, "metadata.json");
			await writeFile(
				metadataPath,
				JSON.stringify({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					id: draft.id,
					owner: draftOwner,
					format: "markdown",
				}),
			);
			await expect(root.run((scope) => drafts.inspect({ id: draft.id }, scope))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			await expect(readFile(join(draft.directory, "index.html"), "utf8")).resolves.toBe("");
		});
	});

	it.each(["html"] as const)("recovers detached %s birth metadata by ID alone", async (format) => {
		await withReferenceStore(async (root) => {
			const owner = { ...draftOwner };
			const draft = await root.run((scope) => new Drafts(root).create({ id: draftId, owner, format }, scope));
			owner.sessionId = "changed-after-creation";
			const inspected = await root.run((scope) => new Drafts(root).inspect({ id: draftId }, scope));
			const expected = { draft, birthOwner: draftOwner, format };
			expect(inspected).toStrictEqual(expected);
			Object.assign(inspected.birthOwner, { sessionId: "changed-after-inspection" });
			Object.assign(inspected.draft, { directory: "/unrelated" });
			await expect(root.run((scope) => new Drafts(root).inspect({ id: draftId }, scope))).resolves.toStrictEqual(
				expected,
			);
		});
	});

	it.each([{ format: "html", entry: "index.html" }] as const)(
		"recovers a detached $format clone source version",
		async ({ format, entry }) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const published = await root.run((scope) =>
					new Publications(root, new PublicationProtocol()).publish(
						{
							...input,
							initialArtefact: { ...input.initialArtefact, format },
							request: {
								...input.request,
								source: { kind: "files", files: [{ path: entry, content: { kind: "utf8", text: "source" } }] },
							},
						},
						scope,
					),
				);
				const draft = await root.run((scope) =>
					new Drafts(root).cloneVersion({ ...draftAccess, ref: published.version.ref }, scope),
				);
				const inspected = await root.run((scope) => new Drafts(root).inspect({ id: draftId }, scope));
				const expected = { draft, birthOwner: draftOwner, format };
				expect(inspected).toStrictEqual(expected);
				Object.defineProperty(inspected.draft.sourceVersion, "version", { value: 999 });
				await expect(root.run((scope) => new Drafts(root).inspect({ id: draftId }, scope))).resolves.toStrictEqual(
					expected,
				);
			});
		},
	);

	it.each([
		undefined,
		[],
		{},
		{ id: 1 },
		{ id: "../draft" },
		{ id: draftId, owner: draftOwner },
		{ id: draftId, directory: "/unrelated" },
		Object.defineProperty({}, "id", { enumerable: true, get: () => draftId }),
	])("rejects malformed inspection input %j without creating names", async (value) => {
		await withDraft(async (root) => {
			const before = { drafts: await readdir(root.paths.drafts), locks: await readdir(root.paths.locks) };
			await expect(root.run((scope) => new Drafts(root).inspect(value, scope))).rejects.toBeInstanceOf(
				InputValidationError,
			);
			expect({ drafts: await readdir(root.paths.drafts), locks: await readdir(root.paths.locks) }).toStrictEqual(
				before,
			);
		});
	});

	it("rechecks generation admission after acquiring the draft lock", async () => {
		await withDraft(async (root) => {
			const other = await StoreRoot.open(root.path, { locks: removeBeforeDraftLock(root) });
			try {
				await expect(other.run((scope) => new Drafts(other).inspect({ id: draftId }, scope))).rejects.toBeInstanceOf(
					StorageIoError,
				);
			} finally {
				await other.close();
			}
		});
	});

	it("requires exact generation membership", async () => {
		await withDraft(async (root) => {
			await writeFile(join(root.paths.drafts, draftId, "unexpected"), "extra", { mode: 0o600 });
			await expect(root.run((scope) => new Drafts(root).inspect({ id: draftId }, scope))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
		});
	});

	it.each(["metadata.json", "files"])("rejects a linked %s entry", async (name) => {
		await withDraft(async (root) => {
			const path = join(root.paths.drafts, draftId, name);
			await rm(path, { recursive: true });
			await symlink(root.path, path);
			await expect(root.run((scope) => new Drafts(root).inspect({ id: draftId }, scope))).rejects.toBeInstanceOf(
				UnsafeStoreEntryError,
			);
		});
	});
});
