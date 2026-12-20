import { describe, expect, it } from "vitest";

import { transformInteractiveHtml } from "../../src/export/interactive-html.ts";
import { renderPublication } from "../../src/render/publication.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

const base = "http://127.0.0.1:1024/publication/";
const noLibraries = () => Promise.reject(new Error("Unexpected library read"));

describe("standalone interactive HTML", () => {
	it.each([
		'<script src="missing.js"></script>',
		'<script type="module">import "./missing.mjs"</script>',
		'<script type="module">import "https://example.invalid/script.js"</script>',
		'<script type="module">export * from "../libraries/pi-data.js"</script>',
		'<img src="https://example.invalid/image.png">',
		'<link rel="stylesheet" href="missing.css">',
		'<script src="../libraries/pi-data.js"></script>',
		'<img srcset="missing.png 2x">',
		'<input type="image" src="missing.png">',
		'<video poster="missing.png"></video>',
		'<link rel="icon" href="missing.png">',
		'<link rel="preload" as="image" href="missing.png">',
		'<link rel="preload" as="style" href="missing.css">',
		'<link rel="preload" as="font" href="missing.woff2">',
		'<link rel="preload" as="script" href="../libraries/pi-data.js">',
		'<link rel="modulepreload" href="../libraries/pi-data.js">',
		'<link rel="preload" as="fetch" href="missing.json">',
		'<link rel="preload" as="image" imagesrcset="missing.png 2x">',
		'<body background="missing.png">',
		'<svg><filter><feImage href="missing.png"/></filter></svg>',
	])("reports an unavailable resource for %s", async (source) => {
		const publication = await renderPublication(publishedPreviewFixture(source), noLibraries);
		expect(() => transformInteractiveHtml(publication, base)).toThrow(
			expect.objectContaining({ name: "RenderError", reason: "missing-resource" }),
		);
	});

	it.each([
		'<script type="module" src="data:text/javascript,import%20%22missing%22"></script>',
		'<link rel="preload stylesheet" as="fetch" href="theme.css">',
		'<link rel="modulepreload preload" as="style" href="calc.js">',
		'<link rel="modulepreload" as="fetch" href="calc.js">',
	])("rejects inconsistent or unsupported resource declarations in %s", async (source) => {
		const snapshot = publishedPreviewFixture(source, [
			{ path: "theme.css", mediaType: "text/css", data: "h1{}" },
			{ path: "calc.js", mediaType: "text/javascript", data: "export default 42;" },
		]);
		const publication = await renderPublication(snapshot, noLibraries);
		expect(() => transformInteractiveHtml(publication, base)).toThrow(
			expect.objectContaining({ name: "RenderError", reason: "missing-resource" }),
		);
	});

	it.each([
		'<script src="/files/calc.js"></script>',
		'<script src="https://export.invalid/files/calc.js"></script>',
		'<script src="../../files/calc.js"></script>',
		'<script src="calc.js?"></script>',
		'<script type="module">import "../../files/calc.js";</script>',
		'<script type="module">import "./calc.js?";</script>',
		'<script type="module" src="js/start.js"></script>',
	])("does not substitute a published file for an unavailable URL in %s", async (source) => {
		const snapshot = publishedPreviewFixture(source, [
			{ path: "calc.js", mediaType: "text/javascript", data: "export default 42;" },
			{ path: "js/start.js", mediaType: "text/javascript", data: 'import "../../../files/calc.js";' },
		]);
		const publication = await renderPublication(snapshot, noLibraries);
		expect(() => transformInteractiveHtml(publication, base)).toThrow(
			expect.objectContaining({ name: "RenderError", reason: "missing-resource" }),
		);
	});

	it.each([
		{
			kind: "an authored import map",
			source:
				'<script type="importmap">{"imports":{"./calc.js":"./fixed.js"}}</script><script type="module">import "./calc.js";</script>',
		},
		{ kind: "an inline SVG module", source: '<svg><script type="module">import "./calc.js";</script></svg>' },
		{ kind: "an external SVG module", source: '<svg><script type="module" href="calc.js"/></svg>' },
	])("rejects $kind before rewriting imports", async ({ source }) => {
		const snapshot = publishedPreviewFixture(source, [
			{ path: "calc.js", mediaType: "text/javascript", data: "export default 0;" },
			{ path: "fixed.js", mediaType: "text/javascript", data: "export default 42;" },
		]);
		const publication = await renderPublication(snapshot, noLibraries);
		expect(() => transformInteractiveHtml(publication, base)).toThrow(
			expect.objectContaining({ name: "RenderError", reason: "transform" }),
		);
	});

	it("refuses to rewrite a module whose integrity depends on its original bytes", async () => {
		const snapshot = publishedPreviewFixture(
			'<script type="module" integrity="sha256-yadUG5jpd7v2xNhRzPf1bJC/55YzlJw+4xmF8O1krBM=" src="main.js"></script>',
			[{ path: "main.js", mediaType: "text/javascript", data: "export default 42;" }],
		);
		const publication = await renderPublication(snapshot, noLibraries);
		expect(() => transformInteractiveHtml(publication, base)).toThrow(
			expect.objectContaining({ name: "RenderError", reason: "transform" }),
		);
	});

	it("rejects a transitive module import with the wrong media type", async () => {
		const snapshot = publishedPreviewFixture('<script type="module" src="main.js"></script>', [
			{ path: "main.js", mediaType: "text/javascript", data: 'import "./notes.txt";' },
			{ path: "notes.txt", mediaType: "text/plain", data: "Some text" },
		]);
		const publication = await renderPublication(snapshot, noLibraries);
		expect(() => transformInteractiveHtml(publication, base)).toThrow(
			expect.objectContaining({ name: "RenderError", reason: "missing-resource" }),
		);
	});

	it("counts all distinct module URLs against the expanded document limit", async () => {
		const imports = Array.from({ length: 49 }, (_, index) => `import "./chart.js#${index}";`).join("\n");
		const snapshot = publishedPreviewFixture(`<script type="module">${imports}</script>`, [
			{ path: "chart.js", mediaType: "text/javascript", data: " ".repeat(1024 * 1024) },
		]);
		const publication = await renderPublication(snapshot, noLibraries);
		expect(() => transformInteractiveHtml(publication, base)).toThrow(
			expect.objectContaining({ name: "RenderError", reason: "limit" }),
		);
	});

	it("keeps an SVG filter reference to an element in the same document", async () => {
		const snapshot = publishedPreviewFixture('<svg><rect id="box"/><filter><feImage href="#box"/></filter></svg>');
		const publication = await renderPublication(snapshot, noLibraries);
		expect(() => transformInteractiveHtml(publication, base)).not.toThrow();
	});

	it("rejects a non-script companion file referenced as a script", async () => {
		const snapshot = publishedPreviewFixture('<script src="notes.txt"></script>', [
			{ path: "notes.txt", mediaType: "text/plain", data: "A note" },
		]);
		const publication = await renderPublication(snapshot, noLibraries);
		expect(() => transformInteractiveHtml(publication, base)).toThrow(
			expect.objectContaining({ name: "RenderError", reason: "missing-resource" }),
		);
	});

	it.each([
		{ condition: "an image appears repeatedly", count: 128, fragment: "" },
		{ condition: "escaped fragments push the output over 64 MiB", count: 48, fragment: `#${"&".repeat(1024)}` },
	])("bounds the expanded document when $condition", async ({ count, fragment }) => {
		const snapshot = publishedPreviewFixture(`<img src="logo.png${fragment}">`.repeat(count), [
			{ path: "logo.png", mediaType: "image/png", data: new Uint8Array(1024 * 1024 - 2048) },
		]);
		const publication = await renderPublication(snapshot, noLibraries);
		expect(() => transformInteractiveHtml(publication, base)).toThrow(
			expect.objectContaining({ name: "RenderError", reason: "limit" }),
		);
	});
});
