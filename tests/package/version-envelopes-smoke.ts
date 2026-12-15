import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { Publications } from "../../src/storage/publications.ts";
import { SealedCaptures, sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionEnvelopes, versionPreparationInfo } from "../../src/storage/version-envelopes.ts";
import { packedPublication } from "./publication-fixture.ts";

const [directory] = process.argv.slice(2);
if (directory === undefined || directory === "") {
	throw new Error("Expected a temporary storage directory");
}
const root = await StoreRoot.open(join(directory, "envelopes"));
try {
	const { initial, input } = packedPublication("");
	const key = {
		storageId: root.identity.storageId,
		sessionId: input.origin.sessionId,
		consumerId: input.origin.consumerId,
		operationId: input.operationId,
	};
	const publisher = new Publications(root, { eligible: () => true, validate: () => initial, consume: () => {} });
	const captures = new SealedCaptures(root);
	const envelopes = new VersionEnvelopes(root);
	const result = await root.run(async (admission) => {
		const files = [
			...input.request.source.files,
			{ path: "café/binary", content: { kind: "bytes", data: new Uint8Array([0, 255, 1]) } },
			{ path: "intent.json", content: { kind: "utf8", text: "authored" } },
		];
		const publication = await publisher.publish(
			{ ...input, request: { ...input.request, source: { kind: "files", files } } },
			admission,
		);
		const claim = await root.publications(admission).claim(publication.version.ref);
		assert.deepStrictEqual(claim, {
			schemaVersion: 1,
			operation: key,
			ref: { artefactId: initial.artefactId, version: 1 },
		});
		const capture = await captures.open(key, admission);
		const original = sealedCaptureInfo(capture);
		const prepared = await envelopes.prepare(capture, admission);
		const stage = versionPreparationInfo(prepared);
		const binary = await readFile(join(stage.directory, "café/binary"));
		assert.deepStrictEqual(new Uint8Array(binary), new Uint8Array([0, 255, 1]));
		const duplicate = await envelopes.prepare(capture, admission);
		const installed = await envelopes.install(prepared, claim, admission);
		assert.deepStrictEqual(await envelopes.inspect(capture, claim, admission), {
			status: "installed",
			info: installed,
		});
		assert.deepStrictEqual(await envelopes.install(duplicate, claim, admission), installed);
		assert.deepStrictEqual(await readFile(join(installed.directory, "files/intent.json"), "utf8"), "authored");
		const names = await readdir(installed.directory);
		const summary = {
			names: names.toSorted(),
			files: installed.files.map(({ path }) => path),
			totalBytes: installed.totalBytes,
		};
		const reopened = await captures.open(key, admission);
		assert.deepStrictEqual(sealedCaptureInfo(reopened), original);
		assert.deepStrictEqual(await readdir(root.paths.temporary), []);
		return summary;
	});
	console.log(JSON.stringify(result));
} finally {
	await root.close();
}
