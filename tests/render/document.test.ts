import { describe, expect, it } from "vitest";

import { renderDocument } from "../../src/render/document.ts";
import { RenderError } from "../../src/render/types.ts";
import { elements, htmlElement, resources } from "./fixtures.ts";

describe("document rendering", () => {
	it("renders HTML without changing its source and returns explicit metadata", async () => {
		const source = "<!doctype html><title>A &lt; B &amp; C</title><h1>Hello</h1><p>A &amp; B.</p>";
		const input = { format: "html", source, title: "A < B & C", resources } as const;
		const result = await renderDocument(input);
		expect(result).toStrictEqual({
			html: source,
			requiredResources: [],
			diagnostics: [],
			omittedDiagnostics: 0,
		});
		expect(input).toStrictEqual({ format: "html", source, title: "A < B & C", resources });
		await expect(renderDocument(input)).resolves.toStrictEqual(result);
	});

	it("preserves explicit HTML execution and SVG semantics without granting authority", async () => {
		const source =
			'<!doctype html><title>Authored</title><svg viewBox="0 0 10 10"><foreignObject><p onclick="run()">Hi</p></foreignObject><script>run()</script></svg>';
		const result = await renderDocument({ format: "html", source, title: "Unused", resources });
		expect(result).toStrictEqual({
			html: source,
			requiredResources: [],
			diagnostics: [],
			omittedDiagnostics: 0,
		});
	});

	it("rewrites only explicit HTML resource markers through the parser", async () => {
		const result = await renderDocument({
			format: "html",
			title: "",
			resources,
			source:
				'<!doctype html><script src="https://cdn.invalid/d3" integrity="old" data-artefact-library="d3"></script>',
		});
		expect(result).toStrictEqual({
			html: '<!doctype html><script data-artefact-library="d3" src="/libraries/d3.js"></script>',
			requiredResources: [{ name: "d3", url: "/libraries/d3.js", kind: "script" }],
			diagnostics: [],
			omittedDiagnostics: 0,
		});
	});

	it.each(["<script data-artefact-library=unknown></script>", "<script data-artefact-library=mermaid></script>"])(
		"rejects unavailable resources: %s",
		async (source) => {
			await expect(renderDocument({ format: "html", source, title: "", resources: {} })).rejects.toThrow(RenderError);
		},
	);

	it.each([new Uint8Array([0xc0, 0xaf]), new Uint8Array([0xe2, 0x82])])("rejects malformed UTF-8", async (source) => {
		await expect(renderDocument({ format: "html", source, title: "", resources })).rejects.toThrow(RenderError);
	});

	it("keeps document links distinct from trusted resources", async () => {
		const result = await renderDocument({
			format: "html",
			source: '<!doctype html><a href="https://example.test/?a=1&amp;b=2" title="A &amp; B">Text</a>',
			title: "",
			resources,
		});
		expect({
			resources: result.requiredResources,
			links: elements(result.html, ["a"]),
		}).toStrictEqual({
			resources: [],
			links: [htmlElement("a", { href: "https://example.test/?a=1&b=2", title: "A & B" }, "Text")],
		});
	});
});
