import { createRequire } from "node:module";
import { constants } from "node:os";

import type Koffi from "koffi";

import { errorCause, UnsupportedFilesystemError } from "../storage/errors.ts";
import { NativeIntegerCall, nativeIntegerResult, NativeSyscallError } from "../storage/native-integer.ts";
import type { PiSavedPointStat } from "./saved-point-io.ts";

// STATX_TYPE, MTIME, CTIME, INO, SIZE, BTIME and MNT_ID.
const requiredMask = 0x1b_c1;
const atEmptyPath = 0x10_00;

export interface LinuxSavedPointStat extends PiSavedPointStat {
	readonly mountId: bigint;
}

interface StatxInvocation {
	readonly invoke: (fd: number, output: Readonly<Record<string, unknown>>) => Promise<number>;
	readonly invokeAtFence: (fd: number, output: Readonly<Record<string, unknown>>) => number;
}

function integer(value: unknown, minimum: bigint, maximum: bigint): bigint {
	const exact = typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : value;
	if (typeof exact !== "bigint" || exact < minimum || exact > maximum) {
		throw new TypeError("statx returned an invalid integer field");
	}
	return exact;
}

function timestamp(value: unknown): bigint {
	if (typeof value !== "object" || value === null || !("seconds" in value) || !("nanoseconds" in value)) {
		throw new TypeError("statx returned an invalid timestamp");
	}
	return (
		integer(value.seconds, -(1n << 63n), (1n << 63n) - 1n) * 1_000_000_000n +
		integer(value.nanoseconds, 0n, 999_999_999n)
	);
}

function decode(path: string, result: number, output: Readonly<Record<string, unknown>>): LinuxSavedPointStat {
	if (result !== 0) {
		throw new TypeError("statx returned an invalid success result");
	}
	const mask = Number(integer(output["mask"], 0n, 0xff_ff_ff_ffn));
	if ((mask & requiredMask) !== requiredMask) {
		throw new UnsupportedFilesystemError(path, "linux", "unknown");
	}
	const mode = integer(output["mode"], 0n, 0xff_ffn);
	const major = integer(output["devMajor"], 0n, 0xff_ff_ff_ffn);
	const minor = integer(output["devMinor"], 0n, 0xff_ff_ff_ffn);
	const mountId = integer(output["mountId"], 0n, (1n << 64n) - 1n);
	if (mountId === 0n) {
		throw new UnsupportedFilesystemError(path, "linux", "unknown");
	}
	return {
		isFile: () => (mode & 0o17_0000n) === 0o10_0000n,
		// Glibc makedev encoding, not the kernel's internal dev_t layout.
		dev: ((major & ~0xf_ffn) << 32n) | ((major & 0xf_ffn) << 8n) | ((minor & ~0xffn) << 12n) | (minor & 0xffn),
		ino: integer(output["ino"], 0n, (1n << 64n) - 1n),
		size: integer(output["size"], 0n, (1n << 64n) - 1n),
		birthtimeNs: timestamp(output["btime"]),
		mtimeNs: timestamp(output["mtime"]),
		ctimeNs: timestamp(output["ctime"]),
		mountId,
	};
}

function statxFailure(path: string, failure: unknown): Error {
	const cause = errorCause(failure);
	if (
		cause instanceof NativeSyscallError &&
		(cause.errno === constants.errno.ENOSYS || cause.errno === constants.errno.EOPNOTSUPP)
	) {
		return new UnsupportedFilesystemError(path, "linux", "unknown", { cause });
	}
	return cause;
}

export class LinuxSavedPointStatx {
	static #binding: LinuxSavedPointStatx | undefined;
	readonly #native: StatxInvocation;

	constructor(native: StatxInvocation) {
		this.#native = native;
	}

	static forPath(path: string): LinuxSavedPointStatx {
		try {
			LinuxSavedPointStatx.#binding ??= loadStatx();
			return LinuxSavedPointStatx.#binding;
		} catch (error) {
			throw new UnsupportedFilesystemError(path, "linux", "unknown", { cause: errorCause(error) });
		}
	}

	async stat(path: string, fd: number): Promise<LinuxSavedPointStat> {
		const output: Record<string, unknown> = {};
		try {
			return decode(path, await this.#native.invoke(fd, output), output);
		} catch (error) {
			throw statxFailure(path, error);
		}
	}

	statAtFence(path: string, fd: number): LinuxSavedPointStat {
		const output: Record<string, unknown> = {};
		try {
			return decode(path, this.#native.invokeAtFence(fd, output), output);
		} catch (error) {
			throw statxFailure(path, error);
		}
	}
}

const koffiFunctions = ["array", "errno", "load", "offsetof", "out", "pointer", "sizeof", "struct"] as const;

function isStatxKoffi(value: unknown): value is Pick<typeof Koffi, (typeof koffiFunctions)[number]> {
	return (
		typeof value === "object" &&
		value !== null &&
		koffiFunctions.every((name) => typeof Reflect.get(value, name) === "function")
	);
}

function loadStatx(): LinuxSavedPointStatx {
	if (process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64")) {
		throw new Error("Native statx requires Linux x64 or arm64");
	}
	const report = process.report.getReport();
	const header = "header" in report ? report.header : undefined;
	if (
		typeof header !== "object" ||
		header === null ||
		!("glibcVersionRuntime" in header) ||
		typeof header.glibcVersionRuntime !== "string" ||
		header.glibcVersionRuntime.length === 0
	) {
		throw new Error("Native statx requires glibc");
	}
	// A synchronous fence can be the first caller; initialise the addon inside forPath's guard.
	const koffi: unknown = createRequire(import.meta.url)("koffi");
	if (!isStatxKoffi(koffi)) {
		throw new TypeError("Native Koffi binding does not expose the statx API requirements");
	}
	const { array, errno, load, offsetof, out, pointer, sizeof, struct } = koffi;
	const time = struct({ seconds: "int64_t", nanoseconds: "uint32_t", reserved: "int32_t" });
	const record = struct({
		mask: "uint32_t",
		prefix: array("uint32_t", 6),
		mode: "uint16_t",
		spare: "uint16_t",
		ino: "uint64_t",
		size: "uint64_t",
		blocks: "uint64_t",
		attributesMask: "uint64_t",
		atime: time,
		btime: time,
		ctime: time,
		mtime: time,
		rdevMajor: "uint32_t",
		rdevMinor: "uint32_t",
		devMajor: "uint32_t",
		devMinor: "uint32_t",
		mountId: "uint64_t",
		reserved: array("uint64_t", 13),
	});
	const offsets = {
		mask: 0,
		mode: 28,
		ino: 32,
		size: 40,
		btime: 80,
		ctime: 96,
		mtime: 112,
		devMajor: 136,
		devMinor: 140,
		mountId: 144,
	};
	if (
		sizeof(time) !== 16 ||
		offsetof(time, "seconds") !== 0 ||
		offsetof(time, "nanoseconds") !== 8 ||
		sizeof(record) !== 256 ||
		Object.entries(offsets).some(([field, offset]) => offsetof(record, field) !== offset)
	) {
		throw new Error("Native statx ABI does not match the Linux layout");
	}
	const library = load("libc.so.6");
	const call = library.func("statx", "int", ["int", "str", "int", "uint32_t", out(pointer(record))]);
	const asyncCall = new NativeIntegerCall("statx", {
		start: (complete, parameters) => {
			call.async(...parameters, complete);
		},
		errno,
	});
	return new LinuxSavedPointStatx({
		invoke: (fd, output) => asyncCall.invoke(fd, "", atEmptyPath, requiredMask, output),
		invokeAtFence: (fd, output) =>
			nativeIntegerResult("statx", call(fd, "", atEmptyPath, requiredMask, output), errno()),
	});
}
