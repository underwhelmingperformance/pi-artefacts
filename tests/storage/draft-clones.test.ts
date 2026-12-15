import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { ownPublication } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { FileTreeCollisionError } from "../../src/storage/file-tree-errors.ts";
import type { FileTreeIo } from "../../src/storage/file-tree.ts";
import { Publications } from "../../src/storage/publications.ts";
import { ReferenceProtectionError, RetainedReferences } from "../../src/storage/retained-references.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { draftAccess, draftId, draftOwner } from "./draft-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const destinationIo: FileTreeIo = {
	createDirectory: async (path) => {
		await mkdir(path, { mode: 0o700 });
	},
	openExclusive: (path) =>
		open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600),
};

describe("version-addressed isolated draft clones", () => {
	it.each([{ format: "html", entry: "index.html", text: "<h1>Published</h1>" }] as const)(
		"clones real immutable $format bytes, not an operation capture or an older dirty draft",
		async ({ format, entry, text }) => {
			await withReferenceStore(async (root) => {
				const drafts = new Drafts(root);
				const old = await root.run((scope) => drafts.create({ owner: draftOwner, format }, scope));
				await writeFile(join(old.directory, entry), "dirty and preserved");
				const files = [
					{ path: entry, content: { kind: "utf8", text } },
					{ path: "界/cafe\u0301.svg", content: { kind: "utf8", text: "<svg/>" } },
				] as const;
				const input = publicationInput();
				const request = {
					...input,
					initialArtefact: { ...input.initialArtefact, format },
					request: { ...input.request, source: { kind: "files", files } },
				};
				const published = await root.run((scope) =>
					new Publications(root, new PublicationProtocol()).publish(request, scope),
				);
				await rm(
					root.operationPaths(ownPublication(request, root.identity.storageId, root.modelLimits).operation).capture,
					{ recursive: true },
				);
				const cloned = await root.run((scope) =>
					drafts.cloneVersion({ ...draftAccess, ref: published.version.ref }, scope),
				);
				expect(cloned).toStrictEqual({
					id: draftId,
					directory: join(root.paths.drafts, draftId, "files"),
					entryFile: entry,
					sourceVersion: published.version.ref,
				});
				const collected = await root.run((scope) => drafts.collect(draftAccess, scope));
				expect(OwnedFiles.filesOf(collected)).toStrictEqual(OwnedFiles.filesOf(new OwnedFiles(files)));
				await writeFile(join(cloned.directory, entry), "new independent edit");
				const publishedPath = join(root.versionPath(published.version.ref), "files", entry);
				expect({
					old: await readFile(join(old.directory, entry), "utf8"),
					published: await readFile(publishedPath, "utf8"),
				}).toStrictEqual({ old: "dirty and preserved", published: text });
				await expect(root.run((scope) => new Drafts(root).reopen(draftAccess, scope))).resolves.toStrictEqual(cloned);
			});
		},
	);

	it.each(["php", "asp", "aspx", "jsp", "shtml"])("clones published .%s code assets unchanged", async (extension) => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const files = [
				...input.request.source.files,
				{ path: `source.${extension}`, content: { kind: "utf8", text: "server-side source\n" } },
			];
			const published = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(
					{
						...input,
						request: { ...input.request, source: { kind: "files", files } },
					},
					scope,
				),
			);
			const drafts = new Drafts(root);
			const cloned = await root.run((scope) =>
				drafts.cloneVersion({ ...draftAccess, ref: published.version.ref }, scope),
			);
			expect(cloned).toStrictEqual({
				id: draftId,
				directory: join(root.paths.drafts, draftId, "files"),
				entryFile: "index.html",
				sourceVersion: published.version.ref,
			});
			const collected = await root.run((scope) => drafts.collect(draftAccess, scope));
			expect(OwnedFiles.filesOf(collected)).toStrictEqual(OwnedFiles.filesOf(new OwnedFiles(files)));
		});
	});

	it("durably retains sourceVersion before exposing editable files, fencing a later deletion", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const receipt = new CatalogueReceipt(root, operation);
			const published = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(input, scope),
			);
			const ledger = new RetainedReferences(root);
			const before = await root.run((scope) => ledger.run(scope, (fence) => fence.inspect()));
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const drafts = new Drafts(root, {
				destinationIo: {
					...destinationIo,
					openExclusive: async (path) => {
						entered.resolve();
						await release.promise;
						return destinationIo.openExclusive(path);
					},
				},
			});
			const pending = root.run((scope) => drafts.cloneVersion({ ...draftAccess, ref: published.version.ref }, scope));
			void Promise.allSettled([pending]);
			await entered.promise;
			const during = await root.run((scope) => ledger.run(scope, (fence) => fence.inspect()));
			expect(during).toStrictEqual({
				...before,
				revision: before.revision + 1,
				records: [
					...before.records,
					{
						id: `draft:${draftId}`,
						owner: {
							kind: "draft",
							sessionId: draftOwner.sessionId,
							draftId,
							generation: draftOwner.generation,
							recordId: draftOwner.bindingId,
						},
						target: {
							kind: "published",
							ref: published.version.ref,
							libraryBundleId: published.version.libraryBundleId,
						},
					},
				],
			});
			const deletion = root.run((scope) =>
				ledger.run(scope, (fence) => {
					receipt.replace({ ...receipt.read(), state: "capturing" });
					return fence.tombstoneUnretained(published.version.ref);
				}),
			);
			void Promise.allSettled([deletion]);
			release.resolve();
			const cloned = await pending;
			await expect(deletion).rejects.toStrictEqual(new ReferenceProtectionError("retained", published.version.ref));
			await expect(root.run((scope) => new Drafts(root).reopen(draftAccess, scope))).resolves.toStrictEqual(cloned);
			const metadata: unknown = JSON.parse(await readFile(join(root.paths.drafts, draftId, "metadata.json"), "utf8"));
			expect(metadata).toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				id: draftId,
				owner: draftOwner,
				format: "html",
				sourceVersion: published.version.ref,
			});
		});
	});

	it("uses actual-destination exclusive materialisation and preserves a colliding partial generation", async () => {
		await withReferenceStore(async (root) => {
			const published = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope),
			);
			const drafts = new Drafts(root, {
				destinationIo: {
					...destinationIo,
					openExclusive: async (path) => {
						await writeFile(path, "pre-existing", { flag: "wx", mode: 0o600 });
						return destinationIo.openExclusive(path);
					},
				},
			});
			await expect(
				root.run((scope) => drafts.cloneVersion({ ...draftAccess, ref: published.version.ref }, scope)),
			).rejects.toBeInstanceOf(FileTreeCollisionError);
			expect({
				names: await readdir(join(root.paths.drafts, draftId)),
				text: await readFile(join(root.paths.drafts, draftId, "files", "index.html"), "utf8"),
			}).toStrictEqual({ names: ["files"], text: "pre-existing" });
			await expect(root.run((scope) => new Drafts(root).reopen(draftAccess, scope))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
		});
	});
});
