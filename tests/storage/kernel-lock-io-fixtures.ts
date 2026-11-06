import { vi } from "vitest";

import { nodeKernelLockIo } from "../../src/storage/kernel-lock-io.ts";

export function pendingLockDelay(_milliseconds: number, signal: Readonly<AbortSignal> | undefined): Promise<void> {
	const pending = Promise.withResolvers<void>();
	const abort = (): void => {
		pending.reject(new Error("Controlled lock delay aborted"));
	};
	if (signal?.aborted === true) {
		abort();
	} else {
		signal?.addEventListener("abort", abort, { once: true });
	}
	return pending.promise;
}

export function kernelLockIo() {
	return {
		...nodeKernelLockIo,
		open: vi.fn(nodeKernelLockIo.open),
		lstat: vi.fn(nodeKernelLockIo.lstat),
		now: vi.fn(() => 0),
		delay: vi.fn(pendingLockDelay),
	};
}
