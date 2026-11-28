import { getSystemErrorMessage, getSystemErrorName } from "node:util";

import { errorCause } from "./errors.ts";

type NativeCompletion = (failure: unknown, result?: unknown) => void;

interface NativeInvocation {
	readonly start: (complete: NativeCompletion, parameters: readonly unknown[]) => void;
	readonly errno: () => number;
}

export class NativeSyscallError extends Error {
	override readonly name = "NativeSyscallError";
	readonly syscall: string;
	readonly errno: number;
	readonly code: string;

	constructor(syscall: string, errno: number) {
		super(`${syscall}: ${getSystemErrorMessage(-errno)}`);
		this.syscall = syscall;
		this.errno = errno;
		this.code = getSystemErrorName(-errno);
	}
}

export function nativeIntegerResult(
	syscall: string,
	result: unknown,
	errno: number,
	failureResult: -1 | 0 = -1,
): number {
	if (typeof result !== "number" || !Number.isInteger(result) || result > 0x7f_ff_ff_ff) {
		throw new TypeError(`${syscall} returned an invalid integer result`);
	}
	if (result === failureResult) {
		if (!Number.isInteger(errno) || errno <= 0 || errno > 0x7f_ff_ff_ff) {
			throw new TypeError(`${syscall} returned an invalid errno`);
		}
		throw new NativeSyscallError(syscall, errno);
	}
	if (result < 0) {
		throw new TypeError(`${syscall} returned an invalid failure result`);
	}
	return result;
}

export class NativeIntegerCall {
	readonly #syscall: string;
	readonly #native: NativeInvocation;
	readonly #failureResult: -1 | 0;

	constructor(syscall: string, native: NativeInvocation, failureResult: -1 | 0 = -1) {
		this.#syscall = syscall;
		this.#native = native;
		this.#failureResult = failureResult;
	}

	invoke(...parameters: readonly unknown[]): Promise<number> {
		const completion = Promise.withResolvers<number>();
		const complete: NativeCompletion = (failure, result) => {
			if (failure !== undefined && failure !== null) {
				completion.reject(errorCause(failure));
				return;
			}
			try {
				completion.resolve(nativeIntegerResult(this.#syscall, result, this.#native.errno(), this.#failureResult));
			} catch (error) {
				completion.reject(errorCause(error));
			}
		};
		try {
			this.#native.start(complete, parameters);
		} catch (error) {
			completion.reject(errorCause(error));
		}
		return completion.promise;
	}
}
