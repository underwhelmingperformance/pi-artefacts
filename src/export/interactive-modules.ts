import { Buffer } from "node:buffer";

import { parse } from "es-module-lexer/js";

import type { RenderedPublication } from "../render/publication.ts";
import { RenderError } from "../render/types.ts";

function imports(source: string) {
	try {
		return parse(source)[0];
	} catch (error) {
		throw new RenderError("transform", "Could not parse module imports for interactive HTML.", { cause: error });
	}
}

function moduleSource(bytes: Readonly<Uint8Array>): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch (error) {
		throw new RenderError("invalid-utf8", "An imported module is not valid UTF-8.", { cause: error });
	}
}

export function publicationPath(url: Readonly<URL>, base: string): string {
	const path = url.href.slice(base.length).split("#", 1)[0]!;
	if (!url.href.startsWith(base) || path.includes("?")) {
		throw new RenderError("missing-resource", "Interactive HTML requires local assets from the published version.");
	}
	return path;
}

export class InteractiveModules {
	readonly #base: string;
	readonly #ids = new Map<string, string>();

	constructor(base: string) {
		this.#base = base;
	}

	#register(url: Readonly<URL>): string {
		let id = this.#ids.get(url.href);
		if (id === undefined) {
			id = `pi-module-${this.#ids.size}`;
			this.#ids.set(url.href, id);
		}
		return id;
	}

	entry(url: Readonly<URL>): string {
		return `data:text/javascript,import%20%22${this.#register(url)}%22`;
	}

	rewrite(source: string, parent: Readonly<URL>): string {
		const parts: string[] = [];
		let offset = 0;
		for (const specifier of imports(source)) {
			if (specifier.d !== -1) {
				continue;
			}
			const path = specifier.n;
			const url = path !== undefined && /^\.{1,2}\//u.test(path) ? URL.parse(path, parent.href) : undefined;
			if (!url || !publicationPath(url, this.#base).startsWith("files/")) {
				throw new RenderError(
					"missing-resource",
					"Static imports must use relative paths to published JavaScript files.",
				);
			}
			parts.push(source.slice(offset, specifier.s), this.#register(url));
			offset = specifier.e;
		}
		parts.push(source.slice(offset));
		return parts.join("");
	}

	importMap(lookup: RenderedPublication["lookup"], checkSize: (bytes: number) => void): string {
		if (this.#ids.size === 0) {
			return "";
		}

		const entries: string[] = [];
		let bytes = 0;
		// Map iteration visits newly registered dependencies. Register each URL before parsing it so cycles terminate.
		for (const [href, id] of this.#ids) {
			const url = new URL(href);
			const file = lookup(publicationPath(url, this.#base));
			if (file?.mediaType !== "text/javascript") {
				throw new RenderError("missing-resource", "An imported module is missing or is not a JavaScript file.");
			}
			const data = Buffer.from(this.rewrite(moduleSource(file.data), url)).toString("base64");
			// Browsers cache modules by URL. Distinct files with identical contents still need distinct URLs.
			const entry = `"${id}":"data:text/javascript;base64,${data}#${id}"`;
			bytes += entry.length;
			checkSize(bytes);
			entries.push(entry);
		}
		return `<script type="importmap">{"imports":{${entries.join(",")}}}</script>`;
	}
}
