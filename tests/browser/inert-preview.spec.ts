import { once } from "node:events";
import { createServer } from "node:http";

import { expect, test } from "@playwright/test";

import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture, sourceFragmentUrl } from "../server/published-preview-fixture.ts";

test("keyboard file selection shows one exact inert source and one unavailable message", async ({ page }) => {
	const css = "/* Published styles */\r\nbody > p { color: blue; }";
	const snapshot = publishedPreviewFixture("<h1>Published entry</h1>", [
		{ path: "styles/theme.css", mediaType: "text/css", data: css },
		{ path: "images/logo.png", mediaType: "image/png", data: new Uint8Array([137, 80, 78, 71]) },
		{ path: "data.txt", mediaType: "text/plain", data: new Uint8Array([0xff]) },
	]);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(preview.url);
		const source = page.getByRole("region", { name: "Published source" });
		const links = page.getByRole("navigation", { name: "Published files" }).getByRole("link");
		await page.keyboard.press("Tab");
		await expect(page.getByText("Scripts off", { exact: true })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(page.getByText("Export", { exact: true })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(links.nth(0)).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(links.nth(1)).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(links.nth(1)).toHaveAttribute("aria-current", "page");
		await expect(links.nth(1)).toBeFocused();
		expect(await source.locator("code").textContent()).toBe(css);
		await expect(source.locator(":scope > :not(pre), pre > :not(code), code > :not(span)")).toHaveCount(0);
		await expect(source.locator("code > .syntax-comment")).toHaveCount(1);
		await (
			[
				["images/logo.png", "Unsupported file type (image/png); source is unavailable."],
				["data.txt", "Binary or invalid UTF-8 file; source is unavailable."],
			] as const
		).reduce(async (previous, [name, message]) => {
			await previous;
			await page.getByRole("link", { name, exact: true }).focus();
			await page.keyboard.press("Enter");
			await expect(page.getByRole("link", { name, exact: true })).toHaveAttribute("aria-current", "page");
			await expect(page.getByText(message, { exact: true })).toHaveCount(1);
			await expect(source.getByRole("status")).toHaveText(message);
		}, Promise.resolve());
		await page.goBack();
		await expect(links.nth(2)).toHaveAttribute("aria-current", "page");
		await page.getByRole("link", { name: "index.html", exact: true }).focus();
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL(preview.url);
		await expect(source.locator("code")).toHaveJSProperty("textContent", "<h1>Published entry</h1>");
		await page.keyboard.press("Tab");
		await page.keyboard.press("Tab");
		await page.keyboard.press("Tab");
		await page.keyboard.press("Tab");
		await expect(page.getByRole("button", { name: "Exact source" })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(page.getByRole("button", { name: "Limited source-derived preview" })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(source).toBeFocused();
	} finally {
		await preview.close();
	}
});

test("benign authored markup remains literal text with only fixed wrappers and tokens", async ({ page, context }) => {
	const source = '\uFEFF<h1 title="Café">\r\n\t😀 e\u0301 &amp; &#60;</h1>\rEnd';
	const snapshot = publishedPreviewFixture(source);
	const original = new Uint8Array(snapshot.files[0]!.data);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	const requests: { readonly url: string; readonly referrer: string | undefined }[] = [];
	context.on("request", (request) => requests.push({ url: request.url(), referrer: request.headers()["referer"] }));
	try {
		await page.goto(preview.url);
		const region = page.getByRole("region", { name: "Published source" });
		expect(await region.locator("code").textContent()).toBe(source);
		expect(
			await region.locator("*").evaluateAll((elements) => elements.map((element) => element.tagName)),
		).toStrictEqual(["PRE", "CODE", "SPAN", "SPAN"]);
		await expect(region.locator("h1, img, svg, script, iframe, a, style")).toHaveCount(0);
		await expect(page.locator("iframe, template")).toHaveCount(0);
		await expect(page.locator("script")).toHaveCount(1);
		expect(requests).toStrictEqual([{ url: preview.url, referrer: undefined }]);
		expect(snapshot.files[0]!.data).toStrictEqual(original);
		await page.goto(sourceFragmentUrl(preview.url));
		expect(await page.locator("code").textContent()).toBe(source);
		expect(await page.evaluate(() => globalThis.origin)).toBe("null");
		await expect(page.locator("script, iframe, a, style")).toHaveCount(0);
		await preview.close();
		await expect(context.request.get(preview.url)).rejects.toThrow();
	} finally {
		await preview.close();
	}
});

test("ordinary HTML stays inert on initial render and enhanced selection", async ({ page, context }) => {
	const resourceRequests: string[] = [];
	const resources = createServer((request, response) => {
		resourceRequests.push(request.url ?? "");
		response.writeHead(204);
		response.end();
	});
	try {
		resources.listen(0, "127.0.0.1");
		await once(resources, "listening");
		const address = resources.address();
		if (address === null || typeof address === "string") {
			throw new Error("Expected a loopback TCP fixture address");
		}
		const origin = `http://127.0.0.1:${address.port}`;
		const ordinaryHtml = (
			title: string,
		): string => `\uFEFF<!doctype html>\r\n<html lang="en"><head><title>${title}</title>
<link rel="stylesheet" href="${origin}/theme.css"></head><body>
<h1 title="Café">${title}</h1><p>😀 e\u0301 &amp; &#60;</p>
<img src="${origin}/picture.png" alt="Local picture">
<script>document.documentElement.dataset.authoredScript = "executed";</script>
</body></html>\r`;
		const entry = ordinaryHtml("Entry");
		const companion = ordinaryHtml("Companion");
		const snapshot = publishedPreviewFixture(entry, [
			{ path: "companion.html", mediaType: "text/html", data: companion },
		]);
		const originalFiles = snapshot.files.map((file) => new Uint8Array(file.data));
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
		});
		const requests: { readonly url: string; readonly referrer: string | undefined }[] = [];
		context.on("request", (request) => requests.push({ url: request.url(), referrer: request.headers()["referer"] }));
		try {
			await page.goto(preview.url);
			const originalDocument = await page.evaluateHandle(() => document);
			const region = page.getByRole("region", { name: "Published source" });
			await [entry, companion].reduce(async (previous, expected, index) => {
				await previous;
				if (index === 1) {
					await page.getByRole("link", { name: "companion.html", exact: true }).click();
					await expect(page).toHaveURL(`${preview.url}?file=1`);
					await expect(page.getByRole("heading", { name: "companion.html", exact: true })).toBeVisible();
				}
				await expect(region.locator("code")).toHaveJSProperty("textContent", expected);
				await expect(region.locator(":scope > :not(pre), pre > :not(code), code > :not(span), span > *")).toHaveCount(
					0,
				);
				await expect(region.locator("script, img, link, h1, p")).toHaveCount(0);
				await expect(page.locator("[data-authored-script]")).toHaveCount(0);
				expect(await originalDocument.evaluate((original) => original === document)).toBe(true);
				expect(resourceRequests).toStrictEqual([]);
				expect(requests).toStrictEqual([
					{ url: preview.url, referrer: undefined },
					...(index === 1 ? [{ url: `${sourceFragmentUrl(preview.url)}?file=1`, referrer: "" }] : []),
				]);
			}, Promise.resolve());
			await originalDocument.dispose();
			await page.goto(sourceFragmentUrl(preview.url));
			await expect(page.locator("code")).toHaveJSProperty("textContent", entry);
			expect(await page.evaluate(() => globalThis.origin)).toBe("null");
			await expect(page.locator("script, img, link, h1, p, iframe, a, style, [data-authored-script]")).toHaveCount(0);
			expect(resourceRequests).toStrictEqual([]);
			expect(requests).toStrictEqual([
				{ url: preview.url, referrer: undefined },
				{ url: `${sourceFragmentUrl(preview.url)}?file=1`, referrer: "" },
				{ url: sourceFragmentUrl(preview.url), referrer: undefined },
			]);
			expect(snapshot.files.map((file) => file.data)).toStrictEqual(originalFiles);
		} finally {
			await preview.close();
		}
	} finally {
		resources.closeAllConnections();
		await resources[Symbol.asyncDispose]();
	}
});

test("the same ordinary links navigate with scripts disabled", async ({ browser }) => {
	const snapshot = publishedPreviewFixture("Entry", [{ path: "notes.txt", mediaType: "text/plain", data: "Notes" }]);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	const context = await browser.newContext({ javaScriptEnabled: false });
	try {
		const page = await context.newPage();
		await page.goto(preview.url);
		await page.getByRole("link", { name: "notes.txt", exact: true }).click();
		await expect(page).toHaveURL(`${preview.url}?file=1`);
		await expect(page.getByRole("navigation", { name: "Published files" })).toHaveCount(1);
		await expect(page.getByRole("region", { name: "Published source" })).toHaveCount(1);
		await expect(page.locator("code")).toHaveText("Notes");
		await page.goBack();
		await expect(page).toHaveURL(preview.url);
		await expect(page.locator("code")).toHaveText("Entry");
	} finally {
		await context.close();
		await preview.close();
	}
});
