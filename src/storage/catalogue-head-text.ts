import { Buffer } from "node:buffer";

import { defaultTreeAdapter, html, parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";

import type { ReadSnapshot } from "../api/types.ts";
import { errorCause } from "./errors.ts";
import { publicationListingDigest } from "./publication-pages.ts";

export const HEAD_TEXT_POLICY = "static-body:v1";
export const HEAD_TEXT_SOURCE_BYTES = 262_144;
const TREE_NODES = 10_000;
const TREE_DEPTH = 128;
const TEXT_BYTES = 262_144;

export class HeadTextLimitError extends Error {
	override readonly name = "HeadTextLimitError";
	constructor() {
		super("Catalogue text search exceeds its bounded work capacity; narrow the origin scope or use an empty query.");
	}
}

export class HeadTextEvidenceError extends Error {
	override readonly name = "HeadTextEvidenceError";
	constructor(cause: Readonly<Error>) {
		super("Catalogue head text is unavailable", { cause });
	}
}

export function normaliseCatalogueText(text: string): string {
	return text.toLowerCase().replaceAll(/\s+/gu, " ").trim();
}

export function matchingPassage(text: string, match: number, length: number): string {
	const context = 60;
	let start = 0;
	let end = 0;
	let offset = 0;
	// Lowercasing can expand a character. Search offsets are in the folded text.
	for (const character of text) {
		offset += character.toLowerCase().length;
		end += character.length;
		if (offset <= match - context) {
			start = end;
		}
		if (offset >= match + length + context) {
			break;
		}
	}
	return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

/** Static authored text only: CSS and accessibility attributes do not determine visibility here. */
export function extractCatalogueHeadText(data: Readonly<Uint8Array>): string {
	if (data.byteLength > HEAD_TEXT_SOURCE_BYTES) {
		throw new HeadTextLimitError();
	}
	let source = "";
	try {
		source = new TextDecoder("utf-8", { fatal: true }).decode(data);
	} catch (error) {
		throw new HeadTextEvidenceError(errorCause(error));
	}
	let allocated = 0;
	const allocate = (): void => {
		allocated += 1;
		if (allocated > TREE_NODES) {
			throw new HeadTextLimitError();
		}
	};
	const document = parse(source, {
		treeAdapter: {
			...defaultTreeAdapter,
			createDocument: () => {
				allocate();
				return defaultTreeAdapter.createDocument();
			},
			createDocumentFragment: () => {
				allocate();
				return defaultTreeAdapter.createDocumentFragment();
			},
			setDocumentType: (...args) => {
				allocate();
				defaultTreeAdapter.setDocumentType(...args);
			},
			createElement: (...args) => {
				allocate();
				return defaultTreeAdapter.createElement(...args);
			},
			insertText: (parent, text) => {
				allocate();
				defaultTreeAdapter.insertText(parent, text);
			},
			insertTextBefore: (parent, text, reference) => {
				allocate();
				defaultTreeAdapter.insertTextBefore(parent, text, reference);
			},
			createCommentNode: (text) => {
				allocate();
				return defaultTreeAdapter.createCommentNode(text);
			},
		},
	});
	const pending: {
		node: DefaultTreeAdapterTypes.Node;
		depth: number;
		visibility: "outside-body" | "visible" | "excluded";
	}[] = [{ node: document, depth: 0, visibility: "outside-body" }];
	const pieces: string[] = [];
	let bytes = 0;
	while (pending.length > 0) {
		const entry = pending.pop();
		if (!entry) {
			break;
		}
		const { node, depth } = entry;
		if (depth > TREE_DEPTH) {
			throw new HeadTextLimitError();
		}
		let { visibility } = entry;
		if (visibility !== "excluded" && defaultTreeAdapter.isElementNode(node)) {
			if (
				["head", "script", "style", "template", "noscript"].includes(node.tagName) ||
				(node.tagName === "textarea" && node.namespaceURI === html.NS.HTML) ||
				node.attrs.some((attribute) => attribute.name === "hidden")
			) {
				visibility = "excluded";
			} else if (node.tagName === "body" && node.namespaceURI === html.NS.HTML) {
				visibility = "visible";
			}
		}
		if (defaultTreeAdapter.isTextNode(node) && visibility === "visible") {
			bytes += Buffer.byteLength(node.value) + (pieces.length > 0 ? 1 : 0);
			if (bytes > TEXT_BYTES) {
				throw new HeadTextLimitError();
			}
			pieces.push(node.value);
		}
		if ("content" in node) {
			pending.push({ node: node.content, depth: depth + 1, visibility: "excluded" });
		}
		if ("childNodes" in node) {
			for (const child of node.childNodes.toReversed()) {
				pending.push({ node: child, depth: depth + 1, visibility });
			}
		}
	}
	const text = pieces.join(" ").replaceAll(/\s+/gu, " ").trim();
	if (Buffer.byteLength(text.toLowerCase()) > TEXT_BYTES) {
		throw new HeadTextLimitError();
	}
	return text;
}

/** Derived LRU only. Every lookup requires a fresh successful checked published read. */
export class CatalogueHeadText {
	readonly #entries = new Map<string, string>();
	readonly #maximumEntries: number;
	readonly #maximumBytes: number;
	readonly #extract: (data: Readonly<Uint8Array>) => string;
	#bytes = 0;

	constructor(maximumEntries = 64, maximumBytes = 2_097_152, extract = extractCatalogueHeadText) {
		this.#maximumEntries = maximumEntries;
		this.#maximumBytes = maximumBytes;
		this.#extract = extract;
	}

	text(storageId: string, snapshot: ReadonlyDeep<ReadSnapshot>): string {
		const key = publicationListingDigest({ storageId, policy: HEAD_TEXT_POLICY, version: snapshot.version });
		const file = snapshot.files.find((entry) => entry.info.path === "index.html");
		if (!file) {
			throw new HeadTextEvidenceError(new Error("Missing checked index.html"));
		}
		if (snapshot.truncated) {
			throw new HeadTextLimitError();
		}
		const cached = this.#entries.get(key);
		if (cached !== undefined) {
			this.#entries.delete(key);
			this.#entries.set(key, cached);
			return cached;
		}
		const text = this.#extract(file.data);
		const bytes = Buffer.byteLength(text) + Buffer.byteLength(key);
		if (bytes > this.#maximumBytes || this.#maximumEntries < 1) {
			return text;
		}
		while (this.#entries.size >= this.#maximumEntries || this.#bytes + bytes > this.#maximumBytes) {
			const oldest = this.#entries.entries().next().value;
			if (!oldest) {
				break;
			}
			this.#entries.delete(oldest[0]);
			this.#bytes -= Buffer.byteLength(oldest[0]) + Buffer.byteLength(oldest[1]);
		}
		this.#entries.set(key, text);
		this.#bytes += bytes;
		return text;
	}
}
