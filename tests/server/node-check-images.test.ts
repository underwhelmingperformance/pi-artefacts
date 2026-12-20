import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempDisposable, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";

import { assert, describe, expect, it } from "vitest";

import type { ToolCheckReport } from "../../src/api/types.ts";
import { saveCheckImages } from "../../src/server/node-check-images.ts";
import { publishedPreviewFixture } from "./published-preview-fixture.ts";

const { ref } = publishedPreviewFixture("Check").version;
const viewport = { width: 360, height: 640 };
const report = {
	ref,
	status: "complete",
	diagnostics: [{ kind: "console-warning", message: "Warning", viewport, scheme: "light" }],
	heights: [viewport],
	omittedDiagnostics: 1,
	shots: [
		{ viewport, scheme: "light", png: Buffer.from([137, 80, 78, 71, 255]) },
		{ viewport, scheme: "dark", png: Buffer.from([137, 80, 78, 71, 0, 1]) },
	],
} as const;

function imagePaths(saved: ToolCheckReport) {
	if (saved.status === "unavailable") {
		throw new Error("Expected the captured images");
	}
	return saved.shots.map(({ image }) => image.path);
}

async function readImage(path: string) {
	const directory = await stat(dirname(path));
	const file = await stat(path);
	return {
		root: dirname(dirname(path)),
		directoryMode: directory.mode & 0o777,
		fileMode: file.mode & 0o777,
		extension: extname(path),
		data: await readFile(path),
	};
}

describe("session check images", () => {
	it.each(["complete", "incomplete"] as const)("saves private PNGs for a %s check", async (status) => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-check-"));
		const saved = await saveCheckImages({ ...report, status }, root.path);
		const paths = imagePaths(saved.report);
		expect(saved.report).toStrictEqual({
			...report,
			status,
			shots: report.shots.map(({ scheme, png }, index) => ({
				viewport,
				scheme,
				image: {
					mediaType: "image/png",
					path: paths[index],
					bytes: png.byteLength,
					sha256: createHash("sha256").update(png).digest("hex"),
				},
			})),
		});
		await expect(Promise.all(paths.map((path) => readImage(path)))).resolves.toStrictEqual(
			report.shots.map(({ png }) => ({
				root: root.path,
				directoryMode: 0o700,
				fileMode: 0o600,
				extension: ".png",
				data: png,
			})),
		);
		await saved.close();
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});

	it("keeps a second check available when the first closes", async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-check-"));
		const first = await saveCheckImages(report, root.path);
		const second = await saveCheckImages(report, root.path);
		await expect(readdir(root.path)).resolves.toHaveLength(2);
		await first.close();
		await expect(Promise.all(imagePaths(second.report).map((path) => readFile(path)))).resolves.toStrictEqual(
			report.shots.map(({ png }) => png),
		);
		await second.close();
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});

	it.each([
		{ status: "unavailable", ref, reason: "No browser" },
		{ ...report, status: "incomplete", shots: [] },
	] as const)("skips file storage when the $status report has no shots", async (input) => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-check-"));
		const saved = await saveCheckImages(input, root.path);
		expect(saved.report).toStrictEqual(input);
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
		await saved.close();
	});

	const failure = new Error("Cannot read the second image");
	const broken = {
		...report.shots[1],
		get png(): Uint8Array {
			throw failure;
		},
	};
	const partial = { ...report, shots: [report.shots[0], broken] };

	it("removes partial evidence and preserves the error when a later image fails", async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-check-"));
		await expect(saveCheckImages(partial, root.path)).rejects.toBe(failure);
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});

	it("hands off cleanup of a partial save before the second image fails", async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-check-"));
		const retained: { readonly close: () => Promise<void> }[] = [];
		const save = saveCheckImages(partial, root.path, (resource) => {
			retained.push(resource);
		});
		await expect(save).rejects.toBe(failure);
		const [directory] = await readdir(root.path);
		assert.isDefined(directory);
		await expect(readFile(join(root.path, directory, "1.png"))).resolves.toStrictEqual(report.shots[0].png);
		await Promise.all(retained.map((resource) => resource.close()));
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});
});
