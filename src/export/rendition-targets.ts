import { html } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";

import type { VersionRef } from "../api/types.ts";
import { pinEvidence } from "../domain/annotation-resolution.ts";
import { reviewDigest } from "../domain/review-journal.ts";
import { StaticHtmlError } from "./static-html-types.ts";

export interface RenditionTarget {
	readonly label: string;
	readonly stableId?: string;
	readonly context?: string;
}

const targetNames = new Map([
	["article", "Article"],
	["aside", "Aside"],
	["blockquote", "Quotation"],
	["caption", "Caption"],
	["dd", "Description"],
	["div", "Block"],
	["dt", "Term"],
	["figcaption", "Caption"],
	["figure", "Figure"],
	["h1", "Heading"],
	["h2", "Heading"],
	["h3", "Heading"],
	["h4", "Heading"],
	["h5", "Heading"],
	["h6", "Heading"],
	["hr", "Horizontal rule"],
	["img", "Image"],
	["li", "List item"],
	["p", "Paragraph"],
	["pre", "Preformatted text"],
	["section", "Section"],
	["summary", "Disclosure"],
	["table", "Table"],
	["td", "Cell"],
	["th", "Header cell"],
]);

type Node = ReadonlyDeep<DefaultTreeAdapterTypes.Node>;
type Element = ReadonlyDeep<DefaultTreeAdapterTypes.Element>;

function* descendants(root: Node): IterableIterator<Node> {
	const nodes = [root];
	while (nodes.length > 0) {
		const node = nodes.pop()!;
		yield node;
		if ("childNodes" in node) {
			for (const child of node.childNodes.toReversed()) {
				nodes.push(child);
			}
		}
		if ("content" in node) {
			nodes.push(node.content);
		}
	}
}

function originalId(element: Element): string | undefined {
	return element.attrs.find(({ name, namespace }) => name === "id" && namespace === undefined)?.value;
}

const textSeparators = new Set([
	"article",
	"aside",
	"blockquote",
	"br",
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
	"pre",
	"section",
	"summary",
	"table",
	"tbody",
	"td",
	"tfoot",
	"th",
	"thead",
	"tr",
	"ul",
]);

function contextFor(element: Element): string | undefined {
	const limit = 160;
	let text = "";
	let separator = false;
	function append(value: string): void {
		let end = 0;
		for (const word of value.matchAll(/\S+/gu)) {
			if (text !== "" && (separator || word.index > end)) {
				text += " ";
			}
			text += word[0].slice(0, limit - text.length);
			if (text.length >= limit) {
				return;
			}
			end = word.index + word[0].length;
			separator = false;
		}
		separator ||= end < value.length;
	}
	function visit(node: Node): void {
		if (node.nodeName === "#text" && "value" in node) {
			append(node.value);
			return;
		}
		const separates = "tagName" in node && textSeparators.has(node.tagName);
		separator ||= separates;
		if ("childNodes" in node) {
			for (const child of node.childNodes) {
				if (text.length >= limit) {
					break;
				}
				visit(child);
			}
		}
		separator ||= separates;
	}
	if (element.tagName === "img") {
		append(element.attrs.find(({ name }) => name === "alt")?.value ?? "");
	} else {
		visit(element);
	}
	const context = text.toWellFormed();
	return pinEvidence(context, limit) ? context : undefined;
}

export class RenditionTargets {
	readonly #ref: VersionRef;
	readonly #idCounts = new Map<string, number>();
	readonly #sourceOrder = new WeakMap<Element, number>();
	readonly #nodes = new Map<
		string,
		{ readonly tagName: string; readonly stableId: string | undefined; readonly fallback: string }
	>();

	constructor(ref: VersionRef, source: Node) {
		this.#ref = ref;
		let order = 0;
		for (const node of descendants(source)) {
			if (!("tagName" in node)) {
				continue;
			}
			this.#sourceOrder.set(node, order++);
			const id = originalId(node);
			if (pinEvidence(id, 128)) {
				this.#idCounts.set(id, (this.#idCounts.get(id) ?? 0) + 1);
			}
		}
	}

	add(tagName: string, source: Element, mark: (nodeId: string) => void): void {
		const fallback = targetNames.get(tagName);
		if (fallback === undefined) {
			return;
		}
		// Use source order so future target eligibility changes cannot renumber existing pins.
		const order = this.#sourceOrder.get(source);
		if (order === undefined) {
			throw new StaticHtmlError("snapshot", "Review target is not from the checked entry source");
		}
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", this.#ref, order, source.tagName]);
		const id = originalId(source);
		const stableId = id !== undefined && this.#idCounts.get(id) === 1 ? id : undefined;
		mark(nodeId);
		this.#nodes.set(nodeId, { tagName, stableId, fallback });
	}

	inventory(rendition: Node): ReadonlyMap<string, RenditionTarget> {
		const marked = new Map<string, Element | undefined>();
		for (const node of descendants(rendition)) {
			if (!("tagName" in node)) {
				continue;
			}
			const nodeId = node.attrs.find(
				({ name, namespace }) => name === "data-review-node" && namespace === undefined,
			)?.value;
			if (nodeId !== undefined && this.#nodes.has(nodeId)) {
				marked.set(nodeId, marked.has(nodeId) ? undefined : node);
			}
		}
		const targets = new Map<string, RenditionTarget>();
		for (const [nodeId, { tagName, stableId, fallback }] of this.#nodes) {
			const element = marked.get(nodeId);
			if (element?.namespaceURI !== html.NS.HTML || element.tagName !== tagName) {
				continue;
			}
			const context = contextFor(element);
			const available = context ?? fallback;
			targets.set(nodeId, {
				label: available.length > 64 ? `${available.slice(0, 63).toWellFormed()}…` : available,
				...(stableId === undefined ? {} : { stableId }),
				...(context === undefined ? {} : { context }),
			});
		}
		return targets;
	}
}
