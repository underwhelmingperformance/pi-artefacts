import type { AnnotationResolution, AnnotationSnapshot, Generation, VersionRef } from "../api/types.ts";
import { elementPinPoint, submittedAnnotationAnchor } from "./annotation-resolution.ts";
import type { ElementPinPoint, OriginalPinAnchor } from "./annotation-resolution.ts";
import { InputValidationError } from "./input-errors.ts";

type PinEvidence = Pick<OriginalPinAnchor, "stableId" | "context">;

interface AnnotationTarget {
	readonly ref: VersionRef;
	readonly bindingGeneration?: Generation;
}

interface PinDocument extends AnnotationTarget {
	readonly pinTargets: ReadonlyMap<string, PinEvidence>;
}

type PinChoice =
	| { readonly kind: "candidate"; readonly nodeId: string }
	| { readonly kind: "manual"; readonly point: ElementPinPoint };

type PinMatch =
	| { readonly kind: "missing" }
	| { readonly kind: "ambiguous"; readonly candidates: readonly ElementPinPoint[] }
	| { readonly kind: "unique"; readonly point: ElementPinPoint };

interface PinPlacement extends Omit<AnnotationResolution, "status"> {
	readonly match:
		| PinMatch
		| { readonly kind: "confirmed"; readonly source: PinChoice["kind"]; readonly point: ElementPinPoint };
}

function resolutionScope(annotationId: AnnotationSnapshot["id"], target: AnnotationTarget) {
	return {
		annotationId,
		resolvedAgainst: { ...target.ref },
		...(target.bindingGeneration === undefined ? {} : { bindingGeneration: target.bindingGeneration }),
	};
}

function matchPin(anchor: OriginalPinAnchor, targets: PinDocument["pinTargets"]): PinMatch {
	const consistent: ElementPinPoint[] = [];
	const candidates: ElementPinPoint[] = [];
	for (const [nodeId, target] of targets) {
		const idMatches = anchor.stableId !== undefined && anchor.stableId === target.stableId;
		const contextMatches = anchor.context !== undefined && anchor.context === target.context;
		if (!idMatches && !contextMatches) {
			continue;
		}
		const point = elementPinPoint({ nodeId, position: anchor.position });
		candidates.push(point);
		if ((idMatches || anchor.stableId === undefined) && (contextMatches || anchor.context === undefined)) {
			consistent.push(point);
		}
	}
	const [point] = consistent;
	if (point && consistent.length === 1) {
		return { kind: "unique", point };
	}
	if (candidates.length === 0) {
		return { kind: "missing" };
	}
	return { kind: "ambiguous", candidates: point ? consistent : candidates };
}

export function placePin(annotation: AnnotationSnapshot, anchor: OriginalPinAnchor, target: PinDocument): PinPlacement {
	if (
		annotation.kind !== "pin" ||
		annotation.ref.artefactId !== target.ref.artefactId ||
		target.ref.version <= annotation.ref.version
	) {
		throw new InputValidationError("A pin placement requires a later version of the same artefact.");
	}
	submittedAnnotationAnchor(anchor);
	return { ...resolutionScope(annotation.id, target), match: matchPin(anchor, target.pinTargets) };
}

export function confirmPinPlacement(placement: PinPlacement, target: PinDocument, choice: PinChoice): PinPlacement {
	const { resolvedAgainst, bindingGeneration, match } = placement;
	if (
		target.ref.artefactId !== resolvedAgainst.artefactId ||
		target.ref.version !== resolvedAgainst.version ||
		target.bindingGeneration !== bindingGeneration
	) {
		throw new InputValidationError("The version or binding has changed since the pin was placed.");
	}
	const candidates = match.kind === "ambiguous" ? match.candidates : [];
	const point = choice.kind === "manual" ? choice.point : candidates.find(({ nodeId }) => nodeId === choice.nodeId);
	if (!point || !target.pinTargets.has(point.nodeId)) {
		throw new InputValidationError("Choose an available pin target in this version.");
	}
	return {
		...resolutionScope(placement.annotationId, target),
		match: { kind: "confirmed", source: choice.kind, point: elementPinPoint(point) },
	};
}
