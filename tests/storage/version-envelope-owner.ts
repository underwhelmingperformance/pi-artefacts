import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { basename } from "node:path";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import { parseOperationKey } from "../../src/domain/storage-model.ts";
import { SealedCaptures } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionEnvelopes } from "../../src/storage/version-envelopes.ts";
import { closingHandle } from "./version-envelope-handle.ts";

const [directory, operationText, artefactText, phase] = process.argv.slice(2);
if (directory === undefined || operationText === undefined || !process.send) {
	throw new Error("Expected a storage root, operation, artefact and IPC channel");
}
const operationValue: unknown = JSON.parse(operationText);
const operation = parseOperationKey(operationValue);
const parsed = parseIdentifier("artefact", artefactText);
if (!parsed.ok) {
	throw new Error("Expected a valid artefact identifier");
}
const artefactId = parsed.value;
const root = await StoreRoot.open(directory);
const release = Promise.withResolvers<void>();
function checkpoint(): Promise<void> {
	process.send?.({ status: "interrupted", phase });
	return release.promise;
}
const envelopes = new VersionEnvelopes(root, undefined, {
	destination: {
		createDirectory: (path) => mkdir(path, { mode: 0o700 }),
		openExclusive: async (path) => {
			const name = basename(path);
			if ((phase === "before-intent" || phase === "hold") && name === "intent.json") {
				await checkpoint();
			}
			if (phase === "before-installed" && name === "installed.json") {
				await checkpoint();
			}
			const handle = await open(
				path,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
				0o600,
			);
			if (
				(phase === "after-intent" && name === "intent.json") ||
				(phase === "after-installed" && name === "installed.json")
			) {
				return closingHandle(handle, checkpoint);
			}
			return handle;
		},
	},
});
const start = Promise.withResolvers<void>();
process.on("message", (value: unknown) => {
	if (value === "install") {
		start.resolve();
	}
	if (value === "release") {
		release.resolve();
	}
});
try {
	await root.run(async (admission) => {
		const capture = await new SealedCaptures(root).open(operation, admission);
		const prepared = await envelopes.prepare(capture, admission);
		process.send?.({ status: "prepared" });
		await start.promise;
		process.send?.({ status: "installing" });
		const record = await root.publications(admission).read(operation);
		if (record?.kind !== "publish" || record.result.version.ref.artefactId !== artefactId) {
			throw new Error("The installer requires an existing publication reservation");
		}
		const claim = { schemaVersion: 1, ref: record.result.version.ref, operation };
		const info = await envelopes.install(prepared, claim, admission);
		if (phase === "after-verified") {
			await checkpoint();
		}
		process.send?.({ status: "installed", info });
	});
} finally {
	await root.close();
	process.disconnect();
}
