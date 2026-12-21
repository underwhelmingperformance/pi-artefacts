import { html } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";

type Element = ReadonlyDeep<DefaultTreeAdapterTypes.Element>;

const textAttributes = new Set([
	"id",
	"class",
	"lang",
	"dir",
	"title",
	"role",
	"hidden",
	"aria-label",
	"aria-labelledby",
	"aria-describedby",
	"aria-description",
	"aria-hidden",
	"aria-level",
]);

const shapes = new Set([
	"svg",
	"title",
	"desc",
	"g",
	"defs",
	"clipPath",
	"linearGradient",
	"radialGradient",
	"stop",
	"rect",
	"circle",
	"ellipse",
	"line",
	"path",
	"polygon",
	"polyline",
	"text",
	"tspan",
]);

const geometry = new Set([
	"viewBox",
	"preserveAspectRatio",
	"x",
	"y",
	"x1",
	"x2",
	"y1",
	"y2",
	"dx",
	"dy",
	"width",
	"height",
	"r",
	"cx",
	"cy",
	"rx",
	"ry",
	"fx",
	"fy",
	"fr",
	"d",
	"points",
	"pathLength",
	"transform",
	"gradientTransform",
	"gradientUnits",
	"spreadMethod",
	"offset",
	"clipPathUnits",
	"textLength",
	"lengthAdjust",
]);

const paint = new Set([
	"display",
	"overflow",
	"shape-rendering",
	"text-rendering",
	"paint-order",
	"stroke-miterlimit",
	"alignment-baseline",
	"baseline-shift",
	"text-decoration",
	"color-interpolation",
	"color",
	"opacity",
	"fill",
	"fill-opacity",
	"fill-rule",
	"stroke",
	"stroke-width",
	"stroke-opacity",
	"stroke-dasharray",
	"stroke-dashoffset",
	"stroke-linecap",
	"stroke-linejoin",
	"clip-path",
	"clip-rule",
	"stop-color",
	"stop-opacity",
	"font-family",
	"font-size",
	"font-weight",
	"font-style",
	"text-anchor",
	"dominant-baseline",
	"letter-spacing",
	"vector-effect",
	"visibility",
]);

const layout = new Set([
	"box-sizing",
	"align-items",
	"align-content",
	"align-self",
	"justify-content",
	"justify-items",
	"justify-self",
	"place-items",
	"place-content",
	"gap",
	"row-gap",
	"column-gap",
	"grid-template-columns",
	"grid-template-rows",
	"grid-column",
	"grid-row",
	"grid-auto-flow",
	"flex",
	"flex-direction",
	"flex-wrap",
	"flex-grow",
	"flex-shrink",
	"flex-basis",
	"order",
	"width",
	"max-width",
	"min-width",
	"height",
	"max-height",
	"min-height",
	"aspect-ratio",
	"background",
	"background-color",
	"border",
	"border-radius",
	"border-color",
	"border-width",
	"border-style",
	"border-collapse",
	"box-shadow",
	"font",
	"line-height",
	"text-align",
	"text-decoration",
	"text-transform",
	"white-space",
	"word-break",
	"overflow-x",
	"overflow-y",
	"overflow-wrap",
	"vertical-align",
	"list-style-type",
	"color-scheme",
]);

const functions = new Set([
	"rgb",
	"rgba",
	"hsl",
	"hsla",
	"linear-gradient",
	"radial-gradient",
	"min",
	"max",
	"clamp",
	"calc",
	"var",
	"repeat",
	"minmax",
]);

function supportedValue(property: string, value: string): boolean {
	if (["fill", "stroke", "clip-path"].includes(property) && /^url\(#[\w-]+\)$/u.test(value)) {
		return true;
	}
	if (!/^[\w\s#.,%()+/-]+$/u.test(value) || value.includes("//")) {
		return false;
	}
	let depth = 0;
	for (const [token] of value.matchAll(/[\w-]+\(?|[()]/gu)) {
		if (token === ")") {
			depth--;
			if (depth < 0) {
				return false;
			}
		}
		if (token.endsWith("(")) {
			if (!functions.has(token.slice(0, -1))) {
				return false;
			}
			depth++;
		}
	}
	return depth === 0;
}

function cssTokens(source: string) {
	// A discarded string or escape can contain rule and declaration delimiters.
	return source.replaceAll(
		/\/\*.*?(?:\*\/|$)|"(?:\\.|[^"\\])*(?:"|\\?$)|'(?:\\.|[^'\\])*(?:'|\\?$)|\\./gsu,
		(token, offset: number) => {
			if (!token.startsWith("/*")) {
				return "?";
			}
			const before = source[offset - 1] ?? " ";
			const after = source[offset + token.length] ?? " ";
			return /[\s{};:,>]/u.test(before + after) ? " " : "/**/";
		},
	);
}

function* splitDeclarations(source: string) {
	const pairs = new Map([
		["(", ")"],
		["[", "]"],
		["{", "}"],
	]);
	const stack: string[] = [];
	let start = 0;
	for (const token of source.matchAll(/[()[\]{};]/gu)) {
		const end = pairs.get(token[0]);
		if (end !== undefined) {
			stack.push(end);
			continue;
		}
		if (token[0] === stack.at(-1)) {
			stack.pop();
			continue;
		}
		if (token[0] === ";" && stack.length === 0) {
			yield source.slice(start, token.index);
			start = token.index + 1;
		}
	}
	yield source.slice(start);
}

// Only the native root can set rem units and propagate backgrounds to the canvas.
// Keep clipping and visibility on the authored subtree so they cannot hide the export notice.
const pageProperties = new Set(["color", "color-scheme", "font", "line-height"]);

// A transparent root without an image propagates the body background to the
// canvas. Clear only pi-body in that case. A gradient fails the colour grammar
// and gives --π-image its initial value, even if the colour changes later.
// The author stylesheet grammar excludes π.
const canvasStyle = [
	"pi-html{font-size:var(--π-root-size)}",
	'@property --π-image{syntax:"<color> | none | image";inherits:false;initial-value:image}',
	'@property --π-alpha{syntax:"<color>";inherits:false;initial-value:color(srgb 0 0 0 / 0)}',
	'@property --π-clear{syntax:"*";inherits:false}',
	"html{container-name:page;--π-image:var(--π-background,none);--π-alpha:rgb(from var(--π-color) 0 0 0)}",
	"@container page style(--π-alpha:color(srgb 0 0 0 / 0)) and (not style(--π-image:image)){pi-body{--π-clear:transparent}}",
].join("");

function declarations(source: string, page: boolean, variables: Set<string>) {
	const retained: string[] = [];
	const pageStyle: string[] = [];
	const canvas: string[] = [];
	const paintStyle: string[] = [];
	let reduced = false;
	for (const declaration of splitDeclarations(source)) {
		if (declaration.trim() === "") {
			continue;
		}
		const separator = declaration.indexOf(":");
		const property = declaration.slice(0, separator).trim();
		const value = declaration.slice(separator + 1).trim();
		const supported =
			layout.has(property) ||
			paint.has(property) ||
			/^(?:--[\w-]+|(?:margin|padding|border)(?:-(?:left|right|top|bottom|block|inline)(?:-start|-end)?)?)$/u.test(
				property,
			);
		const valueWithoutPriority = value.replace(/!\s*important$/iu, "").trimEnd();
		if (separator < 1 || !supported || !supportedValue(property, valueWithoutPriority)) {
			reduced = true;
			continue;
		}
		const entry = `${property}: ${value}`;
		if (page && property.startsWith("--")) {
			variables.add(property);
			canvas.push(entry);
			retained.push(entry);
			pageStyle.push(entry);
			continue;
		}
		if (page && (property === "background" || property === "background-color")) {
			canvas.push(entry);
			pageStyle.push(entry, `--π-color: ${value}`);
			if (property === "background") {
				pageStyle.push(`--π-background: ${value}`);
			}
			const priority = value.slice(valueWithoutPriority.length);
			paintStyle.push(`${property}: var(--π-clear,${valueWithoutPriority})${priority}`);
			continue;
		}
		if (page && (property === "height" || property === "min-height" || property === "max-height")) {
			pageStyle.push(entry, "--π-viewport:100vh");
			retained.push(entry);
			continue;
		}
		if (page && (pageProperties.has(property) || property.startsWith("font-"))) {
			canvas.push(entry);
			if (property === "font" || property === "font-size") {
				canvas.push("--π-root-size:1rem");
			}
			pageStyle.push(entry);
			paintStyle.push(entry);
			continue;
		}
		retained.push(entry);
	}
	return {
		value: retained.join("; "),
		paintStyle: paintStyle.join("; "),
		canvas: canvas.join("; "),
		pageStyle: pageStyle.join("; "),
		reduced,
	};
}

// The preview scrolls to #original-pin. Escape every authored id in the same
// sequence so a second id cannot collide with the escaped value.
export function originalId(id: string): string {
	return /^-*original-pin$/u.test(id) ? `-${id}` : id;
}

function originalPaint(value: string) {
	return value.replaceAll(/url\(#(?<id>-*original-pin)\)/gu, (_, id: string) => `url(#${originalId(id)})`);
}

function scope(selector: string, original: boolean): string | undefined {
	const trimmed = selector.trim().replaceAll(/\/\*\*\/(?=[.#])/gu, "");
	if (!/^(?::root|[\w.#*-])[\w\s.#*>-]*$/iu.test(trimmed)) {
		return undefined;
	}
	const scoped = trimmed
		.replaceAll(/(?<boundary>^|[\s>])html(?=[\s.#>]|$)/giu, "$<boundary>pi-html")
		.replaceAll(/(?<boundary>^|[\s>])body(?=[\s.#>]|$)/giu, "$<boundary>pi-body")
		.replace(/^:root(?=[\s.#>]|$)/iu, ":is(pi-html,:root)");
	if (!original) {
		return scoped;
	}
	// The fragment replaces the target's id. Keep ID specificity when matching its authored value.
	const authored = scoped.replaceAll(
		/#(?<id>[\w-]+)/gu,
		(_, id: string) => `:is(#${originalId(id)},[data-original-id="${originalId(id)}"])`,
	);
	return `${authored}:not(:where([data-original-quote],pi-quote-run))`;
}

const mediaQuery =
	/^@media\s+\((?:(?:max|min)-width:\s*\d+(?:\.\d+)?(?:px|em|rem)|prefers-color-scheme:\s*(?:light|dark))\)$/u;

function rules(
	source: string,
	nested: boolean,
	original: boolean,
	variables: Set<string>,
): { readonly value: string; readonly reduced: boolean } {
	let reduced = false;
	const retained: string[] = [];
	let start = 0;
	let depth = 0;
	for (const token of source.matchAll(/[{}]/gu)) {
		if (token[0] === "{") {
			depth++;
			continue;
		}
		if (depth === 0) {
			reduced = true;
			start = token.index + 1;
			continue;
		}
		depth--;
		if (depth !== 0) {
			continue;
		}
		const rule = source.slice(start, token.index);
		start = token.index + 1;
		const opening = rule.indexOf("{");
		const selectors = rule.slice(0, opening).trim();
		const body = rule.slice(opening + 1);
		if (!nested && mediaQuery.test(selectors)) {
			const inner = rules(body, true, original, variables);
			reduced ||= inner.reduced;
			if (inner.value) {
				retained.push(`${selectors}{${inner.value}}`);
			}
			continue;
		}
		const scoped = selectors.split(",").map((selector) => scope(selector, original));
		if (body.includes("{") || !scoped.every((selector) => selector !== undefined)) {
			reduced = true;
			continue;
		}
		const style = declarations(body, true, variables);
		reduced ||= style.reduced;
		if (style.value) {
			const targets = scoped.map((selector) => `:where(body > article) ${selector}:not(:where(pi-placeholder))`);
			retained.push(`${targets.join(",")}{${style.value}}`);
		}
		for (const [target, value] of [
			[
				(selector: string) => `:where(body > article) ${selector}:not(:where(pi-html,pi-placeholder))`,
				style.paintStyle,
			],
			[
				(selector: string) => `:where(html):has(> :where(body) > :where(article) ${selector}:where(pi-html))`,
				style.pageStyle,
			],
			[(selector: string) => `:where(body):has(> :where(article) ${selector}:where(pi-body))`, style.canvas],
		] as const) {
			if (value) {
				retained.push(`${scoped.map((selector) => target(selector)).join(",")}{${value}}`);
			}
		}
	}
	return { value: retained.join("\n"), reduced: reduced || source.slice(start).trim() !== "" };
}

export class StaticPresentation {
	readonly #variables = new Set<string>();
	readonly #original: boolean;

	constructor(original: boolean) {
		this.#original = original;
	}

	// The native body paints the canvas. Its variables must not leak into the copy of html
	// that lays out the authored content. Authored declarations override this layer.
	rootDefaults(): string {
		if (this.#variables.size === 0) {
			return canvasStyle;
		}
		const defaults = Array.from(this.#variables, (property) => `${property}:initial`);
		return `${canvasStyle}@layer{pi-html{${defaults.join(";")}}}`;
	}

	stylesheet(source: string) {
		const css = cssTokens(source);
		return rules(this.#original ? originalPaint(css) : css, false, this.#original, this.#variables);
	}

	attributes(node: Element) {
		const svg = node.namespaceURI === html.NS.SVG;
		let pageStyle = "";
		const attrs: { name: string; value: string }[] = [];
		let reduced = false;
		for (const { name, value, namespace, prefix } of node.attrs) {
			if (namespace !== undefined) {
				reduced ||= svg && name !== "xmlns" && prefix !== "xmlns";
				continue;
			}
			if (node.tagName === "img" && (name === "width" || name === "height")) {
				if (/^\d+$/u.test(value)) {
					attrs.push({ name, value });
				} else {
					reduced = true;
				}
				continue;
			}
			if (textAttributes.has(name) || (svg && geometry.has(name))) {
				attrs.push({ name, value });
				continue;
			}
			if (name === "style") {
				const style = declarations(
					cssTokens(value),
					node.tagName === "html" || node.tagName === "body",
					this.#variables,
				);
				pageStyle = node.tagName === "body" ? style.canvas : style.pageStyle;
				reduced ||= style.reduced;
				const inline = [style.value, ...(node.tagName === "body" ? [style.paintStyle] : [])].filter(Boolean).join("; ");
				if (inline) {
					attrs.push({ name, value: inline });
				}
				continue;
			}
			if (!svg || name === "version" || name.startsWith("data-")) {
				continue;
			}
			if (paint.has(name) && supportedValue(name, value)) {
				attrs.push({ name, value });
				continue;
			}
			reduced = true;
		}
		if (this.#original) {
			for (const attr of attrs) {
				if (attr.name === "id") {
					attr.value = originalId(attr.value);
				}
				if (["style", "fill", "stroke", "clip-path"].includes(attr.name)) {
					attr.value = originalPaint(attr.value);
				}
			}
		}
		return { attrs, pageStyle, reduced };
	}
}

export function staticShape(node: Element) {
	return node.namespaceURI === html.NS.SVG && shapes.has(node.tagName);
}
