import { parseIdentifier } from "../api/identifiers.ts";
import type { ReplyReceipt } from "../api/types.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import { reviewPlainComment } from "./review-journal.ts";

export function answerInput(value: unknown): Pick<ReplyReceipt, "batchId" | "annotationId" | "text"> {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["batchId", "annotationId", "text"]]);
		const batch = parseIdentifier("batch", fields.get("batchId"));
		const annotation = parseIdentifier("annotation", fields.get("annotationId"));
		if (!batch.ok || !annotation.ok) {
			throw new InputValidationError("Invalid feedback batch or annotation.");
		}
		return { batchId: batch.value, annotationId: annotation.value, text: reviewPlainComment(fields.get("text")) };
	});
}
