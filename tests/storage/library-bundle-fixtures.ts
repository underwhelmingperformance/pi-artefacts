import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { LibraryBundles } from "../../src/storage/library-bundles.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

export function textFile(path: string, text: string): unknown {
	return { path, content: { kind: "utf8", text } };
}

export const bundleInput = [textFile("index", "original")];
export const bundleInventory = parseCaptureInventory(OwnedFiles.inventoryOf(new OwnedFiles(bundleInput)));

export async function withBundleStore(use: (root: StoreRoot, bundles: LibraryBundles) => Promise<void>): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "artefacts-bundle-"));
	const root = await StoreRoot.open(join(directory, "store"));
	try {
		await use(root, new LibraryBundles(root));
	} finally {
		await root.close();
		await rm(directory, { recursive: true, force: true });
	}
}

export function bundleWriteIo(use: (path: string, handle: FileHandle) => Promise<void>) {
	return {
		createDirectory: (path: string) => mkdir(path, { mode: 0o700 }),
		openExclusive: async (path: string) => {
			const handle = await open(
				path,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
				0o600,
			);
			await use(path, handle);
			return handle;
		},
	};
}
