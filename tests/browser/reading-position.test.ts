import { describe, expect, it } from "vitest";

import { capturePosition, restorePosition } from "../../src/browser/reading-position.ts";

const passage = "A section about the tide";
const anchor = { exact: passage, offset: 4, top: -3.5 };
const position = { anchor, ratio: 0.25, left: 146, scrollers: [] };

function area(text: string) {
	const scrolls: ScrollToOptions[] = [];
	return {
		scrolls,
		scrollTo: (options: Readonly<ScrollToOptions>) => {
			scrolls.push(options);
		},
		top: 250,
		viewportTop: 40,
		maximum: 1000,
		left: 146,
		caret: () => ({ index: 4, top: -3.5 }),
		topAt: (index: number) => (index === text.lastIndexOf(passage) + 4 ? 526.5 : undefined),
	};
}

function viewport(...texts: readonly string[]) {
	const text = texts.join("\n");
	return {
		...area(text),
		containsLine: () => true,
		text,
		scrollersAt: () => [],
		scrollers: new Map<string, ReturnType<typeof area>>(),
	};
}

describe("reading position in a live rendition", () => {
	it.each([[passage], [`${passage} tables`, passage], [`${passage} tables`]])(
		"keeps a visible character at its previous height after an insertion (%s)",
		(...texts) => {
			const captured = capturePosition(viewport(passage));
			expect(captured).toStrictEqual(position);

			const updated = viewport(...texts);
			restorePosition(captured, updated);
			expect(updated.scrolls).toStrictEqual([{ left: 146, top: 780, behavior: "instant" }]);
		},
	);

	it("finds the character again when a long paragraph grows before the visible line", () => {
		const text = `${"Earlier lines. ".repeat(20)}${passage}${" Later lines.".repeat(20)}`;
		const index = text.indexOf(passage);
		const captured = capturePosition({ ...viewport(text), caret: () => ({ index, top: 10 }) });
		const updated = viewport(`Extra. ${text}`);
		restorePosition(captured, {
			...updated,
			topAt: (offset: number) => 430 + offset - (index + 7),
		});
		expect(updated.scrolls).toStrictEqual([{ left: 146, top: 670, behavior: "instant" }]);
	});

	it("tracks a short passage even if the adjacent paragraphs change", () => {
		const before = viewport("Introduction", passage, "Conclusion");
		const captured = capturePosition({ ...before, caret: () => ({ index: "Introduction\n".length + 4, top: -3.5 }) });
		expect(captured).toStrictEqual(position);
		const updated = viewport("New heading", passage, "New footer");
		restorePosition(captured, updated);
		expect(updated.scrolls).toStrictEqual([{ left: 146, top: 780, behavior: "instant" }]);
	});

	it("restores matching scroll areas independently of the page anchor", () => {
		const before = viewport(passage);
		before.scrollers.set("main", area(passage));
		before.scrollers.set("table", { ...area(""), top: 0, left: 125 });
		before.scrollers.set("gone", area(""));
		const captured = capturePosition({ ...before, top: 0 });

		const updated = viewport("New heading", passage);
		const main = area(updated.text);
		const table = area("");
		const added = area("");
		updated.scrollers.set("new", added);
		updated.scrollers.set("main", main);
		updated.scrollers.set("table", table);
		restorePosition(captured, { ...updated, scrollersAt: () => [main] });

		expect([updated.scrolls, main.scrolls, table.scrolls, added.scrolls]).toStrictEqual([
			[{ left: 146, top: 0, behavior: "instant" }],
			[{ left: 146, top: 780, behavior: "instant" }],
			[{ left: 125, top: 0, behavior: "instant" }],
			[],
		]);
	});

	it("matches each nested area once when removing an earlier sibling changes both keys", () => {
		const before = viewport(passage);
		before.scrollers.set("second", area(passage));
		before.scrollers.set("third", { ...area(passage), left: 28 });
		const captured = capturePosition(before);

		const updated = viewport(passage);
		const outer = area(passage);
		const inner = area(passage);
		updated.scrollers.set("first", outer);
		updated.scrollers.set("second", inner);
		restorePosition(captured, { ...updated, scrollersAt: () => [inner, outer] });

		expect([outer.scrolls, inner.scrolls]).toStrictEqual([
			[{ left: 146, top: 780, behavior: "instant" }],
			[{ left: 28, top: 780, behavior: "instant" }],
		]);
	});

	it("restores the passage on the page when only a horizontal scrollbar remains inside main", () => {
		const before = viewport(passage);
		before.scrollers.set("main", area(passage));
		const captured = capturePosition({ ...before, top: 0, left: 0 });
		const updated = viewport(passage);
		const row = { ...area(passage), maximum: 0 };
		restorePosition(captured, { ...updated, scrollersAt: () => [row] });
		expect([updated.scrolls, row.scrolls]).toStrictEqual([[{ left: 0, top: 740, behavior: "instant" }], []]);
	});

	it("keeps the visible columns when a panel expands to its full height", () => {
		const before = viewport(passage);
		before.scrollers.set("code", area(passage));
		const captured = capturePosition({ ...before, top: 0, left: 0 });
		const updated = viewport(passage);
		const code = { ...area(passage), maximum: 0, top: 0, left: 0 };
		updated.scrollers.set("code", code);
		restorePosition(captured, { ...updated, scrollersAt: () => [code] });
		expect([updated.scrolls, code.scrolls]).toStrictEqual([
			[{ left: 0, top: 740, behavior: "instant" }],
			[{ left: 146, top: 0, behavior: "instant" }],
		]);
	});

	it("keeps a panel passage below a drawing when the document grows below the panel", () => {
		const before = viewport(passage);
		before.scrollers.set("main", { ...area(passage), viewportTop: 377.5 });
		const captured = capturePosition({ ...before, top: 180, left: 0, caret: (): undefined => undefined });
		const updated = viewport(passage, "New section");
		const main = area(passage);
		updated.scrollers.set("main", main);
		restorePosition(captured, { ...updated, top: 0, maximum: 5000, topAt: () => 554, scrollersAt: () => [main] });
		expect([updated.scrolls, main.scrolls]).toStrictEqual([
			[{ left: 0, top: 180, behavior: "instant" }],
			[{ left: 146, top: 780, behavior: "instant" }],
		]);
	});

	it("keeps the top of the document visible and preserves a negative horizontal scroll offset", () => {
		const start = capturePosition({ ...viewport(passage), top: 0, left: -40 });
		const updated = viewport(passage);
		restorePosition(start, updated);
		expect(updated.scrolls).toStrictEqual([{ left: -40, top: 0, behavior: "instant" }]);
	});

	it.each([
		{ before: [passage, passage], after: [passage] },
		{ before: [passage], after: [passage, passage] },
		{ before: [passage], after: ["Rewritten"] },
	])("uses the scroll fraction when the passage is missing or ambiguous (%j)", ({ before, after }) => {
		const updated = viewport(...after);
		restorePosition(capturePosition(viewport(...before)), { ...updated, maximum: 2000 });
		expect(updated.scrolls).toStrictEqual([{ left: 146, top: 500, behavior: "instant" }]);
	});

	it("falls back when the search cannot establish uniqueness within its budget", () => {
		const updated = viewport(passage, "x".repeat(1_048_576));
		restorePosition(position, { ...updated, maximum: 2000 });
		expect(updated.scrolls).toStrictEqual([{ left: 146, top: 500, behavior: "instant" }]);
	});

	it("uses the scroll fraction if the browser cannot find a visible caret", () => {
		const captured = capturePosition({ ...viewport(passage), caret: (): undefined => undefined });
		expect(captured).toStrictEqual({ ...position, anchor: undefined });
	});

	it.each([
		undefined,
		{ ...position, ratio: 1.1 },
		{ ...position, left: NaN },
		{ ...position, scrollers: [{ ...position, key: "table", viewportTop: 0, left: Infinity }] },
		{ ...position, scrollers: [undefined] },
		{ ...position, scrollers: [{ ...position, key: "main", viewportTop: Infinity }] },
		{ ...position, scrollers: [{ ...position, key: "main", viewportTop: 0, ratio: -0.1 }] },
		{ ...position, scrollers: [{ ...position, key: "main", viewportTop: 0, anchor: { ...anchor, top: NaN } }] },
		{ ...position, anchor: { ...anchor, top: Infinity } },
		{ ...position, anchor: { ...anchor, offset: passage.length } },
		{ ...position, anchor: { ...anchor, exact: " ".repeat(4) } },
		{ ...position, anchor: { ...anchor, exact: "a".repeat(1024) } },
	])("ignores a malformed position (%j)", (input) => {
		const updated = viewport(passage);
		restorePosition(input, updated);
		expect(updated.scrolls).toStrictEqual([]);
	});
});
