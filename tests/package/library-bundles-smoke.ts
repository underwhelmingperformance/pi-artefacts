import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { LibraryBundles, libraryBundleInfo } from "../../src/storage/library-bundles.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [directory] = process.argv.slice(2);
if (directory === undefined || directory === "") {
	throw new Error("Expected a temporary storage directory");
}
const path = join(directory, "bundles");
const input = [
	{ path: "café/binary", content: { kind: "bytes", data: new Uint8Array([0, 255, 1]) } },
	{ path: "empty", content: { kind: "utf8", text: "" } },
	{ path: "sealed.json", content: { kind: "utf8", text: "ordinary payload" } },
];
async function ensureBundle() {
	const root = await StoreRoot.open(path);
	try {
		return await root.run(async (scope) => {
			const bundles = new LibraryBundles(root);
			const bundle = await bundles.ensure(input, scope);
			const checked = libraryBundleInfo(bundle);
			assert.deepStrictEqual(libraryBundleInfo(await bundles.open(checked.id, scope)), checked);
			const ensured = await bundles.ensure(input.toReversed(), scope);
			assert.deepStrictEqual(libraryBundleInfo(ensured), checked);
			return checked;
		});
	} finally {
		await root.close();
	}
}
const info = await ensureBundle();
const reopened = await StoreRoot.open(path);
try {
	const bundle = await reopened.run((scope) => new LibraryBundles(reopened).open(info.id, scope));
	assert.deepStrictEqual(libraryBundleInfo(bundle), info);
	const bytes = await readFile(join(reopened.paths.libraries, info.id, "files/café/binary"));
	assert.deepStrictEqual(new Uint8Array(bytes), new Uint8Array([0, 255, 1]));
	console.log(JSON.stringify({ paths: info.files.map(({ path: file }) => file), totalBytes: info.totalBytes }));
} finally {
	await reopened.close();
}
