import { html, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { describe, expect, it } from "vitest";

import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { renderDocument } from "../../src/render/document.ts";
import { RenderError } from "../../src/render/types.ts";
import { elements, htmlElement, resources } from "./fixtures.ts";
import type { ElementSummary } from "./fixtures.ts";

function svgPaths(source: string): string[] {
	const paths: string[] = [];
	const pending: { node: DefaultTreeAdapterTypes.Node; path: string }[] = [{ node: parse(source), path: "" }];
	while (pending.length > 0) {
		const entry = pending.pop();
		if (entry === undefined) {
			break;
		}
		const path = "tagName" in entry.node ? `${entry.path}/${entry.node.tagName}` : entry.path;
		if ("tagName" in entry.node && entry.node.namespaceURI === html.NS.SVG) {
			paths.push(path);
		}
		if ("childNodes" in entry.node) {
			for (const node of entry.node.childNodes.toReversed()) {
				pending.push({ node, path });
			}
		}
	}
	return paths;
}

function withD3Location(node: ElementSummary): ElementSummary {
	return { ...node, attributes: { ...node.attributes, href: resources.d3 } };
}

function accessorFixture(record: "input" | "resources" | "limits", field: string, throwing: boolean) {
	const resourceRecord: Record<string, unknown> = {};
	const limitRecord: Record<string, unknown> = {};
	const input: Record<string, unknown> = {
		format: "html",
		title: "",
		source: "x",
		resources: resourceRecord,
		limits: limitRecord,
	};
	const records = { input, resources: resourceRecord, limits: limitRecord };
	const values: Readonly<Record<string, unknown>> = {
		format: "html",
		title: "",
		source: "x",
		resources: resourceRecord,
		limits: limitRecord,
		mermaid: "/local/mermaid.js",
		sourceBytes: 100,
	};
	let reads = 0;
	Object.defineProperty(records[record], field, {
		enumerable: true,
		get() {
			reads += 1;
			if (throwing) {
				throw new Error("Accessor must not run");
			}
			return reads === 1 ? values[field] : 42;
		},
	});
	return { input, reads: () => reads };
}

const accessorCases = [
	{ record: "input", field: "format", message: "Invalid document render input" },
	{ record: "input", field: "title", message: "Invalid document render input" },
	{ record: "input", field: "source", message: "Invalid document render input" },
	{ record: "input", field: "resources", message: "Invalid document render input" },
	{ record: "input", field: "limits", message: "Invalid document render input" },
	{ record: "resources", field: "mermaid", message: "Invalid renderer resource map" },
	{ record: "limits", field: "sourceBytes", message: "Invalid renderer limits" },
] as const;

describe("second renderer review regressions", () => {
	it.each(['<script data-artefact-library="d3"/>', '<script data-artefact-library="d3" data-x="a/"/>'])(
		"retains genuinely self-closing SVG token structure: %s",
		async (startTag) => {
			const source = `<!doctype html><svg>${startTag}<circle r="2"/></svg>`;
			const result = await renderDocument({ format: "html", title: "", source, resources });
			expect({
				paths: svgPaths(result.html),
				scripts: elements(result.html, ["script"]),
				circles: elements(result.html, ["circle"]),
			}).toStrictEqual({
				paths: svgPaths(source),
				scripts: elements(source, ["script"]).map((node) => withD3Location(node)),
				circles: elements(source, ["circle"]),
			});
		},
	);

	it.each([
		'<script data-artefact-library="d3" data-x=a/>',
		'<script data-artefact-library="d3" data-x="first" data-x=a/>',
	])("does not mistake an unquoted attribute slash for self-closing SVG syntax: %s", async (startTag) => {
		const source = `<!doctype html><svg>${startTag}<circle r="2"/></script></svg>`;
		const result = await renderDocument({ format: "html", title: "", source, resources });
		expect({
			paths: svgPaths(result.html),
			scripts: elements(result.html, ["script"]),
			circles: elements(result.html, ["circle"]),
		}).toStrictEqual({
			paths: svgPaths(source),
			scripts: elements(source, ["script"]).map((node) => withD3Location(node)),
			circles: elements(source, ["circle"]),
		});
	});

	it("keeps all table-header IDREF relationships connected in authored HTML", async () => {
		const source =
			'<table><tr><th id="name">Name</th><th id="category">Category</th></tr><tr><td headers="name category">Value</td></tr></table>';
		const result = await renderDocument({ format: "html", title: "", source, resources });
		expect(elements(result.html, ["th", "td"])).toStrictEqual([
			htmlElement("th", { id: "name" }, "Name"),
			htmlElement("th", { id: "category" }, "Category"),
			htmlElement("td", { headers: "name category" }, "Value"),
		]);
	});

	it("preserves actual descriptor-inspection failures as typed error causes", async () => {
		const failure = new Error("Descriptor inspection failed");
		const resourceRecord = new Proxy(
			{ mermaid: "/local/mermaid.js" },
			{
				getOwnPropertyDescriptor() {
					throw failure;
				},
			},
		);
		await expect(
			renderDocument({ format: "html", title: "", source: "x", resources: resourceRecord }),
		).rejects.toStrictEqual(
			new RenderError("invalid-input", "Invalid renderer resource map", {
				cause: new Error("Input inspection failed", { cause: failure }),
			}),
		);
	});

	it("normalises domain errors raised during record inspection to renderer input errors", async () => {
		const failure = new InputLimitError("files", 1, 2);
		const resourceRecord = new Proxy(
			{ mermaid: "/local/mermaid.js" },
			{
				getOwnPropertyDescriptor() {
					throw failure;
				},
			},
		);
		await expect(
			renderDocument({ format: "html", title: "", source: "x", resources: resourceRecord }),
		).rejects.toStrictEqual(
			new RenderError("invalid-input", "Invalid renderer resource map", {
				cause: new Error("Input inspection failed", { cause: failure }),
			}),
		);
	});

	it.each(accessorCases)(
		"rejects changing accessor $record.$field without evaluating it",
		async ({ record, field, message }) => {
			const fixture = accessorFixture(record, field, false);
			const expected = new RenderError("invalid-input", message, {
				cause: new Error("Input inspection failed", {
					cause: new InputValidationError("Expected enumerable string-keyed data fields."),
				}),
			});
			await expect(renderDocument(fixture.input)).rejects.toStrictEqual(expected);
			expect(fixture.reads()).toBe(0);
		},
	);

	it.each(accessorCases)(
		"rejects throwing accessor $record.$field without evaluating it",
		async ({ record, field, message }) => {
			const fixture = accessorFixture(record, field, true);
			const expected = new RenderError("invalid-input", message, {
				cause: new Error("Input inspection failed", {
					cause: new InputValidationError("Expected enumerable string-keyed data fields."),
				}),
			});
			await expect(renderDocument(fixture.input)).rejects.toStrictEqual(expected);
			expect(fixture.reads()).toBe(0);
		},
	);
});
