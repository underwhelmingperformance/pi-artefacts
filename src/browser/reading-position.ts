import { ReviewText } from "../domain/review-text.ts";
import type { QuoteRange } from "../domain/review-text.ts";
import { bounded } from "./review-pin-geometry.ts";

interface Anchor {
	readonly exact: string;
	readonly offset: number;
	readonly top: number;
}

interface Offset {
	readonly anchor: Anchor | undefined;
	readonly ratio: number;
	readonly left: number;
}

interface Scroller extends Offset {
	readonly key: string;
	readonly viewportTop: number;
}

export interface ReadingPosition extends Offset {
	readonly scrollers: readonly Scroller[];
}

interface Caret {
	readonly index: number;
	readonly top: number;
}

interface ScrollArea {
	readonly left: number;
	readonly top: number;
	readonly maximum: number;
	readonly reversed?: boolean;
	readonly height?: number;
	readonly caret: () => Caret | undefined;
	readonly topAt: (index: number) => number | undefined;
	readonly scrollTo: (options: Readonly<ScrollToOptions>) => void;
}

interface ElementArea extends ScrollArea {
	readonly viewportTop: number;
}

interface Viewport extends ScrollArea {
	readonly containsLine: (index: number) => boolean;
	readonly text: string;
	readonly scrollers: ReadonlyMap<string, ElementArea>;
	readonly scrollersAt: (index: number) => readonly ScrollArea[];
}

type Container = Pick<Element, "contains" | "getBoundingClientRect">;

const passageLength = 96;

function scrollerKey(
	node: Readonly<Pick<Element, "localName" | "id" | "textContent" | "clientHeight" | "scrollHeight">>,
) {
	const tag = node.localName;
	const columns = (tag === "pre" || tag === "table") && node.scrollHeight <= node.clientHeight;
	const text = node.id || (columns ? node.textContent : "");
	if (!text) {
		return tag;
	}
	let checksum = 0;
	for (const character of text) {
		checksum = Math.imul(checksum, 65_599) + (character.codePointAt(0) ?? 0);
	}
	return `${tag}:${text.length}:${checksum}`;
}

class BrowserViewport implements Viewport {
	readonly #runs = new Map<Node, QuoteRange>();
	readonly #areas = new WeakMap<Element, ScrollArea>();
	readonly #gaps: QuoteRange[] = [];
	readonly scrollers = new Map<string, ElementArea>();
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
			const overflows = node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth;
			const style = overflows ? getComputedStyle(node) : undefined;
			if (style && /auto|scroll/u.test(style.overflow)) {
				const table = node.id
					? undefined
					: [...node.children].find(
							(child) => child.localName === "table" && child.getBoundingClientRect().width > node.clientWidth,
						);
				const key = scrollerKey(table ?? node);
				const occurrence = occurrences.get(key) ?? 0;
				occurrences.set(key, occurrence + 1);
				const area: ElementArea = {
					left: node.scrollLeft,
					top: node.scrollTop,
					reversed: style.display.includes("flex") && style.flexDirection === "column-reverse",
					get viewportTop() {
						return node.getBoundingClientRect().top;
					},
					get height() {
						return node.clientHeight;
					},
					get maximum() {
						return Math.max(0, node.scrollHeight - node.clientHeight);
					},
					caret: () => this.caret(node),
					topAt: (index) => this.topAt(index, node),
					scrollTo: (options) => {
						node.scrollTo(options);
					},
				};
				this.scrollers.set(`${occurrence}:${key}`, area);
				this.#areas.set(node, area);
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

	caret(container?: Container): Caret | undefined {
		const { clientWidth, clientHeight } = document.documentElement;
		const box = container?.getBoundingClientRect();
		const left = Math.max(0, box?.left ?? 0);
		const top = Math.max(0, box?.top ?? 0);
		const right = Math.min(clientWidth, box?.right ?? clientWidth);
		const bottom = Math.min(clientHeight, box?.bottom ?? clientHeight);
		const height = bottom - top;
		if (height <= 0 || left >= right) {
			return undefined;
		}
		for (const vertical of [2, 24, 64, 120, height / 3, height / 2]) {
			for (const horizontal of [0.5, 0.2, 0.8, 0.05]) {
				const caret = document.caretPositionFromPoint?.(left + (right - left) * horizontal, top + vertical);
				const run = caret && this.#runs.get(caret.offsetNode);
				if (!caret || !run) {
					continue;
				}
				const index = this.#textIndex(Math.min(run.start + caret.offset, run.end - 1));
				const rect = this.#bounds(index, false, container);
				if (rect && rect.bottom > top && rect.top < bottom && rect.right > left && rect.left < right) {
					return { index, top: rect.top - (box?.top ?? 0) };
				}
			}
		}
		return undefined;
	}

	containsLine(index: number) {
		const rect = this.#bounds(index, false);
		if (!rect || rect.top < 0 || rect.bottom > document.documentElement.clientHeight) {
			return false;
		}
		const run = this.#runAt(index);
		for (let parent = run?.node.parentElement; parent; parent = parent.parentElement) {
			if (this.#areas.has(parent)) {
				const top = parent.getBoundingClientRect().top + parent.clientTop;
				if (rect.bottom <= top || rect.top >= top + parent.clientHeight) {
					return false;
				}
			}
		}
		return true;
	}

	topAt(index: number, container?: Container) {
		const rect = this.#bounds(index, true, container);
		return rect && rect.top - (container?.getBoundingClientRect().top ?? 0);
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

	scrollersAt(index: number): readonly ScrollArea[] {
		const run = this.#runAt(index);
		const areas: ScrollArea[] = [];
		for (let parent = run?.node.parentElement; parent; parent = parent.parentElement) {
			const area = this.#areas.get(parent);
			if (area) {
				areas.push(area);
			}
		}
		return areas;
	}

	#runAt(index: number) {
		for (const gap of this.#gaps) {
			if (gap.start > index) {
				break;
			}
			index += gap.end - gap.start;
		}
		const match = this.#runs.entries().find(([, { start, end }]) => start <= index && index < end);
		return match && { node: match[0], offset: index - match[1].start };
	}

	#bounds(index: number, reveal: boolean, container?: Container): DOMRect | undefined {
		const run = this.#runAt(index);
		if (!run || (container && !container.contains(run.node))) {
			return undefined;
		}
		const { node, offset } = run;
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
			if (
				style.position === "sticky" ||
				style.position === "fixed" ||
				style.opacity === "0" ||
				(ancestor === node.parentElement && style.visibility !== "visible")
			) {
				return undefined;
			}
		}
		const range = document.createRange();
		range.setStart(node, offset);
		range.setEnd(node, offset + 1);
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

function captureAnchor(view: ScrollArea, text: string): Anchor | undefined {
	const caret = view.caret();
	if (!caret) {
		return undefined;
	}
	const { index, top } = caret;
	const first = text.lastIndexOf("\n", index) + 1;
	const next = text.indexOf("\n", index);
	const end = next === -1 ? text.length : next;
	const start = Math.max(first, Math.min(index - passageLength / 2, end - passageLength));
	const exact = text.slice(start, Math.min(end, start + passageLength));
	const anchor = { exact, offset: index - start, top };
	return exact.trim() && uniqueCharacter(text, anchor) === index ? anchor : undefined;
}

function captureOffset(view: ScrollArea, text: string): Offset {
	const ratio = view.maximum > 0 ? Math.min(1, Math.abs(view.top) / view.maximum) : 0;
	return { ratio, left: view.left, anchor: ratio > 0 ? captureAnchor(view, text) : undefined };
}

export function capturePosition(view: Viewport = new BrowserViewport()): ReadingPosition {
	const scrollers: Scroller[] = [];
	for (const [key, area] of view.scrollers) {
		if (area.left !== 0 || area.top !== 0) {
			scrollers.push({ key, viewportTop: area.viewportTop, ...captureOffset(area, view.text) });
		}
	}
	return { ...captureOffset(view, view.text), scrollers };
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

function validOffset(value: unknown): value is Offset {
	if (!record(value)) {
		return false;
	}
	const { anchor, ratio, left } = value;
	return (
		bounded(left) &&
		typeof ratio === "number" &&
		ratio >= 0 &&
		ratio <= 1 &&
		(anchor === undefined || validAnchor(anchor))
	);
}

function validScrollers(value: unknown): value is readonly Scroller[] {
	if (!Array.isArray(value) || value.length > 20_000) {
		return false;
	}
	const scrollers: readonly unknown[] = value;
	for (const entry of scrollers) {
		if (
			!validOffset(entry) ||
			!("key" in entry) ||
			typeof entry.key !== "string" ||
			entry.key.length > 128 ||
			!("viewportTop" in entry) ||
			!bounded(entry.viewportTop)
		) {
			return false;
		}
	}
	return true;
}

function restoreOffset({ anchor, ratio, left }: Offset, view: ScrollArea, index: number | undefined) {
	const current = index === undefined || !anchor ? undefined : view.topAt(index);
	const limit = view.reversed === true ? -view.maximum : view.maximum;
	let top = ratio * limit;
	if (anchor && current !== undefined) {
		const offset = view.height !== undefined && anchor.top >= view.height ? 0 : anchor.top;
		top = view.top + current - offset;
	}
	const minimum = Math.min(0, limit);
	const maximum = Math.max(0, limit);
	view.scrollTo({ left, top: Math.max(minimum, Math.min(maximum, top)), behavior: "instant" });
}

export function restorePosition(position: unknown, view: Viewport = new BrowserViewport()): void {
	if (!validOffset(position) || !("scrollers" in position) || !validScrollers(position.scrollers)) {
		return;
	}
	const restored = new Set<ScrollArea>();
	let page: Offset = position;
	let pageIndex = position.anchor && uniqueCharacter(view.text, position.anchor);
	for (const scroller of position.scrollers.toReversed()) {
		const index = scroller.anchor && uniqueCharacter(view.text, scroller.anchor);
		const keyed = view.scrollers.get(scroller.key);
		if (index !== undefined && keyed?.maximum === 0 && scroller.left !== 0) {
			keyed.scrollTo({ left: scroller.left, top: 0, behavior: "instant" });
		}
		const ancestors = index === undefined ? [] : view.scrollersAt(index).filter((area) => area.maximum > 0);
		const candidates = index === undefined && keyed ? [keyed] : ancestors;
		const available = candidates.filter((candidate) => !restored.has(candidate));
		const area = available.find((candidate) => candidate === keyed) ?? available[0];
		if (area) {
			if (index !== undefined && scroller.anchor) {
				for (const inner of available) {
					if (inner === area) {
						break;
					}
					restoreOffset({ left: inner.left, ratio: 0, anchor: { ...scroller.anchor, top: 0 } }, inner, index);
					restored.add(inner);
				}
			}
			restoreOffset(scroller, area, index);
			restored.add(area);
		}
		if (scroller.anchor && index !== undefined && pageIndex === undefined) {
			if (position.ratio === 0 && ancestors.length > 0 && view.containsLine(index)) {
				continue;
			}
			page = { ...position, anchor: { ...scroller.anchor, top: scroller.viewportTop + scroller.anchor.top } };
			pageIndex = index;
		}
	}
	if (page.anchor && pageIndex !== undefined) {
		for (const area of view.scrollersAt(pageIndex)) {
			if (!restored.has(area) && area.maximum > 0) {
				restoreOffset({ left: area.left, ratio: 0, anchor: { ...page.anchor, top: 0 } }, area, pageIndex);
			}
		}
	}
	restoreOffset(page, view, pageIndex);
}
