import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import pMap from "p-map";
import { describe, expect, it } from "vitest";

import { decodeAllocationClaim, decodeArtefactManifest } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import { sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import { VERSION_ALLOCATION_LIMITS, VersionAllocations } from "../../src/storage/version-allocations.ts";
import { allocation, publishedManifest } from "../domain/storage-model-fixtures.ts";
import { withEnvelopeFixture } from "./version-envelope-fixtures.ts";
import type { EnvelopeFixture } from "./version-envelope-fixtures.ts";

const { artefactId } = allocation.ref;
const budget = VERSION_ALLOCATION_LIMITS.entries;

function seededOperation(key: OperationKey, version: number): OperationKey {
	return { ...key, consumerId: `seed-${version}` };
}

async function seedCapacity(fixture: EnvelopeFixture, highestClaim: number): Promise<void> {
	const { root, key } = fixture;
	const paths = root.artefactPaths(artefactId);
	await mkdir(paths.directory, { mode: 0o700 });
	await mkdir(paths.allocations, { mode: 0o700 });
	await mkdir(paths.versions, { mode: 0o700 });
	const manifest = publishedManifest();
	manifest.storageId = root.identity.storageId;
	manifest.publications[0].operation = { ...key, consumerId: "legacy" };
	const checked = decodeArtefactManifest(manifest, root.identity.storageId, artefactId);
	await writeFile(paths.manifest, JSON.stringify(checked), { mode: 0o600 });
	await pMap(
		Array.from({ length: highestClaim - 1 }, (_, index) => index + 2),
		async (version) => {
			const ref = { artefactId, version };
			const claim = decodeAllocationClaim(
				{ schemaVersion: 1, ref, operation: seededOperation(key, version) },
				root.identity.storageId,
				ref,
			);
			await writeFile(root.allocationPath(ref), JSON.stringify(claim), { mode: 0o600 });
		},
		{ concurrency: 8 },
	);
	await pMap(
		Array.from({ length: budget - 1 }, (_, index) => index + 1),
		(version) => mkdir(join(paths.versions, String(version)), { mode: 0o700 }),
		{ concurrency: 8 },
	);
}

async function namespaceCounts(fixture: EnvelopeFixture) {
	const paths = fixture.root.artefactPaths(artefactId);
	const versions = await readdir(paths.versions);
	const claims = await readdir(paths.allocations);
	return { versions: versions.length, claims: claims.length, legacyClaim: claims.includes("1.json") };
}

describe("version envelope namespace capacity", () => {
	it("installs the last allowed root and replays it through the allocator", async () => {
		await withEnvelopeFixture(async (fixture) => {
			const { root, key, capture, envelopes, prepared, run } = fixture;
			await seedCapacity(fixture, budget - 1);
			const { directory: _directory, ...inventory } = sealedCaptureInfo(capture);
			const ref = { artefactId, version: budget };
			const expected = { ...inventory, ref, directory: root.versionPath(ref) };
			const installed = await run((claim, scope) => envelopes.install(prepared, claim, scope));
			expect(installed).toStrictEqual(expected);
			await run(async (claim, scope) => {
				expect(claim).toStrictEqual({ schemaVersion: 1, ref, operation: key });
				await expect(envelopes.inspect(capture, claim, scope)).resolves.toStrictEqual({
					status: "installed",
					info: expected,
				});
				await expect(envelopes.install(prepared, claim, scope)).resolves.toStrictEqual(expected);
			});
			await expect(namespaceCounts(fixture)).resolves.toStrictEqual({
				versions: budget,
				claims: budget - 1,
				legacyClaim: false,
			});
		});
	});

	it("rejects overflow without a new root and still replays an existing installation at capacity", async () => {
		const state: { expected?: ManagedEntryLimitError } = {};
		const [result] = await Promise.allSettled([
			withEnvelopeFixture(async (fixture) => {
				const { root, key, envelopes, prepared, captures, admission, run } = fixture;
				await seedCapacity(fixture, budget);
				const existingKey = seededOperation(key, budget);
				const capture = await captures.create(
					existingKey,
					[{ path: "index", content: { kind: "utf8", text: "existing" } }],
					admission,
				);
				const duplicate = await envelopes.prepare(capture, admission);
				const allocator = new VersionAllocations(root);
				const installExisting = () =>
					allocator.run(artefactId, existingKey, admission, (claim, _paths, scope) =>
						envelopes.install(duplicate, claim, scope),
					);
				const existing = await installExisting();
				const paths = root.artefactPaths(artefactId);
				const before = await readdir(paths.versions);
				state.expected = new ManagedEntryLimitError(paths.versions);
				await expect(run((claim, scope) => envelopes.install(prepared, claim, scope))).rejects.toStrictEqual(
					state.expected,
				);
				const after = await readdir(paths.versions);
				const ref = { artefactId, version: budget + 1 };
				const text = await readFile(root.allocationPath(ref), "utf8");
				const retainedClaim: unknown = JSON.parse(text);
				expect({ roots: after.toSorted(), counts: await namespaceCounts(fixture), retainedClaim }).toStrictEqual({
					roots: before.toSorted(),
					counts: { versions: budget, claims: budget, legacyClaim: false },
					retainedClaim: { schemaVersion: 1, ref, operation: key },
				});
				await expect(installExisting()).resolves.toStrictEqual(existing);
			}),
		]);
		expect({ result, checked: state.expected instanceof ManagedEntryLimitError }).toStrictEqual({
			result: { status: "rejected", reason: state.expected },
			checked: true,
		});
	});
});
