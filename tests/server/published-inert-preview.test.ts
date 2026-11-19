import { Buffer } from "node:buffer";
import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { startInertPreview } from "../../src/server/inert-preview.ts";
import type { LoopbackHandler } from "../../src/server/inert-preview.ts";
import { Publications } from "../../src/storage/publications.ts";
import { PublishedReads } from "../../src/storage/published-reads.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { publicationInput, PublicationProtocol } from "../storage/publication-fixtures.ts";
import { withReferenceStore } from "../storage/retained-reference-fixtures.ts";
import { previewContentUrl } from "./published-preview-fixture.ts";

function manyFilePublication() {
	const input = publicationInput();
	return {
		...input,
		request: {
			...input.request,
			source: {
				kind: "files",
				files: [
					...input.request.source.files,
					...Array.from({ length: 20 }, (_value, index) => ({
						path: `notes/${index}.txt`,
						content: { kind: "utf8", text: `Published note ${index}: A < B & C\r\n` },
					})),
					{ path: "image.png", content: { kind: "utf8", text: "Unsupported member bytes" } },
				],
			},
		},
	};
}

function recordingListeners() {
	const handlers: LoopbackHandler[] = [];
	return {
		handlers,
		listen: (handler: LoopbackHandler) => {
			const index = handlers.push(handler) - 1;
			return Promise.resolve({ origin: `http://127.0.0.1:${42_000 + index}`, close: () => Promise.resolve() });
		},
		request: (index: number, url: string) => {
			const location = new URL(url);
			return handlers[index]!({
				method: "GET",
				target: `${location.pathname}${location.search}`,
				hosts: [location.host],
			});
		},
	};
}

describe("inert preview through concrete published reads", () => {
	it("verifies the complete version and bundle once, independent of supported file count and navigation", async () => {
		await withReferenceStore(async (root) => {
			const result = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(manyFilePublication(), scope),
			);
			const opened: string[] = [];
			const reads = new PublishedReads(root, {
				openRead: (path) => {
					opened.push(path);
					return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
				},
			});
			const sockets = recordingListeners();
			const preview = await startInertPreview(result.version.ref, {
				readPublished: (input) => root.run((scope) => reads.read(input, scope)),
				listen: sockets.listen,
				capability: () => "ab".repeat(32),
			});
			try {
				const expectedReads = [
					...result.version.files.map((file) => join(root.versionPath(result.version.ref), "files", file.path)),
					// Checked record evidence is read before, then rechecked after the single bundle payload verification.
					join(root.paths.libraries, result.version.libraryBundleId, "sealed.json"),
					join(root.paths.libraries, result.version.libraryBundleId, "sealed.json"),
					join(root.paths.libraries, result.version.libraryBundleId, "files", "runtime.js"),
				].toSorted();
				expect(opened.toSorted()).toStrictEqual(expectedReads);
				const orderedFiles = [
					result.version.files.find((file) => file.path === "index.html")!,
					...result.version.files.filter((file) => file.path !== "index.html"),
				];
				const urls = [preview.url, ...orderedFiles.slice(1).map((_file, index) => `${preview.url}?file=${index + 1}`)];
				for (const [index, file] of orderedFiles.entries()) {
					const shell = sockets.request(0, urls[index]!);
					const content = sockets.request(1, previewContentUrl(shell.body));
					expect([shell.status, content.status]).toStrictEqual([200, 200]);
					expect(shell.body).toContain(`aria-current="page">${file.path}</a>`);
				}
				const noteIndex = orderedFiles.findIndex((file) => file.path === "notes/0.txt");
				const note = sockets.request(0, `${preview.url}?file=${noteIndex}`);
				expect(sockets.request(1, previewContentUrl(note.body)).body).toContain(
					"Published note 0: A &lt; B &amp; C&#13;\n",
				);
				const imageIndex = orderedFiles.findIndex((file) => file.path === "image.png");
				const image = sockets.request(0, `${preview.url}?file=${imageIndex}`);
				const unavailable = sockets.request(1, previewContentUrl(image.body));
				expect(unavailable.body).toContain("Unsupported file type (image/png); source is unavailable.");
				expect(unavailable.body).not.toContain("Unsupported member bytes");
				expect(opened.toSorted()).toStrictEqual(expectedReads);
			} finally {
				await preview.close();
			}
		});
	});

	it.each([
		["unsupported member", "version", "image.png", "Unsupported member bytes"],
		["library payload", "library", "runtime.js", "export {};"],
	] as const)("still verifies %s before listening", async (_target, location, file, text) => {
		await withReferenceStore(async (root) => {
			const input = manyFilePublication();
			const result = await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope));
			const directories = {
				version: root.versionPath(result.version.ref),
				library: join(root.paths.libraries, result.version.libraryBundleId),
			};
			const path = join(directories[location], "files", file);
			await writeFile(path, "x".repeat(Buffer.byteLength(text)), { mode: 0o600 });
			const reads = new PublishedReads(root, {
				openRead: (pathToRead) => open(pathToRead, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
			});
			const sockets = recordingListeners();
			await expect(
				startInertPreview(result.version.ref, {
					readPublished: (value) => root.run((scope) => reads.read(value, scope)),
					listen: sockets.listen,
					capability: () => "ab".repeat(32),
				}),
			).rejects.toBeInstanceOf(TreeVerificationError);
			expect(sockets.handlers).toStrictEqual([]);
		});
	});
});
