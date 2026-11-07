import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { trueTypeNotices } from "../../scripts/font-notices.ts";
import { readPackageNotices } from "../../scripts/offline-library-build.ts";
import { OfflineLibraryAssetError } from "../../src/offline-libraries/catalogue.ts";

const directories: string[] = [];

describe("offline library build notices", () => {
	afterEach(async () => {
		await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
		directories.length = 0;
	});

	it("preserves the actual shipped Main font copyright and reserved-name records", async () => {
		const bytes = await readFile(
			new URL("../../dist/offline-libraries/katex/fonts/KaTeX_Main-Regular.ttf", import.meta.url),
		);
		expect(trueTypeNotices(bytes)).toStrictEqual([
			"Copyright (c) 2009-2010 Design Science, Inc.\nCopyright (c) 2014-2018 Khan Academy",
			"Copyright (c) 2009-2010, Design Science, Inc. (<www.mathjax.org>)\nCopyright (c) 2014-2018 Khan Academy (<www.khanacademy.org>),\nwith Reserved Font Name KaTeX_Main.\n\nThis Font Software is licensed under the SIL Open Font License, Version 1.1.\nThis license available with a FAQ at:\nhttp://scripts.sil.org/OFL",
			"http://scripts.sil.org/OFL",
		]);
	});

	it.each([
		{ name: "missing readme", files: [], cause: { code: "ENOENT" } },
		{ name: "empty licence", files: [{ path: "LICENSE", text: "" }], cause: { name: "InputValidationError" } },
		{
			name: "notice without licence",
			files: [{ path: "NOTICE", text: "Copyright example" }],
			cause: { code: "ENOENT" },
		},
		{
			name: "missing licence text",
			files: [{ path: "README.md", text: "# No licence text supplied\n" }],
			cause: { name: "InputValidationError" },
		},
	])("fails rather than replacing absent licence text with an SPDX string: $name", async ({ files, cause }) => {
		const directory = await mkdtemp(join(tmpdir(), "artefacts-notices-"));
		directories.push(directory);
		await writeFile(
			join(directory, "package.json"),
			JSON.stringify({ name: "missing-notices", version: "1.0.0", license: "MIT" }),
		);
		await Promise.all(files.map((file) => writeFile(join(directory, file.path), file.text)));
		await expect(readPackageNotices(directory)).rejects.toBeInstanceOf(OfflineLibraryAssetError);
		await expect(readPackageNotices(directory)).rejects.toMatchObject({ cause });
	});
});
