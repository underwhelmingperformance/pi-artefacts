import { link, lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import {
	DEFAULT_LIBRARY_BUNDLE_LIMITS,
	LibraryBundleEvidenceError,
	LibraryBundles,
	libraryBundleInfo,
} from "../../src/storage/library-bundles.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { bundleInput, bundleInventory, textFile, withBundleStore } from "./library-bundle-fixtures.ts";

const originalDescriptor = { schemaVersion: 1, ...bundleInventory };

function noWrites(root: StoreRoot) {
	const createDirectory = vi.fn<() => Promise<never>>(() => Promise.reject(new Error("Unexpected directory write")));
	const openExclusive = vi.fn<() => Promise<never>>(() => Promise.reject(new Error("Unexpected file write")));
	return {
		bundles: new LibraryBundles(root, undefined, { write: { createDirectory, openExclusive } }),
		createDirectory,
		openExclusive,
	};
}

function corruptDescriptor(kind: string): string | Uint8Array {
	const owned = new OwnedFiles([textFile("index", "different")]);
	const other = parseCaptureInventory(OwnedFiles.inventoryOf(owned));
	const variants = new Map<string, unknown>([
		["schema", { ...originalDescriptor, schemaVersion: 2 }],
		["extra", { ...originalDescriptor, name: "invented" }],
		["missing-field", { schemaVersion: 1, files: bundleInventory.files, digest: bundleInventory.digest }],
		["bytes", { ...originalDescriptor, totalBytes: 9 }],
		["digest", { ...originalDescriptor, digest: "0".repeat(64) }],
		["inventory", { ...originalDescriptor, files: [...bundleInventory.files, ...bundleInventory.files] }],
		[
			"file-schema",
			{ ...originalDescriptor, files: bundleInventory.files.map((file) => ({ ...file, name: "extra" })) },
		],
		["directory-id", { schemaVersion: 1, ...other }],
	]);
	if (kind === "invalid-json") {
		return "{";
	}
	if (kind === "invalid-utf8") {
		return new Uint8Array([255]);
	}
	const value = variants.get(kind);
	if (value === undefined) {
		throw new Error("Unknown descriptor corruption");
	}
	return JSON.stringify(value);
}

describe("library bundle evidence", () => {
	it.each([
		"schema",
		"extra",
		"missing-field",
		"bytes",
		"digest",
		"inventory",
		"file-schema",
		"directory-id",
		"invalid-json",
		"invalid-utf8",
	])("preserves %s metadata on open and ensure without writing", async (kind) => {
		await withBundleStore(async (root, bundles) => {
			await root.run((scope) => bundles.ensure(bundleInput, scope));
			const path = join(root.paths.libraries, bundleInventory.digest, "sealed.json");
			await writeFile(path, corruptDescriptor(kind));
			const before = await readFile(path);
			const checked = noWrites(root);
			await expect(root.run((scope) => checked.bundles.open(bundleInventory.digest, scope))).rejects.toThrow(
				LibraryBundleEvidenceError,
			);
			await expect(root.run((scope) => checked.bundles.ensure(bundleInput, scope))).rejects.toThrow(
				LibraryBundleEvidenceError,
			);
			expect({
				bytes: await readFile(path),
				files: await readdir(join(root.paths.libraries, bundleInventory.digest)),
			}).toStrictEqual({ bytes: before, files: ["files", "sealed.json"] });
			expect(checked.openExclusive).not.toHaveBeenCalled();
			expect(checked.createDirectory).not.toHaveBeenCalled();
		});
	});

	it.each([
		"root-extra",
		"payload-extra",
		"same-size-bytes",
		"missing-payload",
		"payload-hardlink",
		"payload-symlink",
		"seal-hardlink",
		"seal-symlink",
		"directory-symlink",
	])("preserves and rejects %s evidence without writes", async (kind) => {
		await withBundleStore(async (root, bundles) => {
			await root.run((scope) => bundles.ensure(bundleInput, scope));
			const path = join(root.paths.libraries, bundleInventory.digest);
			const payload = join(path, "files/index");
			const seal = join(path, "sealed.json");
			const mutations = new Map<string, () => Promise<void>>([
				["root-extra", () => writeFile(join(path, "extra"), "keep", { mode: 0o600 })],
				["payload-extra", () => writeFile(join(path, "files/extra"), "keep", { mode: 0o600 })],
				["same-size-bytes", () => writeFile(payload, "tampered")],
				["missing-payload", () => rm(payload)],
				["payload-hardlink", () => link(payload, join(root.paths.temporary, "link"))],
				[
					"payload-symlink",
					async () => {
						await rename(payload, join(root.paths.temporary, "target"));
						await symlink(join(root.paths.temporary, "target"), payload);
					},
				],
				["seal-hardlink", () => link(seal, join(root.paths.temporary, "link"))],
				[
					"seal-symlink",
					async () => {
						await rename(seal, join(root.paths.temporary, "target"));
						await symlink(join(root.paths.temporary, "target"), seal);
					},
				],
				[
					"directory-symlink",
					async () => {
						await rename(path, join(root.paths.temporary, "target"));
						await symlink(join(root.paths.temporary, "target"), path);
					},
				],
			]);
			await requiredValue(mutations, kind)();
			const errors = new Map<string, new (...arguments_: readonly never[]) => Error>([
				["root-extra", ManagedEntryLimitError],
				["payload-extra", TreeVerificationError],
				["same-size-bytes", TreeVerificationError],
				["missing-payload", StorageIoError],
				["payload-hardlink", UnsafeStoreEntryError],
				["payload-symlink", UnsafeStoreEntryError],
				["seal-hardlink", UnsafeStoreEntryError],
				["seal-symlink", UnsafeStoreEntryError],
				["directory-symlink", UnsafeStoreEntryError],
			]);
			const expected = requiredValue(errors, kind);
			const before = await lstat(path);
			const checked = noWrites(root);
			await expect(root.run((scope) => checked.bundles.open(bundleInventory.digest, scope))).rejects.toThrow(expected);
			await expect(root.run((scope) => checked.bundles.ensure(bundleInput, scope))).rejects.toThrow(expected);
			const after = await lstat(path);
			expect({ ino: after.ino, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs }).toStrictEqual({
				ino: before.ino,
				mtimeMs: before.mtimeMs,
				ctimeMs: before.ctimeMs,
			});
			expect(checked.openExclusive).not.toHaveBeenCalled();
			expect(checked.createDirectory).not.toHaveBeenCalled();
		});
	});

	it.each(["empty", "files-only", "partial-seal"])("never adopts or repairs an existing %s envelope", async (kind) => {
		await withBundleStore(async (root) => {
			const path = join(root.paths.libraries, bundleInventory.digest);
			await mkdir(path, { mode: 0o700 });
			await incompleteEnvelope(kind, path);
			const before = await readdir(path);
			const checked = noWrites(root);
			await expect(root.run((scope) => checked.bundles.ensure(bundleInput, scope))).rejects.toThrow(
				LibraryBundleEvidenceError,
			);
			await expect(readdir(path)).resolves.toStrictEqual(before);
			expect(checked.openExclusive).not.toHaveBeenCalled();
			expect(checked.createDirectory).not.toHaveBeenCalled();
		});
	});

	it("reports a missing digest without installing anything", async () => {
		await withBundleStore(async (root, bundles) => {
			await expect(root.run((scope) => bundles.open(bundleInventory.digest, scope))).rejects.toStrictEqual(
				expect.objectContaining({ kind: "missing", path: join(root.paths.libraries, bundleInventory.digest) }),
			);
			await expect(readdir(root.paths.libraries)).resolves.toStrictEqual([]);
		});
	});

	it("checks the real inclusive descriptor read ceiling", async () => {
		await withBundleStore(async (root, bundles) => {
			const original = libraryBundleInfo(await root.run((scope) => bundles.ensure(bundleInput, scope)));
			const path = join(root.paths.libraries, original.id, "sealed.json");
			const bytes = JSON.stringify(originalDescriptor).padEnd(DEFAULT_LIBRARY_BUNDLE_LIMITS.descriptorBytes, " ");
			await writeFile(path, bytes);
			const opened = await root.run((scope) => bundles.open(original.id, scope));
			expect(libraryBundleInfo(opened)).toStrictEqual(original);
			await writeFile(path, `${bytes} `);
			await expect(root.run((scope) => bundles.open(original.id, scope))).rejects.toStrictEqual(
				new LibraryBundleEvidenceError("corrupt", path),
			);
			await expect(readFile(path, "utf8")).resolves.toBe(`${bytes} `);
		});
	});

	it("keeps old bundles immutable after new bytes and store reopening", async () => {
		await withBundleStore(async (root, bundles) => {
			const old = libraryBundleInfo(await root.run((scope) => bundles.ensure(bundleInput, scope)));
			const next = libraryBundleInfo(await root.run((scope) => bundles.ensure([textFile("index", "upgraded")], scope)));
			expect(next.id).not.toBe(old.id);
			await root.close();
			const reopened = await StoreRoot.open(root.path);
			try {
				const verified = await reopened.run((scope) => new LibraryBundles(reopened).open(old.id, scope));
				expect({
					info: libraryBundleInfo(verified),
					text: await readFile(join(root.paths.libraries, old.id, "files/index"), "utf8"),
				}).toStrictEqual({ info: old, text: "original" });
			} finally {
				await reopened.close();
			}
		});
	});
});

function requiredValue<Value>(values: ReadonlyMap<string, Value>, key: string): Value {
	const value = values.get(key);
	if (value === undefined) {
		throw new Error("Missing fixture value");
	}
	return value;
}

async function incompleteEnvelope(kind: string, path: string): Promise<void> {
	if (kind === "empty") {
		return;
	}
	await mkdir(join(path, "files"), { mode: 0o700 });
	if (kind === "partial-seal") {
		await writeFile(join(path, "sealed.json"), "{", { mode: 0o600 });
	}
}
