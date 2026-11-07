import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { InputLimitError, InputValidationError } from "../domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS, OwnedFiles, parseFileInputLimits } from "../domain/owned-files.ts";
import type { FileInputLimits } from "../domain/owned-files.ts";
import { errorCause } from "../storage/errors.ts";
import { mapDrained, readBounded, withClosedHandle } from "../storage/sealed-tree-io.ts";
import type { TreeReadIo } from "../storage/sealed-tree.ts";
import { localMathsFonts, OFFLINE_LIBRARY_ENTRYPOINTS } from "./assets.ts";
import type { OfflineLibraryEntrypoints } from "./assets.ts";

export class OfflineLibraryAssetError extends Error {
	override readonly name = "OfflineLibraryAssetError";
	readonly path: string;
	override readonly cause: Error;
	constructor(path: string, cause: Readonly<Error>) {
		super(`Cannot load offline library asset ${path}. Rebuild or reinstall pi-artefacts with its packaged resources.`, {
			cause,
		});
		this.path = path;
		this.cause = cause;
	}
}

export interface OfflineLibraryCatalogue {
	readonly files: OwnedFiles;
	readonly entrypoints: OfflineLibraryEntrypoints;
}

/** Reads packaged resources only; performs no installation, network access or storage mutation. */
export async function loadOfflineLibraries(
	options: { readonly directory?: string; readonly limits?: FileInputLimits; readonly io?: TreeReadIo } = {},
): Promise<OfflineLibraryCatalogue> {
	const directory =
		options.directory ??
		fileURLToPath(new URL("dist/offline-libraries/", import.meta.resolve("pi-artefacts/package.json")));
	const limits = parseFileInputLimits(options.limits ?? DEFAULT_FILE_INPUT_LIMITS);
	let totalBytes = 0;
	let count = 0;
	async function read(path: string): Promise<{ path: string; content: { kind: "bytes"; data: Uint8Array } }> {
		count += 1;
		if (count > limits.files) {
			throw new InputLimitError("files", limits.files, count);
		}
		const absolute = join(directory, path);
		try {
			const handle = await (options.io?.openRead(absolute) ??
				open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
			return await withClosedHandle(handle, async () => {
				const stat = await handle.stat();
				if (!stat.isFile() || stat.size === 0) {
					throw new InputValidationError("Expected a nonempty regular packaged asset.");
				}
				totalBytes += stat.size;
				if (totalBytes > limits.versionBytes) {
					throw new InputLimitError("versionBytes", limits.versionBytes, totalBytes);
				}
				const data = await readBounded(handle, stat.size);
				if (data.byteLength !== stat.size) {
					throw new InputValidationError("Packaged asset changed while reading.");
				}
				return { path, content: { kind: "bytes", data } };
			});
		} catch (error) {
			if (error instanceof InputLimitError) {
				throw error;
			}
			throw new OfflineLibraryAssetError(absolute, errorCause(error));
		}
	}
	const css = await read(OFFLINE_LIBRARY_ENTRYPOINTS.katexCss);
	let fonts: readonly string[] = [];
	try {
		fonts = localMathsFonts(new TextDecoder("utf-8", { fatal: true }).decode(css.content.data));
	} catch (error) {
		throw new OfflineLibraryAssetError(join(directory, css.path), errorCause(error));
	}
	const paths = [
		...Object.values(OFFLINE_LIBRARY_ENTRYPOINTS).filter((path) => path !== css.path),
		...fonts,
		"NOTICES.txt",
	];
	const files = await mapDrained(paths, read, 4);
	return { files: new OwnedFiles([css, ...files], limits), entrypoints: OFFLINE_LIBRARY_ENTRYPOINTS };
}
