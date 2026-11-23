import { lstatSync, renameSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";

export interface AtomicFileStat {
	readonly size: number;
	readonly isFile: () => boolean;
	readonly isSymbolicLink: () => boolean;
}

export type AtomicFileIdentityStat = Pick<BigIntStats, "dev" | "ino" | "mode" | "nlink" | "isFile" | "isSymbolicLink">;

export interface AtomicFileHandle {
	readonly fd: number;
	readonly stat: () => Promise<AtomicFileStat>;
	readonly statBigInt: () => Promise<BigIntStats>;
	readonly read: (
		buffer: Readonly<Uint8Array>,
		offset: number,
		length: number,
		position: number,
	) => Promise<{ readonly bytesRead: number }>;
	readonly write: (
		buffer: Readonly<Uint8Array>,
		offset: number,
		length: number,
		position: number,
	) => Promise<{ readonly bytesWritten: number }>;
	readonly close: () => Promise<void>;
}

export interface AtomicFileIo {
	readonly lstat: (path: string) => Promise<AtomicFileStat>;
	readonly open: (path: string, flags: number, mode?: number) => Promise<AtomicFileHandle>;
	readonly rename: (source: string, destination: string) => Promise<void>;
	readonly unlink: (path: string) => Promise<void>;
}

// Only bounded metadata admission and commit may run synchronously between the final guard and rename/consumption.
export const nodeAtomicMetadataIo = Object.freeze({ lstat: lstatSync, rename: renameSync });

export const nodeAtomicFileIo: AtomicFileIo = {
	lstat,
	open: async (path, flags, mode) => {
		const handle = await open(path, flags, mode);
		return {
			fd: handle.fd,
			stat: () => handle.stat(),
			statBigInt: () => handle.stat({ bigint: true }),
			read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
			write: (buffer, offset, length, position) => handle.write(buffer, offset, length, position),
			close: () => handle.close(),
		};
	},
	rename,
	unlink,
};
