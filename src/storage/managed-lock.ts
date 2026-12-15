import { basename, join } from "node:path";

import { UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { errorCause } from "./errors.ts";
import type { KernelLock, KernelLockProvider, LockOptions } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import type { StoreRoot } from "./store-root.ts";

export interface AcquiredManagedLock {
	readonly native: KernelLock;
	readonly verify: () => Promise<void>;
}

type ManagedLockOptions = LockOptions & { readonly requireDescriptorIdentity?: boolean };

export async function acquireManagedLock(
	root: StoreRoot,
	path: string,
	options: ManagedLockOptions,
): Promise<AcquiredManagedLock> {
	const ancestor = await ManagedDirectory.admit(root.path);
	const locks = await ancestor.child("locks");
	return acquireDirectoryLock(locks, basename(path), root.locks, options);
}

export async function acquireDirectoryLock(
	locks: ManagedDirectory,
	name: string,
	provider: KernelLockProvider,
	{ requireDescriptorIdentity, ...options }: ManagedLockOptions,
): Promise<AcquiredManagedLock> {
	const path = join(locks.path, name);
	const before = await locks.file(name);
	const native = await provider.acquire(path, options);
	const [admitted] = await Promise.allSettled([
		Promise.try(async () => {
			const verifyFile = before ?? (await locks.file(name));
			const opened = native.ownedFileIdentity?.();
			if (!verifyFile || (requireDescriptorIdentity === true && !opened)) {
				throw new UnsafeStoreEntryError(path);
			}
			const verify = () => verifyFile(opened);
			await verify();
			return { native, verify };
		}),
	]);
	if (admitted.status === "fulfilled") {
		return admitted.value;
	}
	const cause = errorCause(admitted.reason);
	const [release] = await Promise.allSettled([Promise.try(() => native.close())]);
	if (release.status === "rejected") {
		throw new AggregateError([cause, errorCause(release.reason)], "Managed lock admission and release failed", {
			cause,
		});
	}
	throw cause;
}
