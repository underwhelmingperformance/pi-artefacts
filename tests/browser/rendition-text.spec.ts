import { fileURLToPath } from "node:url";

import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";

import type { RenditionText } from "../../src/browser/rendition-text.ts";
import { renditionReviewOutline } from "../../src/server/rendition-review-bridge.ts";

declare const rendition: { readonly RenditionText: typeof RenditionText };

async function indexText(page: Readonly<Pick<Page, "setContent" | "addScriptTag" | "evaluateHandle">>, body: string) {
	const { outputFiles } = await build({
		entryPoints: [fileURLToPath(new URL("../../src/browser/rendition-text.ts", import.meta.url))],
		bundle: true,
		write: false,
		globalName: "rendition",
	});
	await page.setContent(`<!doctype html><style>${renditionReviewOutline}</style><body>${body}</body>`);
	await page.addScriptTag({ content: outputFiles[0]!.text });
	return page.evaluateHandle(() => new rendition.RenditionText());
}

test("backwards and element selections use the initial rendition text across markup and breaks", async ({ page }) => {
	const text = await indexText(
		page,
		"<p>Prep</p><style>p{margin:0}</style><script>void 0</script><div>ca<b>fe</b>\u0301 🌍<br><br>End</div>",
	);
	expect(
		await text.evaluate((index) => {
			const content = document.querySelector("div")!;
			const selection = document.getSelection()!;
			selection.setBaseAndExtent(content.lastChild!, 2, content.firstChild!, 1);
			const backwards = index.selection();
			selection.setBaseAndExtent(content, 0, content, 3);
			const elements = index.selection();
			document.body.append("Badge");
			selection.selectAllChildren(document.body);
			return { backwards, elements, all: index.selection() };
		}),
	).toStrictEqual({
		backwards: { start: 6, end: 17, exact: "afe\u0301 🌍\n\nEn" },
		elements: { start: 5, end: 13, exact: "cafe\u0301 🌍" },
		all: { start: 0, end: 18, exact: "Prep\ncafe\u0301 🌍\n\nEnd" },
	});
});

test("a quote cannot include a collapsed passage or highlight changed text", async ({ page }) => {
	const text = await indexText(page, "<p>Cat</p><details><summary>More</summary><p>Hidden</p></details><p>End</p>");
	expect(
		await text.evaluate((index) => {
			document.getSelection()!.selectAllChildren(document.body);
			const closed = index.selection();
			const changed = index.reveal({ start: 0, end: 3, exact: "Dog" });
			const disclosure = document.querySelector("details")!;
			disclosure.open = true;
			document.getSelection()!.selectAllChildren(document.body);
			return { closed, changed, opened: index.selection() };
		}),
	).toStrictEqual({
		closed: undefined,
		changed: false,
		opened: { start: 0, end: 19, exact: "Cat\nMore\nHidden\nEnd" },
	});
});

test("keyboard selections must include a complete grapheme", async ({ page }) => {
	const text = await indexText(page, "<p>🌍 <b>e</b>\u0301</p>");
	expect(
		await text.evaluate((index) => {
			const paragraph = document.querySelector("p")!;
			const selection = document.getSelection()!;
			selection.selectAllChildren(document.querySelector("b")!);
			const partial = index.selection();
			selection.collapse(paragraph.firstChild, 0);
			const collapsed = index.selection();
			selection.setBaseAndExtent(paragraph.firstChild!, 0, paragraph.firstChild!, 2);
			return { partial, collapsed };
		}),
	).toStrictEqual({ partial: undefined, collapsed: undefined });
	await page.keyboard.press("Shift+ArrowRight");
	expect(await text.evaluate((index) => index.selection())).toStrictEqual({ start: 0, end: 3, exact: "🌍 " });
});

test("locating a quote opens disclosures and scrolls to the highlighted text without replacing the selection", async ({
	page,
}) => {
	const indent = " ".repeat(500);
	const text = await indexText(
		page,
		`<p>Keep</p><div style="height:1200px"></div><details><summary>More</summary><pre style="overflow:auto">${indent}Target <b>text</b> here</pre></details>`,
	);
	expect(
		await text.evaluate((index, start) => {
			const selection = document.getSelection()!;
			selection.selectAllChildren(document.querySelector("p")!);
			const revealed = index.reveal({ start, end: start + 11, exact: "Target text" });
			const pre = document.querySelector("pre")!;
			const [highlight] = [...(CSS.highlights.get("review-quote") ?? [])];
			const rect = highlight instanceof Range ? highlight.getBoundingClientRect() : undefined;
			const bounds = pre.getBoundingClientRect();
			index.clear();
			return {
				revealed,
				focused: document.activeElement === pre,
				open: document.querySelector("details")!.open,
				visible:
					rect && rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= bounds.left && rect.right <= bounds.right,
				highlight: highlight instanceof Range ? highlight.toString() : undefined,
				cleared: CSS.highlights.size === 0,
				selection: selection.toString(),
			};
		}, "Keep\nMore\n".length + indent.length),
	).toStrictEqual({
		revealed: true,
		focused: true,
		open: true,
		visible: true,
		highlight: "Target text",
		cleared: true,
		selection: "Keep",
	});
});
