import { describe, expect, it } from "vitest";

import { viewerCommentInput } from "../../src/server/viewer-comment-input.ts";

const capability = "c".repeat(64);
const operation = "operation_12345678-1234-4234-8234-123456789abc";
const comment = "Please review &pin= here + café";
const pin = { nodeId: "1".repeat(64), position: { x: 0.25, y: 1 } };
const quote = { start: 0, end: 7, digest: "a".repeat(64) };
const add = { operation, comment, revision: "2", capability, action: "add" };

describe("viewer comment forms", () => {
	it.each([
		{ label: "whole artefact", fields: add, target: {} },
		{ label: "element", fields: { pin: JSON.stringify(pin), ...add }, target: { pin } },
		{ label: "text", fields: { quote: JSON.stringify(quote), ...add }, target: { quote } },
	])("accepts the $label submission in any field order", ({ fields, target }) => {
		expect(viewerCommentInput(new URLSearchParams(fields).toString())).toStrictEqual({
			action: "add",
			capability,
			operation,
			comment,
			revision: 2,
			...target,
		});
	});

	it.each([
		{ quote: JSON.stringify(quote), pin: JSON.stringify(pin) },
		{ quote: JSON.stringify({ ...quote, exact: "forged" }) },
		{ quote: JSON.stringify({ start: 0, end: 7 }) },
		{ quote: JSON.stringify({ ...quote, digest: "changed" }) },
		{ quote: JSON.stringify({ start: 1 }) },
		{ quote: JSON.stringify({ start: "1", end: 2 }) },
		{ quote: JSON.stringify({ start: -1, end: 2 }) },
		{ quote: JSON.stringify({ start: 1, end: 1 }) },
		{ quote: JSON.stringify({ start: 2, end: 1 }) },
		{ quote: JSON.stringify({ start: 1, end: 1.5 }) },
		{ quote: JSON.stringify({ start: 1, end: 2 ** 53 }) },
		{ quote: "{" },
	])("rejects a malformed or conflicting text target %j", (fields) => {
		expect(viewerCommentInput(new URLSearchParams({ ...add, ...fields }).toString())).toBeUndefined();
	});

	it.each(["&action=add", "&comment=other", "&extra=1", "&", "&pin=%ff", "&quote=%ff", "&p%69n=1"])(
		"rejects a duplicate, unknown or malformed field %s",
		(suffix) => {
			const body = new URLSearchParams({ action: "add", capability, operation, revision: "2", comment });
			expect(viewerCommentInput(body.toString() + suffix)).toBeUndefined();
		},
	);
});
