import type { OriginalQuoteAnchor } from "./annotation-resolution.ts";
import { fixedDataFields, InputValidationError } from "./input-errors.ts";

export const REVIEW_CONTEXT_LIMIT = 160;

export interface QuoteRange {
	readonly start: number;
	readonly end: number;
}

export function quoteRange(value: unknown): QuoteRange {
	const fields = fixedDataFields(value, [["start", "end"]]);
	const start = fields.get("start");
	const end = fields.get("end");
	if (
		typeof start !== "number" ||
		typeof end !== "number" ||
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		end <= start
	) {
		throw new InputValidationError("Expected a non-empty range of UTF-16 offsets.");
	}
	return { start: start === 0 ? 0 : start, end };
}

const blocks = new Set([
	"address",
	"article",
	"aside",
	"blockquote",
	"caption",
	"dd",
	"details",
	"div",
	"dl",
	"dt",
	"figcaption",
	"figure",
	"footer",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hr",
	"li",
	"main",
	"nav",
	"ol",
	"p",
	"pi-placeholder",
	"pre",
	"section",
	"summary",
	"table",
	"td",
	"th",
	"tr",
	"ul",
]);

export class ReviewText {
	#value = "";
	#separate = false;

	get value(): string {
		return this.#value;
	}

	boundary(tag: string) {
		if (tag === "br") {
			this.#value += "\n";
			this.#separate = false;
			return;
		}
		if (blocks.has(tag)) {
			this.#separate = true;
		}
	}

	append(text: string): QuoteRange {
		if (text.length === 0) {
			return { start: this.#value.length, end: this.#value.length };
		}
		if (this.#separate && this.#value.length > 0 && !this.#value.endsWith("\n") && !text.startsWith("\n")) {
			this.#value += "\n";
		}
		this.#separate = false;
		const start = this.#value.length;
		this.#value += text;
		return { start, end: this.#value.length };
	}
}

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

export function graphemeBoundaries(text: string): Readonly<Uint8Array> {
	const boundaries = new Uint8Array(text.length + 1);
	for (const { index } of graphemes.segment(text)) {
		boundaries[index] = 1;
	}
	boundaries[text.length] = 1;
	return boundaries;
}

export function quoteAt(text: string, { start, end }: QuoteRange): OriginalQuoteAnchor | undefined {
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > text.length) {
		return undefined;
	}
	const segments = graphemes.segment(text);
	if (segments.containing(start)?.index !== start || (end < text.length && segments.containing(end)?.index !== end)) {
		return undefined;
	}
	const exact = text.slice(start, end);
	if (!exact.isWellFormed() || exact.trim() === "") {
		return undefined;
	}
	const before = segments.containing(start - REVIEW_CONTEXT_LIMIT);
	const after = segments.containing(end + REVIEW_CONTEXT_LIMIT);
	const prefix = text.slice(before?.index ?? 0, start);
	const suffix = text.slice(end, after?.index ?? text.length);
	return { kind: "quote", exact, start, ...(prefix === "" ? {} : { prefix }), ...(suffix === "" ? {} : { suffix }) };
}
