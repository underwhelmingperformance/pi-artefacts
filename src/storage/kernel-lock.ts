import { constants } from "node:fs";
import { basename, dirname, join } from "node:path";

import {
	errorCause,
	LeaseClosedError,
	LockCancelledError,
	LockDeviceMismatchError,
	LockTimeoutError,
	StorageIoError,
	UnsupportedFilesystemError,
} from "./errors.ts";
import { admitLocalFilesystem, probeFilesystem } from "./filesystem.ts";
import type { FilesystemProbe } from "./filesystem.ts";
import type { NativeLocks } from "./fs-native-extensions.d.ts";
import { nodeKernelLockIo } from "./kernel-lock-io.ts";
import type { KernelLockHandle, KernelLockIo } from "./kernel-lock-io.ts";
import { nativeLocks } from "./kernel-lock-native.ts";

export interface LockOptions {
	readonly signal?: Readonly<AbortSignal>;
	readonly waitMs?: number;
}

export interface LockScope {
	readonly signal: Readonly<AbortSignal> | undefined;
	/** Register work before the callback returns; each promise must cover all of its I/O. */
	readonly track: <Value>(operation: () => Promise<Value>) => Promise<Value>;
}

export interface KernelLock {
	readonly run: <Value>(
		operation: (scope: LockScope) => Promise<Value>,
		signal?: Readonly<AbortSignal>,
	) => Promise<Value>;
	readonly close: () => Promise<void>;
}

export type LockState = "held" | "free";

export type ExistingLockState = "missing" | LockState;

export interface ExistingLockProbe {
	/** Only "free" proves acquisition through an independently opened existing descriptor. */
	readonly probeExisting: (path: string) => Promise<ExistingLockState>;
}

export interface KernelLockProvider {
	readonly acquire: (path: string, options?: LockOptions) => Promise<KernelLock>;
	readonly probe: (path: string) => Promise<LockState>;
}

interface AdmittedLockPath {
	readonly path: string;
	readonly directory: string;
	readonly device: number;
	readonly directoryInode: number;
}

interface LockWait {
	readonly waitMs: number;
	readonly deadline: number;
	readonly signal: Readonly<AbortSignal> | undefined;
}

interface LocalTurn {
	readonly promise: Promise<void>;
	readonly resolve: () => void;
}

class IoScope implements LockScope {
	readonly signal: Readonly<AbortSignal> | undefined;
	readonly #pending: Promise<unknown>[] = [];
	#closing = false;

	constructor(signal: Readonly<AbortSignal> | undefined) {
		this.signal = signal;
	}

	track<Value>(operation: () => Promise<Value>): Promise<Value> {
		if (this.#closing) {
			return Promise.reject(new LeaseClosedError());
		}
		const pending = execute(operation);
		this.#pending.push(pending);
		// Attach handlers immediately, including when the caller does not await the I/O.
		void Promise.allSettled([pending]);
		return pending;
	}

	async drain(): Promise<readonly Error[]> {
		this.#closing = true;
		const results = await Promise.allSettled(this.#pending);
		return results.flatMap((result) => (result.status === "rejected" ? [errorCause(result.reason)] : []));
	}
}

function execute<Value>(operation: () => Promise<Value>): Promise<Value> {
	return Promise.try(operation);
}

async function runScoped<Value>(
	operation: (scope: LockScope) => Promise<Value>,
	signal: Readonly<AbortSignal> | undefined,
): Promise<Value> {
	// Admit the operation before user code can request closure.
	await Promise.resolve();
	const scope = new IoScope(signal);
	const [result] = await Promise.allSettled([execute(() => operation(scope))]);
	const failures = await scope.drain();
	if (result.status === "rejected") {
		throw scopedFailure(errorCause(result.reason), failures);
	}
	const [primary, ...secondary] = failures;
	if (primary) {
		throw scopedFailure(primary, secondary);
	}
	return result.value;
}

function scopedFailure(primary: Readonly<Error>, trackedFailures: readonly Readonly<Error>[]): Error {
	const failures = [...new Set([primary, ...trackedFailures])];
	return failures.length === 1
		? primary
		: new AggregateError(failures, "Lock callback and tracked I/O failed", { cause: primary });
}

async function withRelease<Value>(operation: () => Promise<Value>, release: () => Promise<void>): Promise<Value> {
	const [result] = await Promise.allSettled([execute(operation)]);
	const [released] = await Promise.allSettled([execute(release)]);
	if (released.status === "rejected") {
		if (result.status === "rejected") {
			const primary = errorCause(result.reason);
			throw new AggregateError([primary, errorCause(released.reason)], "Lock operation and release failed", {
				cause: primary,
			});
		}
		throw errorCause(released.reason);
	}
	if (result.status === "rejected") {
		throw errorCause(result.reason);
	}
	return result.value;
}

class HeldKernelLock implements KernelLock {
	readonly #path: string;
	readonly #handle: KernelLockHandle;
	readonly #releaseTurn: () => void;
	readonly #active = new Set<Promise<unknown>>();
	#closing: Promise<void> | undefined;

	constructor(path: string, handle: Readonly<KernelLockHandle>, releaseTurn: () => void) {
		this.#path = path;
		this.#handle = handle;
		this.#releaseTurn = releaseTurn;
	}

	run<Value>(operation: (scope: LockScope) => Promise<Value>, signal?: Readonly<AbortSignal>): Promise<Value> {
		if (this.#closing) {
			return Promise.reject(new LeaseClosedError());
		}
		const pending = runScoped(operation, signal);
		this.#active.add(pending);
		void this.#forget(pending);
		return pending;
	}

	async #forget(pending: Promise<unknown>): Promise<void> {
		await Promise.allSettled([pending]);
		this.#active.delete(pending);
	}

	close(): Promise<void> {
		this.#closing ??= this.#drain();
		return this.#closing;
	}

	async #drain(): Promise<void> {
		await Promise.allSettled(this.#active);
		try {
			await closeHandle(this.#path, this.#handle);
		} finally {
			this.#releaseTurn();
		}
	}
}

export class KernelLocks implements KernelLockProvider, ExistingLockProbe {
	readonly #probeFilesystem: FilesystemProbe;
	readonly #nativeLocks: NativeLocks;
	readonly #io: KernelLockIo;
	readonly #turns = new Map<string, LocalTurn[]>();

	constructor(
		probe: FilesystemProbe = probeFilesystem,
		locks: NativeLocks = nativeLocks,
		io: KernelLockIo = nodeKernelLockIo,
	) {
		this.#probeFilesystem = probe;
		this.#nativeLocks = locks;
		this.#io = io;
	}

	async #path(path: string): Promise<AdmittedLockPath> {
		try {
			const parent = await this.#io.realpath(dirname(path));
			const admitted = await this.#io.lstat(parent);
			if (!admitted.isDirectory()) {
				throw new StorageIoError(path, new Error("Lock parent must be a directory"));
			}
			await admitLocalFilesystem(parent, this.#probeFilesystem);
			const current = await this.#io.lstat(parent);
			if (!current.isDirectory() || current.dev !== admitted.dev || current.ino !== admitted.ino) {
				throw new StorageIoError(path, new Error("Lock parent changed during filesystem admission"));
			}
			return {
				path: join(parent, basename(path)),
				directory: parent,
				device: admitted.dev,
				directoryInode: admitted.ino,
			};
		} catch (error) {
			if (error instanceof StorageIoError || error instanceof UnsupportedFilesystemError) {
				throw error;
			}
			throw new StorageIoError(path, errorCause(error));
		}
	}

	#enqueue(path: string): { ready: Promise<void>; release: () => void } {
		const turn = Promise.withResolvers<void>();
		const queue = this.#turns.get(path) ?? [];
		queue.push(turn);
		this.#turns.set(path, queue);
		if (queue.length === 1) {
			turn.resolve();
		}
		return {
			ready: turn.promise,
			release: (): void => {
				const position = queue.indexOf(turn);
				if (position === -1) {
					return;
				}
				queue.splice(position, 1);
				if (queue.length === 0) {
					this.#turns.delete(path);
				} else if (position === 0) {
					queue[0]?.resolve();
				}
			},
		};
	}

	async acquire(path: string, options: LockOptions = {}): Promise<KernelLock> {
		const waitMs = options.waitMs ?? 5000;
		if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > 2_147_483_647) {
			throw new RangeError("Lock waitMs must be between 0 and 2147483647");
		}
		const wait: LockWait = { waitMs, deadline: this.#io.now() + waitMs, signal: options.signal };
		checkCancelled(path, wait.signal);
		const admitted = await this.#path(path);
		const { path: canonical } = admitted;
		const { ready, release } = this.#enqueue(canonical);
		let handle: KernelLockHandle | undefined = undefined;
		try {
			await this.#waitForTurn(ready, canonical, wait);
			checkCancelled(canonical, wait.signal);
			await verifyParent(admitted, this.#io);
			handle = await this.#io.open(canonical, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
			await this.#acquireDescriptor(admitted, handle, wait);
			await verifyInode(canonical, handle, this.#io);
			await verifyParent(admitted, this.#io);
			checkCancelled(canonical, wait.signal);
			if (waitMs > 0 && this.#io.now() > wait.deadline) {
				throw new LockTimeoutError(canonical, waitMs);
			}
			return new HeldKernelLock(canonical, handle, release);
		} catch (error) {
			const primary =
				error instanceof LockCancelledError || error instanceof LockTimeoutError || error instanceof StorageIoError
					? error
					: new StorageIoError(canonical, errorCause(error));
			return withRelease(
				() => Promise.reject(primary),
				async () => {
					try {
						if (handle) {
							await closeHandle(canonical, handle);
						}
					} finally {
						release();
					}
				},
			);
		}
	}

	async #acquireDescriptor(
		admitted: Readonly<AdmittedLockPath>,
		handle: Readonly<KernelLockHandle>,
		wait: LockWait,
	): Promise<void> {
		const { path } = admitted;
		const { waitMs, deadline, signal } = wait;
		for (;;) {
			checkCancelled(path, signal);
			if (waitMs > 0 && this.#io.now() > deadline) {
				throw new LockTimeoutError(path, waitMs);
			}
			await verifyDevice(path, handle, admitted.device);
			await verifyParent(admitted, this.#io);
			checkCancelled(path, signal);
			if (waitMs > 0 && this.#io.now() > deadline) {
				throw new LockTimeoutError(path, waitMs);
			}
			if (this.#nativeLocks.tryLock(handle.fd)) {
				return;
			}
			const remaining = deadline - this.#io.now();
			if (remaining <= 0) {
				throw new LockTimeoutError(path, waitMs);
			}
			try {
				await this.#io.delay(Math.min(10, remaining), signal);
			} catch (error) {
				checkCancelled(path, signal);
				throw error;
			}
		}
	}

	async #waitForTurn(previous: Promise<void>, path: string, wait: LockWait): Promise<void> {
		const { waitMs, deadline, signal } = wait;
		const timer = new AbortController();
		const timeout = async (): Promise<void> => {
			try {
				await this.#io.delay(Math.max(0, deadline - this.#io.now()), timer.signal);
			} catch (error) {
				checkCancelled(path, signal);
				throw error;
			}
			throw new LockTimeoutError(path, waitMs);
		};
		const abort = (): void => {
			timer.abort();
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			checkCancelled(path, signal);
			await Promise.race([previous, timeout()]);
		} finally {
			signal?.removeEventListener("abort", abort);
			timer.abort();
		}
	}

	async withLock<Value>(
		path: string,
		options: LockOptions,
		operation: (scope: LockScope) => Promise<Value>,
	): Promise<Value> {
		const lock = await this.acquire(path, options);
		return withRelease(
			() => lock.run(operation, options.signal),
			() => lock.close(),
		);
	}

	async probe(path: string): Promise<LockState> {
		const state = await this.probeExisting(path);
		return state === "missing" ? "free" : state;
	}

	async probeExisting(path: string): Promise<ExistingLockState> {
		const admitted = await this.#path(path);
		const { path: canonical } = admitted;
		let handle: KernelLockHandle | undefined = undefined;
		return withRelease(
			async () => {
				try {
					await verifyParent(admitted, this.#io);
					// Always open anew: dup() or a cached owner FD would share lock ownership.
					handle = await this.#io.open(canonical, constants.O_RDWR | constants.O_NOFOLLOW);
					await verifyDevice(canonical, handle, admitted.device);
					await verifyParent(admitted, this.#io);
					const state = this.#nativeLocks.tryLock(handle.fd) ? "free" : "held";
					await verifyInode(canonical, handle, this.#io);
					await verifyParent(admitted, this.#io);
					return state;
				} catch (error) {
					if (!handle && error instanceof Error && "code" in error && error.code === "ENOENT") {
						await verifyParent(admitted, this.#io);
						return "missing";
					}
					if (error instanceof StorageIoError) {
						throw error;
					}
					throw new StorageIoError(canonical, errorCause(error));
				}
			},
			async () => {
				if (handle) {
					await closeHandle(canonical, handle);
				}
			},
		);
	}
}

async function closeHandle(path: string, handle: Readonly<KernelLockHandle>): Promise<void> {
	try {
		await handle.close();
	} catch (error) {
		throw new StorageIoError(path, errorCause(error));
	}
}

async function verifyParent(admitted: Readonly<AdmittedLockPath>, io: KernelLockIo): Promise<void> {
	try {
		const current = await io.lstat(admitted.directory);
		if (!current.isDirectory() || current.dev !== admitted.device || current.ino !== admitted.directoryInode) {
			throw new Error("Lock parent changed after filesystem admission");
		}
	} catch (error) {
		throw new StorageIoError(admitted.path, errorCause(error));
	}
}

async function verifyDevice(path: string, handle: Readonly<KernelLockHandle>, admittedDevice: number): Promise<void> {
	const { dev } = await handle.stat();
	if (dev !== admittedDevice) {
		throw new StorageIoError(path, new LockDeviceMismatchError(admittedDevice, dev));
	}
}

async function verifyInode(path: string, handle: Readonly<KernelLockHandle>, io: KernelLockIo): Promise<void> {
	const descriptor = await handle.stat();
	const entry = await io.lstat(path);
	if (!descriptor.isFile() || descriptor.nlink !== 1 || descriptor.ino !== entry.ino || descriptor.dev !== entry.dev) {
		throw new StorageIoError(path, new Error("Lock path must retain its single stable regular inode"));
	}
}

function checkCancelled(path: string, signal: Readonly<AbortSignal> | undefined): void {
	if (signal?.aborted === true) {
		throw new LockCancelledError(path);
	}
}
