import { parseIdentifier } from "../api/identifiers.ts";
import type { ElementPinPoint, NormalisedElementPosition } from "../domain/annotation-resolution.ts";
import { commentPageSize } from "../protocol/viewer-comments.ts";
import type { EarlierCommentSummary, EarlierPinSummary } from "../protocol/viewer-comments.ts";
import { pinPoint, pinPosition, record } from "./viewer-comment-reply.ts";
import { selectedText } from "./viewer-quote.ts";

type AcceptPoint = (point: ElementPinPoint) => boolean;

declare const checkedCapability: unique symbol;
export type EarlierCapability = string & { readonly [checkedCapability]: true };

export type EarlierComment = EarlierCommentSummary<string>;
export type EarlierPin = EarlierPinSummary<string>;

export type EarlierAuthorityLoss = "binding-changed" | "unavailable";
export type PlacementResult =
	| { readonly kind: "placed"; readonly placement: string; readonly point: ElementPinPoint }
	| { readonly kind: EarlierAuthorityLoss | "stale" | "unverified" };

export type EarlierResult =
	| { readonly kind: "page"; readonly pins: readonly EarlierComment[]; readonly cursor?: string }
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

function checkedPoint(value: unknown, accept?: AcceptPoint): value is ElementPinPoint {
	return pinPoint(value) && isToken(value.nodeId) && accept?.(value) === true;
}

export function decodePlacementResult(value: unknown, accept: AcceptPoint): PlacementResult {
	if (!record(value)) {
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

type QuoteMatch = Extract<EarlierComment, { readonly kind: "quote" }>["match"];

function decodeMatch(value: unknown, exact: string): QuoteMatch | undefined {
	if (!record(value)) {
		return undefined;
	}
	const { kind, count, range } = value;
	const fields = Object.keys(value).length;
	if (kind === "missing" && fields === 1) {
		return { kind };
	}
	if (fields !== 2) {
		return undefined;
	}
	if (kind === "ambiguous" && typeof count === "number" && Number.isSafeInteger(count) && count > 1) {
		return { kind, count };
	}
	if (
		(kind === "unique" || kind === "confirmed") &&
		selectedText(range) &&
		Object.keys(range).length === 3 &&
		(kind === "confirmed" || range.exact === exact)
	) {
		return { kind, range };
	}
	return undefined;
}

function decodeRow(value: unknown, openingVersion: number, accept?: AcceptPoint): EarlierComment | undefined {
	if (!record(value)) {
		return undefined;
	}
	const { kind, annotationId, version, comment, placement, exact } = value;
	const id = parseIdentifier("annotation", annotationId);
	if (
		!id.ok ||
		typeof version !== "number" ||
		!Number.isSafeInteger(version) ||
		version < 1 ||
		version >= openingVersion ||
		typeof comment !== "string" ||
		comment.length === 0 ||
		comment.length > 16_384 ||
		!comment.isWellFormed() ||
		(placement !== undefined && !isToken(placement))
	) {
		return undefined;
	}
	const summary = { annotationId: id.value, version, comment, ...(placement === undefined ? {} : { placement }) };
	const fields = Object.keys(value).length - (placement === undefined ? 0 : 1);
	if (kind === "document" && fields === 4) {
		return { ...summary, kind };
	}
	if (kind === "quote" && fields === 6 && typeof exact === "string" && exact.trim() !== "" && exact.isWellFormed()) {
		const match = decodeMatch(value["match"], exact);
		return match ? { ...summary, kind, exact, match } : undefined;
	}
	if (kind !== "pin" || "exact" in value || "match" in value) {
		return undefined;
	}
	const { candidates, position, point } = value;
	if (candidates !== undefined || position !== undefined) {
		if (point !== undefined || placement === undefined || !pinPosition(position)) {
			return undefined;
		}
		const checked = decodeCandidates(candidates, position, accept);
		return checked ? { ...summary, kind, placement, candidates: checked, position } : undefined;
	}
	if (point !== undefined && !checkedPoint(point, accept)) {
		return undefined;
	}
	return { ...summary, kind, ...(point === undefined ? {} : { point }) };
}

export function decodeEarlierResult(value: unknown, openingVersion: number, accept?: AcceptPoint): EarlierResult {
	if (!record(value)) {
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
	const checked: EarlierComment[] = [];
	const seen = new Set<string>();
	const placements = new Set<string>();
	for (const item of pins) {
		const row = decodeRow(item, openingVersion, accept);
		if (!row || seen.has(row.annotationId) || (row.placement !== undefined && placements.has(row.placement))) {
			return { kind: "restart" };
		}
		if (row.placement !== undefined) {
			placements.add(row.placement);
		}
		seen.add(row.annotationId);
		checked.push(row);
	}
	return { kind: "page", pins: checked, ...(cursor === undefined ? {} : { cursor }) };
}

type OriginalResult =
	| { readonly kind: "original"; readonly version: number; readonly ticket: string }
	| { readonly kind: "failed" | EarlierAuthorityLoss };

export function decodeOriginalResult(value: unknown, version: number): OriginalResult {
	if (record(value)) {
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
