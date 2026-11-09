import { spawn } from "node:child_process";
import { once } from "node:events";
import type { EventEmitter } from "node:events";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { NativeSyscallError } from "../../src/storage/native-integer.ts";
import { waitForSuspension } from "../storage/process-suspension.ts";
import { expectedNativeReference, nativeAbiReference } from "./native-abi.ts";
import { createFifo, isProcessStopped } from "./native-os.ts";
import { createTestProcess } from "./process.ts";

async function exitInfo(
	child: Readonly<EventEmitter>,
): Promise<{ code: number | undefined; signal: string | undefined }> {
	const values: readonly unknown[] = await once(child, "close");
	const [code, signal] = values;
	if ((code !== null && typeof code !== "number") || (signal !== null && typeof signal !== "string")) {
		throw new TypeError("Invalid child close result");
	}
	return { code: code ?? undefined, signal: signal ?? undefined };
}

describe("native OS test fixtures", () => {
	it("creates a real private FIFO and preserves an existing file on failure", async () => {
		const directory = await mkdtemp(join(tmpdir(), "artefacts-fifo-"));
		try {
			const path = join(directory, "fixture");
			await createFifo(path);
			const info = await lstat(path);
			expect({ fifo: info.isFIFO(), mode: info.mode & 0o777 }).toStrictEqual({ fifo: true, mode: 0o600 });
			await rm(path);
			await writeFile(path, "preserved");
			await expect(createFifo(path)).rejects.toStrictEqual(new NativeSyscallError("mkfifo", 17));
			await expect(readFile(path, "utf8")).resolves.toBe("preserved");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it.each([undefined, 0, -1, 0.5, Number.POSITIVE_INFINITY, 0x80_00_00_00])(
		"rejects invalid PID %s before observing a process",
		async (pid) => {
			await expect(isProcessStopped(pid)).rejects.toBeInstanceOf(TypeError);
		},
	);

	it("observes a real stopped child without consuming its eventual exit", async () => {
		const child = createTestProcess(() =>
			spawn(process.execPath, ["-e", String.raw`process.stdin.resume(); process.stdout.write("ready\n");`]),
		);
		const closed = exitInfo(child);
		const stopping = new AbortController();
		const directory = await mkdtemp(join(tmpdir(), "artefacts-native-abi-"));
		try {
			await once(child.stdout, "data");
			await expect(isProcessStopped(child.pid)).resolves.toBe(false);
			child.kill("SIGSTOP");
			await waitForSuspension(child.pid, stopping.signal);
			await expect(isProcessStopped(child.pid)).resolves.toBe(true);
			const expected = await expectedNativeReference(directory, child.pid);
			await expect(nativeAbiReference(directory, child.pid)).resolves.toStrictEqual(expected);
			child.kill("SIGCONT");
			child.stdin.end();
			await expect(closed).resolves.toStrictEqual({ code: 0, signal: undefined });
		} finally {
			stopping.abort();
			child.kill("SIGCONT");
			child.kill("SIGKILL");
			await closed;
			await rm(directory, { recursive: true, force: true });
		}
	});
});
