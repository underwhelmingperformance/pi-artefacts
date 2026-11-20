import { expect, test } from "@playwright/test";

import { listenNodeLoopback, startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

test("keyboard file selection shows exact inert source and reports unsupported and binary files", async ({ page }) => {
	const css = "/* Published styles */\r\nbody > p { color: blue; }";
	const snapshot = publishedPreviewFixture("<h1>Published entry</h1>", [
		{ path: "styles/theme.css", mediaType: "text/css", data: css },
		{ path: "images/logo.png", mediaType: "image/png", data: new Uint8Array([137, 80, 78, 71]) },
		{ path: "data.txt", mediaType: "text/plain", data: new Uint8Array([0xff]) },
	]);
	const preview = await startNodeInertPreview(snapshot.version.ref, {
		readPublished: () => Promise.resolve(snapshot),
	});
	try {
		await page.goto(preview.url);
		const links = page.getByRole("navigation", { name: "Published files" }).getByRole("link");
		await page.keyboard.press("Tab");
		await expect(links.nth(0)).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(links.nth(1)).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(links.nth(1)).toHaveAttribute("aria-current", "page");
		await expect(page.frameLocator("iframe").locator("code")).toHaveText(css);
		expect(await page.frameLocator("iframe").locator("code").textContent()).toBe(css);
		await expect(page.frameLocator("iframe").locator("body :not(pre, code, code > span)")).toHaveCount(0);
		await expect(page.frameLocator("iframe").locator("code > .syntax-comment")).toHaveCount(1);
		expect(await page.locator("iframe").getAttribute("sandbox")).toBe("");
		expect(
			await page
				.frameLocator("iframe")
				.locator("body")
				.evaluate(() => globalThis.origin),
		).toBe("null");
		await page.getByRole("link", { name: "images/logo.png", exact: true }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("link", { name: "images/logo.png", exact: true })).toHaveAttribute(
			"aria-current",
			"page",
		);
		await expect(page.frameLocator("iframe").getByRole("status")).toHaveText(
			"Unsupported file type (image/png); source is unavailable.",
		);
		await page.getByRole("link", { name: "data.txt", exact: true }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("link", { name: "data.txt", exact: true })).toHaveAttribute("aria-current", "page");
		await expect(page.frameLocator("iframe").getByRole("status")).toHaveText(
			"Binary or invalid UTF-8 file; source is unavailable.",
		);
		await page.getByRole("link", { name: "index.html", exact: true }).focus();
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL(preview.url);
		await expect(page.frameLocator("iframe").locator("code")).toHaveText("<h1>Published entry</h1>");
	} finally {
		await preview.close();
	}
});

test("exact published source stays inert in an opaque frame and on direct navigation", async ({ page, context }) => {
	const canaryRequests: string[] = [];
	const canary = await listenNodeLoopback((request) => {
		canaryRequests.push(request.target);
		return { status: 200, headers: { "Content-Type": "text/plain" }, body: "Unexpected authored request" };
	});
	const source = `\uFEFF\n</code></pre><script>parent.document.body.dataset.authored = 'executed'; fetch('${canary.origin}/fetch'); new WebSocket('ws://127.0.0.1:${new URL(canary.origin).port}/socket');</script>
<img src="${canary.origin}/image" onerror="location='${canary.origin}/navigation'">
<link rel="preconnect" href="${canary.origin}"><link rel="prefetch" href="${canary.origin}/prefetch">
<style>@import '${canary.origin}/css'; body { background: url('${canary.origin}/background'); }</style>
<iframe src="${canary.origin}/frame"></iframe><meta http-equiv="refresh" content="0;url=${canary.origin}/refresh">
<svg onload="fetch('${canary.origin}/svg')"><image href="${canary.origin}/svg-image" /></svg>
<form action="${canary.origin}/form"><input autofocus onfocus="submit()"></form>
<a href="${canary.origin}/link" target="_top">Active link</a> &amp; &#60; literal entities\r\n\rEnd`;
	const snapshot = publishedPreviewFixture(source);
	const original = new Uint8Array(snapshot.files[0]!.data);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	const requests: { readonly url: string; readonly referrer: string | undefined }[] = [];
	context.on("request", (request) => requests.push({ url: request.url(), referrer: request.headers()["referer"] }));
	try {
		await page.goto(preview.url);
		await expect(page.getByRole("heading", { name: "Inert artefact preview" })).toBeVisible();
		await expect(page.getByText("Version 1. Escaped source only. Authored content is not rendered.")).toBeVisible();
		const frameElement = page.locator("iframe");
		const contentUrl = await frameElement.getAttribute("src");
		if (contentUrl === null) {
			throw new Error("Missing exact content URL");
		}
		const frame = page.frames().find((candidate) => candidate.url() === contentUrl);
		if (frame === undefined) {
			throw new Error("Missing loaded content frame");
		}
		expect(new URL(contentUrl).origin).not.toBe(new URL(preview.url).origin);
		expect(await frameElement.getAttribute("sandbox")).toBe("");
		expect(await frame.locator("code").textContent()).toBe(source);
		expect(
			await frame
				.locator("body *:not(code > span)")
				.evaluateAll((elements) => elements.map((element) => element.tagName)),
		).toStrictEqual(["PRE", "CODE"]);
		expect(
			await frame
				.locator("code > span")
				.evaluateAll((spans) =>
					spans.every(
						(span) =>
							span.attributes.length === 1 &&
							[
								"syntax-tag",
								"syntax-comment",
								"syntax-string",
								"syntax-keyword",
								"syntax-number",
								"syntax-punctuation",
							].includes(span.getAttribute("class") ?? ""),
					),
				),
		).toBe(true);
		expect(
			await frame.evaluate(() => {
				let parentAccess = "unexpected access";
				try {
					void parent.document;
				} catch (error) {
					parentAccess = error instanceof DOMException ? error.name : "unexpected error";
				}
				return { origin: globalThis.origin, parentAccess, referrer: document.referrer };
			}),
		).toStrictEqual({ origin: "null", parentAccess: "SecurityError", referrer: "" });
		expect(await page.locator("body").getAttribute("data-authored")).toBeNull();
		expect(requests).toStrictEqual([
			{ url: preview.url, referrer: undefined },
			{ url: contentUrl, referrer: undefined },
		]);
		expect(canaryRequests).toStrictEqual([]);
		expect(snapshot.files[0]!.data).toStrictEqual(original);

		await page.goto(contentUrl);
		expect(await page.locator("code").textContent()).toBe(source);
		expect(await page.evaluate(() => globalThis.origin)).toBe("null");
		expect(await page.locator("a, script, img, svg, iframe, form, link, body style").count()).toBe(0);
		await expect(page.locator("head > style")).toHaveCount(1);
		expect(canaryRequests).toStrictEqual([]);
		await preview.close();
		await expect(context.request.get(preview.url)).rejects.toThrow();
		await expect(context.request.get(contentUrl)).rejects.toThrow();
	} finally {
		await preview.close();
		await canary.close();
	}
});
