import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { expect, test } from "@playwright/test";

import { newOperationId } from "../../src/api/identifiers.ts";
import { transformStaticHtml } from "../../src/export/static-html.ts";
import { startNodeInertPreview, startNodeReviewableInertPreview } from "../../src/server/node-inert-preview.ts";
import { CheckUnavailableError } from "../../src/service/preview-checks.ts";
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
		const details = saved.getByText("Static copy · Version 1 · Scripts off · Export details", { exact: true });
		await expect(details).toBeVisible();
		const digest = saved.getByText(snapshot.version.sha256, { exact: false });
		await expect(digest).toBeHidden();
		await details.press("Enter");
		await expect(digest).toBeVisible();
		await expect(saved.getByText("Authored scripts and library-generated output are omitted.")).toBeVisible();
		await details.press("Enter");
		await expect(digest).toBeHidden();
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
				file: `${snapshot.version.ref.artefactId}-v1.${format}`,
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
