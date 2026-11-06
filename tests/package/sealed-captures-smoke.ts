import assert from "node:assert/strict";
import { join } from "node:path";

import { newOperationId } from "../../src/api/identifiers.ts";
import { SealedCaptures, sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [directory] = process.argv.slice(2);
if (directory === undefined || directory === "") {
	throw new Error("Expected a temporary storage directory");
}
const root = await StoreRoot.open(join(directory, "captures"));
try {
	const captures = new SealedCaptures(root);
	const operation = {
		storageId: root.identity.storageId,
		sessionId: "packed",
		consumerId: "smoke",
		operationId: newOperationId(),
	};
	const input = [
		{ path: "café/binary", content: { kind: "bytes", data: new Uint8Array([0, 255, 1]) } },
		{ path: "empty", content: { kind: "utf8", text: "" } },
	];
	const capture = await root.run((scope) => captures.create(operation, input, scope));
	const reopened = await root.run((scope) => captures.open(operation, scope));
	const info = sealedCaptureInfo(capture);
	assert.deepStrictEqual(sealedCaptureInfo(reopened), info);
	console.log(JSON.stringify({ paths: info.files.map(({ path }) => path), totalBytes: info.totalBytes }));
} finally {
	await root.close();
}
