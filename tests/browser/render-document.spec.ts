import { renderDocument } from "../../src/render/document.ts";
import type { RenderResult } from "../../src/render/types.ts";
import { expect, test } from "./offline-fixture.ts";

const diagram = 'flowchart LR\n%% <script>not executable</script> & source\nA["Start & ready"] --> B[Finish]\n';

const report = `<!doctype html><html lang="en"><head><title>Local report</title>
<link rel="icon" href="data:,">
<link data-artefact-library="katexCss">
<link data-artefact-library="highlightLightCss" media="(prefers-color-scheme: light)">
<link data-artefact-library="highlightDarkCss" media="(prefers-color-scheme: dark)">
<script data-artefact-library="highlight"></script>
<script data-artefact-library="katex"></script>
<script data-artefact-library="mermaid"></script>
<script data-artefact-library="chartjs"></script>
</head><body><h1>Local report</h1>
<table><tr><th>Item</th><th>Value</th></tr><tr><td>Result</td><td>42</td></tr></table>
<label><input type="checkbox" checked disabled>Review locally</label>
<pre><code class="language-javascript">const answer = 42;
</code></pre><pre><code class="language-diff">- old
+ new
</code></pre>
<p>Maths: <span id="maths"></span>.</p>
<pre data-artefact-mermaid>${diagram.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</pre>
<a href="#details">Jump</a> and a note<a href="#note" id="reference" aria-describedby="note-label" data-footnote-ref>1</a>.
<p id="details">Local details</p><p aria-describedby="details">Described content</p>
<h2 id="note-label">Notes</h2><p id="note">Local footnote. <a href="#reference" aria-label="Back to reference 1" data-footnote-backref>↩</a></p>
<canvas id="chart" width="320" height="200" aria-label="Local chart"></canvas>
<button onclick="document.querySelector('#action').textContent = 'activated'">Authored action</button>
<output id="action">pending</output><output id="ready">pending</output>
<script>
(async () => {
 hljs.highlightAll();
 katex.render('x^2', document.querySelector('#maths'), { throwOnError: true });
 new Chart(document.querySelector('#chart'), { type: 'bar',
  data: { labels: ['First', 'Second'], datasets: [{ data: [2, 4] }] },
  options: { responsive: false, animation: false } });
 mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', maxTextSize: 32768, maxEdges: 500 });
 await mermaid.run({ querySelector: 'pre[data-artefact-mermaid]', suppressErrors: false });
 await document.fonts.ready;
 document.querySelector('#ready').textContent = 'ready';
})().catch(error => { document.querySelector('#ready').textContent = error.stack; });
</script></body></html>`;

function expectCleanMetadata(result: RenderResult): void {
	expect({ diagnostics: result.diagnostics, omittedDiagnostics: result.omittedDiagnostics }).toStrictEqual({
		diagnostics: [],
		omittedDiagnostics: 0,
	});
}

test("renderDocument HTML markers load local D3 and preserve authored interaction", async ({ page, assets }) => {
	const source = new TextEncoder().encode(`<!doctype html><html lang="en"><head>
<title>Authored &amp; local</title><script data-artefact-library="d3"></script>
</head><body><h1>Authored report</h1><pre>\n\nLeading newline &amp; content</pre>
<button id="grow">Grow bars</button>
<svg id="bars" width="200" height="100" role="img" aria-label="Local values"></svg>
<script>
function draw(values) {
 d3.select('#bars').selectAll('rect').data(values).join('rect')
  .attr('x', (_, index) => index * 30).attr('y', value => 100 - value * 10)
  .attr('width', 20).attr('height', value => value * 10).attr('fill', 'steelblue');
}
draw([2, 4, 6]);
document.querySelector('#grow').addEventListener('click', () => draw([3, 6, 9]));
</script></body></html>`);
	const original = new Uint8Array(source);
	const result = await renderDocument({
		format: "html",
		source,
		title: "Not the authored title",
		resources: assets.resourceUrls,
	});
	expect(source).toStrictEqual(original);
	expectCleanMetadata(result);
	expect(result.requiredResources).toStrictEqual([{ name: "d3", url: assets.resourceUrls.d3, kind: "script" }]);
	await page.goto(assets.serveRendered(result));
	await expect(page).toHaveTitle("Authored & local");
	await expect(page.getByRole("heading", { name: "Authored report" })).toBeVisible();
	expect(await page.locator("pre").textContent()).toBe("\nLeading newline & content");
	const bars = page.getByRole("img", { name: "Local values" }).locator("rect");
	function readBars(): Promise<unknown> {
		return bars.evaluateAll((elements) =>
			elements.map((element) => ({
				x: element.getAttribute("x"),
				y: element.getAttribute("y"),
				width: element.getAttribute("width"),
				height: element.getAttribute("height"),
				fill: getComputedStyle(element).fill,
				visible: element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0,
			})),
		);
	}
	expect(await readBars()).toStrictEqual([
		{ x: "0", y: "80", width: "20", height: "20", fill: "rgb(70, 130, 180)", visible: true },
		{ x: "30", y: "60", width: "20", height: "40", fill: "rgb(70, 130, 180)", visible: true },
		{ x: "60", y: "40", width: "20", height: "60", fill: "rgb(70, 130, 180)", visible: true },
	]);
	await page.getByRole("button", { name: "Grow bars" }).click();
	expect(await readBars()).toStrictEqual([
		{ x: "0", y: "70", width: "20", height: "30", fill: "rgb(70, 130, 180)", visible: true },
		{ x: "30", y: "40", width: "20", height: "60", fill: "rgb(70, 130, 180)", visible: true },
		{ x: "60", y: "10", width: "20", height: "90", fill: "rgb(70, 130, 180)", visible: true },
	]);
	expect(assets.loaded).toStrictEqual([assets.entrypoints.d3]);
});

test("renderDocument HTML becomes an offline report with authored library initialisation", async ({ page, assets }) => {
	await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
	const source = new TextEncoder().encode(report);
	const original = new Uint8Array(source);
	const result = await renderDocument({
		format: "html",
		source,
		title: "Local report",
		resources: assets.resourceUrls,
	});
	expect(source).toStrictEqual(original);
	expectCleanMetadata(result);
	expect(result.requiredResources).toStrictEqual([
		{ name: "katexCss", url: assets.resourceUrls.katexCss, kind: "stylesheet" },
		{ name: "highlightLightCss", url: assets.resourceUrls.highlightLightCss, kind: "stylesheet" },
		{ name: "highlightDarkCss", url: assets.resourceUrls.highlightDarkCss, kind: "stylesheet" },
		{ name: "highlight", url: assets.resourceUrls.highlight, kind: "script" },
		{ name: "katex", url: assets.resourceUrls.katex, kind: "script" },
		{ name: "mermaid", url: assets.resourceUrls.mermaid, kind: "script" },
		{ name: "chartjs", url: assets.resourceUrls.chartjs, kind: "script" },
	]);
	await page.goto(assets.serveRendered(result));
	await expect(page).toHaveTitle("Local report");
	await expect(page.locator("#ready")).toHaveText("ready");
	const chartPixels = await page.locator("#chart").evaluate((canvas) => {
		if (!(canvas instanceof HTMLCanvasElement)) {
			throw new Error("Expected a chart canvas");
		}
		return canvas
			.getContext("2d")
			?.getImageData(0, 0, canvas.width, canvas.height)
			.data.some((value) => value > 0);
	});
	expect(chartPixels).toBe(true);
	await expect(page.getByRole("checkbox", { name: "Review locally" })).toBeChecked();
	await expect(page.getByRole("checkbox", { name: "Review locally" })).toBeDisabled();
	expect(
		await page
			.getByRole("table")
			.locator("tr")
			.evaluateAll((rows) => rows.map((row) => [...row.children].map((cell) => cell.textContent))),
	).toStrictEqual([
		["Item", "Value"],
		["Result", "42"],
	]);
	expect(
		await page.locator("code.hljs").evaluateAll((blocks) =>
			blocks.map((block) => ({
				text: block.textContent,
				tokens: [...block.querySelectorAll("span")].map((span) => ({ text: span.textContent, kind: span.className })),
				background: getComputedStyle(block).backgroundColor,
			})),
		),
	).toStrictEqual([
		{
			text: "const answer = 42;\n",
			tokens: [
				{ text: "const", kind: "hljs-keyword" },
				{ text: "42", kind: "hljs-number" },
			],
			background: "rgb(255, 255, 255)",
		},
		{
			text: "- old\n+ new\n",
			tokens: [
				{ text: "- old", kind: "hljs-deletion" },
				{ text: "+ new", kind: "hljs-addition" },
			],
			background: "rgb(255, 255, 255)",
		},
	]);
	expect(
		await page.locator('a[href^="#"]').evaluateAll((links) =>
			links.map((link) => {
				const fragment = decodeURIComponent(link.getAttribute("href")?.slice(1) ?? "");
				return {
					text: link.textContent,
					targetExists: document.querySelector(`#${CSS.escape(fragment)}`) !== null,
				};
			}),
		),
	).toStrictEqual([
		{ text: "Jump", targetExists: true },
		{ text: "1", targetExists: true },
		{ text: "↩", targetExists: true },
	]);
	await expect(page.getByText("Described content", { exact: true })).toHaveAccessibleDescription("Local details");
	await expect(page.locator("[data-footnote-ref]")).toHaveAccessibleName("1");
	await expect(page.locator("[data-footnote-backref]")).toHaveAccessibleName("Back to reference 1");
	await page.getByRole("button", { name: "Authored action" }).click();
	await expect(page.locator("#action")).toHaveText("activated");
	expect(
		await page.locator(".katex").evaluate(async (maths) => {
			const faces = await document.fonts.load("italic 16px KaTeX_Math", "x");
			await document.fonts.ready;
			return {
				annotation: maths.querySelector("math annotation")?.textContent,
				mathml: maths.querySelector("math")?.namespaceURI,
				visualText: maths.querySelector('.katex-html[aria-hidden="true"]')?.textContent,
				font: getComputedStyle(maths.querySelector(".mathnormal") ?? maths).fontFamily,
				visible: (maths.querySelector(".katex-html")?.getBoundingClientRect().width ?? 0) > 0,
				faces: faces.map((face) => ({ family: face.family, style: face.style, status: face.status })),
			};
		}),
	).toStrictEqual({
		annotation: "x^2",
		mathml: "http://www.w3.org/1998/Math/MathML",
		visualText: "x2",
		font: "KaTeX_Math",
		visible: true,
		faces: [{ family: "KaTeX_Math", style: "italic", status: "loaded" }],
	});
	expect(
		await page.locator("pre[data-artefact-mermaid]").evaluate((container) => ({
			svgs: container.querySelectorAll("svg").length,
			labels: [...container.querySelectorAll(".nodeLabel")].map((label) => label.textContent),
			edges: container.querySelectorAll(".flowchart-link").length,
			visible: (container.querySelector("svg")?.getBoundingClientRect().width ?? 0) > 0,
		})),
	).toStrictEqual({ svgs: 1, labels: ["Start & ready", "Finish"], edges: 1, visible: true });
	expect(assets.loaded.toSorted()).toStrictEqual(
		[
			assets.entrypoints.katexCss,
			assets.entrypoints.highlightLightCss,
			assets.entrypoints.highlightDarkCss,
			assets.entrypoints.highlight,
			assets.entrypoints.katex,
			assets.entrypoints.mermaid,
			assets.entrypoints.chartjs,
			"katex/fonts/KaTeX_Main-Regular.woff2",
			"katex/fonts/KaTeX_Math-Italic.woff2",
		].toSorted(),
	);
});
