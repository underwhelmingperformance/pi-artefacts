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

for (const [cover, expected] of [
	["white", undefined],
	["transparent", { start: 0, end: 23, exact: "Before secret after\nEnd" }],
] as const) {
	test(`a ${cover} overlay gives the same quotation before and after scrolling`, async ({ page }) => {
		const text = await indexText(
			page,
			`<p>Before <svg width="200" height="45"><text x="20" y="30">secret</text><rect width="200" height="45" fill="${cover}"/></svg> after</p><div style="height:900px"></div><p>End</p>`,
		);
		expect(
			await text.evaluate((index) => {
				document.getSelection()!.selectAllChildren(document.body);
				const before = index.selection();
				window.scrollTo(0, document.documentElement.scrollHeight);
				const top = window.scrollY;
				const after = index.selection();
				return { before, after, stayed: top > 0 && window.scrollY === top };
			}),
		).toStrictEqual({ before: expected, after: expected, stayed: true });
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

for (const [border, expected] of [
	["outline", { start: 0, end: 5, exact: "April" }],
	["across label", undefined],
] as const) {
	test(`only the painted stroke blocks a chart label (${border})`, async ({ page }) => {
		const drawing = `<svg width="360" height="120" viewBox="0 0 180 60"><g transform="translate(35 10)"><text x="10" y="24">April</text>
			<rect width="100" height="${border === "outline" ? 40 : 19}" fill="transparent" stroke="red" stroke-width="4"/></g>
		</svg>`;
		const text = await indexText(page, drawing);
		expect(
			await text.evaluate((index) => {
				document.getSelection()!.selectAllChildren(document.querySelector("text")!);
				return { selected: index.selection(), revealed: index.reveal({ start: 0, end: 5, exact: "April" }) };
			}),
		).toStrictEqual({ selected: expected, revealed: expected !== undefined });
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

test("a quote cannot include an old price under its replacement", async ({ page }) => {
	const text = await indexText(
		page,
		'<p>Before</p><div style="display:grid"><p style="grid-area:1/1">Old price £49</p><p style="grid-area:1/1;background:white">Current price £29</p></div><p>After</p>',
	);
	expect(
		await text.evaluate((index) => {
			document.getSelection()!.selectAllChildren(document.body);
			return index.selection();
		}),
	).toBeUndefined();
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

for (const [kind, drawing, quote] of [
	[
		"angled axis",
		'<text x="10" y="90" transform="rotate(-30 10 90)">March 2025</text>',
		{ start: 0, end: 10, exact: "March 2025" },
	],
	[
		"partly covered",
		'<text x="10" y="90" font-family="monospace" font-size="16">This costs £500 in the first year only.</text><rect x="110" y="65" height="35" width="50" fill="white"/>',
		undefined,
	],
] as const) {
	test(`a quote checks painted letters in ${kind} labels`, async ({ page }) => {
		const text = await indexText(page, `<svg width="500" height="120">${drawing}</svg>`);
		expect(
			await text.evaluate((index) => {
				document.getSelection()!.selectAllChildren(document.body);
				return index.selection();
			}),
		).toStrictEqual(quote);
	});
}

for (const [layout, panel] of [
	["on the page", ""],
	["in a scrolled panel", "div{overflow:auto}p{padding-block:240px}"],
] as const) {
	test(`a quote excludes a price covered in the middle of a line ${layout}`, async ({ page }) => {
		const text = await indexText(
			page,
			`<style>main{display:grid;font:20px/1 monospace}div,span{grid-column:1;grid-row:1;height:120px}p{margin:0}span{margin-left:6ch;width:5ch;background:white}${panel}</style><main><div><p>Price £5000 including postage and packing</p></div><span>£100</span></main>`,
		);
		expect(
			await text.evaluate((index) => {
				const price = document.querySelector("p")!;
				document.getSelection()!.selectAllChildren(price);
				const exact = price.textContent;
				return {
					selected: index.selection(),
					revealed: index.reveal({ start: 0, end: exact.length, exact }),
					scroll: price.parentElement!.scrollTop,
				};
			}),
		).toStrictEqual({ selected: undefined, revealed: false, scroll: 0 });
	});
}

for (const [cover, start, source] of [
	[
		"a clip path",
		0,
		`<style>main{font:20px/1 monospace}p{margin:0;clip-path:url(#pair)}</style><main><p>Price £5000 including postage and packing</p></main><svg width="10" height="10"><defs><clipPath id="pair"><rect width="72" height="60"/><rect x="132" width="700" height="60"/></clipPath></defs></svg>`,
	],
	[
		"a stroke outside its drawing",
		0,
		`<style>main{display:grid;font:20px/1 monospace}p,svg{grid-column:1;grid-row:1;margin:0}svg{margin-left:6ch;width:5ch;height:1px;overflow:visible}</style><main><p>Price £5000 including postage and packing</p><svg><rect width="60" height="1" fill="none" stroke="white" stroke-width="45"/></svg></main>`,
	],
	[
		"a stroke outside a vertically unclipped drawing",
		0,
		`<style>main{display:grid;font:20px/1 monospace}p,svg{grid-column:1;grid-row:1;margin:0}svg{margin-top:-4px;margin-left:6ch;width:5ch;height:1px;overflow:clip visible}</style><main><p>Price £5000 including postage and packing</p><svg><rect width="60" height="1" fill="none" stroke="white" stroke-width="60"/></svg></main>`,
	],
] as const) {
	test(`a quote excludes a price hidden by ${cover}`, async ({ page }) => {
		const text = await indexText(page, source);
		expect(
			await text.evaluate((index, offset) => {
				const price = document.querySelector("p")!;
				document.getSelection()!.selectAllChildren(price);
				const exact = price.textContent;
				return {
					selected: index.selection(),
					revealed: index.reveal({ start: offset, end: offset + exact.length, exact }),
				};
			}, start),
		).toStrictEqual({ selected: undefined, revealed: false });
	});
}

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

for (const [gap, start, end, visible, exact, transform] of [
	["between letters", 45, 53, true, "ABCDEF", "none"],
	["over a letter", 32, 45, false, "ABCDEF", "none"],
	["inside an expanded capital", 145, 155, true, "Straße", "uppercase"],
] as const) {
	test(`a gap in a clip path ${gap} accounts for letter spacing`, async ({ page }) => {
		const text = await indexText(
			page,
			`<style>body{margin:0}p{font:20px/1.5 monospace;text-transform:${transform};letter-spacing:20px;margin:0;width:300px;clip-path:url(#gap)}</style><p>${exact}</p><svg width="0" height="0"><defs><clipPath id="gap"><rect width="${start}" height="50"/><rect x="${end}" width="500" height="50"/></clipPath></defs></svg>`,
		);
		const quote = { start: 0, end: exact.length, exact };
		expect(
			await text.evaluate((index, target) => {
				document.getSelection()!.selectAllChildren(document.querySelector("p")!);
				return { selected: index.selection(), revealed: index.reveal(target) };
			}, quote),
		).toStrictEqual({ selected: visible ? quote : undefined, revealed: visible });
	});
}

test("a quote cannot include a letter clipped by the left edge of the page", async ({ page }) => {
	const text = await indexText(
		page,
		`<style>body{margin:0}p{font:32px/1.5 Arial;margin:0 0 0 -6px}</style><main><p>iPhone</p></main>`,
	);
	expect(
		await text.evaluate((index) => {
			document.getSelection()!.selectAllChildren(document.querySelector("p")!);
			return { selected: index.selection(), revealed: index.reveal({ start: 0, end: 6, exact: "iPhone" }) };
		}),
	).toStrictEqual({ selected: undefined, revealed: false });
});

test("letter spacing cannot expose a covered minus sign in a quotation", async ({ page }) => {
	const text = await indexText(
		page,
		`<style>main{display:grid;font:20px/1 monospace}p,span{grid-area:1/1;margin:0}p{letter-spacing:20px}span{width:13px;background:white;margin-left:160px}</style><main><p>Cost -£100</p><span></span></main>`,
	);
	expect(
		await text.evaluate((index) => {
			document.getSelection()!.selectAllChildren(document.querySelector("p")!);
			return { selected: index.selection(), revealed: index.reveal({ start: 0, end: 10, exact: "Cost -£100" }) };
		}),
	).toStrictEqual({ selected: undefined, revealed: false });
});

test("a child covering a parent’s text does not make the parent’s words quotable", async ({ page }) => {
	const text = await indexText(
		page,
		'<style>.cover{display:grid;width:200px;line-height:20px}span{background:white;margin-top:-20px}</style><p>Before</p><p class="cover">Old price £49<span>Current price £29</span></p><p>After</p>',
	);
	expect(
		await text.evaluate((index) => {
			document.getSelection()!.selectAllChildren(document.body);
			return index.selection();
		}),
	).toBeUndefined();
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

test("a clip path keeps visible HTML quotable and excludes cropped words", async ({ page }) => {
	const text = await indexText(
		page,
		'<svg width="0" height="0"><defs><clipPath id="box"><rect width="400" height="100"/></clipPath></defs></svg><div style="clip-path:url(#box);width:350px;height:250px"><p>Visible passage</p><p style="margin-top:150px">Hidden</p></div>',
	);
	expect(
		await text.evaluate((index) =>
			Array.from(document.querySelectorAll("p"), (element) => {
				document.getSelection()!.selectAllChildren(element);
				const quote = index.selection();
				return quote && { quote, revealed: index.reveal(quote) };
			}),
		),
	).toStrictEqual([{ quote: { start: 0, end: 15, exact: "Visible passage" }, revealed: true }, undefined]);
});

test("selections cannot include hidden words and later selections keep their offsets", async ({ page }) => {
	const hidden = [
		'<span style="display:block;margin-left:-2000px">secret </span>',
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
		'<span style="display:block;height:0;overflow:hidden">secret </span>',
		'<span style="display:block;overflow:auto;height:40px"><span style="display:block;margin-top:-80px;height:20px">secret </span></span>',
		'<span style="display:block;height:20px;line-height:18px;overflow:hidden"><span style="display:block;height:18px"></span>secret </span>',
		'<span style="display:block;width:2ch;white-space:nowrap;overflow:hidden">secret </span>',
		'<span style="display:block;width:0;overflow:hidden"><b>secret </b></span>',
		'<span style="display:block;height:1em;overflow:clip"><span style="display:block;height:2em"></span>secret </span>',
		'<span style="display:block;height:1em;line-height:1;width:2ch;word-break:break-all;overflow:hidden">secret </span>',
		'<svg><defs><clipPath id="cut"><rect width="0" height="0"/></clipPath></defs><g clip-path="url(#cut)"><text y="16">secret </text></g></svg>',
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
