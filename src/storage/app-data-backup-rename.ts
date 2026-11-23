import { errno, load } from "koffi";

import { NativeSyscallError } from "./native-integer.ts";

/** Synchronously rename the stage atomically, without replacing an existing destination. */
export type AppDataBackupRename = (stage: string, destination: string) => undefined;

let nativeRename: AppDataBackupRename = (stage, destination) => {
	nativeRename = loadExclusiveRename();
	nativeRename(stage, destination);
};

export const nodeAppDataBackupRename: AppDataBackupRename = (stage, destination) => {
	nativeRename(stage, destination);
};

function loadExclusiveRename(): AppDataBackupRename {
	if (process.platform === "darwin" && (process.arch === "arm64" || process.arch === "x64")) {
		const renameExclusive = 4;
		const call = load("/usr/lib/libSystem.B.dylib").func("renamex_np", "int", ["str", "str", "uint"]);
		return (stage, destination) => {
			checkRename("renamex_np", call(stage, destination, renameExclusive));
		};
	}
	if (process.platform === "linux") {
		const atFdcwd = -100;
		const renameNoreplace = 1;
		const call = load("libc.so.6").func("renameat2", "int", ["int", "str", "int", "str", "uint"]);
		return (stage, destination) => {
			checkRename("renameat2", call(atFdcwd, stage, atFdcwd, destination, renameNoreplace));
		};
	}
	throw new TypeError("No native exclusive rename profile for this platform");
}

function checkRename(syscall: string, result: unknown): void {
	if (result === 0) {
		return;
	}
	const failure = errno();
	if (result !== -1 || !Number.isSafeInteger(failure) || failure <= 0 || failure > 0x7f_ff_ff_ff) {
		throw new TypeError(`${syscall} returned an invalid result or errno`);
	}
	throw new NativeSyscallError(syscall, failure);
}
