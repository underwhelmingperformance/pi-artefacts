import type { QuoteRange } from "../domain/review-text.ts";
import { quoteAt, ReviewText } from "../domain/review-text.ts";
import type { SelectedText } from "./viewer-quote.ts";

interface TextRun extends QuoteRange {
	readonly node: Text;
}

const highlight = "review-quote";
const background = "review-quote-background";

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
		if (selected.getClientRects().length === 0) {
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
