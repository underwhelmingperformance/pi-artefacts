import { once } from "node:events";
import { createServer } from "node:http";

import { expect, test } from "@playwright/test";

import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture, sourceFragmentUrl } from "../server/published-preview-fixture.ts";

for (const layout of [
	{ width: 1280, height: 800, colorScheme: "light" },
	{ width: 1280, height: 800, colorScheme: "dark" },
	{ width: 390, height: 844, colorScheme: "light" },
	{ width: 390, height: 844, colorScheme: "dark" },
] as const) {
	test(`limited rendition stays inert at ${layout.width}px in ${layout.colorScheme}`, async ({ page, context }) => {
		await page.setViewportSize({ width: layout.width, height: layout.height });
		await page.emulateMedia({ colorScheme: layout.colorScheme });
		const network: string[] = [];
		const resources = createServer((request, response) => {
			network.push(request.url ?? "");
			response.writeHead(204);
			response.end();
		});
		resources.listen(0, "127.0.0.1");
		await once(resources, "listening");
		try {
			const address = resources.address();
			if (address === null || typeof address === "string") {
				throw new Error("Expected loopback address");
			}
			const origin = `http://127.0.0.1:${address.port}`;
			const entry = `<!doctype html><link rel="stylesheet" href="${origin}/theme.css">
<h1 onclick="parent.document.title='changed'; fetch('${origin}/click')">Ordinary report</h1>
<p>Useful <strong>semantic content</strong>.</p><a href="${origin}/link" target="_top">Read more</a>
<form action="${origin}/form"><input name="query"><button>Submit</button></form>
<img src="${origin}/image.png" alt="Remote image"><script>parent.document.title='changed'; fetch('${origin}/script')</script>
${Array.from({ length: 120 }, (_, line) => `<p>Reading row ${line}</p>`).join("\n")}`;
			const snapshot = publishedPreviewFixture(entry, [
				{ path: "notes.txt", mediaType: "text/plain", data: "Exact companion" },
			]);
			const preview = await startNodeInertPreview(snapshot.version.ref, {
				readPublished: () => Promise.resolve(snapshot),
			});
			const requests: string[] = [];
			context.on("request", (request) => requests.push(request.url()));
			try {
				await page.goto(preview.url);
				await expect(page).toHaveTitle("Published source · Version 1");
				await expect(page.getByRole("navigation", { name: "Published files" })).toBeHidden();
				await expect(
					page
						.getByTitle("Limited source-derived preview")
						.contentFrame()
						.getByRole("heading", { name: "Ordinary report" }),
				).toBeVisible();
				await page.getByRole("button", { name: "Exact source", exact: true }).click();
				const source = page.getByRole("region", { name: "Published source" });
				await expect(source.locator("code")).toHaveJSProperty("textContent", entry);
				await source.evaluate((element) => {
					element.scrollTo(230, 527);
				});
				const sourcePosition = await source.evaluate((element) => ({
					top: element.scrollTop,
					left: element.scrollLeft,
				}));
				const original = await page.evaluateHandle(() => document);
				const mode = page.getByRole("button", { name: "Limited source-derived preview", exact: true });
				await mode.focus();
				await page.keyboard.press("Enter");
				await expect(mode).toBeFocused();
				await expect(mode).toHaveAttribute("aria-pressed", "true");
				await expect(source).toBeHidden();
				const frameElement = page.getByTitle("Limited source-derived preview", { exact: true });
				await expect(frameElement).toHaveAttribute("sandbox", "");
				await expect(frameElement).toHaveAttribute("referrerpolicy", "no-referrer");
				const frame = frameElement.contentFrame();
				await expect(frame.getByRole("heading", { name: "Ordinary report" })).toBeVisible();
				await expect(frame.getByText("semantic content", { exact: true })).toBeVisible();
				await expect(frame.locator("script, link, a[href], form, input, button, iframe, [onclick]")).toHaveCount(0);
				await frame.getByRole("heading", { name: "Ordinary report" }).click();
				const anchor = frame.locator("a");
				await expect(anchor).toHaveText("Read more");
				expect(await anchor.evaluate((node) => node.getAttributeNames())).toStrictEqual([]);
				await anchor.click();
				await expect(page).toHaveURL(preview.url);
				await expect(page).toHaveTitle("Published source · Version 1");
				expect(context.pages()).toHaveLength(1);
				const renditionUrl = preview.url.replace(/\/viewer$/u, "/rendition");
				expect(requests).toStrictEqual([preview.url, renditionUrl]);
				expect(network).toStrictEqual([]);
				const content = page.frames().find((candidate) => candidate.url() === renditionUrl);
				if (!content) {
					throw new Error("Expected loaded rendition frame");
				}
				expect(
					await content.evaluate(() => {
						let parentDenied = false;
						try {
							void parent.document;
						} catch (error) {
							parentDenied = error instanceof DOMException && error.name === "SecurityError";
						}
						return { origin: globalThis.origin, parentDenied };
					}),
				).toStrictEqual({ origin: "null", parentDenied: true });
				expect(
					await content.evaluate(() => {
						const script = document.createElement("script");
						script.textContent = "document.documentElement.dataset.authored = 'executed'";
						document.body.append(script);
						return document.documentElement.dataset["authored"] ?? "blocked";
					}),
				).toBe("blocked");
				expect(
					await content.evaluate(async (url) => {
						try {
							await fetch(url);
							return "allowed";
						} catch (error) {
							return error instanceof TypeError ? "denied" : "unexpected";
						}
					}, `${origin}/fetch`),
				).toBe("denied");
				expect(network).toStrictEqual([]);
				await content.evaluate(() => {
					scrollTo(0, 720);
				});
				const renditionTop = await content.evaluate(() => scrollY);
				expect(renditionTop).toBeGreaterThan(0);
				await page.getByRole("button", { name: "Exact source", exact: true }).click();
				await expect(source).toBeVisible();
				expect(
					await source.evaluate((element) => ({ top: element.scrollTop, left: element.scrollLeft })),
				).toStrictEqual(sourcePosition);
				await mode.click();
				await expect(frameElement).toBeVisible();
				expect(await content.evaluate(() => scrollY)).toBe(renditionTop);
				expect(requests.filter((url) => url === renditionUrl)).toStrictEqual([renditionUrl]);
				await page.getByRole("button", { name: "Exact source", exact: true }).click();
				await page.getByRole("link", { name: "notes.txt", exact: true }).click();
				await expect(source.locator("code")).toHaveText("Exact companion");
				await expect(frameElement).toBeHidden();
				expect(await original.evaluate((documentAtLoad) => documentAtLoad === document)).toBe(true);
				await original.dispose();
			} finally {
				await preview.close();
			}
		} finally {
			resources.closeAllConnections();
			await resources[Symbol.asyncDispose]();
		}
	});
}

test("a narrow rendition fits a short diagram and table and scrolls wider content locally", async ({ page }) => {
	const diagram = "    Depot scanner\n          │\n    Scan service ──── Parcel log";
	const snapshot = publishedPreviewFixture(`<figure><pre>${diagram}</pre></figure>
<table><caption>Keys in the lending database</caption>
<thead><tr><th>Table</th><th>Primary key</th><th>References</th></tr></thead>
<tbody><tr><th>Branch</th><td>branch_id</td><td>None</td></tr>
<tr><th>Loan</th><td>loan_id</td><td>copy_id, card_id</td></tr></tbody></table>
<pre>${"some code  ".repeat(12)}</pre>
<table><tr><td>${"identifier".repeat(10)}</td></tr></table>`);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.setViewportSize({ width: 358, height: 844 });
		await page.goto(preview.url.replace(/\/viewer$/u, "/rendition"));
		await expect(page.locator("figure pre")).toHaveJSProperty("innerText", diagram);
		const layout = await page.getByText("Branch", { exact: true }).evaluate((cell) => {
			const range = document.createRange();
			range.selectNodeContents(cell);
			return {
				branchLines: range.getClientRects().length,
				pageOverflows: document.documentElement.scrollWidth > document.documentElement.clientWidth,
				scrollable: [...document.querySelectorAll("pre, table")].map((element) => {
					element.scrollLeft = 10;
					return element.scrollLeft > 0;
				}),
			};
		});
		expect(layout).toStrictEqual({ branchLines: 1, pageOverflows: false, scrollable: [false, false, true, true] });
	} finally {
		await preview.close();
	}
});

test("rendition admission rejects a foreign frame and direct navigation remains opaque and script-free", async ({
	page,
}) => {
	const snapshot = publishedPreviewFixture("<h1>Limited report</h1><script>document.title='changed'</script>");
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	const renditionUrl = preview.url.replace(/\/viewer$/u, "/rendition");
	try {
		await page.route("http://outside.invalid/", (route) =>
			route.fulfill({
				contentType: "text/html",
				body: `<iframe title="Foreign embed" src="${renditionUrl}"></iframe>`,
			}),
		);
		await page.goto("http://outside.invalid/");
		expect(page.frames().map((frame) => frame.url())).toStrictEqual([
			"http://outside.invalid/",
			"chrome-error://chromewebdata/",
		]);
		await page.goto(renditionUrl);
		await expect(page.getByRole("heading", { name: "Limited report" })).toBeVisible();
		expect(await page.evaluate(() => globalThis.origin)).toBe("null");
		await expect(page.locator("script, iframe, a, form")).toHaveCount(0);
	} finally {
		await preview.close();
	}
});

test("a refused inert rendition leaves exact source, file selection and source routes usable", async ({
	page,
	context,
}) => {
	const entry = '<h1>Exact source remains</h1>\r\n<img src="missing.png">';
	const snapshot = publishedPreviewFixture(entry, [{ path: "notes.txt", mediaType: "text/plain", data: "Notes" }]);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(preview.url);
		await expect(
			page
				.getByRole("status")
				.filter({ hasText: "Limited source-derived preview unavailable (snapshot); exact source remains available." }),
		).toBeVisible();
		await expect(page.getByRole("button", { name: "Limited source-derived preview", exact: true })).toBeDisabled();
		await expect(page.locator("iframe")).toHaveCount(0);
		await expect(page.locator("code")).toHaveJSProperty("textContent", entry);
		await page.getByRole("link", { name: "notes.txt", exact: true }).click();
		await expect(page.locator("code")).toHaveText("Notes");
		await page.goBack();
		await expect(page.locator("code")).toHaveJSProperty("textContent", entry);
		const refused = await context.request.get(preview.url.replace(/\/viewer$/u, "/rendition"));
		expect(refused.status()).toBe(404);
		await page.goto(sourceFragmentUrl(preview.url));
		await expect(page.locator("code")).toHaveJSProperty("textContent", entry);
		expect(await page.evaluate(() => globalThis.origin)).toBe("null");
	} finally {
		await preview.close();
	}
});

test("the active view stays distinct with forced colours during keyboard navigation", async ({ page }) => {
	await page.emulateMedia({ forcedColors: "active" });
	const snapshot = publishedPreviewFixture("<h1>Route map</h1>");
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(preview.url);
		const source = page.getByRole("button", { name: "Exact source" });
		const rendition = page.getByRole("button", { name: "Limited source-derived preview" });
		await expect(rendition).toHaveCSS("text-decoration-line", "underline");
		await source.press("Enter");
		await expect(source).toHaveCSS("text-decoration-line", "underline");
		await expect(rendition).toHaveCSS("text-decoration-line", "none");
		await source.focus();
		await page.keyboard.press("Tab");
		await expect(rendition).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(rendition).toHaveAttribute("aria-pressed", "true");
		await expect(rendition).toHaveCSS("text-decoration-line", "underline");
		await expect(source).toHaveCSS("text-decoration-line", "none");
	} finally {
		await preview.close();
	}
});
