const KEYWORDS: Readonly<Record<string, readonly string[]>> = {
	"font-weight": ["normal", "bold", "400", "500", "600", "700"],
	"font-style": ["normal", "italic"],
	"text-align": ["left", "right", "center", "justify", "start", "end"],
	"text-decoration": ["none", "underline", "line-through"],
};
const COLOURS = new Set(["black", "white", "red", "green", "blue", "grey", "gray", "navy", "teal", "purple", "maroon"]);

/** This is a declaration grammar, not a scrubber for general CSS. */
export function staticInlineStyle(source: string): { readonly value: string; readonly reduced: boolean } {
	const retained: string[] = [];
	let reduced = false;
	for (const declaration of source.split(";")) {
		if (declaration.trim() === "") {
			continue;
		}
		const match = /^\s*(?<property>[a-z-]+)\s*:\s*(?<value>[^:;]+?)\s*$/u.exec(declaration);
		const property = match?.groups?.["property"] ?? "";
		const value = match?.groups?.["value"] ?? "";
		let supported = Object.hasOwn(KEYWORDS, property) && KEYWORDS[property]?.includes(value) === true;
		if (["color", "background-color"].includes(property)) {
			supported = COLOURS.has(value) || /^#(?:[\da-f]{3}|[\da-f]{6})$/u.test(value);
		}
		if (property === "font-size") {
			const size = /^(?<amount>\d{1,2}(?:\.\d{1,2})?)(?<unit>px|em|rem)$/u.exec(value);
			const amount = Number(size?.groups?.["amount"]);
			supported =
				size !== null &&
				amount >= (size.groups?.["unit"] === "px" ? 8 : 0.5) &&
				amount <= (size.groups?.["unit"] === "px" ? 72 : 4);
		}
		if (supported) {
			retained.push(`${property}: ${value}`);
		} else {
			reduced = true;
		}
	}
	return { value: retained.join("; "), reduced };
}
