import type { AnnotationResolution, AnnotationSnapshot, Generation, VersionRef } from "../api/types.ts";
import { fixedDataFields, InputValidationError, requireWellFormedText } from "./input-errors.ts";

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

export const PIN_CONTEXT_LIMIT = 160;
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
			status = matchStatus(matches.length, true);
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

function matchStatus(count: number, originalPosition: boolean): AnnotationResolution["status"] {
	if (count === 0) {
		return "missing";
	}
	if (count > 1) {
		return "ambiguous";
	}
	return originalPosition ? "exact" : "relocated";
}

function resolveQuote(
	anchor: OriginalQuoteAnchor,
	target: AnnotationDocument,
	sameVersion: boolean,
): AnnotationResolution["status"] {
	const { text } = target;
	const candidates: number[] = [];
	let start = text.indexOf(anchor.exact);
	while (start !== -1) {
		candidates.push(start);
		start = text.indexOf(anchor.exact, start + 1);
	}
	// An offset identifies an occurrence only within the original immutable version, not after edits.
	if (sameVersion && candidates.includes(anchor.start)) {
		return "exact";
	}
	if (candidates.length < 2) {
		return matchStatus(candidates.length, false);
	}
	const evidence: readonly (readonly number[])[] = [
		candidates.filter((offset) => anchor.prefix !== undefined && text.endsWith(anchor.prefix, offset)),
		candidates.filter(
			(offset) => anchor.suffix !== undefined && text.startsWith(anchor.suffix, offset + anchor.exact.length),
		),
		candidates.filter(
			(offset) =>
				anchor.stableId !== undefined &&
				target.elements.some(
					(element) =>
						element.stableId === anchor.stableId &&
						element.start <= offset &&
						element.end >= offset + anchor.exact.length,
				),
		),
	];
	// Lost evidence cannot distinguish duplicates; surviving evidence must agree.
	const survivingEvidence = evidence.filter((matches) => matches.length > 0).map((matches) => new Set(matches));
	const distinguished = candidates.filter((offset) => survivingEvidence.every((matches) => matches.has(offset)));
	return distinguished.length === 1 ? "relocated" : "ambiguous";
}
