import { defaultTreeAdapter as tree, html } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";

import type { OriginalQuoteAnchor } from "../domain/annotation-resolution.ts";
import { quoteAt } from "../domain/review-text.ts";
import type { QuoteRange } from "../domain/review-text.ts";
import { StaticHtmlError } from "./static-html-types.ts";

type TextNode = ReadonlyDeep<DefaultTreeAdapterTypes.TextNode>;
type Element = ReadonlyDeep<DefaultTreeAdapterTypes.Element>;

const tableStructure = new Set(["table", "thead", "tbody", "tfoot", "tr"]);

export class OriginalQuoteHighlight {
	readonly #segments = new Map<TextNode, DefaultTreeAdapterTypes.ChildNode[]>();
	readonly #disclosures = new Set<Element>();
	readonly #quote: OriginalQuoteAnchor;
	readonly #end: number;

	constructor(quote: OriginalQuoteAnchor) {
		this.#quote = quote;
		this.#end = quote.start + quote.exact.length;
	}

	mark(node: TextNode, range: QuoteRange): void {
		if (range.end <= this.#quote.start || range.start >= this.#end) {
			return;
		}

		// Browsers move elements between cells outside the table. Leave that whitespace in place.
		const { parentNode } = node;
		if (parentNode && "tagName" in parentNode && tableStructure.has(parentNode.tagName)) {
			return;
		}

		const start = Math.max(0, this.#quote.start - range.start);
		const end = Math.min(node.value.length, this.#end - range.start);
		const svg = parentNode !== null && "namespaceURI" in parentNode && parentNode.namespaceURI === html.NS.SVG;
		const mark = tree.createElement(svg ? "tspan" : "mark", svg ? html.NS.SVG : html.NS.HTML, [
			{ name: "data-original-quote", value: "" },
		]);
		if (this.#segments.size === 0) {
			mark.attrs.push({ name: "id", value: "original-pin" });
		}
		tree.insertText(mark, node.value.slice(start, end));
		const parts = [tree.createTextNode(node.value.slice(0, start)), mark, tree.createTextNode(node.value.slice(end))];
		if (!svg && (start > 0 || end < node.value.length)) {
			// A partial highlight must remain a single item in a grid or flex container.
			const run = tree.createElement("pi-quote-run", html.NS.HTML, []);
			for (const part of parts) {
				tree.appendChild(run, part);
			}
			this.#segments.set(node, [run]);
		} else {
			this.#segments.set(node, parts);
		}
		for (let parent = parentNode; parent !== null && "tagName" in parent; parent = parent.parentNode) {
			if (parent.tagName === "details" && !parent.attrs.some(({ name }) => name === "open")) {
				this.#disclosures.add(parent);
			}
		}
	}

	adapter(text: string): typeof tree {
		const { start, exact } = this.#quote;
		if (this.#segments.size === 0 || quoteAt(text, { start, end: this.#end })?.exact !== exact) {
			throw new StaticHtmlError("snapshot", "The quotation does not match the original rendition.");
		}

		return {
			...tree,
			getAttrList: (element) =>
				this.#disclosures.has(element) ? [...element.attrs, { name: "open", value: "" }] : element.attrs,
			getChildNodes: (parent) => {
				const children = parent.childNodes.flatMap((node) =>
					tree.isTextNode(node) ? (this.#segments.get(node) ?? [node]) : [node],
				);
				// HTML parsing consumes the first newline after <pre> on every round trip.
				const [leading] = children;
				if (
					"tagName" in parent &&
					parent.tagName === "pre" &&
					leading &&
					tree.isTextNode(leading) &&
					leading.value.startsWith("\n")
				) {
					children.unshift(tree.createTextNode("\n"));
				}
				return children;
			},
		};
	}
}
