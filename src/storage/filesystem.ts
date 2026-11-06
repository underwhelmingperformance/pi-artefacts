import { execFile } from "node:child_process";
import { readFile, realpath as hostRealpath, stat as hostStat, statfs as hostStatfs } from "node:fs/promises";
import { sep } from "node:path";
import { promisify } from "node:util";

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
	readonly execute: (
		file: string,
		args: readonly string[],
		options: {
			readonly encoding: "utf8";
			readonly timeout: number;
			readonly maxBuffer: number;
			readonly env: Readonly<Record<string, string>>;
		},
	) => Promise<{ readonly stdout: string }>;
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
	const { platform, realpath, stat, statfs, readMountinfo, execute } = dependencies;
	return async (directory) => {
		const canonical = await realpath(directory);
		const info = await stat(canonical);
		if (!info.isDirectory()) {
			throw new StorageIoError(directory, new Error("Storage root must be a directory"));
		}
		if (platform === "darwin") {
			try {
				// Darwin's f_type is dynamic; df -Y emits the kernel's f_fstypename instead.
				const { stdout } = await execute("/bin/df", ["--libxo", "json", "-n", "-l", "-Y", "--", canonical], {
					encoding: "utf8",
					timeout: 5000,
					maxBuffer: 16_384,
					env: { LC_ALL: "C" },
				});
				return { platform, filesystem: darwinFilesystem(stdout) };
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
		return { platform, filesystem: linuxMagic[filesystem] === type ? filesystem : "unknown" };
	};
}

export const probeFilesystem: FilesystemProbe = createFilesystemProbe({
	platform: process.platform,
	realpath: hostRealpath,
	stat: hostStat,
	statfs: hostStatfs,
	readMountinfo: () => readFile("/proc/self/mountinfo", "utf8"),
	execute: (file, args, options) => {
		if (!hasPromiseExecFile(execFile)) {
			throw new Error("Node execFile promise implementation is unavailable");
		}
		return execFile[promisify.custom](file, args, options);
	},
});

function hasPromiseExecFile(
	execute: Readonly<typeof execFile>,
): execute is typeof execFile & { readonly [promisify.custom]: typeof execFile.__promisify__ } {
	return promisify.custom in execute && typeof execute[promisify.custom] === "function";
}

function darwinFilesystem(output: string): string {
	const result: unknown = JSON.parse(output);
	if (typeof result !== "object" || result === null || !("storage-system-information" in result)) {
		return "unknown";
	}
	const information = result["storage-system-information"];
	if (typeof information !== "object" || information === null || !("filesystem" in information)) {
		return "unknown";
	}
	const filesystems: unknown = information.filesystem;
	if (!Array.isArray(filesystems) || filesystems.length !== 1) {
		return "unknown";
	}
	const filesystem: unknown = filesystems[0];
	if (typeof filesystem !== "object" || filesystem === null || !("type" in filesystem)) {
		return "unknown";
	}
	if (typeof filesystem.type !== "string") {
		return "unknown";
	}
	// Libxo JSON retains df's display field padding, including trailing ASCII spaces.
	const name = filesystem.type.replace(/ +$/u, "");
	return /^[a-z0-9_]+$/u.test(name) ? name : "unknown";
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
