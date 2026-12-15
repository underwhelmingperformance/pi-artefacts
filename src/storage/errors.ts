/// <reference lib="esnext.error" />

import type { RuntimeLeaseFileIdentity } from "../domain/runtime-lease.ts";

export class ExistingLockIdentityMismatchError extends Error {
	override readonly name = "ExistingLockIdentityMismatchError";
	readonly path: string;
	readonly expected: RuntimeLeaseFileIdentity;
	readonly actual: RuntimeLeaseFileIdentity;
	constructor(path: string, expected: RuntimeLeaseFileIdentity, actual: RuntimeLeaseFileIdentity) {
		super("Existing lock descriptor differs from its recorded owner identity");
		this.path = path;
		this.expected = { ...expected };
		this.actual = { ...actual };
	}
}

export class ForeignRuntimeAdmissionError extends Error {
	override readonly name = "ForeignRuntimeAdmissionError";
	constructor() {
		super("Admission does not belong to this runtime");
	}
}

export class RuntimeLeaseEvidenceUnavailableError extends Error {
	override readonly name = "RuntimeLeaseEvidenceUnavailableError";
	constructor() {
		super("Runtime lease provider supplies no owned descriptor identity");
	}
}

export class ManagedLockEvidenceUnavailableError extends Error {
	override readonly name = "ManagedLockEvidenceUnavailableError";
	readonly path: string;
	constructor(path: string) {
		super("Managed lock provider supplies no owned descriptor identity (KernelLock.ownedFileIdentity)");
		this.path = path;
	}
}

export class StorageIoError extends Error {
	override readonly name = "StorageIoError";
	override readonly cause: Error;
	readonly path: string;
	constructor(path: string, cause: Readonly<Error>) {
		super("Storage filesystem operation failed", { cause });
		this.path = path;
		this.cause = cause;
	}
}

export class UnsupportedFilesystemError extends Error {
	override readonly name = "UnsupportedFilesystemError";
	readonly path: string;
	readonly platform: string;
	readonly filesystem: string;
	constructor(path: string, platform: string, filesystem: string, options?: Readonly<ErrorOptions>) {
		super("Storage requires a tested local filesystem profile", options);
		this.path = path;
		this.platform = platform;
		this.filesystem = filesystem;
	}
}

export class LockDeviceMismatchError extends Error {
	override readonly name = "LockDeviceMismatchError";
	readonly admittedDevice: number;
	readonly descriptorDevice: number;

	constructor(admittedDevice: number, descriptorDevice: number) {
		super("Lock descriptor must be on the admitted directory device");
		this.admittedDevice = admittedDevice;
		this.descriptorDevice = descriptorDevice;
	}
}

export class LockTimeoutError extends Error {
	override readonly name = "LockTimeoutError";
	readonly path: string;
	readonly waitMs: number;
	constructor(path: string, waitMs: number) {
		super("Kernel lock acquisition deadline exceeded");
		this.path = path;
		this.waitMs = waitMs;
	}
}

export class LockCancelledError extends Error {
	override readonly name = "LockCancelledError";
	readonly path: string;
	readonly #cancellationSignal: Readonly<AbortSignal> | undefined;

	constructor(path: string, signal?: Readonly<AbortSignal>) {
		super("Kernel lock acquisition cancelled");
		this.path = path;
		this.#cancellationSignal = signal?.aborted === true ? signal : undefined;
	}

	wasCancelledBy(reason: unknown): boolean {
		return reason !== undefined && Object.is(this.#cancellationSignal?.reason, reason);
	}

	static wasCancelledBySignal(error: unknown, signal: Readonly<AbortSignal>): boolean {
		return (
			typeof error === "object" &&
			error !== null &&
			#cancellationSignal in error &&
			error.#cancellationSignal === signal
		);
	}
}

export class LeaseClosedError extends Error {
	override readonly name = "LeaseClosedError";
	constructor() {
		super("Lifetime lease is closing or closed");
	}
}

export function errorCause(value: unknown): Error {
	return Error.isError(value) ? value : new Error("Non-error thrown by filesystem operation", { cause: value });
}

export class PublicationFailurePersistenceError extends AggregateError {
	override readonly name = "PublicationFailurePersistenceError";
	constructor(primaryFailure: unknown, writeFailure: unknown) {
		const primary = errorCause(primaryFailure);
		super([primary, errorCause(writeFailure)], "Publication failed and its terminal outcome could not be confirmed", {
			cause: primary,
		});
	}
}

export class NativeLockUnavailableError extends Error {
	override readonly name = "NativeLockUnavailableError";
	override readonly cause: Error;
	constructor(cause: Readonly<Error>) {
		super("Native kernel locking is unavailable", { cause });
		this.cause = cause;
	}
}
