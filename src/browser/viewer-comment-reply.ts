import { parseIdentifier } from "../api/identifiers.ts";
import type { ElementPinPoint, NormalisedElementPosition } from "../domain/annotation-resolution.ts";
import { commentPageSize } from "../protocol/viewer-comments.ts";
import type { Failure, Reply } from "../protocol/viewer-comments.ts";

export type SelectedReply = Exclude<Reply, { readonly kind: "earlier" | "placed" }>;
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
	if (value["pins"] !== undefined && !pins) {
		return undefined;
	}
	return {
		kind,
		capability,
		operation: operation.value,
		revision,
		comments,
		...(pins ? { pins } : {}),
		...(cursor === undefined ? {} : { cursor }),
		...(saved === true ? { saved } : {}),
		...(newest === true ? { newest } : {}),
	};
}
