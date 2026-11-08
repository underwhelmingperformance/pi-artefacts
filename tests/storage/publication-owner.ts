import { once } from "node:events";

import { ownPublication, PublicationConflictError } from "../../src/domain/publication.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { PublicationProtocol } from "./publication-fixtures.ts";

const [path, json, mode] = process.argv.slice(2);
if (path === undefined || json === undefined) {
	throw new Error("Missing publication owner arguments");
}
const input: unknown = JSON.parse(json);
const root = await StoreRoot.open(path);
const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
let writes = 0;
const recordIo: AtomicFileIo = {
	...nodeAtomicFileIo,
	rename: async (source, destination) => {
		writes += 1;
		if (mode === "commit" && writes === 3) {
			const release = once(process, "message");
			process.send?.({ status: "committed-before-completion" });
			await release;
		}
		await nodeAtomicFileIo.rename(source, destination);
		if (mode === "capture" && writes === 2) {
			const release = once(process, "message");
			process.send?.({ status: "reserved" });
			await release;
		}
	},
};
try {
	const result = await root.run((scope) =>
		new Publications(root, new PublicationProtocol(), { recordIo }).publish(input, scope),
	);
	process.send?.({ status: "committed", operationId: owned.operation.operationId, result });
} catch (error) {
	if (!(error instanceof PublicationConflictError)) {
		throw error;
	}
	process.send?.({ status: "conflict", kind: error.kind });
} finally {
	await root.close();
	process.disconnect();
}
