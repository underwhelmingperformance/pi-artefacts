import { Buffer } from "node:buffer";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { expect, test } from "@playwright/test";
import type { Page, FrameLocator, Locator } from "@playwright/test";

import { newOperationId } from "../../src/api/identifiers.ts";
import { transformStaticHtml } from "../../src/export/static-html.ts";
import type { CheckedPublishedSnapshot } from "../../src/server/inert-preview.ts";
import { startInteractivePreview } from "../../src/server/interactive-preview.ts";
import { startNodeInertPreview, startNodeReviewableInertPreview } from "../../src/server/node-inert-preview.ts";
import { CheckUnavailableError } from "../../src/service/preview-checks.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

const unexpected = () => Promise.reject(new Error("Unexpected private access"));

test("Export downloads only the opening publication from a reviewable viewer", async ({ page }) => {
	const entry = publishedPreviewFixture('<h1>First edition</h1><script>document.title = "Runtime";</script>', [
		{ path: "notes.txt", mediaType: "text/plain", data: "Companion source" },
	]);
	const snapshot = { ...entry, version: { ...entry.version, title: "../Éclipse: 午後 / 太阳", appData: true } };
	const viewer = await startNodeReviewableInertPreview(
		snapshot.version.ref,
		{ readPublished: () => Promise.resolve(snapshot) },
		{
			monotonicNow: () => 0,
			scheduleExpiry: () => () => {},
			newOperationId,
			run: unexpected,
			grantPageData: unexpected,
		},
	);
	try {
		await page.setViewportSize({ width: 320, height: 640 });
		await page.goto(viewer.url);
		await page.getByRole("button", { name: "Exact source" }).click();
		await page.getByRole("link", { name: "notes.txt" }).click();
		const source = page.getByRole("region", { name: "Published source" });
		await expect(source).toHaveText("Companion source");
		const disclosure = page.getByText("Export", { exact: true });
		await expect(disclosure).toBeVisible();
		await disclosure.press("Enter");
		const link = page.getByRole("link", { name: "Download static HTML (version 1)" });
		await expect(link).toHaveAccessibleDescription(/index.html.*scripts.*comments.*app data/iu);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		await page.keyboard.press("Tab");
		await expect(link).toBeFocused();
		const pending = page.waitForEvent("download");
		await page.keyboard.press("Enter");
		const download = await pending;
		const expected = await transformStaticHtml(snapshot);
		expect({
			filename: download.suggestedFilename(),
			html: await readFile(await download.path(), "utf8"),
		}).toStrictEqual({
			filename: "Éclipse 午後 太阳-v1.html",
			html: expected.html,
		});
		await expect(source).toHaveText("Companion source");
	} finally {
		await viewer.close();
	}
});

test("the authored parent can choose which table to show", { tag: "@offline" }, async ({ page }) => {
	const source = `<style>main > * {display:none}main > table.active {display:table} main > .active > tbody {color:navy}</style>
		<main><table><tr><td>Previous</td></tr></table><table class="active"><tr><td>Current</td></tr></table></main>`;
	const result = await transformStaticHtml(publishedPreviewFixture(source));
	await page.setContent(result.html);
	await expect(page.getByText("Previous")).toBeHidden();
	await expect(page.getByText("Current")).toBeVisible();
	await expect(page.getByText("Current")).toHaveCSS("color", "rgb(0, 0, 128)");
});

test("narrow previews scroll wide tables without shrinking columns or distorting images", async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 640 });
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
		"base64",
	);
	const snapshot = publishedPreviewFixture(
		`<style>table {width:100%}</style>
		<div style="overflow:hidden"><div style="overflow-x:auto"><table><tr>${"<td>£12.50</td>".repeat(20)}</tr></table></div></div>
		<table><tr><td>A</td><td>B</td></tr></table><pre>${"abc ".repeat(80)}</pre>
		<img src="red.png" alt="Red swatch" width="720" height="720">
		<img src="red.png" alt="Banner" width="50" height="20">
		<img src="red.png" alt="Badge" height="40">`,
		[{ path: "red.png", mediaType: "image/png", data: png }],
	);
	const viewer = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(viewer.url);
		const preview = page.frameLocator("#rendition-viewport iframe");
		await expect(preview.getByRole("img", { name: "Red swatch" })).toBeVisible();
		expect(
			await preview.locator("body").evaluate((body) => {
				const [wide, narrow] = body.querySelectorAll("table");
				const image = body.querySelector("img")!;
				const last = wide!.querySelector("td:last-child")!;
				last.scrollIntoView({ inline: "end" });
				const column = narrow!.querySelector("td:last-child")!;
				return {
					reachesEnd:
						last.getBoundingClientRect().right <= document.documentElement.clientWidth && window.scrollX === 0,
					fillsRow:
						column.getBoundingClientRect().right > narrow!.getBoundingClientRect().left + narrow!.clientWidth / 2,
					small: [...body.querySelectorAll("img")].slice(1).map((node) => [node.clientWidth, node.clientHeight]),
					square: image.clientWidth === image.clientHeight,
					fits: image.clientWidth <= document.documentElement.clientWidth,
				};
			}),
		).toStrictEqual({
			reachesEnd: true,
			fillsRow: true,
			small: [
				[50, 20],
				[40, 40],
			],
			square: true,
			fits: true,
		});
		await expect(preview.locator("pre")).toHaveCSS("overflow", "auto");
	} finally {
		await viewer.close();
	}
});

for (const [width, mount] of [
	[320, ""],
	[390, "<svg><title>Totals</title></svg>"],
	[412, "<p hidden style='display:block'>Visible</p>"],
	[450, "<p style='display:none'>Loading</p>"],
] as const) {
	test(`A page with scripts and ${mount || "an empty main"} explains Run and the static copy before download`, async ({
		page,
		browser,
	}) => {
		const snapshot = publishedPreviewFixture(
			`<main id="app">${mount}</main><script>document.querySelector("main").textContent = "Total: 283";</script>`,
		);
		const viewer = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			readLibraries: unexpected,
			startInteractivePreview,
		});
		try {
			await page.setViewportSize({ width, height: 844 });
			await page.goto(viewer.url);
			await expect(page.getByText("Scripts off · Use Run for interaction")).toBeVisible();
			const access = page.getByText("Read-only", { exact: true });
			await expect(access).toBeVisible();
			await access.click();
			await expect(page.getByText(/selects v1 of this artefact/u)).toBeVisible();
			const request = page.getByText(
				`Attach ${snapshot.version.ref.artefactId} v1 as a separate reference for review. Keep my working draft unchanged.`,
			);
			await expect(request).toBeHidden();
			await page.getByText("Show the exact request for Pi").click();
			await expect(request).toBeVisible();
			await access.click();
			await expect(page.frameLocator("#rendition-viewport iframe").getByText(/Static copy/u)).toBeHidden();
			expect(
				await page.locator("header h1, header .version").evaluateAll((nodes) =>
					nodes.map((node) => {
						const range = document.createRange();
						range.selectNodeContents(node.firstElementChild ?? node);
						return { fits: node.scrollWidth <= node.clientWidth, lines: range.getClientRects().length };
					}),
				),
			).toStrictEqual([
				{ fits: true, lines: 1 },
				{ fits: true, lines: 1 },
			]);
			await page.getByRole("button", { name: "Run", exact: true }).click();
			await expect(
				page.getByRole("dialog").frameLocator("iframe").frameLocator("iframe").getByText("Total: 283"),
			).toBeVisible();
			await page.getByRole("button", { name: "Close", exact: true }).click();
			await page.getByText("Export", { exact: true }).click();
			const link = page.getByRole("link", { name: /Download static HTML/u });
			await expect(link).toHaveAccessibleDescription(/ask Pi to add a static version/u);
			await expect(page.getByRole("link", { name: /Download interactive HTML/u })).toBeVisible();
			const download = page.waitForEvent("download");
			await link.click();
			await using offline = await browser.newContext({ offline: true });
			const saved = await offline.newPage();
			const file = await download;
			await saved.setContent(await readFile(await file.path(), "utf8"));
			await expect(saved.locator("body > header summary")).toHaveText(
				"Published source · Version 1 · Static copy · Scripts off · Export details",
			);
			await saved.locator("body > header summary").click();
			await expect(saved.getByText("Authored scripts and library-generated output are omitted.")).toBeVisible();
		} finally {
			await viewer.close();
		}
	});
}

test("Static HTML opens offline after the viewer closes", { tag: "@offline" }, async ({ browser, page }, info) => {
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
		"base64",
	);
	const snapshot = publishedPreviewFixture(
		'<h1>Palette</h1><img src="red.png" alt="Red swatch"><script>document.body.replaceChildren()</script>',
		[{ path: "red.png", mediaType: "image/png", data: png }],
	);
	const path = info.outputPath("palette.html");
	const viewer = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(viewer.url);
		await page.getByText("Export", { exact: true }).click();
		const pending = page.waitForEvent("download");
		await page.getByRole("link", { name: "Download static HTML (version 1)" }).click();
		const download = await pending;
		await download.saveAs(path);
	} finally {
		await viewer.close();
	}

	const context = await browser.newContext({ offline: true });
	try {
		const requests: string[] = [];
		context.on("request", (request) => {
			requests.push(request.url());
		});
		const saved = await context.newPage();
		const url = pathToFileURL(path).href;
		await saved.goto(url);
		await expect(saved.getByRole("heading", { name: "Palette" })).toBeVisible();
		const details = saved.getByText("Published source · Version 1 · Static copy · Scripts off · Export details", {
			exact: true,
		});
		await expect(details).toBeVisible();
		const warning = saved.getByText("Authored scripts and library-generated output are omitted.");
		await expect(warning).toBeHidden();
		await details.press("Enter");
		await expect(warning).toBeVisible();
		await expect(saved.locator("body")).not.toContainText(snapshot.version.sha256);
		await details.press("Enter");
		await expect(warning).toBeHidden();
		await expect(saved.getByRole("img", { name: "Red swatch" })).toHaveJSProperty("naturalWidth", 1);
		await expect(saved.locator("script")).toHaveCount(0);
		expect(requests).toStrictEqual([url]);
	} finally {
		await context.close();
	}
});

test("The offline copy of a paragraph has no warnings", { tag: "@offline" }, async ({ browser }, info) => {
	const snapshot = publishedPreviewFixture("<p>The Moon passes between Earth and the Sun.</p>");
	const path = info.outputPath("paragraph.html");
	const result = await transformStaticHtml(snapshot);
	await writeFile(path, result.html);
	await using offline = await browser.newContext({ offline: true });
	const page = await offline.newPage();
	await page.goto(pathToFileURL(path).href);
	await expect(page.getByRole("banner")).toHaveText("Published source · Version 1 · Static copy");
	await expect(page.getByRole("paragraph")).toHaveText("The Moon passes between Earth and the Sun.");
	await expect(page.locator("details")).toHaveCount(0);
});

test(
	"Static exports retain the document layout, hidden SVG layers and direct image children",
	{ tag: "@offline" },
	async ({ browser }, info) => {
		const source = `<!doctype html><html class="night" style="--moon:navy"><head>
	<style type="text/plain">p { display:none }</style>
	<style>
		html.night body.sheet { gap:11px }
		.sheet { display:grid }
		.sheet > svg { width:125px }
		html p { font-weight:700; --label: "x;display:none;xx"; color:var(--moon) }
		section > img { width:75px }
	</style></head><body class="sheet">
	<p>Totality</p>
	<svg viewBox="0 0 100 100"><circle r="30" cx="50" cy="50"/><rect display="none" width="100" height="100"/></svg>
	<img src="pixel.png" alt="Original" width="50" height="20">
	<section><img src="pixel.png" alt="Larger" width="50"></section></body></html>`;
		const data = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
			"base64",
		);
		const result = await transformStaticHtml(
			publishedPreviewFixture(source, [{ path: "pixel.png", mediaType: "image/png", data }]),
		);
		const path = info.outputPath("layered.html");
		await writeFile(path, result.html);
		await using offline = await browser.newContext({ offline: true });
		const page = await offline.newPage();
		await page.goto(pathToFileURL(path).href);
		expect(
			await page.locator("article").evaluate((content) => {
				const style = (selector: string) => getComputedStyle(content.querySelector(selector)!);
				const paragraph = style("p");
				const layout = style(".sheet");
				const original = style('img[alt="Original"]');
				return {
					paragraph: [paragraph.display, paragraph.fontWeight, paragraph.color],
					layout: [layout.display, layout.gap],
					drawing: [style("svg").width, style("rect").display],
					images: [original.width, original.height, style('img[alt="Larger"]').width],
				};
			}),
		).toStrictEqual({
			paragraph: ["block", "700", "rgb(0, 0, 128)"],
			layout: ["grid", "11px"],
			drawing: ["125px", "none"],
			images: ["50px", "20px", "75px"],
		});
	},
);

async function paragraphBackground(
	page: Readonly<Pick<Page, "screenshot">>,
	paragraph: Readonly<Pick<Locator, "scrollIntoViewIfNeeded" | "evaluate">>,
) {
	await paragraph.scrollIntoViewIfNeeded();
	const image = await page.screenshot();
	return paragraph.evaluate(async (node, encoded) => {
		const bitmap = new Image();
		bitmap.src = `data:image/png;base64,${encoded}`;
		await bitmap.decode();
		const canvas = document.createElement("canvas");
		const context = canvas.getContext("2d")!;
		const line = node.getBoundingClientRect();
		context.drawImage(bitmap, -Math.floor(line.x + line.width / 2), -Math.floor(line.y + line.height / 2));
		return [...context.getImageData(0, 0, 1, 1).data];
	}, image.toString("base64"));
}

test(
	"An authored light page keeps readable text when the browser prefers dark colours",
	{ tag: "@offline" },
	async ({ browser }) => {
		const result = await transformStaticHtml(
			publishedPreviewFixture("<style>body { background: white }</style><p>Visible</p>"),
		);
		await using offline = await browser.newContext({ offline: true, colorScheme: "dark" });
		const page = await offline.newPage();
		await page.setContent(result.html);
		const paragraph = page.getByText("Visible");
		await expect(paragraph).toHaveCSS("color", "rgb(0, 0, 0)");
		expect(await paragraphBackground(page, paragraph)).toStrictEqual([255, 255, 255, 255]);
	},
);

test(
	"The exported root retains CSS specificity and sets the size of rem units",
	{ tag: "@offline" },
	async ({ browser }) => {
		const result = await transformStaticHtml(
			publishedPreviewFixture(`<style>
		:root { --moon: navy }
		html { --moon: white; font-size:20px; color:white }
		p { color:var(--moon); background:white; width:10rem }
	</style><p>Visible</p>`),
		);
		await using offline = await browser.newContext({ offline: true });
		const page = await offline.newPage();
		await page.setContent(result.html);
		expect(
			await page.getByText("Visible").evaluate((node) => {
				const style = getComputedStyle(node);
				return { colour: style.color, width: style.width };
			}),
		).toStrictEqual({ colour: "rgb(0, 0, 128)", width: "200px" });
		await expect(page.getByRole("banner")).toHaveCSS("color", "rgb(0, 0, 0)");
	},
);

for (const [kind, markup] of [
	["stylesheet", "<style>html{--panel:block}body{--panel:none;--space:24px}</style>"],
	["inline", '<html style="--panel:block"><body style="--panel:none;--space:24px">'],
] as const) {
	test(
		`Body variables stay below the root layout with ${kind} declarations`,
		{ tag: "@offline" },
		async ({ browser }) => {
			const source = `<!doctype html>${markup}<style>html{display:var(--panel);padding:var(--space,10px)}body{margin:0}p{margin:0}.alt{display:var(--panel)}</style>
		<p>Readable text</p><div class="alt">Alternative</div>`;
			const result = await transformStaticHtml(publishedPreviewFixture(source));
			await using offline = await browser.newContext({ offline: true });
			const page = await offline.newPage();
			await page.setContent(result.html);
			const paragraph = page.getByText("Readable text");
			await expect(paragraph).toBeVisible();
			expect(await paragraph.evaluate((node) => node.getBoundingClientRect().left)).toBe(10);
			await expect(page.getByText("Alternative")).toBeHidden();
		},
	);
}

for (const [kind, style] of [
	["flex", "body{min-height:100%;display:flex;flex-direction:column}svg{flex:1}"],
	["grid", "html{display:grid;place-items:center}"],
	[
		"minimum height",
		"html{height:auto;min-height:100%;display:grid}body{display:flex;flex-direction:column}svg{flex:1}",
	],
] as const) {
	test(`The exported page uses the viewport for its ${kind} layout`, { tag: "@offline" }, async ({ browser }) => {
		const source = `<!doctype html><style>html{height:100%}body{margin:0}svg{width:100%}${style}</style>
		<svg><circle cx="400" cy="300" r="90" fill="red"/></svg><p>Totality</p>`;
		const result = await transformStaticHtml(publishedPreviewFixture(source));
		await using offline = await browser.newContext({ offline: true, viewport: { width: 800, height: 600 } });
		const page = await offline.newPage();
		const layout = () =>
			page.locator("svg").evaluate((node) => {
				const bounds = node.getBoundingClientRect();
				const banner = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
				return { width: bounds.width, height: bounds.height, top: bounds.top - banner };
			});
		await page.setContent(source);
		const original = await layout();
		await page.setContent(result.html);
		expect(await layout()).toStrictEqual(original);
	});
}

for (const [label, content] of [
	["cropped content", '<main style="overflow:hidden">Start<div style="height:1600px"></div><p>End</p></main>'],
	["a tall sibling", '<main>Start</main><div style="height:1600px">End</div>'],
] as const) {
	test(`Percentage heights still use the viewport with ${label}`, { tag: "@offline" }, async ({ browser }) => {
		const source = `<!doctype html><style>html,body,main{height:100%;margin:0}</style>${content}`;
		const result = await transformStaticHtml(publishedPreviewFixture(source));
		await using offline = await browser.newContext({ offline: true, viewport: { width: 1280, height: 800 } });
		const page = await offline.newPage();
		const metrics = () =>
			page.locator("main").evaluate((node) => ({ height: node.clientHeight, scroll: node.scrollHeight }));
		await page.setContent(source);
		const original = await metrics();
		await page.setContent(result.html);
		expect(await metrics()).toStrictEqual(original);
	});
}

test(
	"The exported document resolves percentage heights against the viewport",
	{ tag: "@offline" },
	async ({ browser }) => {
		const result = await transformStaticHtml(
			publishedPreviewFixture(
				`<style>html,body{height:100%;margin:0}div{height:50%;background:red}</style><div></div>`,
			),
		);
		await using offline = await browser.newContext({ offline: true, viewport: { width: 793, height: 1122 } });
		const page = await offline.newPage();
		await page.setContent(result.html);
		expect(await page.locator("div").evaluate((node) => [node.clientWidth, node.clientHeight])).toStrictEqual([
			793, 561,
		]);
	},
);

test(
	"The static copy keeps link text and alternatives visible when paragraphs and spans are hidden",
	{ tag: "@offline" },
	async ({ browser }) => {
		const result = await transformStaticHtml(
			publishedPreviewFixture(`<style>span,p{display:none}a.label{color:navy}</style>
		<a class="label" href="chapter.html">Next</a><canvas aria-label="Chart"></canvas><img src="https://example.invalid/chart.png" alt="Key">
		<span>Hidden</span><p>Hidden</p>`),
		);
		await using offline = await browser.newContext({ offline: true });
		const page = await offline.newPage();
		await page.setContent(result.html);
		const link = page.getByText("Next", { exact: true });
		await expect(link).toHaveCSS("color", "rgb(0, 0, 128)");
		await expect(link).toBeVisible();
		await expect(page.getByText("Canvas visual omitted. Chart")).toBeVisible();
		await expect(page.getByText("Image omitted: Key")).toBeVisible();
		await expect(page.locator("article").getByText("Hidden").filter({ visible: true })).toHaveCount(0);
	},
);

for (const [kind, source] of [
	[
		"an explicit font size",
		`<div style="height:210px;overflow:hidden;font-size:16px">${"Line<br>".repeat(9)}<span>End</span></div>`,
	],
	[
		"the default monospace font",
		`<div style="height:auto;overflow:hidden;font-family:monospace">${"Line<br>".repeat(9)}<span>End</span></div>`,
	],
	[
		"an authored reset on an aside",
		`<style>*{box-sizing:border-box;margin:0;padding:0;border:0}aside{height:36px;overflow:hidden;line-height:18px}</style><aside>First<br>End</aside>`,
	],
] as const) {
	test(`The static copy fits a fixed-height panel with ${kind}`, { tag: "@offline" }, async ({ browser }) => {
		await using offline = await browser.newContext({ offline: true });
		const page = await offline.newPage();
		await page.setContent(source);
		const height = await page.locator("div,aside").evaluate((panel) => panel.clientHeight);
		const fixed = source.replace("height:auto", `height:${height}px`);
		const result = await transformStaticHtml(publishedPreviewFixture(fixed));
		const metrics = () =>
			page.locator("div,aside").evaluate((panel) => ({
				font: getComputedStyle(panel).fontFamily,
				size: getComputedStyle(panel).fontSize,
				lineHeight: getComputedStyle(panel).lineHeight,
				height: panel.clientHeight,
				contentHeight: panel.scrollHeight,
				fits: panel.scrollHeight <= panel.clientHeight,
			}));
		await page.setContent(fixed);
		const original = await metrics();
		expect(original.fits).toBe(true);
		await page.setContent(result.html);
		expect(await metrics()).toStrictEqual(original);
	});
}

for (const [kind, style] of [
	[
		"stylesheet",
		"<style>html{background:black;font-size:16px;display:grid;grid-template-columns:48em}body{background:white;max-width:520px;margin:0 auto;font-size:1.25em}</style>",
	],
	[
		"inline",
		'<html style="background:black;font-size:16px;display:grid;grid-template-columns:48em"><body style="background:white;max-width:520px;margin:0 auto;font-size:1.25em">',
	],
] as const) {
	test(
		`Body styles preserve the page margins and root grid with ${kind} declarations`,
		{ tag: "@offline" },
		async ({ browser }) => {
			const source = `<!doctype html>${style}<div style="width:520px"><p style="margin:0;color:white;margin-left:-100px;width:100px">Totality</p></div>`;
			const result = await transformStaticHtml(publishedPreviewFixture(source));
			await using offline = await browser.newContext({ offline: true, viewport: { width: 793, height: 1123 } });
			const page = await offline.newPage();
			const paragraph = page.getByText("Totality");
			const metrics = async () => ({
				left: await paragraph.evaluate((node) => node.getBoundingClientRect().left),
				background: await paragraphBackground(page, paragraph),
			});
			await page.setContent(source);
			const original = await metrics();
			await page.setContent(result.html);
			expect(await metrics()).toStrictEqual(original);
		},
	);
}

test(
	"The end of a viewport-sized page keeps its own background below the export details",
	{ tag: "@offline" },
	async ({ browser }) => {
		const result = await transformStaticHtml(
			publishedPreviewFixture(
				`<!doctype html><style>html,body{height:100%;margin:0}html{background:white}
		body{display:flex;flex-direction:column;justify-content:end;background:black;color:white}</style><p>Totality</p>`,
			),
		);
		await using offline = await browser.newContext({ offline: true, viewport: { width: 1000, height: 800 } });
		const page = await offline.newPage();
		await page.setContent(result.html);
		const paragraph = page.getByText("Totality", { exact: true });
		await expect(paragraph).toHaveCSS("color", "rgb(255, 255, 255)");
		expect(await paragraphBackground(page, paragraph)).toStrictEqual([0, 0, 0, 255]);
	},
);

for (const [kind, extra] of [
	["a plain notice", ""],
	["export details", "<script></script>"],
] as const) {
	test(`A long title keeps the gradient aligned below ${kind}`, { tag: "@offline" }, async ({ browser }) => {
		const source = `<!doctype html><style>html{height:100%;background:linear-gradient(black 50%,white 50%)}
			body{margin:0;color:white}p{margin:0}</style>${extra}<div style="height:1150px"></div><p>Headline</p>`;
		const snapshot = publishedPreviewFixture(source);
		const title = "Chapter ".repeat(50).trimEnd();
		const result = await transformStaticHtml({ ...snapshot, version: { ...snapshot.version, title } });
		await using offline = await browser.newContext({ offline: true, viewport: { width: 320, height: 800 } });
		const page = await offline.newPage();
		const paragraph = page.getByText("Headline");
		await page.setContent(source);
		const original = await paragraphBackground(page, paragraph);
		await page.setContent(result.html);
		const banner = page.getByRole("banner");
		await expect(banner).toContainText(`${title} · Version 1 · Static copy`);
		expect(await paragraphBackground(page, paragraph)).toStrictEqual(original);
		expect(
			await banner.evaluate((node) => {
				const heading = node.querySelector("span")!;
				const label = heading.parentElement!;
				return {
					titleVisible: heading.clientWidth >= heading.clientHeight,
					fits: label.scrollWidth <= label.clientWidth,
				};
			}),
		).toStrictEqual({ titleVisible: true, fits: true });
		if (extra) {
			await banner.locator("summary").press("Enter");
			await expect(banner.getByText("Authored scripts and library-generated output are omitted.")).toBeVisible();
		}
	});
}

for (const [kind, markup] of [
	[
		"a font-relative gradient",
		"<style>body{font-size:1.5em;background:linear-gradient(black 20em,white 20em)}</style>",
	],
	["system colours", "<style>body{color-scheme:dark;color:CanvasText;background:Canvas}</style>"],
	["the current colour", "<style>body{color:navy;background:currentColor}</style>"],
	["a gradient", "<style>body{background:linear-gradient(black 50%,white 50%)}</style>"],
	["a translucent colour", '<body style="background-color:rgba(0,0,0,.5)!important">'],
	["a transparent root", "<style>html{background:var(--paper);--paper:#fff0}body{background:#0008}</style>"],
	["a root background reset", "<style>html{background:initial}body{background:#0008}</style>"],
	["a separate root background", "<style>html{background:navy}body{background:rgba(0,0,0,.5)}</style>"],
	[
		"a root gradient",
		"<style>html{background:linear-gradient(navy,navy);background-color:transparent}body{background:#0008}</style>",
	],
] as const) {
	test(`The body paints once with ${kind}`, { tag: "@offline" }, async ({ browser }) => {
		const source = `<!doctype html><style>html{height:100%}body{margin:0;color:white}</style>${markup}
			<div style="height:350px"></div><p style="margin:0">Headline</p>`;
		const result = await transformStaticHtml(publishedPreviewFixture(source));
		await using offline = await browser.newContext({ offline: true, viewport: { width: 1280, height: 800 } });
		const page = await offline.newPage();
		const paragraph = page.getByText("Headline");
		await page.setContent(source);
		const metrics = async () => ({
			background: await paragraphBackground(page, paragraph),
			font: await paragraph.evaluate((element) => getComputedStyle(element).fontSize),
		});
		const original = await metrics();
		await page.setContent(result.html);
		expect(await metrics()).toStrictEqual(original);
	});
}

for (const [kind, style] of [
	["stylesheet", "<style>html,body{height:100%;margin:0}body{background:black;color:white}</style>"],
	[
		"transparent root",
		"<style>html{background-color:rgba(0,0,0,0)}body{margin:0;height:60px;background:black;color:white}</style>",
	],
	[
		"transparent variable",
		"<style>html{background-color:var(--base);--base:transparent}body{margin:0;height:60px;background:black;color:white}</style>",
	],
	["separate root and body", "<style>html{background:white}body{margin:0;background:black;color:white}</style>"],
	["inline", '<html style="height:100%;margin:0"><body style="height:100%;margin:0;background:black;color:white">'],
] as const) {
	test(
		`The page background extends beyond the viewport with ${kind} styling`,
		{ tag: "@offline" },
		async ({ browser }) => {
			const source = `${style}<div style="height:1900px"></div><p>End</p>`;
			const result = await transformStaticHtml(publishedPreviewFixture(source));
			await using offline = await browser.newContext({ offline: true });
			const page = await offline.newPage();
			await page.setContent(result.html);
			const paragraph = page.getByText("End", { exact: true });
			await expect(paragraph).toHaveCSS("color", "rgb(255, 255, 255)");
			expect(await paragraphBackground(page, paragraph)).toStrictEqual([0, 0, 0, 255]);
		},
	);
}

test(
	"CSS comments do not turn a class selector into a descendant selector",
	{ tag: "@offline" },
	async ({ browser }) => {
		const result = await transformStaticHtml(
			publishedPreviewFixture(`<style>p/**/.folded{display:none} .note{display:n/**/one}</style>
		<p class="folded">Hidden</p><p><span class="folded">Visible</span></p><div class="note">Note</div>`),
		);
		await using offline = await browser.newContext({ offline: true });
		const page = await offline.newPage();
		await page.setContent(result.html);
		expect(
			await page.locator(".folded, .note").evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).display)),
		).toStrictEqual(["none", "inline", "block"]);
	},
);

for (const [kind, source] of [
	["stylesheet", "<style>html{font-size:150%!important}</style>"],
	["inline", '<html style="font-size:150%!important">'],
] as const) {
	test(`Relative root font sizes apply once with ${kind} declarations`, { tag: "@offline" }, async ({ browser }) => {
		const html = `${source}<p style="width:10rem">Example</p>`;
		const result = await transformStaticHtml(publishedPreviewFixture(html));
		await using offline = await browser.newContext({ offline: true });
		const page = await offline.newPage();
		const metrics = () =>
			page.locator("p").evaluate((node) => {
				const style = getComputedStyle(node);
				return { font: style.fontSize, width: style.width };
			});
		await page.setContent(html);
		const original = await metrics();
		await page.setContent(result.html);
		expect(await metrics()).toStrictEqual(original);
	});
}

test("Important display rules retain the active slide", { tag: "@offline" }, async ({ browser }) => {
	const result = await transformStaticHtml(
		publishedPreviewFixture(`<style>.slide{display:none}.slide.active{display:block!important}</style>
		<div class="slide">Previous</div><div class="slide active" style="display:none">Current</div>`),
	);
	await using offline = await browser.newContext({ offline: true });
	const page = await offline.newPage();
	await page.setContent(result.html);
	expect({
		warnings: result.warnings,
		slides: await page.locator(".slide").evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).display)),
	}).toStrictEqual({ warnings: [], slides: ["none", "block"] });
});

test("Overlapping content leaves the export details clickable", { tag: "@offline" }, async ({ browser }) => {
	const result = await transformStaticHtml(
		publishedPreviewFixture(
			'<div style="margin-top:-2rem;opacity:.99;background:black;height:10rem"></div><script></script>',
		),
	);
	await using offline = await browser.newContext({ offline: true });
	const page = await offline.newPage();
	await page.setContent(result.html);
	const summary = page.locator("summary");
	expect(
		await summary.evaluate((node) => {
			const { x, y, width, height } = node.getBoundingClientRect();
			return document.elementFromPoint(x + width / 2, y + height / 2) === node;
		}),
	).toBe(true);
	await summary.click();
	await expect(page.getByText("Authored scripts and library-generated output are omitted.")).toBeVisible();
});

test("Author selectors cannot match the export article as an ancestor", { tag: "@offline" }, async ({ browser }) => {
	const result = await transformStaticHtml(
		publishedPreviewFixture(`<style>article p {display:none}</style>
		<p>Visible</p><article><p>Hidden</p></article>`),
	);
	await using offline = await browser.newContext({ offline: true });
	const page = await offline.newPage();
	await page.setContent(result.html);
	expect(
		await page.locator("p").evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).display)),
	).toStrictEqual(["block", "none"]);
});

for (const [kind, html] of [
	["stylesheet", '<html class="dark"><style>html.dark {opacity:0; --size:20px; font-size:var(--size)}</style>'],
	["inline", '<html style="opacity:0; --size:20px; font-size:var(--size)">'],
] as const) {
	test(
		`A hidden root with ${kind} styling leaves the export details readable`,
		{ tag: "@offline" },
		async ({ browser }) => {
			const result = await transformStaticHtml(
				publishedPreviewFixture(
					`${html}<style>:root{color:navy} p{width:10rem}</style><p>Hidden</p><script>document.documentElement.style.opacity = 1;</script>`,
				),
			);
			await using offline = await browser.newContext({ offline: true });
			const page = await offline.newPage();
			await page.setContent(result.html);
			await page.locator("summary").press("Enter");
			expect(
				await page.evaluate(() => {
					const notice = document.querySelector("header p")!;
					const content = document.querySelector("article p")!;
					const visibility = { opacityProperty: true, visibilityProperty: true };
					return {
						warning: notice.textContent,
						notice: notice.checkVisibility(visibility),
						content: content.checkVisibility(visibility),
						width: getComputedStyle(content).width,
						colour: getComputedStyle(content).color,
					};
				}),
			).toStrictEqual({
				warning: "Authored scripts and library-generated output are omitted.",
				notice: true,
				content: false,
				width: "200px",
				colour: "rgb(0, 0, 128)",
			});
		},
	);
}

async function runningExample<Result>(
	page: Readonly<Pick<Page, "goto" | "getByRole" | "frameLocator">>,
	snapshot: CheckedPublishedSnapshot,
	inspect: (frame: FrameLocator) => Promise<Result>,
) {
	const viewer = await startNodeInertPreview(snapshot.version.ref, {
		readPublished: () => Promise.resolve(snapshot),
		readLibraries: unexpected,
		startInteractivePreview,
	});
	try {
		await page.goto(viewer.url);
		await page.getByRole("button", { name: "Run", exact: true }).click();
		const frame = page.frameLocator("#interactive-preview iframe").frameLocator("iframe");
		return await inspect(frame);
	} finally {
		await viewer.close();
	}
}

function diagramPresentation(drawing: Locator) {
	return drawing.evaluate((node) => ({
		shapes: Array.from(node.querySelectorAll("circle"), (circle) => ({
			x: circle.cx.baseVal.value,
			y: circle.cy.baseVal.value,
			radius: circle.r.baseVal.value,
			fill: getComputedStyle(circle).fill,
		})),
		gradient: Array.from(node.querySelectorAll("stop"), (stop) => ({
			offset: stop.offset.baseVal,
			colour: getComputedStyle(stop).stopColor,
		})),
	}));
}

test(
	"The offline eclipse keeps the displayed layout, drawing and explanation",
	{ tag: "@offline" },
	async ({ page, browser }, info) => {
		const snapshot = publishedPreviewFixture(
			`<!doctype html><link rel="stylesheet" href="layout.css">
	<style>:root { --sky: #102040 } .moon { fill: var(--sky) } .panel { background: var(--sky); color: white }</style>
	<figure class="panel"><svg role="img" viewBox="0 0 120 120" width="120" height="120" aria-labelledby="title" aria-describedby="description">
		<title id="title">Solar eclipse</title><desc id="description">The Moon covers the Sun.</desc>
		<defs><radialGradient id="halo"><stop offset="50%" stop-color="white"/><stop offset="100%" stop-color="#102040"/></radialGradient></defs>
		<circle cx="60" cy="60" r="60" fill="url(#halo)"/>
		<circle class="moon" cx="60" cy="60" r="30"/>
	</svg><figcaption>Totality begins when the Moon completely covers the Sun’s bright disc. The corona becomes visible.</figcaption></figure>
	<input type="range" aria-label="Moon position"><script>document.querySelector("input").oninput = event => document.querySelector(".moon").setAttribute("cx", event.target.value)</script>`,
			[
				{
					path: "layout.css",
					mediaType: "text/css",
					data: `.panel { display:grid; grid-template-columns:120px 1fr; gap:12px; padding:8px; align-items:center }
						/* Stack on narrow screens. */
						@media (max-width: 440px) { .panel { display:block } figcaption { margin-top:16px } }`,
				},
			],
		);
		const path = info.outputPath("eclipse.html");
		const diagram = await runningExample(page, snapshot, async (frame) => {
			await expect(frame.locator("figure")).toHaveCSS("display", "grid");
			const original = await diagramPresentation(frame.getByRole("img", { name: "Solar eclipse" }));
			await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
			await page.getByText("Export", { exact: true }).click();
			const pending = page.waitForEvent("download");
			await page.getByRole("link", { name: "Download static HTML (version 1)" }).click();
			const download = await pending;
			await download.saveAs(path);
			return original;
		});
		await using offline = await browser.newContext({ offline: true });
		const requests: string[] = [];
		offline.on("request", (request) => requests.push(request.url()));
		const saved = await offline.newPage();
		const url = pathToFileURL(path).href;
		await saved.goto(url);
		const drawing = saved.getByRole("img", { name: "Solar eclipse" });
		await expect(drawing).toHaveAccessibleDescription("The Moon covers the Sun.");
		await expect(saved.locator("figure")).toHaveCSS("display", "grid");
		await expect(saved.locator("figure")).toHaveCSS("gap", "12px");
		await expect(saved.locator(".moon")).toHaveCSS("fill", "rgb(16, 32, 64)");
		await expect(saved.locator("figcaption")).toHaveText(
			"Totality begins when the Moon completely covers the Sun’s bright disc. The corona becomes visible.",
		);
		await expect(saved.locator("script, input")).toHaveCount(0);
		expect(await diagramPresentation(drawing)).toStrictEqual(diagram);
		await expect(saved.locator("figcaption")).toHaveCSS("margin-top", "0px");
		await saved.setViewportSize({ width: 320, height: 640 });
		await expect(saved.locator("figure")).toHaveCSS("display", "block");
		await expect(saved.locator("figcaption")).toHaveCSS("margin-top", "16px");
		expect(requests).toStrictEqual([url]);
	},
);

test(
	"A static prototype pairs a canvas capture with the text generated during Run",
	{ tag: "@offline" },
	async ({ page, browser }, info) => {
		const snapshot = publishedPreviewFixture(`<!doctype html><main></main><script>
	const canvas = document.createElement('canvas');
	canvas.width = 80;
	canvas.height = 40;
	canvas.setAttribute('aria-label', 'North and south');
	const chart = canvas.getContext('2d');
	chart.fillStyle = 'navy';
	chart.fillRect(0, 0, 40, 40);
	chart.fillStyle = 'teal';
	chart.fillRect(40, 0, 40, 40);
	const caption = document.createElement('p');
	caption.textContent = 'North and south each account for half of sales.';
	document.querySelector('main').append(canvas, caption);
	</script>`);
		const path = info.outputPath("canvas.html");
		const pixels = await runningExample(page, snapshot, async (frame) => {
			const {
				source,
				pixels: original,
				png,
			} = await frame.locator("main").evaluate((node) => {
				const chart = node.querySelector("canvas")!;
				const copy = node.cloneNode(true);
				if (!(copy instanceof HTMLElement)) {
					throw new Error("Expected a chart and caption.");
				}
				const canvas = copy.querySelector("canvas")!;
				const image = document.createElement("img");
				image.alt = canvas.getAttribute("aria-label") ?? "";
				image.src = "chart.png";
				canvas.replaceWith(image);
				return {
					source: copy.outerHTML,
					png: chart.toDataURL().slice("data:image/png;base64,".length),
					pixels: [...chart.getContext("2d")!.getImageData(0, 0, chart.width, chart.height).data],
				};
			});
			const diagram = Buffer.from(png, "base64");
			const capture = publishedPreviewFixture(source, [{ path: "chart.png", mediaType: "image/png", data: diagram }]);
			const result = await transformStaticHtml(capture);
			await writeFile(path, result.html);
			return original;
		});
		await using offline = await browser.newContext({ offline: true });
		const saved = await offline.newPage();
		await saved.goto(pathToFileURL(path).href);
		await expect(saved.locator("main p")).toHaveText("North and south each account for half of sales.");
		await expect(saved.locator("script,canvas")).toHaveCount(0);
		const rendered = await saved.getByRole("img", { name: "North and south" }).evaluate(async (node) => {
			if (!(node instanceof HTMLImageElement)) {
				throw new Error("Expected a chart image.");
			}
			await node.decode();
			const canvas = document.createElement("canvas");
			canvas.width = node.naturalWidth;
			canvas.height = node.naturalHeight;
			const context = canvas.getContext("2d")!;
			context.drawImage(node, 0, 0);
			return [...context.getImageData(0, 0, canvas.width, canvas.height).data];
		});
		expect(rendered).toStrictEqual(pixels);
	},
);

test("Export explains when the static document is unavailable", async ({ page }) => {
	const snapshot = publishedPreviewFixture('<img src="missing.png">');
	const viewer = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(viewer.url);
		const disclosure = page.getByText("Export", { exact: true });
		await expect(disclosure).toBeVisible();
		await disclosure.press("Enter");
		await expect(page.getByText("Static HTML is unavailable for version 1.", { exact: true })).toBeVisible();
		await expect(page.getByRole("link", { name: /Download static HTML/u })).toHaveCount(0);
		await expect(page.getByRole("region", { name: "Published source" })).toHaveText('<img src="missing.png">');
	} finally {
		await viewer.close();
	}
});

for (const format of ["png", "pdf"] as const) {
	test(`Download ${format.toUpperCase()} of the static publication without leaving the viewer`, async ({ page }) => {
		const snapshot = publishedPreviewFixture('<h1>First edition</h1><script>document.title="Run"</script>');
		const renders: { format: string; html: string }[] = [];
		const bytes = Buffer.from([0, 128, 255]);
		const viewer = await startNodeReviewableInertPreview(
			snapshot.version.ref,
			{
				readPublished: () => Promise.resolve(snapshot),
				renderExport: (requested, html) => {
					renders.push({ format: requested, html });
					return Promise.resolve(bytes);
				},
			},
			{ monotonicNow: () => 0, scheduleExpiry: () => () => {}, newOperationId, run: unexpected },
		);
		try {
			await page.goto(viewer.url);
			await page.getByText("Export", { exact: true }).click();
			const action = page.getByRole("button", { name: `Download ${format.toUpperCase()}` });
			await expect(action).toHaveAccessibleDescription(/static.*Chromium/iu);
			expect(renders).toStrictEqual([]);
			const pending = page.waitForEvent("download");
			await action.press("Enter");
			const download = await pending;
			const expected = await transformStaticHtml(snapshot);
			expect({
				file: download.suggestedFilename(),
				bytes: await readFile(await download.path()),
				renders,
			}).toStrictEqual({
				file: `Published source-v1.${format}`,
				bytes,
				renders: [{ format, html: expected.html }],
			});
			await expect(action).toBeEnabled();
			await expect(page).toHaveURL(viewer.url);
		} finally {
			await viewer.close();
		}
	});
}

test("Cancel stops the render and an unavailable browser leaves static HTML accessible", async ({ page }) => {
	const snapshot = publishedPreviewFixture("<h1>Opening</h1>");
	const started = Promise.withResolvers<void>();
	const cancelled = Promise.withResolvers<void>();
	const viewer = await startNodeInertPreview(snapshot.version.ref, {
		readPublished: () => Promise.resolve(snapshot),
		renderExport: (format, _html, signal) => {
			if (format === "pdf") {
				return Promise.reject(new CheckUnavailableError("Install Chromium to export a PDF."));
			}
			const pending = Promise.withResolvers<Uint8Array>();
			signal.addEventListener(
				"abort",
				() => {
					cancelled.resolve();
					pending.reject(new Error("Cancelled"));
				},
				{ once: true },
			);
			started.resolve();
			return pending.promise;
		},
	});
	try {
		await page.goto(viewer.url);
		await page.getByText("Export", { exact: true }).click();
		const png = page.getByRole("button", { name: "Download PNG" });
		await png.press("Enter");
		await started.promise;
		const cancel = page.getByRole("button", { name: "Cancel export" });
		await expect(cancel).toBeFocused();
		await cancel.press("Enter");
		await cancelled.promise;
		await expect(png).toBeFocused();
		await expect(page.getByText("Export cancelled.", { exact: true })).toBeVisible();
		await page.getByRole("button", { name: "Download PDF" }).click();
		await expect(page.getByText("Install Chromium to export a PDF.", { exact: true })).toBeVisible();
		await expect(page.getByRole("link", { name: "Download static HTML (version 1)" })).toBeVisible();
	} finally {
		await viewer.close();
	}
});

test("grid tables keep their values under the correct city headings in Preview", async ({ page }) => {
	const snapshot = publishedPreviewFixture(
		`<style>main {display:grid;grid-template-columns:1fr 1fr}table{width:100%}</style>
		<main><strong>London</strong><strong>Paris</strong>
		<table hidden><tr><td>Draft</td></tr></table>
		<table style="order:2"><tr><td>£680</td></tr></table>
		<table style="order:1"><tr><td>£940</td></tr></table></main>`,
	);
	const viewer = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(viewer.url);
		const preview = page.frameLocator("#rendition-viewport iframe");
		await expect(preview.getByText("£680")).toBeVisible();
		expect(
			await preview.locator("main").evaluate((main) => {
				const [london, paris] = main.querySelectorAll("strong");
				const [, second, first] = main.querySelectorAll("table");
				return {
					london: london!.offsetLeft === first!.offsetLeft,
					paris: paris!.offsetLeft === second!.offsetLeft,
					sameRow: first!.offsetTop === second!.offsetTop,
				};
			}),
		).toStrictEqual({ london: true, paris: true, sameRow: true });
	} finally {
		await viewer.close();
	}
});
