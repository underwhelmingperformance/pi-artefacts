import assert from "node:assert/strict";

import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";

import { renderDocument } from "../../src/render/document.ts";
import { RenderError } from "../../src/render/types.ts";

const source = new TextEncoder().encode(`<!doctype html><title>Offline</title><h1>Offline</h1>
<link data-artefact-library="katexCss"><script data-artefact-library="mermaid"></script>
<link data-artefact-library="highlightLightCss"><link data-artefact-library="highlightDarkCss">
<math><msup><mi>x</mi><mn>2</mn></msup></math><pre data-artefact-mermaid>graph TD; A--&gt;B</pre>`);
const original = new Uint8Array(source);
const result = await renderDocument({
	format: "html",
	title: "Offline",
	source,
	resources: {
		katexCss: "/local/katex.css",
		mermaid: "/local/mermaid.js",
		highlightLightCss: "/local/light.css",
		highlightDarkCss: "/local/dark.css",
	},
});
assert.deepEqual(source, original);
assert.deepEqual(result, {
	html: `<!doctype html><title>Offline</title><h1>Offline</h1>
<link data-artefact-library="katexCss" href="/local/katex.css" rel="stylesheet"><script data-artefact-library="mermaid" src="/local/mermaid.js"></script>
<link data-artefact-library="highlightLightCss" href="/local/light.css" rel="stylesheet"><link data-artefact-library="highlightDarkCss" href="/local/dark.css" rel="stylesheet">
<math><msup><mi>x</mi><mn>2</mn></msup></math><pre data-artefact-mermaid>graph TD; A--&gt;B</pre>`,
	requiredResources: [
		{ name: "katexCss", url: "/local/katex.css", kind: "stylesheet" },
		{ name: "mermaid", url: "/local/mermaid.js", kind: "script" },
		{ name: "highlightLightCss", url: "/local/light.css", kind: "stylesheet" },
		{ name: "highlightDarkCss", url: "/local/dark.css", kind: "stylesheet" },
	],
	diagnostics: [],
	omittedDiagnostics: 0,
});
const pending: DefaultTreeAdapterTypes.Node[] = [parse(result.html)];
const headings: string[] = [];
let maths = false;
let mermaid = false;
while (pending.length > 0) {
	const node = pending.pop();
	if (node === undefined) {
		break;
	}
	if ("tagName" in node) {
		if (node.tagName === "h1") {
			for (const child of node.childNodes) {
				if ("value" in child) {
					headings.push(child.value);
				}
			}
		}
		maths ||= node.tagName === "math";
		mermaid ||= node.tagName === "pre" && node.attrs.some((attribute) => attribute.name === "data-artefact-mermaid");
	}
	if ("childNodes" in node) {
		pending.push(...node.childNodes.toReversed());
	}
}
await assert.rejects(
	renderDocument({ format: "markdown", title: "", source, resources: {} }),
	new RenderError("invalid-input", "Invalid document render input"),
);
const explicit = await renderDocument({
	format: "html",
	title: "",
	source: '<!doctype html><script data-artefact-library="d3"></script>',
	resources: { d3: "/local/d3.js" },
});
assert.deepEqual(explicit.requiredResources, [{ name: "d3", kind: "script", url: "/local/d3.js" }]);
console.log(
	JSON.stringify({
		headings,
		resources: result.requiredResources.map((resource) => resource.name),
		maths,
		mermaid,
		explicitHtml: true,
	}),
);
