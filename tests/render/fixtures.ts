import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";

export const resources = {
	mermaid: "/libraries/mermaid.js",
	chartjs: "/libraries/chart.js",
	d3: "/libraries/d3.js",
	highlight: "/libraries/highlight.js",
	highlightLightCss: "/libraries/light.css",
	highlightDarkCss: "/libraries/dark.css",
	katex: "/libraries/katex.js",
	katexCss: "/libraries/katex.css",
};

export interface ElementSummary {
	readonly tag: string;
	readonly namespace: string;
	readonly attributes: Readonly<Record<string, string>>;
	readonly text: string;
}

function nodeText(node: ReadonlyDeep<DefaultTreeAdapterTypes.Node>): string {
	if (node.nodeName === "#text" && "value" in node) {
		return node.value;
	}
	return "childNodes" in node ? node.childNodes.map(nodeText).join("") : "";
}

export function elements(html: string, tags: readonly string[]): ElementSummary[] {
	const found: ElementSummary[] = [];
	const pending: DefaultTreeAdapterTypes.Node[] = [parse(html)];
	while (pending.length > 0) {
		const node = pending.pop();
		if (node === undefined) {
			break;
		}
		if ("tagName" in node && tags.includes(node.tagName)) {
			found.push({
				tag: node.tagName,
				namespace: node.namespaceURI,
				attributes: Object.fromEntries(
					node.attrs.map((attribute) => [
						typeof attribute.prefix === "string" && attribute.prefix.length > 0
							? `${attribute.prefix}:${attribute.name}`
							: attribute.name,
						attribute.value,
					]),
				),
				text: nodeText(node),
			});
		}
		if ("content" in node) {
			pending.push(node.content);
		}
		if ("childNodes" in node) {
			pending.push(...node.childNodes.toReversed());
		}
	}
	return found;
}

export function htmlElement(tag: string, attributes: Readonly<Record<string, string>>, text: string): ElementSummary {
	return { tag, namespace: "http://www.w3.org/1999/xhtml", attributes, text };
}
