/// <reference lib="esnext.error" />

import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, posix } from "node:path";

import { normaliseFilePath } from "../domain/file-path.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { FileTreeCollisionError, FileTreeIoError } from "./file-tree-errors.ts";

export interface FileTreeIo {
	readonly createDirectory: (path: string) => Promise<void>;
	readonly openExclusive: (path: string) => Promise<FileHandle>;
}

const nodeFileTreeIo: FileTreeIo = {
	createDirectory: async (path) => {
		await mkdir(path, { mode: 0o700 });
	},
	openExclusive: (path) =>
		open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600),
};

function pathError(path: string, error: unknown): FileTreeIoError {
	if (Error.isError(error)) {
		try {
			if (error instanceof FileTreeIoError) {
				return error;
			}
			if (hasFileErrorCode(error, "EEXIST")) {
				return new FileTreeCollisionError(path, error);
			}
		} catch {
			// Native errors can still have hostile prototypes or code accessors.
		}
		return new FileTreeIoError(path, error);
	}
	return new FileTreeIoError(path, new Error("Filesystem operation threw a non-Error value.", { cause: error }));
}

/**
 * Requires an admitted, stable, private, initially empty root and its mutation fence through settlement.
 * The caller awaits all operations and closes returned handles before releasing the fence.
 */
export class FileTreeDestination {
	readonly #directories = new Map<string, Promise<string>>();
	readonly #io: FileTreeIo;

	constructor(root: string, io: FileTreeIo = nodeFileTreeIo) {
		if (!isAbsolute(root)) {
			throw new TypeError("The destination root must be absolute.");
		}
		this.#directories.set(".", Promise.resolve(root));
		this.#io = io;
	}

	async openFile(value: unknown): Promise<FileHandle> {
		const path = normaliseFilePath(value);
		try {
			const parent = await this.#directory(posix.dirname(path));
			return await this.#io.openExclusive(join(parent, posix.basename(path)));
		} catch (error) {
			throw pathError(path, error);
		}
	}

	#directory(path: string): Promise<string> {
		const existing = this.#directories.get(path);
		if (existing) {
			return existing;
		}
		const pending = this.#createDirectory(path);
		this.#directories.set(path, pending);
		return pending;
	}

	async #createDirectory(path: string): Promise<string> {
		try {
			const parent = await this.#directory(posix.dirname(path));
			const destination = join(parent, posix.basename(path));
			await this.#io.createDirectory(destination);
			return destination;
		} catch (error) {
			throw pathError(path, error);
		}
	}
}
