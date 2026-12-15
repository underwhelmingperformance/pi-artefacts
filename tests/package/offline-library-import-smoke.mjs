import assert from "node:assert/strict";

/**
 * @param {unknown} value
 * @returns {value is typeof import("../../dist/node/offline-libraries/catalogue.js")}
 */
function isCatalogueModule(value) {
	return (
		typeof value === "object" &&
		value !== null &&
		"loadOfflineLibraries" in value &&
		typeof value.loadOfflineLibraries === "function"
	);
}

/**
 * @param {unknown} value
 * @returns {value is typeof import("../../dist/node/storage/store-root.js")}
 */
function isStoreModule(value) {
	return typeof value === "object" && value !== null && "StoreRoot" in value && typeof value.StoreRoot === "function";
}

/**
 * @param {unknown} value
 * @returns {value is typeof import("../../dist/node/storage/library-bundles.js")}
 */
function isBundleModule(value) {
	return (
		typeof value === "object" &&
		value !== null &&
		"LibraryBundles" in value &&
		typeof value.LibraryBundles === "function" &&
		"libraryBundleInfo" in value &&
		typeof value.libraryBundleInfo === "function"
	);
}

const manifest = import.meta.resolve("pi-artefacts/package.json");
/** @type {unknown} */
const loader = await import(new URL("dist/node/offline-libraries/catalogue.js", manifest).href);
assert.ok(isCatalogueModule(loader));
/** @type {unknown} */
const store = await import(new URL("dist/node/storage/store-root.js", manifest).href);
/** @type {unknown} */
const libraries = await import(new URL("dist/node/storage/library-bundles.js", manifest).href);
assert.ok(isStoreModule(store));
assert.ok(isBundleModule(libraries));
const [directory] = process.argv.slice(2);
assert.ok(directory !== undefined && directory !== "");
const catalogue = await loader.loadOfflineLibraries();
assert.equal(catalogue.files.inventory.length, 69);
assert.equal(Object.keys(catalogue.entrypoints).length, 8);
assert.ok(catalogue.files.totalBytes < 16 * 1024 * 1024);
const root = await store.StoreRoot.open(directory);
try {
	await root.run(async (admission) => {
		const bundles = new libraries.LibraryBundles(root);
		const installed = libraries.libraryBundleInfo(await bundles.ensure(catalogue.files, admission));
		assert.equal(installed.files.length, 69);
		assert.deepStrictEqual(libraries.libraryBundleInfo(await bundles.open(installed.id, admission)), installed);
	});
	console.log(
		JSON.stringify({
			files: catalogue.files.inventory.length,
			entrypoints: Object.keys(catalogue.entrypoints).length,
			stored: true,
			reopened: true,
		}),
	);
} finally {
	await root.close();
}
