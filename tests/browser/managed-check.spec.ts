import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { expect, test } from "@playwright/test";

import { nodePreviewChecks } from "../../src/server/node-preview-checks.ts";
import { PreviewChecks } from "../../src/service/preview-checks.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

test("checks a publication in four fresh displays and removes temporary PNG files on shutdown", async () => {
	const checks = new PreviewChecks(nodePreviewChecks(tmpdir(), process.env["ARTEFACTS_TEST_BROWSER_EXECUTABLE"]));
	const publication = publishedPreviewFixture('<!doctype html><body><script>console.warn("example")</script></body>');
	const { ref } = publication.version;
	const paths: string[] = [];
	try {
		const result = await checks.run(
			{ ref },
			() =>
				Promise.resolve({ publication, readLibraries: () => Promise.reject(new Error("Unexpected library request")) }),
			new AbortController().signal,
		);
		expect(result.status).toEqual("complete");
		if (result.status === "unavailable") {
			throw new Error(result.reason);
		}
		expect(result.shots.map(({ viewport, scheme }) => [viewport, scheme])).toStrictEqual([
			[{ width: 1280, height: 800 }, "light"],
			[{ width: 1280, height: 800 }, "dark"],
			[{ width: 390, height: 844 }, "light"],
			[{ width: 390, height: 844 }, "dark"],
		]);
		expect(result.diagnostics.map(({ kind }) => kind)).toStrictEqual(
			Array.from({ length: 4 }, () => "console-warning"),
		);
		for (const { image } of result.shots) {
			paths.push(image.path);
		}
		const files = await Promise.all(paths.map((path) => readFile(path)));
		expect(files.map((file) => file.subarray(0, 8).toString("hex"))).toStrictEqual(
			Array.from({ length: 4 }, () => "89504e470d0a1a0a"),
		);
	} finally {
		await checks.drain();
	}
	await Promise.all(
		paths.map(async (path) => {
			await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
		}),
	);
});
