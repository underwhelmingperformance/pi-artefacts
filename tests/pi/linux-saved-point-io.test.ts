import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:os";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { createLinuxPiSavedPointIo } from "../../src/pi/linux-saved-point-io.ts";
import { LinuxSavedPointStatx } from "../../src/pi/linux-saved-point-stat.ts";
import { observePiSavedPoint, PiSavedPointError, pinPiSavedPointFile } from "../../src/pi/saved-point.ts";
import type { PiSavedPointManager } from "../../src/pi/saved-point.ts";
import { UnsupportedFilesystemError } from "../../src/storage/errors.ts";
import { NativeSyscallError } from "../../src/storage/native-integer.ts";
import { createTestProcess } from "../harness/process.ts";

const path = "/sessions/session.jsonl";
const header: SessionHeader = { type: "session", version: 3, id: "session", cwd: "/sessions", timestamp: "date" };
// oxlint-disable-next-line unicorn/no-null -- Pi serialises the root parent as null.
const entry: SessionEntry = { type: "custom", customType: "review", id: "leaf", parentId: null, timestamp: "date" };
const bytes = Buffer.from(`${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
const manager: PiSavedPointManager = {
	getSessionFile: () => path,
	getSessionId: () => header.id,
	getHeader: () => header,
	getLeafId: () => entry.id,
	getEntry: (id) => (id === entry.id ? entry : undefined),
};
const mask = 0x1b_c1;
const time = { seconds: 10_000_000_000, nanoseconds: 42 };
const stamp = {
	mask,
	mode: 0o10_0600,
	devMajor: 0x12_34_56_78,
	devMinor: 0xab_cd_ef_01,
	ino: 9_007_199_254_740_993n,
	size: bytes.length,
	btime: time,
	mtime: { seconds: -1, nanoseconds: 5 },
	ctime: time,
	mountId: 8,
};
const file = { path, dev: "1311773158712702977", ino: "9007199254740993", birthtimeNs: "10000000000000000042" };
const observed = {
	status: "observed",
	file,
	point: {
		sessionId: header.id,
		leafId: entry.id,
		ancestryDigest: createHash("sha256").update(bytes).digest("hex"),
	},
};
const fd = { name: 12, read: 13, fence: 14 };
const parentMount = "7 6 8:0 / /sessions rw - ext4 /dev/name rw\n";
const mounts = `${parentMount}8 7 8:0 /file /sessions/session.jsonl rw - ext4 /dev/name rw\n`;
const mountinfoLimit = 1_048_576;

function mountinfoWithByteLength(length: number): string {
	const prefix = `${mounts}9 7 8:0 / /sessions/`;
	const suffix = " rw - ext4 /dev/name rw\n";
	const padding = length - Buffer.byteLength(prefix + suffix);
	return `${prefix}${"é".repeat(Math.floor(padding / 2))}${"x".repeat(padding % 2)}${suffix}`;
}

type Sample = "name" | "initial descriptor" | "final descriptor" | "fence";
interface FixtureOptions {
	readonly samples?: Readonly<Partial<Record<Sample, Readonly<Record<string, unknown>>>>>;
	readonly failStatx?: () => never;
	readonly magic?: number;
	readonly mountinfo?: string | (() => never);
	readonly mountinfoAtFence?: string;
}

function fixture(options: FixtureOptions = {}) {
	const events: string[] = [];
	const mountinfoReads: { asyncLimits: number[]; fenceCloses: { bytesRead: number; eof: boolean }[] } = {
		asyncLimits: [],
		fenceCloses: [],
	};
	let stats = 0;
	function phase(descriptor: number): Sample {
		if (descriptor === fd.name) {
			return "name";
		}
		if (descriptor === fd.fence) {
			return "fence";
		}
		return stats++ === 0 ? "initial descriptor" : "final descriptor";
	}
	function sample(descriptor: number, output: Readonly<Record<string, unknown>>): number {
		options.failStatx?.();
		Object.assign(output, stamp, options.samples?.[phase(descriptor)]);
		return 0;
	}
	const statx = new LinuxSavedPointStatx({
		invoke: (descriptor, output) => Promise.try(sample, descriptor, output),
		invokeAtFence: sample,
	});
	const readMountinfo = () => {
		if (typeof options.mountinfo === "function") {
			return options.mountinfo();
		}
		return options.mountinfo ?? mounts;
	};
	const io = createLinuxPiSavedPointIo({
		realpath: (name) => Promise.resolve(name),
		realpathAtFence: (name) => name,
		statx,
		openNamed: () =>
			Promise.resolve({
				fd: fd.name,
				close: () => {
					events.push("close name");
					return Promise.resolve();
				},
			}),
		openNamedAtFence: () => ({
			fd: fd.fence,
			[Symbol.dispose]: () => {
				events.push("close fence");
			},
		}),
		open: () => {
			let offset = 0;
			return Promise.resolve({
				fd: fd.read,
				read: (maximum) => {
					const chunk = bytes.subarray(offset, offset + maximum);
					offset += chunk.byteLength;
					events.push(chunk.byteLength === 0 ? "eof" : "read");
					return Promise.resolve(chunk);
				},
				close: () => {
					events.push("close read");
					return Promise.resolve();
				},
			});
		},
		statfs: (descriptor) => {
			expect(descriptor).toBe(fd.name);
			return Promise.resolve(options.magic ?? 0xef_53);
		},
		statfsAtFence: (descriptor) => {
			expect(descriptor).toBe(fd.fence);
			return options.magic ?? 0xef_53;
		},
		readMountinfo: (maximum) =>
			Promise.try(() => {
				mountinfoReads.asyncLimits.push(maximum);
				return Buffer.from(readMountinfo()).subarray(0, maximum + 1);
			}),
		openMountinfoAtFence: () => {
			const data = Buffer.from(options.mountinfoAtFence ?? readMountinfo());
			let offset = 0;
			let eof = false;
			return {
				read: (buffer) => {
					const available = Math.min(data.byteLength - offset, buffer.byteLength, 65_536);
					buffer.set(data.subarray(offset, offset + available));
					offset += available;
					eof = available === 0;
					return available;
				},
				[Symbol.dispose]: () => {
					mountinfoReads.fenceCloses.push({ bytesRead: offset, eof });
				},
			};
		},
	});
	const atFence = (): undefined => {
		events.push("atFence");
	};
	return { io, events, atFence, statx, mountinfoReads };
}

const unsupported = (filesystem = "unknown", options?: Readonly<ErrorOptions>) =>
	new PiSavedPointError("unsupported-filesystem", {
		cause: new UnsupportedFilesystemError(path, "linux", filesystem, options),
	});

describe("linux saved-point observation", () => {
	it("imports saved-point IO without loading the native addon until use", async () => {
		const fixturePath = fileURLToPath(new URL("linux-saved-point-loading-child.ts", import.meta.url));
		const child = createTestProcess(() => spawn(process.execPath, ["--no-addons", fixturePath]));
		const closed: Promise<readonly unknown[]> = once(child, "close");
		const [[code], stdout, stderr] = await Promise.all([closed, text(child.stdout), text(child.stderr)]);
		expect({ code, stdout, stderr }).toStrictEqual({ code: 0, stdout: "", stderr: "" });
	});

	it.each([
		["initial descriptor", ["close name", "close read"]],
		["final descriptor", ["close name", "read", "eof", "close read"]],
		["fence", ["close name", "read", "eof", "close read", "close fence"]],
	] as const)("refuses a different mount at the %s and drains owned descriptors", async (phase, expectedEvents) => {
		const { io, events, atFence } = fixture({ samples: { [phase]: { mountId: 7 } } });
		await expect(observePiSavedPoint(() => manager, io, { atFence })).rejects.toStrictEqual(
			new PiSavedPointError("file-changed"),
		);
		expect(events).toStrictEqual(expectedEvents);
	});

	it("accepts equal reported btime and ctime, decodes exact bigint fields and does not persist mount evidence", async () => {
		const { io, events, atFence, statx } = fixture();
		const { isFile, ...decoded } = statx.statAtFence(path, fd.name);
		expect({ regular: isFile(), ...decoded }).toStrictEqual({
			regular: true,
			mountId: 8n,
			dev: BigInt(file.dev),
			ino: BigInt(file.ino),
			size: BigInt(bytes.length),
			birthtimeNs: BigInt(file.birthtimeNs),
			mtimeNs: -999_999_995n,
			ctimeNs: BigInt(file.birthtimeNs),
		});
		expect(pinPiSavedPointFile(path, io)).toStrictEqual(file);
		await expect(observePiSavedPoint(() => manager, io, { atFence })).resolves.toStrictEqual(observed);
		expect(events).toStrictEqual(["close fence", "close name", "read", "eof", "close read", "close fence", "atFence"]);
	});

	it.each([
		["name", ["close name"]],
		["initial descriptor", ["close name", "close read"]],
		["final descriptor", ["close name", "read", "eof", "close read"]],
		["fence", ["close name", "read", "eof", "close read", "close fence"]],
	] as const)("refuses nonzero fallback btime without its bit at the %s", async (phase, expectedEvents) => {
		const { io, events, atFence } = fixture({ samples: { [phase]: { mask: mask & ~0x8_00 } } });
		await expect(observePiSavedPoint(() => manager, io, { atFence })).rejects.toStrictEqual(unsupported());
		expect(events).toStrictEqual(expectedEvents);
	});

	it.each([
		["type", 0x01],
		["mtime", 0x40],
		["ctime", 0x80],
		["inode", 0x1_00],
		["size", 0x2_00],
		["btime", 0x8_00],
		["mount ID", 0x10_00],
	] as const)("requires the returned %s bit at the early pin", (_field, bit) => {
		const { io, events } = fixture({ samples: { fence: { mask: mask & ~bit } } });
		expect(() => pinPiSavedPointFile(path, io)).toThrow(unsupported());
		expect(events).toStrictEqual(["close fence"]);
	});

	it.each([
		[
			"unlisted file mount despite an ext4 parent",
			{ mountinfo: mounts.replace("session.jsonl rw - ext4", "session.jsonl rw - overlay") },
			"overlay",
		],
		[
			"same magic, ext3 file mount",
			{ mountinfo: mounts.replace("session.jsonl rw - ext4", "session.jsonl rw - ext3") },
			"ext3",
		],
		["mount ID not listed", { mountinfo: parentMount }, "unknown"],
		["ambiguous mount ID", { mountinfo: mounts + mounts }, "unknown"],
		["mountinfo above the byte limit", { mountinfo: mountinfoWithByteLength(mountinfoLimit + 1) }, "unknown"],
		["an incomplete mount row", { mountinfo: mounts.slice(0, -1) }, "unknown"],
		["different file magic", { magic: 0x01_02_19_94 }, "ext4"],
	] as const)("denies %s in both named observations", async (_reason, options, filesystem) => {
		const { io, events, atFence } = fixture(options);
		expect(() => pinPiSavedPointFile(path, io)).toThrow(unsupported(filesystem));
		await expect(observePiSavedPoint(() => manager, io, { atFence })).rejects.toStrictEqual(unsupported(filesystem));
		expect(events).toStrictEqual(["close fence", "close name"]);
	});

	it("accepts complete mount evidence at the byte limit", async () => {
		const { io, events, atFence, mountinfoReads } = fixture({ mountinfo: mountinfoWithByteLength(mountinfoLimit) });
		await expect(observePiSavedPoint(() => manager, io, { atFence })).resolves.toStrictEqual(observed);
		expect(events).toStrictEqual(["close name", "read", "eof", "close read", "close fence", "atFence"]);
		expect(mountinfoReads).toStrictEqual({
			asyncLimits: [mountinfoLimit],
			fenceCloses: [{ bytesRead: mountinfoLimit, eof: true }],
		});
	});

	it("does not run the final callback when only the fenced mount evidence exceeds the byte limit", async () => {
		const { io, events, atFence, mountinfoReads } = fixture({
			mountinfoAtFence: mountinfoWithByteLength(mountinfoLimit + 2),
		});
		await expect(observePiSavedPoint(() => manager, io, { atFence })).rejects.toStrictEqual(unsupported());
		expect(events).toStrictEqual(["close name", "read", "eof", "close read", "close fence"]);
		expect(mountinfoReads).toStrictEqual({
			asyncLimits: [mountinfoLimit],
			fenceCloses: [{ bytesRead: mountinfoLimit + 1, eof: false }],
		});
	});

	it("does not rebind the same pathname, device and inode to a changed birthtime", async () => {
		const { io, events, atFence } = fixture({ samples: { name: { btime: { ...time, nanoseconds: 41 } } } });
		await expect(observePiSavedPoint(() => manager, io, { expectedFile: file, atFence })).rejects.toStrictEqual(
			new PiSavedPointError("file-changed"),
		);
		expect(events).toStrictEqual(["close name"]);
	});

	it.each([
		["nonregular mode", { mode: 0o12_0000 }, "unsafe-file"],
		["nsec outside range", { btime: { ...time, nanoseconds: 1_000_000_000 } }, "io"],
		["lossy inode", { ino: Number(stamp.ino) }, "io"],
		["zero mount ID", { mountId: 0 }, "unsupported-filesystem"],
	] as const)("rejects %s without opening for read", async (_reason, output, kind) => {
		const { io, events, atFence } = fixture({ samples: { name: output } });
		await expect(observePiSavedPoint(() => manager, io, { atFence })).rejects.toMatchObject({
			name: "PiSavedPointError",
			kind,
		});
		expect(events).toStrictEqual(["close name"]);
	});

	it.each([constants.errno.ENOSYS, constants.errno.EOPNOTSUPP])(
		"preserves unsupported native errno %s as an error cause",
		async (errno) => {
			const cause = new NativeSyscallError("statx", errno);
			const { io } = fixture({
				failStatx: () => {
					throw cause;
				},
			});
			const expected = unsupported("unknown", { cause });
			expect(() => pinPiSavedPointFile(path, io)).toThrow(expected);
			await expect(observePiSavedPoint(() => manager, io)).rejects.toStrictEqual(expected);
		},
	);

	it("keeps native I/O errors distinct from unavailable evidence", async () => {
		const cause = new NativeSyscallError("statx", constants.errno.EIO);
		const { io } = fixture({
			failStatx: () => {
				throw cause;
			},
		});
		const expected = new PiSavedPointError("io", { cause });
		expect(() => pinPiSavedPointFile(path, io)).toThrow(expected);
		await expect(observePiSavedPoint(() => manager, io)).rejects.toStrictEqual(expected);
	});

	it("distinguishes an absent session from a lost pinned or fenced session", async () => {
		const cause = new NativeSyscallError("statx", constants.errno.ENOENT);
		const missing = () => {
			throw cause;
		};
		const { io, events, atFence } = fixture();
		const absent = { ...io, inspect: () => Promise.reject(cause), inspectAtFence: missing };
		expect(pinPiSavedPointFile(path, absent)).toBeUndefined();
		await expect(observePiSavedPoint(() => manager, absent, { atFence })).resolves.toStrictEqual({
			status: "missing",
			reason: "no-file",
		});
		await expect(observePiSavedPoint(() => manager, absent, { atFence, expectedFile: file })).rejects.toStrictEqual(
			new PiSavedPointError("file-changed", { cause }),
		);
		await expect(
			observePiSavedPoint(() => manager, { ...io, inspectAtFence: missing }, { atFence }),
		).rejects.toStrictEqual(new PiSavedPointError("file-changed", { cause }));
		expect(events).toStrictEqual(["close name", "read", "eof", "close read"]);
	});

	it("does not mistake missing procfs mount evidence for a missing session", async () => {
		const procError = new NativeSyscallError("open", constants.errno.ENOENT);
		const procMissing = fixture({
			mountinfo: () => {
				throw procError;
			},
		});
		expect(() => pinPiSavedPointFile(path, procMissing.io)).toThrow(unsupported("unknown", { cause: procError }));
		await expect(observePiSavedPoint(() => manager, procMissing.io)).rejects.toStrictEqual(
			unsupported("unknown", { cause: procError }),
		);
	});
});
