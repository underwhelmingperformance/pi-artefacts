import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { KernelLocks } from "./kernel-lock.ts";
import type {
	ExistingLockProbe,
	ExistingLockState,
	KernelLock,
	KernelLockProvider,
	LockOptions,
	LockScope,
	LockState,
} from "./kernel-lock.ts";

export class RuntimeLease {
	readonly id: string;
	readonly #lock: KernelLock;

	private constructor(id: string, lock: KernelLock) {
		this.id = id;
		this.#lock = lock;
	}

	static async open(
		directory: string,
		locks: KernelLockProvider = new KernelLocks(),
		options: LockOptions = {},
	): Promise<RuntimeLease> {
		const id = randomUUID();
		return new RuntimeLease(id, await locks.acquire(leasePath(directory, id), options));
	}

	run<Value>(operation: (scope: LockScope) => Promise<Value>, signal?: Readonly<AbortSignal>): Promise<Value> {
		return this.#lock.run(operation, signal);
	}

	close(): Promise<void> {
		return this.#lock.close();
	}
}

export function probeRuntimeLease(
	directory: string,
	id: string,
	locks: KernelLockProvider = new KernelLocks(),
): Promise<LockState> {
	return Promise.try(() => locks.probe(leasePath(directory, id)));
}

export function probeExistingRuntimeLease(
	directory: string,
	id: string,
	locks: ExistingLockProbe = new KernelLocks(),
): Promise<ExistingLockState> {
	return Promise.try(() => locks.probeExisting(leasePath(directory, id)));
}

function leasePath(directory: string, id: string): string {
	if (typeof id !== "string" || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(id)) {
		throw new TypeError("Invalid runtime lease identity");
	}
	return join(directory, `runtime-${id}.lock`);
}
