import { AssertionError } from "node:assert";

import type { Page } from "@playwright/test";

import { assertOffline, expect, routeOffline, test } from "./offline-fixture.ts";

async function mathsFonts(page: Readonly<Pick<Page, "evaluate">>): Promise<void> {
	const faces = await page.evaluate(async () => {
		const loaded = await document.fonts.load("italic 16px KaTeX_Math", "x");
		return loaded.map((face) => ({ family: face.family, style: face.style, status: face.status }));
	});
	expect(faces).toStrictEqual([{ family: "KaTeX_Math", style: "italic", status: "loaded" }]);
}

test("Mermaid renders a flowchart SVG from the shipped global", async ({ page, assets }) => {
	await page.goto(`${assets.origin}/mermaid`);
	await expect(page.locator("#state")).toHaveText("ready");
	expect(
		await page.locator("#diagram").evaluate((diagram) => {
			const svg = diagram.querySelector("svg");
			return {
				svgs: diagram.querySelectorAll("svg").length,
				labels: [...diagram.querySelectorAll(".nodeLabel")].map((label) => label.textContent),
				edges: diagram.querySelectorAll(".flowchart-link").length,
				visible: (svg?.getBoundingClientRect().width ?? 0) > 0 && (svg?.getBoundingClientRect().height ?? 0) > 0,
			};
		}),
	).toStrictEqual({ svgs: 1, labels: ["Start", "Finish"], edges: 1, visible: true });
	expect(assets.loaded.toSorted()).toStrictEqual([assets.entrypoints.mermaid]);
	expect(assets.inventory).toHaveLength(69);
});

test("Mermaid legacy maths labels use local KaTeX CSS and fonts", async ({ page, assets }) => {
	await page.goto(`${assets.origin}/mermaid-maths`);
	await expect(page.locator("#state")).toHaveText("ready");
	await mathsFonts(page);
	expect(
		await page.locator("#diagram").evaluate((diagram) => ({
			svgs: diagram.querySelectorAll("svg").length,
			maths: diagram.querySelectorAll(".katex-html").length,
			visualText: diagram.querySelector(".katex-html")?.textContent,
			font: getComputedStyle(diagram.querySelector(".katex-html .mathnormal") ?? diagram).fontFamily,
			edges: diagram.querySelectorAll(".flowchart-link").length,
		})),
	).toStrictEqual({ svgs: 1, maths: 1, visualText: "x2", font: "KaTeX_Math", edges: 1 });
	expect(assets.loaded.toSorted()).toStrictEqual(
		[
			assets.entrypoints.katexCss,
			"katex/fonts/KaTeX_Main-Regular.woff2",
			"katex/fonts/KaTeX_Math-Italic.woff2",
			assets.entrypoints.mermaid,
		].toSorted(),
	);
});

test("Chart.js draws two proportional bars on a real canvas", async ({ page, assets }) => {
	await page.goto(`${assets.origin}/chart`);
	await expect(page.locator("#state")).toHaveText("ready");
	expect(
		await page.locator("canvas").evaluate((canvas) => {
			if (!(canvas instanceof HTMLCanvasElement)) {
				throw new TypeError("Expected a canvas element");
			}
			const context = canvas.getContext("2d");
			if (context === null) {
				throw new Error("Missing real canvas 2D context");
			}
			const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
			const bars: number[] = [];
			let inBar = false;
			for (let column = 0; column < canvas.width; column += 1) {
				let red = 0;
				for (let row = 0; row < canvas.height; row += 1) {
					const offset = (row * canvas.width + column) * 4;
					if (data[offset] === 255 && data[offset + 1] === 0 && data[offset + 2] === 0 && data[offset + 3] === 255) {
						red += 1;
					}
				}
				if (red > 0 && !inBar) {
					bars.push(red);
				}
				inBar = red > 0;
			}
			const [first = 0, second = 0] = bars;
			return {
				dimensions: [canvas.width, canvas.height],
				bars: bars.length,
				visible: first > 50 && second > 100,
				proportional: Math.abs(second - first * 2) <= 2,
			};
		}),
	).toStrictEqual({ dimensions: [320, 200], bars: 2, visible: true, proportional: true });
	expect(assets.loaded).toStrictEqual([assets.entrypoints.chartjs]);
});

test("D3 binds data to visible SVG bars", async ({ page, assets }) => {
	await page.goto(`${assets.origin}/d3`);
	await expect(page.locator("#state")).toHaveText("ready");
	expect(
		await page.locator("#bars rect").evaluateAll((bars) =>
			bars.map((bar) => ({
				x: bar.getAttribute("x"),
				y: bar.getAttribute("y"),
				width: bar.getAttribute("width"),
				height: bar.getAttribute("height"),
				fill: getComputedStyle(bar).fill,
				visible: bar.getBoundingClientRect().width > 0 && bar.getBoundingClientRect().height > 0,
			})),
		),
	).toStrictEqual([
		{ x: "0", y: "80", width: "20", height: "20", fill: "rgb(70, 130, 180)", visible: true },
		{ x: "30", y: "60", width: "20", height: "40", fill: "rgb(70, 130, 180)", visible: true },
		{ x: "60", y: "40", width: "20", height: "60", fill: "rgb(70, 130, 180)", visible: true },
	]);
	expect(assets.loaded).toStrictEqual([assets.entrypoints.d3]);
});

for (const scheme of ["light", "dark"] as const) {
	test(`highlight.js renders code and diff markup with ${scheme} CSS`, async ({ page, assets }) => {
		await page.goto(`${assets.origin}/highlight-${scheme}`);
		await expect(page.locator("#state")).toHaveText("ready");
		expect(
			await page.locator("code").evaluateAll((blocks) =>
				blocks.map((block) => ({
					text: block.textContent,
					highlighted: block.classList.contains("hljs"),
					tokens: [...block.querySelectorAll("span")].map((span) => ({ text: span.textContent, kind: span.className })),
					background: getComputedStyle(block).backgroundColor,
				})),
			),
		).toStrictEqual([
			{
				text: "const answer = 42;",
				highlighted: true,
				tokens: [
					{ text: "const", kind: "hljs-keyword" },
					{ text: "42", kind: "hljs-number" },
				],
				background: scheme === "light" ? "rgb(255, 255, 255)" : "rgb(13, 17, 23)",
			},
			{
				text: "- old\n+ new",
				highlighted: true,
				tokens: [
					{ text: "- old", kind: "hljs-deletion" },
					{ text: "+ new", kind: "hljs-addition" },
				],
				background: scheme === "light" ? "rgb(255, 255, 255)" : "rgb(13, 17, 23)",
			},
		]);
		expect(assets.loaded.toSorted()).toStrictEqual(
			[
				assets.entrypoints.highlight,
				scheme === "light" ? assets.entrypoints.highlightLightCss : assets.entrypoints.highlightDarkCss,
			].toSorted(),
		);
	});
}

test("KaTeX renders server and browser maths with loaded local font faces", async ({ page, assets }) => {
	await page.goto(`${assets.origin}/maths`);
	await expect(page.locator("#state")).toHaveText("ready");
	await mathsFonts(page);
	expect(
		await page.locator("#server-maths, #client-maths").evaluateAll((containers) =>
			containers.map((container) => ({
				annotation: container.querySelector("annotation")?.textContent,
				visualText: container.querySelector(".katex-html")?.textContent,
				font: getComputedStyle(container.querySelector(".mathnormal") ?? container).fontFamily,
				visible: (container.querySelector(".katex-html")?.getBoundingClientRect().width ?? 0) > 0,
			})),
		),
	).toStrictEqual([
		{ annotation: "x^2", visualText: "x2", font: "KaTeX_Math", visible: true },
		{ annotation: "x^2", visualText: "x2", font: "KaTeX_Math", visible: true },
	]);
	expect(assets.loaded.toSorted()).toStrictEqual(
		[
			assets.entrypoints.katex,
			assets.entrypoints.katexCss,
			"katex/fonts/KaTeX_Main-Regular.woff2",
			"katex/fonts/KaTeX_Math-Italic.woff2",
		].toSorted(),
	);
});

test("a missing script fails visibly without a CDN fallback", async ({ page, assets }) => {
	const url = `${assets.origin}/assets/${assets.entrypoints.d3}`;
	await page.route(url, (route) => route.abort("failed"));
	const failed = page.waitForEvent("requestfailed", (request) => request.url() === url);
	await page.goto(`${assets.origin}/d3`);
	const request = await failed;
	expect(request.url()).toBe(url);
	await expect(page.locator("#state")).toContainText("failed: ReferenceError: d3 is not defined");
	await expect(page.locator("#bars rect")).toHaveCount(0);
	expect(assets.loaded).toStrictEqual([]);
});

test("outbound attempts are aborted and make the offline assertion fail", async ({ context, page }) => {
	const attempts = await routeOffline(context, "http://127.0.0.1:1");
	const url = "https://offline-canary.invalid/forbidden.js";
	const failed = page.waitForEvent("requestfailed", (request) => request.url() === url);
	expect(
		await page.evaluate(async (target) => {
			try {
				await fetch(target);
				return "unexpected success";
			} catch {
				return "blocked";
			}
		}, url),
	).toBe("blocked");
	const request = await failed;
	expect(request.url()).toBe(url);
	expect(attempts).toStrictEqual([url]);
	expect(() => {
		assertOffline(attempts);
	}).toThrow(AssertionError);
});
