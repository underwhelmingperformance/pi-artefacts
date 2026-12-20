import { mkdtempDisposable, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { nodeRenderExport, renderWithChromium } from "../../src/server/node-render-export.ts";
import { CheckUnavailableError } from "../../src/service/preview-checks.ts";

const deadline = () => ({ signal: new AbortController().signal, remaining: () => 120_000 });

function failingRender(root: string) {
	const capture = new Error("Capture failed");
	const cleanup = new Error("Close failed");
	const released: string[] = [];
	const profiles: string[] = [];
	const render = renderWithChromium(root, {
		deadline,
		requireHeadlessLocalBrowser: () => {},
		launch: (path) => {
			profiles.push(path);
			if (profiles.length > 1 && released.length !== 2) {
				return Promise.reject(new Error("Previous browser is still running"));
			}
			if (profiles.length > 1) {
				return Promise.reject(new CheckUnavailableError("Second launch"));
			}
			return Promise.resolve({
				newContext: () => Promise.reject(capture),
				async close() {
					await readdir(path);
					released.push(path);
					if (released.length === 1) {
						throw cleanup;
					}
				},
			});
		},
	});
	return { render, capture, cleanup, released, profiles };
}

describe("managed export", () => {
	it("reports missing Chromium and removes the temporary home", async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-render-"));
		const render = nodeRenderExport(root.path, join(root.path, "missing"), () => ({}));
		await expect(render("pdf", "<p>Published</p>", new AbortController().signal)).rejects.toBeInstanceOf(
			CheckUnavailableError,
		);
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});

	it("stops before launch if the request is cancelled during setup", async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-render-"));
		const request = new AbortController();
		const render = nodeRenderExport(root.path, join(root.path, "missing"), () => {
			request.abort();
			return {};
		});
		await expect(render("png", "<p>Published</p>", request.signal)).rejects.toBeInstanceOf(DOMException);
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});

	it("preserves both failures and keeps the profile until shutdown succeeds", async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-render-"));
		const { render, capture, cleanup, released, profiles } = failingRender(root.path);
		await expect(render("png", "Published", new AbortController().signal)).rejects.toMatchObject({
			cause: { errors: [capture, cleanup] },
		});
		await expect(readdir(root.path)).resolves.toStrictEqual([expect.stringMatching(/^pi-artefacts-export-/u)]);
		await Promise.all([render.close(), render.close()]);
		await render.close();
		expect(released).toStrictEqual([profiles[0], profiles[0]]);
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});

	it("retries failed cleanup before the next export", async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-render-"));
		const { render, capture, cleanup, released, profiles } = failingRender(root.path);
		const request = new AbortController();
		await expect(render("png", "Published", request.signal)).rejects.toMatchObject({
			cause: { errors: [capture, cleanup] },
		});
		await expect(render("pdf", "Published", request.signal)).rejects.toStrictEqual(
			new CheckUnavailableError("Second launch"),
		);
		expect(released).toStrictEqual([profiles[0], profiles[0]]);
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});

	it("reports cancellation when Chromium fails to launch after cancellation", async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-render-"));
		const request = new AbortController();
		const cancellation = new Error("Viewer closed");
		const render = renderWithChromium(root.path, {
			deadline,
			requireHeadlessLocalBrowser: () => {},
			launch: () => {
				request.abort(cancellation);
				return Promise.reject(new CheckUnavailableError("Launch failed"));
			},
		});
		await expect(render("pdf", "Published", request.signal)).rejects.toBe(cancellation);
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});
});
