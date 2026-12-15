import { parseCaptureCleanupPlan } from "../../src/domain/capture-cleanup.ts";
import { nodeCaptureCleanupTreeIo } from "../../src/storage/capture-cleanup-tree.ts";
import { CaptureCleanup } from "../../src/storage/capture-cleanup.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [directory, encoded, phase] = process.argv.slice(2);
if (directory === undefined || encoded === undefined || phase === undefined || !process.send) {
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
const cleanup = new CaptureCleanup(root, {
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
		rmdir: async (path) => {
			await nodeCaptureCleanupTreeIo.rmdir(path);
			if (phase === "before-completion" && path.endsWith("/.gc")) {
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
	const outcome = await cleanup.apply(plan, async (proposal) => {
		if (phase === "before-intent") {
			await checkpoint();
		}
		return proposal.digest;
	});
	if (outcome?.failure) {
		throw errorCause(outcome.failure);
	}
} finally {
	await root.close();
	process.disconnect();
}
