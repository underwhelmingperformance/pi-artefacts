import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join, posix } from "node:path";

import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import type { CaptureInventory } from "../domain/capture-inventory.ts";
import { DEFAULT_FILE_INPUT_LIMITS } from "../domain/owned-files.ts";
import { UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { errorCause, LockCancelledError, StorageIoError } from "./errors.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import { byteDigest, mapDrained, readBounded, withClosedHandle } from "./sealed-tree-io.ts";

export class TreeVerificationError extends Error {
	override readonly name = "TreeVerificationError";
	readonly path: string;
	constructor(path: string) {
		super("Sealed tree does not match its inventory");
		this.path = path;
	}
}

export interface TreeReadIo {
	readonly openRead: (path: string) => Promise<FileHandle>;
}

const nodeTreeReadIo: TreeReadIo = {
	openRead: (path) => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
};

interface TreeEntry {
	readonly path: string;
	readonly directory: boolean;
}

interface CheckedEntry extends TreeEntry {
	readonly stat: Readonly<Stats>;
}

export function checkTreeCancellation(path: string, signal?: Readonly<AbortSignal>): void {
	if (signal?.aborted === true) {
		throw new LockCancelledError(path, signal);
	}
}

async function inspect(entry: TreeEntry, device: number): Promise<CheckedEntry> {
	const stat = await lstat(entry.path).catch((error: unknown) => {
		throw new StorageIoError(entry.path, errorCause(error));
	});
	if (
		stat.dev !== device ||
		(stat.mode & 0o077) !== 0 ||
		stat.isSymbolicLink() ||
		(entry.directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
	) {
		throw new UnsafeStoreEntryError(entry.path);
	}
	return { ...entry, stat };
}

function identity(stat: Readonly<Stats>): string {
	return `${stat.dev}:${stat.ino}`;
}

export function requireSameFile(path: string, previous: Readonly<Stats>, current: Readonly<Stats>): void {
	if (
		identity(previous) !== identity(current) ||
		previous.mode !== current.mode ||
		previous.nlink !== current.nlink ||
		previous.size !== current.size ||
		previous.mtimeMs !== current.mtimeMs ||
		previous.ctimeMs !== current.ctimeMs
	) {
		throw new TreeVerificationError(path);
	}
}

function expectedEntries(root: string, inventory: CaptureInventory): readonly TreeEntry[] {
	const directories = new Set([root]);
	const files = inventory.files.map(({ path }) => {
		const segments = path.split("/");
		segments.pop();
		let parent = root;
		for (const segment of segments) {
			parent = join(parent, segment);
			directories.add(parent);
		}
		return { path: join(root, path), directory: false };
	});
	return [...Array.from(directories, (path) => ({ path, directory: true })), ...files];
}

async function exactDirectory(directory: CheckedEntry, entries: readonly CheckedEntry[]): Promise<void> {
	const children = entries.filter(
		(entry) => entry.path !== directory.path && posix.dirname(entry.path) === directory.path,
	);
	const expected = new Map(children.map((entry) => [identity(entry.stat), entry]));
	if (expected.size !== children.length) {
		throw new TreeVerificationError(directory.path);
	}
	const seen = new Set<string>();
	const admitted = await ManagedDirectory.admit(directory.path);
	await admitted.inspectEntries(children.length + 1, async (name) => {
		const path = join(directory.path, name);
		const actual = await lstat(path);
		const key = identity(actual);
		const entry = expected.get(key);
		if (!entry || seen.has(key)) {
			throw new TreeVerificationError(path);
		}
		requireSameFile(path, entry.stat, actual);
		seen.add(key);
	});
	if (seen.size !== expected.size) {
		throw new TreeVerificationError(directory.path);
	}
}

async function verifyTree(
	directory: ManagedDirectory,
	inventory: CaptureInventory,
	signal: Readonly<AbortSignal> | undefined,
	io: TreeReadIo,
): Promise<VerifiedTreeRead> {
	checkTreeCancellation(directory.path, signal);
	await directory.verify();
	const rootStat = await lstat(directory.path);
	const entries = await mapDrained(expectedEntries(directory.path, inventory), (entry) => inspect(entry, rootStat.dev));
	await mapDrained(
		entries.filter((entry) => entry.directory),
		(entry) => exactDirectory(entry, entries),
	);
	const byPath = new Map(entries.map((entry) => [entry.path, entry]));
	const files = await mapDrained(inventory.files, async (file) => {
		checkTreeCancellation(directory.path, signal);
		const path = join(directory.path, file.path);
		const entry = byPath.get(path);
		if (!entry || entry.stat.size !== file.bytes) {
			throw new TreeVerificationError(path);
		}
		const handle = await io.openRead(path);
		return withClosedHandle(handle, async () => {
			requireSameFile(path, entry.stat, await handle.stat());
			const data = await readBounded(handle, file.bytes);
			if (data.byteLength !== file.bytes || byteDigest(data) !== file.sha256) {
				throw new TreeVerificationError(path);
			}
			requireSameFile(path, entry.stat, await handle.stat());
			return { path: file.path, data };
		});
	});
	await mapDrained(entries, async (entry) => {
		const current = await inspect(entry, rootStat.dev);
		requireSameFile(entry.path, entry.stat, current.stat);
	});
	await directory.verify();
	checkTreeCancellation(directory.path, signal);
	return { inventory, files };
}

export interface VerifiedTreeRead {
	readonly inventory: CaptureInventory;
	readonly files: readonly { readonly path: string; readonly data: Uint8Array }[];
}

/** Reads and verifies the exact detached bytes returned, under the caller's pin/lifetime admission. */
export function readSealedTree(
	directory: ManagedDirectory,
	value: unknown,
	limits: unknown = DEFAULT_FILE_INPUT_LIMITS,
	signal?: Readonly<AbortSignal>,
	io: TreeReadIo = nodeTreeReadIo,
): Promise<VerifiedTreeRead> {
	return verifyTree(directory, parseCaptureInventory(value, limits), signal, io);
}

/** Requires caller admission and serialisation through completion. No writes or repairs are performed. */
export function verifySealedTree(
	directory: ManagedDirectory,
	value: unknown,
	limits: unknown = DEFAULT_FILE_INPUT_LIMITS,
	signal?: Readonly<AbortSignal>,
	io: TreeReadIo = nodeTreeReadIo,
): Promise<CaptureInventory> {
	const inventory = parseCaptureInventory(value, limits);
	return verifyTree(directory, inventory, signal, io).then((result) => result.inventory);
}
