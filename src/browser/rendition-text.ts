import type { QuoteRange } from "../domain/review-text.ts";
import { quoteAt, ReviewText } from "../domain/review-text.ts";
import type { SelectedText } from "./viewer-quote.ts";

interface TextRun extends QuoteRange {
	readonly node: Text;
}

interface Child {
	readonly parentElement: Child | null;
}

const highlight = "review-quote";
const background = "review-quote-background";

export function* closedDisclosures(node: Child) {
	for (let child = node; child.parentElement; child = child.parentElement) {
		const parent = child.parentElement;
		if (parent instanceof HTMLDetailsElement && !parent.open && parent.querySelector(":scope > summary") !== child) {
			yield parent;
		}
	}
}

function painted(colour: string): boolean {
	const id = /^url\("#(?<id>[^"]+)"\)$/u.exec(colour)?.groups?.["id"];
	if (id !== undefined) {
		const gradient = document.querySelector(`#${CSS.escape(id)}`);
		return (
			gradient instanceof SVGGradientElement &&
			[...gradient.querySelectorAll("stop")].some((stop) => {
				const style = getComputedStyle(stop);
				return style.stopOpacity !== "0" && painted(style.stopColor);
			})
		);
	}
	return colour !== "none" && !/^(?:rgba\(.+, |.+ \/ )0\)$/u.test(colour);
}

function shapePaint(
	style: Readonly<Pick<CSSStyleDeclaration, "fill" | "fillOpacity" | "stroke" | "strokeOpacity" | "strokeWidth">>,
	hasPaint = painted,
) {
	const fill = hasPaint(style.fill) && style.fillOpacity !== "0";
	const stroke = hasPaint(style.stroke) && style.strokeOpacity !== "0" && style.strokeWidth !== "0px";
	return { fill, stroke };
}

export function visibleText(node: Child): boolean {
	const direct = node.parentElement;
	if (!(direct instanceof Element) || direct.closest("svg :is(title, desc, defs, clipPath)")) {
		return false;
	}
	const style = getComputedStyle(direct);
	if (style.visibility !== "visible") {
		return false;
	}
	if (direct instanceof SVGElement) {
		const { fill, stroke } = shapePaint(style);
		if (!fill && !stroke) {
			return false;
		}
	} else if (!painted(style.color)) {
		return false;
	}
	let parent: Element | null = direct;
	while (parent && getComputedStyle(parent).display === "contents") {
		parent = parent.parentElement;
	}
	return parent?.checkVisibility({ opacityProperty: true }) === true && closedDisclosures(node).next().done === true;
}

function enableChartSelection() {
	const shapes = [...document.querySelectorAll("svg *")].filter((node) => node instanceof SVGGeometryElement);
	if (shapes.length === 0) {
		return;
	}

	// SVG's default hit testing treats transparent paint as a target for the start of a drag.
	function refresh() {
		const colours = new Map<string, boolean>();
		function hasPaint(colour: string) {
			const cached = colours.get(colour);
			if (cached !== undefined) {
				return cached;
			}
			const result = painted(colour);
			colours.set(colour, result);
			return result;
		}
		const targets = shapes.map((shape) => {
			for (let parent: Element | null = shape; parent instanceof SVGElement; parent = parent.parentElement) {
				if (getComputedStyle(parent).opacity === "0") {
					return "none";
				}
			}
			const { fill, stroke } = shapePaint(getComputedStyle(shape), hasPaint);
			if (fill) {
				return stroke ? "visiblePainted" : "visibleFill";
			}
			return stroke ? "visibleStroke" : "none";
		});
		for (const [index, target] of targets.entries()) {
			shapes[index]!.style.pointerEvents = target;
		}
	}
	refresh();
	addEventListener("resize", refresh);
	matchMedia("(prefers-color-scheme: dark)").addEventListener("change", refresh);
}

export function paintedHit(horizontal: number, vertical: number) {
	return document
		.elementsFromPoint(horizontal, vertical)
		.find((element) => element.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
}

function renderedText(node: Child) {
	if (!visibleText(node)) {
		return false;
	}
	if (node.parentElement instanceof SVGGraphicsElement) {
		const matrix = node.parentElement.getScreenCTM();
		if (!matrix || matrix.a * matrix.d === matrix.b * matrix.c) {
			return false;
		}
	}
	for (let parent = node.parentElement; parent instanceof Element; parent = parent.parentElement) {
		const { visibility, display } = getComputedStyle(parent);
		if (
			parent.hasAttribute("hidden") ||
			(visibility === "collapse" &&
				/^(?:table-row|table-row-group|table-header-group|table-footer-group)$/u.test(display))
		) {
			return false;
		}
	}
	return true;
}

function focusQuote(
	node: Readonly<
		Pick<HTMLElement, "focus" | "tabIndex" | "hasAttribute" | "setAttribute" | "removeAttribute" | "addEventListener">
	>,
) {
	if (!node.hasAttribute("tabindex") && node.tabIndex < 0) {
		node.setAttribute("tabindex", "-1");
		node.addEventListener(
			"blur",
			() => {
				node.removeAttribute("tabindex");
			},
			{ once: true },
		);
	}
	node.focus({ preventScroll: true });
}

export class RenditionText {
	readonly #runs: TextRun[] = [];
	readonly #text: string;
	#preview: Range | undefined;

	get preview(): Range | undefined {
		return this.#preview;
	}

	constructor() {
		enableChartSelection();
		const text = new ReviewText();
		const visit = (node: unknown) => {
			if (node instanceof Text && node.length > 0) {
				this.#runs.push({ node, ...text.append(node.data) });
				return;
			}
			if (!(node instanceof Element)) {
				return;
			}
			const tag = node.localName.toLowerCase();
			if (tag === "script" || tag === "style") {
				return;
			}
			text.boundary(tag);
			if (tag !== "br") {
				node.childNodes.forEach(visit);
				text.boundary(tag);
			}
		};
		visit(document.body);
		this.#text = text.value;
	}

	#rendered(selection: QuoteRange): boolean {
		const fragment = new Range();
		for (const { node, start, end } of this.#runs) {
			if (start >= selection.end || end <= selection.start) {
				continue;
			}
			const from = Math.max(0, selection.start - start);
			const to = Math.min(node.length, selection.end - start);
			if (node.data.slice(from, to).trim() === "") {
				continue;
			}
			if (!renderedText(node)) {
				return false;
			}
			fragment.setStart(node, from);
			fragment.setEnd(node, to);
			if (![...fragment.getClientRects()].some(({ width, height }) => width > 0 && height > 0)) {
				return false;
			}
		}
		return true;
	}

	selection(): SelectedText | undefined {
		const selection = document.getSelection();
		if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) {
			return undefined;
		}
		const range = selection.getRangeAt(0);
		const first = this.#runs.find(
			({ node }) => range.intersectsNode(node) && (node !== range.startContainer || range.startOffset < node.length),
		);
		const last = this.#runs.findLast(
			({ node }) => range.intersectsNode(node) && (node !== range.endContainer || range.endOffset > 0),
		);
		if (!first || !last) {
			return undefined;
		}
		const start = first.node === range.startContainer ? first.start + range.startOffset : first.start;
		const end = last.node === range.endContainer ? last.start + range.endOffset : last.end;
		if (!this.#rendered({ start, end })) {
			return undefined;
		}
		for (const closed of document.querySelectorAll("details:not([open])")) {
			if (!range.intersectsNode(closed)) {
				continue;
			}
			const summary = closed.querySelector(":scope > summary");
			for (const child of closed.childNodes) {
				if (child !== summary && range.intersectsNode(child) && (child.textContent ?? "").trim() !== "") {
					return undefined;
				}
			}
		}
		const quote = quoteAt(this.#text, { start, end });
		return quote && { start, end, exact: quote.exact };
	}

	reveal(range: SelectedText, preview = false): boolean {
		this.clear();
		if (!("highlights" in CSS) || quoteAt(this.#text, range)?.exact !== range.exact) {
			return false;
		}
		const first = this.#runs.find(({ end }) => end > range.start);
		const last = this.#runs.findLast(({ start }) => start < range.end);
		const target = first?.node.parentElement;
		if (!first || !last || !target) {
			return false;
		}
		const selected = new Range();
		selected.setStart(first.node, Math.max(0, range.start - first.start));
		selected.setEnd(last.node, Math.min(last.node.length, range.end - last.start));
		for (const details of document.querySelectorAll("details")) {
			if (
				!details.open &&
				selected.intersectsNode(details) &&
				details.querySelector(":scope > summary")?.contains(selected.commonAncestorContainer) !== true
			) {
				details.open = true;
			}
		}
		if (selected.getClientRects().length === 0 || !this.#rendered(range)) {
			return false;
		}
		if (preview) {
			this.#preview = selected;
			const page = new Range();
			page.selectNodeContents(document.body);
			CSS.highlights.set(background, new Highlight(page));
		}
		CSS.highlights.set(highlight, new Highlight(selected));
		if (!preview) {
			focusQuote(target);
		}
		const root = document.documentElement;
		for (let parent: HTMLElement | null = target; parent; parent = parent.parentElement) {
			if (parent.scrollWidth <= parent.clientWidth && parent.scrollHeight <= parent.clientHeight) {
				continue;
			}
			const [line] = selected.getClientRects();
			if (!line) {
				return false;
			}
			const bounds = parent.getBoundingClientRect();
			const left = parent === root ? 0 : bounds.left + parent.clientLeft;
			const top = parent === root ? 0 : bounds.top + parent.clientTop;
			parent.scrollBy({
				left: line.left - left + (Math.min(line.width, parent.clientWidth) - parent.clientWidth) / 2,
				top: line.top - top + (Math.min(line.height, parent.clientHeight) - parent.clientHeight) / 2,
				behavior: "instant",
			});
		}

		return true;
	}

	clear(): void {
		this.#preview = undefined;
		CSS.highlights?.delete(background);
		CSS.highlights?.delete(highlight);
	}
}
