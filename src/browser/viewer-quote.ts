import type { QuoteRange } from "../domain/review-text.ts";

export interface SelectedText extends QuoteRange {
	readonly exact: string;
}

function isRange(value: unknown): value is QuoteRange {
	if (typeof value !== "object" || !value || !("start" in value && "end" in value)) {
		return false;
	}
	const { start, end } = value;
	return (
		typeof start === "number" &&
		Number.isSafeInteger(start) &&
		start >= 0 &&
		typeof end === "number" &&
		Number.isSafeInteger(end) &&
		end > start
	);
}

export function selectedText(value: unknown): value is SelectedText {
	if (!isRange(value) || !("exact" in value)) {
		return false;
	}
	const { start, end, exact } = value;
	return typeof exact === "string" && exact.length === end - start && exact.trim() !== "" && exact.isWellFormed();
}
