import { parseIdentifier } from "../api/identifiers.ts";
import type { ElementPinPoint, NormalisedElementPosition } from "../domain/annotation-resolution.ts";
import { commentPageSize } from "../protocol/viewer-comments.ts";
import type { EarlierCommentSummary, EarlierPinSummary, Reply } from "../protocol/viewer-comments.ts";
import { pinPoint, pinPosition, record } from "./viewer-comment-reply.ts";
import type { SelectedText } from "./viewer-quote.ts";
import { selectedText } from "./viewer-quote.ts";

type AcceptPoint = (point: ElementPinPoint) => boolean;

declare const checkedCapability: unique symbol;
export type EarlierCapability = string & { readonly [checkedCapability]: true };

export type EarlierComment = EarlierCommentSummary;
export type EarlierPin = EarlierPinSummary;

export type EarlierQuote = Extract<EarlierComment, { readonly kind: "quote" }>;
export type EarlierAuthorityLoss = "binding-changed" | "unavailable";
interface PlacementFailure {
	readonly kind: EarlierAuthorityLoss | "stale" | "unverified";
}
type QuoteMatchResult = Extract<Reply, { readonly kind: "quote-match" }> | PlacementFailure;
export type QuotePlacementResult = Extract<Reply, { readonly kind: "placed-quote" }> | PlacementFailure;
export type PlacementResult =
	| { readonly kind: "placed"; readonly placement: string; readonly point: ElementPinPoint }
	| PlacementFailure;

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

function placementFailure(value: unknown): PlacementFailure {
	if (record(value) && value["kind"] === "error") {
		const { reason } = value;
		if (reason === "binding-changed" || reason === "unavailable" || reason === "stale") {
			return { kind: reason };
		}
	}
	return { kind: "unverified" };
}

export function decodePlacementResult(value: unknown, accept: AcceptPoint): PlacementResult {
	if (record(value)) {
		const { kind, placement, point } = value;
		if (kind === "placed" && isToken(placement) && checkedPoint(point, accept)) {
			return { kind, placement, point };
		}
	}
	return placementFailure(value);
}

function checkedRange(range: unknown): range is SelectedText {
	return selectedText(range) && Object.keys(range).length === 3;
}

export function decodeQuoteMatch(value: unknown, index: number, exact: string): QuoteMatchResult {
	if (record(value) && Object.keys(value).length === 3) {
		const { kind, range } = value;
		if (kind === "quote-match" && value["index"] === index && checkedRange(range) && range.exact === exact) {
			return { kind, index, range };
		}
	}
	return placementFailure(value);
}

export function decodeQuotePlacement(value: unknown, choice: SelectedText): QuotePlacementResult {
	if (record(value) && Object.keys(value).length === 3) {
		const { kind, range, placement } = value;
		if (
			kind === "placed-quote" &&
			isToken(placement) &&
			checkedRange(range) &&
			range.start === choice.start &&
			range.end === choice.end &&
			range.exact === choice.exact
		) {
			return { kind, range, placement };
		}
	}
	return placementFailure(value);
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

type QuoteMatch = EarlierQuote["match"];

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
		checkedRange(range) &&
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
	const { kind, annotationId, version, comment, placement, exact, delivery } = value;
	const id = parseIdentifier("annotation", annotationId);
	if (
		!id.ok ||
		(delivery !== undefined && delivery !== "sent" && delivery !== "pending") ||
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
	const summary: Omit<EarlierComment, "kind"> = {
		annotationId: id.value,
		version,
		comment,
		...(placement === undefined ? {} : { placement }),
		...(delivery ? { delivery } : {}),
	};
	const fields = Object.keys(value).length - (placement === undefined ? 0 : 1) - (delivery ? 1 : 0);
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
