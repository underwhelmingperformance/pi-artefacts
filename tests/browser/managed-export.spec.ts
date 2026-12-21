import { mkdtempDisposable, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { newOperationId } from "../../src/api/identifiers.ts";
import { transformStaticHtml } from "../../src/export/static-html.ts";
import { startNodeInertPreview, startNodeReviewableInertPreview } from "../../src/server/node-inert-preview.ts";
import { nodeRenderExport } from "../../src/server/node-render-export.ts";
import { ExportSizeError } from "../../src/server/render-export.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

test.use({
	trace: { mode: "retain-on-failure", snapshots: false, screenshots: false, sources: false, attachments: false },
});

const render = nodeRenderExport(tmpdir(), process.env["ARTEFACTS_TEST_BROWSER_EXECUTABLE"]);
const red = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const html = `<!doctype html><title>Published edition</title>
<body style="margin:0"><div style="height:1799px;background:red"></div><img style="display:block" src="data:image/png;base64,${red}" alt="">
<script>document.body.replaceChildren()</script>`;

test("PNG includes the last row of a tall document and leaves scripts inert", async ({ page }) => {
	const png = await render("png", html, new AbortController().signal);
	const result = await page.evaluate(async (base64) => {
		const image = new Image();
		image.src = `data:image/png;base64,${base64}`;
		await image.decode();
		const canvas = document.createElement("canvas");
		const context = canvas.getContext("2d")!;
		context.drawImage(image, 0, 1 - image.height);
		return { width: image.width, height: image.height, pixel: [...context.getImageData(0, 0, 1, 1).data] };
	}, Buffer.from(png).toString("base64"));
	expect(result).toStrictEqual({ width: 1280, height: 1800, pixel: [255, 0, 0, 255] });
});

test("PDF prints the document title and both pages", async () => {
	const pdf = Buffer.from(await render("pdf", html, new AbortController().signal)).toString("latin1");
	expect(pdf).toMatch(/^%PDF-/u);
	expect(pdf).toContain("/Title (Published edition)");
	expect(pdf.match(/\/Type \/Page\b/gu)).toStrictEqual(["/Type /Page", "/Type /Page"]);
	expect(pdf.trimEnd()).toMatch(/%%EOF$/u);
});

function redPixelsByColumn(page: Readonly<Pick<Page, "evaluate">>, png: Readonly<Uint8Array>) {
	return page.evaluate(async (encoded) => {
		const image = new Image();
		image.src = `data:image/png;base64,${encoded}`;
		await image.decode();
		const canvas = document.createElement("canvas");
		canvas.width = image.width;
		canvas.height = image.height;
		const context = canvas.getContext("2d")!;
		context.drawImage(image, 0, 0);
		const { data } = context.getImageData(0, 0, image.width, image.height);
		const counts = Array.from({ length: image.width }, () => 0);
		for (let offset = 0; offset < data.length; offset += 4) {
			if (data[offset] === 255 && data[offset + 1] === 0 && data[offset + 2] === 0) {
				counts[(offset / 4) % image.width]!++;
			}
		}
		return counts;
	}, Buffer.from(png).toString("base64"));
}

async function hasRedPixel(page: Readonly<Pick<Page, "evaluate">>, png: Readonly<Uint8Array>) {
	const columns = await redPixelsByColumn(page, png);
	return columns.some((pixels) => pixels > 0);
}

test("PNG preserves the right edge of viewport-wide content", async ({ page }) => {
	const result = await transformStaticHtml(
		publishedPreviewFixture(`<style>body{margin:0;overflow:hidden}p{width:100vw;text-align:right}</style>
			<p><span style="background:red">End</span></p>`),
	);
	const png = await render("png", result.html, new AbortController().signal);
	expect(await hasRedPixel(page, png)).toBe(true);
});

test("PDF wraps an unbroken identifier in a paragraph", async () => {
	const result = await transformStaticHtml(publishedPreviewFixture(`<p>${"deadbeef".repeat(16)}</p>`));
	const pdf = Buffer.from(await render("pdf", result.html, new AbortController().signal));
	expect(pdf.toString("latin1").match(/\/Type \/Page\b/gu)).toStrictEqual(["/Type /Page"]);
});

test("A viewport-wide body fits on an A4 page", async () => {
	const result = await transformStaticHtml(
		publishedPreviewFixture("<style>body{margin:0;width:100vw}</style><p>On one page</p>"),
	);
	const pdf = Buffer.from(await render("pdf", result.html, new AbortController().signal));
	expect(pdf.toString("latin1").match(/\/Type \/Page\b/gu)).toStrictEqual(["/Type /Page"]);
});

test("PDF prints every paragraph near an A4 media query breakpoint", async () => {
	const result = await transformStaticHtml(
		publishedPreviewFixture(`<style>@media (min-width:794px){section{height:70px;overflow:auto}}</style>
			<section>${"<p>Paragraph</p>".repeat(40)}<p>End</p></section>`),
	);
	const pdf = Buffer.from(await render("pdf", result.html, new AbortController().signal));
	const printed = pdf.toString("latin1");
	expect({
		pages: printed.match(/\/Type \/Page\b/gu),
		paragraphs: printed.match(/\/S \/P\b/gu)?.length,
	}).toStrictEqual({ pages: ["/Type /Page", "/Type /Page"], paragraphs: 41 });
});

async function wideImage(page: Readonly<Pick<Page, "evaluate">>, attributes: string) {
	const png = await page.evaluate(() => {
		const canvas = document.createElement("canvas");
		canvas.width = 1200;
		canvas.height = 100;
		canvas.getContext("2d")!.fillRect(0, 0, canvas.width, canvas.height);
		return canvas.toDataURL().slice("data:image/png;base64,".length);
	});
	return transformStaticHtml(
		publishedPreviewFixture(`<img src="wide.png" alt="Panorama" ${attributes}>`, [
			{ path: "wide.png", mediaType: "image/png", data: Buffer.from(png, "base64") },
		]),
	);
}

test("PDF fits an unstyled wide image on the page", async ({ page }) => {
	const result = await wideImage(page, "");
	const pdf = Buffer.from(await render("pdf", result.html, new AbortController().signal)).toString("latin1");
	expect(pdf).toContain("/Subtype /Image");
	expect(pdf.match(/\/Type \/Page\b/gu)).toStrictEqual(["/Type /Page"]);
});

test("PDF refuses a wide image with a fixed CSS height", async ({ page }) => {
	const result = await wideImage(page, 'style="height:100px"');
	await expect(render("pdf", result.html, new AbortController().signal)).rejects.toBeInstanceOf(ExportSizeError);
});

for (const [state, attribute, visible, pages] of [
	["closed", "", false, ["/Type /Page"]],
	["open", "open", true, ["/Type /Page", "/Type /Page"]],
] as const) {
	test(`PNG and PDF preserve a disclosure that starts ${state}`, async ({ page }) => {
		const result = await transformStaticHtml(
			publishedPreviewFixture(
				`<details ${attribute}><summary>More</summary><div style="height:1200px;background:red">Detail</div></details>`,
			),
		);
		const png = await render("png", result.html, new AbortController().signal);
		const pdf = Buffer.from(await render("pdf", result.html, new AbortController().signal));
		expect({
			visible: await hasRedPixel(page, png),
			pages: pdf.toString("latin1").match(/\/Type \/Page\b/gu),
		}).toStrictEqual({ visible, pages });
	});
}

test("A download waits for the preview to finish loading its sections", async ({ page }) => {
	const snapshot = publishedPreviewFixture("<details open>One</details><details>Two</details>");
	const renders: (readonly boolean[] | undefined)[] = [];
	const viewer = await startNodeInertPreview(snapshot.version.ref, {
		readPublished: () => Promise.resolve(snapshot),
		renderExport: (_format, _html, _signal, sections) => {
			renders.push(sections);
			return Promise.resolve(new Uint8Array([1]));
		},
	});
	const release = Promise.withResolvers<void>();
	try {
		await page.route("**/rendition", async (route) => {
			await release.promise;
			await route.continue();
		});
		await page.goto(`${viewer.url}#source`);
		await page.getByRole("button", { name: "Limited source-derived preview" }).click();
		await page.getByText("Export", { exact: true }).click();
		const pending = page.waitForEvent("download");
		await page.getByRole("button", { name: "Download PNG" }).click();
		await expect(page.getByRole("button", { name: "Cancel export" })).toBeVisible();
		release.resolve();
		await pending;
		expect(renders).toStrictEqual([[true, false]]);
	} finally {
		release.resolve();
		await viewer.close();
	}
});

for (const review of [true, false]) {
	test(`PNG and PDF use the reader’s sections ${review ? "with" : "without"} review`, async ({ page }) => {
		const snapshot = publishedPreviewFixture(`<meter><details>Fallback</details></meter>
			<details open><summary>First</summary>
			<div style="height:2200px;background:red">First panel</div></details>
			<details><summary>Next</summary><div style="height:1200px">Next panel</div></details>
			<script>document.body.replaceChildren()</script>`);
		const reader = { readPublished: () => Promise.resolve(snapshot), renderExport: render };
		const viewer = review
			? await startNodeReviewableInertPreview(snapshot.version.ref, reader, {
					monotonicNow: () => 0,
					scheduleExpiry: () => () => {},
					newOperationId,
					run: () => Promise.reject(new Error("Unexpected private access")),
				})
			: await startNodeInertPreview(snapshot.version.ref, reader);
		try {
			const imagePage = await page.context().newPage();
			await page.goto(viewer.url);
			const preview = page.frameLocator("#rendition-viewport iframe");
			const toggle = async (label: string) => {
				const summary = preview.getByText(label, { exact: true });
				await summary.hover();
				await expect(preview.locator("summary:hover")).toHaveText(label);
				await summary.click();
			};
			const firstPanel = preview.getByText("First panel");
			const nextPanel = preview.getByText("Next panel");
			await toggle("First");
			await expect(firstPanel).toBeHidden();
			await toggle("Next");
			await expect(nextPanel).toBeVisible();
			await page.getByText("Export", { exact: true }).click();
			const download = async (format: "PNG" | "PDF") => {
				const pending = page.waitForEvent("download");
				await page.getByRole("button", { name: `Download ${format}` }).click();
				const file = await pending;
				return readFile(await file.path());
			};
			const inspect = async () => {
				const png = await download("PNG");
				const pdf = await download("PDF");
				return {
					first: await hasRedPixel(imagePage, png),
					pages: pdf.toString("latin1").match(/\/Type \/Page\b/gu),
				};
			};
			expect(await inspect()).toStrictEqual({ first: false, pages: ["/Type /Page", "/Type /Page"] });
			await page.getByRole("checkbox", { name: "Expand all sections in PNG and PDF" }).check();
			expect(await inspect()).toStrictEqual({
				first: true,
				pages: ["/Type /Page", "/Type /Page", "/Type /Page", "/Type /Page"],
			});
			await expect(firstPanel).toBeHidden();
			await expect(nextPanel).toBeVisible();
		} finally {
			await viewer.close();
		}
	});
}

test("Static HTML and PNG keep hidden tables hidden", async ({ page }) => {
	const row = '<tr><td style="background:red">Private</td></tr>';
	const result = await transformStaticHtml(
		publishedPreviewFixture(`<table hidden>${row}</table><table style="display:none">${row}</table>`),
	);
	await page.setContent(result.html);
	const tables = await page
		.locator("table")
		.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).display));
	const png = await render("png", result.html, new AbortController().signal);
	expect({ tables, visible: await hasRedPixel(page, png) }).toStrictEqual({ tables: ["none", "none"], visible: false });
});

const code = `${"word ".repeat(80)}<span style="background:red">End</span></pre>`;
const codeStyle = "<style>pre { width:6ch; line-height:20px; font-family:monospace }</style>";
for (const [kind, selector, source] of [
	[
		"code with class styling",
		"pre",
		`${codeStyle}<style>.sample { overflow:auto; white-space:pre }</style><pre class="sample">${code}`,
	],
	["code with inline styling", "pre", `${codeStyle}<pre style="overflow:auto;white-space:pre">${code}`],
	[
		"a height-limited code sample before a drawing",
		"pre",
		`<pre style="max-height:60px;overflow:auto;line-height:20px">${"line\n".repeat(40)}<span style="background:red">End</span></pre>
		<svg width="500" height="820"><rect width="500" height="820" fill="blue"/></svg>`,
	],
	[
		"a scrolling section",
		"section",
		`<style>p{margin:0;line-height:16px}</style><section style="height:60px;overflow:auto">${"<p>Paragraph</p>".repeat(101)}<p style="background:red">End</p></section>`,
	],
] as const) {
	test(`PNG and PDF show the end of ${kind}`, async ({ page }) => {
		const { html: copy } = await transformStaticHtml(publishedPreviewFixture(source));
		await page.setContent(copy);
		expect(
			await page
				.locator(selector)
				.evaluate(
					(element) => element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight,
				),
		).toBe(true);
		const png = await render("png", copy, new AbortController().signal);
		const endVisible = await hasRedPixel(page, png);
		const pdf = Buffer.from(await render("pdf", copy, new AbortController().signal));
		const pages = pdf.toString("latin1").match(/\/Type \/Page\b/gu);
		expect({ endVisible, pages }).toStrictEqual({ endVisible: true, pages: ["/Type /Page", "/Type /Page"] });
	});
}

test("PNG aligns a page gradient below the expanded export details", async ({ page }) => {
	const result = await transformStaticHtml(
		publishedPreviewFixture(
			`<style>html{height:100%}body{margin:0;background:linear-gradient(red 40px,white 40px)}</style>
			<script></script><div style="height:40px"></div><div style="height:760px;background:white"></div>`,
		),
	);
	const png = await render("png", result.html, new AbortController().signal);
	expect(await hasRedPixel(page, png)).toBe(true);
});

test("PNG includes an expanded section at the end of a viewport-height page", async ({ page }) => {
	const result = await transformStaticHtml(
		publishedPreviewFixture(
			`<style>html,body{height:100%;margin:0}</style><div style="height:80px;overflow:auto">
		<div style="height:1000px"></div><p style="background:red">End</p></div>`,
		),
	);
	const png = await render("png", result.html, new AbortController().signal);
	expect(await hasRedPixel(page, png)).toBe(true);
});

for (const [kind, bars] of [
	[
		"CSS",
		`<div style="height:20%;width:40px;background:red"></div>
		<div style="height:80%;width:40px;background:red"></div>`,
	],
	[
		"CSS with an aspect ratio",
		`<div style="height:20%;width:40px;aspect-ratio:1/3;background:red"></div>
		<div style="height:80%;width:40px;aspect-ratio:1/3;background:red"></div>`,
	],
	[
		"SVG",
		`<svg height="20%" width="40"><rect width="100%" height="100%" fill="red"/></svg>
		<svg height="80%" width="40"><rect width="100%" height="100%" fill="red"/></svg>`,
	],
] as const) {
	test(`PNG preserves the heights of bars in a scrolling chart drawn in ${kind}`, async ({ page }) => {
		const result = await transformStaticHtml(
			publishedPreviewFixture(`<section style="height:200px;overflow:auto">
				<div style="height:100%;display:flex;align-items:end">${bars}</div><p>End</p></section>`),
		);
		const png = await render("png", result.html, new AbortController().signal);
		const columns = await redPixelsByColumn(page, png);
		expect([columns[20], columns[60]]).toStrictEqual([40, 160]);
	});
}

const tallContent = '<div style="height:400px"></div><p style="background:red">End</p>';
for (const [kind, source] of [
	[
		"a percentage-height drawing in a scrolling section",
		`<section style="height:200px;overflow:auto"><svg width="100%" height="100%">
			<rect x="10" y="175" width="50" height="10" fill="red"/><text x="100" y="175">Hello</text>
		</svg><p>End</p></section>`,
	],
	[
		"a panel inside a fractional width",
		`<div style="width:50.1%;overflow:hidden"><section style="height:80px;overflow:auto">${tallContent}</section></div>`,
	],
	[
		"a flex column beside another panel",
		`<main style="display:flex">
		<section style="height:80px;overflow:auto">${tallContent}</section>
		<div style="background:blue">Next</div></main>`,
	],
	[
		"a scrolling panel with space below its flex column",
		`<main style="display:flex">
			<div style="height:80px"><section style="height:80px;overflow:auto">${tallContent}</section></div>
			<div style="height:500px;background:blue">Next</div>
		</main>`,
	],
	[
		"nested scroll areas",
		`<section style="height:60px;overflow:auto">
		<div style="height:80px;overflow:auto">${tallContent}</div>
		<p>Next</p></section>`,
	],
	[
		"a scrolling panel in a two-column grid",
		`<main style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
			<section style="height:40px;overflow:auto"><p style="height:120px">History</p><p style="background:red">End</p></section>
			<div>Two</div><div>Three</div><div>Four</div>
		</main>`,
	],
	[
		"an expanded section after wrapped inline text",
		`<main><strong>Intro</strong> ${"Some text ".repeat(60)}
		<section style="height:80px;overflow:auto">${tallContent}</section></main>`,
	],
	[
		"an automatic grid row",
		`<main style="display:grid;grid-template-rows:auto 600px">
		<section style="height:80px;overflow:auto">${tallContent}</section>
		<div style="background:blue">Next</div></main>`,
	],
] as const) {
	test(`PNG shows the end of ${kind}`, async ({ page }) => {
		const result = await transformStaticHtml(publishedPreviewFixture(source));
		const png = await render("png", result.html, new AbortController().signal);
		expect(await hasRedPixel(page, png)).toBe(true);
	});
}

test("PNG keeps deliberately cropped content hidden", async ({ page }) => {
	const result = await transformStaticHtml(
		publishedPreviewFixture(
			'<div style="height:80px;overflow:hidden"><div style="height:400px"></div><p style="background:red">End</p></div>',
		),
	);
	const png = await render("png", result.html, new AbortController().signal);
	expect(await hasRedPixel(page, png)).toBe(false);
});

for (const [kind, source] of [
	[
		"a scroll area still clips content",
		'<section style="width:80px;overflow:auto"><p style="width:320px">Read on</p></section>',
	],
	[
		"the next grid row covers a scrolling section",
		`<main style="display:grid;grid-template-rows:80px 600px">
		<section style="overflow:auto">${tallContent}</section>
		<div style="background:blue">Next</div></main>`,
	],
	[
		"the next grid row covers a nested scrolling section",
		`<main style="display:grid;grid-template-rows:80px 600px;align-items:start">
		<div><section style="height:80px;overflow:auto">${tallContent}</section></div>
		<div style="height:600px;background:blue">Next</div></main>`,
	],
	[
		"a grid row of text overlaps an expanded section",
		`<main style="display:grid;grid-template-rows:80px 600px;align-items:start">
		<section style="height:80px;overflow:auto">${tallContent}</section>
		Next</main>`,
	],
	[
		"a top-aligned section expands beyond its grid row",
		`<main style="display:grid;grid-template-rows:80px 600px;align-items:start">
		<section style="height:80px;overflow:auto">${tallContent}</section>
		<div style="height:600px;background:blue">Next</div></main>`,
	],
	[
		"an expanded section overlaps the following drawing",
		`<div style="height:80px;overflow:visible"><div style="height:80px;overflow:auto">
		<div style="height:400px"></div><p style="background:red">End</p></div></div>
		<svg width="500" height="400"><rect width="500" height="400" fill="blue"/></svg>`,
	],
	[
		"a centred grid item expands above the page",
		`<main style="display:grid;grid-template-rows:80px;align-items:center"><section style="height:80px;overflow:auto">${tallContent}</section></main>`,
	],
	[
		"expanding a scrolling section collapses a drawing in the same flex column",
		`<main style="display:flex;flex-direction:column;height:400px">
		<section style="height:80px;overflow:auto"><div style="height:450px">History</div></section>
		<svg style="flex:1;min-height:0" viewBox="0 0 100 100"><rect width="100" height="100" fill="red"/></svg></main>`,
	],
	[
		"expanding a scrolling section shrinks a drawing below its last row",
		`<main style="display:grid;grid-template-rows:auto 1fr;height:400px">
		<section style="height:80px;overflow:auto"><div style="height:360px">History</div></section>
		<svg style="height:100%;min-height:0"><rect y="280" width="100" height="20" fill="red"/></svg></main>`,
	],
	[
		"a flex item expands above the page",
		`<main style="display:flex;height:80px;align-items:end"><section style="height:80px;overflow:auto">${tallContent}</section></main>`,
	],
	[
		"an expanded section pushes a heading behind the export notice",
		`<main style="display:flex;flex-direction:column;justify-content:end;height:300px">
		<h2 style="flex:none;margin:0">Heading</h2>
		<section style="flex:none;height:50px;overflow:auto"><div style="height:300px">History</div></section></main>`,
	],
	[
		"an expanded section pushes text above its clipping ancestor",
		`<main style="margin-top:200px;display:flex;flex-direction:column;justify-content:end;height:300px;overflow:hidden">
		Heading
		<section style="flex:none;height:50px;overflow:auto"><div style="height:300px">History</div></section></main>`,
	],
	[
		"a taller sibling masks the overflow of an expanded section",
		`<main style="display:flex;height:80px;overflow:hidden"><section style="height:80px;overflow:auto">${tallContent}</section><aside style="height:600px">Side</aside></main>`,
	],
	[
		"an expanded section overflows a fixed-height parent",
		`<div style="height:80px;overflow:hidden"><div style="height:80px;overflow:auto">
		<div style="height:400px"></div><p style="background:red">End</p></div></div>`,
	],
] as const) {
	test(`Capture recommends static HTML when ${kind}`, async () => {
		const result = await transformStaticHtml(publishedPreviewFixture(source));
		await expect(render("png", result.html, new AbortController().signal)).rejects.toThrow(
			"Some content may be cut off. Download static HTML to see the whole page.",
		);
	});
}

for (const [format, size] of [
	["png", "height:30000px"],
	["pdf", "width:3000px"],
] as const) {
	test(`${format} refuses oversized content and removes the temporary profile`, async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-render-"));
		const isolated = nodeRenderExport(root.path, process.env["ARTEFACTS_TEST_BROWSER_EXECUTABLE"]);
		await expect(
			isolated(format, `<!doctype html><div style="${size}">Published</div>`, new AbortController().signal),
		).rejects.toBeInstanceOf(ExportSizeError);
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});
}
