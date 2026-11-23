import { Buffer } from "node:buffer";
import { endianness } from "node:os";

import { errno, load } from "koffi";

import { errorCause } from "./errors.ts";
import { NativeIntegerCall } from "./native-integer.ts";

export class CaptureCleanupBirthTimeUnavailableError extends Error {
	override readonly name = "CaptureCleanupBirthTimeUnavailableError";
	readonly path: string;
	constructor(path: string, options?: Readonly<ErrorOptions>) {
		super("Capture cleanup requires stable filesystem birth times", options);
		this.path = path;
	}
}

export type CaptureCleanupBirthTime = (entry: string | number) => Promise<bigint | undefined>;

export async function requireCaptureCleanupBirthTime(
	birthTime: CaptureCleanupBirthTime,
	path: string,
	entry: string | number = path,
): Promise<bigint> {
	const time = await Promise.try(() => birthTime(entry)).catch((error: unknown) => {
		throw new CaptureCleanupBirthTimeUnavailableError(path, { cause: errorCause(error) });
	});
	if (time === undefined || time <= 0n) {
		throw new CaptureCleanupBirthTimeUnavailableError(path);
	}
	return time;
}

let nativeBirthTime: CaptureCleanupBirthTime = (entry) => {
	nativeBirthTime = loadBirthTime();
	return nativeBirthTime(entry);
};

export const nodeCaptureCleanupBirthTime: CaptureCleanupBirthTime = (entry) => nativeBirthTime(entry);

function loadBirthTime(): CaptureCleanupBirthTime {
	if (process.platform === "linux") {
		return loadLinuxBirthTime();
	}
	if (process.platform === "darwin" && (process.arch === "arm64" || process.arch === "x64")) {
		return loadDarwinBirthTime();
	}
	throw new TypeError("No native birth-time profile for this platform");
}

function loadLinuxBirthTime(): CaptureCleanupBirthTime {
	const statxBirthTime = 0x08_00;
	const atFdcwd = -100;
	const atSymlinkNofollow = 0x01_00;
	const atEmptyPath = 0x10_00;
	const native = load("libc.so.6").func("statx", "int", ["int", "str", "int", "uint", "void *"]);
	const call = new NativeIntegerCall("statx", {
		start: (complete, parameters) => {
			native.async(...parameters, complete);
		},
		errno,
	});
	return async (entry) => {
		// Linux's fixed-width statx ABI starts with the result mask and stores stx_btime at byte 80.
		const output = Buffer.alloc(256);
		const path = typeof entry === "string";
		await call.invoke(
			path ? atFdcwd : entry,
			path ? entry : "",
			path ? atSymlinkNofollow : atEmptyPath,
			statxBirthTime,
			output,
		);
		const view = new DataView(output.buffer, output.byteOffset, output.byteLength);
		const littleEndian = endianness() === "LE";
		return (view.getUint32(0, littleEndian) & statxBirthTime) === 0
			? undefined
			: nanoseconds(view.getBigInt64(80, littleEndian), BigInt(view.getUint32(88, littleEndian)));
	};
}

function loadDarwinBirthTime(): CaptureCleanupBirthTime {
	const createTime = 0x02_00;
	const returnedAttributes = 0x80_00_00_00;
	const noFollow = 1;
	const requestedAttributes = Buffer.alloc(24);
	requestedAttributes.writeUInt16LE(5, 0);
	requestedAttributes.writeUInt32LE(returnedAttributes + createTime, 4);
	const library = load("/usr/lib/libSystem.B.dylib");
	const path = library.func("getattrlist", "int", ["str", "void *", "void *", "size_t", "uint"]);
	const descriptor = library.func("fgetattrlist", "int", ["int", "void *", "void *", "size_t", "uint"]);
	const byPath = new NativeIntegerCall("getattrlist", {
		start: (complete, parameters) => {
			path.async(...parameters, complete);
		},
		errno,
	});
	const byDescriptor = new NativeIntegerCall("fgetattrlist", {
		start: (complete, parameters) => {
			descriptor.async(...parameters, complete);
		},
		errno,
	});
	return async (entry) => {
		// The length word and returned attribute set precede the optional 64-bit timespec.
		const output = Buffer.alloc(40);
		await (typeof entry === "string"
			? byPath.invoke(entry, requestedAttributes, output, output.byteLength, noFollow)
			: byDescriptor.invoke(entry, requestedAttributes, output, output.byteLength, 0));
		return output.readUInt32LE(0) === output.byteLength && (output.readUInt32LE(4) & createTime) !== 0
			? nanoseconds(output.readBigInt64LE(24), output.readBigInt64LE(32))
			: undefined;
	};
}

function nanoseconds(seconds: bigint, fraction: bigint): bigint | undefined {
	return fraction >= 0n && fraction < 1_000_000_000n ? seconds * 1_000_000_000n + fraction : undefined;
}
