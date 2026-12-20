import { describe, expect, it } from "vitest";

import { Diagnostics, RENDER_LIMITS } from "../../src/render/bounds.ts";
import { renderDocument } from "../../src/render/document.ts";
import { renderHtml } from "../../src/render/html.ts";
import { RenderResources } from "../../src/render/resources.ts";
import { RenderError } from "../../src/render/types.ts";
import { elements, htmlElement, resources } from "./fixtures.ts";

describe("renderer admission and bounds", () => {
	it.each([
		{ source: "<br><br>", astNodes: 6 },
		{ source: "<!--a--><!--b-->", astNodes: 6 },
		{ source: "<template></template>", astNodes: 6 },
		{ source: "<div><div>", astDepth: 3 },
		{ source: "<template><template>", astDepth: 5 },
		{ source: "a<br>b<br>", astNodes: 8 },
		{ source: "<table>x</table>", astNodes: 6 },
	])("stops parsing before a later diagnostic when $source exceeds the AST budget", ({ source, ...limits }) => {
		const budget = { ...RENDER_LIMITS, ...limits };
		const diagnostics = new Diagnostics(budget);
		const html = `<!doctype html><body>${source}<p id=a id=b>`;
		expect(() => renderHtml(html, new RenderResources({}), diagnostics, budget)).toThrow(
			new RenderError("limit", "Document AST exceeds the node or depth limit"),
		);
		expect(diagnostics.items).toStrictEqual([]);
	});

	it.each([
		{
			description: "adjacent text and whitespace",
			body: "a ".repeat(RENDER_LIMITS.astNodes),
			astNodes: 6,
			astDepth: 3,
		},
		{ description: "reparented formatting elements", body: "<b><div></b>", astNodes: 8, astDepth: 4 },
	])("accepts $description at the AST limit", async ({ body, astNodes, astDepth }) => {
		const source = `<!doctype html><body>${body}`;
		await expect(
			renderDocument({ format: "html", title: "", source, resources, limits: { astNodes, astDepth } }),
		).resolves.toStrictEqual({ html: source, requiredResources: [], diagnostics: [], omittedDiagnostics: 0 });
	});

	it.each([
		{
			format: "html",
			source: "x".repeat(RENDER_LIMITS.sourceBytes + 1),
			message: `Document source exceeds ${RENDER_LIMITS.sourceBytes} bytes`,
		},
		{
			format: "html",
			source: new Uint8Array(RENDER_LIMITS.sourceBytes + 1),
			message: "Document source exceeds the byte limit",
		},
		{
			format: "html",
			source: ` ${"<div>".repeat(RENDER_LIMITS.astDepth)}x${"</div>".repeat(RENDER_LIMITS.astDepth)}`,
			message: "Document AST exceeds the node or depth limit",
		},
		{
			format: "html",
			source: "<i></i>".repeat(RENDER_LIMITS.astNodes),
			message: "Document AST exceeds the node or depth limit",
		},
	] as const)("rejects oversized input or AST $format, case %#", async ({ format, source, message }) => {
		await expect(renderDocument({ format, source, title: "", resources })).rejects.toStrictEqual(
			new RenderError("limit", message),
		);
	});

	it.each(["div", "span"])("rejects deeply nested HTML %s", async (tag) => {
		const source = `${`<${tag}>`.repeat(3000)}x${`</${tag}>`.repeat(3000)}`;
		await expect(renderDocument({ format: "html", source, title: "", resources })).rejects.toStrictEqual(
			new RenderError("limit", "Document AST exceeds the node or depth limit"),
		);
	});

	it("counts UTF-8 bytes rather than characters", async () => {
		await expect(
			renderDocument({ format: "html", source: "é".repeat(RENDER_LIMITS.sourceBytes / 2 + 1), title: "", resources }),
		).rejects.toStrictEqual(new RenderError("limit", `Document source exceeds ${RENDER_LIMITS.sourceBytes} bytes`));
	});

	it("accepts bounded source at the byte limit without modifying the bytes", async () => {
		const source = new TextEncoder().encode(" ".repeat(RENDER_LIMITS.sourceBytes));
		const original = new Uint8Array(source);
		const result = await renderDocument({ format: "html", source, title: "", resources });
		expect({
			bytes: source,
			resources: result.requiredResources,
			diagnostics: result.diagnostics,
			omitted: result.omittedDiagnostics,
		}).toStrictEqual({
			bytes: original,
			resources: [],
			diagnostics: [{ code: "html-parse", message: "missing-doctype", line: 1, column: RENDER_LIMITS.sourceBytes + 1 }],
			omitted: 0,
		});
	});

	it("bounds title bytes", async () => {
		await expect(
			renderDocument({
				format: "html",
				source: "",
				title: "é".repeat(RENDER_LIMITS.titleBytes / 2 + 1),
				resources,
			}),
		).rejects.toStrictEqual(new RenderError("limit", `Document title exceeds ${RENDER_LIMITS.titleBytes} bytes`));
	});

	it("caps HTML parser diagnostics and reports the omitted count", async () => {
		const source = `<!doctype html>\n${"<p id=a id=b>x</p>\n".repeat(60)}`;
		const result = await renderDocument({ format: "html", source, title: "", resources });
		expect({
			nodes: elements(result.html, ["p"]),
			diagnostics: result.diagnostics,
			omitted: result.omittedDiagnostics,
			resources: result.requiredResources,
		}).toStrictEqual({
			nodes: Array.from({ length: 60 }, () => htmlElement("p", { id: "a" }, "x")),
			diagnostics: Array.from({ length: 50 }, (_, index) => ({
				code: "html-parse",
				message: "duplicate-attribute",
				line: index + 2,
				column: 11,
			})),
			omitted: 10,
			resources: [],
		});
	});

	it.each([
		{ source: '<script data-artefact-library="mermaid"></script>', missing: "mermaid" },
		{ source: '<link data-artefact-library="katexCss">', missing: "katexCss" },
		{ source: '<link data-artefact-library="highlightLightCss">', missing: "highlightLightCss" },
	])("rejects missing requested HTML resource $missing without a CDN fallback", async ({ source, missing }) => {
		await expect(renderDocument({ format: "html", source, title: "", resources: {} })).rejects.toStrictEqual(
			new RenderError("missing-resource", `Renderer resource is unavailable: ${missing}`),
		);
	});

	it.each([
		{ scheme: "javascript", path: "bad()" },
		{ scheme: "data", path: "text/javascript,bad()" },
		{ scheme: "file", path: "///tmp/script.js" },
	])("rejects an executable or filesystem resource URL: %s", async ({ scheme, path }) => {
		const url = `${scheme}:${path}`;
		await expect(
			renderDocument({
				format: "html",
				source: '<script data-artefact-library="d3"></script>',
				title: "",
				resources: { d3: url },
			}),
		).rejects.toStrictEqual(new RenderError("invalid-input", "Invalid renderer resource URL: d3"));
	});

	it("bounds resource URL length before parsing it", async () => {
		await expect(
			renderDocument({
				format: "html",
				title: "",
				source: '<script data-artefact-library="d3"></script>',
				resources: { d3: `/${"a".repeat(4096)}` },
			}),
		).rejects.toStrictEqual(new RenderError("invalid-input", "Invalid renderer resource URL: d3"));
	});

	it("does not start a cancelled render", async () => {
		const error = new Error("Render cancelled");
		await expect(
			renderDocument(
				{ format: "html", source: "<!doctype html><h1>X</h1>", title: "", resources },
				AbortSignal.abort(error),
			),
		).rejects.toBe(error);
	});

	it("checks cancellation after the asynchronous completion boundary", async () => {
		const controller = new AbortController();
		const error = new Error("Render cancelled");
		const rendering = renderDocument(
			{ format: "html", source: "<!doctype html><h1>X</h1>", title: "", resources },
			controller.signal,
		);
		controller.abort(error);
		await expect(rendering).rejects.toBe(error);
	});
});
