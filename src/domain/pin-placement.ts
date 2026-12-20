import type { AnnotationResolution, AnnotationSnapshot, Generation, VersionRef } from "../api/types.ts";
import { elementPinPoint, submittedAnnotationAnchor } from "./annotation-resolution.ts";
import type {
	ElementPinPoint,
	NormalisedElementPosition,
	OriginalPinAnchor,
	PinEvidence,
} from "./annotation-resolution.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";

interface AnnotationTarget {
	readonly ref: VersionRef;
	readonly bindingGeneration?: Generation;
}

export type PinTargets = ReadonlyMap<string, PinEvidence>;

export interface PinDocument extends AnnotationTarget {
	readonly pinTargets: PinTargets;
}

export type PinChoice =
	| { readonly kind: "candidate"; readonly nodeId: string }
	| { readonly kind: "manual"; readonly point: ElementPinPoint };

type PinMatch =
	| { readonly kind: "missing" }
	| { readonly kind: "ambiguous"; readonly candidates: readonly string[]; readonly position: NormalisedElementPosition }
	| { readonly kind: "unique"; readonly point: ElementPinPoint };

export interface PinPlacement extends Omit<AnnotationResolution, "status"> {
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

function matchPin(anchor: OriginalPinAnchor, targets: PinTargets): PinMatch {
	const consistent: string[] = [];
	const candidates: string[] = [];
	for (const [nodeId, target] of targets) {
		const idMatches = anchor.authorId !== undefined && anchor.authorId.digest === target.authorId?.digest;
		const contextMatches = anchor.context !== undefined && anchor.context.digest === target.context?.digest;
		if (!idMatches && !contextMatches) {
			continue;
		}
		candidates.push(nodeId);
		if (
			anchor.structure !== target.structure ||
			anchor.authorId?.digest !== target.authorId?.digest ||
			(anchor.context !== undefined && !contextMatches) ||
			(anchor.images !== undefined && target.images !== undefined && anchor.images !== target.images)
		) {
			continue;
		}
		const uniqueText = contextMatches && anchor.context.unique && target.context.unique;
		const sameScope = anchor.scope === target.scope;
		if (anchor.authorId?.unique === true) {
			if (target.authorId?.unique === true && (sameScope || uniqueText)) {
				consistent.push(nodeId);
			}
			continue;
		}
		if (uniqueText && sameScope) {
			consistent.push(nodeId);
		}
	}
	const [nodeId] = consistent;
	if (nodeId !== undefined && consistent.length === 1) {
		return { kind: "unique", point: elementPinPoint({ nodeId, position: anchor.position }) };
	}
	if (candidates.length === 0) {
		return { kind: "missing" };
	}
	return {
		kind: "ambiguous",
		candidates: consistent.length > 0 ? consistent : candidates,
		position: { ...anchor.position },
	};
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

export function pinChoice(value: unknown): PinChoice {
	return validateInput(() => {
		const fields = fixedDataFields(value, [
			["kind", "nodeId"],
			["kind", "point"],
		]);
		const kind = fields.get("kind");
		const nodeId = fields.get("nodeId");
		if (kind === "candidate" && typeof nodeId === "string" && /^[a-f0-9]{64}$/u.test(nodeId)) {
			return { kind, nodeId };
		}
		if (kind === "manual") {
			return { kind, point: elementPinPoint(fields.get("point")) };
		}
		throw new InputValidationError("Choose a suggested element or a point in the preview.");
	});
}

function chosenPoint(match: PinPlacement["match"], choice: PinChoice): ElementPinPoint | undefined {
	if (choice.kind === "manual") {
		return choice.point;
	}
	if (match.kind === "ambiguous" && match.candidates.includes(choice.nodeId)) {
		return { nodeId: choice.nodeId, position: match.position };
	}
	return undefined;
}

export function confirmPinPlacement(
	placement: PinPlacement,
	target: PinDocument,
	choice: PinChoice,
): PinPlacement & { readonly match: Extract<PinPlacement["match"], { kind: "confirmed" }> } {
	const { resolvedAgainst, bindingGeneration, match } = placement;
	if (
		target.ref.artefactId !== resolvedAgainst.artefactId ||
		target.ref.version !== resolvedAgainst.version ||
		target.bindingGeneration !== bindingGeneration
	) {
		throw new InputValidationError("The version or binding has changed since the pin was placed.");
	}
	const point = chosenPoint(match, choice);
	if (point === undefined || !target.pinTargets.has(point.nodeId)) {
		throw new InputValidationError("Choose an available pin target in this version.");
	}
	return {
		...resolutionScope(placement.annotationId, target),
		match: { kind: "confirmed", source: choice.kind, point: elementPinPoint(point) },
	};
}
