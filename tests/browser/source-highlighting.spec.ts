import { expect, test } from "@playwright/test";

import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

const entry = '\uFEFF<h1 title="Café">\r\n\t😀 e\u0301 &amp; &#60;</h1>\rEnd';
const companions = [
	{ path: "theme.css", mediaType: "text/css", data: '\uFEFF/* Theme */\r\np { color: "blue"; }\r' },
	{
		path: "greeting.js",
		mediaType: "text/javascript",
		data: '\uFEFF// Greeting\r\nconst title = "😀 &amp; e\u0301";\r',
	},
	{ path: "data.json", mediaType: "application/json", data: '\uFEFF{\r\n"title":"😀 &amp;","ready":true\r}' },
	{ path: "icon.svg", mediaType: "image/svg+xml", data: "\uFEFF<svg>\r\n<text>😀 &amp;</text>\r</svg>" },
	{ path: "notes.md", mediaType: "text/markdown", data: "\uFEFF# Notes\r\n😀 &amp;\r" },
	{ path: "notes.txt", mediaType: "text/plain", data: "\uFEFFNotes\r\n😀 &amp;\r" },
	{ path: "large.js", mediaType: "text/javascript", data: 'const title = "Hello";\r\n'.padEnd(64 * 1024 + 1, " ") },
];

for (const layout of [
	{ width: 1280, height: 800, colorScheme: "light", keyword: "rgb(118, 39, 163)" },
	{ width: 1280, height: 800, colorScheme: "dark", keyword: "rgb(215, 174, 251)" },
	{ width: 390, height: 844, colorScheme: "light", keyword: "rgb(118, 39, 163)" },
	{ width: 390, height: 844, colorScheme: "dark", keyword: "rgb(215, 174, 251)" },
] as const) {
	test(`bounded syntax colours preserve exact inert text at ${layout.width}px in ${layout.colorScheme}`, async ({
		page,
		context,
	}) => {
		await page.setViewportSize({ width: layout.width, height: layout.height });
		await page.emulateMedia({ colorScheme: layout.colorScheme });
		const snapshot = publishedPreviewFixture(entry, companions);
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
		});
		const requests: string[] = [];
		context.on("request", (request) => requests.push(request.url()));
		try {
			await page.goto(preview.url);
			const contentUrl = await page.locator("iframe").getAttribute("src");
			if (contentUrl === null) {
				throw new Error("Missing content URL");
			}
			const source = page.frameLocator("iframe");
			await expect(source.locator("code > .syntax-tag").first()).toBeVisible();
			expect(await source.locator("code").textContent()).toBe(entry);
			const expectedRequests = [preview.url, contentUrl];
			await companions.reduce(async (previous, companion, index) => {
				await previous;
				await page.getByRole("link", { name: companion.path, exact: true }).click();
				await expect(source.locator("code")).toHaveJSProperty("textContent", companion.data);
				await expect(page.getByRole("heading", { name: companion.path, exact: true })).toBeVisible();
				await expect(source.locator("body :not(pre, code, code > span)")).toHaveCount(0);
				await expect(source.locator("script, img, svg, iframe, form, link, a, body style")).toHaveCount(0);
				await expect(source.locator("head > style")).toHaveCount(1);
				expect(
					await source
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
				expect(await page.locator("iframe").getAttribute("sandbox")).toBe("");
				expectedRequests.push(`${preview.url}?file=${index + 1}`, `${contentUrl}?file=${index + 1}`);
			}, Promise.resolve());
			await expect(source.locator("code > span")).toHaveCount(0);
			await page.getByRole("link", { name: "greeting.js", exact: true }).click();
			await expect(source.locator(".syntax-keyword")).toHaveCSS("color", layout.keyword);
			const colours = await source.locator("code").evaluate((code) => ({
				base: getComputedStyle(code).color,
				keyword: getComputedStyle(code.querySelector(".syntax-keyword")!).color,
				string: getComputedStyle(code.querySelector(".syntax-string")!).color,
			}));
			expect(new Set(Object.values(colours)).size).toBe(3);
			expect(
				await source.locator("body").evaluate(() => ({ origin: globalThis.origin, referrer: document.referrer })),
			).toStrictEqual({ origin: "null", referrer: "" });
			expectedRequests.push(`${preview.url}?file=2`, `${contentUrl}?file=2`);
			await page.goto(`${contentUrl}?file=2`);
			expect(await page.locator("code").textContent()).toBe(companions[1]!.data);
			await expect(page.locator(".syntax-keyword")).toHaveCSS("color", layout.keyword);
			expect(await page.evaluate(() => globalThis.origin)).toBe("null");
			expectedRequests.push(`${contentUrl}?file=2`);
			expect(requests).toStrictEqual(expectedRequests);
		} finally {
			await preview.close();
		}
	});
}
