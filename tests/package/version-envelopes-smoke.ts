import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import { SealedCaptures, sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { VersionEnvelopes, versionPreparationInfo } from "../../src/storage/version-envelopes.ts";

const [directory] = process.argv.slice(2);
const parsed = parseIdentifier("artefact", "artefact_11111111-1111-4111-8111-111111111111");
if (directory === undefined || directory === "" || !parsed.ok) {
	throw new Error("Expected a temporary storage directory and valid artefact");
}
const root = await StoreRoot.open(join(directory, "envelopes"));
try {
	const key = {
		storageId: root.identity.storageId,
		sessionId: "packed",
		consumerId: "smoke",
		operationId: newOperationId(),
	};
	const captures = new SealedCaptures(root);
	const envelopes = new VersionEnvelopes(root);
	const result = await root.run(async (admission) => {
		const capture = await captures.create(
			key,
			[
				{ path: "café/binary", content: { kind: "bytes", data: new Uint8Array([0, 255, 1]) } },
				{ path: "intent.json", content: { kind: "utf8", text: "authored" } },
				{ path: "empty", content: { kind: "utf8", text: "" } },
			],
			admission,
		);
		const original = sealedCaptureInfo(capture);
		const prepared = await envelopes.prepare(capture, admission);
		const stage = versionPreparationInfo(prepared);
		const binary = await readFile(join(stage.directory, "café/binary"));
		assert.deepStrictEqual(new Uint8Array(binary), new Uint8Array([0, 255, 1]));
		const duplicate = await envelopes.prepare(capture, admission);
		const summary = await new VersionAllocations(root).run(
			parsed.value,
			key,
			admission,
			async (claim, _paths, scope) => {
				const installed = await envelopes.install(prepared, claim, scope);
				assert.deepStrictEqual(await envelopes.inspect(capture, claim, scope), {
					status: "installed",
					info: installed,
				});
				assert.deepStrictEqual(await envelopes.install(duplicate, claim, scope), installed);
				assert.deepStrictEqual(await readFile(join(installed.directory, "files/intent.json"), "utf8"), "authored");
				const names = await readdir(installed.directory);
				return {
					names: names.toSorted(),
					files: installed.files.map(({ path }) => path),
					totalBytes: installed.totalBytes,
				};
			},
		);
		const reopened = await captures.open(key, admission);
		assert.deepStrictEqual(sealedCaptureInfo(reopened), original);
		assert.deepStrictEqual(await readdir(root.paths.temporary), []);
		return summary;
	});
	console.log(JSON.stringify(result));
} finally {
	await root.close();
}
