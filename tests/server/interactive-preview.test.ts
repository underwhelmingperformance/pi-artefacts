import { describe, expect, it } from "vitest";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { InertPreviewError, InteractivePreviewUnavailableError } from "../../src/server/inert-preview.ts";
import { startInteractivePreview } from "../../src/server/interactive-preview.ts";
import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture } from "./published-preview-fixture.ts";

const origin = "http://127.0.0.1:55000";
const bundle = new OwnedFiles([{ path: "d3/d3.min.js", content: { kind: "utf8", text: "unused" } }]);
const libraryBundleId = parseCaptureInventory(bundle.inventory).digest;

function version(html = "<!doctype html><p>Chart</p>") {
	const snapshot = publishedPreviewFixture(html, [
		{ path: "image.png", mediaType: "image/png", data: new Uint8Array([0, 255]) },
		{ path: "private.html", mediaType: "text/html", data: "unused" },
	]);
	return { ...snapshot, version: { ...snapshot.version, libraryBundleId } };
}

describe("published interactive resources", () => {
	it("reports bounded parser diagnostics for the published entry", async () => {
		const snapshot = version(`<!doctype html>\n${"<p id=a id=b>x</p>\n".repeat(60)}`);
		const listener = await startInteractivePreview(origin, snapshot, () =>
			Promise.reject(new Error("Unexpected library read for plain HTML")),
		);
		try {
			const { diagnostics, omittedDiagnostics } = listener;
			expect({ diagnostics, omittedDiagnostics }).toStrictEqual({
				diagnostics: Array.from({ length: 50 }, (_, index) => ({
					code: "html-parse",
					message: "duplicate-attribute",
					line: index + 2,
					column: 11,
				})),
				omittedDiagnostics: 10,
			});
		} finally {
			await listener.close();
		}
	});

	it("serves only the exact version's assets until the listener closes", async () => {
		const listener = await startInteractivePreview(origin, version(), () => Promise.resolve(bundle));
		try {
			const image = await fetch(new URL("image.png", listener.url));
			expect({
				status: image.status,
				type: image.headers.get("content-type"),
				cors: image.headers.get("access-control-allow-origin"),
				contents: new Uint8Array(await image.arrayBuffer()),
			}).toStrictEqual({ status: 200, type: "image/png", cors: "null", contents: new Uint8Array([0, 255]) });
			const rejected = await Promise.all([
				fetch(new URL("image.png?extra", listener.url)),
				fetch(new URL("private.html", listener.url)),
				fetch(new URL("../libraries/d3/d3.min.js", listener.url)),
				fetch(new URL("/files/image.png", listener.url)),
				fetch(listener.url, { method: "POST" }),
			]);
			expect(rejected.map(({ status }) => status)).toStrictEqual([404, 404, 404, 404, 404]);
			const page = await fetch(listener.url);
			expect(page.status).toBe(200);
			expect(page.headers.get("content-security-policy")).toContain(`frame-ancestors ${origin};`);
			const base = new URL("../", listener.url).href;
			expect(page.headers.get("connection-allowlist")).toBe(
				`("${base}document" "${base}files/*" "${base}libraries/*");report-to=preview`,
			);
		} finally {
			await listener.close();
		}
		await expect(fetch(listener.url)).rejects.toBeInstanceOf(TypeError);
	});

	it("serves the page data API only at its exact preview URL", async () => {
		const snapshot = version('<script src="../libraries/pi-data.js"></script>');
		const listener = await startInteractivePreview(origin, snapshot, () =>
			Promise.reject(new Error("Unexpected library read for the page data API")),
		);
		try {
			const url = new URL("../libraries/pi-data.js", listener.url);
			const script = await fetch(url);
			const body = await script.arrayBuffer();
			expect({
				status: script.status,
				type: script.headers.get("content-type"),
				cors: script.headers.get("access-control-allow-origin"),
				cache: script.headers.get("cache-control"),
				empty: body.byteLength === 0,
			}).toStrictEqual({ status: 200, type: "text/javascript", cors: "null", cache: "no-store", empty: false });
			const rejected = await Promise.all([
				fetch(new URL("?extra", url)),
				fetch(new URL("/libraries/pi-data.js", url)),
				fetch(url, { method: "POST" }),
			]);
			expect(rejected.map(({ status }) => status)).toStrictEqual([404, 404, 404]);
		} finally {
			await listener.close();
		}
	});

	it("offers Run for a published entry beyond the static preview and default renderer limits", async () => {
		const snapshot = publishedPreviewFixture("<!doctype html><p>Chart</p>".padEnd(1_048_577, " "));
		const viewer = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve({ ...snapshot, version: { ...snapshot.version, libraryBundleId } }),
			readLibraries: () => Promise.resolve(bundle),
			startInteractivePreview,
		});
		try {
			expect(viewer.execution).toStrictEqual({
				status: "inert",
				reason: "Authored scripts are off until you choose Run.",
			});
		} finally {
			await viewer.close();
		}
	});

	it("preserves both listener validation and shutdown failures", async () => {
		const cleanup = new Error("Listener did not close");
		const start = startInteractivePreview(
			origin,
			version(),
			() => Promise.resolve(bundle),
			() =>
				Promise.resolve({
					origin: "http://localhost:5555",
					close: () => Promise.reject(cleanup),
				}),
		);
		await expect(start).rejects.toMatchObject({
			name: "InertPreviewError",
			cause: { name: "AggregateError", errors: [expect.any(InertPreviewError), cleanup] },
		});
	});

	it("declines interactive preparation without the version's pinned libraries", async () => {
		const installed = new Map<string, OwnedFiles>();
		await expect(
			startInteractivePreview(origin, version('<script data-artefact-library="d3"></script>'), (id) =>
				Promise.resolve(installed.get(id)),
			),
		).rejects.toBeInstanceOf(InteractivePreviewUnavailableError);
	});
});
