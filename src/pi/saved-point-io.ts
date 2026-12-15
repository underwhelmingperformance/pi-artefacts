import { closeSync, constants, lstatSync, openSync, readSync, realpathSync, statfsSync } from "node:fs";
import { lstat, open, realpath, statfs } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

import { UnsupportedFilesystemError } from "../storage/errors.ts";
import { readBounded, withClosedHandle } from "../storage/sealed-tree-io.ts";
import { createLinuxPiSavedPointIo } from "./linux-saved-point-io.ts";
import { LinuxSavedPointStatx } from "./linux-saved-point-stat.ts";

const namedFileAtFence = { realpath: realpathSync.native, lstat: lstatSync };
const linuxFileAtFence = { open: openSync, close: closeSync, statfs: statfsSync, read: readSync };
const linuxMountinfo = "/proc/self/mountinfo";
// O_PATH on Linux x64 and arm64.
const linuxPathOnly = 0o1000_0000;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface PiSavedPointStat {
	readonly isFile: () => boolean;
	readonly dev: bigint;
	readonly ino: bigint;
	readonly birthtimeNs: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
	readonly mountId?: bigint;
}

export interface PiSavedPointNamedFile {
	readonly canonicalPath: string;
	readonly stat: PiSavedPointStat;
}

export interface PiSavedPointDescriptor {
	readonly stat: () => Promise<PiSavedPointStat>;
	readonly read: (maximum: number) => Promise<Uint8Array>;
	readonly close: () => Promise<void>;
}

export interface PiSavedPointIo {
	readonly inspect: (path: string) => Promise<PiSavedPointNamedFile>;
	readonly admit: (path: string) => Promise<void>;
	readonly open: (path: string) => Promise<PiSavedPointDescriptor>;
	readonly inspectAtFence: (path: string) => PiSavedPointNamedFile;
}

async function readChunk(handle: FileHandle, maximum: number): Promise<Uint8Array> {
	const { bytesRead, buffer } = await handle.read(new Uint8Array(maximum));
	return buffer.subarray(0, bytesRead);
}

const darwinPiSavedPointIo: PiSavedPointIo = {
	inspect: async (path) => ({ canonicalPath: await realpath(path), stat: await lstat(path, { bigint: true }) }),
	admit: async (path) => {
		// Store admission tests locking/rename, not whether Node reports a genuine, stable birth time.
		if (process.platform !== "darwin") {
			throw new UnsupportedFilesystemError(path, process.platform, "unknown");
		}
		const { DarwinFilesystem } = await import("../storage/darwin-filesystem.ts");
		const { local, filesystem } = await DarwinFilesystem.probe(path);
		if (!local || filesystem !== "apfs") {
			throw new UnsupportedFilesystemError(path, process.platform, local ? filesystem : "unknown");
		}
	},
	open: async (path) => {
		const descriptor = await open(path, readFlags);
		return {
			stat: () => descriptor.stat({ bigint: true }),
			read: (maximum) => readChunk(descriptor, maximum),
			close: () => descriptor.close(),
		};
	},
	inspectAtFence: (path) => {
		if (process.platform !== "darwin") {
			throw new UnsupportedFilesystemError(path, process.platform, "unknown");
		}
		return {
			canonicalPath: namedFileAtFence.realpath(path),
			stat: namedFileAtFence.lstat(path, { bigint: true }),
		};
	},
};

function openLinuxFileAtFence(path: string, flags: number): Disposable & { readonly fd: number } {
	const fd = linuxFileAtFence.open(path, flags);
	return {
		fd,
		[Symbol.dispose]: () => {
			linuxFileAtFence.close(fd);
		},
	};
}

export const nodePiSavedPointIo: PiSavedPointIo =
	process.platform === "linux"
		? createLinuxPiSavedPointIo({
				realpath,
				realpathAtFence: namedFileAtFence.realpath,
				openNamed: (path) => {
					LinuxSavedPointStatx.forPath(path);
					return open(path, linuxPathOnly | constants.O_NOFOLLOW);
				},
				openNamedAtFence: (path) => {
					LinuxSavedPointStatx.forPath(path);
					return openLinuxFileAtFence(path, linuxPathOnly | constants.O_NOFOLLOW);
				},
				open: async (path) => {
					const handle = await open(path, readFlags);
					return {
						fd: handle.fd,
						read: (maximum) => readChunk(handle, maximum),
						close: () => handle.close(),
					};
				},
				statx: {
					stat: (path, fd) => LinuxSavedPointStatx.forPath(path).stat(path, fd),
					statAtFence: (path, fd) => LinuxSavedPointStatx.forPath(path).statAtFence(path, fd),
				},
				// Follow the owned O_PATH descriptor's procfs link so magic comes from the sampled mount, even for file bind mounts.
				statfs: async (fd) => {
					const { type } = await statfs(`/proc/self/fd/${fd}`);
					return type;
				},
				statfsAtFence: (fd) => linuxFileAtFence.statfs(`/proc/self/fd/${fd}`).type,
				readMountinfo: async (maximum) => {
					const handle = await open(linuxMountinfo, readFlags);
					return withClosedHandle(handle, () => readBounded(handle, maximum));
				},
				openMountinfoAtFence: () => {
					const handle = openLinuxFileAtFence(linuxMountinfo, readFlags);
					return {
						read: (buffer) => linuxFileAtFence.read(handle.fd, buffer),
						[Symbol.dispose]: handle[Symbol.dispose],
					};
				},
			})
		: darwinPiSavedPointIo;
