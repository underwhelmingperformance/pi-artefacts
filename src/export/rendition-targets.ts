import { createHash } from "node:crypto";

import { html } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";

import type { VersionRef } from "../api/types.ts";
import { PIN_CONTEXT_LIMIT, PIN_ID_LIMIT, pinDisplayText } from "../domain/annotation-resolution.ts";
import type { PinFingerprint, PinEvidence } from "../domain/annotation-resolution.ts";
import { reviewDigest } from "../domain/review-journal.ts";
import { StaticHtmlError } from "./static-html-types.ts";

export type RenditionTarget = PinEvidence & {
	readonly label: string;
};

export const REVIEW_PLACEHOLDER = "data-review-placeholder";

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
	["svg", "Drawing"],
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

function imageSource(element: Element): string | undefined {
	return element.attrs.find(({ name, namespace }) => name === "src" && namespace === undefined)?.value;
}

const labelledGroupTags = new Set(["details", "dl", "fieldset", "figure", "table"]);

const layoutTags = new Set(["a", "div", "span"]);

interface Heading {
	readonly rank: number;
	readonly digest: string;
	readonly layout: boolean;
}

class HeadingOutline {
	readonly #ranks = new WeakMap<Element, number>();

	add(heading: Element, rank: number): void {
		let group = heading;
		while ((this.#ranks.get(group) ?? 7) > rank) {
			this.#ranks.set(group, rank);
			const parent = group.parentNode;
			if (parent === null || !("tagName" in parent)) {
				return;
			}
			if (parent.tagName !== "header" && parent.tagName !== "hgroup" && !layoutTags.has(parent.tagName)) {
				return;
			}
			group = parent;
		}
	}

	contexts(root: Node, evidenceFor: (element: Element) => ElementEvidence): WeakMap<Element, string> {
		const contexts = new WeakMap<Element, string>();
		const visit = (node: Node, inherited?: string): void => {
			if (!("childNodes" in node)) {
				return;
			}
			const headings: Heading[] = [];
			for (const child of node.childNodes) {
				if (!("tagName" in child)) {
					continue;
				}
				const rank = this.#ranks.get(child);
				const layout = layoutTags.has(child.tagName);
				if (rank !== undefined) {
					while (headings.length > 0) {
						const previous = headings.at(-1)!;
						if (previous.rank < rank || (layout && !previous.layout)) {
							break;
						}
						headings.pop();
					}
				}
				const parent = headings.at(-1)?.digest ?? inherited;
				if (parent !== undefined) {
					contexts.set(child, parent);
				}
				visit(child, parent);
				if (rank !== undefined) {
					const level = Math.max(rank, headings.at(-1)?.rank ?? 0);
					headings.push({ rank: level, layout, digest: reviewDigest([parent, evidenceFor(child).digest]) });
				}
			}
		};
		visit(root);
		return contexts;
	}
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

function alternativeText(node: Node): string | undefined {
	if (!("tagName" in node)) {
		return undefined;
	}
	if (node.tagName === "img") {
		return node.attrs.find(({ name }) => name === "alt")?.value ?? "";
	}
	if (node.tagName === "svg") {
		return node.attrs.find(({ name }) => name === "aria-label")?.value;
	}
	return node.attrs.find(({ name }) => name === REVIEW_PLACEHOLDER)?.value;
}

function contextReader(root: Node) {
	const omitted = new Set<string>();
	const ranges = new WeakMap<Element, { start: number; end: number }>();
	let text = "";
	let separated = true;
	function append(value: string): void {
		if (value === "") {
			return;
		}
		const normalised = value.replaceAll(/\s+/gu, " ");
		text += separated ? normalised.trimStart() : normalised;
		separated = normalised.endsWith(" ");
	}
	function visit(node: Node): void {
		if (node.nodeName === "#text" && "value" in node) {
			append(node.value);
			return;
		}
		const start = text.length;
		const alternative = alternativeText(node);
		const separates = alternative !== undefined || ("tagName" in node && textSeparators.has(node.tagName));
		if (separates) {
			append(" ");
		}
		if (alternative !== undefined) {
			if ("tagName" in node && node.tagName !== "img" && node.tagName !== "svg" && alternative !== "") {
				omitted.add(alternative.replaceAll(/\s+/gu, " ").trim());
			}
			append(alternative);
		} else if ("childNodes" in node) {
			for (const child of node.childNodes) {
				visit(child);
			}
		}
		if (separates) {
			append(" ");
		}
		if ("tagName" in node) {
			ranges.set(node, { start, end: text.length });
		}
	}
	visit(root);
	return (element: Element) => {
		const range = ranges.get(element);
		const value = range === undefined ? "" : text.slice(range.start, range.end).trim();
		return { value, repeatedByOmission: omitted.has(value) };
	};
}

function fingerprint(value: string, unique: boolean, text: string | undefined): PinFingerprint {
	const digest = createHash("sha256").update(value).digest("hex");
	return { digest, unique, ...(text === undefined ? {} : { text }) };
}

interface SourceElement {
	readonly order: number;
	readonly id: string | undefined;
	readonly structure: string;
	readonly firstImage: number;
	readonly endImage: number;
}

interface CellPosition {
	readonly header: Element;
	readonly column: number;
}

interface ElementEvidence {
	readonly structure: string;
	readonly images: string | undefined;
	readonly digest: string;
	readonly childContext: string;
}

function sourceAttributes(element: Element): string[] {
	const labelledImage =
		element.namespaceURI === html.NS.HTML &&
		element.tagName === "img" &&
		element.attrs.some(({ name, value }) => name === "alt" && value.trim() !== "");
	return element.attrs
		.filter(({ name, namespace }) => namespace !== undefined || (name !== "id" && !(labelledImage && name === "src")))
		.map(({ namespace, name, value }) => JSON.stringify([namespace, name, value]))
		.toSorted();
}

export class RenditionTargets {
	readonly #ref: VersionRef;
	readonly #root: Node;
	readonly #idCounts = new Map<string, number>();
	readonly #source = new WeakMap<Element, SourceElement>();
	#imageCount = 0;
	readonly #scopeRoots = new WeakSet<Element>();
	readonly #labelledGroups = new WeakSet<Element>();
	readonly #positions = new WeakMap<Element, CellPosition>();
	readonly #nodes = new Map<
		string,
		{ readonly source: Element; readonly tagName: string; readonly fallback: string }
	>();

	constructor(ref: VersionRef, source: Node) {
		this.#ref = ref;
		this.#root = source;
		let order = 0;
		const visit = (node: Node): SourceElement | undefined => {
			if (!("childNodes" in node)) {
				return undefined;
			}
			const index = order;
			const firstImage = this.#imageCount;
			if ("tagName" in node) {
				order++;
				if (node.tagName === "img") {
					this.#imageCount++;
				}
			}
			const children: (string | [string, string | undefined])[] = [];
			for (const child of "content" in node ? node.content.childNodes : node.childNodes) {
				if ("value" in child) {
					const previous = children.at(-1);
					if (typeof previous === "string") {
						children[children.length - 1] = previous + child.value;
					} else {
						children.push(child.value);
					}
					continue;
				}
				const element = visit(child);
				if (element !== undefined) {
					children.push([element.structure, element.id]);
				}
			}
			if (!("tagName" in node)) {
				return undefined;
			}
			const id = originalId(node);
			if (id !== undefined && id !== "") {
				this.#idCounts.set(id, (this.#idCounts.get(id) ?? 0) + 1);
			}
			const content = node.namespaceURI === html.NS.HTML && node.tagName === "script" ? [] : children;
			const structure = reviewDigest([node.namespaceURI, node.tagName, sourceAttributes(node), content]);
			const element = { order: index, id, structure, firstImage, endImage: this.#imageCount };
			if (node.tagName === "body") {
				this.#scopeRoots.add(node);
				const mains = node.childNodes.filter(
					(child): child is Element => "tagName" in child && child.tagName === "main",
				);
				const [main] = mains;
				if (mains.length === 1 && main !== undefined) {
					this.#scopeRoots.add(main);
				}
			}
			if (labelledGroupTags.has(node.tagName)) {
				this.#labelledGroups.add(node);
			}
			if (node.tagName === "table") {
				this.#indexTable(node);
			}
			this.#source.set(node, element);
			return element;
		};
		visit(source);
	}

	add(tagName: string, source: Element, mark: (nodeId: string) => void): void {
		const fallback = targetNames.get(tagName);
		if (fallback === undefined) {
			return;
		}
		// Use source order so future target eligibility changes cannot renumber existing pins.
		const info = this.#source.get(source);
		if (info === undefined) {
			throw new StaticHtmlError("snapshot", "Review target is not from the checked entry source");
		}
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", this.#ref, info.order, source.tagName]);
		mark(nodeId);
		this.#nodes.set(nodeId, { source, tagName, fallback });
	}

	#indexTable(table: Element): void {
		const groups = table.childNodes.filter((child) => "tagName" in child);
		const [body] = groups;
		if (groups.length !== 1 || body?.tagName !== "tbody") {
			return;
		}
		const cells = new Map<Element, CellPosition>();
		for (const row of body.childNodes) {
			if (!("tagName" in row)) {
				continue;
			}
			const columns = row.childNodes.filter((child) => "tagName" in child);
			const [header] = columns;
			if (
				row.tagName !== "tr" ||
				header?.tagName !== "th" ||
				columns.some(
					(cell, index) =>
						(index > 0 && cell.tagName !== "td") ||
						cell.attrs.some(({ name }) => name === "rowspan" || name === "colspan"),
				)
			) {
				return;
			}
			for (const [column, cell] of columns.entries()) {
				if (cell !== header) {
					cells.set(cell, { header, column });
				}
			}
		}
		this.#labelledGroups.delete(table);
		for (const [cell, position] of cells) {
			this.#positions.set(cell, position);
		}
	}

	#elementEvidence(renderedImages: readonly (string | undefined)[]) {
		const cache = new WeakMap<Element, ElementEvidence>();
		const evidenceFor = (element: Element): ElementEvidence => {
			const cached = cache.get(element);
			if (cached !== undefined) {
				return cached;
			}
			const { id, structure: subtree, firstImage, endImage } = this.#source.get(element)!;
			const parent = element.parentNode;
			const outer = parent !== null && "tagName" in parent ? evidenceFor(parent).childContext : "";
			const cell = this.#positions.get(element);
			const column = cell === undefined ? undefined : [evidenceFor(cell.header).digest, cell.column];
			const structure = reviewDigest([subtree, outer, column]);
			const slots = renderedImages.slice(firstImage, endImage);
			const images = slots.some((image) => image !== undefined) ? reviewDigest(slots) : undefined;
			const digest = reviewDigest([id, structure, images]);
			let childContext = outer;
			if (this.#labelledGroups.has(element)) {
				childContext = digest;
			} else if ((id !== undefined && id !== "") || column !== undefined) {
				childContext = reviewDigest([outer, element.tagName, id, column]);
			}
			const evidence = { structure, images, digest, childContext };
			cache.set(element, evidence);
			return evidence;
		};
		return evidenceFor;
	}

	#scope(
		element: Element,
		headings: string | undefined,
		evidenceFor: (element: Element) => ElementEvidence,
	): string | undefined {
		let root = element;
		while (root.parentNode !== null && "tagName" in root.parentNode && !this.#scopeRoots.has(root.parentNode)) {
			const id = this.#source.get(root.parentNode)?.id;
			if (id !== undefined && this.#idCounts.get(id) === 1) {
				break;
			}
			root = root.parentNode;
		}
		const parent = root.parentNode;
		const context =
			parent !== null && "tagName" in parent && parent.tagName === "main" ? reviewDigest(["main", headings]) : headings;
		return root === element ? context : reviewDigest([context, evidenceFor(root).digest]);
	}

	#idEvidence(id: string | undefined): Pick<PinEvidence, "authorId"> {
		if (id === undefined || id === "") {
			return {};
		}
		const text = pinDisplayText(id, PIN_ID_LIMIT) ? id : undefined;
		return { authorId: fingerprint(id, this.#idCounts.get(id) === 1, text) };
	}

	#renderedEvidence(rendition: Node) {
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
		const outline = new HeadingOutline();
		const renderedImages = Array.from<string | undefined>({ length: this.#imageCount });
		for (const [nodeId, element] of marked) {
			if (element === undefined) {
				continue;
			}
			const { source, tagName } = this.#nodes.get(nodeId)!;
			const namespace = tagName === "svg" ? html.NS.SVG : html.NS.HTML;
			if (element.namespaceURI !== namespace || element.tagName !== tagName) {
				marked.set(nodeId, undefined);
				continue;
			}
			if (/^h[1-6]$/u.test(tagName)) {
				outline.add(source, Number(tagName[1]));
			}
			if (tagName === "img") {
				const { firstImage } = this.#source.get(source)!;
				renderedImages[firstImage] = reviewDigest([imageSource(source), imageSource(element)]);
			}
		}
		const evidenceFor = this.#elementEvidence(renderedImages);
		const headingContext = outline.contexts(this.#root, evidenceFor);
		return { marked, headingContext, evidenceFor };
	}

	inventory(rendition: Node): ReadonlyMap<string, RenditionTarget> {
		const { marked, headingContext, evidenceFor } = this.#renderedEvidence(rendition);
		const targets = new Map<string, RenditionTarget>();
		const readContext = contextReader(rendition);
		const contexts = new Map<string, PinFingerprint>();
		const repeated = new Set<string>();
		for (const [nodeId, { source, fallback }] of this.#nodes) {
			const element = marked.get(nodeId);
			if (element === undefined) {
				continue;
			}
			const { id } = this.#source.get(source)!;
			const { structure, images } = evidenceFor(source);
			const { value, repeatedByOmission } = readContext(element);
			let context = contexts.get(value);
			if (context !== undefined) {
				repeated.add(context.digest);
			} else if (value !== "") {
				const text = value.slice(0, PIN_CONTEXT_LIMIT).toWellFormed();
				context = fingerprint(value, !repeatedByOmission, pinDisplayText(text, PIN_CONTEXT_LIMIT) ? text : undefined);
				contexts.set(value, context);
			}
			const available = context?.text ?? fallback;
			const description = available.length > 64 ? `${available.slice(0, 63).toWellFormed()}…` : available;
			const scope = this.#scope(source, headingContext.get(source), evidenceFor);
			targets.set(nodeId, {
				structure,
				...(images === undefined ? {} : { images }),
				...(scope === undefined ? {} : { scope }),
				label: element.tagName === "img" && context?.text !== undefined ? `Image · ${description}` : description,
				...this.#idEvidence(id),
				...(context === undefined ? {} : { context }),
			});
		}
		for (const [nodeId, target] of targets) {
			const { context } = target;
			if (context !== undefined && repeated.has(context.digest)) {
				targets.set(nodeId, { ...target, context: { ...context, unique: false } });
			}
		}
		return targets;
	}
}
