import { describe, expect, it } from "vitest";

import { renderDocument } from "../../src/render/document.ts";
import { RenderError } from "../../src/render/types.ts";
import { elements, htmlElement, resources } from "./fixtures.ts";

const svgNamespace = "http://www.w3.org/2000/svg";

describe("parser-backed HTML and SVG transformation", () => {
	it("uses HTML tree construction for foster parenting and implied table elements", async () => {
		const result = await renderDocument({
			format: "html",
			title: "",
			resources,
			source: "<!doctype html><table>before<tr><td>A<td>B</table>after",
		});
		expect(result).toStrictEqual({
			html: "<!doctype html><table>before<tr><td>A<td>B</table>after",
			requiredResources: [],
			diagnostics: [],
			omittedDiagnostics: 0,
		});
	});

	it("does not interpret resource markers in text, comments or script strings", async () => {
		const source =
			'<!doctype html><!-- <script data-artefact-library=unknown> --><textarea><script data-artefact-library=unknown></textarea><script>const text = "<script data-artefact-library=unknown>";</script>';
		const result = await renderDocument({ format: "html", title: "", resources: {}, source });
		expect({
			nodes: elements(result.html, ["textarea", "script"]),
			resources: result.requiredResources,
			diagnostics: result.diagnostics,
		}).toStrictEqual({
			nodes: [
				htmlElement("textarea", {}, "<script data-artefact-library=unknown>"),
				htmlElement("script", {}, 'const text = "<script data-artefact-library=unknown>";'),
			],
			resources: [],
			diagnostics: [],
		});
	});

	it("rewrites marker resources inside inert templates without activating them", async () => {
		const result = await renderDocument({
			format: "html",
			title: "",
			resources,
			source: '<!doctype html><template><script data-artefact-library="chartjs"></script></template>',
		});
		expect({
			scripts: elements(result.html, ["script"]),
			resources: result.requiredResources,
			diagnostics: result.diagnostics,
		}).toStrictEqual({
			scripts: [htmlElement("script", { "data-artefact-library": "chartjs", src: resources.chartjs }, "")],
			resources: [{ name: "chartjs", url: resources.chartjs, kind: "script" }],
			diagnostics: [],
		});
	});

	it("preserves SVG namespaces, case and authored handlers, replacing SVG script locations", async () => {
		const result = await renderDocument({
			format: "html",
			title: "",
			resources,
			source:
				'<!doctype html><svg viewBox="0 0 10 10"><script xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="remote.js" data-artefact-library="d3"></script><use xlink:href="#shape"/><foreignObject><p onclick="bad()">Hello</p></foreignObject></svg>',
		});
		expect({
			nodes: elements(result.html, ["svg", "script", "use", "foreignObject", "p"]),
			resources: result.requiredResources,
			diagnostics: result.diagnostics,
		}).toStrictEqual({
			nodes: [
				{ tag: "svg", namespace: svgNamespace, attributes: { viewBox: "0 0 10 10" }, text: "Hello" },
				{
					tag: "script",
					namespace: svgNamespace,
					attributes: {
						"xmlns:xlink": "http://www.w3.org/1999/xlink",
						"data-artefact-library": "d3",
						href: resources.d3,
					},
					text: "",
				},
				{ tag: "use", namespace: svgNamespace, attributes: { "xlink:href": "#shape" }, text: "" },
				{ tag: "foreignObject", namespace: svgNamespace, attributes: {}, text: "Hello" },
				htmlElement("p", { onclick: "bad()" }, "Hello"),
			],
			resources: [{ name: "d3", url: resources.d3, kind: "script" }],
			diagnostics: [],
		});
	});

	it("escapes injected resource URLs as attributes without injecting handlers or nodes", async () => {
		const url = '/local.js?title=" onload="bad()&x=<script>';
		const result = await renderDocument({
			format: "html",
			title: "",
			resources: { d3: url },
			source: '<!doctype html><script data-artefact-library="d3"></script>',
		});
		expect({
			scripts: elements(result.html, ["script"]),
			resources: result.requiredResources,
			diagnostics: result.diagnostics,
		}).toStrictEqual({
			scripts: [htmlElement("script", { "data-artefact-library": "d3", src: url }, "")],
			resources: [{ name: "d3", url, kind: "script" }],
			diagnostics: [],
		});
	});

	it("rewrites stylesheet markers while retaining authored media and CSS", async () => {
		const result = await renderDocument({
			format: "html",
			title: "",
			resources,
			source:
				'<!doctype html><link data-artefact-library="katexCss" rel="preload" href="remote.css" media="print"><style>p { color: red; }</style>',
		});
		expect({
			nodes: elements(result.html, ["link", "style"]),
			resources: result.requiredResources,
			diagnostics: result.diagnostics,
		}).toStrictEqual({
			nodes: [
				htmlElement(
					"link",
					{ "data-artefact-library": "katexCss", href: resources.katexCss, rel: "stylesheet", media: "print" },
					"",
				),
				htmlElement("style", {}, "p { color: red; }"),
			],
			resources: [{ name: "katexCss", url: resources.katexCss, kind: "stylesheet" }],
			diagnostics: [],
		});
	});

	it.each([
		{ source: '<div data-artefact-library="d3"></div>', resource: "d3" },
		{ source: '<link data-artefact-library="mermaid">', resource: "mermaid" },
		{ source: '<script data-artefact-library="katexCss"></script>', resource: "katexCss" },
	])("rejects misplaced resource markers: $resource", async ({ source, resource }) => {
		await expect(renderDocument({ format: "html", title: "", resources, source })).rejects.toStrictEqual(
			new RenderError("resource-placement", `Invalid element for renderer resource: ${resource}`),
		);
	});

	it.each(["mermaid", "chartjs", "d3", "highlight", "katex"] as const)(
		"selects the injected %s script without adding authorisation",
		async (name) => {
			const source = `<!doctype html><script data-artefact-library="${name}"></script><script data-artefact-library="${name}"></script>`;
			const result = await renderDocument({ format: "html", title: "", resources, source });
			expect({
				nodes: elements(result.html, ["script"]),
				resources: result.requiredResources,
				diagnostics: result.diagnostics,
			}).toStrictEqual({
				nodes: Array.from({ length: 2 }, () =>
					htmlElement("script", { "data-artefact-library": name, src: resources[name] }, ""),
				),
				resources: [{ name, url: resources[name], kind: "script" }],
				diagnostics: [],
			});
		},
	);

	it.each(["highlightLightCss", "highlightDarkCss", "katexCss"] as const)(
		"selects the injected %s stylesheet",
		async (name) => {
			const result = await renderDocument({
				format: "html",
				title: "",
				resources,
				source: `<!doctype html><link data-artefact-library="${name}">`,
			});
			expect({
				nodes: elements(result.html, ["link"]),
				resources: result.requiredResources,
				diagnostics: result.diagnostics,
			}).toStrictEqual({
				nodes: [htmlElement("link", { "data-artefact-library": name, href: resources[name], rel: "stylesheet" }, "")],
				resources: [{ name, url: resources[name], kind: "stylesheet" }],
				diagnostics: [],
			});
		},
	);

	it("reports recoverable parser diagnostics explicitly", async () => {
		const result = await renderDocument({ format: "html", title: "", resources, source: "<p id=a id=b>Text" });
		expect(result).toStrictEqual({
			html: "<p id=a id=b>Text",
			requiredResources: [],
			diagnostics: [
				{ code: "html-parse", message: "duplicate-attribute", line: 1, column: 11 },
				{ code: "html-parse", message: "missing-doctype", line: 1, column: 1 },
			],
			omittedDiagnostics: 0,
		});
	});
});
