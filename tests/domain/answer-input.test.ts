import { describe, expect, it } from "vitest";

import { answerInput } from "../../src/domain/answer-input.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";

const request = {
	batchId: "batch_22222222-2222-4222-8222-222222222222",
	annotationId: "annotation_33333333-3333-4333-8333-333333333333",
	text: "😀".repeat(8192),
};

describe("feedback answers", () => {
	it("copies the exact recipient and text at the UTF-16 limit", () => {
		const input = { ...request };
		const answer = answerInput(input);
		input.text = "changed";
		expect(answer).toStrictEqual(request);
	});

	it.each([
		{ batchId: request.annotationId },
		{ annotationId: request.batchId },
		{ bindingId: "binding_11111111-1111-4111-8111-111111111111" },
		{ replyId: "reply_11111111-1111-4111-8111-111111111111" },
		{ text: "" },
		{ text: "a\tb" },
		{ text: "\uD800" },
		{ text: `${request.text}x` },
	])("rejects an invalid answer %#", (change) => {
		expect(() => answerInput({ ...request, ...change })).toThrow(InputValidationError);
	});
});
