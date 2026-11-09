import { array, errno, load, offsetof, out, pointer, sizeof, struct } from "koffi";

import { validateDarwinFilesystemLayout } from "./darwin-filesystem-layout.ts";
import { NativeIntegerCall } from "./native-integer.ts";

interface NativeFilesystemInfo {
	readonly filesystem: string;
	readonly local: boolean;
}

export class DarwinFilesystem {
	static #binding: DarwinFilesystem | undefined;
	readonly #native: Readonly<Pick<NativeIntegerCall, "invoke">>;

	constructor(native: Readonly<Pick<NativeIntegerCall, "invoke">>) {
		this.#native = native;
	}

	static probe(directory: string): Promise<NativeFilesystemInfo> {
		DarwinFilesystem.#binding ??= loadDarwinFilesystem();
		return DarwinFilesystem.#binding.probe(directory);
	}

	async probe(directory: string): Promise<NativeFilesystemInfo> {
		if (directory.includes("\0")) {
			throw new TypeError("Filesystem paths must not contain NUL characters");
		}
		const output: Record<string, unknown> = {};
		const result = await this.#native.invoke(directory, output);
		const name = output["f_fstypename"];
		const flags = output["f_flags"];
		if (
			result !== 0 ||
			typeof name !== "string" ||
			!/^[a-z0-9_]{1,15}$/u.test(name) ||
			typeof flags !== "number" ||
			!Number.isInteger(flags) ||
			flags < 0 ||
			flags > 0xff_ff_ff_ff
		) {
			throw new TypeError("statfs returned invalid filesystem information");
		}
		return { filesystem: name, local: (flags & 0x10_00) !== 0 };
	}
}

function loadDarwinFilesystem(): DarwinFilesystem {
	if (process.platform !== "darwin" || (process.arch !== "arm64" && process.arch !== "x64")) {
		throw new Error("Native Darwin filesystem admission requires macOS arm64 or x64");
	}
	const record = struct({
		f_bsize: "uint32_t",
		f_iosize: "int32_t",
		f_blocks: "uint64_t",
		f_bfree: "uint64_t",
		f_bavail: "uint64_t",
		f_files: "uint64_t",
		f_ffree: "uint64_t",
		f_fsid: array("int32_t", 2),
		f_owner: "uint32_t",
		f_type: "uint32_t",
		f_flags: "uint32_t",
		f_fssubtype: "uint32_t",
		f_fstypename: array("char", 16),
		f_mntonname: array("char", 1024),
		f_mntfromname: array("char", 1024),
		f_flags_ext: "uint32_t",
		f_reserved: array("uint32_t", 7),
	});
	validateDarwinFilesystemLayout({
		bytes: sizeof(record),
		nameOffset: offsetof(record, "f_fstypename"),
		flagsOffset: offsetof(record, "f_flags"),
	});
	const library = load("/usr/lib/libSystem.B.dylib");
	const symbol = process.arch === "x64" ? "statfs$INODE64" : "statfs";
	const call = library.func(symbol, "int", ["str", out(pointer(record))]);
	return new DarwinFilesystem(
		new NativeIntegerCall("statfs", {
			start: (complete, parameters) => {
				call.async(...parameters, complete);
			},
			errno,
		}),
	);
}
