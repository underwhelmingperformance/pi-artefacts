import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { expect, test } from "@playwright/test";

import { newOperationId } from "../../src/api/identifiers.ts";
import { transformStaticHtml } from "../../src/export/static-html.ts";
import { startNodeInertPreview, startNodeReviewableInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

const unexpected = () => Promise.reject(new Error("Unexpected private access"));

test("Export downloads only the opening publication from a reviewable viewer", async ({ page }) => {
	const entry = publishedPreviewFixture('<h1>First edition</h1><script>document.title = "Runtime";</script>', [
		{ path: "notes.txt", mediaType: "text/plain", data: "Companion source" },
	]);
	const snapshot = { ...entry, version: { ...entry.version, appData: true } };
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
			filename: `${snapshot.version.ref.artefactId}-v1.html`,
			html: expected.html,
		});
		await expect(source).toHaveText("Companion source");
	} finally {
		await viewer.close();
	}
});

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
		await expect(saved.getByRole("img", { name: "Red swatch" })).toHaveJSProperty("naturalWidth", 1);
		await expect(saved.locator("script")).toHaveCount(0);
		expect(requests).toStrictEqual([url]);
	} finally {
		await context.close();
	}
});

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
