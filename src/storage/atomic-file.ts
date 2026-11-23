import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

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

interface AtomicTextWriteOptions extends AtomicFileOptions {
	// A caller-supplied slot must be absent under the caller's mutation fence.
	readonly stagingName?: string;
	readonly checkStaged?: (handle: AtomicFileHandle) => Promise<(() => Promise<boolean>) | void>;
	// A callback authenticates the descriptor before it supplies the staged text evidence.
	readonly verifyStagedText?: boolean | ((handle: AtomicFileHandle) => Promise<void>);
	// A caller-owned cleanup must check identity even if stage admission failed before writing.
	readonly cleanupStaged?: AtomicFileIo["unlink"];
	// The caller owns stage retirement when it must prove the rename outcome first.
	readonly retainStageOnFailure?: boolean;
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
	ownsTemporary?: () => Promise<boolean>,
	unlink: AtomicFileIo["unlink"] = (entry) => io.unlink(entry),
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
			if (!ownsTemporary || (await ownsTemporary())) {
				await unlink(temporary);
			}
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
	options: AtomicTextWriteOptions = {},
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
	options: AtomicTextWriteOptions = {},
	io: AtomicFileIo = nodeAtomicFileIo,
): Promise<AtomicFileData> {
	return stageAndReplace(root, name, text, options, io, finalise);
}

/** Writes a caller-authenticated reserved stage without unlinking it on failure. */
export async function finaliseReservedAtomicText(
	root: string,
	name: string,
	stageName: string,
	text: string,
	finalise: (temporary: string, path: string) => void,
	options: AtomicFileOptions & {
		readonly checkOpened: (handle: AtomicFileHandle) => Promise<() => Promise<void>>;
	},
	io: AtomicFileIo = nodeAtomicFileIo,
): Promise<void> {
	const path = filePath(root, name);
	const stage = filePath(root, stageName);
	if (stage === path) {
		throw new AtomicFileError("invalid-name", stage);
	}
	const data = new TextEncoder().encode(text);
	let handle: AtomicFileHandle | undefined = undefined;
	try {
		checkCancellation(path, options);
		handle = await io.open(stage, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const verifyStage = await options.checkOpened(handle);
		const stat = await handle.stat();
		checkRegular(stage, stat);
		if (stat.size > data.byteLength) {
			throw new AtomicFileError("limit", stage);
		}
		await writeAll(path, handle, data, 0, options);
		await handle.close();
		handle = undefined;
		await verifyStage();
		checkCancellation(path, options);
		finalise(stage, path);
	} catch (error) {
		await failWithCleanup(path, error, handle, undefined, io);
	}
}

async function stageAndReplace(
	root: string,
	name: string,
	text: string,
	options: AtomicTextWriteOptions,
	io: AtomicFileIo,
	commit: (temporary: string, path: string) => void | Promise<void>,
): Promise<AtomicFileData> {
	const { cleanupStaged, verifyStagedText } = options;
	const path = filePath(root, name);
	checkCancellation(path, options);
	const data = new TextEncoder().encode(text);
	const receipt = fileData(path, data);
	let handle: AtomicFileHandle | undefined = undefined;
	let temporary: string | undefined = undefined;
	let ownsTemporary: (() => Promise<boolean>) | undefined = undefined;
	try {
		try {
			checkRegular(path, await io.lstat(path));
		} catch (error) {
			if (!hasFileErrorCode(error, "ENOENT")) {
				throw error;
			}
		}
		checkCancellation(path, options);
		const candidate = filePath(root, options.stagingName ?? `.atomic-${randomUUID()}.tmp`);
		if (candidate === path) {
			throw new AtomicFileError("invalid-name", candidate);
		}
		handle = await io.open(
			candidate,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		temporary = candidate;
		if (options.checkStaged) {
			ownsTemporary = (await options.checkStaged(handle)) ?? undefined;
		}
		await writeAll(path, handle, data, 0, options);
		await handle.close();
		handle = undefined;
		if (ownsTemporary && !(await ownsTemporary())) {
			throw new AtomicFileError("unsafe-source", candidate);
		}
		checkCancellation(path, options);
		const checkOpened = typeof verifyStagedText === "function" ? verifyStagedText : undefined;
		if (verifyStagedText === true || checkOpened) {
			const staged = await readAtomicText(
				root,
				basename(temporary),
				receipt.bytes,
				checkOpened === undefined ? options : { ...options, checkOpened },
				io,
			);
			// Strict UTF-8 decoding preserves BOMs, so equal text proves equal encoded bytes.
			if (staged.status !== "found" || staged.text !== text.toWellFormed()) {
				throw new AtomicFileError("io", path);
			}
			checkCancellation(path, options);
		}
		await commit(temporary, path);
		// Rename is the commit point. No cancellation check or notification follows.
		return receipt;
	} catch (error) {
		const rollback =
			options.retainStageOnFailure === true || (options.checkStaged && !ownsTemporary && !cleanupStaged)
				? undefined
				: temporary;
		return failWithCleanup(path, error, handle, rollback, io, ownsTemporary, cleanupStaged);
	}
}

async function openRecord(
	path: string,
	options: AtomicFileOptions,
	io: AtomicFileIo,
): Promise<AtomicFileHandle | undefined> {
	try {
		checkRegular(path, await io.lstat(path));
		checkCancellation(path, options);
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
	options: AtomicFileOptions & { readonly checkOpened?: (handle: AtomicFileHandle) => Promise<void> } = {},
	io: AtomicFileIo = nodeAtomicFileIo,
): Promise<AtomicTextRead> {
	const path = filePath(root, name);
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes === Number.MAX_SAFE_INTEGER) {
		throw new AtomicFileError("limit", path);
	}
	checkCancellation(path, options);
	let handle: AtomicFileHandle | undefined = undefined;
	try {
		handle = await openRecord(path, options, io);
		checkCancellation(path, options);
		if (!handle) {
			return { status: "missing" };
		}
		const stat = await handle.stat();
		checkRegular(path, stat);
		if (stat.size > maxBytes) {
			throw new AtomicFileError("limit", path);
		}
		if (options.checkOpened) {
			await options.checkOpened(handle);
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
