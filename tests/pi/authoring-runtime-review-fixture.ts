import { errorCause } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";

export function namespaceCloseBarrier(
	count = 1,
	matchesAdmission: (signal: Readonly<AbortSignal> | undefined) => boolean = () => true,
) {
	const native = new KernelLocks();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let remaining = 0;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					if (path.endsWith("/operations.lock") && remaining > 0 && matchesAdmission(options?.signal)) {
						remaining -= 1;
						if (remaining === 0) {
							entered.resolve();
						}
						await release.promise;
					}
				},
			};
		},
	};
	return {
		locks,
		entered,
		release,
		arm() {
			remaining = count;
		},
	};
}

export function synchronousNamespaceCloseFailure(cleanup: Readonly<Error>) {
	const native = new KernelLocks();
	let armed = false;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			let failClose = false;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: async (use, signal) => {
					const [result] = await Promise.allSettled([lock.run(use, signal)]);
					if (armed && path.endsWith("/operations.lock")) {
						armed = false;
						await lock.close();
						failClose = true;
					}
					if (result.status === "rejected") {
						throw errorCause(result.reason);
					}
					return result.value;
				},
				close: () => {
					if (failClose) {
						throw errorCause(cleanup);
					}
					return lock.close();
				},
			};
		},
	};
	return {
		locks,
		arm() {
			armed = true;
		},
	};
}
