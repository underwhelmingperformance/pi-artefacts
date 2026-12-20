import { ReviewText } from "../domain/review-text.ts";
import type { QuoteRange } from "../domain/review-text.ts";
import { bounded } from "./review-pin-geometry.ts";

interface Anchor {
	readonly exact: string;
	readonly offset: number;
	readonly top: number;
}

interface Column {
	readonly key: string;
	readonly left: number;
}

export interface ReadingPosition {
	readonly anchor: Anchor | undefined;
	readonly ratio: number;
	readonly left: number;
	readonly columns: readonly Column[];
}

interface Caret {
	readonly index: number;
	readonly top: number;
}

interface Viewport {
	readonly left: number;
	readonly top: number;
	readonly maximum: number;
	readonly text: string;
	readonly columns: ReadonlyMap<string, Pick<Element, "scrollLeft">>;
	readonly caret: () => Caret | undefined;
	readonly topAt: (index: number) => number | undefined;
	readonly scrollTo: (options: Readonly<ScrollToOptions>) => void;
}

const passageLength = 96;

function columnKey(tag: string, text: string): string {
	let checksum = 0;
	for (const character of text) {
		checksum = Math.imul(checksum, 65_599) + (character.codePointAt(0) ?? 0);
	}
	return `${tag}:${text.length}:${checksum}`;
}

class BrowserViewport implements Viewport {
	readonly #runs = new Map<Node, QuoteRange>();
	readonly #gaps: QuoteRange[] = [];
	readonly columns = new Map<string, Element>();
	readonly left = window.scrollX;
	readonly top = window.scrollY;
	readonly text: string;

	constructor() {
		const text = new ReviewText();
		const preserved: QuoteRange[] = [];
		const occurrences = new Map<string, number>();
		const visit = (node: unknown) => {
			if (node instanceof Text && node.length > 0) {
				const pre = node.parentElement?.closest("pre");
				const run = text.append(pre ? node.data : node.data.replaceAll(/[\t\n\r]/gu, " "));
				this.#runs.set(node, run);
				if (pre) {
					preserved.push(run);
				}
				return;
			}
			if (!(node instanceof Element)) {
				return;
			}
			const tag = node.localName;
			if (tag === "script" || tag === "style") {
				return;
			}
			if (tag === "pre" || tag === "table") {
				const key = columnKey(tag, node.textContent);
				const occurrence = occurrences.get(key) ?? 0;
				occurrences.set(key, occurrence + 1);
				this.columns.set(`${occurrence}:${key}`, node);
			}
			text.boundary(tag);
			if (tag !== "br") {
				node.childNodes.forEach(visit);
				text.boundary(tag);
			}
		};
		visit(document.body);
		const raw = text.value;
		const runs = preserved.values();
		let pre = runs.next().value;
		this.text = raw.replaceAll(/ +/gu, (spaces: string, start: number) => {
			while (pre && pre.end <= start) {
				pre = runs.next().value;
			}
			if (pre && pre.start <= start) {
				return spaces;
			}
			const end = start + spaces.length;
			const edge = start === 0 || raw[start - 1] === "\n" || end === raw.length || raw[end] === "\n";
			const keep = edge ? "" : " ";
			if (spaces.length > keep.length) {
				this.#gaps.push({ start: start + keep.length, end });
			}
			return keep;
		});
	}

	get maximum() {
		const root = document.documentElement;
		return Math.max(0, root.scrollHeight - root.clientHeight);
	}

	caret(): Caret | undefined {
		const { clientWidth, clientHeight } = document.documentElement;
		for (const vertical of [2, 24, 64, 120, clientHeight / 3, clientHeight / 2]) {
			for (const horizontal of [0.5, 0.2, 0.8, 0.05]) {
				const caret = document.caretPositionFromPoint?.(clientWidth * horizontal, vertical);
				const run = caret && this.#runs.get(caret.offsetNode);
				if (!caret || !run) {
					continue;
				}
				const index = this.#textIndex(Math.min(run.start + caret.offset, run.end - 1));
				const rect = this.#bounds(index, false);
				if (rect && rect.bottom > 0 && rect.top < clientHeight && rect.right > 0 && rect.left < clientWidth) {
					return { index, top: rect.top };
				}
			}
		}
		return undefined;
	}

	topAt(index: number) {
		return this.#bounds(index, true)?.top;
	}

	scrollTo(options: Readonly<ScrollToOptions>) {
		window.scrollTo(options);
	}

	#textIndex(offset: number): number {
		let index = offset;
		for (const gap of this.#gaps) {
			if (gap.start > offset) {
				break;
			}
			index -= Math.min(gap.end, offset + 1) - gap.start;
		}
		return index;
	}

	#bounds(index: number, reveal: boolean): DOMRect | undefined {
		for (const gap of this.#gaps) {
			if (gap.start > index) {
				break;
			}
			index += gap.end - gap.start;
		}
		const match = this.#runs.entries().find(([, { start, end }]) => start <= index && index < end);
		if (!match) {
			return undefined;
		}
		const [node, { start }] = match;
		for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
			if (
				reveal &&
				ancestor instanceof HTMLDetailsElement &&
				!ancestor.open &&
				ancestor.querySelector(":scope > summary")?.contains(node) !== true
			) {
				ancestor.open = true;
			}
			const style = getComputedStyle(ancestor);
			if (style.position === "sticky" || style.position === "fixed" || style.visibility !== "visible") {
				return undefined;
			}
		}
		const range = document.createRange();
		range.setStart(node, index - start);
		range.setEnd(node, index - start + 1);
		const rect = range.getBoundingClientRect();
		return rect.height > 0 && rect.width > 0 ? rect : undefined;
	}
}

function uniqueCharacter(text: string, { exact, offset }: Anchor): number | undefined {
	if (text.length > 1_048_576) {
		return undefined;
	}
	if (exact.length < passageLength) {
		const lines = `\n${text}\n`;
		const line = `\n${exact}\n`;
		const whole = lines.indexOf(line);
		if (whole !== -1) {
			return lines.includes(line, whole + 1) ? undefined : whole + offset;
		}
	}
	const start = text.indexOf(exact);
	return start === -1 || text.includes(exact, start + 1) ? undefined : start + offset;
}

function captureAnchor(view: Viewport): Anchor | undefined {
	const caret = view.caret();
	if (!caret) {
		return undefined;
	}
	const { text } = view;
	const { index, top } = caret;
	const first = text.lastIndexOf("\n", index) + 1;
	const next = text.indexOf("\n", index);
	const end = next === -1 ? text.length : next;
	const start = Math.max(first, Math.min(index - passageLength / 2, end - passageLength));
	const exact = text.slice(start, Math.min(end, start + passageLength));
	const anchor = { exact, offset: index - start, top };
	return exact.trim() && uniqueCharacter(text, anchor) === index ? anchor : undefined;
}

export function capturePosition(view: Viewport = new BrowserViewport()): ReadingPosition {
	const ratio = view.maximum > 0 ? Math.max(0, Math.min(1, view.top / view.maximum)) : 0;
	const columns: Column[] = [];
	for (const [key, element] of view.columns) {
		if (element.scrollLeft !== 0) {
			columns.push({ key, left: element.scrollLeft });
		}
	}
	return { ratio, left: view.left, columns, anchor: ratio > 0 ? captureAnchor(view) : undefined };
}

function record(value: unknown): value is Readonly<Record<string, unknown>> {
	return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

function validAnchor(value: unknown): value is Anchor {
	if (!record(value)) {
		return false;
	}
	const { exact, offset, top } = value;
	return (
		typeof exact === "string" &&
		exact.length <= passageLength &&
		exact.trim() !== "" &&
		typeof offset === "number" &&
		Number.isInteger(offset) &&
		offset >= 0 &&
		offset < exact.length &&
		bounded(top)
	);
}

function validColumns(value: unknown): value is readonly Column[] {
	if (!Array.isArray(value) || value.length > 20_000) {
		return false;
	}
	const columns: readonly unknown[] = value;
	for (const column of columns) {
		if (
			!record(column) ||
			typeof column["key"] !== "string" ||
			column["key"].length > 128 ||
			!bounded(column["left"])
		) {
			return false;
		}
	}
	return true;
}

export function restorePosition(position: unknown, view: Viewport = new BrowserViewport()): void {
	if (!record(position)) {
		return;
	}
	const { anchor, ratio, left, columns } = position;
	if (
		!bounded(left) ||
		!validColumns(columns) ||
		typeof ratio !== "number" ||
		!(ratio >= 0 && ratio <= 1) ||
		(anchor !== undefined && !validAnchor(anchor))
	) {
		return;
	}

	let top = ratio * view.maximum;
	if (ratio > 0 && anchor) {
		const index = uniqueCharacter(view.text, anchor);
		const current = index === undefined ? undefined : view.topAt(index);
		if (current !== undefined) {
			top = view.top + current - anchor.top;
		}
	}
	for (const column of columns) {
		const element = view.columns.get(column.key);
		if (element) {
			element.scrollLeft = column.left;
		}
	}
	view.scrollTo({ left, top: Math.max(0, Math.min(view.maximum, top)), behavior: "instant" });
}
