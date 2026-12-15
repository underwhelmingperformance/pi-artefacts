import { join } from "node:path";

import { InputValidationError } from "../domain/input-errors.ts";
import { UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { errorCause, LeaseClosedError } from "./errors.ts";
import type { LockOptions, LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import type { StoreRoot } from "./store-root.ts";

export function referenceFailure(primaryFailure: unknown, secondaryFailure: unknown, message: string): AggregateError {
	const primary = errorCause(primaryFailure);
	return new AggregateError([primary, errorCause(secondaryFailure)], message, { cause: primary });
}

/** Already-admitted phases must finish before their caller's lifetime admission settles. */
export async function runReferenceFence<Value>(
	root: StoreRoot,
	use: (scope: LockScope) => Promise<Value>,
	options: LockOptions = {},
): Promise<Value> {
	const ancestor = await ManagedDirectory.admit(root.path);
	const locks = await ancestor.child("locks");
	const prior = await locks.file("references.lock");
	const lock = await root.locks.acquire(join(locks.path, "references.lock"), options);
	const [result] = await Promise.allSettled([
		Promise.try(async () => {
			await prior?.();
			const verify = await locks.file("references.lock");
			if (!verify) {
				throw new UnsafeStoreEntryError(locks.path);
			}
			const [work] = await Promise.allSettled([lock.run(use, options.signal)]);
			try {
				await verify();
			} catch (error) {
				if (work.status === "rejected") {
					throw referenceFailure(work.reason, error, "Reference work and identity verification failed");
				}
				throw errorCause(error);
			}
			if (work.status === "rejected") {
				throw errorCause(work.reason);
			}
			return work.value;
		}),
	]);
	try {
		await lock.close();
	} catch (error) {
		if (result.status === "rejected") {
			throw referenceFailure(result.reason, error, "Reference fence and release failed");
		}
		throw errorCause(error);
	}
	if (result.status === "rejected") {
		throw errorCause(result.reason);
	}
	return result.value;
}

export function referenceOptions(admission: LockScope, options: LockOptions): LockOptions {
	const signal =
		options.signal && admission.signal
			? AbortSignal.any([options.signal, admission.signal])
			: (options.signal ?? admission.signal);
	return signal ? { ...options, signal } : options;
}

/** Close method admission at callback return, independently of registered native-scope work draining. */
export async function withReferenceMethods<Value, Methods>(
	root: StoreRoot,
	scope: LockScope,
	build: (invoke: <Result>(operation: (scope: LockScope) => Promise<Result>) => Promise<Result>) => Methods,
	use: (methods: Methods, scope: LockScope) => Promise<Value>,
): Promise<Value> {
	let open = true;
	let busy = false;
	const invoke = <Result>(operation: (scope: LockScope) => Promise<Result>): Promise<Result> => {
		if (!open) {
			return Promise.reject(new LeaseClosedError());
		}
		return root.track(scope, async (methodScope) => {
			if (busy) {
				throw new InputValidationError("Reference fence methods must be awaited sequentially");
			}
			busy = true;
			try {
				return await operation(methodScope);
			} finally {
				busy = false;
			}
		});
	};
	try {
		return await use(build(invoke), scope);
	} finally {
		open = false;
	}
}
