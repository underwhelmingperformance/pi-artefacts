import { readFile, realpath as hostRealpath, stat as hostStat, statfs as hostStatfs } from "node:fs/promises";
import { sep } from "node:path";

import type { DarwinFilesystem } from "./darwin-filesystem.ts";
import { errorCause, StorageIoError, UnsupportedFilesystemError } from "./errors.ts";

export interface FilesystemProfile {
	readonly platform: string;
	readonly filesystem: string;
}

export type FilesystemProbe = (directory: string) => Promise<FilesystemProfile>;

export interface FilesystemProbeDependencies {
	readonly platform: string;
	readonly realpath: (directory: string) => Promise<string>;
	readonly stat: (directory: string) => Promise<{ readonly isDirectory: () => boolean }>;
	readonly statfs: (directory: string) => Promise<{ readonly type: number }>;
	readonly readMountinfo: () => Promise<string>;
	readonly probeDarwin: (directory: string) => ReturnType<DarwinFilesystem["probe"]>;
}

const profiles = new Map<string, readonly string[]>([
	["darwin", ["apfs", "hfs"]],
	["linux", ["ext4", "xfs", "btrfs", "tmpfs"]],
]);

const linuxMagic: Readonly<Record<string, number>> = {
	ext4: 0xef_53,
	xfs: 0x58_46_53_42,
	btrfs: 0x91_23_68_3e,
	tmpfs: 0x01_02_19_94,
};

export async function admitLocalFilesystem(
	directory: string,
	probe: FilesystemProbe = probeFilesystem,
): Promise<FilesystemProfile> {
	try {
		const profile = await probe(directory);
		if (profiles.get(profile.platform)?.includes(profile.filesystem) !== true) {
			throw new UnsupportedFilesystemError(directory, profile.platform, profile.filesystem);
		}
		return profile;
	} catch (error) {
		if (error instanceof UnsupportedFilesystemError || error instanceof StorageIoError) {
			throw error;
		}
		throw new StorageIoError(directory, errorCause(error));
	}
}

export function createFilesystemProbe(dependencies: FilesystemProbeDependencies): FilesystemProbe {
	const { platform, realpath, stat, statfs, readMountinfo, probeDarwin } = dependencies;
	return async (directory) => {
		const canonical = await realpath(directory);
		const info = await stat(canonical);
		if (!info.isDirectory()) {
			throw new StorageIoError(directory, new Error("Storage root must be a directory"));
		}
		if (platform === "darwin") {
			try {
				const information = await probeDarwin(canonical);
				return { platform, filesystem: information.local ? information.filesystem : "unknown" };
			} catch (error) {
				throw new StorageIoError(directory, errorCause(error));
			}
		}
		if (platform !== "linux") {
			return { platform, filesystem: "unknown" };
		}
		const { type } = await statfs(canonical);
		// Statfs alone cannot distinguish ext4 from ext2/ext3, so require mount metadata too.
		const filesystem = linuxMountFilesystem(await readMountinfo(), canonical);
		return { platform, filesystem: matchesLinuxFilesystem(filesystem, type) ? filesystem : "unknown" };
	};
}

export const probeFilesystem: FilesystemProbe = createFilesystemProbe({
	platform: process.platform,
	realpath: hostRealpath,
	stat: hostStat,
	statfs: hostStatfs,
	readMountinfo: () => readFile("/proc/self/mountinfo", "utf8"),
	probeDarwin: async (directory) => {
		const { DarwinFilesystem } = await import("./darwin-filesystem.ts");
		return DarwinFilesystem.probe(directory);
	},
});

export function matchesLinuxFilesystem(filesystem: string, type: number): boolean {
	return linuxMagic[filesystem] === type;
}

export function linuxMountFilesystem(mountinfo: string, directory: string): string {
	let longest = -1;
	let filesystem = "unknown";
	for (const line of mountinfo.split("\n")) {
		const [mount, details] = line.split(" - ");
		const encodedPath = mount?.split(" ")[4];
		const candidate = details?.split(" ")[0];
		if (encodedPath === undefined || encodedPath === "" || candidate === undefined || candidate === "") {
			continue;
		}
		const path = encodedPath.replaceAll(/\\(?<octal>[0-7]{3})/gu, (_match: string, octal: string) =>
			String.fromCodePoint(Number.parseInt(octal, 8)),
		);
		const matches = directory === path || directory.startsWith(path.endsWith(sep) ? path : `${path}${sep}`);
		if (matches && path.length > longest) {
			longest = path.length;
			filesystem = candidate;
		} else if (matches && path.length === longest) {
			filesystem = "unknown";
		}
	}
	return filesystem;
}
