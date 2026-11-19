import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { LibraryBundles, libraryBundleInfo } from "../../src/storage/library-bundles.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

function textFile(path: string, text: string): unknown {
	return { path, content: { kind: "utf8", text } };
}

function digest(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

describe(LibraryBundles, () => {
	const fixture: { directory: string; root?: StoreRoot } = { directory: "" };
	beforeEach(async () => {
		fixture.directory = await mkdtemp(join(tmpdir(), "artefacts-bundles-"));
		fixture.root = await StoreRoot.open(join(fixture.directory, "store"));
	});
	afterEach(async () => {
		await fixture.root?.close();
		await rm(fixture.directory, { recursive: true, force: true });
	});
	function store(): StoreRoot {
		if (!fixture.root) {
			throw new Error("Missing fixture store");
		}
		return fixture.root;
	}

	it.each(["café.txt", "cafe\u0301.txt", "résumé/file", "re\u0301sume\u0301/file", "sealed.json"])(
		"ensures and fully reopens ordinary logical path %s",
		async (path) => {
			const root = store();
			const bundles = new LibraryBundles(root);
			const input = [textFile(path, "original"), textFile("empty", "")];
			const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(new OwnedFiles(input)));
			const bundle = await root.run((scope) => bundles.ensure(input, scope));
			const info = libraryBundleInfo(bundle);
			const reopened = await root.run((scope) => bundles.open(info.id, scope));
			const ensured = await root.run((scope) => bundles.ensure(input.toReversed(), scope));
			expect({ info, reopened: libraryBundleInfo(reopened), ensured: libraryBundleInfo(ensured) }).toStrictEqual({
				info: { id: inventory.digest, files: inventory.files, totalBytes: 8 },
				reopened: info,
				ensured: info,
			});
			const names = await readdir(join(root.paths.libraries, info.id));
			expect({
				names: names.toSorted(),
				text: await readFile(join(root.paths.libraries, info.id, "files", path), "utf8"),
				files: info.files,
			}).toStrictEqual({
				names: ["files", "sealed.json"],
				text: "original",
				files: [
					{ path: "empty", bytes: 0, sha256: digest("") },
					{ path, bytes: 8, sha256: digest("original") },
				].toSorted((left, right) => left.path.localeCompare(right.path, "en")),
			});
		},
	);

	it("reads detached bytes only from an existing verified bundle", async () => {
		const root = store();
		const bundles = new LibraryBundles(root);
		const files = new OwnedFiles([
			{ path: "asset.bin", content: { kind: "bytes", data: new Uint8Array([0, 255]) } },
			textFile("runtime.js", "Original"),
		]);
		const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(files));
		await expect(root.run((scope) => bundles.readExisting(inventory.digest, scope))).resolves.toBeUndefined();
		await root.run((scope) => bundles.ensure(files, scope));
		const read = await root.run((scope) => bundles.readExisting(inventory.digest, scope));
		expect({ files: OwnedFiles.filesOf(read), inventory: OwnedFiles.inventoryOf(read) }).toStrictEqual({
			files: OwnedFiles.filesOf(files),
			inventory: OwnedFiles.inventoryOf(files),
		});
	});
});
