import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot } from "../../src/api/types.ts";
import { parseAppDataMutation } from "../../src/domain/app-data.ts";
import { AppDataStore } from "../../src/storage/app-data-store.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";

export function seedInspectionData(root: StoreRoot, binding: BindingSnapshot) {
	return new AppDataStore(root).mutate(
		binding.artefactId,
		"offline-fixture",
		parseAppDataMutation("create", { key: "private-key", value: "private-value", operationId: newOperationId() }),
		() => {},
	);
}

export function pauseAppDataFence(phase: "read" | "release") {
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const native = new KernelLocks();
	let holdPath = "";
	const wait = async (path: string) => {
		if (path === holdPath) {
			paused.resolve();
			await resume.promise;
		}
	};
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						try {
							return await use(scope);
						} finally {
							if (phase === "read") {
								await wait(path);
							}
						}
					}, signal),
				close: async () => {
					await lock.close();
					if (phase === "release") {
						await wait(path);
					}
				},
			};
		},
	};
	return {
		locks,
		pause: (path: string) => {
			holdPath = path;
		},
		paused: paused.promise,
		resume: resume.resolve,
	};
}
