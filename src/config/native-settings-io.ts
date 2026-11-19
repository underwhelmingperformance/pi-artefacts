import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";

import { InputValidationError } from "../domain/input-errors.ts";
import { hasFileErrorCode } from "../storage/atomic-errors.ts";
import { errorCause } from "../storage/errors.ts";
import type { ArtefactSettingsIo } from "./artefact-settings.ts";

async function readBounded(handle: Readonly<FileHandle>, data: Readonly<Uint8Array>, offset = 0): Promise<Uint8Array> {
	if (offset === data.byteLength) {
		return data;
	}
	const { bytesRead } = await handle.read(data, offset, data.byteLength - offset, offset);
	return bytesRead === 0 ? data.slice(0, offset) : readBounded(handle, data, offset + bytesRead);
}

function settingsCleanupFailure(primaryFailure: unknown, cleanupFailure: unknown): AggregateError {
	const primary = errorCause(primaryFailure);
	return new AggregateError([primary, errorCause(cleanupFailure)], "Artefact settings operation and cleanup failed", {
		cause: primary,
	});
}

async function withSettingsCleanup<Result>(use: () => Promise<Result>, cleanup: () => Promise<void>): Promise<Result> {
	const [result] = await Promise.allSettled([use()]);
	try {
		await cleanup();
	} catch (error) {
		if (result.status === "rejected") {
			throw settingsCleanupFailure(result.reason, error);
		}
		throw error;
	}
	if (result.status === "rejected") {
		throw errorCause(result.reason);
	}
	return result.value;
}

export const nativeArtefactSettingsIo: ArtefactSettingsIo = {
	read: async (path, maximumBytes): Promise<Uint8Array | undefined> => {
		const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
			(error: unknown): FileHandle | undefined => {
				if (hasFileErrorCode(error, "ENOENT")) {
					return undefined;
				}
				throw error;
			},
		);
		if (!handle) {
			return undefined;
		}
		return withSettingsCleanup(
			async () => {
				const stat = await handle.stat();
				if (!stat.isFile()) {
					throw new InputValidationError("Artefact settings must be a regular file.");
				}
				return readBounded(handle, new Uint8Array(maximumBytes + 1));
			},
			() => handle.close(),
		);
	},
	write: async (path, text) => {
		const directory = dirname(path);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const temporary = await mkdtemp(join(directory, ".artefacts-settings-"));
		await withSettingsCleanup(
			async () => {
				const staged = join(temporary, "artefacts.json");
				await writeFile(staged, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
				await rename(staged, path);
			},
			() => rm(temporary, { recursive: true, force: true }),
		);
	},
};
