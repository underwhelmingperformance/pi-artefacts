import { describe, expect, it } from "vitest";

import { quoteAt, ReviewText } from "../../src/domain/review-text.ts";

describe(ReviewText, () => {
	it("indexes adjacent inline text without normalising combining marks or splitting emoji", () => {
		const text = new ReviewText();
		const runs = [text.append("Pre ca"), text.append("fe"), text.append("\u0301 🌍"), text.append(" and 🧑‍🚀")];
		expect({ runs, text: text.value, quote: quoteAt(text.value, { start: 4, end: 12 }) }).toStrictEqual({
			runs: [
				{ start: 0, end: 6 },
				{ start: 6, end: 8 },
				{ start: 8, end: 12 },
				{ start: 12, end: 22 },
			],
			text: "Pre cafe\u0301 🌍 and 🧑‍🚀",
			quote: { kind: "quote", start: 4, exact: "cafe\u0301 🌍", prefix: "Pre ", suffix: " and 🧑‍🚀" },
		});
	});

	it("separates blocks while preserving authored line endings and explicit breaks", () => {
		const text = new ReviewText();
		text.boundary("section");
		text.append("Name");
		text.boundary("p");
		text.boundary("p");
		text.append("Value\n");
		text.boundary("pre");
		text.append("North");
		text.boundary("br");
		text.boundary("br");
		const last = text.append("South");
		text.boundary("section");
		expect({ text: text.value, last }).toStrictEqual({
			text: "Name\nValue\nNorth\n\nSouth",
			last: { start: 18, end: 23 },
		});
	});

	it.each([
		[-1, 1],
		[0, 1.1],
		[4, 4],
		[4, 8],
		[8, 10],
		[10, 11],
		[17, 19],
		[17, 23],
		[3, 4],
		[8, 5],
	])("rejects the incomplete selection %i to %i", (start, end) => {
		expect(quoteAt("Pre cafe\u0301 🌍 and 🧑‍🚀", { start, end })).toBeUndefined();
	});
});
