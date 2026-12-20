import { describe, expect, it } from "vitest";

import { commentPageSize } from "../../src/protocol/viewer-comments.ts";
import { viewerCommentBodyLimit, viewerCommentInput } from "../../src/server/viewer-comment-input.ts";

const capability = "c".repeat(64);
const operation = "operation_12345678-1234-4234-8234-123456789abc";
const comment = "Please review &pin= here + café";
const pin = { nodeId: "1".repeat(64), position: { x: 0.25, y: 1 } };
const quote = { start: 0, end: 7, digest: "a".repeat(64) };
const add = { operation, comment, revision: "2", capability, action: "add" };
const annotationId = "annotation_12345678-1234-4234-8234-123456789abc";
const deletion = { action: "delete", annotationId, capability, operation, revision: "2" };
const edit = { ...deletion, action: "edit", comment };

describe("earlier quote placement", () => {
	const placement = "a".repeat(64);
	const candidate = { action: "quote-match", capability, placement, index: "0" };
	const range = { start: 1, end: 7 };
	const choice = {
		action: "place-quote",
		capability,
		placement,
		source: "manual",
		range: JSON.stringify(range),
		digest: quote.digest,
	};

	it("accepts a single match index or a confirmed range with a digest", () => {
		expect(viewerCommentInput(new URLSearchParams(candidate).toString())).toStrictEqual({ ...candidate, index: 0 });
		expect(viewerCommentInput(new URLSearchParams(choice).toString())).toStrictEqual({ ...choice, range });
	});

	it.each([
		{ ...candidate, index: "-1" },
		{ ...candidate, index: "1e2" },
		{ ...choice, source: "unknown" },
		{ ...choice, digest: "bad" },
		{ ...choice, range: "{}" },
		{ ...choice, range: "[" },
		{ ...choice, index: "2" },
	])("refuses invalid quotation choices %#", (input) => {
		expect(viewerCommentInput(new URLSearchParams(input).toString())).toBeUndefined();
	});
});

describe("viewer feedback forms", () => {
	const batchId = "batch_12345678-1234-4234-8234-123456789abc";
	const send = { action: "send", capability, operation, revision: "2", annotationIds: annotationId };
	const check = { action: "check-send", capability, batchId };
	const replies = { action: "replies", annotationId, capability };
	const before = "reply_12345678-1234-8234-8234-123456789abc";

	it.each([replies, { ...replies, before }])("accepts a request for replies %j", (fields) => {
		expect(viewerCommentInput(new URLSearchParams(fields).toString())).toStrictEqual(fields);
	});
	const page = Array.from({ length: commentPageSize }, (_, index) =>
		annotationId.replace("12345678", String(commentPageSize - index).padStart(8, "0")),
	);

	it.each([{ annotationIds: [annotationId] }, { annotationIds: page }])(
		"accepts the selected comments in order %j",
		({ annotationIds }) => {
			const fields = { ...send, annotationIds: annotationIds.join(",") };
			expect(viewerCommentInput(new URLSearchParams(fields).toString())).toStrictEqual({
				...send,
				revision: 2,
				annotationIds,
			});
		},
	);

	it("accepts a batch for an explicit check", () => {
		expect(viewerCommentInput(new URLSearchParams(check).toString())).toStrictEqual(check);
	});

	it.each([
		{ ...send, annotationIds: "" },
		{ ...send, annotationIds: [annotationId, annotationId].join(",") },
		{ ...send, annotationIds: [annotationId, operation].join(",") },
		{ ...send, annotationIds: [...page, annotationId].join(",") },
		{ ...send, operation: batchId },
		{ ...send, revision: "0" },
		{ ...send, comment },
		{ ...send, batchId },
		{ ...check, batchId: operation },
		{ ...check, capability: "invalid" },
		{ ...check, action: "retry-send" },
		{ ...check, operation },
		{ ...check, annotationIds: annotationId },
		{ ...replies, annotationId: before },
		{ ...replies, before: annotationId },
		{ ...replies, batchId },
		{ ...replies, before, operation },
	])("rejects malformed feedback fields %j", (fields) => {
		expect(viewerCommentInput(new URLSearchParams(fields).toString())).toBeUndefined();
	});
});

describe("viewer comment forms", () => {
	it.each([deletion, edit])("accepts a comment $action", (fields) => {
		expect(viewerCommentInput(new URLSearchParams(fields).toString())).toStrictEqual({ ...fields, revision: 2 });
	});

	it.each([
		{ ...deletion, comment },
		{ ...deletion, annotationId: operation },
		{ ...deletion, revision: "01" },
		{ ...deletion, action: "edit" },
		{ ...edit, comment: "\u001B" },
		{ ...edit, pin: JSON.stringify(pin) },
		{ ...edit, quote: JSON.stringify(quote) },
		{ ...edit, draftRevision: "1" },
		{ ...add, annotationId },
	])("rejects conflicting or malformed comment fields %j", (fields) => {
		expect(viewerCommentInput(new URLSearchParams(fields).toString())).toBeUndefined();
	});

	it("accepts a full-length comment with a pin and both revisions", () => {
		const maximum = Number.MAX_SAFE_INTEGER;
		const point = { ...pin, position: { x: 1.0000000000000001e-100, y: 1.0000000000000001e-100 } };
		const fields = {
			...add,
			comment: "界".repeat(16_384),
			pin: JSON.stringify(point),
			revision: String(maximum),
			draftRevision: String(maximum),
		};
		const body = new URLSearchParams(fields).toString();
		expect(body.length).toBeLessThanOrEqual(viewerCommentBodyLimit);
		expect(viewerCommentInput(body)).toStrictEqual({
			...fields,
			revision: maximum,
			draftRevision: maximum,
			pin: point,
		});
		expect(viewerCommentInput(`${body}&extra=1`)).toBeUndefined();
	});

	it.each([
		{ ...add, draftRevision: "0" },
		{ ...add, draftRevision: "01" },
		{ ...add, draftRevision: String(2 ** 53) },
		{ ...add, action: "save-draft", draftRevision: "1" },
		{ ...add, action: "save-draft", pin: JSON.stringify(pin), quote: JSON.stringify(quote) },
		{ ...add, action: "discard-draft" },
		{ action: "discard-draft", capability, operation, revision: "-1" },
		{ action: "draft", capability, operation },
		{ action: "earlier-draft", capability, revision: "0" },
		{ action: "earlier-draft", capability, owner: "a".repeat(64) },
	])("rejects invalid draft fields %j", (fields) => {
		expect(viewerCommentInput(new URLSearchParams(fields).toString())).toBeUndefined();
	});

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
