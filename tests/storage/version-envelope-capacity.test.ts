import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import pMap from "p-map";
import { describe, expect, it } from "vitest";

import { withEnvelopeFixture } from "./version-envelope-fixtures.ts";

describe("version directory capacity", () => {
	it("installs and reopens a reserved version with 4096 existing directories", async () => {
		await withEnvelopeFixture(async ({ root, envelopes, prepared, capture, run }) => {
			await run(async (claim, scope) => {
				const paths = root.artefactPaths(claim.ref.artefactId);
				await pMap(
					Array.from({ length: 4096 }, (_, index) => String(claim.ref.version + index + 1)),
					(version) => mkdir(join(paths.versions, version), { mode: 0o700 }),
					{ concurrency: 8 },
				);
				const installed = await envelopes.install(prepared, claim, scope);
				await expect(envelopes.inspect(capture, claim, scope)).resolves.toStrictEqual({
					status: "installed",
					info: installed,
				});
				await expect(envelopes.install(prepared, claim, scope)).resolves.toStrictEqual(installed);
				await expect(readFile(join(installed.directory, "files/index"), "utf8")).resolves.toBe("original");
			});
		});
	});
});
