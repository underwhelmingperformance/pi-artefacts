import { InputValidationError } from "../domain/input-errors.ts";

export const OFFLINE_LIBRARY_ENTRYPOINTS = Object.freeze({
	mermaid: "mermaid/mermaid.min.js",
	chartjs: "chartjs/chart.min.js",
	d3: "d3/d3.min.js",
	highlight: "highlight/highlight.min.js",
	highlightLightCss: "highlight/github.min.css",
	highlightDarkCss: "highlight/github-dark.min.css",
	katex: "katex/katex.min.js",
	katexCss: "katex/katex.min.css",
});

export type OfflineLibraryEntrypoints = typeof OFFLINE_LIBRARY_ENTRYPOINTS;

export function localMathsFonts(css: string): readonly string[] {
	const paths = [...css.matchAll(/url\((?<path>[^)]+)\)/gu)].map((match) => match.groups?.["path"]);
	if (
		paths.length === 0 ||
		paths.some((path) => !/^fonts\/KaTeX_[A-Za-z0-9]+-[A-Za-z]+\.(?:woff2?|ttf)$/u.test(path ?? ""))
	) {
		throw new InputValidationError("KaTeX CSS must reference only packaged local fonts.");
	}
	return [...new Set(paths.map((path) => `katex/${path}`))].toSorted();
}
