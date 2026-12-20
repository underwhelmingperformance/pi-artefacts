import { parseIdentifier } from "../api/identifiers.ts";
import type { ElementPinPoint, NormalisedElementPosition } from "../domain/annotation-resolution.ts";
import { commentPageSize } from "../protocol/viewer-comments.ts";
import type {
	Failure,
	Reply,
	ViewerDraftReply,
	ViewerDraftTarget,
	ViewerEarlierDraftReply,
	ViewerTemporaryDraftReply,
} from "../protocol/viewer-comments.ts";
import { selectedText } from "./viewer-quote.ts";

export type SelectedReply = Exclude<Reply, { readonly kind: "earlier" | "placed" | "original" }>;
export type CommentPage = Extract<SelectedReply, { readonly kind: "page" }>;
type CommentPin = NonNullable<CommentPage["pins"]>[number];

export function record(value: unknown): value is Readonly<Record<string, unknown>> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function fraction(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function pinPosition(value: unknown): value is NormalisedElementPosition {
	return record(value) && Object.keys(value).length === 2 && fraction(value["x"]) && fraction(value["y"]);
}

export function pinPoint(value: unknown): value is ElementPinPoint {
	return record(value) && Object.keys(value).length === 2 && text(value["nodeId"]) && pinPosition(value["position"]);
}
type AcceptPoint = (point: ElementPinPoint) => boolean;

function parsePins(raw: unknown, count: number, accept: AcceptPoint): readonly CommentPin[] | undefined {
	if (!Array.isArray(raw) || raw.length > count) {
		return undefined;
	}
	const result: CommentPin[] = [];
	for (const row of raw) {
		if (!record(row)) {
			return undefined;
		}
		const { index, annotationId, nodeId, position } = row;
		const id = parseIdentifier("annotation", annotationId);
		const point = { nodeId, position };
		if (
			!id.ok ||
			typeof index !== "number" ||
			!Number.isSafeInteger(index) ||
			index < 0 ||
			index >= count ||
			!pinPoint(point) ||
			!accept(point) ||
			result.some((pin) => pin.index === index || pin.annotationId === id.value)
		) {
			return undefined;
		}
		result.push({ index, annotationId: id.value, ...point });
	}
	return result;
}

type CommentQuote = NonNullable<CommentPage["quotes"]>[number];

function parseQuotes(
	raw: unknown,
	count: number,
	pins: readonly CommentPin[] = [],
): readonly CommentQuote[] | undefined {
	if (!Array.isArray(raw) || raw.length + pins.length > count) {
		return undefined;
	}
	const result: CommentQuote[] = [];
	for (const row of raw) {
		if (!record(row) || !selectedText(row)) {
			return undefined;
		}
		const { index, annotationId, start, end, exact } = row;
		const id = parseIdentifier("annotation", annotationId);
		if (
			!id.ok ||
			typeof index !== "number" ||
			!Number.isSafeInteger(index) ||
			index < 0 ||
			index >= count ||
			[...pins, ...result].some((entry) => entry.index === index || entry.annotationId === id.value)
		) {
			return undefined;
		}
		result.push({ index, annotationId: id.value, start, end, exact });
	}
	return result;
}

function failure(reason: unknown): reason is Failure {
	return (
		reason === "unavailable" ||
		reason === "invalid" ||
		reason === "conflict" ||
		reason === "stale" ||
		reason === "unverified" ||
		reason === "binding-changed" ||
		reason === "attempt-unavailable"
	);
}

function commentList(value: unknown): value is readonly string[] {
	return (
		Array.isArray(value) && value.length <= commentPageSize && value.every((comment) => typeof comment === "string")
	);
}

export function decodeCommentReply(value: unknown, accept?: AcceptPoint): SelectedReply | undefined {
	if (!record(value)) {
		return undefined;
	}
	const { kind, reason, ticket, code, capability, revision, comments, cursor, saved, newest } = value;
	if (kind === "error" && failure(reason)) {
		return { kind, reason };
	}
	if (kind === "checked" || kind === "closed") {
		return { kind };
	}
	if (kind === "prepared" && text(ticket)) {
		return { kind, ticket };
	}
	if (kind === "pair" && text(ticket) && text(code)) {
		return { kind, code, ticket };
	}
	const operation = parseIdentifier("operation", value["operation"]);
	if (
		kind !== "page" ||
		!text(capability) ||
		!operation.ok ||
		typeof revision !== "number" ||
		!Number.isSafeInteger(revision) ||
		revision < 0 ||
		!commentList(comments) ||
		(cursor !== undefined && !text(cursor)) ||
		(saved !== undefined && saved !== true) ||
		(newest !== undefined && newest !== true)
	) {
		return undefined;
	}
	const pins = accept === undefined ? undefined : parsePins(value["pins"], comments.length, accept);
	const quotes = parseQuotes(value["quotes"], comments.length, pins);
	if ((value["pins"] !== undefined && !pins) || (value["quotes"] !== undefined && !quotes)) {
		return undefined;
	}
	return {
		kind,
		capability,
		operation: operation.value,
		revision,
		comments,
		...(pins ? { pins } : {}),
		...(quotes ? { quotes } : {}),
		...(cursor === undefined ? {} : { cursor }),
		...(saved === true ? { saved } : {}),
		...(newest === true ? { newest } : {}),
	};
}

const digest = /^[a-f0-9]{64}$/u;

function draftTarget(value: unknown, accept: AcceptPoint): ViewerDraftTarget | undefined {
	if (!record(value)) {
		return undefined;
	}
	const { kind, point } = value;
	const fields = Object.keys(value).length;
	if (kind === "document" || kind === "lost") {
		return fields === 1 ? { kind } : undefined;
	}
	if (kind === "pin" && fields === 2 && pinPoint(point) && digest.test(point.nodeId) && accept(point)) {
		return { kind, point };
	}
	if (kind === "quote" && fields === 4 && selectedText(value)) {
		const { start, end, exact } = value;
		return { kind, start, end, exact };
	}
	return undefined;
}

function draftContent(
	draft: Readonly<Record<string, unknown>>,
	accept: AcceptPoint,
	commentLimit: number,
): ViewerEarlierDraftReply["draft"] | undefined {
	const { status, userComment } = draft;
	if (status === "empty" && Object.keys(draft).length === 1) {
		return { status };
	}
	if (
		status !== "saved" ||
		Object.keys(draft).length !== 3 ||
		!text(userComment) ||
		userComment.length > commentLimit ||
		!userComment.isWellFormed() ||
		/\p{Cc}/u.test(userComment.replaceAll("\n", ""))
	) {
		return undefined;
	}
	const target = draftTarget(draft["target"], accept);
	return target === undefined ? undefined : { status, userComment, target };
}

export function decodeEarlierDraftReply(
	value: unknown,
	accept: AcceptPoint,
	commentLimit: number,
): ViewerEarlierDraftReply | Extract<Reply, { readonly kind: "error" }> | undefined {
	if (!record(value)) {
		return undefined;
	}
	const { kind, owner, draft, reason } = value;
	if (kind === "error") {
		return Object.keys(value).length === 2 && failure(reason) ? { kind, reason } : undefined;
	}
	if (
		kind !== "earlier-draft" ||
		Object.keys(value).length !== 3 ||
		!text(owner) ||
		!digest.test(owner) ||
		!record(draft)
	) {
		return undefined;
	}
	const content = draftContent(draft, accept, commentLimit);
	return content === undefined ? undefined : { kind, owner, draft: content };
}

export function decodeDraftReply(
	value: unknown,
	accept: AcceptPoint,
	commentLimit: number,
): ViewerDraftReply | ViewerTemporaryDraftReply | Extract<Reply, { readonly kind: "error" }> | undefined {
	if (!record(value)) {
		return undefined;
	}
	const { kind, owner, draft, reason } = value;
	if (kind === "error") {
		return Object.keys(value).length === 2 && failure(reason) ? { kind, reason } : undefined;
	}
	if (!text(owner) || !digest.test(owner)) {
		return undefined;
	}
	if (kind === "temporary-draft") {
		return Object.keys(value).length === 2 ? { kind, owner } : undefined;
	}
	const operation = parseIdentifier("operation", value["operation"]);
	if (kind !== "draft" || Object.keys(value).length !== 4 || !operation.ok || !record(draft)) {
		return undefined;
	}

	const { revision, ...fields } = draft;
	if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
		return undefined;
	}
	const content = draftContent(fields, accept, commentLimit);
	if (content === undefined || (content.status === "saved" && revision === 0)) {
		return undefined;
	}
	return { kind, owner, operation: operation.value, draft: { revision, ...content } };
}
