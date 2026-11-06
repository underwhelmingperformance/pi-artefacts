import { lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { SealedCaptures, sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { VersionEnvelopes, versionPreparationInfo } from "../../src/storage/version-envelopes.ts";
import { allocation } from "../domain/storage-model-fixtures.ts";

describe(VersionEnvelopes, () => {
	const fixture: { directory: string; root?: StoreRoot } = { directory: "" };
	beforeEach(async () => {
		fixture.directory = await mkdtemp(join(tmpdir(), "artefacts-envelopes-"));
		fixture.root = await StoreRoot.open(join(fixture.directory, "store"));
	});
	afterEach(async () => {
		await fixture.root?.close();
		await rm(fixture.directory, { recursive: true, force: true });
	});
	function store(): StoreRoot {
		if (!fixture.root) {
			throw new Error("Missing fixture store");
		}
		return fixture.root;
	}
	function operation(): OperationKey {
		return {
			storageId: store().identity.storageId,
			sessionId: "session",
			consumerId: "consumer",
			operationId: newOperationId(),
		};
	}

	it.each(["index.html", "intent.json", "installed.json", "café/file", "cafe\u0301/file"])(
		"duplicates and installs ordinary authored path %s without consuming the capture",
		async (path) => {
			const root = store();
			const key = operation();
			const envelopes = new VersionEnvelopes(root);
			const captures = new SealedCaptures(root);
			await root.run(async (admission) => {
				const capture = await captures.create(key, [{ path, content: { kind: "utf8", text: "original" } }], admission);
				const original = sealedCaptureInfo(capture);
				const prepared = await envelopes.prepare(capture, admission);
				const staging = versionPreparationInfo(prepared);
				const stagedStat = await lstat(join(staging.directory, path));
				const originalStat = await lstat(join(original.directory, "files", path));
				expect({
					bytes: await readFile(join(staging.directory, path), "utf8"),
					duplicated: stagedStat.ino !== originalStat.ino,
				}).toStrictEqual({ bytes: "original", duplicated: true });
				await new VersionAllocations(root).run(
					allocation.ref.artefactId,
					key,
					admission,
					async (claim, _paths, scope) => {
						const installed = await envelopes.install(prepared, claim, scope);
						expect(installed).toStrictEqual({
							ref: claim.ref,
							operation: key,
							directory: root.versionPath(claim.ref),
							files: original.files,
							totalBytes: original.totalBytes,
							digest: original.digest,
						});
						await expect(envelopes.inspect(capture, claim, scope)).resolves.toStrictEqual({
							status: "installed",
							info: installed,
						});
						await expect(envelopes.install(prepared, claim, scope)).resolves.toStrictEqual(installed);
						const names = await readdir(installed.directory);
						expect({
							names: names.toSorted(),
							installed: await readFile(join(installed.directory, "files", path), "utf8"),
							original: await readFile(join(original.directory, "files", path), "utf8"),
						}).toStrictEqual({
							names: ["files", "installed.json", "intent.json"],
							installed: "original",
							original: "original",
						});
					},
				);
				expect(sealedCaptureInfo(await captures.open(key, admission))).toStrictEqual(original);
			});
		},
	);
});
