import { parseIdentifier } from "../api/identifiers.ts";
import { elementPinPoint } from "../domain/annotation-resolution.ts";
import { exactReviewComment } from "../domain/exact-review-draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { pinChoice } from "../domain/pin-placement.ts";
import type { ViewerCommentInput } from "../protocol/viewer-comments.ts";
import { privateReviewCommentUnits } from "./private-review-form-view.ts";
import { formValue } from "./review-form-input.ts";

const token = /^[a-f0-9]{64}$/u;
export const viewerCommentBodyLimit = privateReviewCommentUnits * 9 + 436;

function parseAddition(fields: ReadonlyMap<string, string>, capability: string): ViewerCommentInput | undefined {
	const operation = parseIdentifier("operation", fields.get("operation"));
	const rawRevision = fields.get("revision");
	if (!operation.ok || rawRevision === undefined || !/^(?:0|[1-9][0-9]{0,15})$/u.test(rawRevision)) {
		return undefined;
	}

	const revision = Number(rawRevision);
	const comment = fields.get("comment");
	const pin = fields.get("pin");
	if (!Number.isSafeInteger(revision) || comment === undefined || (pin !== undefined && pin.length > 150)) {
		return undefined;
	}
	if (fields.size !== (pin === undefined ? 5 : 6)) {
		return undefined;
	}

	try {
		return {
			action: "add",
			capability,
			operation: operation.value,
			revision,
			comment: exactReviewComment(comment.replaceAll(/\r\n?/gu, "\n")),
			...(pin === undefined ? {} : { pin: elementPinPoint(JSON.parse(pin)) }),
		};
	} catch (error) {
		if (error instanceof InputValidationError || error instanceof SyntaxError) {
			return undefined;
		}
		throw error;
	}
}

export function viewerCommentInput(body: string): ViewerCommentInput | undefined {
	const fields = new Map<string, string>();
	for (const field of body.split("&", 7)) {
		const separator = field.indexOf("=");
		const key = field.slice(0, separator);
		if (separator < 1 || fields.has(key)) {
			return undefined;
		}
		const raw = field.slice(separator + 1);
		const value = key === "pin" || key === "comment" || key === "choice" ? formValue(raw, "") : raw;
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
	if (action === "place" || action === "original") {
		const placement = fields.get("placement");
		if (placement === undefined || !token.test(placement)) {
			return undefined;
		}
		if (action === "original") {
			return fields.size === 3 ? { action, capability, placement } : undefined;
		}
		const choice = fields.get("choice");
		if (fields.size !== 4 || choice === undefined) {
			return undefined;
		}
		try {
			return { action, capability, placement, choice: pinChoice(JSON.parse(choice)) };
		} catch (error) {
			if (error instanceof InputValidationError || error instanceof SyntaxError) {
				return undefined;
			}
			throw error;
		}
	}
	if (action === "add") {
		return parseAddition(fields, capability);
	}
	if (action === "close") {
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
