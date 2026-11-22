import { constants } from "node:fs";
import type { Dir, Stats } from "node:fs";
import { lstat, open, opendir as openNativeDirectory } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import pMap from "p-map";

import type { Format } from "../api/types.ts";
import { checkDraftPaths, DraftDirectoryLimitError, DraftSourceChangedError } from "../domain/draft.ts";
import { normaliseFilePath } from "../domain/file-path.ts";
import { fixedDataFields, InputLimitError, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { OwnedFiles } from "../domain/owned-files.ts";
import type { CapturedFile, FileInputLimits } from "../domain/owned-files.ts";
import { UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { errorCause, StorageIoError } from "./errors.ts";
import type { ManagedDirectory } from "./managed-descendants.ts";
import { byteDigest, readBounded, withClosedHandle } from "./sealed-tree-io.ts";
import { checkTreeCancellation, requireSameFile } from "./sealed-tree.ts";

// Node supports raw directory names, but @types/node omits this encoding overload.
declare module "node:fs/promises" {
	function opendir(path: string, options: { readonly encoding: "buffer"; readonly bufferSize: number }): Promise<Dir>;
}

export interface DraftDirectoryReader {
	readonly readName: () => Promise<unknown>;
	readonly close: () => Promise<void>;
}

export interface DraftSourceIo {
	readonly lstat: (path: string) => Promise<Stats>;
	readonly openRead: (path: string) => Promise<FileHandle>;
	readonly openDirectory: (path: string) => Promise<DraftDirectoryReader>;
}

export const nodeDraftSourceIo: DraftSourceIo = {
	lstat,
	openRead: (path) => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
	openDirectory: async (path) => {
		const directory = await openNativeDirectory(path, { encoding: "buffer", bufferSize: 32 });
		return {
			readName: async () => {
				const entry = await directory.read();
				return entry?.name;
			},
			close: () => directory.close(),
		};
	},
};

export interface DraftDirectoryLimits {
	readonly entries: number;
	readonly depth: number;
}

export const DEFAULT_DRAFT_DIRECTORY_LIMITS: DraftDirectoryLimits = Object.freeze({ entries: 4096, depth: 32 });

export function parseDraftDirectoryLimits(value: unknown): DraftDirectoryLimits {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["entries", "depth"]]);
		const entries = fields.get("entries");
		const depth = fields.get("depth");
		if (
			typeof entries !== "number" ||
			!Number.isSafeInteger(entries) ||
			entries < 1 ||
			typeof depth !== "number" ||
			!Number.isSafeInteger(depth) ||
			depth < 1 ||
			depth > 64
		) {
			throw new InputValidationError("Invalid draft directory bounds");
		}
		return { entries, depth };
	});
}

interface Entry {
	readonly relative: string;
	readonly path: string;
	readonly stat: Readonly<Stats>;
	readonly ancestors: readonly Entry[];
	readonly directory: boolean;
	readonly sha256?: string;
}

async function ioAt<Value>(path: string, use: () => Promise<Value>): Promise<Value> {
	try {
		return await use();
	} catch (error) {
		throw new StorageIoError(path, errorCause(error));
	}
}

function same(entry: Entry, stat: Readonly<Stats>): void {
	try {
		requireSameFile(entry.path, entry.stat, stat);
	} catch (error) {
		throw new DraftSourceChangedError(entry.path, { cause: errorCause(error) });
	}
}

function safe(path: string, stat: Readonly<Stats>, device: number): void {
	if (stat.dev !== device || stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) {
		throw new UnsafeStoreEntryError(path);
	}
}

async function verify(entry: Entry, io: DraftSourceIo): Promise<void> {
	const stat = await ioAt(entry.path, () => io.lstat(entry.path));
	safe(entry.path, stat, entry.stat.dev);
	same(entry, stat);
}

async function ancestors(entry: Entry, io: DraftSourceIo): Promise<void> {
	await pMap(entry.ancestors, (ancestor) => verify(ancestor, io), { concurrency: 1 });
}

function nativeName(value: unknown): string {
	if (!(value instanceof Uint8Array)) {
		throw new InputValidationError("Expected native filename bytes");
	}
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
	} catch (error) {
		throw new InputValidationError("Invalid UTF-8 draft filename", { cause: errorCause(error) });
	}
}

function names(reader: DraftDirectoryReader, path: string): AsyncIterable<unknown> {
	return {
		[Symbol.asyncIterator]: () => ({
			next: async () => {
				const value = await ioAt(path, () => reader.readName());
				return { value, done: value === undefined };
			},
		}),
	};
}

/** Serial maps retain at most one directory or payload descriptor, including empty-directory forests. */
class DraftInventory {
	readonly #root: ManagedDirectory;
	readonly #limits: DraftDirectoryLimits;
	readonly #io: DraftSourceIo;
	readonly #signal: Readonly<AbortSignal> | undefined;
	readonly #capture: { readonly fileLimits: FileInputLimits; readonly keepBytes: boolean } | undefined;
	readonly entries: Entry[] = [];
	readonly files: CapturedFile[] = [];
	readonly #pending: Entry[] = [];
	readonly #seen = new Set<string>();
	#fileCount = 0;
	#totalBytes = 0;
	#device = 0;

	constructor(
		root: ManagedDirectory,
		limits: DraftDirectoryLimits,
		io: DraftSourceIo,
		signal: Readonly<AbortSignal> | undefined,
		capture?: { readonly fileLimits: FileInputLimits; readonly keepBytes: boolean },
	) {
		this.#root = root;
		this.#limits = limits;
		this.#io = io;
		this.#signal = signal;
		this.#capture = capture;
	}

	get totalBytes(): number {
		return this.#totalBytes;
	}

	async collect(): Promise<void> {
		checkTreeCancellation(this.#root.path, this.#signal);
		await this.#root.verify();
		const stat = await ioAt(this.#root.path, () => this.#io.lstat(this.#root.path));
		this.#device = stat.dev;
		const root: Entry = { relative: "", path: this.#root.path, stat, directory: true, ancestors: [] };
		this.entries.push(root);
		this.#pending.push(root);
		await pMap(this.#pending, (directory) => this.#directory(directory), { concurrency: 1 });
		await pMap(
			this.entries,
			async (entry) => {
				checkTreeCancellation(this.#root.path, this.#signal);
				await ancestors(entry, this.#io);
				await verify(entry, this.#io);
			},
			{ concurrency: 1 },
		);
		await this.#root.verify();
	}

	async #directory(directory: Entry): Promise<void> {
		checkTreeCancellation(this.#root.path, this.#signal);
		await this.#root.verify();
		await ancestors(directory, this.#io);
		await verify(directory, this.#io);
		const reader = await ioAt(directory.path, () => this.#io.openDirectory(directory.path));
		const children = await withClosedHandle(reader, () => this.#children(directory, reader));
		await ancestors(directory, this.#io);
		await verify(directory, this.#io);
		await pMap(
			children,
			async (entry) => {
				checkTreeCancellation(this.#root.path, this.#signal);
				if (entry.directory) {
					this.entries.push(entry);
					this.#pending.push(entry);
					return;
				}
				if (this.#capture) {
					await this.#file(entry, this.#capture.keepBytes);
				} else {
					this.entries.push(entry);
				}
			},
			{ concurrency: 1 },
		);
	}

	async #children(directory: Entry, reader: DraftDirectoryReader): Promise<readonly Entry[]> {
		const children: Entry[] = [];
		for await (const raw of names(reader, directory.path)) {
			checkTreeCancellation(this.#root.path, this.#signal);
			if (this.#seen.size === this.#limits.entries) {
				throw new DraftDirectoryLimitError("entries", this.#limits.entries, this.#seen.size + 1);
			}
			const name = nativeName(raw);
			if (!name || name.includes("/") || name === "." || name === "..") {
				throw new InputValidationError("Invalid draft directory entry");
			}
			const relative = directory.relative ? `${directory.relative}/${name}` : name;
			if (normaliseFilePath(relative) !== relative || this.#seen.has(relative)) {
				throw new InputValidationError("Duplicate or noncanonical draft entry");
			}
			this.#seen.add(relative);
			await ancestors(directory, this.#io);
			await verify(directory, this.#io);
			const path = join(this.#root.path, relative);
			const stat = await ioAt(path, () => this.#io.lstat(path));
			safe(path, stat, this.#device);
			const entry: Entry = {
				path,
				relative,
				stat,
				directory: stat.isDirectory(),
				ancestors: [...directory.ancestors, directory],
			};
			this.#bound(entry);
			children.push(entry);
		}
		return children;
	}

	#bound(entry: Entry): void {
		if (entry.directory) {
			const depth = entry.relative.split("/").length;
			if (depth > this.#limits.depth) {
				throw new DraftDirectoryLimitError("depth", this.#limits.depth, depth);
			}
			return;
		}
		const bytes = entry.stat.size;
		const total = this.#totalBytes + bytes;
		if (bytes < 0 || !Number.isSafeInteger(bytes) || !Number.isSafeInteger(total)) {
			throw new InputValidationError("Draft payload size exceeds safe integer range");
		}
		this.#totalBytes = total;
		const fileLimits = this.#capture?.fileLimits;
		if (!fileLimits) {
			return;
		}
		this.#fileCount += 1;
		if (this.#fileCount > fileLimits.files) {
			throw new InputLimitError("files", fileLimits.files, this.#fileCount);
		}
		if (this.#totalBytes > fileLimits.versionBytes) {
			throw new InputLimitError("versionBytes", fileLimits.versionBytes, this.#totalBytes);
		}
	}

	async #file(entry: Entry, keepBytes: boolean): Promise<void> {
		await this.#root.verify();
		await ancestors(entry, this.#io);
		await verify(entry, this.#io);
		const handle = await ioAt(entry.path, () => this.#io.openRead(entry.path));
		const file = await withClosedHandle(handle, async () => {
			same(entry, await ioAt(entry.path, () => handle.stat()));
			const data = await ioAt(entry.path, () => readBounded(handle, entry.stat.size));
			if (data.byteLength !== entry.stat.size) {
				throw new DraftSourceChangedError(entry.path);
			}
			same(entry, await ioAt(entry.path, () => handle.stat()));
			return { info: { path: entry.relative, bytes: data.byteLength, sha256: byteDigest(data) }, data };
		});
		await ancestors(entry, this.#io);
		await verify(entry, this.#io);
		this.entries.push({ ...entry, sha256: file.info.sha256 });
		if (keepBytes) {
			this.files.push(file);
		}
	}
}

/** Internal only: Drafts supplies a checked managed envelope, never a caller-authored arbitrary read path. */
export async function collectDraftDirectory(
	root: ManagedDirectory,
	format: Format,
	fileLimits: FileInputLimits,
	limits: DraftDirectoryLimits,
	io: DraftSourceIo,
	signal?: Readonly<AbortSignal>,
): Promise<OwnedFiles> {
	const before = new DraftInventory(root, limits, io, signal, { fileLimits, keepBytes: true });
	await before.collect();
	const after = new DraftInventory(root, limits, io, signal, { fileLimits, keepBytes: false });
	await after.collect();
	compareInventories(root.path, before.entries, after.entries);
	const files = before.files.toSorted((left, right) => {
		if (left.info.path === right.info.path) {
			return 0;
		}
		return left.info.path < right.info.path ? -1 : 1;
	});
	checkDraftPaths(
		files.map((file) => file.info.path),
		format,
	);
	checkTreeCancellation(root.path, signal);
	return new OwnedFiles(
		files.map(({ info, data }) => ({ path: info.path, content: { kind: "bytes", data } })),
		fileLimits,
	);
}

export async function measureDraftDirectory(
	root: ManagedDirectory,
	format: Format,
	limits: DraftDirectoryLimits,
	io: DraftSourceIo,
	signal?: Readonly<AbortSignal>,
): Promise<{ readonly bytes: number; readonly entries: number }> {
	const before = new DraftInventory(root, limits, io, signal);
	await before.collect();
	const after = new DraftInventory(root, limits, io, signal);
	await after.collect();
	compareInventories(root.path, before.entries, after.entries);
	checkDraftPaths(
		before.entries.filter((entry) => !entry.directory).map((entry) => entry.relative),
		format,
	);
	checkTreeCancellation(root.path, signal);
	return { bytes: before.totalBytes, entries: before.entries.length - 1 };
}

function compareInventories(path: string, before: readonly Entry[], after: readonly Entry[]): void {
	const current = new Map(after.map((entry) => [entry.relative, entry]));
	if (before.length !== current.size) {
		throw new DraftSourceChangedError(path);
	}
	for (const entry of before) {
		const next = current.get(entry.relative);
		if (!next || entry.directory !== next.directory || entry.sha256 !== next.sha256) {
			throw new DraftSourceChangedError(entry.path);
		}
		same(entry, next.stat);
	}
}
