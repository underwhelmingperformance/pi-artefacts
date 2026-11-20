import { describe, expect, it } from "vitest";

import { createSourceHighlighter, escapeSource } from "../../src/server/source-highlighting.ts";
import type { HighlightLimits } from "../../src/server/source-highlighting.ts";
import { elements } from "../render/fixtures.ts";

const generous = { scanUnits: 100_000, spans: 10_000, expansionUnits: 400_000 };
function limits(file: Partial<HighlightLimits> = {}, publication: Partial<HighlightLimits> = {}) {
	return { file: { ...generous, ...file }, publication: { ...generous, ...publication } };
}

function sourceText(html: string): string {
	return elements(`<pre><code>${html}</code></pre>`, ["code"])[0]!.text;
}

describe(createSourceHighlighter, () => {
	it.each([
		["text/html", '<h1 title="Welcome">Hello</h1><!-- Note -->', ["syntax-tag", "syntax-comment"]],
		["image/svg+xml", '<svg><text x="1">Hello</text></svg>', ["syntax-tag"]],
		[
			"text/css",
			'/* Theme */ p { color: "blue"; width: 12px; }',
			["syntax-comment", "syntax-string", "syntax-number", "syntax-punctuation"],
		],
		[
			"text/javascript",
			'// Greeting\nconst title = "Hello"; /* Note */ true',
			["syntax-comment", "syntax-keyword", "syntax-string", "syntax-punctuation"],
		],
		[
			"application/json",
			'{"title":"Hello","count":12,"ready":true,"next":null}',
			["syntax-string", "syntax-number", "syntax-keyword", "syntax-punctuation"],
		],
	] as const)(
		"colours the explicit %s mapping using only fixed spans and exact source",
		(mediaType, source, classes) => {
			const result = createSourceHighlighter().render(source, mediaType);
			const spans = elements(result.html, ["span"]);
			expect(result.kind).toBe("highlighted");
			expect(sourceText(result.html)).toBe(source);
			expect(new Set(spans.map((span) => span.attributes["class"]))).toStrictEqual(new Set(classes));
			expect(elements(result.html, ["span"]).every((span) => Object.keys(span.attributes).join(",") === "class")).toBe(
				true,
			);
		},
	);

	it.each(["text/plain", "text/markdown", "application/javascript", "application/octet-stream"])(
		"does not auto-detect %s",
		(mediaType) => {
			const source = 'const title = "Hello"; <h1>Hi</h1>';
			expect(createSourceHighlighter().render(source, mediaType)).toStrictEqual({
				kind: "plain",
				reason: "unsupported",
				html: escapeSource(source),
				usage: { scanUnits: 0, spans: 0, expansionUnits: 0 },
			});
		},
	);

	it.each(["text/html", "image/svg+xml", "text/css", "text/javascript", "application/json", "text/plain"])(
		"preserves BOM, every newline, Unicode and literal entities for %s",
		(mediaType) => {
			const source = '\uFEFF<h1 title="Café">\r\n\t😀 e\u0301 &amp; &#60;</h1>\rEnd';
			expect(sourceText(createSourceHighlighter().render(source, mediaType).html)).toBe(source);
		},
	);

	it.each([
		[String.raw`"😀\" café"`, "text/javascript"],
		["/* Note\r\n😀", "text/css"],
		["<!-- Note\r😀", "text/html"],
		['<h1 title="one > two">Hello', "text/html"],
		["constellation trueValue", "text/javascript"],
	] as const)("keeps incomplete and quoted constructs exact: %s", (source, mediaType) => {
		const result = createSourceHighlighter().render(source, mediaType);
		expect(sourceText(result.html)).toBe(source);
	});

	it.each([
		["file", limits({ scanUnits: 4 })],
		["publication", limits({}, { scanUnits: 4 })],
	])("accepts the exact %s scan boundary and falls back one over", (_scope, settings) => {
		expect(createSourceHighlighter(settings).render("true", "application/json")).toStrictEqual({
			kind: "highlighted",
			html: '<span class="syntax-keyword">true</span>',
			usage: { scanUnits: 4, spans: 1, expansionUnits: 36 },
		});
		expect(createSourceHighlighter(settings).render("true ", "application/json")).toStrictEqual({
			kind: "plain",
			reason: "scan-limit",
			html: "true ",
			usage: { scanUnits: 0, spans: 0, expansionUnits: 0 },
		});
	});

	it.each([
		["file spans", limits({ spans: 1 }), "span-limit"],
		["publication spans", limits({}, { spans: 1 }), "span-limit"],
		["file expansion", limits({ expansionUnits: 36 }), "expansion-limit"],
		["publication expansion", limits({}, { expansionUnits: 36 }), "expansion-limit"],
	] as const)("accepts exact %s limits, with complete fallback one over", (_scope, settings, reason) => {
		expect(createSourceHighlighter(settings).render("true", "application/json").kind).toBe("highlighted");
		expect(createSourceHighlighter(settings).render("true false", "application/json")).toStrictEqual({
			kind: "plain",
			reason,
			html: "true false",
			usage: { scanUnits: 10, spans: 1, expansionUnits: 36 },
		});
	});

	it.each([
		["file", limits({ expansionUnits: 35 })],
		["publication", limits({}, { expansionUnits: 35 })],
	])("falls back when a wrapper is one unit above the %s expansion allowance", (_scope, settings) => {
		expect(createSourceHighlighter(settings).render("true", "application/json")).toStrictEqual({
			kind: "plain",
			reason: "expansion-limit",
			html: "true",
			usage: { scanUnits: 4, spans: 0, expansionUnits: 0 },
		});
	});

	it.each([
		[{ scanUnits: 8 }, "scan-limit", { scanUnits: 0, spans: 0, expansionUnits: 0 }],
		[{ spans: 2 }, "span-limit", { scanUnits: 4, spans: 0, expansionUnits: 0 }],
		[{ expansionUnits: 72 }, "expansion-limit", { scanUnits: 4, spans: 0, expansionUnits: 0 }],
	] as const)("shares the publication allowance across small files: %j", (budget, reason, usage) => {
		const renderer = createSourceHighlighter(limits({}, budget));
		expect([
			renderer.render("true", "application/json").kind,
			renderer.render("true", "application/json").kind,
		]).toStrictEqual(["highlighted", "highlighted"]);
		expect(renderer.render("true", "application/json")).toStrictEqual({ kind: "plain", reason, html: "true", usage });
	});

	it("reserves worst-case plain escaping independently of highlighting expansion", () => {
		const source = '"'.repeat(64 * 1024 + 1);
		expect(createSourceHighlighter().render(source, "application/json")).toStrictEqual({
			kind: "plain",
			reason: "scan-limit",
			html: "&quot;".repeat(source.length),
			usage: { scanUnits: 0, spans: 0, expansionUnits: 0 },
		});
	});

	it("keeps surrogate pairs and exact text across bounded escaping chunks", () => {
		const source = `${" ".repeat(4095)}😀\r\n${"&".repeat(4096)}e\u0301`;
		const html = escapeSource(source);
		expect(sourceText(html)).toBe(source);
	});

	it("charges abandoned scanning and spans and never truncates an expanded fallback", () => {
		const renderer = createSourceHighlighter(limits({ spans: 1 }, { scanUnits: 20, spans: 2 }));
		const source = '"&" "<"\r';
		const result = renderer.render(source, "application/json");
		expect(result).toStrictEqual({
			kind: "plain",
			reason: "span-limit",
			html: "&quot;&amp;&quot; &quot;&lt;&quot;&#13;",
			usage: { scanUnits: source.length, spans: 1, expansionUnits: 35 },
		});
		expect(sourceText(result.html)).toBe(source);
		expect(renderer.render("true", "application/json").kind).toBe("highlighted");
		expect(renderer.render("true", "application/json").kind).toBe("plain");
	});
});
