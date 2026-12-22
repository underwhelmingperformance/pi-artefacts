import { parseIdentifier } from "../api/identifiers.ts";
import type { AnnotationId } from "../api/types.ts";
import { elementPinPoint } from "../domain/annotation-resolution.ts";
import { exactReviewComment } from "../domain/exact-review-draft.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import { pinChoice } from "../domain/pin-placement.ts";
import { quoteRange } from "../domain/review-text.ts";
import type { QuoteRange } from "../domain/review-text.ts";
import { commentPageSize } from "../protocol/viewer-comments.ts";
import type { ViewerCommentInput, ViewerDraftInput, ViewerEarlierDraftInput } from "../protocol/viewer-comments.ts";
import { privateReviewCommentUnits } from "./private-review-form-view.ts";
import { formValue } from "./review-form-input.ts";

const token = /^[a-f0-9]{64}$/u;
export const viewerCommentBodyLimit = privateReviewCommentUnits * 9 + 436;

function submittedQuote(value: unknown): QuoteRange & { readonly digest: string } {
	const fields = fixedDataFields(value, [["start", "end", "digest"]]);
	const digest = fields.get("digest");
	if (typeof digest !== "string" || !token.test(digest)) {
		throw new InputValidationError("Expected the digest of the selected passage.");
	}
	return { ...quoteRange({ start: fields.get("start"), end: fields.get("end") }), digest };
}

type Input = ViewerCommentInput | ViewerDraftInput | ViewerEarlierDraftInput;

function parseRevision(value: string | undefined): number | undefined {
	if (value === undefined || !/^(?:0|[1-9][0-9]{0,15})$/u.test(value)) {
		return undefined;
	}
	const revision = Number(value);
	return Number.isSafeInteger(revision) ? revision : undefined;
}

function parseSelection(value: string | undefined): readonly AnnotationId[] | undefined {
	const decoded = value === undefined ? undefined : formValue(value, "");
	if (decoded === undefined || decoded.length === 0) {
		return undefined;
	}
	const ids = new Set<AnnotationId>();
	for (const item of decoded.split(",", commentPageSize + 1)) {
		const id = parseIdentifier("annotation", item);
		if (!id.ok || ids.has(id.value) || ids.size === commentPageSize) {
			return undefined;
		}
		ids.add(id.value);
	}
	return [...ids];
}

function parseMutation(
	fields: ReadonlyMap<string, string>,
	capability: string,
	action: "add" | "edit" | "delete" | "send" | "ask" | "save-draft" | "discard-draft",
): Input | undefined {
	const operation = parseIdentifier("operation", fields.get("operation"));
	const revision = parseRevision(fields.get("revision"));
	if (!operation.ok || revision === undefined) {
		return undefined;
	}
	const mutation = { capability, operation: operation.value, revision };
	if (action === "send" || action === "ask") {
		const annotationIds = parseSelection(fields.get("annotationIds"));
		return fields.size === 5 && revision > 0 && annotationIds ? { ...mutation, action, annotationIds } : undefined;
	}
	if (action === "discard-draft") {
		return fields.size === 4 ? { action, ...mutation } : undefined;
	}

	if (action === "delete") {
		const id = parseIdentifier("annotation", fields.get("annotationId"));
		return fields.size === 5 && id.ok ? { ...mutation, action, annotationId: id.value } : undefined;
	}
	const draftRevision = parseRevision(fields.get("draftRevision"));
	if (fields.has("draftRevision") && (action !== "add" || draftRevision === undefined || draftRevision === 0)) {
		return undefined;
	}
	const comment = fields.get("comment");
	const pin = fields.get("pin");
	const quote = fields.get("quote");
	const target = pin ?? quote;
	if (comment === undefined) {
		return undefined;
	}

	try {
		const submission = {
			...mutation,
			comment: exactReviewComment(comment.replaceAll(/\r\n?/gu, "\n")),
		};
		if (action === "edit") {
			const id = parseIdentifier("annotation", fields.get("annotationId"));
			return fields.size === 6 && id.ok ? { ...submission, action, annotationId: id.value } : undefined;
		}

		const size = (target === undefined ? 5 : 6) + (draftRevision === undefined ? 0 : 1);
		if (fields.size !== size || (target !== undefined && target.length > 150)) {
			return undefined;
		}
		const addition =
			action === "save-draft"
				? ({ ...submission, action } as const)
				: ({ ...submission, action, ...(draftRevision === undefined ? {} : { draftRevision }) } as const);
		if (quote !== undefined) {
			return { ...addition, quote: submittedQuote(JSON.parse(quote)) };
		}
		return pin === undefined ? addition : { ...addition, pin: elementPinPoint(JSON.parse(pin)) };
	} catch (error) {
		if (error instanceof InputValidationError || error instanceof SyntaxError) {
			return undefined;
		}
		throw error;
	}
}

export function viewerCommentInput(body: string): Input | undefined {
	const fields = new Map<string, string>();
	for (const field of body.split("&", 8)) {
		const separator = field.indexOf("=");
		const key = field.slice(0, separator);
		if (separator < 1 || fields.has(key)) {
			return undefined;
		}
		const raw = field.slice(separator + 1);
		const value =
			key === "pin" || key === "quote" || key === "comment" || key === "choice" || key === "range"
				? formValue(raw, "")
				: raw;
		if (value === undefined) {
			return undefined;
		}
		fields.set(key, value);
	}

	const action = fields.get("action");
	if (action === "prepare" && fields.size === 1) {
		return { action };
	}

	const ticket = fields.get("ticket");
	if (ticket !== undefined && token.test(ticket) && fields.size === 2) {
		if (action === "close") {
			return { action, ticket };
		}
		return action === "start" || action === "pair" ? { action, ticket } : undefined;
	}

	const capability = fields.get("capability");
	if (capability === undefined || !token.test(capability)) {
		return undefined;
	}
	if (action === "replies") {
		const id = parseIdentifier("annotation", fields.get("annotationId"));
		if (!id.ok) {
			return undefined;
		}
		if (fields.size === 3) {
			return { action, capability, annotationId: id.value };
		}
		const before = parseIdentifier("reply", fields.get("before"));
		return fields.size === 4 && before.ok
			? { action, capability, annotationId: id.value, before: before.value }
			: undefined;
	}
	if (action === "check-send") {
		const batch = parseIdentifier("batch", fields.get("batchId"));
		return fields.size === 3 && batch.ok ? { action, capability, batchId: batch.value } : undefined;
	}
	if (action === "place" || action === "original" || action === "quote-match" || action === "place-quote") {
		const placement = fields.get("placement");
		if (placement === undefined || !token.test(placement)) {
			return undefined;
		}
		if (action === "original") {
			return fields.size === 3 ? { action, capability, placement } : undefined;
		}
		if (action === "quote-match") {
			const index = parseRevision(fields.get("index"));
			return fields.size === 4 && index !== undefined ? { action, capability, placement, index } : undefined;
		}
		try {
			if (action === "place-quote") {
				const source = fields.get("source");
				const digest = fields.get("digest");
				const range = fields.get("range");
				if (
					fields.size !== 6 ||
					(source !== "manual" && source !== "candidate") ||
					digest === undefined ||
					!token.test(digest) ||
					range === undefined
				) {
					return undefined;
				}
				return { action, capability, placement, source, range: quoteRange(JSON.parse(range)), digest };
			}
			const choice = fields.get("choice");
			if (fields.size !== 4 || choice === undefined) {
				return undefined;
			}
			return { action, capability, placement, choice: pinChoice(JSON.parse(choice)) };
		} catch (error) {
			if (error instanceof InputValidationError || error instanceof SyntaxError) {
				return undefined;
			}
			throw error;
		}
	}
	if (
		action === "add" ||
		action === "edit" ||
		action === "delete" ||
		action === "send" ||
		action === "ask" ||
		action === "save-draft" ||
		action === "discard-draft"
	) {
		return parseMutation(fields, capability, action);
	}
	if (action === "close") {
		return fields.size === 2 ? { action, capability } : undefined;
	}

	if (action === "draft" || action === "earlier-draft") {
		return fields.size === 2 ? { action, capability } : undefined;
	}
	if (action === "check") {
		if (fields.size === 2) {
			return { action, capability };
		}
		const original = fields.get("original");
		return fields.size === 3 && original !== undefined && token.test(original)
			? { action, capability, original }
			: undefined;
	}

	const cursor = fields.get("cursor");
	if (action === "earlier") {
		const view = fields.get("view");
		if (view === undefined || !token.test(view) || fields.size !== (cursor === undefined ? 3 : 4)) {
			return undefined;
		}
		if (cursor === undefined) {
			return { action, capability, view };
		}
		return token.test(cursor) ? { action, capability, view, cursor } : undefined;
	}
	if (action !== "read") {
		return undefined;
	}
	if (fields.size === 2) {
		return { action, capability };
	}
	const decoded = cursor === undefined ? undefined : formValue(cursor, "");
	return fields.size === 3 && decoded !== undefined && decoded.length > 0 && decoded.length <= 2048
		? { action, capability, cursor: decoded }
		: undefined;
}
