import { once } from "node:events";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";

import { BindingCreates } from "../../src/storage/binding-creates.ts";
import type { FileTreeIo } from "../../src/storage/file-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [path, json] = process.argv.slice(2);
if (path === undefined || json === undefined) {
	throw new Error("Missing binding create owner arguments");
}
const input: unknown = JSON.parse(json);
const root = await StoreRoot.open(path);
const destinationIo: FileTreeIo = {
	createDirectory: async (directory) => {
		await mkdir(directory, { mode: 0o700 });
	},
	openExclusive: async (file) => {
		const handle = await open(
			file,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		const close = handle.close.bind(handle);
		handle.close = async () => {
			const release = once(process, "message");
			process.send?.({ status: "materialising", directory: dirname(dirname(file)) });
			await release;
			await close();
		};
		return handle;
	},
};
try {
	await root.run((scope) =>
		new BindingCreates(root, { validate: () => true, consume: () => {} }, { drafts: { destinationIo } }).create(
			input,
			scope,
		),
	);
} finally {
	await root.close();
	process.disconnect();
}
