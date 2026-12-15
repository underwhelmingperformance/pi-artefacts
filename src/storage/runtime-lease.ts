import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

import { parseRuntimeLeaseFileIdentity, sameRuntimeLeaseFile } from "../domain/runtime-lease.ts";
import type { RuntimeLeaseFileIdentity } from "../domain/runtime-lease.ts";
import { UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import {
	errorCause,
	ExistingLockIdentityMismatchError,
	RuntimeLeaseEvidenceUnavailableError,
	StorageIoError,
} from "./errors.ts";
import { KernelLocks, LockScopeOwner } from "./kernel-lock.ts";
import type {
	ExistingLockProbe,
	ExistingLockState,
	KernelLock,
	KernelLockProvider,
	LockOptions,
	LockScope,
	LockState,
	PostDrainRecovery,
} from "./kernel-lock.ts";

function evidenceFailure(primary: Readonly<Error>, secondary: unknown): AggregateError {
	return new AggregateError([primary, errorCause(secondary)], "Runtime lease evidence and release failed", {
		cause: primary,
	});
}

export class RuntimeLease {
	readonly id: string;
	readonly #lock: KernelLock;
	readonly #identity: RuntimeLeaseFileIdentity | undefined;
	readonly #scopeOwner = new LockScopeOwner();

	private constructor(id: string, lock: KernelLock, identity: RuntimeLeaseFileIdentity | undefined) {
		this.id = id;
		this.#lock = lock;
		this.#identity = identity;
	}

	static async open(
		directory: string,
		locks: KernelLockProvider = new KernelLocks(),
		options: LockOptions = {},
	): Promise<RuntimeLease> {
		const id = randomUUID();
		const lock = await locks.acquire(leasePath(directory, id), options);
		try {
			const identity = lock.ownedFileIdentity?.();
			return new RuntimeLease(id, lock, identity === undefined ? undefined : parseRuntimeLeaseFileIdentity(identity));
		} catch (error) {
			const primary = errorCause(error);
			const [release] = await Promise.allSettled([Promise.try(() => lock.close())]);
			if (release.status === "rejected") {
				throw evidenceFailure(primary, release.reason);
			}
			throw primary;
		}
	}

	run<Value>(operation: (scope: LockScope) => Promise<Value>, signal?: Readonly<AbortSignal>): Promise<Value> {
		return this.#scopeOwner.run(this.#lock, operation, signal);
	}

	track<Value>(
		scope: LockScope,
		operation: (scope: LockScope) => Promise<Value>,
		recover?: PostDrainRecovery<NoInfer<Value>>,
	): Promise<Value> {
		return this.#scopeOwner.track(scope, operation, recover);
	}

	ownedFileIdentity(): RuntimeLeaseFileIdentity {
		if (!this.#identity) {
			throw new RuntimeLeaseEvidenceUnavailableError();
		}
		return { ...this.#identity };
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
	expected?: RuntimeLeaseFileIdentity,
): Promise<ExistingLockState> {
	return Promise.try(() =>
		expected === undefined
			? locks.probeExisting(leasePath(directory, id))
			: locks.probeExisting(leasePath(directory, id), expected),
	);
}

export async function verifyRuntimeLeaseIdentity(
	directory: string,
	id: string,
	expected: RuntimeLeaseFileIdentity,
): Promise<void> {
	const actual = await readExistingRuntimeLeaseIdentity(directory, id);
	if (!actual) {
		throw new UnsafeStoreEntryError(leasePath(directory, id));
	}
	if (!sameRuntimeLeaseFile(expected, actual)) {
		throw new ExistingLockIdentityMismatchError(leasePath(directory, id), expected, actual);
	}
}

export async function readExistingRuntimeLeaseIdentity(
	directory: string,
	id: string,
): Promise<RuntimeLeaseFileIdentity | undefined> {
	const path = leasePath(directory, id);
	try {
		const info = await lstat(path, { bigint: true });
		if (!info.isFile() || info.nlink !== 1n) {
			throw new UnsafeStoreEntryError(path);
		}
		return parseRuntimeLeaseFileIdentity({ device: String(info.dev), inode: String(info.ino) });
	} catch (error) {
		if (hasFileErrorCode(error, "ENOENT")) {
			return undefined;
		}
		if (error instanceof UnsafeStoreEntryError) {
			throw error;
		}
		throw new StorageIoError(path, errorCause(error));
	}
}

function leasePath(directory: string, id: string): string {
	if (typeof id !== "string" || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(id)) {
		throw new TypeError("Invalid runtime lease identity");
	}
	return join(directory, `runtime-${id}.lock`);
}
