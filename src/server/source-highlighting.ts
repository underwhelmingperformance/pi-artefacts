export interface HighlightLimits {
	readonly scanUnits: number;
	readonly spans: number;
	readonly expansionUnits: number;
}

interface HighlightPolicy {
	readonly file: HighlightLimits;
	readonly publication: HighlightLimits;
}

type PlainReason = "unsupported" | "scan-limit" | "span-limit" | "expansion-limit";
export type HighlightResult = (
	| { readonly kind: "highlighted" }
	| { readonly kind: "plain"; readonly reason: PlainReason }
) & { readonly html: string; readonly usage: HighlightLimits };

export interface SourceHighlighter {
	readonly render: (source: string, mediaType: string) => HighlightResult;
}

const defaultPolicy: HighlightPolicy = {
	file: { scanUnits: 64 * 1024, spans: 2048, expansionUnits: 64 * 1024 },
	publication: { scanUnits: 256 * 1024, spans: 8192, expansionUnits: 256 * 1024 },
};

const escapes: Readonly<Record<string, string>> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
	"\r": "&#13;",
};

/** Encode CR too: HTML parsing otherwise normalises CRLF and lone CR to LF. */
export function escapeSource(source: string): string {
	const chunks: string[] = [];
	let cursor = 0;
	while (cursor < source.length) {
		let end = Math.min(cursor + 4096, source.length);
		const last = source.codePointAt(end - 1) ?? 0;
		if (end < source.length && last > 65_535) {
			end--;
		}
		const parts: string[] = [];
		let previous = cursor;
		for (let index = cursor; index < end; index++) {
			const escaped = escapes[source[index] ?? ""];
			if (escaped !== undefined) {
				parts.push(source.slice(previous, index), escaped);
				previous = index + 1;
			}
		}
		parts.push(source.slice(previous, end));
		chunks.push(parts.join(""));
		cursor = end;
	}
	return chunks.join("");
}

type Language = "markup" | "css" | "javascript" | "json";
type Token = "tag" | "comment" | "string" | "keyword" | "number" | "punctuation";
interface Span {
	readonly start: number;
	readonly end: number;
	readonly token: Token;
}

function languageFor(mediaType: string): Language | undefined {
	switch (mediaType) {
		case "text/html":
		case "image/svg+xml": {
			return "markup";
		}
		case "text/css": {
			return "css";
		}
		case "text/javascript": {
			return "javascript";
		}
		case "application/json": {
			return "json";
		}
		default: {
			return undefined;
		}
	}
}

const keywords = new Set([
	"const",
	"let",
	"var",
	"function",
	"return",
	"if",
	"else",
	"for",
	"while",
	"class",
	"new",
	"import",
	"export",
	"from",
	"async",
	"await",
	"throw",
	"try",
	"catch",
	"true",
	"false",
	"null",
	"undefined",
]);
const jsonKeywords = new Set(["true", "false", "null"]);

function identifier(character: string): boolean {
	return (
		(character >= "A" && character <= "Z") ||
		(character >= "a" && character <= "z") ||
		digit(character) ||
		character === "_" ||
		character === "$"
	);
}

function digit(character: string): boolean {
	return character >= "0" && character <= "9";
}

function quotedEnd(source: string, start: number, backslashEscapes: boolean): number {
	const quote = source[start];
	let cursor = start + 1;
	while (cursor < source.length) {
		const character = source[cursor++];
		if (backslashEscapes && character === "\\" && cursor < source.length) {
			cursor++;
		} else if (character === quote) {
			break;
		}
	}
	return cursor;
}

function terminatedEnd(source: string, start: number, terminator: string): number {
	let cursor = start;
	while (cursor < source.length && !source.startsWith(terminator, cursor)) {
		cursor++;
	}
	return Math.min(source.length, cursor + terminator.length);
}

function nextSpan(source: string, start: number, language: Language): Span {
	const character = source[start] ?? "";
	if (language === "markup") {
		if (source.startsWith("<!--", start)) {
			return { start, end: terminatedEnd(source, start + 4, "-->"), token: "comment" };
		}
		let cursor = start + 1;
		while (cursor < source.length) {
			const current = source[cursor];
			if (current === '"' || current === "'") {
				cursor = quotedEnd(source, cursor, false);
			} else if (current === ">") {
				cursor++;
				break;
			} else {
				cursor++;
			}
		}
		return { start, end: cursor, token: "tag" };
	}
	if (language !== "json" && source.startsWith("/*", start)) {
		return { start, end: terminatedEnd(source, start + 2, "*/"), token: "comment" };
	}
	if (language === "javascript" && source.startsWith("//", start)) {
		let cursor = start + 2;
		while (cursor < source.length && source[cursor] !== "\r" && source[cursor] !== "\n") {
			cursor++;
		}
		return { start, end: cursor, token: "comment" };
	}
	if (character === '"' || (language !== "json" && (character === "'" || character === "`"))) {
		return { start, end: quotedEnd(source, start, true), token: "string" };
	}
	if (digit(character)) {
		let cursor = start + 1;
		while (cursor < source.length && "0123456789.eE+-".includes(source[cursor] ?? "")) {
			cursor++;
		}
		return { start, end: cursor, token: "number" };
	}
	return { start, end: start + 1, token: "punctuation" };
}

function tokenStart(source: string, cursor: number, language: Language): boolean {
	const character = source[cursor] ?? "";
	if (language === "markup") {
		return character === "<";
	}
	return (
		character === '"' ||
		digit(character) ||
		"{}[]:;,".includes(character) ||
		(language !== "json" && (character === "'" || character === "`" || source.startsWith("/*", cursor))) ||
		(language === "javascript" && source.startsWith("//", cursor))
	);
}

/** Charge abandoned work to the publication limits. Otherwise each fallback could repeat that work on another file. */
export function createSourceHighlighter(policy: HighlightPolicy = defaultPolicy): SourceHighlighter {
	for (const budget of [policy.file, policy.publication]) {
		for (const value of Object.values(budget)) {
			if (!Number.isSafeInteger(value) || value < 0) {
				throw new RangeError("Highlight allowances must be non-negative safe integers.");
			}
		}
	}
	const file = { ...policy.file };
	const remaining = { ...policy.publication };
	return {
		render(source, mediaType) {
			const usage = { scanUnits: 0, spans: 0, expansionUnits: 0 };
			function plain(reason: PlainReason): HighlightResult {
				return { kind: "plain", reason, html: escapeSource(source), usage };
			}
			const language = languageFor(mediaType);
			if (language === undefined) {
				return plain("unsupported");
			}
			if (source.length > file.scanUnits || source.length > remaining.scanUnits) {
				return plain("scan-limit");
			}
			usage.scanUnits = source.length;
			remaining.scanUnits -= source.length;
			const spans: Span[] = [];
			let cursor = 0;
			while (cursor < source.length) {
				const start = cursor;
				let token: Token = "keyword";
				if (language !== "markup" && identifier(source[cursor] ?? "") && !digit(source[cursor] ?? "")) {
					cursor++;
					while (cursor < source.length && identifier(source[cursor] ?? "")) {
						cursor++;
					}
					const vocabulary = language === "javascript" ? keywords : jsonKeywords;
					if (language === "css" || cursor - start > 9 || !vocabulary.has(source.slice(start, cursor))) {
						continue;
					}
				} else if (tokenStart(source, cursor, language)) {
					const span = nextSpan(source, cursor, language);
					cursor = span.end;
					({ token } = span);
				} else {
					cursor++;
					continue;
				}
				const expansion = `<span class="syntax-${token}"></span>`.length;
				if (usage.spans === file.spans || remaining.spans === 0) {
					return plain("span-limit");
				}
				if (expansion > file.expansionUnits - usage.expansionUnits || expansion > remaining.expansionUnits) {
					return plain("expansion-limit");
				}
				usage.spans++;
				remaining.spans--;
				usage.expansionUnits += expansion;
				remaining.expansionUnits -= expansion;
				spans.push({ start, end: cursor, token });
			}
			const chunks: string[] = [];
			let previous = 0;
			for (const span of spans) {
				chunks.push(
					escapeSource(source.slice(previous, span.start)),
					`<span class="syntax-${span.token}">${escapeSource(source.slice(span.start, span.end))}</span>`,
				);
				previous = span.end;
			}
			chunks.push(escapeSource(source.slice(previous)));
			return { kind: "highlighted", html: chunks.join(""), usage };
		},
	};
}

export const sourceStylesheet = `:root{color-scheme:light dark;--source-bg:#fff;--source-fg:#202124;--source-tag:#174ea6;--source-comment:#526353;--source-string:#146335;--source-keyword:#7627a3;--source-number:#963b00;--source-punctuation:#555}body{background:var(--source-bg);color:var(--source-fg)}pre{tab-size:4}code{font-family:ui-monospace,monospace}.syntax-tag{color:var(--source-tag)}.syntax-comment{color:var(--source-comment)}.syntax-string{color:var(--source-string)}.syntax-keyword{color:var(--source-keyword)}.syntax-number{color:var(--source-number)}.syntax-punctuation{color:var(--source-punctuation)}@media(prefers-color-scheme:dark){:root{--source-bg:#17191c;--source-fg:#e8eaed;--source-tag:#8ab4f8;--source-comment:#a8b8a2;--source-string:#81c995;--source-keyword:#d7aefb;--source-number:#f6aea9;--source-punctuation:#bdc1c6}}`;
