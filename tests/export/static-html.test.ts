import { createHash } from "node:crypto";

import { defaultTreeAdapter, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { ReadSnapshot } from "../../src/api/types.ts";
import { StaticHtmlError, transformReviewRendition, transformStaticHtml } from "../../src/export/static-html.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
	"base64",
);

function snapshot(source: string, assets: ReadonlyDeep<Record<string, Uint8Array>> = {}): ReadSnapshot {
	const id = parseIdentifier("artefact", "artefact_12345678-1234-4234-8234-123456789abc");
	if (!id.ok) {
		throw new Error("Invalid fixture identifier");
	}
	const files = Object.entries({ "index.html": Buffer.from(source), ...assets }).map(([path, data]) => ({
		info: {
			path,
			mediaType: path.endsWith(".png") ? "image/png" : "text/html",
			bytes: data.byteLength,
			sha256: createHash("sha256").update(data).digest("hex"),
		},
		data: new Uint8Array(data),
	}));
	return {
		version: {
			ref: { artefactId: id.value, version: 1 },
			title: "Quarterly report",
			versionDescription: "Checked fixture",
			createdAt: "2026-01-01T00:00:00.000Z",
			sha256: "a".repeat(64),
			libraryBundleId: "b".repeat(64),
			files: files.map(({ info }) => info),
		},
		files,
		truncated: false,
	};
}

function elements(html: string): DefaultTreeAdapterTypes.Element[] {
	const result: DefaultTreeAdapterTypes.Element[] = [];
	const pending: DefaultTreeAdapterTypes.Node[] = [parse(html)];
	while (pending.length > 0) {
		const node = pending.pop();
		if (!node) {
			break;
		}
		if (defaultTreeAdapter.isElementNode(node)) {
			result.push(node);
		}
		if ("childNodes" in node) {
			pending.push(...node.childNodes);
		}
	}
	return result;
}

function text(node: ReadonlyDeep<DefaultTreeAdapterTypes.Node>): string {
	if (node.nodeName === "#text" && "value" in node) {
		return node.value;
	}
	return "childNodes" in node ? node.childNodes.map(text).join("") : "";
}

describe("source-derived static HTML", () => {
	it("preserves native meters without event handlers or form links", async () => {
		const input =
			snapshot(`<meter id="q2" aria-label="Q2 volume" form="report" onclick="alert(1)" min="-2" max="10" value="7.5"
			low="1" high="9" optimum="8">7.5 tonnes</meter>`);
		const result = await transformStaticHtml(input);
		const meters = elements(result.html).filter((node) => node.tagName === "meter");
		expect(
			meters.map((node) => ({
				attributes: Object.fromEntries(node.attrs.map(({ name, value }) => [name, value])),
				fallback: text(node),
			})),
		).toStrictEqual([
			{
				attributes: {
					"aria-label": "Q2 volume",
					min: "-2",
					max: "10",
					value: "7.5",
					low: "1",
					high: "9",
					optimum: "8",
				},
				fallback: "7.5 tonnes",
			},
		]);
	});

	it("renders semantic content, simple styling and a local image, with exact source identity", async () => {
		const input = snapshot(
			`<h1 style="color: #123456; text-align: center">Sales &amp; growth</h1>
			<p>A <strong>useful</strong> report.</p><ul><li>North</li></ul>
			<table><caption>Totals</caption><tr><th>Area</th><td>42</td></tr></table>
			<pre><code>total &lt; 50</code></pre><img src="./assets/chart.png" alt="Sales chart">`,
			{ "assets/chart.png": png },
		);
		const result = await transformStaticHtml(input);
		const nodes = elements(result.html);
		expect(
			nodes
				.filter((node) => ["h1", "li", "caption", "th", "td", "code"].includes(node.tagName))
				.map((node) => [node.tagName, text(node)])
				.toReversed(),
		).toStrictEqual([
			["h1", "Sales & growth"],
			["li", "North"],
			["caption", "Totals"],
			["th", "Area"],
			["td", "42"],
			["code", "total < 50"],
		]);
		expect(nodes.find((node) => node.tagName === "h1")?.attrs).toStrictEqual([
			{ name: "style", value: "color: #123456; text-align: center" },
		]);
		expect(nodes.find((node) => node.tagName === "img")?.attrs).toStrictEqual([
			{ name: "src", value: `data:image/png;base64,${png.toString("base64")}` },
			{ name: "alt", value: "Sales chart" },
		]);
		expect({ ...result, html: undefined, bytes: undefined }).toStrictEqual({
			format: "html",
			mode: "static",
			capture: "source-derived",
			html: undefined,
			bytes: undefined,
			source: { ref: input.version.ref, sha256: input.version.sha256, libraryBundleId: input.version.libraryBundleId },
			warnings: [
				"Source-derived static document: authored scripts are not run; generated visuals and original layout may be absent.",
			],
		});
		expect({
			bytes: result.bytes,
			hasVersion: text(parse(result.html)).includes(`${input.version.ref.artefactId} · version 1`),
		}).toStrictEqual({ bytes: Buffer.byteLength(result.html), hasVersion: true });
	});

	it("retains structured no-script fallback and local raster while omitting authored scripts", async () => {
		const result = await transformStaticHtml(
			snapshot(
				`<body><script>const report = 42;</script><noscript><h2>Sales summary</h2>
				<table><caption>Units</caption><tr><th>North</th><td>42</td></tr></table>
				<img src="assets/chart.png" alt="Sales chart"></noscript></body>`,
				{ "assets/chart.png": png },
			),
		);
		const nodes = elements(result.html);
		expect(
			nodes
				.filter((node) => ["h2", "caption", "th", "td"].includes(node.tagName))
				.map((node) => [node.tagName, text(node)])
				.toReversed(),
		).toStrictEqual([
			["h2", "Static artefact export"],
			["h2", "Sales summary"],
			["caption", "Units"],
			["th", "North"],
			["td", "42"],
		]);
		expect(nodes.find((node) => node.tagName === "img")?.attrs).toStrictEqual([
			{ name: "src", value: `data:image/png;base64,${png.toString("base64")}` },
			{ name: "alt", value: "Sales chart" },
		]);
		expect(nodes.filter((node) => ["script", "noscript"].includes(node.tagName))).toStrictEqual([]);
		const content = text(parse(result.html));
		expect({
			hasAuthoredScript: content.includes("const report = 42;"),
			hasEscapedMarkup: content.includes("<h2>"),
		}).toStrictEqual({ hasAuthoredScript: false, hasEscapedMarkup: false });
		expect(result.warnings).toContain("Authored scripts and library-generated output are omitted.");
	});

	it.each([
		["continuation", '<ol start="4"><li>Fourth</li><li>Fifth</li></ol>', [[{ name: "start", value: "4" }], [], []]],
		["descending", "<ol reversed><li>Second</li><li>First</li></ol>", [[{ name: "reversed", value: "" }], [], []]],
		[
			"descending with a start and reset",
			'<ol start="10" reversed="reversed"><li>Ten</li><li value="4">Four</li><li>Three</li></ol>',
			[
				[
					{ name: "start", value: "10" },
					{ name: "reversed", value: "" },
				],
				[],
				[{ name: "value", value: "4" }],
				[],
			],
		],
	] as const)("preserves ordered-list numbering for %s", async (_kind, source, attrs) => {
		const result = await transformStaticHtml(snapshot(source));
		const list = elements(result.html).find((node) => node.tagName === "ol")!;
		expect(
			[list, ...list.childNodes.filter((node) => defaultTreeAdapter.isElementNode(node))].map((node) => node.attrs),
		).toStrictEqual(attrs);
		expect(result.warnings).toStrictEqual([
			"Source-derived static document: authored scripts are not run; generated visuals and original layout may be absent.",
		]);
	});

	it.each(["0", "-3", "0004", "-2147483648", "2147483647"])(
		"retains checked HTML integer numbering: %s",
		async (value) => {
			const result = await transformStaticHtml(snapshot(`<ol start="${value}"><li value="${value}">Item</li></ol>`));
			const list = elements(result.html).find((node) => node.tagName === "ol")!;
			expect(
				[list, ...list.childNodes.filter((node) => defaultTreeAdapter.isElementNode(node))].map((node) => node.attrs),
			).toStrictEqual([[{ name: "start", value }], [{ name: "value", value }]]);
			expect(result.warnings).toHaveLength(1);
		},
	);

	it.each(["", " 4", "+4", "4.5", "4th", "2147483648", "-2147483649", "9007199254740992"])(
		"visibly reports omitted numbering outside the checked integer subset: %s",
		async (value) => {
			const result = await transformStaticHtml(snapshot(`<ol start="${value}"><li value="${value}">Item</li></ol>`));
			expect(
				elements(result.html)
					.filter((node) => ["ol", "li"].includes(node.tagName))
					.map((node) => node.attrs),
			).toStrictEqual([[], []]);
			const warning = "Ordered-list numbering attributes outside the supported integer subset are omitted.";
			expect(result.warnings).toStrictEqual([
				"Source-derived static document: authored scripts are not run; generated visuals and original layout may be absent.",
				warning,
			]);
			expect(text(parse(result.html))).toContain(warning);
		},
	);

	it.each(["", "reversed", "false"])("treats reversed as an HTML presence boolean: %s", async (value) => {
		const result = await transformStaticHtml(snapshot(`<ol reversed="${value}"><li>Item</li></ol>`));
		expect(elements(result.html).find((node) => node.tagName === "ol")?.attrs).toStrictEqual([
			{ name: "reversed", value: "" },
		]);
		expect(result.warnings).toHaveLength(1);
	});

	it("keeps fallback content and visibly explains missing generated visuals and unsupported styling", async () => {
		const result = await transformStaticHtml(
			snapshot(`<link rel="stylesheet" href="report.css">
			<style>p { font-family: Report; }</style><script>const report = 42;</script>
			<canvas><p>Sales: 42 units</p></canvas><pre class="mermaid">graph TD; A --> B</pre>
			<svg><title>Process diagram</title></svg><p style="color: blue; display: grid">Summary</p>`),
		);
		const content = text(parse(result.html));
		expect(content).toContain("Sales: 42 units");
		expect(content).toContain("Canvas visual omitted; authored fallback follows.");
		expect(content).toContain("SVG visual omitted.");
		expect(content).toContain("graph TD; A --> B");
		for (const warning of result.warnings) {
			expect(content).toContain(warning);
		}
		expect(result.warnings).toStrictEqual([
			"Source-derived static document: authored scripts are not run; generated visuals and original layout may be absent.",
			"Stylesheets and fonts are omitted; only supported inline styles and export-owned styles are retained.",
			"Authored scripts and library-generated output are omitted.",
			"Canvas visuals are omitted; available authored fallback is retained.",
			"SVG and MathML visuals are omitted.",
			"Unsupported inline style declarations are omitted.",
		]);
	});

	it("constructs only inert output, reducing links and nested documents without retaining resource references", async () => {
		const result = await transformStaticHtml(
			snapshot(
				`<p><a href="chapter.html">Next chapter</a></p>
			<iframe title="Supplement" src="supplement.html"></iframe><template><p>Template content</p></template>
			<form><label>Answer <input value="42"></label><button>Submit</button></form>
			<img src="illustration.jpg" alt="Illustration">`,
				{ "illustration.jpg": Buffer.from("unsupported fixture") },
			),
		);
		const nodes = elements(result.html);
		expect(
			nodes.filter((node) =>
				["a", "iframe", "template", "form", "input", "button", "script", "svg"].includes(node.tagName),
			),
		).toStrictEqual([]);
		expect(
			nodes.flatMap((node) => node.attrs.filter((attr) => ["href", "src", "action", "srcdoc"].includes(attr.name))),
		).toStrictEqual([]);
		expect(text(parse(result.html))).toContain("Next chapter");
		expect(text(parse(result.html))).toContain("Image omitted: Illustration");
		expect(result.warnings).toContain("Images outside the supported local PNG subset are omitted.");
	});

	it.each([
		["truncated", { ...snapshot("<p>Complete report</p>"), truncated: true }],
		["missing", { ...snapshot("<p>Complete report</p>"), files: [] }],
		[
			"changed",
			{
				...snapshot("<p>Complete report</p>"),
				files: [{ ...snapshot("<p>Complete report</p>").files[0]!, data: Buffer.from("<p>Adjusted report</p>") }],
			},
		],
	] as const)("rejects %s snapshot evidence", async (_kind, supplied) => {
		await expect(transformStaticHtml(supplied)).rejects.toMatchObject({ name: "StaticHtmlError", code: "snapshot" });
	});

	it.each([
		["RGB", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"],
		["RGBA", png.toString("base64")],
	])("embeds a validated %s PNG without a store or resource URL", async (_format, encoded) => {
		const input = snapshot('<img src="pixel.png" alt="Red pixel">', { "pixel.png": Buffer.from(encoded, "base64") });
		const result = await transformStaticHtml(input);
		expect(elements(result.html).find((node) => node.tagName === "img")?.attrs).toStrictEqual([
			{ name: "src", value: `data:image/png;base64,${encoded}` },
			{ name: "alt", value: "Red pixel" },
		]);
	});

	it("omits unsupported raster representations visibly rather than pretending to retain them", async () => {
		const grey = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==",
			"base64",
		);
		const result = await transformStaticHtml(snapshot('<img src="grey.png" alt="Grey swatch">', { "grey.png": grey }));
		expect(elements(result.html).filter((node) => node.tagName === "img")).toStrictEqual([]);
		expect(text(parse(result.html))).toContain("Image omitted: Grey swatch");
		expect(result.warnings).toContain("Images outside the supported local PNG subset are omitted.");
	});

	it("rebuilds a supported PNG without ancillary metadata and reports the reduction", async () => {
		const annotated = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAFXRFWHREZXNjcmlwdGlvbgBSZWQgcGl4ZWx9GYQ2AAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
			"base64",
		);
		const result = await transformStaticHtml(
			snapshot('<img src="pixel.png" alt="Red pixel">', { "pixel.png": annotated }),
		);
		expect(elements(result.html).find((node) => node.tagName === "img")?.attrs).toStrictEqual([
			{ name: "src", value: `data:image/png;base64,${png.toString("base64")}` },
			{ name: "alt", value: "Red pixel" },
		]);
		expect(result.warnings).toContain("PNG colour profiles and ancillary metadata are omitted.");
		expect(text(parse(result.html))).toContain("PNG colour profiles and ancillary metadata are omitted.");
	});

	it("rejects missing or corrupt required local image bytes", async () => {
		await expect(transformStaticHtml(snapshot('<img src="chart.png" alt="Chart">'))).rejects.toBeInstanceOf(
			StaticHtmlError,
		);
		const corrupt = snapshot('<img src="chart.png" alt="Chart">', { "chart.png": Buffer.from("not a PNG") });
		await expect(transformStaticHtml(corrupt)).rejects.toMatchObject({ name: "StaticHtmlError", code: "asset" });
	});

	it.each([
		["sourceBytes", 5, "<p>Report</p>"],
		["astNodes", 5, "<p>Report</p>"],
		["astDepth", 5, "<div><div><div><p>Report</p></div></div></div>"],
		["outputBytes", 20, "<p>Report</p>"],
		["assetBytes", 5, '<img src="chart.png" alt="Chart">'],
		["snapshotBytes", 5, "<p>Report</p>"],
		["files", 1, "<p>Report</p>"],
	] as const)("bounds %s", async (name, value, source) => {
		await expect(transformStaticHtml(snapshot(source, { "chart.png": png }), { [name]: value })).rejects.toMatchObject({
			name: "StaticHtmlError",
			code: "limit",
		});
	});

	it("bounds decoded image pixels independently of compressed size", async () => {
		const wide = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII=",
			"base64",
		);
		const input = snapshot('<img src="wide.png" alt="Two coloured pixels">', { "wide.png": wide });
		await expect(transformStaticHtml(input, { imagePixels: 1 })).rejects.toMatchObject({
			name: "StaticHtmlError",
			code: "limit",
		});
	});

	it("bounds total raster decoding but reuses repeated image references", async () => {
		const repeated = snapshot('<img src="pixel.png" alt="First"><img src="pixel.png" alt="Second">', {
			"pixel.png": png,
		});
		const result = await transformStaticHtml(repeated, { imagePixels: 1 });
		expect(elements(result.html).filter((node) => node.tagName === "img")).toHaveLength(2);
		const distinct = snapshot('<img src="first.png" alt="First"><img src="second.png" alt="Second">', {
			"first.png": png,
			"second.png": png,
		});
		await expect(transformStaticHtml(distinct, { imagePixels: 1 })).rejects.toMatchObject({
			name: "StaticHtmlError",
			code: "limit",
		});
	});

	it.each([0, -1, 1.5, 16_777_216])("rejects invalid or raised output bounds: %s", async (outputBytes) => {
		await expect(transformStaticHtml(snapshot("<p>Report</p>"), { outputBytes })).rejects.toMatchObject({
			name: "StaticHtmlError",
			code: "invalid-input",
		});
	});

	it("is deterministic and does not change caller bytes", async () => {
		const input = snapshot('<p>Report</p><img src="chart.png" alt="Chart">', { "chart.png": png });
		const before = structuredClone(input);
		const first = await transformStaticHtml(input);
		await expect(transformStaticHtml(input)).resolves.toStrictEqual(first);
		expect(input).toStrictEqual(before);
	});
});

describe("original quotation preview", () => {
	it("marks the saved occurrence across elements and opens its enclosing disclosures", async () => {
		const input = snapshot(
			'<mark id="original-pin" data-original-quote>café</mark><script>ignored()</script>' +
				"<details><summary>🌍</summary><p>Before <em>ca</em>fé &amp; &lt;script&gt;<br>next</p>" +
				"<details><summary>last word</summary></details></details><details>After</details>",
		);
		const review = await transformReviewRendition(input);
		const { document, ...content } = await transformReviewRendition(input, {
			originalQuote: { kind: "quote", start: "café\n🌍\nBefore ".length, exact: "café & <script>\nnext\nlast" },
		});
		const nodes = elements(document.html).toReversed();
		expect({
			content,
			bytes: document.bytes,
			body: nodes.filter((node) => node.tagName === "body").map((node) => text(node)),
			scripts: nodes.filter((node) => node.tagName === "script"),
			open: nodes
				.filter((node) => node.tagName === "details")
				.map((node) => node.attrs.some(({ name }) => name === "open")),
			ids: nodes.filter((node) => node.attrs.some(({ name }) => name === "id")).map((node) => text(node)),
			highlight: nodes
				.filter((node) => node.attrs.some(({ name }) => name === "data-original-quote"))
				.map((node) => text(node)),
		}).toStrictEqual({
			content: { text: review.text, targets: review.targets },
			bytes: Buffer.byteLength(document.html),
			body: ["café🌍Before café & <script>nextlast wordAfter"],
			scripts: [],
			open: [true, true, false],
			ids: ["ca"],
			highlight: ["ca", "fé & <script>", "next", "last"],
		});
	});

	it("preserves leading preformatted newlines and whitespace between table cells", async () => {
		const input = snapshot("<pre>\n\n\nStart</pre><table><tr><td>First</td>\n<td>Last</td></tr></table>");
		const { document } = await transformReviewRendition(input, {
			originalQuote: { kind: "quote", start: 1, exact: "Start\nFirst\nLast" },
		});
		const nodes = elements(document.html).toReversed();
		expect(nodes.filter((node) => node.tagName === "body").map((node) => text(node))).toStrictEqual([
			"\nStartFirst\nLast",
		]);
	});

	it.each([
		["a different offset", 1, "café"],
		["a different quotation", 0, "café"],
		["a partial final grapheme", 0, "cafe"],
		["a partial initial grapheme", 4, "́"],
		["an empty selection", 0, ""],
	] as const)("rejects %s", async (_reason, start, exact) => {
		await expect(
			transformReviewRendition(snapshot("<p>caf<em>e</em>́</p>"), {
				originalQuote: { kind: "quote", start, exact },
			}),
		).rejects.toMatchObject({ name: "StaticHtmlError", code: "snapshot" });
	});
});
