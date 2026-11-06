import { once } from "node:events";

import {
	RetainedReferences,
	ReferenceLimitError,
	ReferenceProtectionError,
} from "../../src/storage/retained-references.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [path, encoded, action] = process.argv.slice(2);
if (path === undefined || encoded === undefined || !process.send || (action !== "retain" && action !== "tombstone")) {
	throw new Error("Expected store, request, action and IPC");
}
const request: unknown = JSON.parse(encoded);
const root = await StoreRoot.open(path);
try {
	process.send({ status: "ready" });
	await once(process, "message");
	process.send({ status: "attempting" });
	try {
		const receipt = await root.run((scope) =>
			new RetainedReferences(root).run<unknown>(scope, (fence) =>
				action === "retain" ? fence.retainPendingPublication(request) : fence.tombstoneUnretained(request),
			),
		);
		process.send({ status: "committed", receipt });
	} catch (error) {
		if (error instanceof ReferenceLimitError) {
			process.send({ status: "limit", limit: error.limit, maximum: error.maximum });
		} else if (error instanceof ReferenceProtectionError) {
			process.send({ status: "protected", kind: error.kind, ref: error.ref });
		} else {
			throw error;
		}
	}
} finally {
	await root.close();
	process.disconnect();
}
