import { defaultTreeAdapter, html, Parser, serializeOuter } from "parse5";
import type { DefaultTreeAdapterMap, DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";

import { AstBudget } from "./bounds.ts";
import type { Diagnostics } from "./bounds.ts";
import type { RenderResources } from "./resources.ts";
import { RenderError } from "./types.ts";
import type { RenderLimits } from "./types.ts";

class ResourceHtmlParser extends Parser<DefaultTreeAdapterMap> {
	readonly selfClosingScripts = new Set<number>();

	override onStartTag: Parser<DefaultTreeAdapterMap>["onStartTag"] = (token) => {
		// A terminal slash can belong to an unquoted attribute; only the tokenizer knows the syntax.
		if (token.tagName === "script" && token.selfClosing && token.location !== null) {
			this.selfClosingScripts.add(token.location.startOffset);
		}
		super.onStartTag(token);
	};
}

function boundedTreeAdapter(limits: RenderLimits): typeof defaultTreeAdapter {
	type Parent = ReadonlyDeep<DefaultTreeAdapterTypes.ParentNode>;
	const budget = new AstBudget(limits);
	const initialParents = new WeakMap<ReadonlyDeep<DefaultTreeAdapterTypes.Node>, Parent>();

	function visitChild(parent: Parent, child?: ReadonlyDeep<DefaultTreeAdapterTypes.Node>): void {
		let depth = 0;
		let node: Parent | undefined = parent;
		while (node !== undefined && depth <= limits.astDepth) {
			depth += 1;
			// Template content has no parent pointer and parse5 creates it before attaching the template.
			node = ("parentNode" in node ? node.parentNode : undefined) ?? initialParents.get(node);
		}
		budget.visit(depth);
		if (child !== undefined) {
			initialParents.set(child, parent);
		}
	}

	return {
		...defaultTreeAdapter,
		createDocument() {
			budget.visit(0);
			return defaultTreeAdapter.createDocument();
		},
		setDocumentType(document, name, publicId, systemId) {
			budget.visit(1);
			defaultTreeAdapter.setDocumentType(document, name, publicId, systemId);
		},
		onElementCreated(element, { intendedParent }) {
			visitChild(intendedParent, element);
		},
		setTemplateContent(template, content) {
			visitChild(template, content);
			defaultTreeAdapter.setTemplateContent(template, content);
		},
		appendChild(parent, child) {
			if (defaultTreeAdapter.isCommentNode(child) && !initialParents.has(child)) {
				visitChild(parent, child);
			}
			defaultTreeAdapter.appendChild(parent, child);
		},
		insertText(parent, text) {
			const before = parent.childNodes.length;
			defaultTreeAdapter.insertText(parent, text);
			if (parent.childNodes.length > before) {
				visitChild(parent);
			}
		},
		insertTextBefore(parent, text, reference) {
			const before = parent.childNodes.length;
			defaultTreeAdapter.insertTextBefore(parent, text, reference);
			if (parent.childNodes.length > before) {
				visitChild(parent);
			}
		},
	};
}

function checkHtmlTreeBounds(root: ReadonlyDeep<DefaultTreeAdapterTypes.Node>, limits: RenderLimits): void {
	const budget = new AstBudget(limits);
	const pending = [{ node: root, depth: 0 }];
	while (pending.length > 0) {
		const entry = pending.pop();
		if (entry === undefined) {
			break;
		}
		budget.visit(entry.depth);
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

export function renderHtml(
	source: string,
	resources: Readonly<RenderResources>,
	diagnostics: Readonly<Diagnostics>,
	limits: RenderLimits,
	destination: "document" | "srcdoc" = "document",
): string {
	const parser = new ResourceHtmlParser({
		treeAdapter: boundedTreeAdapter(limits),
		sourceCodeLocationInfo: true,
		onParseError(error) {
			diagnostics.add({ code: "html-parse", message: error.code, line: error.startLine, column: error.startCol });
		},
	});
	parser.tokenizer.write(source, true);
	const { document } = parser;
	// HTML error recovery can move nodes after the adapter checks their initial depth.
	checkHtmlTreeBounds(document, limits);
	const edits = new Map<number, { end: number; value: string }>();
	let bytes = Buffer.byteLength(source, "utf8");
	let replacementBytes = 0;

	function replace({ startOffset, endOffset }: Readonly<{ startOffset: number; endOffset: number }>, value: string) {
		// HTML error recovery can create several elements from the same formatting tag.
		if (edits.has(startOffset)) {
			return;
		}
		const valueBytes = Buffer.byteLength(value, "utf8");
		replacementBytes += valueBytes;
		if (replacementBytes > limits.outputBytes) {
			throw new RenderError("limit", `Rendered document exceeds ${limits.outputBytes} bytes`);
		}
		bytes += valueBytes - Buffer.byteLength(source.slice(startOffset, endOffset), "utf8");
		edits.set(startOffset, { end: endOffset, value });
	}

	const pending: DefaultTreeAdapterTypes.Node[] = [document];
	while (pending.length > 0) {
		const node = pending.pop();
		if (node === undefined) {
			break;
		}
		if (defaultTreeAdapter.isElementNode(node)) {
			const marker = node.attrs.find((attribute) => attribute.name === "data-artefact-library");
			if (marker !== undefined) {
				const resource = resources.require(marker.value);
				const script = node.tagName === "script";
				const htmlElement = node.namespaceURI === html.NS.HTML;
				const svgScript = script && node.namespaceURI === html.NS.SVG;
				if (
					(resource.kind === "script" && !(script && (htmlElement || svgScript))) ||
					(resource.kind === "stylesheet" && !(htmlElement && node.tagName === "link"))
				) {
					throw new RenderError("resource-placement", `Invalid element for renderer resource: ${resource.name}`);
				}
				const location = node.sourceCodeLocation?.startTag;
				if (location === undefined) {
					throw new RenderError("transform", "Resource marker has no authored start tag");
				}
				const target = script && !svgScript ? "src" : "href";
				const attrs = node.attrs.filter(
					(attribute) =>
						![target, "integrity", "crossorigin"].includes(attribute.name) &&
						!(resource.kind === "stylesheet" && attribute.name === "rel"),
				);
				attrs.push({ name: target, value: resource.url });
				if (resource.kind === "stylesheet") {
					attrs.push({ name: "rel", value: "stylesheet" });
				}
				const replacement = defaultTreeAdapter.createElement(node.tagName, node.namespaceURI, attrs);
				const serialised = serializeOuter(replacement);
				const startTag = script ? serialised.slice(0, -"</script>".length) : serialised;
				const selfClosingSvg = svgScript && parser.selfClosingScripts.has(location.startOffset);
				const value = selfClosingSvg ? `${startTag.slice(0, -1)}/>` : startTag;
				replace(location, value);
			}
			if (destination === "srcdoc" && (node.tagName === "a" || node.tagName === "area")) {
				// Relative URLs resolve against the bootstrap page. Fragment links must target the inner document.
				for (const attribute of node.attrs) {
					if (attribute.name !== "href") {
						continue;
					}
					const key = attribute.prefix === "xlink" ? "xlink:href" : "href";
					const location = node.sourceCodeLocation?.attrs?.[key];
					const href = attribute.value.trimStart();
					if (href.startsWith("#") && location) {
						const fragment = href.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
						replace(location, `${key}="about:srcdoc${fragment}"`);
					}
				}
			}
			if ("content" in node && node.namespaceURI === html.NS.HTML) {
				pending.push(defaultTreeAdapter.getTemplateContent(node));
			}
		}
		if ("childNodes" in node) {
			for (const child of node.childNodes.toReversed()) {
				pending.push(child);
			}
		}
	}

	if (bytes > limits.outputBytes) {
		throw new RenderError("limit", `Rendered document exceeds ${limits.outputBytes} bytes`);
	}

	// Keep doctype identifiers, parsing escapes and all untouched authored text byte-for-byte.
	const parts: string[] = [];
	let offset = 0;
	for (const [start, edit] of [...edits].toSorted(([left], [right]) => left - right)) {
		parts.push(source.slice(offset, start), edit.value);
		offset = edit.end;
	}
	parts.push(source.slice(offset));
	return parts.join("");
}
