import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PublicationConflictError } from "../../src/domain/publication.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function stagedManifest(enter: () => void, release: Promise<void>): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				close: async () => {
					await handle.close();
					enter();
					await release;
				},
			};
		},
	};
}

function observedLocks(
	root: StoreRoot,
	observing: Readonly<{ active: boolean }>,
	notify: () => void,
): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (observing.active && path === join(root.paths.locks, "operations.lock")) {
				notify();
			}
			return lock;
		},
	};
}

describe("publication namespace lock order", () => {
	it("releases artefact commit locks before completion waits for concurrent namespace allocation", async () => {
		await withReferenceStore(async (root) => {
			const staged = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const namespace = Promise.withResolvers<void>();
			const observing = { active: false };
			const admitted = await StoreRoot.open(root.path, { locks: observedLocks(root, observing, namespace.resolve) });
			try {
				const first = admitted.run((scope) =>
					new Publications(admitted, new PublicationProtocol(), {
						manifestIo: stagedManifest(staged.resolve, release.promise),
					}).publish(publicationInput(), scope),
				);
				void Promise.allSettled([first]);
				await staged.promise;
				observing.active = true;
				const second = admitted.run((scope) =>
					new Publications(admitted, new PublicationProtocol()).publish(publicationInput(), scope),
				);
				void Promise.allSettled([second]);
				await namespace.promise;
				release.resolve();
				const result = await first;
				await expect(second).rejects.toStrictEqual(new PublicationConflictError("head"));
				expect(result.version.ref.version).toBe(1);
			} finally {
				release.resolve();
				await admitted.close();
			}
		});
	});
});
