import { once } from "node:events";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";

import type { FileTreeIo } from "../../src/storage/file-tree.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [path, json, mode] = process.argv.slice(2);
if (
	path === undefined ||
	json === undefined ||
	(mode !== "materialise" && mode !== "complete" && mode !== "committed")
) {
	throw new Error("Missing reference attachment owner arguments");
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
			if (mode === "materialise") {
				const release = once(process, "message");
				process.send?.({ status: "materialising", directory: dirname(dirname(file)) });
				await release;
			}
			await close();
		};
		return handle;
	},
};
try {
	const result = await root.run((scope) =>
		new ReferenceAttachments(root, { validate: () => true, consume: () => {} }, { drafts: { destinationIo } }).attach(
			input,
			scope,
		),
	);
	if (mode === "committed") {
		const release = once(process, "message");
		process.send?.({ status: "committed" });
		await release;
	}
	process.send?.({ status: "complete", result });
} finally {
	await root.close();
	process.disconnect();
}
