import { Socket } from "node:net";
import { setTimeout } from "node:timers";

import { errno, load } from "koffi";
import type { ReadonlyDeep } from "type-fest";

import { errorCause } from "../storage/errors.ts";
import { NativeSyscallError } from "../storage/native-integer.ts";
import { createDarwinChromiumGroupObservation } from "./chromium-group-observation.ts";
import { ChromiumUnavailableError, LockedPreviewError } from "./locked-inert-preview.ts";
import { createRetainedChromiumProcess } from "./retained-chromium-process.ts";
import type { ChromiumAcquisition, ChromiumExit, OwnedChromiumProcess } from "./retained-chromium-process.ts";

export class ChromiumPreparationError extends ChromiumUnavailableError {
	readonly drain: () => Promise<void>;

	constructor(cause: Readonly<Error>, drain: () => Promise<void>) {
		super({ cause });
		this.name = "ChromiumPreparationError";
		this.drain = drain;
	}
}

function nativeResult(name: string, value: unknown, failure: number, directError = false): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < -1 || value > 0x7f_ff_ff_ff) {
		throw new TypeError(`${name} returned an invalid native result`);
	}
	if (directError && value < 0) {
		throw new TypeError(`${name} returned an invalid direct error`);
	}
	if (directError ? value !== 0 : value === -1) {
		const number = directError ? value : failure;
		if (!Number.isInteger(number) || number <= 0 || number > 0x7f_ff_ff_ff) {
			throw new TypeError(`${name} returned an invalid errno`);
		}
		throw new NativeSyscallError(name, number);
	}
	return value;
}

function validString(value: string): void {
	if (typeof value !== "string" || value.includes("\0")) {
		throw new TypeError("Invalid native Chromium argument");
	}
}

/** Private Darwin ARM64 ABI; the compiled-header fixture checks every constant, layout and signature used here. */
export function spawnDarwinOwnedChromium(
	executable: string,
	args: readonly string[],
	environment: Readonly<Record<string, string | undefined>> = process.env,
): OwnedChromiumProcess {
	if (process.platform !== "darwin" || process.arch !== "arm64") {
		throw new LockedPreviewError("The native Chromium owner requires Darwin ARM64.");
	}
	validString(executable);
	if (!executable.startsWith("/")) {
		throw new TypeError("Chromium requires an absolute executable path");
	}
	args.forEach((arg) => {
		validString(arg);
	});
	const env = Object.entries(environment).flatMap(([key, value]) => {
		validString(key);
		if (key === "" || key.includes("=")) {
			throw new TypeError("Invalid native Chromium environment key");
		}
		if (value === undefined) {
			return [];
		}
		validString(value);
		return [`${key}=${value}`];
	});
	const observation = createDarwinChromiumGroupObservation();
	const library = load("/usr/lib/libSystem.B.dylib");
	const pipe = library.func("int pipe(int *fds)");
	const close = library.func("int close(int fd)");
	// Darwin ARM64 passes variadic arguments differently from fixed integer arguments.
	const fcntl = library.func("int fcntl(int fd, int command, ...)");
	const attrInit = library.func("int posix_spawnattr_init(void **attr)");
	const attrFlags = library.func("int posix_spawnattr_setflags(void **attr, short flags)");
	const attrDestroy = library.func("int posix_spawnattr_destroy(void **attr)");
	const actionsInit = library.func("int posix_spawn_file_actions_init(void **actions)");
	const actionsDup = library.func("int posix_spawn_file_actions_adddup2(void **actions, int fd, int target)");
	const actionsOpen = library.func(
		"int posix_spawn_file_actions_addopen(void **actions, int fd, const char *path, int flags, uint16_t mode)",
	);
	const actionsDestroy = library.func("int posix_spawn_file_actions_destroy(void **actions)");
	const spawn = library.func(
		"int posix_spawn(int *pid, const char *path, void **actions, void **attr, const char **argv, const char **envp)",
	);
	const waitid = library.func("int waitid(int type, uint32_t id, void *info, int flags)");
	const waitpid = library.func("int waitpid(int pid, int *status, int flags)");
	const kill = library.func("int kill(int pid, int signal)");
	const sigaction = library.func("int sigaction(int signal, const void *action, void *previous)");
	function requireRetainedChildren(): void {
		const bytes = Buffer.alloc(16);
		nativeResult("sigaction", sigaction(20, undefined, bytes), errno());
		if ((bytes.readUInt32LE(0) === 1 && bytes.readUInt32LE(4) === 0) || (bytes.readInt32LE(12) & 32) !== 0) {
			throw new LockedPreviewError("The host SIGCHLD disposition does not retain owned children.");
		}
	}
	const resources = acquireDarwinChromium(executable, args, env, {
		allocate: (size) => Buffer.alloc(size),
		pipe: (bytes) => {
			nativeResult("pipe", pipe(bytes), errno());
		},
		duplicate: (fd) => nativeResult("fcntl", fcntl(fd, 67, "int", 5), errno()),
		close: (fd) => {
			nativeResult("close", close(fd), errno());
		},
		suppressSigpipe: (fd) => {
			nativeResult("fcntl", fcntl(fd, 73, "int", 1), errno());
		},
		initAttributes: (cell) => {
			nativeResult("posix_spawnattr_init", attrInit(cell), 0, true);
		},
		setAttributes: (cell) => {
			nativeResult("posix_spawnattr_setflags", attrFlags(cell, 0x04_00 | 0x40_00), 0, true);
		},
		destroyAttributes: (cell) => {
			nativeResult("posix_spawnattr_destroy", attrDestroy(cell), 0, true);
		},
		initActions: (cell) => {
			nativeResult("posix_spawn_file_actions_init", actionsInit(cell), 0, true);
		},
		openNull: (cell, fd) => {
			nativeResult("posix_spawn_file_actions_addopen", actionsOpen(cell, fd, "/dev/null", 2, 0), 0, true);
		},
		duplicateAction: (cell, fd, target) => {
			nativeResult("posix_spawn_file_actions_adddup2", actionsDup(cell, fd, target), 0, true);
		},
		destroyActions: (cell) => {
			nativeResult("posix_spawn_file_actions_destroy", actionsDestroy(cell), 0, true);
		},
		openStream: (fd, readable) => new Socket({ fd, readable, writable: !readable }),
		spawn: (request, complete) => {
			spawn.async(
				request.pidBytes,
				executable,
				request.actions.cell,
				request.attr.cell,
				request.argv,
				request.envp,
				complete,
			);
		},
		requireRetainedChildren,
	});
	return createRetainedChromiumProcess({
		...resources,
		observeExit: (pid): ChromiumExit | undefined => {
			requireRetainedChildren();
			const bytes = Buffer.alloc(104);
			nativeResult("waitid", waitid(1, pid, bytes, 4 | 32 | 1), errno());
			if (bytes.every((byte) => byte === 0)) {
				return undefined;
			}
			const code = bytes.readInt32LE(8);
			const status = bytes.readInt32LE(20);
			if (
				bytes.readInt32LE(0) !== 20 ||
				bytes.readInt32LE(4) !== 0 ||
				bytes.readInt32LE(12) !== pid ||
				![1, 2, 3].includes(code) ||
				status < 0 ||
				(code === 1 ? status > 255 : status === 0 || status > 31)
			) {
				throw new TypeError("Invalid retained Chromium exit record");
			}
			return code === 1 ? { code: status, signal: undefined } : { code: undefined, signal: status };
		},
		signalGroup: (pid) => {
			requireRetainedChildren();
			nativeResult("kill", kill(-pid, 9), errno());
		},
		hasLiveMembers: (pid) => observation.hasLiveMembers(pid),
		reap: (pid, exit) => {
			const bytes = Buffer.alloc(4);
			const result = nativeResult("waitpid", waitpid(pid, bytes, 1), errno());
			const status = bytes.readInt32LE(0);
			const expected = exit.code === undefined ? exit.signal : exit.code << 8;
			if (result !== pid || (status & ~0x80) !== expected) {
				throw new TypeError("Invalid final Chromium reap result");
			}
		},
		scheduleObservation: (check, delayMilliseconds) => {
			setTimeout(check, delayMilliseconds);
		},
	});
}

interface NativeSpawnCell {
	readonly cell: Buffer;
	owned: boolean;
}

interface DarwinChromiumSpawnRequest {
	readonly pidBytes: Buffer;
	readonly argv: readonly (string | undefined)[];
	readonly envp: readonly (string | undefined)[];
	readonly attr: NativeSpawnCell;
	readonly actions: NativeSpawnCell;
}

/** Checked native operations; successful openStream transfers the descriptor, but a throw may also consume it. */
export interface DarwinChromiumAcquisitionOperations {
	readonly allocate: (size: number) => Buffer;
	readonly pipe: (bytes: Readonly<Buffer>) => void;
	readonly duplicate: (fd: number) => number;
	readonly close: (fd: number) => void;
	readonly suppressSigpipe: (fd: number) => void;
	readonly initAttributes: (cell: Readonly<Buffer>) => void;
	readonly setAttributes: (cell: Readonly<Buffer>) => void;
	readonly destroyAttributes: (cell: Readonly<Buffer>) => void;
	readonly initActions: (cell: Readonly<Buffer>) => void;
	readonly openNull: (cell: Readonly<Buffer>, fd: number) => void;
	readonly duplicateAction: (cell: Readonly<Buffer>, fd: number, target: number) => void;
	readonly destroyActions: (cell: Readonly<Buffer>) => void;
	readonly openStream: (fd: number, readable: boolean) => Socket;
	readonly spawn: (
		request: ReadonlyDeep<DarwinChromiumSpawnRequest>,
		complete: (error: unknown, value?: unknown) => void,
	) => void;
	readonly requireRetainedChildren: () => void;
}

interface DarwinChromiumAcquisitionResources {
	readonly input: Socket;
	readonly output: Socket;
	readonly streamsClosed: Promise<void>;
	readonly acquired: Promise<ChromiumAcquisition>;
	readonly drainNativeResources: () => void;
}

export function acquireDarwinChromium(
	executable: string,
	args: readonly string[],
	env: readonly string[],
	operations: DarwinChromiumAcquisitionOperations,
): DarwinChromiumAcquisitionResources {
	const descriptors = new Set<number>();
	let attr: NativeSpawnCell | undefined = undefined;
	let actions: NativeSpawnCell | undefined = undefined;
	let pidBytes: Buffer | undefined = undefined;
	const streams: Socket[] = [];
	const uncertainDescriptors = new Set<number>();
	const streamCompletions: Promise<void>[] = [];
	const streamFailures: Error[] = [];
	function ownStream(fd: number, readable: boolean): Socket {
		// A failed constructor may have consumed fd. Raw close must never target that number again.
		descriptors.delete(fd);
		let stream: Socket | undefined = undefined;
		try {
			stream = operations.openStream(fd, readable);
		} catch (error) {
			uncertainDescriptors.add(fd);
			throw error;
		}
		streams.push(stream);
		const closed = Promise.withResolvers<void>();
		stream.once("close", () => {
			closed.resolve();
		});
		stream.on("error", (error) => {
			streamFailures.push(error);
		});
		streamCompletions.push(closed.promise);
		return stream;
	}
	function release(fd: number): void {
		// Never retry close after EINTR: the descriptor may already have been consumed.
		try {
			operations.close(fd);
		} catch (error) {
			uncertainDescriptors.add(fd);
			throw error;
		} finally {
			descriptors.delete(fd);
		}
	}
	function makePipe(): readonly [number, number] {
		const bytes = operations.allocate(8);
		operations.pipe(bytes);
		const raw = [bytes.readInt32LE(0), bytes.readInt32LE(4)];
		if (raw.some((fd) => fd < 0) || raw[0] === raw[1]) {
			throw new TypeError("Invalid native Chromium pipe descriptors");
		}
		raw.forEach((fd) => {
			descriptors.add(fd);
		});
		const high = raw.map((fd) => {
			const duplicate = operations.duplicate(fd);
			if (duplicate < 5 || descriptors.has(duplicate)) {
				throw new TypeError("Invalid native Chromium pipe duplicate");
			}
			descriptors.add(duplicate);
			release(fd);
			return duplicate;
		});
		const [read, write] = high;
		if (read === undefined || write === undefined) {
			throw new TypeError("Invalid Chromium pipe allocation");
		}
		return [read, write];
	}
	function cleanup(): Error | undefined {
		const errors: unknown[] = [];
		function attempt(operation: () => void): void {
			try {
				operation();
			} catch (error) {
				errors.push(error);
			}
		}
		if (actions?.owned === true) {
			const owned = actions;
			attempt(() => {
				operations.destroyActions(owned.cell);
				owned.owned = false;
			});
		}
		if (attr?.owned === true) {
			const owned = attr;
			attempt(() => {
				operations.destroyAttributes(owned.cell);
				owned.owned = false;
			});
		}
		descriptors.forEach((fd) => {
			attempt(() => {
				release(fd);
			});
		});
		return errors.length === 0 ? undefined : new AggregateError(errors, "Native Chromium resource drainage failed");
	}
	let input: Socket | undefined = undefined;
	let output: Socket | undefined = undefined;
	try {
		operations.requireRetainedChildren();
		attr = { cell: operations.allocate(8), owned: false };
		actions = { cell: operations.allocate(8), owned: false };
		pidBytes = operations.allocate(4);
		// No event-loop yield between pipe allocation, CLOEXEC duplication and original FD closure.
		const [childRead, parentWrite] = makePipe();
		const [parentRead, childWrite] = makePipe();
		operations.suppressSigpipe(parentWrite);
		operations.initAttributes(attr.cell);
		attr.owned = true;
		operations.initActions(actions.cell);
		actions.owned = true;
		operations.setAttributes(attr.cell);
		for (const fd of [0, 1, 2]) {
			operations.openNull(actions.cell, fd);
		}
		operations.duplicateAction(actions.cell, childRead, 3);
		operations.duplicateAction(actions.cell, childWrite, 4);
		input = ownStream(parentWrite, false);
		output = ownStream(parentRead, true);
	} catch (error) {
		const failure = cleanup();
		let draining: Promise<void> | undefined = undefined;
		const drain = async (): Promise<void> => {
			const destroyFailures: Error[] = [];
			streams.forEach((stream) => {
				try {
					stream.destroy();
				} catch (destroyError) {
					destroyFailures.push(errorCause(destroyError));
				}
			});
			if (destroyFailures.length > 0) {
				throw new AggregateError(destroyFailures, "Chromium preparation stream closure failed", { cause: error });
			}
			await Promise.all(streamCompletions);
			if (
				failure !== undefined ||
				attr?.owned === true ||
				actions?.owned === true ||
				descriptors.size > 0 ||
				uncertainDescriptors.size > 0 ||
				streamFailures.length > 0
			) {
				throw (
					failure ??
					new LockedPreviewError("Native Chromium preparation resources are still owned.", {
						cause:
							streamFailures.length > 0
								? new AggregateError(streamFailures, "Chromium preparation stream closure failed")
								: undefined,
					})
				);
			}
		};
		throw new ChromiumPreparationError(errorCause(error), () => {
			draining ??= drain();
			return draining;
		});
	}
	const streamsClosed = (async () => {
		await Promise.all(streamCompletions);
	})();
	const acquisition = Promise.withResolvers<ChromiumAcquisition>();
	const request: DarwinChromiumSpawnRequest = {
		pidBytes,
		argv: [executable, ...args, undefined],
		envp: [...env, undefined],
		attr,
		actions,
	};
	const inputStream = input;
	const outputStream = output;
	let completed = false;
	function complete(nativeError: unknown, value?: unknown): void {
		if (completed) {
			return;
		}
		completed = true;
		if (nativeError !== null && nativeError !== undefined) {
			acquisition.resolve({
				kind: "uncertain",
				failure: new ChromiumUnavailableError({ cause: errorCause(nativeError) }),
			});
			return;
		}
		let pid = 0;
		try {
			nativeResult("posix_spawn", value, 0, true);
			pid = request.pidBytes.readInt32LE(0);
			if (pid <= 1) {
				throw new TypeError("Native spawn returned an invalid child identity");
			}
		} catch (error) {
			const failure = new ChromiumUnavailableError({ cause: error });
			if (!(error instanceof NativeSyscallError)) {
				acquisition.resolve({ kind: "uncertain", failure });
				return;
			}
			const resourceFailure = cleanup();
			acquisition.resolve({ kind: "failed", failure, resourceFailure });
			return;
		}
		acquisition.resolve({ kind: "spawned", pid, resourceFailure: cleanup() });
	}
	try {
		// The callback retains cells, argv/envp and all source FDs through actual native completion.
		operations.spawn(request, complete);
	} catch (error) {
		complete(error);
	}
	return {
		input: inputStream,
		output: outputStream,
		streamsClosed,
		acquired: acquisition.promise,
		drainNativeResources: () => {
			// Retain the request as well as source descriptors after uncertain asynchronous completion.
			if (
				!completed ||
				request.attr.owned ||
				request.actions.owned ||
				descriptors.size > 0 ||
				uncertainDescriptors.size > 0
			) {
				throw new LockedPreviewError("Native Chromium resources are still owned.");
			}
			if (streamFailures.length > 0) {
				throw new AggregateError(streamFailures, "Chromium stream closure failed");
			}
		},
	};
}
