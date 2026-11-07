import { defaultTreeAdapter, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { renderDocument } from "../../src/render/document.ts";
import { RenderError } from "../../src/render/types.ts";
import { elements, htmlElement, resources } from "./fixtures.ts";

function svgChildren(source: string): string[] {
	const pending: DefaultTreeAdapterTypes.Node[] = [parse(source)];
	while (pending.length > 0) {
		const node = pending.pop();
		if (node === undefined) {
			break;
		}
		if (defaultTreeAdapter.isElementNode(node) && node.tagName === "svg") {
			return node.childNodes.filter((child) => defaultTreeAdapter.isElementNode(child)).map((child) => child.tagName);
		}
		if ("childNodes" in node) {
			pending.push(...node.childNodes);
		}
	}
	return [];
}

describe("renderer review regressions", () => {
	it("admits bytes using intrinsic rather than caller-shadowed view metadata", async () => {
		const source = new TextEncoder().encode(" ".repeat(1_048_577));
		Object.defineProperty(source, "byteLength", { value: 0 });
		await expect(renderDocument({ format: "html", title: "", source, resources })).rejects.toStrictEqual(
			new RenderError("limit", "Document source exceeds the byte limit"),
		);
	});

	it("rejects shared bytes even with a shadowed non-shared buffer", async () => {
		const source = new Uint8Array(new SharedArrayBuffer(8));
		Object.defineProperty(source, "buffer", { value: new ArrayBuffer(8) });
		await expect(renderDocument({ format: "html", title: "", source, resources })).rejects.toStrictEqual(
			new RenderError("invalid-input", "Invalid document source bytes", {
				cause: new InputValidationError("Shared byte sources are not snapshots."),
			}),
		);
	});

	it("rejects a forged Uint8Array prototype as typed input failure", async () => {
		const source: unknown = Object.create(Uint8Array.prototype);
		await expect(renderDocument({ format: "html", title: "", source, resources })).rejects.toStrictEqual(
			new RenderError("invalid-input", "Invalid document render input"),
		);
	});

	it("renders a legitimate two-MiB single-text-node document with cooperating per-render limits", async () => {
		const source = `<!doctype html><p>${"x".repeat(2_097_152)}</p>`;
		const result = await renderDocument({
			format: "html",
			title: "",
			source,
			resources,
			limits: { sourceBytes: 3_145_728, outputBytes: 3_145_728 },
		});
		expect(result).toStrictEqual({
			html: source,
			requiredResources: [],
			diagnostics: [],
			omittedDiagnostics: 0,
		});
	});

	it.each(["pre", "textarea", "listing"])("preserves parsed leading newlines in authored %s", async (tag) => {
		const source = `<!doctype html><${tag}>\n\nText</${tag}><script data-artefact-library="d3"></script>`;
		const result = await renderDocument({ format: "html", title: "", source, resources });
		expect(elements(result.html, [tag])).toStrictEqual(elements(source, [tag]));
	});

	it("preserves authored anchor, name and multi-IDREF accessibility relationships in authored HTML", async () => {
		const source =
			'<a href="#section" aria-labelledby="section other" aria-describedby="description">Jump</a><h2 id="section">Title</h2><span id="other">Other</span><p id="description">Description</p><a name="named">Named</a><a href="#named">Jump again</a>';
		const result = await renderDocument({ format: "html", title: "", source, resources });
		expect(elements(result.html, ["a", "h2", "span"])).toStrictEqual([
			htmlElement(
				"a",
				{
					href: "#section",
					"aria-labelledby": "section other",
					"aria-describedby": "description",
				},
				"Jump",
			),
			htmlElement("h2", { id: "section" }, "Title"),
			htmlElement("span", { id: "other" }, "Other"),
			htmlElement("a", { name: "named" }, "Named"),
			htmlElement("a", { href: "#named" }, "Jump again"),
		]);
	});

	it.each([
		'<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">',
		'<!DOCTYPE HTML PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">',
	])("preserves authored compatibility mode: %s", async (doctype) => {
		const source = `${doctype}<p>Text</p><script data-artefact-library="d3"></script>`;
		const result = await renderDocument({ format: "html", title: "", source, resources });
		expect(parse(result.html).mode).toBe(parse(source).mode);
	});

	it("retains self-closing SVG script semantics while rewriting its resource location", async () => {
		const source = '<!doctype html><svg><script data-artefact-library="d3"/><circle r="2"/></svg>';
		const result = await renderDocument({ format: "html", title: "", source, resources });
		expect({ children: svgChildren(result.html), scripts: elements(result.html, ["script"]) }).toStrictEqual({
			children: ["script", "circle"],
			scripts: [
				{
					tag: "script",
					namespace: "http://www.w3.org/2000/svg",
					attributes: { "data-artefact-library": "d3", href: resources.d3 },
					text: "",
				},
			],
		});
	});

	it("copies accepted intrinsic bytes before the asynchronous processing boundary", async () => {
		const source = new TextEncoder().encode("<!doctype html><h1>Original</h1>");
		Object.defineProperty(source, "byteOffset", { value: 123_456 });
		const rendering = renderDocument({ format: "html", title: "", source, resources });
		source.fill(120);
		const result = await rendering;
		expect(elements(result.html, ["h1"])).toStrictEqual([htmlElement("h1", {}, "Original")]);
	});

	it("rejects a detached source as a typed byte-input failure", async () => {
		const buffer = new ArrayBuffer(4);
		const source = new Uint8Array(buffer);
		structuredClone(buffer, { transfer: [buffer] });
		await expect(renderDocument({ format: "html", title: "", source, resources })).rejects.toThrow(RenderError);
	});
});
