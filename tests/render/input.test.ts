import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { renderDocument } from "../../src/render/document.ts";
import { RenderError } from "../../src/render/types.ts";
import { elements, htmlElement, resources } from "./fixtures.ts";

const nullValue: unknown = JSON.parse("null");

describe("render input validation", () => {
	it.each(["markdown", "md", "svg"])("rejects %s render requests without conversion", async (format) => {
		await expect(renderDocument({ format, title: "", source: "# Not HTML", resources: {} })).rejects.toStrictEqual(
			new RenderError("invalid-input", "Invalid document render input"),
		);
	});

	it.each([
		undefined,
		nullValue,
		false,
		42,
		"# Text",
		{},
		{ format: "svg", title: "", source: "", resources },
		{ format: "html", title: 1, source: "", resources },
		{ format: "html", title: "", source: [1, 2], resources },
		{ format: "html", title: "", source: "" },
	])("validates untrusted input before rendering, case %#", async (input) => {
		await expect(renderDocument(input)).rejects.toStrictEqual(
			new RenderError("invalid-input", "Invalid document render input"),
		);
	});

	it("rejects resource arrays through descriptor-based record validation", async () => {
		const expected = new RenderError("invalid-input", "Invalid renderer resource map", {
			cause: new Error("Input inspection failed", {
				cause: new InputValidationError("Expected a plain record."),
			}),
		});
		await expect(renderDocument({ format: "html", title: "", source: "", resources: [] })).rejects.toStrictEqual(
			expected,
		);
	});

	it.each([{ unknown: "/local.js" }, { mermaid: 123 }, { d3: undefined }])(
		"rejects invalid resource maps, case %#",
		async (resourceMap) => {
			await expect(
				renderDocument({ format: "html", title: "", source: "", resources: resourceMap }),
			).rejects.toStrictEqual(new RenderError("invalid-input", "Invalid renderer resource map"));
		},
	);

	it("rejects shared source buffers", async () => {
		const source = new Uint8Array(new SharedArrayBuffer(8));
		await expect(renderDocument({ format: "html", title: "", source, resources })).rejects.toStrictEqual(
			new RenderError("invalid-input", "Invalid document source bytes", {
				cause: new InputValidationError("Shared byte sources are not snapshots."),
			}),
		);
	});

	it("decodes valid UTF-8 source without changing multibyte text or its supplied bytes", async () => {
		const source = new TextEncoder().encode("<!doctype html><title>café 雨 🙂</title><h1>café 雨 🙂</h1>");
		const original = new Uint8Array(source);
		const result = await renderDocument({ format: "html", title: "café 雨 🙂", source, resources });
		expect({
			bytes: source,
			nodes: elements(result.html, ["h1", "title"]),
			resources: result.requiredResources,
			diagnostics: result.diagnostics,
			omitted: result.omittedDiagnostics,
		}).toStrictEqual({
			bytes: original,
			nodes: [htmlElement("title", {}, "café 雨 🙂"), htmlElement("h1", {}, "café 雨 🙂")],
			resources: [],
			diagnostics: [],
			omitted: 0,
		});
	});

	it("preserves authored titles and escapes rewritten stylesheet locations", async () => {
		const title = '</title><script>bad()</script>&"';
		const url = '/k.css?title=" onload="bad()&x=<script>';
		const result = await renderDocument({
			format: "html",
			title,
			source:
				'<!doctype html><title>&lt;/title&gt;&lt;script&gt;bad()&lt;/script&gt;&amp;"</title><link data-artefact-library="katexCss">',
			resources: { katexCss: url },
		});
		expect({
			nodes: elements(result.html, ["title", "link", "script"]),
			resources: result.requiredResources,
			diagnostics: result.diagnostics,
		}).toStrictEqual({
			nodes: [
				htmlElement("title", {}, title),
				htmlElement("link", { "data-artefact-library": "katexCss", rel: "stylesheet", href: url }, ""),
			],
			resources: [{ name: "katexCss", url, kind: "stylesheet" }],
			diagnostics: [],
		});
	});
});
