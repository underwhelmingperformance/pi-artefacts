import { expect, test } from "@playwright/test";

import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

test("keyboard file selection restores the same exact source context when earlier lines reflow", async ({ page }) => {
	const readingMarker = '<b title="reading position">';
	const entry = `\uFEFF${Array.from(
		{ length: 90 },
		(_, line) => `${line === 50 ? readingMarker : "<b>"}Line ${line}: ${"Published text ".repeat(4)}&amp; \t😀</b>`,
	).join("\r\n")}\rEnd`;
	const snapshot = publishedPreviewFixture(entry, [{ path: "notes.txt", mediaType: "text/plain", data: "Notes" }]);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		await page.evaluate(async () => {
			const stylesheet = new CSSStyleSheet();
			await stylesheet.replace("@media (max-width: 480px) { #source pre { white-space: pre-wrap } }");
			document.adoptedStyleSheets = [stylesheet];
		});
		const source = page.getByRole("region", { name: "Published source" });
		const marker = source.getByText(readingMarker, { exact: true });
		const markerOffset = () =>
			marker.evaluate((element) => {
				const region = element.closest('[role="region"]')!;
				return element.getBoundingClientRect().top - region.getBoundingClientRect().top - region.clientTop;
			});
		const initialOffset = await markerOffset();
		await source.evaluate((element, offset) => {
			element.scrollTo(0, offset + 6);
		}, initialOffset);
		const readingOffset = await markerOffset();
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		await notes.press("Enter");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await page.setViewportSize({ width: 390, height: 844 });
		const index = page.getByRole("link", { name: "index.html", exact: true });
		await index.press("Enter");
		await expect(index).toHaveAttribute("aria-current", "page");
		await expect(index).toBeFocused();
		await expect(page).toHaveURL(preview.url);
		expect(await markerOffset()).toBe(readingOffset);
		const displayedSource = await source.locator("code").textContent();
		expect(new TextEncoder().encode(displayedSource ?? "")).toStrictEqual(snapshot.files[0]!.data);
		await page.keyboard.press("Tab");
		await page.keyboard.press("Tab");
		await expect(page.getByRole("button", { name: "Exact source" })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(page.getByRole("button", { name: "Limited source-derived preview" })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(page.getByText("Read-only", { exact: true })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(source).toBeFocused();
		await page.keyboard.press("Home");
		await expect(source).toHaveJSProperty("scrollTop", 0);
	} finally {
		await preview.close();
	}
});

test("a large viewport uses proportional source position when the remembered context is past the scroll limit", async ({
	page,
}) => {
	const entry = Array.from({ length: 100 }, (_, line) => `Published line ${line}`).join("\n");
	const snapshot = publishedPreviewFixture(entry, [{ path: "notes.txt", mediaType: "text/plain", data: "Notes" }]);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		const source = page.getByRole("region", { name: "Published source" });
		const fraction = await source.evaluate((element) => {
			element.scrollTo(0, 1100);
			return element.scrollTop / (element.scrollHeight - element.clientHeight);
		});
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		await notes.press("Enter");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await page.setViewportSize({ width: 800, height: 2400 });
		const index = page.getByRole("link", { name: "index.html", exact: true });
		await index.press("Enter");
		await expect(index).toHaveAttribute("aria-current", "page");
		const position = await source.evaluate((element) => ({
			top: element.scrollTop,
			maximum: element.scrollHeight - element.clientHeight,
		}));
		expect(position.maximum).toBeLessThan(1100);
		expect(position.top).toBe(Math.round(fraction * position.maximum));
	} finally {
		await preview.close();
	}
});
