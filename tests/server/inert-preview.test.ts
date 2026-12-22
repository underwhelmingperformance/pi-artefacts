import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";

import { describe, expect, it } from "vitest";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { STATIC_HTML_LIMITS } from "../../src/export/static-html-types.ts";
import { transformStaticHtml } from "../../src/export/static-html.ts";
import { InertPreviewError, previewResponse, startInertPreview } from "../../src/server/inert-preview.ts";
import type {
	CheckedPublishedSnapshot,
	LoopbackHandler,
	LoopbackListener,
	LoopbackResponse,
	PreviewRequest,
} from "../../src/server/inert-preview.ts";
import { startInteractivePreview } from "../../src/server/interactive-preview.ts";
import { elements, htmlElement } from "../render/fixtures.ts";
import { publishedPreviewFixture, sourceFragmentUrl } from "./published-preview-fixture.ts";

const capability = "ab".repeat(32);
const interactiveUrl = `http://127.0.0.1:41001/${"cd".repeat(32)}/files/index.html`;
const readLibraries = () => Promise.reject(new Error("Unexpected library read"));
const bundle = new OwnedFiles([{ path: "d3/d3.min.js", content: { kind: "utf8", text: "unused" } }]);

function listeners(onClose?: () => void) {
	const handlers: LoopbackHandler<LoopbackResponse | Promise<LoopbackResponse>>[] = [];
	const closed: number[] = [];
	const listen: LoopbackListener<LoopbackResponse | Promise<LoopbackResponse>> = (handler) => {
		const index = handlers.push(handler) - 1;
		return Promise.resolve({
			origin: `http://127.0.0.1:${41_000 + index}`,
			close: () => {
				closed.push(index);
				onClose?.();
				return Promise.resolve();
			},
		});
	};
	function dispatch(index: number, url: string, change: Partial<PreviewRequest> = {}) {
		const handler = handlers[index];
		if (handler === undefined) {
			throw new Error("Missing listener");
		}
		return handler({ method: "GET", target: new URL(url).pathname, hosts: [`127.0.0.1:${41_000 + index}`], ...change });
	}
	function request(index: number, url: string, change: Partial<PreviewRequest> = {}) {
		const response = dispatch(index, url, change);
		if (typeof response === "function" || response instanceof Promise) {
			throw new TypeError("Expected an immediate preview response");
		}
		return response;
	}
	return { listen, closed, dispatch, request };
}

describe(startInertPreview, () => {
	it.each([
		{ source: "<p>Plain copy</p>", preview: "", download: "" },
		{
			source: '<a href="#intro">Read</a><meter><script>draw()</script></meter>',
			preview: " Links are retained as text without navigation.",
			download:
				" Links are retained as text without navigation. If content is missing with scripts off, ask Pi to add a static version.",
		},
	])("explains only the actual preview and export omissions for $source", async ({ source, preview, download }) => {
		const snapshot = publishedPreviewFixture(source);
		const sockets = listeners();
		const viewer = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
			comments() {},
		});
		try {
			const { body } = sockets.request(0, viewer.url);
			const paragraphs = elements(body, ["p"]);
			expect({
				preview: paragraphs.find(({ text }) => text.startsWith("The preview uses"))?.text,
				download: paragraphs.find(({ attributes }) => attributes["id"] === "static-export-help")?.text,
			}).toStrictEqual({
				preview: `The preview uses index.html. Choose Exact source to inspect the files.${preview}`,
				download: `This copy of index.html excludes scripts, comments and app data.${download}`,
			});
		} finally {
			await viewer.close();
		}
	});

	it("downloads the existing read-only rendition as a versioned attachment", async () => {
		const snapshot = publishedPreviewFixture("<p>Opening source</p>");
		const expected = await transformStaticHtml(snapshot);
		const sockets = listeners();
		let reads = 0;
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => {
				reads++;
				return Promise.resolve(snapshot);
			},
			listen: sockets.listen,
			capability: () => capability,
		});
		const url = preview.url.replace("/viewer", "/export/static.html");
		try {
			const attachment = sockets.request(0, url);
			const response = previewResponse(200, expected.html);
			expect({ reads, attachment }).toStrictEqual({
				reads: 1,
				attachment: {
					...response,
					headers: {
						...response.headers,
						"Content-Disposition": 'attachment; filename="Published source-v1.html"',
					},
				},
			});
		} finally {
			await preview.close();
		}
		expect(sockets.request(0, url)).toStrictEqual(previewResponse(404, "Not found"));
	});

	it("permits the section bridge only in the sandboxed preview", async () => {
		const snapshot = publishedPreviewFixture("<details>First</details><script>document.body.remove()</script>");
		const expected = await transformStaticHtml(snapshot);
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			renderedExport: () => {},
			listen: sockets.listen,
			capability: () => capability,
		});
		try {
			const rendition = sockets.request(0, preview.url.replace("/viewer", "/rendition"));
			const attachment = sockets.request(0, preview.url.replace("/viewer", "/export/static.html"));
			const scripts = elements(rendition.body, ["script"]);
			const [bridge] = scripts;
			assert.ok(bridge);
			const hash = createHash("sha256").update(bridge.text).digest("base64");
			expect({
				scripts: scripts.map((script) => script.attributes),
				policy: rendition.headers["Content-Security-Policy"],
				attachment: attachment.body,
			}).toStrictEqual({
				scripts: [{ "data-version": "1" }],
				policy: `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors http://127.0.0.1:41000; script-src 'sha256-${hash}'; sandbox allow-scripts;`,
				attachment: expected.html,
			});
		} finally {
			await preview.close();
		}
	});

	it("keeps review exports on the detached opening publication without reopening storage", async () => {
		const snapshot = publishedPreviewFixture("<p>Opening source</p>");
		const expected = await transformStaticHtml(snapshot);
		let published = snapshot;
		const sockets = listeners();
		let reads = 0;
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => {
				reads++;
				return Promise.resolve(published);
			},
			listen: sockets.listen,
			capability: () => capability,
			comments() {},
		});
		const url = preview.url.replace("/viewer", "/export/static.html");
		try {
			snapshot.files[0]!.data.fill(0);
			published = publishedPreviewFixture("<p>Different bytes under the same reference</p>");
			const download = await sockets.dispatch(0, url);
			assert.ok(typeof download === "function");
			const retry = await sockets.dispatch(0, url);
			assert.ok(typeof retry === "function");
			expect({ reads, html: [download().body, retry().body] }).toStrictEqual({
				reads: 1,
				html: [expected.html, expected.html],
			});
		} finally {
			await preview.close();
		}
	});

	it("checks review export requests at admission and dispatch", async () => {
		const snapshot = publishedPreviewFixture("<p>Opening source</p>");
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
			comments() {},
		});
		const url = preview.url.replace("/viewer", "/export/static.html");
		try {
			for (const change of [
				{ target: `/p/${capability}/export/static.html?version=2` },
				{ target: `/p/${"ff".repeat(32)}/export/static.html` },
				{ method: "POST" },
				{ hosts: ["localhost:41000"] },
				{ disconnectSignal: AbortSignal.abort() },
			]) {
				expect(sockets.request(0, url, change)).toStrictEqual(previewResponse(404, "Not found"));
			}
			const controller = new AbortController();
			const disconnected = await sockets.dispatch(0, url, { disconnectSignal: controller.signal });
			assert.ok(typeof disconnected === "function");
			controller.abort();
			expect(disconnected()).toStrictEqual(previewResponse(404, "Not found"));
			const pending = await sockets.dispatch(0, url);
			assert.ok(typeof pending === "function");
			await preview.close();
			expect(pending()).toStrictEqual(previewResponse(404, "Not found"));
			expect(sockets.request(0, url)).toStrictEqual(previewResponse(404, "Not found"));
		} finally {
			await preview.close();
		}
	});

	it("keeps the review preview when the static export cannot include a meter fallback", async () => {
		const snapshot = publishedPreviewFixture('<meter value="0.5"><img src="missing.png" alt="50%"></meter>');
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
			comments() {},
		});
		try {
			const { body } = sockets.request(0, preview.url);
			const url = preview.url.replace("/viewer", "/export/static.html");
			expect({
				preview: elements(body, ["section"]).some(({ attributes }) => attributes["id"] === "rendition-panel"),
				download: elements(body, ["a"]).some(({ text }) => text.startsWith("Download static HTML")),
				unavailable: elements(body, ["p"]).some(({ text }) => text === "Static HTML is unavailable for version 1."),
				response: await sockets.dispatch(0, url),
			}).toStrictEqual({
				preview: true,
				download: false,
				unavailable: true,
				response: previewResponse(404, "Not found"),
			});
		} finally {
			await preview.close();
		}
	});

	it("reports the selected version at dispatch without reading or replacing the rendition", async () => {
		const snapshot = publishedPreviewFixture("<p>Read this version</p>");
		const sockets = listeners();
		let selected: number | undefined = 2;
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			readFollowing: {
				selectedVersion: () => Promise.resolve(() => selected),
				read: () => Promise.reject(new Error("Unexpected rendition read")),
			},
			listen: sockets.listen,
			capability: () => capability,
		});
		try {
			const dispatch = await sockets.dispatch(0, preview.url.replace("/viewer", "/follow/selection"));
			assert.ok(typeof dispatch === "function");
			expect(dispatch()).toStrictEqual(previewResponse(200, "2", undefined, "text/plain; charset=utf-8"));
			selected = undefined;
			expect(dispatch()).toStrictEqual(previewResponse(404, "Not found"));
		} finally {
			await preview.close();
		}
	});

	it("checks follow requests at dispatch and again before serving the selected rendition", async () => {
		const snapshot = publishedPreviewFixture("<p>Read this version</p>");
		const sockets = listeners();
		let current = true;
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			readFollowing: {
				selectedVersion: () => Promise.resolve(() => 1),
				read: (version, guard) => {
					guard(() => current);
					return Promise.resolve(
						new Map<number | undefined, CheckedPublishedSnapshot>([[undefined, snapshot]]).get(version),
					);
				},
			},
			listen: sockets.listen,
			capability: () => capability,
		});
		const follow = preview.url.replace("/viewer", "/follow");
		const target = `/p/${capability}/rendition?following=1`;
		try {
			const query = await sockets.dispatch(0, follow);
			assert.ok(typeof query === "function");
			current = false;
			expect(query()).toStrictEqual(previewResponse(404, "Not found"));
			current = true;
			const active = await sockets.dispatch(0, follow);
			assert.ok(typeof active === "function");
			expect(active()).toStrictEqual(previewResponse(200, "1", undefined, "text/plain; charset=utf-8"));
			const page = await sockets.dispatch(0, preview.url, { target });
			assert.ok(typeof page === "function");
			expect(page().body).toContain("Read this version");
			const unchanged = await sockets.dispatch(0, `${follow}/1`);
			assert.ok(typeof unchanged === "function");
			expect(unchanged()).toStrictEqual(previewResponse(204, ""));
			current = false;
			const stale = page();
			expect({ status: stale.status, includesPublication: stale.body.includes("Read this version") }).toStrictEqual({
				status: 404,
				includesPublication: false,
			});
		} finally {
			await preview.close();
		}
	});

	it("offers Run only for a separate viewer of the checked opening bytes", async () => {
		const snapshot = publishedPreviewFixture('<script src="main.js"></script>', [
			{ path: "main.js", mediaType: "text/javascript", data: "document.title = 'Published';" },
		]);
		const expected = structuredClone(snapshot);
		const sockets = listeners();
		const starts: unknown[] = [];
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			readLibraries,
			startInteractivePreview: (origin, publication, libraries) => {
				starts.push({ origin, publication: structuredClone(publication), libraries });
				return Promise.resolve({
					url: interactiveUrl,
					close: () => Promise.resolve(),
					diagnostics: [],
					omittedDiagnostics: 0,
				});
			},
			listen: sockets.listen,
			capability: () => {
				for (const file of snapshot.files) {
					file.data.fill(0);
				}
				return capability;
			},
		});
		try {
			const shell = sockets.request(0, preview.url);
			const run = elements(shell.body, ["button"]).filter(({ attributes }) => attributes["id"] === "run-artefact");
			const rendition = `/p/${capability}/rendition`;
			expect({
				starts,
				run,
				summaries: elements(shell.body, ["summary"]).map(({ text }) => text),
				frames: shell.headers["Content-Security-Policy"]
					?.split("; ")
					.filter((directive) => directive.startsWith("frame-src")),
				staticStatus: sockets.request(0, preview.url, { target: rendition }).status,
				interactiveStatus: sockets.request(0, interactiveUrl).status,
			}).toStrictEqual({
				starts: [{ origin: "http://127.0.0.1:41000", publication: expected, libraries: readLibraries }],
				summaries: ["Scripts off · Use Run for interaction", "Export", "Read-only", "Show the exact request for Pi"],
				run: [
					htmlElement("button", { type: "button", id: "run-artefact", "data-url": interactiveUrl, hidden: "" }, "Run"),
				],
				frames: [`frame-src http://127.0.0.1:41000${rendition} ${interactiveUrl}`],
				staticStatus: 200,
				interactiveStatus: 404,
			});
		} finally {
			await preview.close();
		}
	});

	it.each([
		{ mode: "source", options: {} },
		{ mode: "review", options: { comments() {} } },
	])("offers collapsed HTML diagnostics in the $mode viewer", async ({ options }) => {
		const snapshot = publishedPreviewFixture("<p>Published</p>");
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			...options,
			readPublished: () => Promise.resolve(snapshot),
			readLibraries,
			startInteractivePreview: () =>
				Promise.resolve({
					url: interactiveUrl,
					close: () => Promise.resolve(),
					diagnostics: [{ code: "html-parse", message: "<img> & text", line: 2, column: 4 }],
					omittedDiagnostics: 3,
				}),
			listen: sockets.listen,
			capability: () => capability,
		});
		try {
			const shell = sockets.request(0, preview.url);
			expect({
				details: elements(shell.body, ["details"]).filter(
					({ attributes }) => attributes["id"] === "interactive-diagnostics",
				),
				list: elements(shell.body, ["ol"]).filter(({ attributes }) => attributes["aria-label"] === "HTML diagnostics"),
				images: elements(shell.body, ["img"]),
			}).toStrictEqual({
				details: [
					htmlElement(
						"details",
						{ id: "interactive-diagnostics" },
						"HTML diagnostics (4)index.html, line 2, column 4: <img> & text3 more omitted.",
					),
				],
				list: [
					htmlElement(
						"ol",
						{ "aria-label": "HTML diagnostics", tabindex: "0" },
						"index.html, line 2, column 4: <img> & text",
					),
				],
				images: [],
			});
		} finally {
			await preview.close();
		}
	});

	it.each([
		{
			failure: "missing libraries",
			html: '<p>Published</p><script data-artefact-library="d3"></script>',
			read: (id: string) => Promise.resolve(new Map<string, OwnedFiles>().get(id)),
			reason: "The offline libraries for this version are unavailable.",
		},
		{
			failure: "an unknown library",
			html: '<p>Published</p><script data-artefact-library="missing"></script>',
			read: () => Promise.resolve(bundle),
			reason: "The document requests an unknown offline library.",
		},
		{
			failure: "a port allocation failure",
			html: "<p>Published</p>",
			read: () => Promise.resolve(bundle),
			reason: "Could not open a local port for this preview.",
		},
	])("keeps review and source available after $failure", async ({ read, reason, html: source }) => {
		const snapshot = publishedPreviewFixture(source);
		const libraryBundleId = parseCaptureInventory(bundle.inventory).digest;
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve({ ...snapshot, version: { ...snapshot.version, libraryBundleId } }),
			readLibraries: read,
			startInteractivePreview: (origin, publication, libraries) =>
				startInteractivePreview(origin, publication, libraries, () =>
					Promise.reject(new Error("Cannot bind /private/store")),
				),
			listen: sockets.listen,
			capability: () => capability,
			comments() {},
		});
		try {
			const shell = sockets.request(0, preview.url);
			const rendition = elements(shell.body, ["section"]).find(
				({ attributes }) => attributes["id"] === "rendition-panel",
			)?.attributes["data-url"];
			assert.ok(rendition !== undefined);
			const fragment = sockets.request(0, sourceFragmentUrl(preview.url));
			expect({
				details: elements(shell.body, ["details"]).filter(
					({ attributes }) => attributes["id"] === "interactive-diagnostics",
				),
				comments: elements(shell.body, ["div"]).some(({ attributes }) => attributes["id"] === "viewer-comments"),
				privatePath: shell.body.includes("/private/store"),
				source: elements(fragment.body, ["code"]).map(({ text }) => text),
				run: elements(shell.body, ["button"]).filter(({ attributes }) => attributes["id"] === "run-artefact"),
				frames: shell.headers["Content-Security-Policy"]
					?.split("; ")
					.filter((directive) => directive.startsWith("frame-src")),
				status: sockets.request(0, preview.url, { target: rendition }).status,
			}).toStrictEqual({
				details: [htmlElement("details", { id: "interactive-diagnostics" }, `Run unavailable${reason}`)],
				comments: true,
				privatePath: false,
				source: [source],
				run: [],
				frames: [`frame-src http://127.0.0.1:41000${rendition}`],
				status: 200,
			});
		} finally {
			await preview.close();
		}
	});

	it("closes the shell and reports an I/O failure during library admission", async () => {
		const snapshot = publishedPreviewFixture('<script data-artefact-library="d3"></script>');
		const sockets = listeners();
		const failure = new Error("Cannot open /private/store/file");
		await expect(
			startInertPreview(snapshot.version.ref, {
				readPublished: () => Promise.resolve(snapshot),
				readLibraries: () => Promise.reject(failure),
				startInteractivePreview,
				listen: sockets.listen,
				capability: () => capability,
			}),
		).rejects.toMatchObject({ name: "InertPreviewError", cause: failure });
		expect(sockets.closed).toStrictEqual([0]);
	});

	it.each([
		interactiveUrl.replace("41001", "41000"),
		interactiveUrl.replace("cd".repeat(32), capability),
		`${interactiveUrl}?extra=1`,
	])("rejects an invalid interactive route and closes both listeners for %s", async (url) => {
		const snapshot = publishedPreviewFixture("<p>Published</p>");
		const sockets = listeners();
		const closed: string[] = [];
		await expect(
			startInertPreview(snapshot.version.ref, {
				readPublished: () => Promise.resolve(snapshot),
				readLibraries,
				startInteractivePreview: () =>
					Promise.resolve({
						url,
						diagnostics: [],
						omittedDiagnostics: 0,
						close: () => {
							closed.push(url);
							return Promise.resolve();
						},
					}),
				listen: sockets.listen,
				capability: () => capability,
			}),
		).rejects.toBeInstanceOf(InertPreviewError);
		expect({ shell: sockets.closed, interactive: closed }).toStrictEqual({ shell: [0], interactive: [url] });
	});

	it("enables the review bridge for text without pickable elements", async () => {
		const snapshot = publishedPreviewFixture("<span>Text only</span>");
		const sockets = listeners();
		const review = Promise.withResolvers<{ readonly text?: string; readonly path: string }>();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
			comments: (_path, _origin, content, _earlier, path) => {
				review.resolve({ ...content, path });
			},
		});
		try {
			const { text, path } = await review.promise;
			const shell = sockets.request(0, preview.url);
			const rendition = sockets.request(0, preview.url, { target: path });
			const [bridge] = elements(rendition.body, ["script"]);
			assert.ok(bridge);
			const hash = createHash("sha256").update(bridge.text).digest("base64");
			const controls = elements(shell.body, ["button", "section"]);
			const panel = controls.find(({ attributes }) => attributes["id"] === "rendition-panel");
			const navigation = panel?.attributes["data-navigation"];
			assert.ok(navigation !== undefined);
			assert.match(navigation, /^[a-f0-9]{64}$/u);
			assert.notStrictEqual(navigation, capability);
			expect({
				text,
				pick: controls.some(({ attributes }) => attributes["id"] === "pick-element"),
				path,
				bridge: bridge.attributes,
				policy: rendition.headers["Content-Security-Policy"],
			}).toStrictEqual({
				text: "Text only",
				pick: false,
				path: `/p/${navigation}/rendition`,
				bridge: { "data-navigation": navigation, "data-version": "1" },
				policy: `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors http://127.0.0.1:41000; script-src 'sha256-${hash}'; sandbox allow-scripts;`,
			});
		} finally {
			await preview.close();
		}
	});

	it("serves an explicitly requested earlier entry source without changing the checked opening rendition", async () => {
		const earlierSource =
			'<h1>Earlier &amp; exact</h1>\r\n<script>document.title = "Authored";</script><iframe></iframe>';
		const earlier = publishedPreviewFixture(earlierSource);
		const opening = publishedPreviewFixture("<h1>Opening entry</h1>");
		const openingVersion = { ...opening.version, ref: { ...opening.version.ref, version: 4 } };
		const sockets = listeners();
		const started = Promise.withResolvers<void>();
		const read = Promise.withResolvers<CheckedPublishedSnapshot>();
		const calls: unknown[] = [];
		let branchActive = true;
		const preview = await startInertPreview(openingVersion.ref, {
			readPublished: () => Promise.resolve({ ...opening, version: openingVersion }),
			previousSource: {
				ref: earlier.version.ref,
				read: (ref, setResponseGuard) => {
					calls.push(ref);
					setResponseGuard(() => branchActive);
					started.resolve();
					return read.promise;
				},
			},
			listen: sockets.listen,
			capability: () => capability,
		});
		const earlierPath = `/p/${capability}/versions/1/entry-source`;
		const earlierPagePath = `${earlierPath}?page=1`;
		const renditionPath = `/p/${capability}/rendition`;
		try {
			const shell = sockets.request(0, preview.url);
			expect({
				buttons: elements(shell.body, ["button"]).map(({ text }) => text),
				links: elements(shell.body, ["a"]).map(({ attributes, text }) => ({
					href: attributes["href"],
					hidden: "hidden" in attributes,
					text,
				})),
				sourceLabel: shell.body.includes("Exact source — version 4"),
				previewLabel: shell.body.includes(">Version 4<"),
				gap: sockets.request(0, preview.url, { target: `/p/${capability}/versions/3/entry-source` }).status,
				reads: [...calls],
			}).toStrictEqual({
				buttons: ["Exact source", "Preview", "Read version 1 entry source"],
				links: [
					{ href: `/p/${capability}/export/static.html`, hidden: false, text: "Download static HTML (version 4)" },
					{ href: "viewer#source", hidden: false, text: "index.html" },
					{ href: earlierPagePath, hidden: false, text: "Open version 1 entry source" },
				],
				sourceLabel: true,
				previewLabel: true,
				gap: 404,
				reads: [],
			});
			for (const change of [
				{ target: `${earlierPath}?page=01` },
				{ target: `${earlierPagePath}&extra=true` },
				{ target: earlierPagePath, method: "POST" },
				{ target: earlierPagePath, hosts: ["localhost:41000"] },
			]) {
				expect(sockets.request(0, preview.url, change).status).toBe(404);
			}
			const rendition = sockets.request(0, preview.url, { target: renditionPath });
			const pending = sockets.dispatch(0, preview.url, { target: earlierPath });
			await started.promise;
			expect({
				reads: [...calls],
				concurrent: sockets.request(0, preview.url, { target: earlierPagePath }).status,
				shell: sockets.request(0, preview.url),
				rendition: sockets.request(0, preview.url, { target: renditionPath }),
			}).toStrictEqual({ reads: [earlier.version.ref], concurrent: 429, shell, rendition });
			read.resolve(earlier);
			const fragment = await pending;
			const page = await sockets.dispatch(0, preview.url, { target: earlierPagePath });
			assert.ok(typeof fragment === "function");
			assert.ok(typeof page === "function");
			const inline = fragment();
			const standalone = page();
			const [style] = elements(standalone.body, ["style"]);
			assert.ok(style);
			const styleHash = createHash("sha256").update(style.text).digest("base64");
			const sourceElements = ["title", "h1", "h2", "code", "script", "iframe"];
			const labelsAndSource = (body: string) => elements(body, sourceElements).map(({ tag, text }) => [tag, text]);
			expect({
				reads: calls,
				fragmentStatus: inline.status,
				fragment: labelsAndSource(inline.body),
				pageStatus: standalone.status,
				page: labelsAndSource(standalone.body),
				pagePolicy: standalone.headers["Content-Security-Policy"],
			}).toStrictEqual({
				reads: [earlier.version.ref, earlier.version.ref],
				fragmentStatus: 200,
				fragment: [["code", earlierSource]],
				pageStatus: 200,
				page: [
					["title", "Exact source — version 1: index.html"],
					["h1", "Exact source — version 1"],
					["h2", "index.html"],
					["code", earlierSource],
				],
				pagePolicy: `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox; style-src 'sha256-${styleHash}';`,
			});
			branchActive = false;
			expect({
				stale: [fragment().status, page().status],
				rendition: sockets.request(0, preview.url, { target: renditionPath }),
			}).toStrictEqual({ stale: [404, 404], rendition });
		} finally {
			read.resolve(earlier);
			await preview.close();
		}
	});

	it("revokes a disconnected earlier-source page without admitting a fragment until its read drains", async () => {
		const earlier = publishedPreviewFixture("Earlier source");
		const version = { ...earlier.version, ref: { ...earlier.version.ref, version: 2 } };
		const sockets = listeners();
		const first = Promise.withResolvers<CheckedPublishedSnapshot>();
		const reads = [first.promise, Promise.resolve(earlier)];
		const signals: Readonly<AbortSignal>[] = [];
		const preview = await startInertPreview(version.ref, {
			readPublished: () => Promise.resolve({ ...earlier, version }),
			previousSource: {
				ref: earlier.version.ref,
				read: (_ref, _setResponseGuard, signal) => {
					signals.push(signal);
					const read = reads.shift();
					assert.ok(read);
					return read;
				},
			},
			listen: sockets.listen,
			capability: () => capability,
		});
		const target = `/p/${capability}/versions/1/entry-source`;
		const disconnected = new AbortController();
		try {
			const pending = sockets.dispatch(0, preview.url, {
				target: `${target}?page=1`,
				disconnectSignal: disconnected.signal,
			});
			disconnected.abort();
			const shell = sockets.request(0, preview.url, { disconnectSignal: disconnected.signal });
			expect({
				aborted: signals.map(({ aborted }) => aborted),
				retry: sockets.request(0, preview.url, { target }),
				shell,
			}).toStrictEqual({
				aborted: [true],
				retry: previewResponse(429, "An earlier source read is in progress."),
				shell: sockets.request(0, preview.url),
			});
			first.resolve(earlier);
			await expect(pending).resolves.toStrictEqual(previewResponse(404, "Not found"));
			expect(sockets.request(0, preview.url, { target, disconnectSignal: disconnected.signal })).toStrictEqual(
				previewResponse(404, "Not found"),
			);

			const retry = new AbortController();
			const prepared = await sockets.dispatch(0, preview.url, { target, disconnectSignal: retry.signal });
			assert.ok(typeof prepared === "function");
			expect({ status: prepared().status, aborted: signals.map(({ aborted }) => aborted) }).toStrictEqual({
				status: 200,
				aborted: [true, false],
			});
			retry.abort();
			expect(prepared()).toStrictEqual(previewResponse(404, "Not found"));
		} finally {
			first.resolve(earlier);
			await preview.close();
		}
	});

	it("omits earlier entry source when no earlier publication is supplied", async () => {
		const opening = publishedPreviewFixture("Opening source");
		const version = { ...opening.version, ref: { ...opening.version.ref, version: 4 } };
		const sockets = listeners();
		const preview = await startInertPreview(version.ref, {
			readPublished: () => Promise.resolve({ ...opening, version }),
			listen: sockets.listen,
			capability: () => capability,
		});
		try {
			expect({
				buttons: elements(sockets.request(0, preview.url).body, ["button"]).map(({ text }) => text),
				links: elements(sockets.request(0, preview.url).body, ["a"]).map(({ text }) => text),
				earlier: sockets.request(0, preview.url, { target: `/p/${capability}/versions/3/entry-source` }).status,
			}).toStrictEqual({
				buttons: ["Exact source", "Preview"],
				links: ["Download static HTML (version 4)", "index.html"],
				earlier: 404,
			});
		} finally {
			await preview.close();
		}
	});

	it.each([
		{ failure: "unreadable", read: () => Promise.reject(new Error("Private read diagnostic")) },
		{ failure: "wrong version", read: (candidate: CheckedPublishedSnapshot) => Promise.resolve(candidate) },
		{ failure: "non-text entry", read: () => Promise.resolve(publishedPreviewFixture(new Uint8Array([0xff]))) },
	])("reports unavailable earlier source without falling back: $failure", async ({ read }) => {
		const opening = publishedPreviewFixture("<p>Opening source</p>");
		const version = { ...opening.version, ref: { ...opening.version.ref, version: 2 } };
		const sockets = listeners();
		const preview = await startInertPreview(version.ref, {
			readPublished: () => Promise.resolve({ ...opening, version }),
			previousSource: { ref: opening.version.ref, read: () => read({ ...opening, version }) },
			listen: sockets.listen,
			capability: () => capability,
		});
		try {
			const openingShell = sockets.request(0, preview.url);
			const response = await sockets.dispatch(0, preview.url, { target: `/p/${capability}/versions/1/entry-source` });
			assert.ok(typeof response === "function");
			const { status, body } = response();
			expect({ status, body, shell: sockets.request(0, preview.url) }).toStrictEqual({
				status: 503,
				body: "Exact source for the earlier version is unavailable.",
				shell: openingShell,
			});
		} finally {
			await preview.close();
		}
	});

	it("revokes earlier source requests and joins an outstanding read before closing", async () => {
		const earlier = publishedPreviewFixture("<p>Earlier</p>");
		const version = { ...earlier.version, ref: { ...earlier.version.ref, version: 2 } };
		const started = Promise.withResolvers<Readonly<AbortSignal>>();
		const read = Promise.withResolvers<CheckedPublishedSnapshot>();
		const listenerClosed = Promise.withResolvers<void>();
		const sockets = listeners(listenerClosed.resolve);
		const preview = await startInertPreview(version.ref, {
			readPublished: () => Promise.resolve({ ...earlier, version }),
			previousSource: {
				ref: earlier.version.ref,
				read: (_ref, _setResponseGuard, signal) => {
					started.resolve(signal);
					return read.promise;
				},
			},
			listen: sockets.listen,
			capability: () => capability,
		});
		const target = `/p/${capability}/versions/1/entry-source`;
		const response = sockets.dispatch(0, preview.url, { target });
		const signal = await started.promise;
		const closing = preview.close();
		try {
			await listenerClosed.promise;
			const drained = await Promise.race([closing.then(() => true), setImmediate(false)]);
			expect({
				aborted: signal.aborted,
				admissions: sockets.request(0, preview.url, { target }).status,
				drained,
			}).toStrictEqual({ aborted: true, admissions: 404, drained: false });
		} finally {
			read.resolve(earlier);
			await closing;
		}
		await expect(response).resolves.toStrictEqual(previewResponse(404, "Not found"));
	});

	it("serves only the bounded source-derived rendition under opaque viewer-only policy", async () => {
		const snapshot = publishedPreviewFixture(
			'<h1>Report</h1><script>parent.document.title = "changed"</script><a href="https://example.invalid">Link</a>',
		);
		const expected = await transformStaticHtml(snapshot);
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
		});
		const renditionPath = `/p/${capability}/rendition`;
		const rendition = sockets.request(0, preview.url, { target: renditionPath });
		expect(rendition).toStrictEqual({
			status: 200,
			headers: {
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
				"X-Content-Type-Options": "nosniff",
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy":
					"default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors http://127.0.0.1:41000; sandbox;",
			},
			body: expected.html.replace(
				"<style>",
				"<style>html{--π-notice:0px!important}body>header[data-static-copy]{display:none}:where(pre,table){overflow:auto}:where(img){max-width:100%}:where(img[width][height]){height:auto;aspect-ratio:attr(width type(<number>)) / attr(height type(<number>))}:where(body[data-plain] table:not([hidden])){display:block}:where(body:not([data-plain]) :has(>table)){min-width:0;overflow-x:auto}",
			),
		});
		expect(sockets.request(0, preview.url).body).toContain("Limited source-derived preview");
		for (const change of [
			{ target: `${renditionPath}?file=1` },
			{ target: `${renditionPath}?active=true` },
			{ target: renditionPath.replace("rendition", "%72endition") },
			{ target: `/p/${"cd".repeat(32)}/rendition` },
			{ target: renditionPath, method: "POST" },
			{ target: renditionPath, hosts: ["localhost:41000"] },
			{ target: renditionPath, hosts: ["127.0.0.1:41000", "127.0.0.1:41000"] },
		]) {
			expect(sockets.request(0, preview.url, change).status).toBe(404);
		}
		await preview.close();
		expect(sockets.request(0, preview.url, { target: renditionPath }).status).toBe(404);
		expect(sockets.closed).toStrictEqual([0]);
	});

	it.each([
		{ source: '<p>Exact source</p><img src="missing.png">', reason: "snapshot" },
		{ source: "x".repeat(262_145), reason: "limit" },
	])("labels a refused rendition without losing exact source: $reason", async ({ source, reason }) => {
		const snapshot = publishedPreviewFixture(source);
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
		});
		const shell = sockets.request(0, preview.url);
		expect(shell.body).toContain(
			`Limited source-derived preview unavailable (${reason}); exact source remains available.`,
		);
		expect(elements(shell.body, ["code"]).map((element) => element.text)).toStrictEqual([source]);
		expect(sockets.request(0, preview.url, { target: `/p/${capability}/rendition` }).status).toBe(404);
		await preview.close();
	});

	it("does not hide corrupt checked bytes behind a rendition refusal", async () => {
		const snapshot = publishedPreviewFixture('<img src="missing.png">', [
			{ path: "notes.txt", mediaType: "text/plain", data: "Notes" },
		]);
		snapshot.files[1]!.data.fill(0);
		const calls: string[] = [];
		const listen = () => {
			calls.push("listen");
			throw new Error("Corrupt source must fail before listening");
		};
		await expect(
			startInertPreview(snapshot.version.ref, {
				readPublished: () => Promise.resolve(snapshot),
				listen,
				capability: () => capability,
			}),
		).rejects.toStrictEqual(new InertPreviewError("Published source digest differs from its metadata."));
		expect(calls).toStrictEqual([]);
	});

	it("returns only the selected source, not an embedded corpus, and finite denied fragments", async () => {
		const snapshot = publishedPreviewFixture(
			"Entry",
			Array.from({ length: 40 }, (_, index) => ({
				path: `notes-${index}.txt`,
				mediaType: "text/plain",
				data: `Note ${index}\n`.padEnd(10 * 1024, "x"),
			})),
		);
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
		});
		const selected = sockets.request(0, preview.url, { target: `/p/${capability}/viewer?file=1` });
		expect({
			text: elements(selected.body, ["code"]).map((element) => element.text),
			extraReaders: elements(selected.body, ["iframe", "template"]),
		}).toStrictEqual({ text: ["Note 0\n".padEnd(10 * 1024, "x")], extraReaders: [] });
		expect(Buffer.byteLength(selected.body)).toBeLessThan(32 * 1024);
		const fragment = sockets.request(0, sourceFragmentUrl(preview.url), { target: `/p/${capability}/source?file=1` });
		expect({
			text: elements(fragment.body, ["code"]).map((element) => element.text),
			policy: fragment.headers["Content-Security-Policy"],
		}).toStrictEqual({
			text: ["Note 0\n".padEnd(10 * 1024, "x")],
			policy: "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox;",
		});
		for (const target of [
			`/p/${capability}/source?file=0`,
			`/p/${capability}/source?file=01`,
			`/p/${capability}/source?file=41`,
			`/p/${capability}/source?file=1&extra=true`,
			`/p/${capability}/%73ource`,
			`/p/${capability}/source/notes-0.txt`,
		]) {
			expect(sockets.request(0, preview.url, { target }).status).toBe(404);
		}
		await preview.close();
		expect(sockets.request(0, sourceFragmentUrl(preview.url)).status).toBe(404);
	});

	it("shares highlighting work across the complete checked publication and retains exact fallback", async () => {
		const source = "/* Theme */\r\n".padEnd(64 * 1024, " ");
		const snapshot = publishedPreviewFixture(
			" ".repeat(64 * 1024),
			Array.from({ length: 4 }, (_, index) => ({ path: `theme-${index}.css`, mediaType: "text/css", data: source })),
		);
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
		});
		const results = [1, 2, 3, 4].map((index) => {
			const content = sockets.request(0, sourceFragmentUrl(preview.url), {
				target: `/p/${capability}/source?file=${index}`,
			});
			return {
				status: content.status,
				text: elements(content.body, ["code"])[0]!.text,
				spans: elements(content.body, ["span"]).length,
			};
		});
		expect(results).toStrictEqual([
			{ status: 200, text: source, spans: 1 },
			{ status: 200, text: source, spans: 1 },
			{ status: 200, text: source, spans: 1 },
			{ status: 200, text: source, spans: 0 },
		]);
		await preview.close();
	});

	it("charges a PNG with incomplete scanlines against the shared display limit", async () => {
		const pixel = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
			"base64",
		);
		const header2048 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAACAAAAAgACAYAAACyp9Mw", "base64");
		const incomplete = Buffer.concat([header2048, pixel.subarray(header2048.length)]);
		const snapshot = publishedPreviewFixture("Entry", [
			{ path: "incomplete.png", mediaType: "image/png", data: incomplete },
			{ path: "pixel.png", mediaType: "image/png", data: pixel },
		]);
		const sockets = listeners();
		const viewer = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
		});
		try {
			const fragments = [1, 2].map((index) => {
				const { body } = sockets.request(0, viewer.url, { target: `/p/${capability}/source?file=${index}` });
				return elements(body, ["p", "img"]);
			});
			expect(fragments).toStrictEqual([
				[
					htmlElement(
						"p",
						{ role: "status" },
						`PNG image · ${incomplete.length} bytes. This image could not be displayed. Ask Pi for a non-interlaced 8-bit RGB or RGBA PNG.`,
					),
				],
				[
					htmlElement(
						"p",
						{ role: "status" },
						"The PNGs exceed the shared limit of 4,194,304 pixels. Ask Pi for smaller images.",
					),
				],
			]);
		} finally {
			await viewer.close();
		}
	});

	it("selects exact immutable files through finite routes from one bounded detached snapshot", async () => {
		const snapshot = publishedPreviewFixture("<h1>Entry</h1>", [
			{ path: "styles/theme.css", mediaType: "text/css", data: "body > p { color: red; }\r\n" },
			{ path: "images/logo.png", mediaType: "image/png", data: Buffer.from([137, 80, 78, 71]) },
			{ path: "data.txt", mediaType: "text/plain", data: Buffer.from([0xff]) },
			{ path: "large.png", mediaType: "image/png", data: Buffer.alloc(STATIC_HTML_LIMITS.assetBytes + 1) },
			{
				path: "wide.png",
				mediaType: "image/png",
				data: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAEAAAABAACAYAAADyoyQX", "base64"),
			},
			{ path: "photo.jpg", mediaType: "image/jpeg", data: Buffer.alloc(8) },
		]);
		const sockets = listeners();
		const calls: unknown[] = [];
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: (input) => {
				calls.push(structuredClone(input));
				return Promise.resolve(snapshot);
			},
			listen: sockets.listen,
			capability: () => capability,
		});
		snapshot.files[1]!.data.fill(0);
		Object.assign(snapshot.version.files[1]!, { path: "changed.css" });
		const selected = sockets.request(0, preview.url, { target: `/p/${capability}/viewer?file=1` });
		const content = sockets.request(0, sourceFragmentUrl(preview.url), {
			target: `/p/${capability}/source?file=1`,
		});
		expect(calls).toStrictEqual([{ ref: snapshot.version.ref, limitBytes: 16 * 1024 * 1024 }]);
		expect(selected.status).toBe(200);
		expect(selected.body).toContain('aria-label="Published files"');
		expect(selected.body).toContain('aria-current="page">styles/theme.css</a>');
		expect(elements(content.body, ["code"]).map((element) => element.text)).toStrictEqual([
			"body > p { color: red; }\r\n",
		]);
		for (const [index, message] of [
			[2, "PNG image · 4 bytes. This image could not be displayed. Ask Pi for a non-interlaced 8-bit RGB or RGBA PNG."],
			[3, "Binary or invalid UTF-8 file. Ask Pi for a UTF-8 text copy."],
			[4, "This PNG exceeds the 2 MiB display limit. Ask Pi for a smaller image."],
			[5, "The PNGs exceed the shared limit of 4,194,304 pixels. Ask Pi for smaller images."],
			[6, "image/jpeg file · 8 bytes. No preview is available for this file type. Ask Pi for a PNG preview."],
		] as const) {
			const shell = sockets.request(0, preview.url, { target: `/p/${capability}/viewer?file=${index}` });
			expect(shell.body).toContain(message);
		}
		for (const target of [
			`/p/${capability}/viewer?file=01`,
			`/p/${capability}/viewer?file=7`,
			`/p/${capability}/viewer?file=1&active=true`,
		]) {
			expect(sockets.request(0, preview.url, { target }).status).toBe(404);
		}
		await preview.close();
	});

	it.each([
		(snapshot: CheckedPublishedSnapshot) => ({ ...snapshot, truncated: true }),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			version: { ...snapshot.version, createdAt: "Invalid timestamp" },
		}),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			version: { ...snapshot.version, ref: { ...snapshot.version.ref, version: 2 } },
		}),
		(snapshot: CheckedPublishedSnapshot) => ({ ...snapshot, files: [] }),
		(snapshot: CheckedPublishedSnapshot) => ({ ...snapshot, files: [...snapshot.files, ...snapshot.files] }),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			files: [{ info: { ...snapshot.files[0]!.info, path: "index.html" }, data: snapshot.files[0]!.data }],
		}),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			files: [{ info: { ...snapshot.files[0]!.info, path: "unexpected.css" }, data: snapshot.files[0]!.data }],
		}),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			files: [{ info: { ...snapshot.files[0]!.info, mediaType: "text/plain" }, data: snapshot.files[0]!.data }],
		}),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			files: [{ info: snapshot.files[0]!.info, data: new Uint8Array(new SharedArrayBuffer(3)) }],
		}),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			files: [{ info: snapshot.files[0]!.info, data: Buffer.from("bad") }],
		}),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			files: [{ info: snapshot.files[0]!.info, data: Buffer.from("longer") }],
		}),
	])("rejects mismatched or incomplete snapshot members before listening: %j", async (change) => {
		const snapshot = publishedPreviewFixture("entry", [{ path: "style.css", mediaType: "text/css", data: "css" }]);
		const calls: unknown[] = [];
		const changed = change({ ...snapshot, files: [snapshot.files[1]!] });
		await expect(
			startInertPreview(snapshot.version.ref, {
				readPublished: () => Promise.resolve({ ...changed, files: [snapshot.files[0]!, ...changed.files] }),
				listen: () => {
					calls.push("listen");
					throw new Error("Unexpected listener");
				},
				capability: () => capability,
			}),
		).rejects.toMatchObject({ name: "InertPreviewError" });
		expect(calls).toStrictEqual([]);
	});

	it.each([
		{ path: "notes.txt", mediaType: "text/plain", bytes: 16 * 1024 * 1024 + 1, sha256: "a".repeat(64) },
		{ path: "notes.txt", mediaType: "text/plain", bytes: -1, sha256: "a".repeat(64) },
		{ path: "notes.txt", mediaType: "text/plain", bytes: 0, sha256: "invalid digest" },
		{ path: "index.html", mediaType: "text/html", bytes: 0, sha256: "a".repeat(64) },
	])("rejects invalid immutable file metadata before listening: %j", async (info) => {
		const snapshot = publishedPreviewFixture("entry");
		const calls: unknown[] = [];
		await expect(
			startInertPreview(snapshot.version.ref, {
				readPublished: (input) => {
					calls.push(structuredClone(input));
					return Promise.resolve({
						...snapshot,
						version: { ...snapshot.version, files: [...snapshot.version.files, info] },
					});
				},
				listen: () => {
					calls.push("listen");
					throw new Error("Unexpected listener");
				},
				capability: () => capability,
			}),
		).rejects.toMatchObject({ name: "InertPreviewError" });
		expect(calls).toStrictEqual([{ ref: snapshot.version.ref, limitBytes: 16 * 1024 * 1024 }]);
	});

	it("reads the exact version once and detaches the target and bytes", async () => {
		const snapshot = publishedPreviewFixture("<script>alert('authored')</script>\r\n& source");
		const originalSource = Buffer.from(snapshot.files[0]!.data).toString("utf8");
		const ref = { ...snapshot.version.ref };
		const expectedRef = structuredClone(ref);
		const calls: unknown[] = [];
		const sockets = listeners();
		const preview = await startInertPreview(ref, {
			readPublished: (input) => {
				calls.push(structuredClone(input));
				return Promise.resolve(snapshot);
			},
			listen: sockets.listen,
			capability: () => capability,
		});
		ref.version = 99;
		snapshot.files[0]?.data.fill(0);
		const shell = sockets.request(0, preview.url);
		const contentUrl = sourceFragmentUrl(preview.url);
		const content = sockets.request(0, contentUrl);
		expect({ calls, ref: preview.ref, execution: preview.execution, contentUrl }).toStrictEqual({
			calls: [{ ref: expectedRef, limitBytes: 16 * 1024 * 1024 }],
			ref: expectedRef,
			execution: { status: "inert", reason: "Exact source and limited source-derived preview; no authored execution." },
			contentUrl: `http://127.0.0.1:41000/p/${capability}/source`,
		});
		expect(elements(content.body, ["code"]).map((element) => element.text)).toStrictEqual([originalSource]);
		expect(elements(shell.body, ["iframe", "img", "svg", "form"])).toStrictEqual([]);
		expect(elements(shell.body, ["code"]).map((element) => element.text)).toStrictEqual([originalSource]);
		await preview.close();
		await preview.close();
		expect({ closed: sockets.closed, status: sockets.request(0, preview.url).status }).toStrictEqual({
			closed: [0],
			status: 404,
		});
	});

	it.each([
		{ mode: "source", options: {}, earlierPanes: [] },
		{ mode: "review with Earlier pins", options: { comments() {} }, earlierPanes: ["2"] },
	])("applies restrictive document policies and non-executable errors in $mode", async ({ options, earlierPanes }) => {
		const published = publishedPreviewFixture("<p>Opening source</p>");
		const version = { ...published.version, ref: { ...published.version.ref, version: 2 } };
		const sockets = listeners();
		const preview = await startInertPreview(version.ref, {
			readPublished: () => Promise.resolve({ ...published, version }),
			listen: sockets.listen,
			capability: () => capability,
			...options,
		});
		const shell = sockets.request(0, preview.url);
		const content = sockets.request(0, sourceFragmentUrl(preview.url));
		const styles = elements(shell.body, ["style"]);
		const scripts = elements(shell.body, ["script"]);
		const details = elements(shell.body, ["details"]);
		const renditionPath = elements(shell.body, ["section"]).find(
			({ attributes }) => attributes["id"] === "rendition-panel",
		)?.attributes["data-url"];
		assert.ok(renditionPath !== undefined);
		assert.match(renditionPath, /^\/p\/[a-f0-9]{64}\/rendition$/u);
		expect({
			styles: styles.length,
			scripts: scripts.map(({ attributes }) => attributes),
			run: elements(shell.body, ["button"]).filter(({ attributes }) => attributes["id"] === "run-artefact"),
			diagnostics: details.filter(({ attributes }) => attributes["id"] === "interactive-diagnostics"),
			earlierPanes: details
				.filter(({ attributes }) => attributes["id"] === "earlier-pins")
				.map(({ attributes }) => attributes["data-version"]),
		}).toStrictEqual({ styles: 1, scripts: [{}], run: [], diagnostics: [], earlierPanes });
		const [script] = scripts;
		assert.ok(script);
		assert.doesNotThrow(() => new Script(script.text));
		const hash = createHash("sha256").update(styles[0]!.text).digest("base64");
		const scriptHash = createHash("sha256").update(script.text).digest("base64");
		expect([shell.headers, content.headers]).toStrictEqual([
			{
				"Cross-Origin-Opener-Policy": "same-origin",
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
				"X-Content-Type-Options": "nosniff",
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy": `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'sha256-${hash}'; connect-src 'self'; frame-src http://127.0.0.1:41000${renditionPath}; base-uri 'none'; form-action 'none'; frame-ancestors 'none';`,
			},
			{
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
				"X-Content-Type-Options": "nosniff",
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy":
					"default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox;",
			},
		]);
		await preview.close();
	});

	it.each([
		{ method: "POST" },
		{ method: "HEAD" },
		{ hosts: ["localhost:41000"] },
		{ hosts: ["127.0.0.1:41000", "evil.example"] },
		{ target: "/" },
		{ target: `/p/${capability}/viewer?active=true` },
		{ target: `/p/${capability}/%76iewer` },
		{ target: `/p/${capability}/../viewer` },
		{ target: `http://127.0.0.1:41000/p/${capability}/viewer` },
		{ target: `/p/${"cd".repeat(32)}/viewer` },
		{ target: `/p/${capability}/index.html` },
	])("rejects non-exact shell requests: %j", async (change) => {
		const snapshot = publishedPreviewFixture("source");
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
		});
		expect(sockets.request(0, preview.url, change)).toStrictEqual({
			status: 404,
			headers: {
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
				"X-Content-Type-Options": "nosniff",
				"Content-Type": "text/plain; charset=utf-8",
				"Content-Security-Policy":
					"default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox;",
			},
			body: "Not found",
		});
		await preview.close();
	});

	it.each([
		(snapshot: CheckedPublishedSnapshot) => ({ ...snapshot, truncated: true }),
		(snapshot: CheckedPublishedSnapshot) => ({ ...snapshot, files: [] }),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			version: { ...snapshot.version, ref: { ...snapshot.version.ref, version: 2 } },
		}),
		(snapshot: CheckedPublishedSnapshot) => ({ ...snapshot, files: [...snapshot.files, ...snapshot.files] }),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			files: [{ info: snapshot.version.files[0]!, data: Buffer.from([0xff]) }],
		}),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			files: [{ info: snapshot.version.files[0]!, data: Buffer.from("sourcf") }],
		}),
	])("rejects unusable checked snapshots before opening sockets", async (change) => {
		const snapshot = publishedPreviewFixture("source");
		const sockets = listeners();
		await expect(
			startInertPreview(snapshot.version.ref, {
				readPublished: () => Promise.resolve(change(snapshot)),
				listen: sockets.listen,
				capability: () => capability,
			}),
		).rejects.toMatchObject({ name: "InertPreviewError" });
		expect(sockets.closed).toStrictEqual([]);
	});

	it.each([Buffer.from([0xff]), Buffer.from([0xc0, 0x80]), Buffer.from([0xe2, 0x82]), Buffer.from("\0")])(
		"reports binary or invalid UTF-8 text with matching published byte evidence: %j",
		async (data) => {
			const snapshot = publishedPreviewFixture(data);
			const sockets = listeners();
			const preview = await startInertPreview(snapshot.version.ref, {
				readPublished: () => Promise.resolve(snapshot),
				listen: sockets.listen,
				capability: () => capability,
			});
			expect(sockets.request(0, preview.url).body).toContain("Binary or invalid UTF-8 file");
			await preview.close();
		},
	);

	it("rejects invalid targets without reading or listening", async () => {
		const calls: string[] = [];
		await expect(
			startInertPreview(
				{ artefactId: "unvalidated", version: 0 },
				{
					readPublished: () => {
						calls.push("read");
						return Promise.resolve(publishedPreviewFixture("source"));
					},
					listen: () => {
						calls.push("listen");
						return Promise.reject(new Error("unexpected listener"));
					},
					capability: () => capability,
				},
			),
		).rejects.toMatchObject({ name: "InertPreviewError" });
		expect(calls).toStrictEqual([]);
	});

	it("preserves the listener startup failure cause", async () => {
		const sockets = listeners();
		const cause = new Error("bind failed");
		const snapshot = publishedPreviewFixture("source");
		await expect(
			startInertPreview(snapshot.version.ref, {
				readPublished: () => Promise.resolve(snapshot),
				listen: () => Promise.reject(cause),
				capability: () => capability,
			}),
		).rejects.toMatchObject({ name: "InertPreviewError", cause });
		expect(sockets.closed).toStrictEqual([]);
	});

	it("retries uncertain listener closure, coalesces each attempt and never recloses a drained listener", async () => {
		const sockets = listeners();
		const snapshot = publishedPreviewFixture("source");
		const cause = new Error("close failed before termination");
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const attempts = [first.promise, second.promise];
		let calls = 0;
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			capability: () => capability,
			listen: async (handler) => {
				const listener = await sockets.listen(handler);
				return {
					...listener,
					close: async () => {
						calls += 1;
						await attempts.shift();
						await listener.close();
					},
				};
			},
		});
		const closing = preview.close();
		expect(preview.close()).toBe(closing);
		const failed = Promise.allSettled([closing]);
		first.reject(cause);
		await expect(closing).rejects.toStrictEqual(new AggregateError([cause], "Failed to close preview listeners"));
		await failed;
		expect({ calls, closed: sockets.closed, status: sockets.request(0, preview.url).status }).toStrictEqual({
			calls: 1,
			closed: [],
			status: 404,
		});
		const retrying = preview.close();
		expect(preview.close()).toBe(retrying);
		second.resolve();
		await retrying;
		const completed = preview.close();
		await completed;
		expect({
			same: completed === retrying,
			calls,
			closed: sockets.closed,
			status: sockets.request(0, preview.url).status,
		}).toStrictEqual({ same: true, calls: 2, closed: [0], status: 404 });
	});

	it("reports one-shot startup cleanup failure without returning a preview handle", async () => {
		const snapshot = publishedPreviewFixture("source");
		const cause = new Error("startup cleanup failed");
		let calls = 0;
		const invalidOrigin = new InertPreviewError("The preview listener must bind an IPv4 loopback port.");
		const cleanup = new AggregateError([cause], "Failed to close preview listeners");
		await expect(
			startInertPreview(snapshot.version.ref, {
				readPublished: () => Promise.resolve(snapshot),
				capability: () => capability,
				listen: () =>
					Promise.resolve({
						origin: "http://localhost:41000",
						close: () => {
							calls += 1;
							return Promise.reject(cause);
						},
					}),
			}),
		).rejects.toStrictEqual(
			new InertPreviewError("Preview startup and cleanup failed.", {
				cause: new AggregateError([invalidOrigin, cleanup], "Preview startup and cleanup failed"),
			}),
		);
		expect(calls).toBe(1);
	});
});
