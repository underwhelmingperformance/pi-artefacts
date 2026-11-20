import { parseIdentifier } from "../api/identifiers.ts";
import type { BindingId } from "../api/types.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";

export interface ReviewOwner {
	readonly sessionId: string;
	readonly workspaceId: string;
	readonly bindingId: BindingId;
	readonly branchId: string;
}

export function reviewOwner(value: unknown): ReviewOwner {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["sessionId", "workspaceId", "bindingId", "branchId"]]);
		const binding = parseIdentifier("binding", fields.get("bindingId"));
		if (!binding.ok) {
			throw new InputValidationError("Invalid review owner binding");
		}
		const text = (name: string): string => {
			const field = fields.get(name);
			if (
				typeof field !== "string" ||
				field.length === 0 ||
				field.length > 256 ||
				!field.isWellFormed() ||
				field.split("").some((character) => (character.codePointAt(0) ?? 0) < 32 || character === "\u007F")
			) {
				throw new InputValidationError("Expected bounded review owner identity");
			}
			return field;
		};
		return {
			sessionId: text("sessionId"),
			workspaceId: text("workspaceId"),
			bindingId: binding.value,
			branchId: text("branchId"),
		};
	});
}
