/// <reference lib="esnext.error" />

import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { basename, dirname, join } from "node:path";

import { parseRuntimeLeaseFileIdentity, sameRuntimeLeaseFile } from "../domain/runtime-lease.ts";
import type { RuntimeLeaseFileIdentity } from "../domain/runtime-lease.ts";
import {
	errorCause,
	ExistingLockIdentityMismatchError,
	ForeignRuntimeAdmissionError,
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
	readonly existingOnly?: boolean;
}

export interface LockScope {
	readonly signal: Readonly<AbortSignal> | undefined;
	/** Register work before the callback returns; each promise must cover all of its I/O. */
	readonly track: <Value>(operation: () => Promise<Value>) => Promise<Value>;
}

/** Synchronous terminal recovery after the tracked child has closed and drained; must not start I/O. */
export type PostDrainRecovery<Value> = (failure: Readonly<Error>) => Value;

export interface KernelLock {
	readonly ownedFileIdentity?: () => RuntimeLeaseFileIdentity;
	readonly run: <Value>(
		operation: (scope: LockScope) => Promise<Value>,
		signal?: Readonly<AbortSignal>,
	) => Promise<Value>;
	readonly close: () => Promise<void>;
}

export type LockState = "held" | "free";

export type ExistingLockState = "missing" | LockState;

export interface ExistingLockProbe {
	/** Only "free" proves independent existing-descriptor acquisition; expected identity must match that descriptor. */
	readonly probeExisting: (path: string, expected?: RuntimeLeaseFileIdentity) => Promise<ExistingLockState>;
}

export interface KernelLockProvider extends Partial<ExistingLockProbe> {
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

const scopeContext = new AsyncLocalStorage<IoScope>();
const scopeOwners = new WeakMap<LockScope, LockScopeOwner>();

class IoScope implements LockScope {
	readonly signal: Readonly<AbortSignal> | undefined;
	readonly #pending = new Set<Promise<unknown>>();
	readonly #owner: LockScopeOwner | undefined;
	#closing = false;

	constructor(signal: Readonly<AbortSignal> | undefined, owner?: LockScopeOwner) {
		this.signal = signal;
		this.#owner = owner;
		if (owner) {
			scopeOwners.set(this, owner);
			Object.freeze(this);
		}
	}

	track<Value>(
		operation: (scope: LockScope) => Promise<Value>,
		recover?: PostDrainRecovery<NoInfer<Value>>,
	): Promise<Value> {
		return this.#register(() =>
			this.#owner ? runScoped(operation, this.signal, this.#owner, recover) : execute(() => operation(this)),
		);
	}

	admit<Value>(
		operation: (scope: LockScope) => Promise<Value>,
		signal: Readonly<AbortSignal> | undefined,
	): Promise<Value> {
		return this.#register(() => runScoped(operation, signal, this.#owner));
	}

	#register<Value>(operation: () => Promise<Value>): Promise<Value> {
		if (this.#closing) {
			return Promise.reject(new LeaseClosedError());
		}
		const pending = execute(operation);
		this.#pending.add(pending);
		void this.#forgetSuccess(pending);
		return pending;
	}

	async #forgetSuccess(pending: Promise<unknown>): Promise<void> {
		// Retain failures in admission order for drain, but release completed pages immediately.
		const [result] = await Promise.allSettled([pending]);
		if (result.status === "fulfilled") {
			this.#pending.delete(pending);
		}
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

export function runIoScope<Value>(
	operation: (scope: LockScope) => Promise<Value>,
	signal: Readonly<AbortSignal> | undefined,
): Promise<Value> {
	const parent = scopeContext.getStore();
	return parent ? parent.admit(operation, signal) : runScoped(operation, signal);
}

export class LockScopeOwner {
	run<Value>(
		lock: KernelLock,
		operation: (scope: LockScope) => Promise<Value>,
		signal?: Readonly<AbortSignal>,
	): Promise<Value> {
		// A new lifetime admission must not inherit a different runtime's scope.
		return scopeContext.exit(() => lock.run(() => runScoped(operation, signal, this), signal));
	}

	track<Value>(
		scope: LockScope,
		operation: (scope: LockScope) => Promise<Value>,
		recover?: PostDrainRecovery<NoInfer<Value>>,
	): Promise<Value> {
		if (scopeOwners.get(scope) !== this || !(scope instanceof IoScope)) {
			return Promise.reject(new ForeignRuntimeAdmissionError());
		}
		return scope.track(operation, recover);
	}
}

async function runScoped<Value>(
	operation: (scope: LockScope) => Promise<Value>,
	signal: Readonly<AbortSignal> | undefined,
	owner?: LockScopeOwner,
	recover?: PostDrainRecovery<NoInfer<Value>>,
): Promise<Value> {
	// Admit the operation before user code can request closure.
	await Promise.resolve();
	const scope = new IoScope(signal, owner);
	const invoke = () => execute(() => operation(scope));
	const [result] = await Promise.allSettled([owner ? scopeContext.run(scope, invoke) : invoke()]);
	const failures = await scope.drain();
	if (result.status === "rejected") {
		const failure = scopedFailure(errorCause(result.reason), failures, owner !== undefined);
		if (recover) {
			return scopeContext.run(scope, () => recover(failure));
		}
		throw failure;
	}
	const [primary, ...secondary] = failures;
	if (primary) {
		const failure = scopedFailure(primary, secondary, owner !== undefined);
		if (recover) {
			return scopeContext.run(scope, () => recover(failure));
		}
		throw failure;
	}
	return result.value;
}

function containsFailure(primary: Readonly<Error>, target: Readonly<Error>): boolean {
	const pending = [primary];
	const visited = new Set<Readonly<Error>>();
	while (pending.length > 0) {
		const current = pending.pop();
		if (!current || visited.has(current)) {
			continue;
		}
		if (current === target) {
			return true;
		}
		visited.add(current);
		if (!Error.isError(current)) {
			continue;
		}
		try {
			const { cause } = current;
			if (Error.isError(cause)) {
				pending.push(cause);
			}
		} catch {
			// A failed cause lookup must not prevent inspection of aggregate members.
		}
		try {
			if (current instanceof AggregateError) {
				current.errors.forEach((error: unknown) => {
					if (Error.isError(error)) {
						pending.push(error);
					}
				});
			}
		} catch {
			// Unclassifiable errors still belong to the original failure; inspection must not replace them.
		}
	}
	return false;
}

function scopedFailure(
	primary: Readonly<Error>,
	trackedFailures: readonly Readonly<Error>[],
	descendants: boolean,
): Error {
	// Joined native descendants can report a failure already represented in the callback error.
	const secondary = descendants ? trackedFailures.filter((error) => !containsFailure(primary, error)) : trackedFailures;
	const failures = [...new Set([primary, ...secondary])];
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
	readonly #identity: RuntimeLeaseFileIdentity;
	readonly #active = new Set<Promise<unknown>>();
	#closing: Promise<void> | undefined;

	constructor(
		path: string,
		handle: Readonly<KernelLockHandle>,
		releaseTurn: () => void,
		identity: RuntimeLeaseFileIdentity,
	) {
		this.#path = path;
		this.#handle = handle;
		this.#releaseTurn = releaseTurn;
		this.#identity = { ...identity };
	}

	readonly ownedFileIdentity = (): RuntimeLeaseFileIdentity => ({ ...this.#identity });

	run<Value>(operation: (scope: LockScope) => Promise<Value>, signal?: Readonly<AbortSignal>): Promise<Value> {
		if (this.#closing) {
			return Promise.reject(new LeaseClosedError());
		}
		const pending = runIoScope(operation, signal);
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
		const wait: LockWait = { waitMs, deadline: waitMs === 0 ? 0 : this.#io.now() + waitMs, signal: options.signal };
		checkCancelled(path, wait.signal);
		const admitted = await this.#path(path);
		const { path: canonical } = admitted;
		checkCancelled(canonical, wait.signal);
		if (waitMs === 0 && this.#turns.has(canonical)) {
			throw new LockTimeoutError(canonical, waitMs);
		}
		const { ready, release } = this.#enqueue(canonical);
		let handle: KernelLockHandle | undefined = undefined;
		try {
			if (waitMs > 0) {
				await this.#waitForTurn(ready, canonical, wait);
			}
			checkCancelled(canonical, wait.signal);
			await verifyParent(admitted, this.#io);
			const flags = constants.O_RDWR | constants.O_NOFOLLOW | (options.existingOnly === true ? 0 : constants.O_CREAT);
			handle = await this.#io.open(canonical, flags, 0o600);
			await this.#acquireDescriptor(admitted, handle, wait);
			const descriptor = await handle.stat({ bigint: true });
			const identity = parseRuntimeLeaseFileIdentity({ device: String(descriptor.dev), inode: String(descriptor.ino) });
			await verifyInode(canonical, handle, this.#io);
			await verifyParent(admitted, this.#io);
			checkCancelled(canonical, wait.signal);
			if (waitMs > 0 && this.#io.now() > wait.deadline) {
				throw new LockTimeoutError(canonical, waitMs);
			}
			return new HeldKernelLock(canonical, handle, release, identity);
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
			if (waitMs === 0) {
				throw new LockTimeoutError(path, waitMs);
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

	async probeExisting(path: string, expected?: RuntimeLeaseFileIdentity): Promise<ExistingLockState> {
		const expectedIdentity = expected === undefined ? undefined : parseRuntimeLeaseFileIdentity(expected);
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
					if (expectedIdentity) {
						const descriptor = await handle.stat({ bigint: true });
						const actual = { device: String(descriptor.dev), inode: String(descriptor.ino) };
						if (!sameRuntimeLeaseFile(expectedIdentity, actual)) {
							throw new ExistingLockIdentityMismatchError(canonical, expectedIdentity, actual);
						}
					}
					const state = this.#nativeLocks.tryLock(handle.fd) ? "free" : "held";
					await verifyInode(canonical, handle, this.#io);
					await verifyParent(admitted, this.#io);
					return state;
				} catch (error) {
					if (!handle && error instanceof Error && "code" in error && error.code === "ENOENT") {
						await verifyParent(admitted, this.#io);
						return "missing";
					}
					if (error instanceof StorageIoError || error instanceof ExistingLockIdentityMismatchError) {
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
		throw new LockCancelledError(path, signal);
	}
}
