import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { parseLibraryBundleId } from "../../src/domain/library-bundle.ts";
import { DEFAULT_FILE_INPUT_LIMITS, OwnedFiles } from "../../src/domain/owned-files.ts";
import type { LockScope } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_LIBRARY_BUNDLE_LIMITS, LibraryBundles, libraryBundleInfo } from "../../src/storage/library-bundles.ts";
import { bundleInput, bundleInventory, textFile, withBundleStore } from "./library-bundle-fixtures.ts";

class HostileFiles extends OwnedFiles {
	override readFiles(): never {
		throw new Error("Untrusted read");
	}
	override get inventory(): never {
		throw new Error("Untrusted inventory");
	}
	override get totalBytes(): never {
		throw new Error("Untrusted size");
	}
}

function noAdmission() {
	const track = vi.fn<() => Promise<never>>(() => Promise.reject(new Error("Unexpected admission")));
	const scope: LockScope = { signal: undefined, track };
	return { track, scope };
}

describe("library bundle input and capabilities", () => {
	it.each([
		"",
		"a".repeat(63),
		"a".repeat(65),
		"A".repeat(64),
		"g".repeat(64),
		`${"a".repeat(64)}\n`,
		"../files",
		{},
		undefined,
	])("rejects invalid ID %s before tracking", async (id) => {
		await withBundleStore(async (root, bundles) => {
			const { scope, track } = noAdmission();
			expect(() => bundles.open(id, scope)).toThrow(InputValidationError);
			expect(() => parseLibraryBundleId(id)).toThrow(InputValidationError);
			expect(track).not.toHaveBeenCalled();
			await expect(readdir(root.paths.libraries)).resolves.toStrictEqual([]);
		});
	});

	it.each([
		[],
		[textFile("a", ""), textFile("./a", "")],
		[textFile("a", ""), textFile("a/child", "")],
		[textFile("../a", "")],
		[{ path: "a", content: { kind: "bytes", data: new Uint8Array(new SharedArrayBuffer(1)) } }],
		new Proxy(new OwnedFiles(bundleInput), {}),
		{ inventory: bundleInventory.files, readFiles: () => [] },
	])("rejects invalid complete input before tracking: %s", async (input) => {
		await withBundleStore((root, bundles) => {
			const { scope, track } = noAdmission();
			expect(() => bundles.ensure(input, scope)).toThrow(InputValidationError);
			expect(track).not.toHaveBeenCalled();
			return expect(readdir(root.paths.libraries)).resolves.toStrictEqual([]);
		});
	});

	it.each(["raw", "owned"])("owns %s binary bytes synchronously and ignores virtual accessors", async (kind) => {
		await withBundleStore(async (root, bundles) => {
			const data = new Uint8Array([0, 255, 1]);
			const raw = [{ path: "binary", content: { kind: "bytes", data } }, textFile("empty", "")];
			const variants = new Map<string, unknown>([
				["raw", raw],
				["owned", new HostileFiles(raw)],
			]);
			const expected = parseCaptureInventory(OwnedFiles.inventoryOf(new OwnedFiles(raw)));
			const bundle = await root.run((scope) => {
				const pending = bundles.ensure(variants.get(kind), scope);
				data.fill(9);
				return pending;
			});
			const info = libraryBundleInfo(bundle);
			const actual = await readFile(join(root.paths.libraries, info.id, "files/binary"));
			expect({ info, bytes: new Uint8Array(actual) }).toStrictEqual({
				info: { id: expected.digest, files: expected.files, totalBytes: 3 },
				bytes: new Uint8Array([0, 255, 1]),
			});
		});
	});

	it("detaches inventories and rejects forged or proxied verification capabilities", async () => {
		await withBundleStore(async (root, bundles) => {
			const bundle = await root.run((scope) => bundles.ensure(bundleInput, scope));
			const expected = { id: bundleInventory.digest, files: bundleInventory.files, totalBytes: 8 };
			const detached = libraryBundleInfo(bundle);
			Object.assign(detached, { id: "0".repeat(64), totalBytes: 0 });
			detached.files.forEach((file) => {
				Object.assign(file, { path: "changed", bytes: 0, sha256: "0".repeat(64) });
			});
			expect(libraryBundleInfo(bundle)).toStrictEqual(expected);
			expect(() => libraryBundleInfo(new Proxy(bundle, {}))).toThrow(InputValidationError);
			expect(() => libraryBundleInfo({ ...expected })).toThrow(InputValidationError);
		});
	});

	it("checks the real default aggregate-byte boundary, including branded inputs", async () => {
		await withBundleStore(async (root, bundles) => {
			const maximum = DEFAULT_FILE_INPUT_LIMITS.versionBytes;
			const input = [{ path: "binary", content: { kind: "bytes", data: new Uint8Array(maximum) } }];
			const bundle = await root.run((scope) => bundles.ensure(input, scope));
			expect(libraryBundleInfo(bundle).totalBytes).toBe(maximum);
			const larger = [{ path: "binary", content: { kind: "bytes", data: new Uint8Array(maximum + 1) } }];
			const { scope, track } = noAdmission();
			expect(() => bundles.ensure(larger, scope)).toThrow(new InputLimitError("versionBytes", maximum, maximum + 1));
			const owned = new OwnedFiles(larger, { files: 200, versionBytes: maximum + 1 });
			expect(() => bundles.ensure(owned, scope)).toThrow(new InputLimitError("versionBytes", maximum, maximum + 1));
			expect(track).not.toHaveBeenCalled();
		});
	});

	it("checks the real default file-count boundary", async () => {
		await withBundleStore(async (root, bundles) => {
			const input = Array.from({ length: DEFAULT_FILE_INPUT_LIMITS.files }, (_unused, index) =>
				textFile(String(index), ""),
			);
			const bundle = await root.run((scope) => bundles.ensure(input, scope));
			expect(libraryBundleInfo(bundle).files).toHaveLength(200);
			const { scope, track } = noAdmission();
			expect(() => bundles.ensure([...input, textFile("extra", "")], scope)).toThrow(InputLimitError);
			expect(track).not.toHaveBeenCalled();
		});
	});

	it("bounds serialised descriptors before admission with real long-path inventories", async () => {
		await withBundleStore(async (root) => {
			const prefix = `${"a".repeat(250)}/${"b".repeat(250)}/${"c".repeat(250)}`;
			const input = Array.from({ length: 1000 }, (_unused, index) =>
				textFile(`${prefix}/${String(index).padStart(250, "d")}`, ""),
			);
			const bundles = new LibraryBundles(root, { ...DEFAULT_LIBRARY_BUNDLE_LIMITS, files: 1000 });
			const { scope, track } = noAdmission();
			expect(() => bundles.ensure(input, scope)).toThrow(InputLimitError);
			expect(track).not.toHaveBeenCalled();
			await expect(readdir(root.paths.libraries)).resolves.toStrictEqual([]);
		});
	});

	it.each([0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, "8"])(
		"rejects invalid configurable limit %s",
		async (value) => {
			await withBundleStore(async (root) => {
				for (const field of ["files", "versionBytes", "descriptorBytes", "maxPreparations"]) {
					expect(() => new LibraryBundles(root, { ...DEFAULT_LIBRARY_BUNDLE_LIMITS, [field]: value })).toThrow(
						InputValidationError,
					);
				}
				await expect(readdir(root.paths.libraries)).resolves.toStrictEqual([]);
			});
		},
	);
});
