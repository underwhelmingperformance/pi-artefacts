import { createHash } from "node:crypto";

import pMap from "p-map";
import { defaultTreeAdapter as tree, html, parse, Parser, serialize } from "parse5";
import type { DefaultTreeAdapterMap, DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";

import type { ReadSnapshot } from "../api/types.ts";
import type { OriginalQuoteAnchor } from "../domain/annotation-resolution.ts";
import { normaliseFilePath } from "../domain/file-path.ts";
import { ReviewText } from "../domain/review-text.ts";
import { OriginalQuoteHighlight } from "./original-quote-highlight.ts";
import { createPngDecoder } from "./png.ts";
import { REVIEW_PLACEHOLDER, RenditionTargets } from "./rendition-targets.ts";
import type { RenditionTarget } from "./rendition-targets.ts";
import { STATIC_HTML_LIMITS, StaticHtmlError } from "./static-html-types.ts";
import type { StaticHtmlDocument, StaticHtmlLimits } from "./static-html-types.ts";
import { originalId, StaticPresentation, staticShape } from "./static-presentation.ts";

export { StaticHtmlError } from "./static-html-types.ts";

const SEMANTIC = new Set([
	"article",
	"details",
	"summary",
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
	styles: "Some stylesheet rules could not be included. The layout may differ.",
	script: "Authored scripts and library-generated output are omitted.",
	canvas: "Canvas visuals are omitted.",
	svg: "Some parts of an SVG drawing could not be included.",
	math: "MathML visual omitted.",
	imageMetadata: "PNG colour profiles and ancillary metadata are omitted.",
	inline: "Unsupported inline style declarations are omitted.",
	numbering: "Ordered-list numbering attributes outside the supported integer subset are omitted.",
	links: "Links are retained as text without navigation.",
	embedded: "Embedded documents and templates are omitted.",
	controls: "Forms and interactive controls are omitted; surrounding text is retained.",
	images: "Images outside the supported local PNG subset are omitted.",
	other: "Unsupported elements are reduced to text and supported child content.",
} as const;
// The browser propagates the native body background only when the computed root background
// is transparent. Hide the native box so the authored body can paint its own narrower bounds.
// Reserve a line above the root so the canvas gradient starts with the authored content.
const noticeLabel = "body>header:where(:not(:has(details))),body>header :where(details:not([open])) summary";
const STATIC_STYLE = [
	"html:has(>body>header){--π-notice:74px;margin-top:var(--π-notice)}",
	"body{height:var(--π-viewport,auto)}",
	"body{visibility:hidden;margin:calc(-1 * var(--π-notice,0px)) 0 0}",
	"body>article{visibility:visible;display:contents}",
	"body>header{visibility:visible;box-sizing:border-box;min-height:var(--π-notice);position:relative;z-index:1;padding:1.5em min(1.5em,3%);color:CanvasText;background:Canvas}",
	"body>header,pi-placeholder{font:medium/1.6 system-ui,sans-serif;overflow-wrap:anywhere}",
	`${noticeLabel}{display:flex;align-items:center;gap:.25em;white-space:nowrap;overflow:hidden}`,
	"body>header details:not([open]) summary::before{content:'▸' / ''}",
	"body>header span{overflow:hidden;text-overflow:ellipsis}",
	"@media(max-width:32em){body>header{padding-block:8px;align-content:center}",
	`${noticeLabel}{font-size:small;line-height:19px;white-space:normal}`,
	`:is(${noticeLabel}) span{flex:0 0 35%;white-space:nowrap}}`,
	":where(pi-html,pi-body,pi-placeholder):not(:where([hidden])){display:block}",
].join("");
const REVIEW_STYLE =
	":root{color-scheme:light dark}body{display:block;width:auto;font:medium/1.6 system-ui,sans-serif;overflow-wrap:anywhere;max-width:72em;margin:auto;padding:1.5em min(1.5em,3%)}img{max-width:100%}figure{margin-inline:0}table{border-collapse:collapse;overflow-wrap:normal}th,td{border:1px solid;padding:.4rem min(.7rem,2vw)}pre{padding:1rem min(1rem,2%);background:#8882}blockquote{border-inline-start:3px solid;padding-inline-start:1rem}aside{border:1px solid;padding:1rem;margin-block:1rem}";
const QUOTE_STYLE =
	"[data-original-quote]{background-color:Highlight!important;color:HighlightText!important;scroll-margin:2rem}tspan[data-original-quote]{fill:Highlight!important;text-decoration:underline!important}";
export const STATIC_POLICY = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'">`;
const SHELL = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${STATIC_POLICY}<title></title><style>${STATIC_STYLE}</style></head><body></body></html>`;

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

function localPath(sourceUrl: string): string | undefined {
	// Only literal relative snapshot members are resolved; never URL or filesystem resolution.
	if (!sourceUrl || /[:?#%\\]/u.test(sourceUrl) || sourceUrl.startsWith("/")) {
		return undefined;
	}
	try {
		return normaliseFilePath(sourceUrl);
	} catch {
		return undefined;
	}
}

function inMeterFallback(element: ReadonlyDeep<Element>): boolean {
	for (let parent = element.parentNode; parent !== null && "tagName" in parent; parent = parent.parentNode) {
		if (parent.tagName === "meter") {
			return true;
		}
	}
	return false;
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

export function omitsScripts(document: StaticHtmlDocument): boolean {
	return document.warnings.includes(WARNINGS.script);
}

/** Describe losses in this document for a viewer that already identifies the preview as static. */
export function staticHtmlOmissions(document: StaticHtmlDocument): readonly string[] {
	return document.warnings.map((warning) =>
		warning === WARNINGS.script ? "If content is missing with scripts off, ask Pi to add a static version." : warning,
	);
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
	const warnings = new Set<string>();
	const styles = new StaticPresentation(typeof mode === "object");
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
	const nodes: Element[] = [title, body, head];
	function addText(parent: number, value: string): void {
		reserve(value);
		tree.insertText(nodes[parent]!, value);
	}
	function add(
		parent: number,
		name: string,
		attrs: readonly { readonly name: string; readonly value: string }[] = [],
		namespace: html.NS = html.NS.HTML,
	): number {
		reserve(name + attrs.map((attr) => attr.name + attr.value).join(""));
		const element = tree.createElement(
			name,
			namespace,
			attrs.map((attr) => ({ ...attr })),
		);
		tree.appendChild(nodes[parent]!, element);
		return nodes.push(element) - 1;
	}
	function addPlaceholderText(index: number, value: string, alternative = ""): void {
		if (review) {
			reserve(REVIEW_PLACEHOLDER + alternative);
			nodes[index]!.attrs.push({ name: REVIEW_PLACEHOLDER, value: alternative });
		}
		addText(index, value);
	}
	function placeholder(parent: number, value: string): void {
		addPlaceholderText(add(parent, "pi-placeholder"), value);
	}
	const versionTitle = snapshot.version.title;
	addText(0, versionTitle);
	const notice = review ? undefined : add(1, "header", [{ name: "data-static-copy", value: "" }]);
	let pinnedId: string | undefined = undefined;
	function markTarget(index: number, authoredElement: ReadonlyDeep<Element>): void {
		const element = nodes[index]!;
		targets?.add(element.tagName, authoredElement, (nodeId) => {
			reserve(`data-review-node${nodeId}`);
			element.attrs.push({ name: "data-review-node", value: nodeId });
			if (typeof mode === "object" && "originalPin" in mode && mode.originalPin === nodeId) {
				const id = element.attrs.find(({ name }) => name === "id");
				if (id) {
					pinnedId = id.value;
					id.name = "data-original-id";
				}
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
		const path = localPath(sourceUrl);
		if (path === undefined) {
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
	let remainingCss = limits.sourceBytes;
	let styled = false;
	const stylesheets = new Set(
		snapshot.version.files.filter((file) => file.mediaType === "text/css").map((file) => file.path),
	);
	function addSheet(node: ReadonlyDeep<Element>) {
		const attribute = (key: string) => node.attrs.find((entry) => entry.name === key)?.value;
		const type = attribute("type")?.toLowerCase() ?? "";
		if (type && type !== "text/css") {
			return;
		}
		if (attribute("media") !== undefined || attribute("disabled") !== undefined) {
			warnings.add(WARNINGS.styles);
			return;
		}
		let css = "";
		if (node.tagName === "link") {
			const path = localPath(attribute("href") ?? "");
			const data = path !== undefined && stylesheets.has(path) ? files.get(path) : undefined;
			if (!data || data.byteLength > remainingCss || attribute("rel")?.toLowerCase() !== "stylesheet") {
				warnings.add(WARNINGS.styles);
				return;
			}
			remainingCss -= data.byteLength;
			try {
				css = new TextDecoder("utf-8", { fatal: true }).decode(data);
			} catch {
				warnings.add(WARNINGS.styles);
				return;
			}
		} else {
			css = node.childNodes.map((child) => ("value" in child ? child.value : "")).join("");
		}
		const sheet = styles.stylesheet(css);
		if (sheet.reduced) {
			warnings.add(WARNINGS.styles);
		}
		if (sheet.value) {
			styled = true;
			addText(add(2, "style"), sheet.value);
		}
	}
	function presentation(node: ReadonlyDeep<Element>) {
		const { attrs, reduced, pageStyle } = styles.attributes(node);
		styled ||= node.namespaceURI === html.NS.SVG || pageStyle !== "" || attrs.some(({ name }) => name === "style");
		if (pageStyle) {
			reserve(pageStyle);
			const element = node.tagName === "html" ? root : body;
			element.attrs.push({ name: "style", value: pageStyle });
		}
		if (reduced) {
			warnings.add(node.namespaceURI === html.NS.SVG ? WARNINGS.svg : WARNINGS.inline);
		}
		return attrs;
	}
	let sectionCount = 0;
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
			if (node.attrs.some((attribute) => /^on[a-z]+$/iu.test(attribute.name))) {
				warnings.add(WARNINGS.script);
			}
			if (name === "script") {
				warnings.add(WARNINGS.script);
				continue;
			}
			const attr = (key: string): string => node.attrs.find((entry) => entry.name === key)?.value ?? "";
			if (node.namespaceURI === html.NS.SVG || nodes[parent]!.namespaceURI === html.NS.SVG) {
				if (!staticShape(node)) {
					warnings.add(WARNINGS.svg);
					continue;
				}
				target = add(parent, name, presentation(node), html.NS.SVG);
				if (name === "svg" && nodes[parent]!.namespaceURI === html.NS.HTML) {
					markTarget(target, node);
				}
				for (const child of node.childNodes.toReversed()) {
					pending.push({ node: child, parent: target });
				}
				continue;
			}
			if (node.namespaceURI !== html.NS.HTML) {
				warnings.add(WARNINGS.math);
				placeholder(parent, WARNINGS.math);
				continue;
			}
			if (["title", "base", "meta"].includes(name)) {
				continue;
			}
			if (name === "style" || name === "link") {
				addSheet(node);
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
				const slot = add(parent, "pi-placeholder");
				const alt = attr("alt");
				jobs.push({ slot, sourceUrl: attr("src"), alt, node });
				continue;
			}
			if (attr("class").split(/\s+/u).includes("mermaid")) {
				warnings.add(WARNINGS.script);
				placeholder(parent, "Library-generated visual omitted; authored text follows.");
			}
			if (name === "html" || name === "body") {
				target = add(parent, `pi-${name}`, presentation(node));
			} else if (SEMANTIC.has(name)) {
				const attrs = presentation(node);
				for (const key of name === "td" || name === "th" ? ["colspan", "rowspan"] : []) {
					if (/^[1-9]\d{0,2}$/u.test(attr(key))) {
						attrs.push({ name: key, value: attr(key) });
					}
				}
				if (name === "meter") {
					for (const { name: key, value } of node.attrs) {
						if (["min", "max", "low", "high", "optimum", "value"].includes(key)) {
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
				if (name === "details" && !inMeterFallback(node)) {
					sectionCount++;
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
				if (review) {
					placeholder(parent, "Canvas visual omitted; authored fallback follows.");
				} else {
					const alternative = attr("aria-label");
					placeholder(parent, alternative ? `Canvas visual omitted. ${alternative}` : "Canvas visual omitted.");
				}
			} else if (name === "a") {
				warnings.add(WARNINGS.links);
				target = add(parent, "a", presentation(node));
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
			const attrs = [
				{ name: "src", value: url },
				{ name: "alt", value: alt },
			];
			const image = nodes[slot]!;
			image.nodeName = "img";
			image.tagName = "img";
			for (const attr of [...attrs, ...presentation(node)]) {
				reserve(attr.name + attr.value);
				image.attrs.push(attr);
			}
			markTarget(slot, node);
		},
		{ concurrency: 1 },
	);
	if (typeof mode === "object") {
		const targetId = pinnedId;
		for (const node of nodes) {
			for (const attr of node.attrs) {
				if (attr.name === "aria-labelledby" || attr.name === "aria-describedby") {
					attr.value = attr.value.replaceAll(/\S+/gu, (id) =>
						originalId(id) === targetId ? "original-pin" : originalId(id),
					);
				}
			}
		}
	}
	if (!styled) {
		body.attrs.push({ name: "data-plain", value: "" });
		if (review) {
			addText(add(2, "style"), REVIEW_STYLE);
		}
	}
	const defaults = styles.rootDefaults();
	if (defaults) {
		addText(add(2, "style"), defaults);
	}
	if (notice !== undefined) {
		const details = warnings.size === 0 ? undefined : add(notice, "details");
		const label = details === undefined ? notice : add(details, "summary");
		addText(add(label, "span", [{ name: "title", value: versionTitle }]), versionTitle);
		addText(label, ` · Version ${identity.ref.version} · Static copy`);
		if (details !== undefined) {
			const scripts = warnings.has(WARNINGS.script) ? " · Scripts off" : "";
			addText(label, `${scripts} · Export details`);
			for (const warning of warnings) {
				addText(add(details, "p"), warning);
			}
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
			sectionCount,
			html: document,
			bytes,
			source: identity,
			warnings: [...warnings],
		},
		...contentForReview,
	};
}
