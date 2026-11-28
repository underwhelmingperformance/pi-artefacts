import { hasFileErrorCode } from "../storage/atomic-errors.ts";
import { errorCause, UnsupportedFilesystemError } from "../storage/errors.ts";
import { matchesLinuxFilesystem } from "../storage/filesystem.ts";
import { withClosedHandle } from "../storage/sealed-tree-io.ts";
import type { LinuxSavedPointStat, LinuxSavedPointStatx } from "./linux-saved-point-stat.ts";
import type { PiSavedPointDescriptor, PiSavedPointIo } from "./saved-point-io.ts";
import { PiSavedPointError } from "./saved-point.ts";

const MOUNTINFO_MAX_BYTES = 1_048_576;

interface NamedHandle {
	readonly fd: number;
	readonly close: () => Promise<void>;
}

interface NamedHandleAtFence extends Disposable {
	readonly fd: number;
}

interface LinuxSavedPointDependencies {
	readonly realpath: (path: string) => Promise<string>;
	readonly realpathAtFence: (path: string) => string;
	readonly openNamed: (path: string) => Promise<NamedHandle>;
	readonly openNamedAtFence: (path: string) => NamedHandleAtFence;
	readonly open: (path: string) => Promise<NamedHandle & Pick<PiSavedPointDescriptor, "read">>;
	readonly statx: Pick<LinuxSavedPointStatx, "stat" | "statAtFence">;
	readonly statfs: (fd: number) => Promise<number>;
	readonly statfsAtFence: (fd: number) => number;
	readonly readMountinfo: (maximum: number) => Promise<Uint8Array>;
	readonly openMountinfoAtFence: () => Disposable & { readonly read: (buffer: Readonly<Uint8Array>) => number };
}

function readMountinfoAtFence(open: LinuxSavedPointDependencies["openMountinfoAtFence"]): Uint8Array {
	using handle = open();
	// Like readBounded, keep one extra byte to distinguish a complete limit-sized read from overflow.
	const buffer = new Uint8Array(MOUNTINFO_MAX_BYTES + 1);
	let offset = 0;
	while (offset < buffer.byteLength) {
		const bytesRead = handle.read(buffer.subarray(offset));
		if (bytesRead === 0) {
			break;
		}
		offset += bytesRead;
	}
	return buffer.subarray(0, offset);
}

function checkPath(path: string, canonical: string): void {
	if (path !== canonical) {
		throw new PiSavedPointError("unsafe-path");
	}
}

function checkMount(path: string, stat: LinuxSavedPointStat, type: number, mountinfo: Readonly<Uint8Array>): void {
	if (mountinfo.byteLength > MOUNTINFO_MAX_BYTES || mountinfo.at(-1) !== 0x0a) {
		throw new UnsupportedFilesystemError(path, "linux", "unknown");
	}
	const id = `${stat.mountId} `;
	const matches = new TextDecoder()
		.decode(mountinfo)
		.split("\n")
		.filter((line) => line.startsWith(id));
	const filesystem = matches.length === 1 ? matches[0]?.split(" - ")[1]?.split(" ")[0] : undefined;
	if (filesystem === undefined || !matchesLinuxFilesystem(filesystem, type)) {
		throw new UnsupportedFilesystemError(path, "linux", filesystem ?? "unknown");
	}
}

function mountFailure(path: string, failure: unknown): Error {
	const cause = errorCause(failure);
	// Missing procfs evidence does not mean the session file is absent.
	return hasFileErrorCode(cause, "ENOENT")
		? new UnsupportedFilesystemError(path, "linux", "unknown", { cause })
		: cause;
}

export function createLinuxPiSavedPointIo(io: LinuxSavedPointDependencies): PiSavedPointIo {
	return {
		inspect: async (path) => {
			const canonicalPath = await io.realpath(path);
			checkPath(path, canonicalPath);
			const handle = await io.openNamed(path);
			return withClosedHandle(handle, async () => {
				const stat = await io.statx.stat(path, handle.fd);
				if (stat.isFile()) {
					try {
						checkMount(path, stat, await io.statfs(handle.fd), await io.readMountinfo(MOUNTINFO_MAX_BYTES));
					} catch (error) {
						throw mountFailure(path, error);
					}
				}
				return { canonicalPath, stat };
			});
		},
		admit: () => Promise.resolve(),
		open: async (path) => {
			const { fd, read, close } = await io.open(path);
			return { stat: () => io.statx.stat(path, fd), read, close };
		},
		inspectAtFence: (path) => {
			const canonicalPath = io.realpathAtFence(path);
			checkPath(path, canonicalPath);
			using handle = io.openNamedAtFence(path);
			const stat = io.statx.statAtFence(path, handle.fd);
			if (stat.isFile()) {
				try {
					checkMount(path, stat, io.statfsAtFence(handle.fd), readMountinfoAtFence(io.openMountinfoAtFence));
				} catch (error) {
					throw mountFailure(path, error);
				}
			}
			return { canonicalPath, stat };
		},
	};
}
