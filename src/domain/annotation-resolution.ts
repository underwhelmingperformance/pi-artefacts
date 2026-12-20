import type { AnnotationResolution, AnnotationSnapshot, Generation, VersionRef } from "../api/types.ts";
import { fixedDataFields, InputValidationError, requireWellFormedText } from "./input-errors.ts";
import { graphemeBoundaries, quoteAt, REVIEW_CONTEXT_LIMIT } from "./review-text.ts";
import type { QuoteRange } from "./review-text.ts";

export interface NormalisedElementPosition {
	readonly x: number;
	readonly y: number;
}

export interface OriginalQuoteAnchor {
	readonly kind: "quote";
	readonly exact: string;
	readonly prefix?: string;
	readonly suffix?: string;
	readonly stableId?: string;
	readonly start: number;
}

export interface ElementPinPoint {
	readonly nodeId: string;
	readonly position: NormalisedElementPosition;
}

export const PIN_CONTEXT_LIMIT = REVIEW_CONTEXT_LIMIT;
export const PIN_ID_LIMIT = 128;

export interface PinFingerprint {
	readonly digest: string;
	readonly unique: boolean;
	readonly text?: string;
}

export interface PinEvidence {
	readonly structure: string;
	readonly scope?: string;
	readonly images?: string;
	readonly authorId?: PinFingerprint;
	readonly context?: PinFingerprint;
}

export type OriginalPinAnchor = ElementPinPoint & PinEvidence & { readonly kind: "pin" };

export type OriginalAnnotationAnchor = { readonly kind: "document" } | OriginalPinAnchor | OriginalQuoteAnchor;
export type SubmittedAnnotationAnchor = OriginalAnnotationAnchor;

export function elementPinPoint(value: unknown): ElementPinPoint {
	const fields = fixedDataFields(value, [["nodeId", "position"]]);
	const nodeId = fields.get("nodeId");
	if (typeof nodeId !== "string" || !/^[a-f0-9]{64}$/u.test(nodeId)) {
		throw new InputValidationError("Invalid rendition node identity.");
	}
	const position = fixedDataFields(fields.get("position"), [["x", "y"]]);
	return { nodeId, position: { x: fraction(position.get("x")), y: fraction(position.get("y")) } };
}

function fraction(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
		throw new InputValidationError("Pin coordinates must be finite values between zero and one.");
	}
	return value === 0 ? 0 : value;
}

export function pinDisplayText(value: unknown, limit: number): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > limit || !value.isWellFormed()) {
		return false;
	}
	for (const character of value) {
		const code = character.codePointAt(0) ?? 0;
		if (code < 32 || (code >= 127 && code <= 159)) {
			return false;
		}
	}
	return true;
}

function pinFingerprint(value: unknown, limit: number): PinFingerprint {
	const base = ["digest", "unique"];
	const fields = fixedDataFields(value, [base, [...base, "text"]]);
	const digest = evidenceDigest(fields.get("digest"));
	const unique = fields.get("unique");
	const text = fields.get("text");
	if (typeof unique !== "boolean" || (fields.has("text") && !pinDisplayText(text, limit))) {
		throw new InputValidationError("Invalid pin evidence.");
	}
	return { digest, unique, ...(typeof text === "string" ? { text } : {}) };
}

const pinShapes = [["kind", "nodeId", "position", "structure"]];
for (const optional of ["authorId", "context", "scope", "images"]) {
	pinShapes.push(...pinShapes.map((shape) => [...shape, optional]));
}

const quoteFields = ["kind", "exact", "start"];
const quoteShapes = [[], ["prefix"], ["suffix"], ["prefix", "suffix"]].flatMap((extra) => [
	[...quoteFields, ...extra],
	[...quoteFields, ...extra, "stableId"],
]);

function quoteText(value: unknown): string {
	const text = requireWellFormedText(value);
	if (text.length === 0) {
		throw new InputValidationError("Quote text must not be empty.");
	}
	return text;
}

function evidenceDigest(value: unknown): string {
	if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) {
		throw new InputValidationError("Invalid pin evidence digest.");
	}
	return value;
}

export function submittedAnnotationAnchor(value: unknown): SubmittedAnnotationAnchor {
	const fields = fixedDataFields(value, [["kind"], ...pinShapes, ...quoteShapes]);
	if (fields.get("kind") === "document" && fields.size === 1) {
		return { kind: "document" };
	}
	if (fields.get("kind") === "quote") {
		const start = fields.get("start");
		if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0) {
			throw new InputValidationError("Expected a non-negative UTF-16 quote offset.");
		}
		const exact = quoteText(fields.get("exact"));
		if (exact.trim() === "" || !Number.isSafeInteger(start + exact.length)) {
			throw new InputValidationError("Expected a non-blank quotation with a safe UTF-16 end offset.");
		}
		return {
			kind: "quote",
			exact,
			start: start === 0 ? 0 : start,
			...(fields.has("prefix") ? { prefix: quoteText(fields.get("prefix")) } : {}),
			...(fields.has("suffix") ? { suffix: quoteText(fields.get("suffix")) } : {}),
			...(fields.has("stableId") ? { stableId: quoteText(fields.get("stableId")) } : {}),
		};
	}
	if (fields.get("kind") !== "pin") {
		throw new InputValidationError("Invalid original review anchor.");
	}
	return {
		kind: "pin",
		structure: evidenceDigest(fields.get("structure")),
		...(fields.has("scope") ? { scope: evidenceDigest(fields.get("scope")) } : {}),
		...(fields.has("images") ? { images: evidenceDigest(fields.get("images")) } : {}),
		...elementPinPoint({ nodeId: fields.get("nodeId"), position: fields.get("position") }),
		...(fields.has("authorId") ? { authorId: pinFingerprint(fields.get("authorId"), PIN_ID_LIMIT) } : {}),
		...(fields.has("context") ? { context: pinFingerprint(fields.get("context"), PIN_CONTEXT_LIMIT) } : {}),
	};
}

/**
 * Offsets count UTF-16 code units in ReviewText, including its paragraph and line breaks.
 * Each element range includes its start and excludes its end.
 */
export interface AnnotationDocument {
	readonly ref: VersionRef;
	readonly bindingGeneration?: Generation;
	readonly text: string;
	readonly elements: readonly {
		readonly stableId?: string;
		readonly nodeId?: string;
		readonly start: number;
		readonly end: number;
	}[];
}

export function resolveAnnotation(
	annotation: AnnotationSnapshot,
	anchor: OriginalAnnotationAnchor,
	target: AnnotationDocument,
): AnnotationResolution {
	if (annotation.kind !== anchor.kind) {
		throw new InputValidationError("Annotation and original anchor kinds must agree.");
	}
	validateAnchor(anchor);
	const sameVersion = annotation.ref.version === target.ref.version;
	let status: AnnotationResolution["status"] = "not-applicable";
	if (annotation.ref.artefactId === target.ref.artefactId) {
		if (anchor.kind === "quote") {
			status = resolveQuote(anchor, target, sameVersion);
		} else if (anchor.kind === "pin" && sameVersion) {
			const matches = target.elements.filter((element) => element.nodeId === anchor.nodeId);
			status = pinStatus(matches.length);
		}
	}
	return {
		annotationId: annotation.id,
		resolvedAgainst: { ...target.ref },
		...(target.bindingGeneration === undefined ? {} : { bindingGeneration: target.bindingGeneration }),
		status,
	};
}

function validateAnchor(anchor: OriginalAnnotationAnchor): void {
	if (anchor.kind === "quote" && anchor.exact.length === 0) {
		throw new InputValidationError("Quote text must not be empty.");
	}
	if (anchor.kind === "pin") {
		submittedAnnotationAnchor(anchor);
	}
}

function pinStatus(count: number): AnnotationResolution["status"] {
	if (count === 0) {
		return "missing";
	}
	if (count > 1) {
		return "ambiguous";
	}
	return "exact";
}

function resolveQuote(
	anchor: OriginalQuoteAnchor,
	target: AnnotationDocument,
	sameVersion: boolean,
): AnnotationResolution["status"] {
	const { start, exact } = anchor;
	if (sameVersion && quoteAt(target.text, { start, end: start + exact.length })?.exact === exact) {
		return "exact";
	}
	const match = matchQuote(anchor, target);
	return match.kind === "unique" ? "relocated" : match.kind;
}

type QuoteTarget = Pick<AnnotationDocument, "text" | "elements">;

class QuoteCandidates {
	readonly count: number;
	readonly #support: Readonly<Uint8Array>;
	readonly #length: number;

	constructor(support: Readonly<Uint8Array>, count: number, length: number) {
		this.#support = support;
		this.count = count;
		this.#length = length;
	}

	at(index: number): QuoteRange | undefined {
		if (!Number.isInteger(index) || index < 0 || index >= this.count) {
			return undefined;
		}
		let current = 0;
		for (let start = 0; start < this.#support.length; start++) {
			if (this.#support[start] === 0) {
				continue;
			}
			if (current === index) {
				return { start, end: start + this.#length };
			}
			current++;
		}
		return undefined;
	}

	has({ start, end }: QuoteRange): boolean {
		return end === start + this.#length && (this.#support[start] ?? 0) > 0;
	}
}

export type QuoteMatch =
	| { readonly kind: "missing" }
	| { readonly kind: "unique"; readonly range: QuoteRange }
	| { readonly kind: "ambiguous"; readonly candidates: QuoteCandidates };

// Knuth-Morris-Pratt avoids rescanning the whole quotation for each overlapping occurrence.
function* occurrences(text: string, pattern: string) {
	if (pattern.length > text.length) {
		return;
	}
	const fallback = new Uint32Array(pattern.length);
	function advance(matched: number, unit: string): number {
		while (matched > 0 && pattern.charAt(matched) !== unit) {
			matched = fallback[matched - 1] ?? 0;
		}
		return pattern.charAt(matched) === unit ? matched + 1 : 0;
	}
	for (let index = 1; index < pattern.length; index++) {
		fallback[index] = advance(fallback[index - 1] ?? 0, pattern.charAt(index));
	}
	let matched = 0;
	for (let index = 0; index < text.length; index++) {
		matched = advance(matched, text.charAt(index));
		if (matched === pattern.length) {
			yield index + 1 - matched;
			matched = fallback[matched - 1] ?? 0;
		}
	}
}

function* elementOffsets(target: QuoteTarget, stableId: string, length: number) {
	const elements = target.elements
		.filter((element) => element.stableId === stableId)
		.toSorted((first, second) => first.start - second.start);
	// Nested elements with the same ID must contribute only once at each offset.
	let offset = 0;
	for (const { start, end } of elements) {
		offset = Math.max(offset, start);
		const last = Math.min(end, target.text.length) - length;
		while (offset <= last) {
			yield offset;
			offset++;
		}
	}
}

export function matchQuote(anchor: OriginalQuoteAnchor, target: AnnotationDocument): QuoteMatch {
	return new QuoteMatcher(target).match(anchor);
}

export class QuoteMatcher {
	readonly #target: QuoteTarget;
	#boundaries: Readonly<Uint8Array> | undefined;

	constructor(target: QuoteTarget) {
		this.#target = target;
	}

	match(anchor: OriginalQuoteAnchor): QuoteMatch {
		validateAnchor(anchor);
		const { text } = this.#target;
		const { exact, prefix, suffix, stableId } = anchor;
		const support = new Uint8Array(text.length);
		let total = 0;
		for (const start of occurrences(text, exact)) {
			this.#boundaries ??= graphemeBoundaries(text);
			if (this.#boundaries[start] === 1 && this.#boundaries[start + exact.length] === 1) {
				support[start] = 1;
				total++;
			}
		}
		if (total === 0) {
			return { kind: "missing" };
		}
		function range(start: number): QuoteRange {
			return { start, end: start + exact.length };
		}
		if (total === 1) {
			return { kind: "unique", range: range(support.indexOf(1)) };
		}

		let required = 1;
		function recordEvidence(offsets: Iterable<number>, shift: number) {
			let found = false;
			for (const offset of offsets) {
				const start = offset + shift;
				const count = support[start];
				if (count !== undefined && count > 0) {
					support[start] = count + 1;
					found = true;
				}
			}
			if (found) {
				required++;
			}
		}
		if (prefix !== undefined) {
			recordEvidence(occurrences(text, prefix), prefix.length);
		}
		if (suffix !== undefined) {
			recordEvidence(occurrences(text, suffix), -exact.length);
		}
		if (stableId !== undefined) {
			recordEvidence(elementOffsets(this.#target, stableId, exact.length), 0);
		}
		const consistent = support.indexOf(required);
		if (consistent !== -1 && support.lastIndexOf(required) === consistent) {
			return { kind: "unique", range: range(consistent) };
		}

		return { kind: "ambiguous", candidates: new QuoteCandidates(support, total, exact.length) };
	}
}
