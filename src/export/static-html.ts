import { createHash } from "node:crypto";

import pMap from "p-map";
import { defaultTreeAdapter as tree, html, parse, Parser, serialize } from "parse5";
import type { DefaultTreeAdapterMap, DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";

import type { ReadSnapshot } from "../api/types.ts";
import type { OriginalQuoteAnchor } from "../domain/annotation-resolution.ts";
import { normaliseFilePath } from "../domain/file-path.ts";
import { ReviewText } from "../domain/review-text.ts";
import { staticInlineStyle } from "./inline-style.ts";
import { OriginalQuoteHighlight } from "./original-quote-highlight.ts";
import { createPngDecoder } from "./png.ts";
import { REVIEW_PLACEHOLDER, RenditionTargets } from "./rendition-targets.ts";
import type { RenditionTarget } from "./rendition-targets.ts";
import { STATIC_HTML_LIMITS, StaticHtmlError } from "./static-html-types.ts";
import type { StaticHtmlDocument, StaticHtmlLimits } from "./static-html-types.ts";

export { StaticHtmlError } from "./static-html-types.ts";

const SEMANTIC = new Set([
	"article",
	"section",
	"header",
	"footer",
	"main",
	"aside",
	"nav",
	"div",
	"span",
	"p",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"ul",
	"ol",
	"li",
	"dl",
	"dt",
	"dd",
	"blockquote",
	"pre",
	"code",
	"strong",
	"em",
	"b",
	"i",
	"u",
	"s",
	"small",
	"sub",
	"sup",
	"br",
	"hr",
	"table",
	"caption",
	"thead",
	"tbody",
	"tfoot",
	"tr",
	"th",
	"td",
	"meter",
	"figure",
	"figcaption",
	"time",
	"abbr",
	"mark",
]);
const WARNINGS = {
	source:
		"Source-derived static document: authored scripts are not run; generated visuals and original layout may be absent.",
	styles: "Stylesheets and fonts are omitted; only supported inline styles and export-owned styles are retained.",
	script: "Authored scripts and library-generated output are omitted.",
	canvas: "Canvas visuals are omitted; available authored fallback is retained.",
	svg: "SVG and MathML visuals are omitted.",
	imageMetadata: "PNG colour profiles and ancillary metadata are omitted.",
	inline: "Unsupported inline style declarations are omitted.",
	numbering: "Ordered-list numbering attributes outside the supported integer subset are omitted.",
	links: "Links are retained as text without navigation.",
	embedded: "Embedded documents and templates are omitted.",
	controls: "Forms and interactive controls are omitted; surrounding text is retained.",
	images: "Images outside the supported local PNG subset are omitted.",
	other: "Unsupported elements are reduced to text and supported child content.",
} as const;
const BASE_STYLE = `:root{color-scheme:light dark}body{font:1rem/1.6 system-ui,sans-serif;max-width:72rem;margin:auto;padding:1.5rem min(1.5rem,3%);overflow-wrap:anywhere}img{max-width:100%;height:auto}figure{margin-inline:0}table{border-collapse:collapse;display:block;overflow:auto;overflow-wrap:normal}th,td{border:1px solid;padding:.4rem min(.7rem,2vw)}pre{overflow:auto;padding:1rem min(1rem,2%);background:#8882}blockquote{border-inline-start:3px solid;padding-inline-start:1rem}aside{border:1px solid;padding:1rem;margin-block:1rem}`;
const QUOTE_STYLE = "mark[data-original-quote]{background-color:Highlight;color:HighlightText;scroll-margin:2rem}";
const STATIC_POLICY = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'">`;
const SHELL = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${STATIC_POLICY}<title></title><style>${BASE_STYLE}</style></head><body></body></html>`;

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;

class CheckedHtmlParser extends Parser<DefaultTreeAdapterMap> {
	readonly #limits: StaticHtmlLimits;
	#tags = 0;
	constructor(limits: Readonly<StaticHtmlLimits>, scriptingEnabled: boolean) {
		super({ scriptingEnabled });
		this.#limits = limits;
	}

	override onStartTag: Parser<DefaultTreeAdapterMap>["onStartTag"] = (token) => {
		this.#tags += 1;
		if (this.#tags > this.#limits.astNodes || this.openElements.stackTop > this.#limits.astDepth) {
			throw new StaticHtmlError("limit", "Source parsing exceeds the tag or open-element depth limit");
		}
		super.onStartTag(token);
	};
}

function isHtmlListInteger(value: string): boolean {
	// Keep only valid HTML integer syntax within the list attributes' signed Web IDL long range.
	const integer = Number(value);
	return /^-?\d+$/u.test(value) && Number.isInteger(integer) && integer >= -2_147_483_648 && integer <= 2_147_483_647;
}

function isLimitKey(name: string): name is keyof StaticHtmlLimits {
	return Object.hasOwn(STATIC_HTML_LIMITS, name);
}

function limitsFor(overrides: Readonly<Partial<StaticHtmlLimits>>): StaticHtmlLimits {
	const limits = { ...STATIC_HTML_LIMITS };
	for (const [key, value] of Object.entries(overrides)) {
		if (!isLimitKey(key) || !Number.isSafeInteger(value) || value <= 0 || value > STATIC_HTML_LIMITS[key]) {
			throw new StaticHtmlError(
				"invalid-input",
				"Static HTML limits must be positive integers within the fixed ceilings",
			);
		}
		limits[key] = value;
	}
	return limits;
}

function checkedFiles(snapshot: ReadonlyDeep<ReadSnapshot>, limits: Readonly<StaticHtmlLimits>): Map<string, Buffer> {
	if (snapshot.truncated || snapshot.files.length !== snapshot.version.files.length) {
		throw new StaticHtmlError("snapshot", "Static HTML requires a complete immutable snapshot");
	}
	if (snapshot.files.length > limits.files) {
		throw new StaticHtmlError("limit", "Snapshot exceeds the file count limit");
	}
	const files = new Map<string, Buffer>();
	let bytes = 0;
	for (const [index, entry] of snapshot.files.entries()) {
		const manifest = snapshot.version.files[index];
		let path = "";
		try {
			path = normaliseFilePath(entry.info.path);
		} catch (error) {
			throw new StaticHtmlError("snapshot", "Invalid immutable snapshot member path", { cause: error });
		}
		bytes += entry.data.byteLength;
		if (bytes > limits.snapshotBytes) {
			throw new StaticHtmlError("limit", "Snapshot exceeds the byte limit");
		}
		if (
			!manifest ||
			path !== entry.info.path ||
			files.has(path) ||
			manifest.path !== path ||
			manifest.mediaType !== entry.info.mediaType ||
			manifest.bytes !== entry.data.byteLength ||
			entry.info.bytes !== manifest.bytes ||
			entry.info.sha256 !== manifest.sha256 ||
			createHash("sha256").update(entry.data).digest("hex") !== manifest.sha256
		) {
			throw new StaticHtmlError("snapshot", "Immutable snapshot inventory or bytes do not match checked evidence");
		}
		files.set(path, Buffer.from(entry.data));
	}
	return files;
}

function checkTree(root: ReadonlyDeep<Node>, limits: Readonly<StaticHtmlLimits>): void {
	let nodes = 0;
	const pending = [{ node: root, depth: 0 }];
	while (pending.length > 0) {
		const entry = pending.pop()!;
		nodes += 1;
		if (nodes > limits.astNodes || entry.depth > limits.astDepth) {
			throw new StaticHtmlError("limit", "Source tree exceeds the node or depth limit");
		}
		if ("content" in entry.node) {
			pending.push({ node: entry.node.content, depth: entry.depth + 1 });
		}
		if ("childNodes" in entry.node) {
			for (const child of entry.node.childNodes) {
				pending.push({ node: child, depth: entry.depth + 1 });
			}
		}
	}
}

/** Consumes detached checked bytes only. This does not capture browser-generated content or install an export. */
export async function transformStaticHtml(
	snapshot: ReadonlyDeep<ReadSnapshot>,
	overrides: Readonly<Partial<StaticHtmlLimits>> = {},
): Promise<StaticHtmlDocument> {
	const { document } = await transform(snapshot, overrides, "static");
	return document;
}

/** Describe losses in this document for a viewer that already identifies the preview as static. */
export function staticHtmlOmissions(document: StaticHtmlDocument): readonly string[] {
	return document.warnings
		.filter((warning) => warning !== WARNINGS.source)
		.map((warning) => (warning === WARNINGS.script ? "Visuals that depend on scripts may be missing." : warning));
}

export interface ReviewContent {
	readonly targets?: ReadonlyMap<string, RenditionTarget>;
	readonly text?: string;
}

type RenderedHtml = ReviewContent & { readonly document: StaticHtmlDocument };

type ReviewMode = "review" | { readonly originalPin: string } | { readonly originalQuote: OriginalQuoteAnchor };

function reviewText(
	document: ReadonlyDeep<DefaultTreeAdapterTypes.Document>,
	highlight?: OriginalQuoteHighlight,
): string {
	const text = new ReviewText();
	const root = document.childNodes.find((node) => "tagName" in node);
	const body = root?.childNodes.find((node) => "tagName" in node && node.tagName === "body");
	if (!body) {
		throw new StaticHtmlError("snapshot", "Missing review document body.");
	}

	function visit(node: ReadonlyDeep<Node>): void {
		if ("value" in node && node.value !== "") {
			const range = text.append(node.value);
			highlight?.mark(node, range);
			return;
		}
		if (!("tagName" in node) || node.tagName === "script" || node.tagName === "style") {
			return;
		}
		text.boundary(node.tagName);
		if (node.tagName === "br") {
			return;
		}
		for (const child of node.childNodes) {
			visit(child);
		}
		text.boundary(node.tagName);
	}
	visit(body);
	return text.value;
}

export function transformReviewRendition(
	snapshot: ReadonlyDeep<ReadSnapshot>,
	options: ReviewMode = "review",
): Promise<RenderedHtml> {
	return transform(snapshot, {}, options);
}

async function transform(
	snapshot: ReadonlyDeep<ReadSnapshot>,
	overrides: Readonly<Partial<StaticHtmlLimits>>,
	mode: "static" | ReviewMode,
): Promise<RenderedHtml> {
	const review = mode !== "static";
	const limits = limitsFor(overrides);
	const files = checkedFiles(snapshot, limits);
	const source = files.get("index.html");
	if (!source) {
		throw new StaticHtmlError("snapshot", "Snapshot has no index.html");
	}
	if (source.byteLength > limits.sourceBytes) {
		throw new StaticHtmlError("limit", "HTML source exceeds the byte limit");
	}
	let sourceText = "";
	try {
		sourceText = new TextDecoder("utf-8", { fatal: true }).decode(source);
	} catch (error) {
		throw new StaticHtmlError("snapshot", "HTML source is not valid UTF-8", { cause: error });
	}
	const parser = new CheckedHtmlParser(limits, false);
	parser.tokenizer.write(sourceText, true);
	const input = parser.document;
	checkTree(input, limits);
	const quote = typeof mode === "object" && "originalQuote" in mode ? mode.originalQuote : undefined;
	const shell = review ? SHELL.replace(STATIC_POLICY, "") : SHELL;
	const output = parse(quote ? shell.replace("</style>", `${QUOTE_STYLE}</style>`) : shell);
	const targets = review ? new RenditionTargets(snapshot.version.ref, input) : undefined;
	const root = output.childNodes.find((node) => tree.isElementNode(node))!;
	const head = root.childNodes.find((node): node is Element => tree.isElementNode(node) && node.tagName === "head")!;
	const body = root.childNodes.find((node): node is Element => tree.isElementNode(node) && node.tagName === "body")!;
	const title = head.childNodes.find((node): node is Element => tree.isElementNode(node) && node.tagName === "title")!;
	const warnings = new Set<string>([WARNINGS.source]);
	const identity = {
		ref: { ...snapshot.version.ref },
		sha256: snapshot.version.sha256,
		libraryBundleId: snapshot.version.libraryBundleId,
	};
	let budget = Buffer.byteLength(SHELL);
	function reserve(value: string): void {
		// Six bounds HTML escaping expansion before serialisation allocates the final string.
		budget += Buffer.byteLength(value) * 6 + 32;
		if (budget > limits.outputBytes) {
			throw new StaticHtmlError("limit", "Static HTML exceeds the output byte limit");
		}
	}
	const nodes: Element[] = [title, body];
	function addText(parent: number, value: string): void {
		reserve(value);
		tree.insertText(nodes[parent]!, value);
	}
	function add(
		parent: number,
		name: string,
		attrs: readonly { readonly name: string; readonly value: string }[] = [],
	): number {
		reserve(name + attrs.map((attr) => attr.name + attr.value).join(""));
		const element = tree.createElement(
			name,
			html.NS.HTML,
			attrs.map((attr) => ({ ...attr })),
		);
		tree.appendChild(nodes[parent]!, element);
		nodes.push(element);
		return nodes.length - 1;
	}
	function addPlaceholderText(index: number, value: string, alternative = ""): void {
		if (review) {
			reserve(REVIEW_PLACEHOLDER + alternative);
			nodes[index]!.attrs.push({ name: REVIEW_PLACEHOLDER, value: alternative });
		}
		addText(index, value);
	}
	function placeholder(parent: number, value: string): void {
		addPlaceholderText(add(parent, "p"), value);
	}
	addText(0, snapshot.version.title);
	const notice = review ? undefined : add(1, "details");
	if (notice !== undefined) {
		addText(add(notice, "summary"), `Static copy · Version ${identity.ref.version} · Scripts off · Export details`);
		addText(add(notice, "h2"), "Static artefact export");
		addText(add(notice, "p"), `${identity.ref.artefactId} · version ${identity.ref.version}`);
		addText(add(notice, "p"), `Version SHA-256: ${identity.sha256}; library bundle: ${identity.libraryBundleId}`);
	}
	function markTarget(index: number, authoredElement: ReadonlyDeep<Element>): void {
		const element = nodes[index]!;
		targets?.add(element.tagName, authoredElement, (nodeId) => {
			reserve(`data-review-node${nodeId}`);
			element.attrs.push({ name: "data-review-node", value: nodeId });
			if (typeof mode === "object" && "originalPin" in mode && mode.originalPin === nodeId) {
				element.attrs.push({ name: "id", value: "original-pin" });
				for (let parent = element.parentNode; parent !== null && "tagName" in parent; parent = parent.parentNode) {
					if (parent.tagName === "details" && !parent.attrs.some(({ name }) => name === "open")) {
						parent.attrs.push({ name: "open", value: "" });
					}
				}
			}
		});
	}
	const content = add(1, "article");
	const images = new Map<string, string | undefined>();
	const decodePng = createPngDecoder(limits.imagePixels);
	const jobs: { readonly slot: number; readonly sourceUrl: string; readonly alt: string; readonly node: Element }[] =
		[];
	async function localImage(sourceUrl: string): Promise<string | undefined> {
		// Only literal relative snapshot members are resolved; never URL or filesystem resolution.
		if (!sourceUrl || /[:?#%\\]/u.test(sourceUrl) || sourceUrl.startsWith("/")) {
			return undefined;
		}
		let path = "";
		try {
			path = normaliseFilePath(sourceUrl);
		} catch {
			return undefined;
		}
		if (images.has(path)) {
			return images.get(path);
		}
		const data = files.get(path);
		if (!data) {
			throw new StaticHtmlError("snapshot", "Required local image is absent from the immutable snapshot");
		}
		if (data.byteLength > limits.assetBytes) {
			throw new StaticHtmlError("limit", "Local image exceeds the asset byte limit");
		}
		const png = path.toLowerCase().endsWith(".png") ? await decodePng(data) : undefined;
		if (png?.metadataOmitted === true) {
			warnings.add(WARNINGS.imageMetadata);
		}
		const url = png === undefined ? undefined : `data:image/png;base64,${Buffer.from(png.data).toString("base64")}`;
		images.set(path, url);
		return url;
	}
	const pending: { node: Node; parent: number }[] = [{ node: input, parent: content }];
	while (pending.length > 0) {
		const { node, parent } = pending.pop()!;
		if (tree.isTextNode(node)) {
			addText(parent, node.value);
			continue;
		}
		let target = parent;
		if (tree.isElementNode(node)) {
			const name = node.tagName;
			const attr = (key: string): string => node.attrs.find((entry) => entry.name === key)?.value ?? "";
			if (node.namespaceURI !== html.NS.HTML) {
				warnings.add(WARNINGS.svg);
				placeholder(parent, node.namespaceURI === html.NS.SVG ? "SVG visual omitted." : "MathML visual omitted.");
				continue;
			}
			if (["title", "base", "meta"].includes(name)) {
				continue;
			}
			if (["script", "style", "link"].includes(name)) {
				warnings.add(name === "script" ? WARNINGS.script : WARNINGS.styles);
				continue;
			}
			if (["iframe", "object", "embed", "template"].includes(name)) {
				warnings.add(WARNINGS.embedded);
				placeholder(parent, "Embedded document or template omitted.");
				continue;
			}
			if (["input", "button", "select", "textarea"].includes(name)) {
				warnings.add(WARNINGS.controls);
				placeholder(parent, "Interactive control omitted.");
				continue;
			}
			if (name === "img") {
				const slot = add(parent, "span");
				const alt = attr("alt");
				jobs.push({ slot, sourceUrl: attr("src"), alt, node });
				continue;
			}
			if (attr("class").split(/\s+/u).includes("mermaid")) {
				warnings.add(WARNINGS.script);
				placeholder(parent, "Library-generated visual omitted; authored text follows.");
			}
			if (SEMANTIC.has(name) || (review && (name === "summary" || name === "details"))) {
				const attrs: { name: string; value: string }[] = [];
				const style = staticInlineStyle(attr("style"));
				if (style.reduced) {
					warnings.add(WARNINGS.inline);
				}
				if (style.value) {
					attrs.push({ name: "style", value: style.value });
				}
				for (const key of name === "td" || name === "th" ? ["colspan", "rowspan"] : []) {
					if (/^[1-9]\d{0,2}$/u.test(attr(key))) {
						attrs.push({ name: key, value: attr(key) });
					}
				}
				if (name === "meter") {
					for (const { name: key, value } of node.attrs) {
						if (["min", "max", "low", "high", "optimum", "value", "aria-label"].includes(key)) {
							attrs.push({ name: key, value });
						}
					}
				}
				if (name === "ol" || name === "li") {
					const numberingKey = name === "ol" ? "start" : "value";
					const numbering = node.attrs.find((entry) => entry.name === numberingKey);
					if (numbering) {
						if (isHtmlListInteger(numbering.value)) {
							attrs.push({ name: numbering.name, value: numbering.value });
						} else {
							warnings.add(WARNINGS.numbering);
						}
					}
				}
				if (name === "ol" && node.attrs.some((entry) => entry.name === "reversed")) {
					attrs.push({ name: "reversed", value: "" });
				}
				if (name === "details" && node.attrs.some((entry) => entry.name === "open")) {
					attrs.push({ name: "open", value: "" });
				}
				target = add(parent, name, attrs);
				markTarget(target, node);
				if (review && name === "meter") {
					continue;
				}
			} else if (name === "canvas") {
				warnings.add(WARNINGS.canvas);
				placeholder(parent, "Canvas visual omitted; authored fallback follows.");
			} else if (name === "a") {
				warnings.add(WARNINGS.links);
				target = add(parent, "span");
			} else if (name === "form") {
				warnings.add(WARNINGS.controls);
			} else if (!["html", "head", "body"].includes(name)) {
				warnings.add(WARNINGS.other);
				target = add(parent, "div");
			}
		}
		if ("childNodes" in node) {
			for (const child of node.childNodes.toReversed()) {
				pending.push({ node: child, parent: target });
			}
		}
	}
	await pMap(
		jobs,
		async ({ slot, sourceUrl, alt, node }) => {
			const url = await localImage(sourceUrl);
			if (url === undefined) {
				warnings.add(WARNINGS.images);
				addPlaceholderText(slot, `Image omitted: ${alt || "no alternative text supplied"}`, alt);
				return;
			}
			const image = add(slot, "img", [
				{ name: "src", value: url },
				{ name: "alt", value: alt },
			]);
			markTarget(image, node);
		},
		{ concurrency: 1 },
	);
	if (notice !== undefined) {
		for (const warning of warnings) {
			addText(add(notice, "p"), warning);
		}
	}
	let document = serialize(output);
	let contentForReview: ReviewContent = {};
	if (targets !== undefined) {
		// Account for the generated shell, wrappers and placeholders in the bounded output parse.
		const renditionLimits = { ...limits, astNodes: limits.astNodes * 3, astDepth: limits.astDepth + 8 };
		const rendition = new CheckedHtmlParser(renditionLimits, true);
		rendition.tokenizer.write(document, true);
		checkTree(rendition.document, renditionLimits);
		const highlight = quote ? new OriginalQuoteHighlight(quote) : undefined;
		const text = reviewText(rendition.document, highlight);
		contentForReview = { targets: targets.inventory(rendition.document), text };
		if (highlight) {
			document = serialize(rendition.document, { treeAdapter: highlight.adapter(text) });
		}
	}
	const bytes = Buffer.byteLength(document);
	if (bytes > limits.outputBytes) {
		throw new StaticHtmlError("limit", "Static HTML exceeds the output byte limit");
	}
	return {
		document: {
			format: "html",
			mode: "static",
			capture: "source-derived",
			html: document,
			bytes,
			source: identity,
			warnings: [...warnings],
		},
		...contentForReview,
	};
}
