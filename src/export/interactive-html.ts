import { Buffer } from "node:buffer";

import { html, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";

import { interactiveExport } from "#interactive-export-script";

import { DEFAULT_FILE_INPUT_LIMITS } from "../domain/owned-files.ts";
import { OFFLINE_LIBRARY_ENTRYPOINTS } from "../offline-libraries/assets.ts";
import type { RenderedPublication } from "../render/publication.ts";
import { RenderError } from "../render/types.ts";
import { escapeSource } from "../server/source-highlighting.ts";
import { sourceViewStylesheet } from "../server/source-view.ts";
import { InteractiveModules, publicationPath } from "./interactive-modules.ts";

const POLICY =
	"default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:";
const MEDIA_TYPES = {
	script: ["text/javascript"],
	style: ["text/css"],
	image: ["image/svg+xml", "image/png", "image/jpeg", "image/gif", "image/webp"],
	font: ["font/woff", "font/woff2", "font/ttf"],
} as const;
type AssetKind = keyof typeof MEDIA_TYPES;
const KATEX_CSS = `libraries/${OFFLINE_LIBRARY_ENTRYPOINTS.katexCss}`;

// Both the publication and its pinned library bundle can expand into data URLs.
const MAX_BYTES = 4 * DEFAULT_FILE_INPUT_LIMITS.versionBytes;

type Element = ReadonlyDeep<DefaultTreeAdapterTypes.Element>;

interface AssetReference {
	readonly attribute: "src" | "href" | "poster" | "background";
	readonly kind: AssetKind | "module";
}

function assetReference(node: Element): AssetReference | undefined {
	const { tagName, namespaceURI, attrs } = node;
	if (namespaceURI === html.NS.SVG && ["image", "feImage", "script"].includes(tagName)) {
		return { attribute: "href", kind: tagName === "script" ? "script" : "image" };
	}
	if (namespaceURI !== html.NS.HTML) {
		return undefined;
	}
	const value = (key: string) => attrs.find(({ name }) => name === key)?.value.toLowerCase();
	if (tagName === "script") {
		return { attribute: "src", kind: "script" };
	}
	if (tagName === "img" || (tagName === "input" && value("type") === "image")) {
		return { attribute: "src", kind: "image" };
	}
	if (tagName === "video") {
		return { attribute: "poster", kind: "image" };
	}
	if (["body", "table", "thead", "tbody", "tfoot", "tr", "td", "th"].includes(tagName)) {
		return { attribute: "background", kind: "image" };
	}
	if (tagName !== "link") {
		return undefined;
	}
	const rel = value("rel")?.split(/\s+/u) ?? [];
	const kinds = new Set<AssetReference["kind"]>();
	if (rel.includes("stylesheet")) {
		kinds.add("style");
	}
	if (rel.some((item) => ["icon", "apple-touch-icon", "apple-touch-icon-precomposed", "mask-icon"].includes(item))) {
		kinds.add("image");
	}
	if (rel.includes("modulepreload")) {
		const destination = value("as");
		if (destination !== undefined && destination !== "" && destination !== "script") {
			throw new RenderError("missing-resource", "Interactive HTML only supports script module preloads.");
		}
		kinds.add("module");
	}
	if (rel.includes("preload")) {
		const kind = value("as");
		if (kind !== "style" && kind !== "script" && kind !== "font" && kind !== "image") {
			throw new RenderError("missing-resource", "Interactive HTML cannot bundle this type of preload.");
		}
		kinds.add(kind);
	}
	if (kinds.size > 1) {
		throw new RenderError("missing-resource", "A link requests incompatible resource types.");
	}
	const [kind] = kinds;
	return kind === undefined ? undefined : { attribute: "href", kind };
}

function checkSize(bytes: number) {
	if (bytes > MAX_BYTES) {
		throw new RenderError("limit", "The embedded assets exceed the interactive HTML size limit.");
	}
}

function embedAssets(publication: ReadonlyDeep<RenderedPublication>, base: string): string {
	const entry = new URL("files/index.html", base);
	const source = publication.html;
	const cache = new Map<string, string>();
	const edits = new Map<number, { end: number; value: string }>();
	let unchangedBytes = Buffer.byteLength(source);
	let replacementBytes = 0;
	let fontBytes = 0;

	function embed(path: string, kind: AssetKind): string {
		const key = `${kind}:${path}`;
		let url = cache.get(key);
		if (url === undefined) {
			const asset = publication.lookup(path);
			const types: readonly string[] = MEDIA_TYPES[kind];
			if (!asset || !types.includes(asset.mediaType)) {
				throw new RenderError("missing-resource", "Interactive HTML requires local assets from the published version.");
			}
			let data = Buffer.from(asset.data);
			if (path === KATEX_CSS) {
				// The publication renderer has already verified every KaTeX font URL.
				data = Buffer.from(
					data
						.toString("utf8")
						.replaceAll(
							/url\((?<font>[^)]+)\)/gu,
							(_, font: string) => `url(${embed(`libraries/katex/${font}`, "font")})`,
						),
				);
			}
			url = `data:${asset.mediaType};base64,${data.toString("base64")}`;
			cache.set(key, url);
		}
		if (kind === "font") {
			fontBytes += url.length;
			checkSize(fontBytes);
		}
		return url;
	}

	function replace(start: number, end: number, value: string) {
		unchangedBytes -= Buffer.byteLength(source.slice(start, end));
		replacementBytes += Buffer.byteLength(value);
		checkSize(replacementBytes);
		edits.set(start, { end, value });
	}

	const modules = new InteractiveModules(base);
	const document = parse(source, { sourceCodeLocationInfo: true });
	const pending: DefaultTreeAdapterTypes.Node[] = [document];
	while (pending.length > 0) {
		const node = pending.pop()!;
		if ("childNodes" in node) {
			pending.push(...node.childNodes);
		}
		if ("content" in node) {
			pending.push(node.content);
		}
		if (!("tagName" in node)) {
			continue;
		}
		if (
			(["img", "source"].includes(node.tagName) && node.attrs.some(({ name }) => name === "srcset")) ||
			(node.tagName === "link" && node.attrs.some(({ name }) => name === "imagesrcset"))
		) {
			throw new RenderError("missing-resource", "Interactive HTML cannot bundle image sets.");
		}
		const target = assetReference(node);
		if (target === undefined) {
			continue;
		}
		const scriptType =
			node.tagName === "script"
				? node.attrs
						.find(({ name }) => name === "type")
						?.value.trim()
						.toLowerCase()
				: undefined;
		if (scriptType === "importmap") {
			throw new RenderError("transform", "Interactive HTML cannot combine authored import maps with bundled modules.");
		}
		const moduleScript = scriptType === "module";
		if (moduleScript && node.namespaceURI !== html.NS.HTML) {
			throw new RenderError("transform", "Interactive HTML can only bundle module scripts in HTML elements.");
		}
		if (moduleScript && !node.attrs.some(({ name }) => name === "src")) {
			const location = node.sourceCodeLocation;
			if (location?.startTag && location.endTag) {
				const start = location.startTag.endOffset;
				const end = location.endTag.startOffset;
				replace(start, end, modules.rewrite(source.slice(start, end), entry));
			}
			continue;
		}
		for (const attribute of node.attrs) {
			if (attribute.name !== target.attribute) {
				continue;
			}
			const key = attribute.prefix === "xlink" ? "xlink:href" : target.attribute;
			const location = node.sourceCodeLocation?.attrs?.[key];
			const url = URL.parse(attribute.value, entry.href);
			if (
				(target.kind === "image" && url?.protocol === "data:") ||
				(node.tagName === "feImage" && attribute.value.trimStart().startsWith("#"))
			) {
				continue;
			}
			if (!location || !url) {
				throw new RenderError("missing-resource", "Interactive HTML requires local assets from the published version.");
			}
			const path = publicationPath(url, base);
			if (path === "libraries/pi-data.js" && target.kind === "script") {
				throw new RenderError("missing-resource", "This page needs Pi for local documents.");
			}
			const { startOffset, endOffset } = location;
			if (edits.has(startOffset)) {
				continue;
			}
			const kind = moduleScript ? "module" : target.kind;
			if (
				(kind === "module" || path === KATEX_CSS) &&
				node.attrs.some(({ name, value }) => name === "integrity" && value.trim() !== "")
			) {
				throw new RenderError("transform", "Interactive HTML cannot rewrite a resource with an integrity check.");
			}
			const resource = kind === "module" ? modules.entry(url) : embed(path, kind);
			replace(startOffset, endOffset, `${key}="${resource}${escapeSource(url.hash)}"`);
		}
	}
	const map = modules.importMap(publication.lookup, checkSize);
	if (map !== "") {
		const root = document.childNodes.find((node) => "tagName" in node);
		const head = root?.childNodes.find(
			(node): node is DefaultTreeAdapterTypes.Element => "tagName" in node && node.tagName === "head",
		);
		const doctype = document.childNodes.find((node) => node.nodeName === "#documentType");
		const start =
			head?.sourceCodeLocation?.startTag?.endOffset ??
			root?.sourceCodeLocation?.startTag?.endOffset ??
			doctype?.sourceCodeLocation?.endOffset ??
			0;
		replace(start, start, map);
	}
	checkSize(unchangedBytes + replacementBytes);
	const parts: string[] = [];
	let offset = 0;
	for (const [start, edit] of [...edits].toSorted(([left], [right]) => left - right)) {
		parts.push(source.slice(offset, start), edit.value);
		offset = edit.end;
	}
	parts.push(source.slice(offset));
	return parts.join("");
}

export function transformInteractiveHtml(publication: ReadonlyDeep<RenderedPublication>, base: string) {
	const embedded = embedAssets(publication, base);
	return { download: () => interactiveDocument(embedded, publication.libraryNotices) };
}

function interactiveDocument(
	embedded: string,
	libraryNotices: ReadonlyDeep<RenderedPublication>["libraryNotices"],
): string {
	const payload = Buffer.from(embedded).toString("base64");
	const notices = libraryNotices
		? `<details><summary>Library notices</summary><pre style="white-space:pre-wrap">${escapeSource(new TextDecoder().decode(libraryNotices))}</pre></details>`
		: "";
	return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${POLICY}">
<meta name="referrer" content="no-referrer">
<meta http-equiv="x-dns-prefetch-control" content="off">
<title>Interactive artefact</title><style>${sourceViewStylesheet}</style></head>
<body><main><h1>Interactive artefact</h1>
<p id="warning">This file offers weaker isolation than the Pi viewer. Run starts the author's scripts in a sandboxed frame. The file cannot enforce the viewer's network restrictions. Run only scripts that you trust, preferably offline.</p>
<p>Open this file directly in a browser with JavaScript enabled. Comments and app data are unavailable.</p>
<p><button type="button" id="run" aria-haspopup="dialog" aria-describedby="warning" disabled>Run</button></p>
${notices}</main>
<dialog class="preview-dialog" aria-labelledby="title"><h2 id="title">Interactive artefact</h2><button type="button" id="close">Close</button></dialog>
<script type="application/octet-stream" id="publication">${payload}</script>
<script>${interactiveExport}</script></body></html>`;
}
