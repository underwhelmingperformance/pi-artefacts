import { createHash } from "node:crypto";

import { defaultTreeAdapter, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { ReadSnapshot } from "../../src/api/types.ts";
import { StaticHtmlError, transformReviewRendition, transformStaticHtml } from "../../src/export/static-html.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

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
			pending.push(...node.childNodes.toReversed());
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
	it("reports scripts omitted from event handlers", async () => {
		const result = await transformStaticHtml(snapshot('<body onload="start()"><main>Loading…</main></body>'));
		expect(result.warnings).toStrictEqual(["Authored scripts and library-generated output are omitted."]);
		expect(result.html).not.toContain("start()");
	});

	it("identifies a plain copy by title and version without warnings or internal identifiers", async () => {
		const input = snapshot("<p>Clear skies today.</p>");
		const result = await transformStaticHtml(input);
		const nodes = elements(result.html);
		expect({
			warnings: result.warnings,
			content: nodes.filter((node) => ["header", "article"].includes(node.tagName)).map((node) => text(node)),
			disclosures: nodes.filter((node) => node.tagName === "details"),
			identifiers: [input.version.ref.artefactId, input.version.sha256, input.version.libraryBundleId].filter((value) =>
				result.html.includes(value),
			),
		}).toStrictEqual({
			warnings: [],
			content: ["Quarterly report · Version 1 · Static copy", "Clear skies today."],
			disclosures: [],
			identifiers: [],
		});
	});

	it("preserves the initial state of each disclosure", async () => {
		const result = await transformStaticHtml(
			snapshot("<details><summary>First</summary>Closed</details><details open><summary>Next</summary>Open</details>"),
		);
		expect({
			warnings: result.warnings,
			sections: elements(result.html)
				.filter((node) => node.tagName === "details")
				.map((node) => ({
					open: node.attrs.some(({ name }) => name === "open"),
					content: text(node),
				})),
		}).toStrictEqual({
			warnings: [],
			sections: [
				{ open: false, content: "FirstClosed" },
				{ open: true, content: "NextOpen" },
			],
		});
	});

	it("excludes meter fallback from the sections in both renditions", async () => {
		const input = snapshot("<meter><span><details>A</details></span></meter><details>B</details>");
		const copy = await transformStaticHtml(input);
		const review = await transformReviewRendition(input);
		expect({
			counts: [copy.sectionCount, review.document.sectionCount],
			fallback: elements(copy.html)
				.filter((node) => node.tagName === "meter")
				.map((node) => text(node)),
		}).toStrictEqual({ counts: [1, 1], fallback: ["A"] });
	});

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
					id: "q2",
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
				.map((node) => [node.tagName, text(node)]),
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
			sectionCount: 0,
			html: undefined,
			bytes: undefined,
			source: { ref: input.version.ref, sha256: input.version.sha256, libraryBundleId: input.version.libraryBundleId },
			warnings: [],
		});
		expect({
			bytes: result.bytes,
			hasVersion: text(parse(result.html)).includes("Quarterly report · Version 1"),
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
				.map((node) => [node.tagName, text(node)]),
		).toStrictEqual([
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
		expect(result.warnings).toStrictEqual([]);
	});

	it.each(["0", "-3", "0004", "-2147483648", "2147483647"])(
		"retains checked HTML integer numbering: %s",
		async (value) => {
			const result = await transformStaticHtml(snapshot(`<ol start="${value}"><li value="${value}">Item</li></ol>`));
			const list = elements(result.html).find((node) => node.tagName === "ol")!;
			expect(
				[list, ...list.childNodes.filter((node) => defaultTreeAdapter.isElementNode(node))].map((node) => node.attrs),
			).toStrictEqual([[{ name: "start", value }], [{ name: "value", value }]]);
			expect(result.warnings).toStrictEqual([]);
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
			expect(result.warnings).toStrictEqual([warning]);
			expect(text(parse(result.html))).toContain(warning);
		},
	);

	it.each(["", "reversed", "false"])("treats reversed as an HTML presence boolean: %s", async (value) => {
		const result = await transformStaticHtml(snapshot(`<ol reversed="${value}"><li>Item</li></ol>`));
		expect(elements(result.html).find((node) => node.tagName === "ol")?.attrs).toStrictEqual([
			{ name: "reversed", value: "" },
		]);
		expect(result.warnings).toStrictEqual([]);
	});

	it("keeps fallback content and visibly explains missing generated visuals and unsupported styling", async () => {
		const result = await transformStaticHtml(
			snapshot(`<link rel="stylesheet" href="report.css">
			<style>p { font-family: Report; }</style><script>const report = 42;</script>
			<canvas><p>Sales: 42 units</p></canvas><pre class="mermaid">graph TD; A --> B</pre>
			<svg><title>Process diagram</title></svg><p style="color: blue; background: url(remote.png)">Summary</p>`),
		);
		const content = text(parse(result.html));
		expect(content).toContain("Sales: 42 units");
		expect(content).toContain("Canvas visual omitted.");
		expect(content).toContain("Process diagram");
		expect(content).toContain("graph TD; A --> B");
		for (const warning of result.warnings) {
			expect(content).toContain(warning);
		}
		expect(result.warnings).toStrictEqual([
			"Some stylesheet rules could not be included. The layout may differ.",
			"Authored scripts and library-generated output are omitted.",
			"Canvas visuals are omitted.",
			"Unsupported inline style declarations are omitted.",
		]);
	});

	it("preserves the language of the document and the text alternative for an omitted canvas", async () => {
		const result = await transformStaticHtml(
			snapshot('<html lang="fr"><body><canvas aria-label="La moitié des ventes"></canvas></body></html>'),
		);
		const content = elements(result.html).find((node) => node.attrs.some((attr) => attr.value === "fr"))!;
		expect({ attributes: content.attrs, text: text(content) }).toStrictEqual({
			attributes: [{ name: "lang", value: "fr" }],
			text: "Canvas visual omitted. La moitié des ventes",
		});
	});

	it("takes the page title and the export label from the same version before decoding images", async () => {
		const initial = snapshot('<img src="pixel.png" alt="">', { "pixel.png": png });
		const version = { ...initial.version };
		const exporting = transformStaticHtml({ ...initial, version });
		version.title = "Another report";
		const result = await exporting;
		expect(
			elements(result.html)
				.filter((node) => ["title", "header"].includes(node.tagName))
				.map((node) => text(node)),
		).toStrictEqual(["Quarterly report", "Quarterly report · Version 1 · Static copy"]);
	});

	it("omits an empty canvas without promising a text alternative", async () => {
		const result = await transformStaticHtml(snapshot("<canvas></canvas>"));
		const content = elements(result.html).find((node) => node.tagName === "article")!;
		expect({ warnings: result.warnings, content: text(content) }).toStrictEqual({
			warnings: ["Canvas visuals are omitted."],
			content: "Canvas visual omitted.",
		});
	});

	it("warns when an unsupported SVG presentation attribute affects the drawing", async () => {
		const result = await transformStaticHtml(snapshot('<svg><rect width="10" height="10" filter="url(#glow)"/></svg>'));
		expect(result.warnings).toStrictEqual(["Some parts of an SVG drawing could not be included."]);
	});

	it.each([
		'--label: "x;display:none;xx"',
		"--label: 'x;display:none;xx'",
		"--label: fn(x;display:none;xx)",
		String.raw`--label: x\;display:none\;xx`,
	])("keeps unsupported CSS values together in inline styles: %s", async (value) => {
		const escaped = value.replaceAll('"', "&quot;");
		const result = await transformStaticHtml(snapshot(`<p style="color: blue; ${escaped}; padding:1rem">Visible</p>`));
		const paragraph = elements(result.html)
			.filter((node) => node.tagName === "p")
			.find((node) => text(node) === "Visible");
		expect({ warnings: result.warnings, attrs: paragraph?.attrs }).toStrictEqual({
			warnings: ["Unsupported inline style declarations are omitted."],
			attrs: [{ name: "style", value: "color: blue; padding: 1rem" }],
		});
	});

	it("keeps a labelled SVG with a local gradient and an accessible caption", async () => {
		const result = await transformStaticHtml(
			snapshot(`<figure aria-labelledby="caption">
		<svg role="img" viewBox="0 0 40 40" aria-labelledby="label" aria-describedby="explanation">
			<title id="label">Solar eclipse</title><desc id="explanation">The Moon covers the Sun.</desc>
			<defs><radialGradient id="light"><stop offset="0%" stop-color="white"/></radialGradient></defs>
			<circle cx="20" cy="20" r="15" fill="url(#light)"/>
		</svg><figcaption id="caption" lang="fr">La totalité</figcaption></figure>`),
		);
		expect({
			warnings: result.warnings,
			elements: elements(result.html)
				.filter((node) =>
					["svg", "figure", "figcaption", "defs", "radialGradient", "stop", "circle", "title", "desc"].includes(
						node.tagName,
					),
				)
				.filter((node) => node.parentNode?.nodeName !== "head")
				.map((node) => [
					node.tagName,
					Object.fromEntries(node.attrs.map(({ name, value }) => [name, value])),
					node.childNodes
						.filter((child) => defaultTreeAdapter.isTextNode(child))
						.map((child) => child.value.trim())
						.join(""),
				]),
		}).toStrictEqual({
			warnings: [],
			elements: [
				["figure", { "aria-labelledby": "caption" }, ""],
				[
					"svg",
					{ role: "img", viewBox: "0 0 40 40", "aria-labelledby": "label", "aria-describedby": "explanation" },
					"",
				],
				["title", { id: "label" }, "Solar eclipse"],
				["desc", { id: "explanation" }, "The Moon covers the Sun."],
				["defs", {}, ""],
				["radialGradient", { id: "light" }, ""],
				["stop", { offset: "0%", "stop-color": "white" }, ""],
				["circle", { cx: "20", cy: "20", r: "15", fill: "url(#light)" }, ""],
				["figcaption", { id: "caption", lang: "fr" }, "La totalité"],
			],
		});
	});

	it("excludes active SVG, foreign content and external paint while retaining the drawing", async () => {
		const result = await transformStaticHtml(
			snapshot(`<svg onload="unwanted()">
			<script>unwanted()</script><foreignObject><div>unwanted</div></foreignObject>
			<image href="https://example.invalid/unwanted"/><use xlink:href="#unwanted"/>
			<rect width="10" fill="url(https://example.invalid/unwanted)" onclick="unwanted()">
				<animate attributeName="fill" to="url(unwanted)"/>
			</rect></svg>`),
		);
		expect({
			leaked: result.html.includes("unwanted"),
			drawing: elements(result.html)
				.filter((node) => node.namespaceURI.endsWith("/svg"))
				.map((node) => [node.tagName, node.attrs]),
		}).toStrictEqual({
			leaked: false,
			drawing: [
				["svg", []],
				["rect", [{ name: "width", value: "10" }]],
			],
		});
		expect(result.warnings).toContain("Some parts of an SVG drawing could not be included.");
	});

	it("keeps only local presentation rules and prevents a stylesheet from inserting markup", async () => {
		const result = await transformStaticHtml(
			publishedPreviewFixture(
				`<link rel="stylesheet" href="./layout.css"><style>p { background: url(unwanted); color: navy }</style>
			<p class="phase" style="padding: 1em; background-image: image-set('unwanted')">Totality</p>`,
				[
					{
						path: "layout.css",
						mediaType: "text/css",
						data: ".phase { display: grid; gap: 1rem } </style><script>unwanted()</script>",
					},
				],
			),
		);
		expect({
			leaked: result.html.includes("unwanted"),
			scripts: elements(result.html)
				.filter((node) => node.tagName === "script")
				.map((node) => text(node)),
			styles: elements(result.html)
				.filter((node) => node.tagName === "p")
				.filter((node) => text(node) === "Totality")
				.map((node) => node.attrs),
		}).toStrictEqual({
			leaked: false,
			scripts: [],
			styles: [
				[
					{ name: "class", value: "phase" },
					{ name: "style", value: "padding: 1em" },
				],
			],
		});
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
			nodes.filter((node) => ["iframe", "template", "form", "input", "button", "script", "svg"].includes(node.tagName)),
		).toStrictEqual([]);
		expect(
			nodes.flatMap((node) => node.attrs.filter((attr) => ["href", "src", "action", "srcdoc"].includes(attr.name))),
		).toStrictEqual([]);
		expect(nodes.filter((node) => node.tagName === "a").map((node) => [text(node), node.attrs])).toStrictEqual([
			["Next chapter", []],
		]);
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

describe("static content and original previews", () => {
	it("keeps accessible references to the original pin and to a conflicting authored id", async () => {
		const input = snapshot(
			'<p id="price">Total</p><p id="original-pin">Estimate</p><svg role="img" aria-labelledby="price original-pin"></svg>',
		);
		const review = await transformReviewRendition(input);
		const id = review.targets?.entries().find(([, target]) => target.label === "Total")?.[0];
		expect(id).toBeDefined();
		const result = await transformReviewRendition(input, { originalPin: id! });
		const nodes = elements(result.document.html);
		const labels = nodes
			.find((node) => node.tagName === "svg")
			?.attrs.find((attr) => attr.name === "aria-labelledby")?.value;
		const ids = new Map(
			nodes.flatMap((node) =>
				node.attrs.filter((attr) => attr.name === "id").map((attr) => [attr.value, text(node)] as const),
			),
		);
		expect(labels?.split(" ").map((label) => ids.get(label))).toStrictEqual(["Total", "Estimate"]);
	});
});

describe("original quotation preview", () => {
	it("highlights a quotation inside an SVG label without moving text out of the drawing", async () => {
		const input = snapshot('<h1 id="original-pin">Sales</h1><svg><text>October £852</text></svg><p>Profit</p>');
		const { document, text: review } = await transformReviewRendition(input, {
			originalQuote: { kind: "quote", start: "Sales\nOctober ".length, exact: "£852" },
		});
		const nodes = elements(document.html);
		expect({
			review,
			ids: nodes.flatMap((node) =>
				node.attrs.filter((attr) => attr.name === "id").map((attr) => [attr.value, text(node)]),
			),
			drawing: nodes.filter((node) => node.tagName === "svg").map((node) => text(node)),
		}).toStrictEqual({
			review: "Sales\nOctober £852\nProfit",
			ids: [
				["-original-pin", "Sales"],
				["original-pin", "£852"],
			],
			drawing: ["October £852"],
		});
	});

	it("locates a saved quotation after the original canvas placeholder", async () => {
		const input = snapshot('<canvas aria-label="Total"></canvas><p>Profit</p>');
		const prefix = "Canvas visual omitted; authored fallback follows.\n";
		const { document, text: review } = await transformReviewRendition(input, {
			originalQuote: { kind: "quote", start: prefix.length, exact: "Profit" },
		});
		expect({
			review,
			highlight: elements(document.html)
				.filter((node) => node.tagName === "mark")
				.map((node) => text(node)),
		}).toStrictEqual({ review: `${prefix}Profit`, highlight: ["Profit"] });
	});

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
		const nodes = elements(document.html);
		expect({
			content,
			bytes: document.bytes,
			body: nodes.filter((node) => node.tagName === "body").map((node) => text(node)),
			scripts: nodes.filter((node) => node.tagName === "script"),
			open: nodes
				.filter((node) => node.tagName === "details")
				.map((node) => node.attrs.some(({ name }) => name === "open")),
			ids: nodes.flatMap((node) =>
				node.attrs.filter((attr) => attr.name === "id").map((attr) => [attr.value, text(node)]),
			),
			highlight: nodes
				.filter((node) => node.attrs.some(({ name }) => name === "data-original-quote"))
				.map((node) => text(node)),
		}).toStrictEqual({
			content: { text: review.text, targets: review.targets },
			bytes: Buffer.byteLength(document.html),
			body: ["café🌍Before café & <script>nextlast wordAfter"],
			scripts: [],
			open: [true, true, false],
			ids: [
				["-original-pin", "café"],
				["original-pin", "ca"],
			],
			highlight: ["ca", "fé & <script>", "next", "last"],
		});
	});

	it("preserves leading preformatted newlines and whitespace between table cells", async () => {
		const input = snapshot("<pre>\n\n\nStart</pre><table><tr><td>First</td>\n<td>Last</td></tr></table>");
		const { document } = await transformReviewRendition(input, {
			originalQuote: { kind: "quote", start: 1, exact: "Start\nFirst\nLast" },
		});
		const nodes = elements(document.html);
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
