import { Buffer } from "node:buffer";
import { pathToFileURL } from "node:url";

import { expect, test } from "@playwright/test";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { loadOfflineLibraries } from "../../src/offline-libraries/catalogue.ts";
import { startInteractivePreview } from "../../src/server/interactive-preview.ts";
import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

test(
	"interactive HTML opens offline and needs activation on every run",
	{ tag: "@offline" },
	async ({ browser, page: shell }, info) => {
		const snapshot = publishedPreviewFixture(
			`<!doctype html><html lang="en"><head>
<link data-artefact-library="katexCss"><link rel="preload" as="style" href="theme.css" onload="this.onload=null;this.rel='stylesheet'">
<link rel="modulepreload" href="js/start.mjs">
<link rel="preload" as="script" href="js/plot+labels@2.js">
<script data-artefact-library="d3"></script>
</head><body><h1>Résumé</h1><img alt="Swatch" src="images/£%20red.png">
<input type="IMAGE" alt="Choose" src="images/£%20red.png">
<video poster="images/£%20red.png"></video>
<button>Sum</button><output>Pending</output>
<script src="js/plot+labels@2.js"></script>
<script>document.querySelector("output").textContent = "Loaded"</script>
<p id="external"></p><p id="inline"></p>
<script type="module" src="js/start.mjs"></script>
<script type="module">
	import { next } from "./shared.js";
	document.querySelector("#inline").textContent = next();
</script></body></html>`,
			[
				{
					path: "js/start.mjs",
					mediaType: "text/javascript",
					data: `import { next, heading } from "./tools/table.js";
export const label = "Table";
document.querySelector("#external").textContent += heading() + next();`,
				},
				{
					path: "js/tools/table.js",
					mediaType: "text/javascript",
					data: `import { label } from "../start.mjs";
export { next } from "../../shared.js";
export function heading() { return label; }`,
				},
				{
					path: "shared.js",
					mediaType: "text/javascript",
					data: "let count = 0; export function next() {return ++count}",
				},
				{ path: "unused.js", mediaType: "text/javascript", data: "import './missing.js'" },
				{ path: "theme.css", mediaType: "text/css", data: "h1{font-size:31px}" },
				{
					path: "images/£ red.png",
					mediaType: "image/png",
					data: Buffer.from(
						"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
						"base64",
					),
				},
				{
					path: "js/plot+labels@2.js",
					mediaType: "text/javascript",
					data: `document.querySelector("button").onclick = async () => {
	const fonts = await document.fonts.load("16px KaTeX_Main");
	document.querySelector("output").textContent = JSON.stringify([
		d3.sum([20, 22]), fonts.length, window.origin, document.referrer, typeof piData
	]);
}`,
				},
			],
		);
		const { files } = await loadOfflineLibraries();
		const libraryBundleId = parseCaptureInventory(files.inventory).digest;
		const path = info.outputPath("report.html");
		const { ref } = snapshot.version;
		const viewer = await startNodeInertPreview(ref, {
			readPublished: () => Promise.resolve({ ...snapshot, version: { ...snapshot.version, libraryBundleId } }),
			readLibraries: () => Promise.resolve(files),
			startInteractivePreview,
		});
		try {
			await shell.goto(viewer.url);
			await shell.getByText("Export", { exact: true }).click();
			const link = shell.getByRole("link", { name: "Download interactive HTML (version 1)" });
			await expect(link).toHaveAccessibleDescription(/weaker isolation.*network.*Run/iu);
			const pending = shell.waitForEvent("download");
			await link.press("Enter");
			const download = await pending;
			expect(download.suggestedFilename()).toBe("Published source-v1-interactive.html");
			await download.saveAs(path);
		} finally {
			await viewer.close();
		}

		const context = await browser.newContext({ offline: true, viewport: { width: 320, height: 640 } });
		try {
			const requests: string[] = [];
			context.on("request", (request) => {
				requests.push(request.url());
			});
			const page = await context.newPage();
			const url = pathToFileURL(path).href;
			await page.goto(url);
			const run = page.getByRole("button", { name: "Run", exact: true });
			await expect(run).toHaveAccessibleDescription(/weaker isolation.*network/iu);
			await expect(page.getByText("Library notices", { exact: true })).toBeVisible();
			await expect(page.locator("iframe")).toHaveCount(0);
			await run.dispatchEvent("click");
			await expect(page.locator("iframe")).toHaveCount(0);
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

			await run.press("Enter");
			const dialog = page.getByRole("dialog");
			const frame = dialog.frameLocator("iframe");
			await expect(dialog.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts");
			await expect(frame.getByRole("heading", { name: "Résumé" })).toHaveCSS("font-size", "31px");
			const swatch = frame.getByRole("img", { name: "Swatch" });
			await expect(swatch).toHaveJSProperty("naturalWidth", 1);
			const image = await swatch.getAttribute("src");
			await expect(frame.getByRole("button", { name: "Choose" })).toHaveJSProperty("src", image);
			await expect(frame.locator("video")).toHaveJSProperty("poster", image);
			const output = frame.locator("output");
			await expect(output).toHaveText("Loaded");
			await expect(frame.locator("#external")).toHaveText("Table1");
			await expect(frame.locator("#inline")).toHaveText("2");
			await frame.getByRole("button", { name: "Sum" }).click();
			await expect(output).toHaveText(JSON.stringify([42, 1, "null", "", "undefined"]));
			await dialog.getByRole("button", { name: "Close" }).click();
			await expect(run).toBeFocused();
			await expect(page.locator("iframe")).toHaveCount(0);
			await run.click();
			await expect(output).toHaveText("Loaded");
			await page.reload();
			await expect(run).toBeVisible();
			await expect(page.locator("iframe")).toHaveCount(0);
			expect(requests).toStrictEqual([url, url]);
		} finally {
			await context.close();
		}
	},
);

for (const { markup, reason } of [
	{ markup: '<script src="../libraries/pi-data.js"></script>', reason: "This page needs Pi for local documents." },
	{
		markup: '<script src="missing.js"></script>',
		reason: "Interactive HTML requires local assets from the published version.",
	},
]) {
	test(`Export explains why scripts cannot be bundled: ${markup}`, async ({ page }) => {
		const snapshot = publishedPreviewFixture(`<h1>Report</h1>${markup}`);
		const viewer = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve({ ...snapshot, version: { ...snapshot.version, appData: true } }),
			readLibraries: () => Promise.reject(new Error("Unexpected library read")),
			startInteractivePreview,
		});
		try {
			await page.goto(viewer.url);
			await page.getByText("Export", { exact: true }).click();
			await expect(page.getByText(reason, { exact: false })).toBeVisible();
			await expect(page.getByRole("link", { name: /Download interactive HTML/u })).toHaveCount(0);
			await expect(page.getByRole("link", { name: /Download static HTML/u })).toBeVisible();
		} finally {
			await viewer.close();
		}
	});
}

test("With JavaScript disabled, Export explains the requirement and offers static HTML", async ({ browser }) => {
	const snapshot = publishedPreviewFixture("<h1>Report</h1>");
	const viewer = await startNodeInertPreview(snapshot.version.ref, {
		readPublished: () => Promise.resolve(snapshot),
		readLibraries: () => Promise.reject(new Error("Unexpected library read")),
		startInteractivePreview,
	});
	await using context = await browser.newContext({ javaScriptEnabled: false });
	try {
		const page = await context.newPage();
		await page.goto(viewer.url);
		await page.getByText("Export", { exact: true }).click();
		await expect(
			page.getByRole("status").filter({ hasText: "Enable JavaScript to check interactive HTML." }),
		).toBeVisible();
		await expect(page.getByRole("link", { name: /Download static HTML/u })).toBeVisible();
	} finally {
		await viewer.close();
	}
});
