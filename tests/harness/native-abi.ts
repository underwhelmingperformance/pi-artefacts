import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import { DarwinFilesystem } from "../../src/storage/darwin-filesystem.ts";
import { createTestProcess } from "./process.ts";

interface NativeReference {
	readonly pid: number;
	readonly stopped: boolean;
	readonly filesystem?: string;
	readonly local?: boolean;
	readonly abi: {
		readonly modeBytes: number;
		readonly statfsBytes?: number;
		readonly nameOffset?: number;
		readonly flagsOffset?: number;
		readonly localFlag?: number;
		readonly processBytes?: number;
		readonly processFlavour?: number;
		readonly stoppedState?: number;
	};
}

async function execute(command: string, args: readonly string[]): Promise<string> {
	const child = createTestProcess(() => spawn(command, args));
	const closed: Promise<readonly unknown[]> = once(child, "close");
	const [exit, stdout, stderr] = await Promise.all([closed, text(child.stdout), text(child.stderr)]);
	if (exit[0] !== 0 || stderr !== "") {
		throw new Error(`Native reference command failed: ${command}\n${stdout}\n${stderr}`);
	}
	return stdout;
}

export async function nativeAbiReference(directory: string, pid: number | undefined): Promise<unknown> {
	if (pid === undefined) {
		throw new Error("The native reference requires the owned child PID");
	}
	const executable = join(directory, "native-abi-reference");
	const source = fileURLToPath(new URL("native-abi-reference.c", import.meta.url));
	const compiler = process.env["CC"] ?? "cc";
	const flags = ["-std=c11", "-Wall", "-Wextra", "-Werror"];
	await execute(compiler, [...flags, source, "-o", executable]);
	if (process.platform === "darwin") {
		const object = join(directory, "native-abi-x64.o");
		await execute(compiler, [...flags, "-arch", "x86_64", "-c", source, "-o", object]);
		const symbols = await execute(process.env["NM"] ?? "nm", ["-arch", "x86_64", "-u", object]);
		if (!symbols.split(/\s+/u).includes("_statfs$INODE64")) {
			throw new Error("Darwin x64 headers did not select statfs$INODE64");
		}
	}
	return JSON.parse(await execute(executable, [directory, String(pid)]));
}

export async function expectedNativeReference(directory: string, pid: number | undefined): Promise<NativeReference> {
	if (pid === undefined) {
		throw new Error("The native reference requires the owned child PID");
	}
	if (process.platform !== "darwin") {
		return { pid, stopped: true, abi: { modeBytes: 4 } };
	}
	const filesystem = await DarwinFilesystem.probe(directory);
	return {
		pid,
		stopped: true,
		...filesystem,
		abi: {
			modeBytes: 2,
			statfsBytes: 2168,
			nameOffset: 72,
			flagsOffset: 64,
			localFlag: 0x10_00,
			processBytes: 136,
			processFlavour: 3,
			stoppedState: 4,
		},
	};
}
