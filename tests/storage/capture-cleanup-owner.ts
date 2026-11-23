import { constants } from "node:fs";

import { parseCaptureCleanupPlan } from "../../src/domain/capture-cleanup.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { nodeCaptureCleanupTreeIo } from "../../src/storage/capture-cleanup-tree.ts";
import { CaptureCleanup } from "../../src/storage/capture-cleanup.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS } from "../../src/storage/publication-namespace.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [directory, encoded, phase, entries] = process.argv.slice(2);
if (directory === undefined || encoded === undefined || phase === undefined || entries === undefined || !process.send) {
	throw new Error("Expected a storage root, cleanup plan, checkpoint phase and IPC channel");
}
const value: unknown = JSON.parse(encoded);
const plan = parseCaptureCleanupPlan(value);
const root = await StoreRoot.open(directory);
const release = Promise.withResolvers<void>();
process.on("message", (message: unknown) => {
	if (message === "release") {
		release.resolve();
	}
});
function checkpoint(): Promise<void> {
	process.send?.({ phase });
	return release.promise;
}
let writes = 0;
const cleanup = new CaptureCleanup(root, {
	operationLimits: { ...DEFAULT_PUBLICATION_OPERATION_LIMITS, entries: Number(entries) },
	recordIo: {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			const createsReserve = (flags & constants.O_EXCL) !== 0 && (flags & constants.O_RDWR) !== 0;
			if (createsReserve && phase === "after-reserve") {
				return {
					...handle,
					close: async () => {
						await handle.close();
						await checkpoint();
					},
				};
			}
			if ((flags & constants.O_WRONLY) === 0) {
				return handle;
			}
			writes += 1;
			const pause = (writes === 1 && phase === "before-intent") || (writes === 2 && phase === "before-completion");
			const partial = (writes === 1 && phase === "partial-intent") || (writes === 2 && phase === "partial-completion");
			return {
				...handle,
				write: async (buffer, offset, length, position) => {
					if (!partial) {
						return handle.write(buffer, offset, length, position);
					}
					const written = await handle.write(buffer, offset, 12, position);
					if (written.bytesWritten !== 12) {
						throw new Error("Expected a partial record write");
					}
					await checkpoint();
					return written;
				},
				close: async () => {
					await handle.close();
					if (pause) {
						await checkpoint();
					}
				},
			};
		},
	},
	treeIo: {
		...nodeCaptureCleanupTreeIo,
		rename: async (source, destination) => {
			if (phase === "after-intent") {
				await checkpoint();
			}
			await nodeCaptureCleanupTreeIo.rename(source, destination);
			if (phase === "after-move") {
				await checkpoint();
			}
		},
		unlink: async (path) => {
			await nodeCaptureCleanupTreeIo.unlink(path);
			if (phase === "after-first-unlink") {
				await checkpoint();
			}
		},
	},
});
try {
	const outcome = await cleanup.apply(plan, (proposal) => proposal.digest);
	if (outcome?.failure) {
		throw errorCause(outcome.failure);
	}
} finally {
	await root.close();
	process.disconnect();
}
