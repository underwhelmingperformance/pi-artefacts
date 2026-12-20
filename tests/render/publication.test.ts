import { describe, expect, it } from "vitest";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { renderPublication } from "../../src/render/publication.ts";
import { RenderError } from "../../src/render/types.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

const css =
	"@font-face{src:url(fonts/KaTeX_Main-Regular.woff2),url(fonts/KaTeX_Main-Regular.woff),url(fonts/KaTeX_Main-Regular.ttf)}";
const script = { path: "d3/d3.min.js", content: { kind: "utf8", text: "pinned" } };
const stylesheet = { path: "katex/katex.min.css", content: { kind: "utf8", text: css } };
const libraries = new OwnedFiles([
	script,
	stylesheet,
	{ path: "chartjs/chart.min.js", content: { kind: "utf8", text: "unused" } },
	...["woff2", "woff", "ttf"].map((extension) => ({
		path: `katex/fonts/KaTeX_Main-Regular.${extension}`,
		content: { kind: "utf8", text: extension },
	})),
]);

function publication(source: string, bundle: OwnedFiles = libraries) {
	const snapshot = publishedPreviewFixture(source, [
		{ path: "js/plot+labels@2.js", mediaType: "text/javascript", data: "chart" },
		{ path: "more.htm", mediaType: "text/html", data: "<p>Other document</p>" },
		{ path: "d3/d3.min.js", mediaType: "text/javascript", data: "authored" },
		{ path: "images/£ #%.png", mediaType: "image/png", data: new Uint8Array([0, 255]) },
	]);
	const libraryBundleId = parseCaptureInventory(bundle.inventory).digest;
	return { ...snapshot, version: { ...snapshot.version, libraryBundleId } };
}

describe("interactive publication", () => {
	it("keeps fragment navigation local to the embedded document without changing asset URLs", async () => {
		const source = `<!doctype html><a href='#a&amp;b'>Link</a><area href=&#35;top><img src="plot.svg#axis"><a href="plot.svg#axis">Plot</a>`;
		const result = await renderPublication(publication(source), () => Promise.resolve(libraries));
		expect(result.html).toBe(
			'<!doctype html><a href="about:srcdoc#a&amp;b">Link</a><area href="about:srcdoc#top"><img src="plot.svg#axis"><a href="plot.svg#axis">Plot</a>',
		);
	});

	it("resolves declared libraries and their local fonts relative to the version entry", async () => {
		const snapshot = publication('<link data-artefact-library="katexCss"><script data-artefact-library="d3"></script>');
		const { lookup, ...result } = await renderPublication(snapshot, () => Promise.resolve(libraries));
		expect(result).toStrictEqual({
			html: '<link data-artefact-library="katexCss" href="../libraries/katex/katex.min.css" rel="stylesheet"><script data-artefact-library="d3" src="../libraries/d3/d3.min.js"></script>',
			requiredResources: [
				{ name: "katexCss", url: "../libraries/katex/katex.min.css", kind: "stylesheet" },
				{ name: "d3", url: "../libraries/d3/d3.min.js", kind: "script" },
			],
			diagnostics: [{ code: "html-parse", message: "missing-doctype", line: 1, column: 1 }],
			omittedDiagnostics: 0,
		});
		const encoder = new TextEncoder();
		expect([
			lookup("libraries/katex/katex.min.css"),
			lookup("libraries/katex/fonts/KaTeX_Main-Regular.woff2"),
			lookup("libraries/katex/fonts/KaTeX_Main-Regular.woff"),
			lookup("libraries/katex/fonts/KaTeX_Main-Regular.ttf"),
			lookup("libraries/d3/d3.min.js"),
			lookup("files/d3/d3.min.js"),
		]).toStrictEqual([
			{ mediaType: "text/css", data: encoder.encode(css) },
			{ mediaType: "font/woff2", data: encoder.encode("woff2") },
			{ mediaType: "font/woff", data: encoder.encode("woff") },
			{ mediaType: "font/ttf", data: encoder.encode("ttf") },
			{ mediaType: "text/javascript", data: encoder.encode("pinned") },
			{ mediaType: "text/javascript", data: encoder.encode("authored") },
		]);
	});

	it.each(["plot+labels@2.js", "plot%2Blabels%402.js", "plot+labels%402.js"])(
		"resolves browser punctuation in %s",
		async (suffix) => {
			const { lookup } = await renderPublication(publication("<!doctype html>"), () => Promise.resolve(libraries));
			expect(lookup(`files/js/${suffix}`)).toStrictEqual({
				mediaType: "text/javascript",
				data: new TextEncoder().encode("chart"),
			});
		},
	);

	it("parses the entry after its UTF-8 byte order mark", async () => {
		const source = "\uFEFF<!doctype html><title>Chart</title><p>Plot</p>";
		const { diagnostics, omittedDiagnostics } = await renderPublication(publication(source), () =>
			Promise.resolve(libraries),
		);
		expect({ diagnostics, omittedDiagnostics }).toStrictEqual({ diagnostics: [], omittedDiagnostics: 0 });
	});

	it("detaches authored assets before yielding and returns independent bytes on each lookup", async () => {
		const snapshot = publication('<img src="images/%C2%A3%20%23%25.png">');
		const pending = renderPublication(snapshot, () => Promise.resolve(libraries));
		for (const file of snapshot.files) {
			file.data.fill(42);
		}
		const { lookup } = await pending;
		const path = "files/images/%C2%A3%20%23%25.png";
		lookup(path)?.data.fill(7);
		expect(lookup(path)).toStrictEqual({ mediaType: "image/png", data: new Uint8Array([0, 255]) });
	});

	it.each([
		"files/index.html",
		"files/more.htm",
		"files/images/£ #%.png",
		"files/images%2F%C2%A3%20%23%25.png",
		"files/d3/../d3/d3.min.js",
		"files/d3/d3.min.js?other",
		"files/d3/%643.min.js",
		"libraries/chartjs/chart.min.js",
		"libraries/katex/fonts/KaTeX_Main-Regular.woff2",
	])("excludes %s from the exact resource set", async (path) => {
		const { lookup } = await renderPublication(publication("<!doctype html>"), () => Promise.resolve(libraries));
		expect(lookup(path)).toBeUndefined();
	});

	it("refuses a different bundle with the same entry point", async () => {
		const snapshot = publication('<script data-artefact-library="d3"></script>');
		const other = new OwnedFiles([{ path: script.path, content: { kind: "utf8", text: "other" } }]);
		await expect(renderPublication(snapshot, () => Promise.resolve(other))).rejects.toThrow(RenderError);
	});

	it.each([
		['<script data-artefact-library="d3"></script>', new OwnedFiles([stylesheet])],
		['<link data-artefact-library="katexCss">', new OwnedFiles([stylesheet])],
	] as const)("refuses incomplete library resources for %s", async (source, bundle) => {
		await expect(renderPublication(publication(source, bundle), () => Promise.resolve(bundle))).rejects.toThrow(
			RenderError,
		);
	});

	it("refuses partial reads even when the entry is present", async () => {
		const snapshot = publication("<!doctype html>");
		await expect(
			renderPublication({ ...snapshot, files: snapshot.files.slice(0, 1) }, () => Promise.resolve(libraries)),
		).rejects.toThrow(RenderError);
	});
});
