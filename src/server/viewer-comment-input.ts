import { parseIdentifier } from "../api/identifiers.ts";
import type { OperationId } from "../api/types.ts";
import { elementPinPoint } from "../domain/annotation-resolution.ts";
import type { ElementPinPoint } from "../domain/annotation-resolution.ts";
import { exactReviewComment } from "../domain/exact-review-draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { privateReviewCommentUnits } from "./private-review-form-view.ts";
import { formValue } from "./review-form-input.ts";

const token = "[a-f0-9]{64}";
const decision = new RegExp(
	`^action=(?<action>read|add|check|close|earlier)&capability=(?<capability>${token})(?=&|$)`,
	"u",
);
const earlierPage = new RegExp(`^&view=(?<view>${token})(?:&cursor=(?<cursor>${token}))?$`, "u");
const pairing = new RegExp(`^action=(?<action>start|pair|close)&ticket=(?<ticket>${token})$`, "u");
const addition = /^&operation=(?<operation>[a-z0-9_-]{1,64})&revision=(?<revision>0|[1-9][0-9]{0,15})&comment=/u;
export const viewerCommentBodyLimit = privateReviewCommentUnits * 9 + 436;

type ViewerCommentInput =
	| { readonly action: "prepare" }
	| { readonly action: "start"; readonly ticket: string }
	| { readonly action: "pair"; readonly ticket: string }
	| { readonly action: "check"; readonly capability: string }
	| { readonly action: "read"; readonly capability: string; readonly cursor?: string }
	| { readonly action: "earlier"; readonly capability: string; readonly view: string; readonly cursor?: string }
	| {
			readonly action: "add";
			readonly capability: string;
			readonly operation: OperationId;
			readonly revision: number;
			readonly comment: string;
			readonly pin?: ElementPinPoint;
	  }
	| { readonly action: "close"; readonly capability: string }
	| { readonly action: "close"; readonly ticket: string };

function parseAddition(tail: string, capability: string): ViewerCommentInput | undefined {
	const match = addition.exec(tail);
	const operation = parseIdentifier("operation", match?.groups?.["operation"]);
	const revision = Number(match?.groups?.["revision"]);
	if (match === null || !operation.ok || !Number.isSafeInteger(revision)) {
		return undefined;
	}
	const pinStart = tail.indexOf("&pin=", match[0].length);
	const comment = formValue(pinStart === -1 ? tail : tail.slice(0, pinStart), match[0]);
	const pin = pinStart === -1 ? undefined : formValue(tail.slice(pinStart), "&pin=");
	if (comment === undefined || (pinStart !== -1 && (pin === undefined || pin.length > 150))) {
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
	if (body === "action=prepare") {
		return { action: "prepare" };
	}
	const offer = pairing.exec(body)?.groups;
	const ticket = offer?.["ticket"];
	const ticketAction = offer?.["action"];
	if (ticket !== undefined) {
		if (ticketAction === "close" || ticketAction === "start") {
			return ticketAction === "close" ? { action: "close", ticket } : { action: "start", ticket };
		}
		return { action: "pair", ticket };
	}
	const match = decision.exec(body);
	const capability = match?.groups?.["capability"];
	if (match === null || capability === undefined) {
		return undefined;
	}
	const tail = body.slice(match[0].length);
	const action = match.groups?.["action"];
	if (action === "close") {
		return tail === "" ? { action, capability } : undefined;
	}
	if (action === "check") {
		return tail === "" ? { action, capability } : undefined;
	}
	if (action === "add") {
		return parseAddition(tail, capability);
	}
	if (action === "earlier") {
		const groups = earlierPage.exec(tail)?.groups;
		const view = groups?.["view"];
		const cursor = groups?.["cursor"];
		return view === undefined ? undefined : { action, capability, view, ...(cursor === undefined ? {} : { cursor }) };
	}
	if (tail === "") {
		return { action: "read", capability };
	}
	const cursor = formValue(tail, "&cursor=");
	return cursor !== undefined && cursor.length > 0 && cursor.length <= 2048
		? { action: "read", capability, cursor }
		: undefined;
}
