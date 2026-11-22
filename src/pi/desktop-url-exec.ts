import { read } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { exit, platform } from "node:process";
import { promisify } from "node:util";

import { load } from "koffi";

import { MAX_DESKTOP_EXEC_BYTES } from "./desktop-url-handoff.ts";

interface DesktopExecRequest {
	readonly command: string;
	readonly option: "-u" | "open";
	readonly url: string;
	readonly environment: readonly string[];
}

async function readRequest(): Promise<DesktopExecRequest> {
	const request: unknown = JSON.parse(await readInput());
	if (!Array.isArray(request) || request.length !== 4) {
		throw new Error("Invalid desktop exec request");
	}
	const [command, option, url, environment] = request as readonly unknown[];
	if (
		!cString(command) ||
		!isAbsolute(command) ||
		(option !== "-u" && option !== "open") ||
		!cString(url) ||
		!url.startsWith("http://127.0.0.1:") ||
		!Array.isArray(environment) ||
		!environment.every((entry) => cString(entry))
	) {
		throw new Error("Invalid desktop exec request");
	}
	return { command, option, url, environment };
}

async function readInput(): Promise<string> {
	const bytes = Buffer.alloc(MAX_DESKTOP_EXEC_BYTES + 1);
	const input = Promise.withResolvers<number>();
	let length = 0;
	const readFd = promisify(read);
	async function readChunk(): Promise<void> {
		try {
			const { bytesRead } = await readFd(0, { buffer: bytes, offset: length, length: bytes.length - length });
			if (bytesRead === 0) {
				input.resolve(length);
				return;
			}
			length += bytesRead;
			if (length === bytes.length) {
				throw new Error("Desktop exec request exceeds its limit");
			}
			// Do not retain a promise chain proportional to the number of short reads.
			void readChunk();
		} catch (error: unknown) {
			input.reject(error);
		}
	}
	void readChunk();
	const size = await input.promise;
	return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
}

function cString(value: unknown): value is string {
	return typeof value === "string" && !value.includes("\0");
}

async function execDesktopHelper(): Promise<never> {
	const { command, option, url, environment } = await readRequest();
	// Koffi's empty library path selects RTLD_DEFAULT on POSIX.
	const libc = load(platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "");
	const dup2 = libc.func("int dup2(int oldfd, int newfd)");
	const fcntl = libc.func("int fcntl(int fd, int cmd, ...)");
	const execve = libc.func("int execve(const char *path, const char **argv, const char **envp)");
	// Keep fd 0 occupied until dup2 replaces the request pipe and clears its close-on-exec flag.
	const spare = await open("/dev/null", "r");
	try {
		if (spare.fd <= 2 || dup2(spare.fd, 0) !== 0) {
			throw new Error("Could not replace desktop exec input");
		}
	} finally {
		await spare.close();
	}
	// Preserve the parent's output descriptors across exec even if Node marked them close-on-exec.
	const F_GETFD = 1;
	const F_SETFD = 2;
	const FD_CLOEXEC = 1;
	for (const fd of [1, 2]) {
		const flags: unknown = fcntl(fd, F_GETFD);
		if (typeof flags !== "number" || flags < 0 || fcntl(fd, F_SETFD, "int", flags & ~FD_CLOEXEC) !== 0) {
			return exit(1);
		}
	}
	// Unlike execvp, execve does not interpret an executable text file as a shell script on ENOEXEC.
	const nullPointer = 0n;
	execve(command, [command, option, url, nullPointer], [...environment, nullPointer]);
	return exit(1);
}

try {
	await execDesktopHelper();
} catch {
	exit(1);
}
