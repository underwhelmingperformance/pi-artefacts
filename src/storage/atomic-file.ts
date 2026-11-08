import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { isAbsolute, join } from "node:path";

import { AtomicFileError, hasFileErrorCode } from "./atomic-errors.ts";
import { nodeAtomicFileIo } from "./atomic-file-io.ts";
import type { AtomicFileHandle, AtomicFileIo, AtomicFileStat } from "./atomic-file-io.ts";

export interface AtomicFileData {
	readonly path: string;
	readonly bytes: number;
	readonly sha256: string;
}

export interface AtomicFileOptions {
	readonly signal?: Readonly<Pick<AbortSignal, "aborted" | "reason">>;
}

export type AtomicTextRead =
	| { readonly status: "missing" }
	| (AtomicFileData & { readonly status: "found"; readonly text: string });

// The caller admits and stabilises this directory and its ancestors, and holds
// its mutation fence until this promise settles. Names address direct children.
function filePath(root: string, name: string): string {
	if (!isAbsolute(root) || !name || name === "." || name === ".." || /[/\\\0]/u.test(name)) {
		throw new AtomicFileError("invalid-name", root);
	}
	return join(root, name);
}

function checkCancellation(path: string, options: AtomicFileOptions): void {
	if (options.signal?.aborted === true) {
		throw new AtomicFileError("cancelled", path, { cause: options.signal.reason });
	}
}

function checkRegular(path: string, stat: AtomicFileStat): void {
	if (!stat.isFile() || stat.isSymbolicLink()) {
		throw new AtomicFileError("unsafe-source", path);
	}
}

function fileData(path: string, data: Readonly<Uint8Array>): AtomicFileData {
	return { path, bytes: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") };
}

function fileError(path: string, error: unknown): AtomicFileError {
	if (Error.isError(error)) {
		try {
			if (error instanceof AtomicFileError) {
				return error;
			}
		} catch {
			// Even a native Error may have a hostile prototype chain.
		}
	}
	return new AtomicFileError("io", path, { cause: error });
}

async function failWithCleanup(
	path: string,
	error: unknown,
	handle: AtomicFileHandle | undefined,
	temporary: string | undefined,
	io: AtomicFileIo,
): Promise<never> {
	const primary = fileError(path, error);
	const failures: unknown[] = [primary];
	if (handle) {
		try {
			await handle.close();
		} catch (closeError) {
			failures.push(closeError);
		}
	}
	if (temporary !== undefined) {
		try {
			await io.unlink(temporary);
		} catch (unlinkError) {
			if (!hasFileErrorCode(unlinkError, "ENOENT")) {
				failures.push(unlinkError);
			}
		}
	}
	if (failures.length > 1) {
		throw new AtomicFileError(primary.kind, path, {
			cause: new AggregateError(failures, "Atomic file cleanup failed"),
		});
	}
	throw primary;
}

/**
 * Requires an admitted, stable directory and a caller-held mutation fence through settlement.
 * Atomic visibility only: no fsync/power-loss guarantee, locking or compare-and-swap.
 */
export function replaceAtomicText(
	root: string,
	name: string,
	text: string,
	options: AtomicFileOptions = {},
	io: AtomicFileIo = nodeAtomicFileIo,
): Promise<AtomicFileData> {
	return stageAndReplace(root, name, text, options, io, (temporary, path) => io.rename(temporary, path));
}

/** Stages and closes asynchronously, then invokes the caller's synchronous validation/rename/consumption sequence. */
export function finaliseAtomicText(
	root: string,
	name: string,
	text: string,
	finalise: (temporary: string, path: string) => void,
	options: AtomicFileOptions = {},
	io: AtomicFileIo = nodeAtomicFileIo,
): Promise<AtomicFileData> {
	return stageAndReplace(root, name, text, options, io, finalise);
}

async function stageAndReplace(
	root: string,
	name: string,
	text: string,
	options: AtomicFileOptions,
	io: AtomicFileIo,
	commit: (temporary: string, path: string) => void | Promise<void>,
): Promise<AtomicFileData> {
	const path = filePath(root, name);
	checkCancellation(path, options);
	const data = new TextEncoder().encode(text);
	const receipt = fileData(path, data);
	let handle: AtomicFileHandle | undefined = undefined;
	let temporary: string | undefined = undefined;
	try {
		try {
			checkRegular(path, await io.lstat(path));
		} catch (error) {
			if (!hasFileErrorCode(error, "ENOENT")) {
				throw error;
			}
		}
		checkCancellation(path, options);
		const candidate = join(root, `.atomic-${randomUUID()}.tmp`);
		handle = await io.open(
			candidate,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		temporary = candidate;
		await writeAll(path, handle, data, 0, options);
		await handle.close();
		handle = undefined;
		checkCancellation(path, options);
		await commit(temporary, path);
		// Rename is the commit point. No cancellation check or notification follows.
		return receipt;
	} catch (error) {
		return failWithCleanup(path, error, handle, temporary, io);
	}
}

async function openRecord(path: string, io: AtomicFileIo): Promise<AtomicFileHandle | undefined> {
	try {
		checkRegular(path, await io.lstat(path));
		return await io.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (hasFileErrorCode(error, "ENOENT")) {
			return undefined;
		}
		throw error;
	}
}

/** Reads a direct child of an admitted, stable directory; external in-place writers are not made transactional. */
export async function readAtomicText(
	root: string,
	name: string,
	maxBytes: number,
	options: AtomicFileOptions = {},
	io: AtomicFileIo = nodeAtomicFileIo,
): Promise<AtomicTextRead> {
	const path = filePath(root, name);
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes === Number.MAX_SAFE_INTEGER) {
		throw new AtomicFileError("limit", path);
	}
	checkCancellation(path, options);
	let handle: AtomicFileHandle | undefined = undefined;
	try {
		handle = await openRecord(path, io);
		if (!handle) {
			checkCancellation(path, options);
			return { status: "missing" };
		}
		const stat = await handle.stat();
		checkRegular(path, stat);
		if (stat.size > maxBytes) {
			throw new AtomicFileError("limit", path);
		}
		const chunks = await readChunks(path, handle, maxBytes, options, {
			chunk: new Uint8Array(0),
			previous: undefined,
			bytes: 0,
		});
		const { bytes } = chunks;
		await handle.close();
		handle = undefined;
		checkCancellation(path, options);
		const data = new Uint8Array(bytes);
		let offset = bytes;
		let cursor: ReadChunks | undefined = chunks;
		while (cursor !== undefined) {
			offset -= cursor.chunk.byteLength;
			data.set(cursor.chunk, offset);
			cursor = cursor.previous;
		}
		let text = "";
		try {
			text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
		} catch (error) {
			throw new AtomicFileError("invalid-utf8", path, { cause: error });
		}
		return { status: "found", ...fileData(path, data), text };
	} catch (error) {
		return failWithCleanup(path, error, handle, undefined, io);
	}
}

async function writeAll(
	path: string,
	handle: AtomicFileHandle,
	data: Readonly<Uint8Array>,
	position: number,
	options: AtomicFileOptions,
): Promise<void> {
	checkCancellation(path, options);
	if (position === data.byteLength) {
		return;
	}
	const { bytesWritten } = await handle.write(data, position, data.byteLength - position, position);
	if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > data.byteLength - position) {
		throw new AtomicFileError("io", path);
	}
	return writeAll(path, handle, data, position + bytesWritten, options);
}

interface ReadChunks {
	readonly chunk: Readonly<Uint8Array>;
	readonly previous: ReadChunks | undefined;
	readonly bytes: number;
}

async function readChunks(
	path: string,
	handle: AtomicFileHandle,
	maxBytes: number,
	options: AtomicFileOptions,
	state: ReadChunks,
): Promise<ReadChunks> {
	checkCancellation(path, options);
	// Read one byte beyond the budget to detect growth, including empty files.
	const chunk = new Uint8Array(Math.min(65_536, maxBytes - state.bytes + 1));
	const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, state.bytes);
	if (bytesRead === 0) {
		return state;
	}
	if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > chunk.byteLength) {
		throw new AtomicFileError("io", path);
	}
	const bytes = state.bytes + bytesRead;
	if (bytes > maxBytes) {
		throw new AtomicFileError("limit", path);
	}
	return readChunks(path, handle, maxBytes, options, {
		chunk: bytesRead === chunk.byteLength ? chunk : chunk.slice(0, bytesRead),
		previous: state,
		bytes,
	});
}
