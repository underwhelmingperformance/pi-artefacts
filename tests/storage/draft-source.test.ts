import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, link, mkdir, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { DraftDirectoryLimitError } from "../../src/domain/draft.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createTestProcess } from "../harness/process.ts";
import { draftAccess, withDraft } from "./draft-fixtures.ts";

async function fifo(path: string): Promise<void> {
	const child = createTestProcess(() => spawn("mkfifo", [path]));
	const exited: Promise<readonly unknown[]> = once(child, "close");
	const [code] = await exited;
	if (code !== 0) {
		throw new Error("Could not create the FIFO fixture");
	}
}

function sourceContent(path: string, data: Readonly<Uint8Array>): Uint8Array {
	return path === "index.html" ? new Uint8Array() : new Uint8Array(data);
}

function readerNames(values: readonly Readonly<Uint8Array>[]) {
	let index = 0;
	return {
		readName: () => Promise.resolve(values[index++]),
		close: () => Promise.resolve(),
	};
}

describe("bounded managed draft source collection", () => {
	it.each(["final", "nested", "envelope", "generation"] as const)(
		"rejects a %s symlink without following it",
		async (kind) => {
			await withDraft(async (root, draft) => {
				const outside = join(root.paths.temporary, "outside");
				await mkdir(outside, { mode: 0o700 });
				await writeFile(join(outside, "index.html"), "not authored");
				const paths = {
					final: join(draft.directory, "index.html"),
					nested: join(draft.directory, "nested"),
					envelope: draft.directory,
					generation: join(root.paths.drafts, draft.id),
				};
				await mkdir(paths.nested);
				const path = paths[kind];
				await rename(path, join(root.paths.temporary, "saved"));
				await symlink(outside, path);
				await expect(root.run((scope) => new Drafts(root).collect(draftAccess, scope))).rejects.toBeInstanceOf(
					UnsafeStoreEntryError,
				);
			});
		},
	);

	it("rejects replacement of a managed ancestor", async () => {
		await withDraft(async (root) => {
			await rename(root.paths.drafts, join(root.paths.temporary, "saved"));
			await symlink(join(root.paths.temporary, "saved"), root.paths.drafts);
			await expect(root.run((scope) => new Drafts(root).collect(draftAccess, scope))).rejects.toBeInstanceOf(
				UnsafeStoreEntryError,
			);
		});
	});

	it.each(["fifo", "hard-link"] as const)("rejects a non-owned regular file entry: %s", async (kind) => {
		await withDraft(async (root, draft) => {
			const path = join(draft.directory, "entry");
			const actions = {
				fifo: () => fifo(path),
				"hard-link": () => link(join(draft.directory, "index.html"), path),
			};
			await actions[kind]();
			await expect(root.run((scope) => new Drafts(root).collect(draftAccess, scope))).rejects.toBeInstanceOf(
				UnsafeStoreEntryError,
			);
		});
	});

	it("requires private managed envelopes, not private authored files", async () => {
		await withDraft(async (root, draft) => {
			await chmod(draft.directory, 0o755);
			await expect(root.run((scope) => new Drafts(root).collect(draftAccess, scope))).rejects.toBeInstanceOf(
				UnsafeStoreEntryError,
			);
		});
	});

	it.each([
		{ limits: { entries: 2, depth: 2 }, directories: ["one", "two", "three"], limit: "entries", maximum: 2, actual: 3 },
		{ limits: { entries: 8, depth: 2 }, directories: ["one/two/three"], limit: "depth", maximum: 2, actual: 3 },
	] as const)("bounds empty-directory forests with $limit", async ({ limits, directories, limit, maximum, actual }) => {
		await withDraft(async (root, draft) => {
			await Promise.all(directories.map((path) => mkdir(join(draft.directory, path), { recursive: true })));
			await expect(
				root.run((scope) => new Drafts(root, { directoryLimits: limits }).collect(draftAccess, scope)),
			).rejects.toStrictEqual(new DraftDirectoryLimitError(limit, maximum, actual));
		});
	});

	it.each([
		{ files: 1, versionBytes: 8, extra: "asset.js", text: "", limit: "files", maximum: 1, actual: 2 },
		{ files: 2, versionBytes: 1, extra: "index.html", text: "xx", limit: "versionBytes", maximum: 1, actual: 2 },
	] as const)(
		"uses configured $limit bounds before reading payload bytes",
		async ({ files, versionBytes, extra, text, limit, maximum, actual }) => {
			await withDraft(async (root, draft) => {
				await writeFile(join(draft.directory, extra), text);
				const bounded = await StoreRoot.open(root.path, { modelLimits: { ...root.modelLimits, files, versionBytes } });
				try {
					await expect(bounded.run((scope) => new Drafts(bounded).collect(draftAccess, scope))).rejects.toStrictEqual(
						new InputLimitError(limit, maximum, actual),
					);
				} finally {
					await bounded.close();
				}
			});
		},
	);

	it.each([
		[Buffer.from("../escape")],
		[Buffer.from(String.raw`bad\name`)],
		[Buffer.from([0xff])],
		[Buffer.from("index.html"), Buffer.from("index.html")],
	])("rejects invalid native paths and duplicate enumeration %j", async (...values) => {
		await withDraft(async (root) => {
			const sourceIo = { ...nodeDraftSourceIo, openDirectory: () => Promise.resolve(readerNames(values)) };
			await expect(
				root.run((scope) => new Drafts(root, { sourceIo }).collect(draftAccess, scope)),
			).rejects.toBeInstanceOf(InputValidationError);
		});
	});

	it("bounds native component sizes before inspecting the path", async () => {
		await withDraft(async (root) => {
			const reader = readerNames([Buffer.from("a".repeat(256))]);
			const sourceIo = { ...nodeDraftSourceIo, openDirectory: () => Promise.resolve(reader) };
			await expect(
				root.run((scope) => new Drafts(root, { sourceIo }).collect(draftAccess, scope)),
			).rejects.toStrictEqual(new InputLimitError("pathComponentBytes", 255, 256));
		});
	});

	it("bounds accumulated relative path size including empty directories", async () => {
		await withDraft(async (root, draft) => {
			const stat = await nodeDraftSourceIo.lstat(draft.directory);
			const names = [Buffer.from("a".repeat(25))];
			const sourceIo = {
				...nodeDraftSourceIo,
				lstat: () => Promise.resolve(stat),
				openDirectory: () => Promise.resolve(readerNames(names)),
			};
			await expect(
				root.run((scope) =>
					new Drafts(root, { sourceIo, directoryLimits: { depth: 64, entries: 64 } }).collect(draftAccess, scope),
				),
			).rejects.toStrictEqual(new InputLimitError("pathCharacters", 1023, 1039));
		});
	});

	it.each(["xhtml", "xht", "mhtml", "mht", "hta"])(
		"refuses unsupported active .%s documents rather than dropping them",
		async (extension) => {
			await withDraft(async (root, draft) => {
				await writeFile(join(draft.directory, `document.${extension}`), "active");
				await expect(root.run((scope) => new Drafts(root).collect(draftAccess, scope))).rejects.toBeInstanceOf(
					InputValidationError,
				);
			});
		},
	);

	it.each(["php", "asp", "aspx", "jsp", "shtml"])("collects .%s code assets unchanged", async (extension) => {
		await withDraft(async (root, draft) => {
			const path = `source.${extension}`;
			const text = "server-side source\n";
			await writeFile(join(draft.directory, path), text);
			const collected = await root.run((scope) => new Drafts(root).collect(draftAccess, scope));
			const expected = new OwnedFiles([
				{ path: "index.html", content: { kind: "utf8", text: "" } },
				{ path, content: { kind: "utf8", text } },
			]);
			expect(OwnedFiles.filesOf(collected)).toStrictEqual(OwnedFiles.filesOf(expected));
		});
	});

	it("requires the correct entry file", async () => {
		await withDraft(async (root, draft) => {
			await rename(join(draft.directory, "index.html"), join(draft.directory, "index.md"));
			await expect(root.run((scope) => new Drafts(root).collect(draftAccess, scope))).rejects.toBeInstanceOf(
				InputValidationError,
			);
		});
	});

	it.each(["Case.TS", "cafe\u0301.svg", "\uFEFFimage.png", "metadata.json"])(
		"preserves observed native spelling and owns detached bytes: %s",
		async (name) => {
			await withDraft(async (root, draft) => {
				const data = new Uint8Array([0, 255, 2]);
				await writeFile(join(draft.directory, name), data);
				const observed = await readdir(draft.directory);
				const files = await root.run((scope) => new Drafts(root).collect(draftAccess, scope));
				const expected = new OwnedFiles(
					observed.toSorted().map((path) => ({ path, content: { kind: "bytes", data: sourceContent(path, data) } })),
				);
				expect(OwnedFiles.filesOf(files)).toStrictEqual(OwnedFiles.filesOf(expected));
				for (const file of OwnedFiles.filesOf(files)) {
					file.data.fill(9);
				}
				await writeFile(join(draft.directory, name), "subsequent edit");
				expect(OwnedFiles.filesOf(files)).toStrictEqual(OwnedFiles.filesOf(expected));
			});
		},
	);
});
