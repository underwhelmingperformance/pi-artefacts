import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { allocation, operation } from "../domain/storage-model-fixtures.ts";

const [directory, consumerId, interruption] = process.argv.slice(2);
if (directory === undefined || directory === "" || consumerId === undefined || consumerId === "" || !process.send) {
	throw new Error("Expected storage root, operation scope and IPC channel");
}
const root = await StoreRoot.open(directory);
const stopped = Promise.withResolvers<void>();
function checkpoint(): Promise<void> {
	process.send?.({ status: "interrupted" });
	return stopped.promise;
}
const allocator = new VersionAllocations(root, {
	...nodeAtomicFileIo,
	rename: async (source, destination) => {
		if (interruption === "before") {
			await checkpoint();
		}
		await nodeAtomicFileIo.rename(source, destination);
		if (interruption === "after") {
			await checkpoint();
		}
	},
});
async function allocate(): Promise<void> {
	const claim = await root.run((scope) =>
		allocator.allocate(
			allocation.ref.artefactId,
			{
				...operation,
				storageId: root.identity.storageId,
				consumerId,
			},
			scope,
		),
	);
	process.send?.({ status: "allocated", claim });
	await root.close();
	process.disconnect();
}
process.once("message", () => {
	void allocate();
});
process.send({ status: "ready" });
