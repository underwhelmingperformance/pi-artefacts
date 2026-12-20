import { describe, expect, it } from "vitest";

import { capturePosition, restorePosition } from "../../src/browser/reading-position.ts";

const passage = "A section about the tide";
const anchor = { exact: passage, offset: 4, top: -3.5 };
const position = { anchor, ratio: 0.25, left: 146, columns: [] };

function viewport(...texts: readonly string[]) {
	const scrolls: ScrollToOptions[] = [];
	const text = texts.join("\n");
	return {
		scrolls,
		scrollTo: (options: Readonly<ScrollToOptions>) => {
			scrolls.push(options);
		},
		top: 250,
		maximum: 1000,
		left: 146,
		text,
		columns: new Map<string, { scrollLeft: number }>(),
		caret: () => ({ index: 4, top: -3.5 }),
		topAt: (index: number) => (index === text.lastIndexOf(passage) + 4 ? 526.5 : undefined),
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

	it("restores matching horizontal offsets independently of the page anchor", () => {
		const before = viewport();
		before.columns.set("table", { scrollLeft: 125 });
		before.columns.set("gone", { scrollLeft: 45 });
		const captured = capturePosition(before);
		const updated = viewport();
		updated.columns.set("new", { scrollLeft: 0 });
		updated.columns.set("table", { scrollLeft: 0 });
		restorePosition(captured, updated);
		expect([...updated.columns]).toStrictEqual([
			["new", { scrollLeft: 0 }],
			["table", { scrollLeft: 125 }],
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
		{ ...position, columns: [{ key: "table", left: Infinity }] },
		{ ...position, columns: [undefined] },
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
