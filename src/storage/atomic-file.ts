import { Buffer } from "node:buffer";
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

interface AtomicReadOptions extends AtomicFileOptions {
	readonly checkOpened?: (handle: AtomicFileHandle) => Promise<void>;
}

type AtomicByteRead = { readonly status: "missing" } | (AtomicFileData & { readonly status: "found" });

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

/**
 * Stages and closes asynchronously before the caller finalises the file synchronously.
 * Each streamed part must be well-formed on its own because the encoder processes each part separately.
 */
export function finaliseAtomicText(
	root: string,
	name: string,
	text: string | AsyncIterable<string>,
	finalise: (temporary: string, path: string, data: AtomicFileData) => void,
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
	text: string | AsyncIterable<string>,
	options: AtomicTextWriteOptions,
	io: AtomicFileIo,
	commit: (temporary: string, path: string, data: AtomicFileData) => void | Promise<void>,
): Promise<AtomicFileData> {
	const { cleanupStaged, verifyStagedText } = options;
	const path = filePath(root, name);
	checkCancellation(path, options);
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
		const receipt = await writeText(path, handle, text, options);
		await handle.close();
		handle = undefined;
		if (ownsTemporary && !(await ownsTemporary())) {
			throw new AtomicFileError("unsafe-source", candidate);
		}
		checkCancellation(path, options);
		const checkOpened = typeof verifyStagedText === "function" ? verifyStagedText : undefined;
		const readOptions = checkOpened === undefined ? options : { ...options, checkOpened };
		if (typeof text !== "string") {
			const staged = await readRecord(root, basename(temporary), receipt.bytes, readOptions, io);
			if (staged.status !== "found" || staged.bytes !== receipt.bytes || staged.sha256 !== receipt.sha256) {
				throw new AtomicFileError("io", path);
			}
		} else if (verifyStagedText === true || checkOpened) {
			const staged = await readAtomicText(root, basename(temporary), receipt.bytes, readOptions, io);
			// Strict UTF-8 decoding preserves BOMs, so equal text proves equal encoded bytes.
			if (staged.status !== "found" || staged.text !== text.toWellFormed()) {
				throw new AtomicFileError("io", path);
			}
		}
		checkCancellation(path, options);
		await commit(temporary, path, receipt);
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
	options: AtomicReadOptions = {},
	io: AtomicFileIo = nodeAtomicFileIo,
): Promise<AtomicTextRead> {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes === Number.MAX_SAFE_INTEGER) {
		throw new AtomicFileError("limit", filePath(root, name));
	}
	const chunks: Uint8Array[] = [];
	const result = await readRecord(root, name, maxBytes, options, io, (chunk) => {
		chunks.push(chunk);
	});
	if (result.status === "missing") {
		return result;
	}
	const { path } = result;
	const data = Buffer.concat(chunks, result.bytes);
	try {
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
		return { ...result, text };
	} catch (error) {
		throw new AtomicFileError("invalid-utf8", path, { cause: error });
	}
}

/** Reads a direct child in bounded chunks through EOF, including bytes appended during the read. */
export function readAtomicBytes(
	root: string,
	name: string,
	consume: (chunk: Readonly<Uint8Array>) => void,
	options: AtomicReadOptions = {},
	io: AtomicFileIo = nodeAtomicFileIo,
): Promise<AtomicByteRead> {
	return readRecord(root, name, Number.POSITIVE_INFINITY, options, io, consume);
}

async function readRecord(
	root: string,
	name: string,
	maxBytes: number,
	options: AtomicReadOptions,
	io: AtomicFileIo,
	consume?: (chunk: Readonly<Uint8Array>) => void,
): Promise<AtomicByteRead> {
	const path = filePath(root, name);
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
		const hash = createHash("sha256");
		let bytes = 0;
		for await (const chunk of readChunks(path, handle, maxBytes, options)) {
			checkCancellation(path, options);
			hash.update(chunk);
			bytes += chunk.byteLength;
			consume?.(chunk);
		}
		await handle.close();
		handle = undefined;
		checkCancellation(path, options);
		return { status: "found", path, bytes, sha256: hash.digest("hex") };
	} catch (error) {
		return failWithCleanup(path, error, handle, undefined, io);
	}
}

async function writeText(
	path: string,
	handle: AtomicFileHandle,
	text: string | AsyncIterable<string>,
	options: AtomicFileOptions,
): Promise<AtomicFileData> {
	checkCancellation(path, options);
	const encoder = new TextEncoder();
	const hash = createHash("sha256");
	let bytes = 0;
	for await (const part of typeof text === "string" ? [text] : text) {
		checkCancellation(path, options);
		const data = encoder.encode(part);
		hash.update(data);
		await writeAll(path, handle, data, bytes, options);
		bytes += data.byteLength;
	}
	return { path, bytes, sha256: hash.digest("hex") };
}

async function writeAll(
	path: string,
	handle: AtomicFileHandle,
	data: Readonly<Uint8Array>,
	position: number,
	options: AtomicFileOptions,
	offset = 0,
): Promise<void> {
	checkCancellation(path, options);
	if (offset === data.byteLength) {
		return;
	}
	const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset, position + offset);
	if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > data.byteLength - offset) {
		throw new AtomicFileError("io", path);
	}
	return writeAll(path, handle, data, position, options, offset + bytesWritten);
}

function readChunks(
	path: string,
	handle: AtomicFileHandle,
	maxBytes: number,
	options: AtomicFileOptions,
): AsyncIterable<Uint8Array> {
	let position = 0;
	async function next(): Promise<IteratorResult<Uint8Array>> {
		checkCancellation(path, options);
		// Read one byte beyond the budget to detect growth, including empty files.
		const chunk = new Uint8Array(Math.min(65_536, maxBytes - position + 1));
		const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, position);
		if (bytesRead === 0) {
			return { done: true, value: undefined };
		}
		if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > chunk.byteLength) {
			throw new AtomicFileError("io", path);
		}
		position += bytesRead;
		if (position > maxBytes) {
			throw new AtomicFileError("limit", path);
		}
		return { done: false, value: bytesRead === chunk.byteLength ? chunk : chunk.slice(0, bytesRead) };
	}
	return { [Symbol.asyncIterator]: () => ({ next }) };
}
