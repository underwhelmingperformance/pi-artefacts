import { describe, expect, it } from "vitest";

import { staticInlineStyle } from "../../src/export/inline-style.ts";

describe("static inline presentation", () => {
	it.each([
		["color: #123456; background-color: white", "color: #123456; background-color: white"],
		[
			"font-size: 1.25rem; font-weight: 600; font-style: italic",
			"font-size: 1.25rem; font-weight: 600; font-style: italic",
		],
		["text-align: center; text-decoration: underline", "text-align: center; text-decoration: underline"],
		[" color : blue ; ; font-size: 12px; ", "color: blue; font-size: 12px"],
	])("preserves supported presentation: %s", (source, value) => {
		expect(staticInlineStyle(source)).toStrictEqual({ value, reduced: false });
	});

	it.each([
		["display: grid; color: navy; margin: 1rem", "color: navy"],
		["font-family: Report; color: rgb(0, 0, 0)", ""],
		["font-size: 120px; font-weight: bold", "font-weight: bold"],
		["p { color: blue }", ""],
	])("reports unsupported presentation rather than copying general CSS: %s", (source, value) => {
		expect(staticInlineStyle(source)).toStrictEqual({ value, reduced: true });
	});
});
