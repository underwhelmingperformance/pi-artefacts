import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { basename } from "node:path";

import { LibraryBundles, libraryBundleInfo } from "../../src/storage/library-bundles.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [directory, phase] = process.argv.slice(2);
if (directory === undefined || !process.send) {
	throw new Error("Expected a storage root and IPC channel");
}
const root = await StoreRoot.open(directory);
const start = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
process.on("message", (value: unknown) => {
	if (value === "install") {
		start.resolve();
	}
	if (value === "release") {
		release.resolve();
	}
});
function checkpoint(): Promise<void> {
	process.send?.({ status: "interrupted", phase });
	return release.promise;
}
const bundles = new LibraryBundles(root, undefined, {
	write: {
		createDirectory: (path) => mkdir(path, { mode: 0o700 }),
		openExclusive: async (path) => {
			const name = basename(path);
			if (
				(phase === "before-payload" && name === "index") ||
				((phase === "before-seal" || phase === "hold") && name === "sealed.json")
			) {
				await checkpoint();
			}
			const handle = await open(
				path,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
				0o600,
			);
			if (phase === "after-seal" && name === "sealed.json") {
				const close = handle.close.bind(handle);
				handle.close = async () => {
					await close();
					await checkpoint();
				};
			}
			return handle;
		},
	},
});
try {
	process.send({ status: "ready", leaseId: root.leaseId });
	await start.promise;
	process.send({ status: "installing" });
	const bundle = await root.run((admission) =>
		bundles.ensure([{ path: "index", content: { kind: "utf8", text: "original" } }], admission),
	);
	if (phase === "after-verified") {
		await checkpoint();
	}
	process.send({ status: "verified", info: libraryBundleInfo(bundle) });
} finally {
	await root.close();
	process.disconnect();
}
