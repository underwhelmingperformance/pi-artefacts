import { isDeepStrictEqual } from "node:util";

import type { VersionRef } from "../api/types.ts";
import { elementPinPoint } from "./annotation-resolution.ts";
import type { SubmittedAnnotationAnchor } from "./annotation-resolution.ts";
import { fixedDataFields, InputValidationError } from "./input-errors.ts";
import type { PinPlacement } from "./pin-placement.ts";
import { ReviewConflictError } from "./review-journal.ts";
import { quoteRange } from "./review-text.ts";
import type { QuoteRange } from "./review-text.ts";

export interface SavedPlacement {
	readonly revision: number;
	readonly match:
		| Extract<PinPlacement["match"], { kind: "confirmed" }>
		| { readonly kind: "quote"; readonly source: "candidate" | "manual"; readonly range: QuoteRange };
}

export interface PlacementChange {
	readonly sourceScope: string;
	readonly targetScope: string;
	readonly commitId: string;
	readonly target: VersionRef;
	readonly expectedRevision: number;
	readonly match: SavedPlacement["match"];
}

export function decodePlacement(revision: unknown, match: unknown): SavedPlacement {
	const fields = fixedDataFields(match, [
		["kind", "source", "point"],
		["kind", "source", "range"],
	]);
	const kind = fields.get("kind");
	const source = fields.get("source");
	if (
		typeof revision !== "number" ||
		!Number.isSafeInteger(revision) ||
		revision < 1 ||
		(source !== "manual" && source !== "candidate")
	) {
		throw new InputValidationError("Invalid confirmed placement");
	}
	if (kind === "confirmed") {
		return { revision, match: { kind, source, point: elementPinPoint(fields.get("point")) } };
	}
	if (kind === "quote") {
		return { revision, match: { kind, source, range: quoteRange(fields.get("range")) } };
	}
	throw new InputValidationError("Expected a confirmed pin or quote placement.");
}

interface OriginalPlacement {
	readonly ref: VersionRef;
	readonly anchor: SubmittedAnnotationAnchor["kind"];
}

export function preparePlacement(
	original: OriginalPlacement | undefined,
	{ target, expectedRevision, match }: Pick<PlacementChange, "target" | "expectedRevision" | "match">,
): SavedPlacement {
	if (!original) {
		throw new ReviewConflictError("revision");
	}
	if (original.ref.artefactId !== target.artefactId || original.ref.version >= target.version) {
		throw new InputValidationError("A placement requires a later version of the same artefact.");
	}
	const next = decodePlacement(expectedRevision + 1, match);
	if (original.anchor !== (next.match.kind === "quote" ? "quote" : "pin")) {
		throw new InputValidationError("The placement must match the original annotation type.");
	}
	return next;
}

export function placementChange(current: SavedPlacement | undefined, next: SavedPlacement): "replace" | "replay" {
	if (isDeepStrictEqual(current, next)) {
		return "replay";
	}
	if ((current?.revision ?? 0) !== next.revision - 1) {
		throw new ReviewConflictError("revision");
	}
	return "replace";
}
