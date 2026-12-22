import { fileURLToPath } from "node:url";

import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";

import type { RenditionText } from "../../src/browser/rendition-text.ts";
import { transformReviewRendition } from "../../src/export/static-html.ts";
import { renditionReviewOutline } from "../../src/server/rendition-review-bridge.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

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

test("a visible quote can span lines in a block with hidden overflow", async ({ page }) => {
	const text = await indexText(page, '<pre style="white-space:pre-wrap;overflow:hidden">First\nSecond</pre>');
	const quote = { start: 0, end: 12, exact: "First\nSecond" };
	expect(
		await text.evaluate((index, expected) => {
			document.getSelection()!.selectAllChildren(document.querySelector("pre")!);
			return { selection: index.selection(), revealed: index.reveal(expected) };
		}, quote),
	).toStrictEqual({ selection: quote, revealed: true });
});

for (const style of ["font-size:16px;line-height:1.1", "font-size:14px;line-height:1.2;margin:0"]) {
	test(`the first line can be quoted with ${style}`, async ({ page }) => {
		const text = await indexText(
			page,
			`<style>body{margin:0}</style><pre style="${style};overflow:auto">Visible words\nNext line</pre>`,
		);
		expect(
			await text.evaluate((index) => {
				const line = document.querySelector("pre")!.firstChild!;
				document.getSelection()!.setBaseAndExtent(line, 0, line, 13);
				return index.selection();
			}),
		).toStrictEqual({ start: 0, end: 13, exact: "Visible words" });
	});
}

for (const [layout, source, selector, exact] of [
	[
		"an overlapping element",
		'<main style="display:grid"><p style="grid-area:1/1">Original price £49</p><p style="grid-area:1/1;background:white">Current price £29</p></main>',
		"p",
		"Original price £49",
	],
	["clipped text", '<p style="width:3ch;overflow:hidden;white-space:nowrap">Price £50</p>', "p", "Price £50"],
	[
		"a visible descendant",
		'<p style="visibility:collapse"><span style="visibility:visible">April</span></p>',
		"span",
		"April",
	],
	["a chart label", '<svg><text x="20" y="30">April</text><rect width="200" height="45"/></svg>', "text", "April"],
] as const) {
	test(`the quotation preserves the browser range across ${layout}`, async ({ page }) => {
		const text = await indexText(page, source);
		const quote = { start: 0, end: exact.length, exact };
		expect(
			await text.evaluate(
				(index, input) => {
					const target = document.querySelector(input.selector)!;
					const selection = document.getSelection()!;
					selection.selectAllChildren(target);
					const selected = index.selection();
					return { selected, highlighted: index.reveal(input.quote), native: selection.toString() };
				},
				{ selector, quote },
			),
		).toStrictEqual({ selected: quote, highlighted: true, native: exact });
	});
}

for (const paint of ['fill="transparent"', 'opacity="0"', 'fill-opacity="0"']) {
	test(`dragging across a chart label through ${paint} respects changes to the paint`, async ({ page }) => {
		const text = await indexText(
			page,
			`<style>@media(max-width:600px){rect{fill:white;opacity:1;fill-opacity:1}}</style><svg width="360" height="120"><text x="30" y="54" font-size="32">April</text><rect width="200" height="90" ${paint} stroke="red" stroke-width="4"/></svg>`,
		);
		async function dragLabel() {
			const box = (await page.locator("text").boundingBox())!;
			await page.mouse.move(box.x + 1, box.y + box.height / 2);
			await page.mouse.down();
			await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 8 });
			await page.mouse.up();
			return text.evaluate((index) => index.selection());
		}
		expect(await dragLabel()).toStrictEqual({ start: 0, end: 5, exact: "April" });
		await page.setViewportSize({ width: 540, height: 600 });
		await expect(page.locator("rect")).toHaveCSS("fill", "rgb(255, 255, 255)");
		expect(await dragLabel()).toBeUndefined();
	});
}

test("omitting an inline control leaves the whole draft paragraph hidden", async ({ page }) => {
	const input = publishedPreviewFixture(
		'<style>p.draft{display:none}</style><p class="draft">Draft <input>£49</p><p>Final £29</p>',
	);
	const preview = await transformReviewRendition(input);
	await page.setContent(preview.document.html);
	await expect(page.locator("body")).toHaveText("Final £29", { useInnerText: true });
});

test("a zero-size word between visible spans cannot be quoted", async ({ page }) => {
	const text = await indexText(
		page,
		'<p style="font-size:0"><span style="font-size:16px">Before </span>secret <span style="font-size:16px">after</span></p>',
	);
	expect(
		await text.evaluate((index) => {
			document.getSelection()!.selectAllChildren(document.body);
			return index.selection();
		}),
	).toBeUndefined();
});

test("a visible accent across markup can be quoted beside an unclipped drawing", async ({ page }) => {
	const text = await indexText(page, '<p><b>e</b>\u0301clair</p><svg overflow="visible" width="10" height="10"></svg>');
	const quote = { start: 0, end: 7, exact: "e\u0301clair" };
	expect(
		await text.evaluate((index, target) => {
			document.getSelection()!.selectAllChildren(document.querySelector("p")!);
			return { selected: index.selection(), revealed: index.reveal(target) };
		}, quote),
	).toStrictEqual({ selected: quote, revealed: true });
});

for (const layout of ["grid", "flex;flex-direction:column"]) {
	test(`a partial quote remains visible in a compact ${layout} label`, async ({ page }) => {
		const input = publishedPreviewFixture(
			`<p style="display:${layout};line-height:24px;height:24px;overflow:clip">Cost: £100 each</p>`,
		);
		const { document } = await transformReviewRendition(input, {
			originalQuote: { kind: "quote", start: 6, exact: "£100" },
		});
		await page.setContent(document.html);
		await expect(page.locator("#original-pin")).toBeInViewport();
		await expect(page.locator("#original-pin")).toHaveText("£100");
	});
}

test("a tight line height leaves the code visible for quotation", async ({ page }) => {
	const text = await indexText(page, '<pre style="overflow:auto;line-height:1">EXAMPLE</pre>');
	const quote = { start: 0, end: 7, exact: "EXAMPLE" };
	expect(
		await text.evaluate((index, expected) => {
			document.getSelection()!.selectAllChildren(document.querySelector("pre")!);
			return { selection: index.selection(), revealed: index.reveal(expected) };
		}, quote),
	).toStrictEqual({ selection: quote, revealed: true });
});

test("a visible entry in a reverse list can be quoted", async ({ page }) => {
	const text = await indexText(
		page,
		`<style>main{height:200px;display:flex;flex-direction:column-reverse;overflow:auto}p{flex:0 0 40px;margin:0}</style><main>${"<p>First</p>".repeat(10)}<p>Selected</p></main>`,
	);
	expect(
		await text.evaluate((index) => {
			document.querySelector("main")!.scrollTop = -240;
			document.getSelection()!.selectAllChildren(document.querySelector("p:last-child")!);
			return index.selection();
		}),
	).toStrictEqual({ start: 60, end: 68, exact: "Selected" });
});

test("a cropped scroll container can still show a quote", async ({ page }) => {
	const text = await indexText(
		page,
		'<div style="height:80px;overflow:hidden"><div style="height:160px;overflow:auto"><span>Visible</span></div></div>',
	);
	expect(
		await text.evaluate((index) => {
			document.getSelection()!.selectAllChildren(document.body);
			return index.selection();
		}),
	).toStrictEqual({ start: 0, end: 7, exact: "Visible" });
});

for (const [kind, drawing] of [
	["a rectangle", '<rect width="300" height="60"/>'],
	["a path", '<path d="M0 0H300V60H0Z"/>'],
	["a transformed rectangle", '<rect width="300" height="60" transform="translate(0 0)"/>'],
	["a nested viewport", ""],
] as const) {
	test(`a chart label inside ${kind} can be quoted`, async ({ page }) => {
		const markup = '<text x="20" y="30">£852</text>';
		const content = drawing
			? `<defs><clipPath id="bounds">${drawing}</clipPath></defs><g clip-path="url(#bounds)">${markup}</g>`
			: `<svg width="200" height="60">${markup}</svg>`;
		const text = await indexText(
			page,
			`<div style="height:1200px"></div><svg width="300" height="60">${content}</svg>`,
		);
		expect(
			await text.evaluate((index) => {
				const label = document.querySelector("text")!;
				label.scrollIntoView();
				document.getSelection()!.selectAllChildren(label);
				const quote = index.selection();
				window.scrollTo(0, 0);
				return {
					quote,
					revealed: quote && index.reveal(quote),
					inView: label.getBoundingClientRect().top >= 0 && label.getBoundingClientRect().bottom <= window.innerHeight,
				};
			}),
		).toStrictEqual({ quote: { start: 0, end: 4, exact: "£852" }, revealed: true, inView: true });
	});
}

for (const [description, source] of [
	["a collapsed row", '<table><tr style="visibility:collapse"><td style="visibility:visible">Gone</td></tr></table>'],
	["a drawing collapsed to a line", '<svg><text y="25" transform="matrix(1 1 1 1 0 0)">Gone</text></svg>'],
] as const) {
	test(`a quote excludes text in ${description}`, async ({ page }) => {
		const text = await indexText(page, source);
		expect(
			await text.evaluate((index) => {
				document.getSelection()!.selectAllChildren(document.body);
				return { selected: index.selection(), revealed: index.reveal({ start: 0, end: 4, exact: "Gone" }) };
			}),
		).toStrictEqual({ selected: undefined, revealed: false });
	});
}

test("selections cannot include hidden words and later selections keep their offsets", async ({ page }) => {
	const hidden = [
		'<span hidden style="display:inline">secret </span>',
		"<span hidden>secret </span>",
		'<span style="display:none">secret </span>',
		'<span style="font-size:0">secret </span>',
		'<span style="visibility:hidden">secret </span>',
		'<span style="color:transparent"><b>secret </b></span>',
		'<svg><text y="15" fill="url(#missing)">secret </text></svg>',
		'<svg><defs><linearGradient id="clear"><stop stop-opacity="0"/></linearGradient></defs><text y="15" fill="url(#clear)">secret </text></svg>',
		'<svg><text y="15" fill="none">secret </text></svg>',
		'<svg><text y="15" fill-opacity="0">secret </text></svg>',
		'<span style="opacity:0"><b>secret </b></span>',
		"<svg><title>secret </title></svg>",
		"<svg><desc>secret </desc></svg>",
		"<svg><defs><text>secret </text></defs></svg>",
		"<svg><clipPath><text>secret </text></clipPath></svg>",
	];
	const paragraphs = hidden.map((item) => `<p>First ${item}last</p>`).join("");
	const text = await indexText(
		page,
		`${paragraphs}<p>First <span hidden> </span><span style="display:contents">last</span></p><svg><text y="15">October £852</text></svg>`,
	);
	const start = "First secret last\n".length * hidden.length;
	const chart = start + "First  last\n".length;
	expect(
		await text.evaluate((index) =>
			Array.from(document.querySelectorAll("p, body > svg text"), (element) => {
				document.getSelection()!.selectAllChildren(element);
				return index.selection();
			}),
		),
	).toStrictEqual([
		...Array.from({ length: hidden.length }),
		{ start, end: start + 11, exact: "First  last" },
		{ start: chart, end: chart + 12, exact: "October £852" },
	]);
});

test("quotes can include text beyond the viewport and inside a scrollable container", async ({ page }) => {
	const text = await indexText(
		page,
		'<p>Top</p><div style="height:1200px"></div><div style="overflow:hidden"><p style="height:2em;overflow:auto;margin:0"><span style="display:block;height:10em"></span>Bottom</p></div>',
	);
	expect(
		await text.evaluate((index) => {
			document.getSelection()!.selectAllChildren(document.body);
			return index.selection();
		}),
	).toStrictEqual({ start: 0, end: 10, exact: "Top\nBottom" });
});

test("the original pin retains the target’s ID selectors and their specificity", async ({ page }) => {
	const input = publishedPreviewFixture(`<style>
		p { display:none }
		#price { display:block }
		p.total { display:none }
		#original-pin { display:none }
		#price > em {color:red}
		</style><p id="original-pin">Other</p><p class="total" id="price"><em>Total</em></p>`);
	const review = await transformReviewRendition(input);
	const id = review.targets?.entries().find(([, target]) => target.label === "Total")?.[0];
	if (id === undefined) {
		throw new Error("Missing target");
	}
	const { document } = await transformReviewRendition(input, { originalPin: id });
	await page.setContent(document.html);
	await expect(page.locator("#original-pin")).toHaveText("Total");
	await expect(page.locator("#original-pin")).toBeVisible();
	await expect(page.getByText("Other")).toBeHidden();
	await expect(page.getByText("Total")).toHaveCSS("color", "rgb(255, 0, 0)");
});

test("authored rules cannot hide the highlights in an original quotation", async ({ page }) => {
	const input = publishedPreviewFixture(
		"<style>mark, tspan, #original-pin { display:none !important }</style>" +
			'<p>Sales</p><svg><text y="15">October £852</text></svg>',
	);
	const { document } = await transformReviewRendition(input, {
		originalQuote: { kind: "quote", start: 0, exact: "Sales\nOctober £852" },
	});
	await page.setContent(document.html);
	await expect(page.getByText("Sales")).toBeVisible();
	await expect(page.getByText("October £852")).toBeVisible();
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
