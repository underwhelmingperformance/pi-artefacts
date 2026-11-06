/// <reference lib="esnext.error" />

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
	constructor(path: string, platform: string, filesystem: string) {
		super("Storage requires a tested local filesystem profile");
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
	constructor(path: string) {
		super("Kernel lock acquisition cancelled");
		this.path = path;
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

export class NativeLockUnavailableError extends Error {
	override readonly name = "NativeLockUnavailableError";
	override readonly cause: Error;
	constructor(cause: Readonly<Error>) {
		super("Native kernel locking is unavailable", { cause });
		this.cause = cause;
	}
}
