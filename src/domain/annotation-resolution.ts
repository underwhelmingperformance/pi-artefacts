import type { AnnotationResolution, AnnotationSnapshot, Generation, VersionRef } from "../api/types.ts";
import { InputValidationError } from "./input-errors.ts";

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

export interface OriginalPinAnchor {
	readonly kind: "pin";
	readonly stableId: string;
	readonly position: NormalisedElementPosition;
}

export type OriginalAnnotationAnchor = { readonly kind: "document" } | OriginalQuoteAnchor | OriginalPinAnchor;

/**
 * Text nodes are in document order with no inserted separators. Element ranges cover descendant text,
 * start-inclusive/end-exclusive, in UTF-16 code units over that concatenation, as DOM ranges do.
 */
export interface AnnotationDocument {
	readonly ref: VersionRef;
	readonly bindingGeneration?: Generation;
	readonly textNodes: readonly string[];
	readonly elements: readonly { readonly stableId: string; readonly start: number; readonly end: number }[];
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
		} else if (anchor.kind === "pin") {
			const matches = target.elements.filter((element) => element.stableId === anchor.stableId);
			status = matchStatus(matches.length, sameVersion);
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
		const { x: horizontal, y: vertical } = anchor.position;
		if (
			!Number.isFinite(horizontal) ||
			horizontal < 0 ||
			horizontal > 1 ||
			!Number.isFinite(vertical) ||
			vertical < 0 ||
			vertical > 1
		) {
			throw new InputValidationError("Pin coordinates must be finite values between zero and one.");
		}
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
	const text = target.textNodes.join("");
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
