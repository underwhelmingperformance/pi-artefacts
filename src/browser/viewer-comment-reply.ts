import { parseIdentifier } from "../api/identifiers.ts";
import { PIN_CONTEXT_LIMIT, PIN_ID_LIMIT, pinDisplayText } from "../domain/annotation-resolution.ts";
import type { ElementPinPoint, NormalisedElementPosition } from "../domain/annotation-resolution.ts";
import { commentPageSize } from "../protocol/viewer-comments.ts";
import type {
	Failure,
	Reply,
	ViewerCommentRow,
	ViewerDraftReply,
	ViewerDraftTarget,
	ViewerEarlierDraftReply,
	ViewerTemporaryDraftReply,
} from "../protocol/viewer-comments.ts";
import { selectedText } from "./viewer-quote.ts";

export type SelectedReply = Exclude<Reply, { readonly kind: "earlier" | "placed" | "original" | "feedback" }>;
export type CommentPage = Extract<SelectedReply, { readonly kind: "page" }>;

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

const digest = /^[a-f0-9]{64}$/u;

function decodeBatch(value: unknown): ViewerCommentRow["feedback"] {
	if (!record(value) || Object.keys(value).length !== 2) {
		return undefined;
	}
	const { batchId, status } = value;
	const batch = parseIdentifier("batch", batchId);
	return batch.ok && (status === "pending" || status === "sent") ? { batchId: batch.value, status } : undefined;
}

function decodeComment(value: unknown, accept?: AcceptPoint): ViewerCommentRow | undefined {
	if (!record(value)) {
		return undefined;
	}
	const { kind, annotationId, comment, point } = value;
	const id = parseIdentifier("annotation", annotationId);
	if (!id.ok || !text(comment) || comment.length > 16_384 || !comment.isWellFormed()) {
		return undefined;
	}
	const feedback = decodeBatch(value["feedback"]);
	if (Object.hasOwn(value, "feedback") && !feedback) {
		return undefined;
	}
	const row = { annotationId: id.value, comment, ...(feedback ? { feedback } : {}) };
	const fields = Object.keys(value).length - (feedback ? 1 : 0);
	if (kind === "document" && fields === 3) {
		return { ...row, kind };
	}
	if (kind === "pin") {
		const { locatable, context, elementId } = value;
		if (
			!pinPoint(point) ||
			!digest.test(point.nodeId) ||
			typeof locatable !== "boolean" ||
			(locatable && accept?.(point) !== true) ||
			(context !== undefined && !pinDisplayText(context, PIN_CONTEXT_LIMIT)) ||
			(elementId !== undefined && !pinDisplayText(elementId, PIN_ID_LIMIT))
		) {
			return undefined;
		}
		const pin: ViewerCommentRow = {
			...row,
			kind,
			point,
			locatable,
			...(context === undefined ? {} : { context }),
			...(elementId === undefined ? {} : { elementId }),
		};
		return Object.keys(pin).length === Object.keys(value).length ? pin : undefined;
	}
	if (kind === "quote" && fields === 6 && selectedText(value)) {
		const { start, end, exact } = value;
		return { ...row, kind, start, end, exact };
	}
	return undefined;
}

function decodeComments(value: unknown, accept?: AcceptPoint): readonly ViewerCommentRow[] | undefined {
	if (!Array.isArray(value) || value.length > commentPageSize) {
		return undefined;
	}
	const rows: ViewerCommentRow[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		const row = decodeComment(item, accept);
		if (!row || seen.has(row.annotationId)) {
			return undefined;
		}
		seen.add(row.annotationId);
		rows.push(row);
	}
	return rows;
}

function failure(reason: unknown): reason is Failure {
	return (
		reason === "unavailable" ||
		reason === "invalid" ||
		reason === "conflict" ||
		reason === "stale" ||
		reason === "unverified" ||
		reason === "binding-changed" ||
		reason === "unsafe-session-path" ||
		reason === "attempt-unavailable"
	);
}

function plainComment(value: unknown, limit: number): value is string {
	return text(value) && value.length <= limit && value.isWellFormed() && !/\p{Cc}/u.test(value.replaceAll("\n", ""));
}

function plainComments(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value) || value.length > commentPageSize) {
		return undefined;
	}
	const comments: string[] = [];
	for (const comment of value) {
		if (!plainComment(comment, 16_384)) {
			return undefined;
		}
		comments.push(comment);
	}
	return comments;
}

export function decodeFeedbackReply(
	value: unknown,
): Extract<Reply, { readonly kind: "feedback" | "error" }> | undefined {
	if (!record(value) || Object.keys(value).length !== 2) {
		return undefined;
	}
	const { kind, status, reason } = value;
	if (kind === "error" && failure(reason)) {
		return { kind, reason };
	}
	if (
		kind === "feedback" &&
		(status === "sent" ||
			status === "started" ||
			status === "not-started" ||
			status === "pending" ||
			status === "released")
	) {
		return { kind, status };
	}
	return undefined;
}

export function decodeCommentReply(value: unknown, accept?: AcceptPoint): SelectedReply | undefined {
	if (!record(value)) {
		return undefined;
	}
	const { kind, reason, ticket, code, capability, revision, cursor, saved, newest, canSend, destination } = value;
	if (kind === "error" && failure(reason)) {
		return { kind, reason };
	}
	if (kind === "replies") {
		const comments = plainComments(value["comments"]);
		if (!comments) {
			return undefined;
		}
		const fields = Object.keys(value).length;
		if (fields === 2) {
			return { kind, comments };
		}
		const next = parseIdentifier("reply", value["next"]);
		return fields === 3 && next.ok && comments.length > 0 ? { kind, comments, next: next.value } : undefined;
	}
	if (kind === "checked" || kind === "closed") {
		return { kind };
	}
	if (kind === "prepared" && text(ticket)) {
		return { kind, ticket };
	}
	if (kind === "pair" && text(ticket) && text(code) && /^[a-f0-9]{8}$/u.test(code)) {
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
		(cursor !== undefined && !text(cursor)) ||
		(canSend !== undefined && canSend !== true) ||
		(destination !== undefined &&
			(canSend !== true ||
				!text(destination) ||
				!destination.isWellFormed() ||
				/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(destination))) ||
		(saved !== undefined && saved !== true) ||
		(newest !== undefined && newest !== true)
	) {
		return undefined;
	}
	const comments = decodeComments(value["comments"], accept);
	if (comments === undefined) {
		return undefined;
	}
	const addedAnnotationId = comments.find(
		(row) => row.annotationId === value["addedAnnotationId"] && !row.feedback,
	)?.annotationId;
	const page: CommentPage = {
		kind,
		capability,
		operation: operation.value,
		revision,
		comments,
		...(cursor === undefined ? {} : { cursor }),
		...(saved === true ? { saved } : {}),
		...(saved === true && canSend === true && addedAnnotationId !== undefined ? { addedAnnotationId } : {}),
		...(canSend === true ? { canSend } : {}),
		...(destination === undefined ? {} : { destination }),
		...(newest === true ? { newest } : {}),
	};
	return Object.keys(value).length === Object.keys(page).length ? page : undefined;
}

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
	if (status !== "saved" || Object.keys(draft).length !== 3 || !plainComment(userComment, commentLimit)) {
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
