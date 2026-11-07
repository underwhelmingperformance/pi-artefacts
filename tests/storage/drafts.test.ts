import { constants } from "node:fs";
import { chmod, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { Publications } from "../../src/storage/publications.ts";
import { PublishedReads } from "../../src/storage/published-reads.ts";
import { draftId, draftOwner } from "./draft-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

describe("isolated editable draft generations", () => {
	it.each([{ format: "html", entryFile: "index.html", text: "<h1>Edited</h1>" }] as const)(
		"creates, edits, collects and publishes $format using ordinary file tools",
		async ({ format, entryFile, text }) => {
			await withReferenceStore(async (root) => {
				const drafts = new Drafts(root);
				const id = draftId;
				const draft = await root.run((scope) => drafts.create({ id, owner: draftOwner, format }, scope));
				expect({
					draft,
					names: await readdir(draft.directory),
					text: await readFile(join(draft.directory, entryFile), "utf8"),
				}).toStrictEqual({
					draft: { id, directory: join(root.paths.drafts, id, "files"), entryFile },
					names: [entryFile],
					text: "",
				});
				await writeFile(join(draft.directory, entryFile), text);
				await chmod(join(draft.directory, entryFile), 0o644);
				await mkdir(join(draft.directory, "界"), { mode: 0o755 });
				await chmod(join(draft.directory, "界"), 0o755);
				await writeFile(join(draft.directory, "界", "Image-e\u0301.svg"), "<svg/>", { mode: 0o644 });
				const [entryInfo, directoryInfo] = await Promise.all([
					stat(join(draft.directory, entryFile)),
					stat(join(draft.directory, "界")),
				]);
				expect({ entry: entryInfo.mode, directory: directoryInfo.mode }).toStrictEqual({
					entry: constants.S_IFREG | 0o644,
					directory: constants.S_IFDIR | 0o755,
				});
				const collected = await root.run((scope) => drafts.collect({ id, owner: draftOwner }, scope));
				const expected = new OwnedFiles([
					{ path: entryFile, content: { kind: "utf8", text } },
					{ path: "界/Image-e\u0301.svg", content: { kind: "utf8", text: "<svg/>" } },
				]);
				expect(OwnedFiles.filesOf(collected)).toStrictEqual(OwnedFiles.filesOf(expected));
				const input = publicationInput();
				const result = await root.run((scope) =>
					new Publications(root, new PublicationProtocol()).publish(
						{
							...input,
							initialArtefact: { ...input.initialArtefact, format },
							request: {
								...input.request,
								source: {
									kind: "files",
									files: OwnedFiles.filesOf(collected).map(({ info, data }) => ({
										path: info.path,
										content: { kind: "bytes", data },
									})),
								},
							},
						},
						scope,
					),
				);
				const read = await root.run((scope) => new PublishedReads(root).read({ ref: result.version.ref }, scope));
				expect(read).toStrictEqual({
					version: result.version,
					files: result.version.files.map((info) => ({
						info,
						data: OwnedFiles.filesOf(expected).find((file) => file.info.path === info.path)?.data,
					})),
					truncated: false,
				});
				await expect(
					root.run((scope) => new Drafts(root).reopen({ id, owner: draftOwner }, scope)),
				).resolves.toStrictEqual(draft);
			});
		},
	);
});
