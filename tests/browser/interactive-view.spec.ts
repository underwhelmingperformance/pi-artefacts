import { expect, test } from "@playwright/test";

import { sourceViewScript } from "#source-view-script";

import { sourceViewStylesheet } from "../../src/server/source-view.ts";

test("Run opens a fresh isolated preview and returns to the same source and draft", async ({ page }) => {
	const viewer = "https://viewer.test/selected";
	const preview = "https://interactive.test/preview";
	const requests: string[] = [];
	await page.route("**/*", (route) => {
		const url = route.request().url();
		if (url === viewer) {
			return route.fulfill({
				contentType: "text/html",
				body: `<!doctype html><style>${sourceViewStylesheet}</style><body>
<nav data-source-path="/source"><a href="${viewer}" aria-current="page">index.html</a></nav>
<div id="view-mode" hidden>
<button id="show-source" aria-pressed="true">Exact source</button>
<button id="show-rendition">Preview</button>
<button id="run-artefact" data-url="${preview}" hidden>Run</button>
</div>
<section id="source-panel">
<h2 id="selected-file">index.html</h2><p id="source-version" data-version="1"></p>
<div id="source"><pre><code>${"Line\n".repeat(100)}</code></pre></div>
</section>
<p id="selection-status"></p><textarea aria-label="Draft"></textarea>
<script>${sourceViewScript}</script>`,
			});
		}
		if (url !== preview) {
			return route.abort();
		}
		requests.push(url);
		return route.fulfill({
			contentType: "text/html",
			body: `<!doctype html><output></output><script>
document.querySelector("output").textContent = JSON.stringify([origin, document.referrer, ${requests.length}]);
</script>`,
		});
	});
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(viewer);
	const run = page.getByRole("button", { name: "Run" });
	const draft = page.getByRole("textbox", { name: "Draft" });
	const source = page.locator("#source");
	const dialog = page.getByRole("dialog", { name: "Interactive preview" });
	const close = dialog.getByRole("button", { name: "Close" });
	const frame = page.getByTitle("Interactive artefact");
	const output = frame.contentFrame().locator("output");
	await draft.fill("Private note");
	await source.evaluate((region) => {
		region.scrollTo(0, 200);
	});
	await expect(frame).toHaveCount(0);
	expect(requests).toStrictEqual([]);

	await run.press("Enter");
	await expect(close).toBeFocused();
	await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
	await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
	await expect(output).toHaveText(JSON.stringify(["null", "", 1]));
	await page.keyboard.press("Escape");
	await expect(frame).toHaveCount(0);
	await expect(run).toBeFocused();

	await run.click();
	await expect(output).toHaveText(JSON.stringify(["null", "", 2]));
	await close.click();
	await expect(frame).toHaveCount(0);
	await expect(run).toBeFocused();
	await expect(source).toHaveJSProperty("scrollTop", 200);
	await expect(draft).toHaveValue("Private note");
});
