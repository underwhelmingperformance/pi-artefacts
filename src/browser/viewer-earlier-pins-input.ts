import type { ElementPinPoint, NormalisedElementPosition } from "../domain/annotation-resolution.ts";
import { commentPageSize } from "../protocol/viewer-comments.ts";
import type { EarlierPinSummary } from "../protocol/viewer-comments.ts";
import { pinPoint, pinPosition } from "./viewer-comment-reply.ts";

type AcceptPoint = (point: ElementPinPoint) => boolean;

declare const checkedCapability: unique symbol;
export type EarlierCapability = string & { readonly [checkedCapability]: true };

export type EarlierPin = EarlierPinSummary<string>;

export type EarlierAuthorityLoss = "binding-changed" | "unavailable";
export type PlacementResult =
	| { readonly kind: "placed"; readonly placement: string; readonly point: ElementPinPoint }
	| { readonly kind: EarlierAuthorityLoss | "stale" | "unverified" };

export type EarlierResult =
	| { readonly kind: "page"; readonly pins: readonly EarlierPin[]; readonly cursor?: string }
	| { readonly kind: EarlierAuthorityLoss | "conflict" | "restart" };

function isToken(value: unknown): value is string {
	return typeof value === "string" && value.length === 64 && /^[a-f0-9]{64}$/u.test(value);
}

function isEarlierCapability(value: unknown): value is EarlierCapability {
	return isToken(value);
}

export function decodeEarlierCapability(value: unknown): EarlierCapability | undefined {
	return isEarlierCapability(value) ? value : undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkedPoint(value: unknown, accept?: AcceptPoint): value is ElementPinPoint {
	return pinPoint(value) && isToken(value.nodeId) && accept?.(value) === true;
}

export function decodePlacementResult(value: unknown, accept: AcceptPoint): PlacementResult {
	if (!isRecord(value)) {
		return { kind: "unverified" };
	}
	const { kind, reason, placement, point } = value;
	if (kind === "error" && (reason === "binding-changed" || reason === "unavailable" || reason === "stale")) {
		return { kind: reason };
	}
	if (kind === "placed" && isToken(placement) && checkedPoint(point, accept)) {
		return { kind, placement, point };
	}
	return { kind: "unverified" };
}

function decodeCandidates(
	value: unknown,
	position: NormalisedElementPosition,
	accept?: AcceptPoint,
): readonly string[] | undefined {
	if (!Array.isArray(value) || value.length === 0 || !accept) {
		return undefined;
	}
	const checked = new Set<string>();
	for (const nodeId of value) {
		if (!isToken(nodeId) || checked.has(nodeId) || !accept({ nodeId, position })) {
			return undefined;
		}
		checked.add(nodeId);
	}
	return [...checked];
}

function decodePin(value: unknown, openingVersion: number, accept?: AcceptPoint): EarlierPin | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const { annotationId, version, comment, point, placement, candidates, position } = value;
	if (
		typeof annotationId !== "string" ||
		annotationId.length !== 47 ||
		!/^annotation_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(annotationId) ||
		typeof version !== "number" ||
		!Number.isSafeInteger(version) ||
		version < 1 ||
		version >= openingVersion ||
		typeof comment !== "string" ||
		comment.length > 16_384 ||
		(placement !== undefined && !isToken(placement))
	) {
		return undefined;
	}
	const summary = { annotationId, version, comment };
	if (candidates !== undefined || position !== undefined) {
		if (point !== undefined || placement === undefined || !pinPosition(position)) {
			return undefined;
		}
		const checked = decodeCandidates(candidates, position, accept);
		return checked ? { ...summary, placement, candidates: checked, position } : undefined;
	}
	if (point !== undefined && !checkedPoint(point, accept)) {
		return undefined;
	}
	return { ...summary, ...(placement === undefined ? {} : { placement }), ...(point === undefined ? {} : { point }) };
}

export function decodeEarlierResult(value: unknown, openingVersion: number, accept?: AcceptPoint): EarlierResult {
	if (!isRecord(value)) {
		return { kind: "restart" };
	}
	const { kind, reason, cursor } = value;
	const pins: unknown = value["pins"];
	if (kind === "error" && (reason === "binding-changed" || reason === "unavailable" || reason === "conflict")) {
		return { kind: reason };
	}
	if (
		kind !== "earlier" ||
		!Array.isArray(pins) ||
		pins.length > commentPageSize ||
		(cursor !== undefined && !isToken(cursor))
	) {
		return { kind: "restart" };
	}
	const checked: EarlierPin[] = [];
	const seen = new Set<string>();
	const placements = new Set<string>();
	for (const valuePin of pins) {
		const pin = decodePin(valuePin, openingVersion, accept);
		if (!pin || seen.has(pin.annotationId) || (pin.placement !== undefined && placements.has(pin.placement))) {
			return { kind: "restart" };
		}
		if (pin.placement !== undefined) {
			placements.add(pin.placement);
		}
		seen.add(pin.annotationId);
		checked.push(pin);
	}
	return { kind: "page", pins: checked, ...(cursor === undefined ? {} : { cursor }) };
}

type OriginalResult =
	| { readonly kind: "original"; readonly version: number; readonly ticket: string }
	| { readonly kind: "failed" | EarlierAuthorityLoss };

export function decodeOriginalResult(value: unknown, version: number): OriginalResult {
	if (isRecord(value)) {
		const { kind, ticket, reason } = value;
		if (kind === "original" && value["version"] === version && isToken(ticket)) {
			return { kind, version, ticket };
		}
		if (kind === "error" && (reason === "binding-changed" || reason === "unavailable")) {
			return { kind: reason };
		}
	}
	return { kind: "failed" };
}
