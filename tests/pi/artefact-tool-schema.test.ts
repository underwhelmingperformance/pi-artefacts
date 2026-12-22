import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";

import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { TuiMainScreen } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, expectTypeOf, it } from "vitest";

import type { FileInfo, WireFileInput } from "../../src/api/types.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { artefactToolRendering } from "../../src/pi/artefact-tool-rendering.ts";
import {
	artefactToolOutputSchema,
	artefactToolParameters,
	readInstructions,
	validateArtefactToolInput,
	validateArtefactToolOutput,
} from "../../src/pi/artefact-tool-schema.ts";
import type { ArtefactToolInput, ArtefactToolOutput } from "../../src/pi/artefact-tool-schema.ts";
import { loadSdkPublicExport } from "./artefact-tool-fixture.ts";
import { captureTerminal } from "./interactive-terminal-fixture.ts";

const operationId = "operation_11800000-0000-8000-8000-000000000001";
const bindingId = "binding_11800000-0000-8000-8000-000000000001";
const artefactId = "artefact_11800000-0000-8000-8000-000000000001";
const generation = "generation_11800000-0000-8000-8000-000000000001";
const recipient = {
	batchId: "batch_11800000-0000-8000-8000-000000000001",
	annotationId: "annotation_11800000-0000-8000-8000-000000000001",
};
const answer = { action: "answer", ...recipient, text: "Done.\nThank you 😀" };
const reply = {
	operationId,
	bindingId,
	...recipient,
	replyId: "reply_11800000-0000-8000-8000-000000000001",
	text: answer.text,
};
const binding = {
	id: bindingId,
	artefactId,
	generation,
	draft: {
		id: "draft_11800000-0000-8000-8000-000000000001",
		directory: "/store/drafts/authoring",
		entryFile: "index.html",
	},
	feedback: { kind: "pi", sessionId: "session", bindingId },
};
const summary = {
	id: artefactId,
	format: "html",
	title: "Catalogue title",
	description: "Catalogue description",
	workspaceId: "workspace",
	sessionId: "session",
	versionCount: 0,
};
const receipt = {
	operationId,
	binding,
	registry: { status: "recorded", recordId: "record", persistence: "session-managed" },
};
const operation = {
	operationId,
	origin: { sessionId: "session", consumerId: "artefact-tool" },
	requestDigest: "a".repeat(64),
	kind: "create",
	status: "committed",
	receipt,
};
const version = {
	ref: { artefactId, version: 1 },
	title: "Published",
	versionDescription: "First",
	createdAt: "2026-01-01T00:00:00.000Z",
	sha256: "a".repeat(64),
	libraryBundleId: "b".repeat(64),
	files: [{ path: "index.html", mediaType: "text/html", bytes: 0, sha256: "c".repeat(64) }],
};
const publication = { ...receipt, version };
const desktop = { width: 1280, height: 800 };
const mobile = { width: 390, height: 844 };
const image = { mediaType: "image/png", bytes: 512, sha256: "d".repeat(64), path: "/store/check.png" };
const shot = { viewport: desktop, scheme: "dark", image };
const diagnostic = { kind: "console-error", message: "Error", viewport: mobile, scheme: "light" };
const partial = {
	status: "incomplete",
	ref: version.ref,
	shots: [shot],
	diagnostics: [diagnostic],
	omittedDiagnostics: 1,
	heights: [desktop],
};
const complete = {
	...partial,
	status: "complete",
	shots: [desktop, mobile].flatMap((viewport) =>
		["light", "dark"].map((scheme) => ({
			viewport,
			scheme,
			image: { ...image, path: `/store/${viewport.width}-${scheme}.png` },
		})),
	),
	heights: [desktop, { width: 390, height: 1700 }],
};
const unavailable = { status: "unavailable", ref: version.ref, reason: "No browser installed." };
const read = { version, files: [{ info: version.files[0], content: { kind: "utf8", text: "" } }], truncated: false };
const viewerUrl = `http://127.0.0.1:12345/p/${"a".repeat(64)}/viewer`;
const opened = {
	kind: "version",
	ref: version.ref,
	title: "Map",
	access: "read-only",
	launch: "opened",
	execution: { status: "inert" },
};
const versionInstruction = 'Use /artefacts list {"scope":"global"} and choose Version history.';
const bindingInstruction = "Use /artefacts open and choose the publication on this branch.";
const galleryOpened = { kind: "gallery", launch: "opened" };
const galleryInstruction = "In the Pi TUI, type /artefacts gallery workspace. A browser opener must be available.";
const versionCursor = JSON.stringify({ context: "a".repeat(64), generation: "b".repeat(64), after: 1 });
const failure = {
	schemaVersion: 1,
	ok: false,
	error: { code: "missing", message: "Missing", retryable: false, operationId },
};
const state: { check?: (schema: unknown, value: unknown) => boolean } = {};
function hasCheck(value: unknown): value is { readonly Check: (schema: unknown, input: unknown) => boolean } {
	return typeof value === "object" && value !== null && "Check" in value && typeof value.Check === "function";
}
function check(schema: unknown, value: unknown): boolean {
	assert.ok(state.check !== undefined);
	return state.check(schema, value);
}

describe("artefact tool portable schemas", () => {
	beforeAll(async () => {
		const value = await loadSdkPublicExport("typebox", "./value");
		assert.ok(hasCheck(value));
		state.check = value.Check;
	});

	it("distinguishes publication sources and optional fields in the wire input", () => {
		expectTypeOf<{
			readonly action: "publish";
			readonly bindingId: string;
			readonly expectedBindingGeneration: string;
			readonly versionDescription: string;
			readonly source:
				| { readonly kind: "draft"; readonly draftId: string }
				| { readonly kind: "files"; readonly files: readonly WireFileInput[] };
			readonly base_version?: number;
			readonly title?: string;
			readonly app_data?: boolean;
			readonly operation_id?: string;
		}>().toEqualTypeOf<Extract<ArtefactToolInput, { action: "publish" }>>();
	});

	it("distinguishes read content from version metadata in validated output", () => {
		const output: unknown = { schemaVersion: 1, ok: true, action: "read", value: read };
		validateArtefactToolOutput(output);
		expectTypeOf(output).toEqualTypeOf<ArtefactToolOutput>();
		type Read = Extract<typeof output, { action: "read" }>["value"];
		expectTypeOf<Read["version"]["files"]>().toEqualTypeOf<readonly FileInfo[]>();
		expectTypeOf<Read["files"]>().toEqualTypeOf<
			readonly { readonly info: FileInfo; readonly content: WireFileInput["content"] }[]
		>();
	});

	it("applies the UTF-16 limit to reply receipts even when the code point count fits", () => {
		const value = { ...reply, text: "😀".repeat(8193) };
		expect(() => {
			validateArtefactToolOutput({ schemaVersion: 1, ok: true, action: "answer", value });
		}).toThrow(InputValidationError);
	});

	it("rejects nested output proxies", () => {
		const files = new Proxy(read.files, {});
		expect(() => {
			validateArtefactToolOutput({ schemaVersion: 1, ok: true, action: "read", value: { ...read, files } });
		}).toThrow(InputValidationError);
	});

	it.each([
		{ ...partial, shots: [shot, shot] },
		{ ...partial, heights: [desktop, desktop] },
		{ ...partial, diagnostics: [{ ...diagnostic, message: "😀".repeat(257) }] },
	])("rejects duplicate check evidence or excessive UTF-8 diagnostic text %#", (value) => {
		expect(() => {
			validateArtefactToolOutput({ schemaVersion: 1, ok: true, action: "check", value });
		}).toThrow(InputValidationError);
	});

	it("limits a check report to 50 diagnostics", () => {
		const value = { ...partial, diagnostics: Array.from({ length: 51 }, () => diagnostic) };
		const output = { schemaVersion: 1, ok: true, action: "check", value };
		expect(check(artefactToolOutputSchema, output)).toBe(false);
		expect(() => {
			validateArtefactToolOutput(output);
		}).toThrow(InputLimitError);
	});

	it("detaches the validated version from the caller's input", () => {
		const ref = { artefactId, version: 1 };
		const input = validateArtefactToolInput({ action: "read", target: { kind: "version", ref } });
		ref.version = 2;
		expect(input).toStrictEqual({ action: "read", target: { kind: "version", ref: { artefactId, version: 1 } } });
	});

	it("captures gallery fields even when the caller supplies a disguised Map", () => {
		const target = { kind: "gallery", scope: "session" };
		const disguised = Object.assign(new Map(), target);
		Object.setPrototypeOf(disguised, Object.prototype);
		expect(validateArtefactToolInput({ action: "open", target: disguised, viewer: "static" })).toStrictEqual({
			action: "open",
			target,
			viewer: "static",
		});
	});

	it("rejects nested proxies before dispatch can read different values", () => {
		const ref = new Proxy(
			{ artefactId, version: 1 },
			{
				get(): never {
					throw new Error("Unexpected property read");
				},
			},
		);
		expect(() => {
			validateArtefactToolInput({ action: "read", target: { kind: "version", ref } });
		}).toThrow(InputValidationError);
	});

	it.each([
		{ action: "create", format: "html", title: "Title 😀", description: "Description" },
		{ action: "create", format: "html", title: "", description: "", operation_id: operationId },
		{ action: "attach", ref: { artefactId, version: 1 }, mode: "reference" },
		{ action: "attach", ref: { artefactId, version: 1 }, mode: "copy", operation_id: operationId },
		{ action: "checkout", bindingId, expectedBindingGeneration: generation, ref: { artefactId, version: 2 } },
		{ action: "check", ref: version.ref },
		{ action: "check", ref: version.ref, scroll: 0 },
		{ action: "check", ref: version.ref, scroll: Number.MAX_SAFE_INTEGER },
		answer,
		{ ...answer, text: "😀".repeat(8192), operation_id: operationId },
		{ action: "versions", artefactId },
		{ action: "versions", artefactId, limit: 100, cursor: versionCursor },
		{
			action: "publish",
			bindingId,
			expectedBindingGeneration: generation,
			versionDescription: "First",
			source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>😀</h1>" } }] },
		},
		{
			action: "publish",
			bindingId,
			expectedBindingGeneration: generation,
			versionDescription: "Next",
			base_version: 1,
			source: { kind: "draft", draftId: binding.draft.id },
			operation_id: operationId,
		},
		{ action: "open", target: { kind: "binding", bindingId }, viewer: "static" },
		{ action: "open", target: { kind: "gallery", scope: "global" }, viewer: "static" },
		{ action: "open", target: { kind: "version", ref: { artefactId, version: 1 } }, viewer: "static", launch: true },
		{ action: "open", target: { kind: "version", ref: { artefactId, version: 1 } }, viewer: "static", launch: false },
		{ action: "read", target: { kind: "binding", bindingId } },
		...["all", "text", "base64"].map((content) => ({
			action: "read",
			target: { kind: "binding", bindingId },
			content,
		})),
		{ action: "read", target: { kind: "binding", bindingId }, paths: ["\u2028"] },
		{
			action: "read",
			target: { kind: "version", ref: { artefactId, version: 1 } },
			paths: ["index.html"],
			limitBytes: 0,
		},
		{ action: "list", scope: "session" },
		{ action: "list", scope: "workspace", query: "Title", limit: 100 },
		{ action: "list", scope: "global", cursor: "opaque", limit: 1 },
		{ action: "bindings" },
		{ action: "operations" },
		{ action: "bindings", limit: 100, cursor: "opaque_cursor" },
		{ action: "operations", limit: 50, status: "committed", cursor: "opaque_cursor" },
		{ action: "operation", operation_id: operationId },
		{ action: "reconcile", operation_id: operationId },
	])("accepts implemented input with the released TypeBox checker %#", (input) => {
		expect(check(artefactToolParameters, input)).toBe(true);
		expect(() => {
			validateArtefactToolInput(input);
		}).not.toThrow();
	});

	it.each([
		{ action: "answer", ...recipient },
		{ action: "check" },
		{ action: "check", ref: { artefactId, version: 0 } },
		{ action: "check", ref: version.ref, operation_id: operationId },
		{ action: "check", ref: version.ref, scroll: -1 },
		{ action: "check", ref: version.ref, scroll: 0.5 },
		{ action: "check", ref: version.ref, scroll: Number.MAX_SAFE_INTEGER + 1 },
		{ ...answer, batchId: bindingId },
		{ ...answer, annotationId: recipient.batchId },
		{ ...answer, bindingId },
		{ ...answer, replyId: reply.replyId },
		{ ...answer, operation_id: "invalid" },
		{ ...answer, text: "" },
		{ ...answer, text: "a\rb" },
		{ ...answer, text: "a\u009F" },
		{ ...answer, text: "x".repeat(16_385) },
		{ action: "versions" },
		{ action: "versions", artefactId: "bad" },
		{ action: "versions", artefactId, limit: 0 },
		{ action: "versions", artefactId, limit: 101 },
		{ action: "versions", artefactId, limit: 1.5 },
		{ action: "versions", artefactId, cursor: "x".repeat(1025) },
		{ action: "versions", artefactId, operation_id: operationId },
		{ action: "versions", artefactId, status: "committed" },
		{ action: "versions", artefactId, signal: {} },
		{ action: "versions", artefactId, extra: true },
		{ action: "publish" },
		{
			action: "publish",
			bindingId,
			expectedBindingGeneration: generation,
			versionDescription: "First",
			source: { kind: "files", files: [] },
		},
		{ action: "read", target: { kind: "binding", bindingId }, paths: [""] },
		{ action: "read", target: { kind: "binding", bindingId }, content: "binary" },
		{ action: "read" },
		{ action: "read", target: { kind: "binding", bindingId }, limitBytes: -1 },
		{ action: "read", target: { kind: "binding", bindingId }, limitBytes: 16 * 1024 * 1024 + 1 },
		{ action: "read", target: { kind: "draft", draftId: binding.draft.id } },
		{ action: "read", target: { kind: "binding", bindingId }, signal: {} },
		{
			action: "publish",
			bindingId,
			expectedBindingGeneration: generation,
			versionDescription: "",
			source: { kind: "files", files: [{ path: "index.html", content: { kind: "bytes", data: [] } }] },
		},
		{ action: "open" },
		{ action: "open", target: { kind: "gallery", scope: "invalid" }, viewer: "static" },
		{ action: "open", target: { kind: "gallery", scope: "global", bindingId }, viewer: "static" },
		{ action: "read", target: { kind: "gallery", scope: "global" } },
		{ action: "open", target: { kind: "binding", bindingId }, viewer: "locked" },
		{ action: "open", target: { kind: "binding", bindingId }, viewer: "browser" },
		{ action: "open", target: { kind: "binding", bindingId }, viewer: "static", launch: "true" },
		{ action: "open", target: { kind: "binding", bindingId }, viewer: "static", operation_id: operationId },
		{ action: "open", target: { kind: "binding", bindingId }, viewer: "static", path: "/tmp/source.html" },
		{ action: "list" },
		{ action: "list", scope: "branch" },
		{ action: "list", scope: "global", operation_id: operationId },
		{ action: "list", scope: "global", bindingId },
		{ action: "list", scope: "global", signal: {} },
		{ action: "list", scope: "global", query: "x".repeat(1025) },
		{ action: "list", scope: "global", cursor: "x".repeat(1025) },
		{ action: "list", scope: "global", limit: 0 },
		{ action: "list", scope: "global", limit: 101 },
		{ action: "list", scope: "global", limit: 1.5 },
		{ action: "create", format: "markdown", title: "", description: "" },
		{ action: "create", format: "html", title: "", description: "", feedback: "consumer" },
		{ action: "attach", mode: "copy", ref: { artefactId, version: 0 } },
		{ action: "checkout", bindingId, expectedBindingGeneration: "bad", ref: { artefactId, version: 1 } },
		{ action: "bindings", cursor: "invalid cursor" },
		{ action: "bindings", limit: 0 },
		{ action: "bindings", limit: 101 },
		{ action: "bindings", status: "committed" },
		{ action: "operations", status: "invalid" },
		{ action: "operations", cursor: "x".repeat(257) },
		{ action: "operations", signal: {} },
		{ action: "operation" },
		{ action: "reconcile", operation_id: "bad" },
	])("rejects unsupported or malformed input with both checkers %#", (input) => {
		expect(check(artefactToolParameters, input)).toBe(false);
		expect(() => {
			validateArtefactToolInput(input);
		}).toThrow(InputValidationError);
	});

	it.each([
		{ schemaVersion: 1, ok: true, action: "answer", value: reply },
		...[complete, partial, unavailable].map((value) => ({ schemaVersion: 1, ok: true, action: "check", value })),
		{ schemaVersion: 1, ok: true, action: "create", value: receipt },
		{ schemaVersion: 1, ok: true, action: "attach", value: receipt },
		{ schemaVersion: 1, ok: true, action: "checkout", value: receipt },
		{ schemaVersion: 1, ok: true, action: "bindings", value: { items: [binding] } },
		{ schemaVersion: 1, ok: true, action: "operations", value: { items: [operation] } },
		{ schemaVersion: 1, ok: true, action: "bindings", value: { items: [binding], nextCursor: "opaque_cursor" } },
		{ schemaVersion: 1, ok: true, action: "operations", value: { items: [operation], nextCursor: "opaque_cursor" } },
		{ schemaVersion: 1, ok: true, action: "operation", value: operation },
		{ schemaVersion: 1, ok: true, action: "reconcile", value: operation },
		{ schemaVersion: 1, ok: true, action: "versions", value: { items: [] } },
		{ schemaVersion: 1, ok: true, action: "versions", value: { items: [version], nextCursor: versionCursor } },
		{ schemaVersion: 1, ok: true, action: "publish", value: publication },
		{ schemaVersion: 1, ok: true, action: "read", value: read },
		{ schemaVersion: 1, ok: true, action: "open", value: opened },
		...["not-requested", "failed"].map((launch) => ({
			schemaVersion: 1,
			ok: true,
			action: "open",
			value: { ...opened, launch, instruction: versionInstruction },
		})),
		{ schemaVersion: 1, ok: true, action: "open", value: galleryOpened },
		...["not-requested", "failed", "unavailable"].map((launch) => ({
			schemaVersion: 1,
			ok: true,
			action: "open",
			value: { kind: "gallery", launch, instruction: galleryInstruction },
		})),
		{
			schemaVersion: 1,
			ok: true,
			action: "read",
			value: {
				version,
				files: [],
				truncated: true,
				omitted: [{ path: "index.html", reason: "byte-limit" }],
				next: readInstructions,
			},
		},
		{ schemaVersion: 1, ok: true, action: "list", value: { items: [] } },
		{ schemaVersion: 1, ok: true, action: "list", value: { items: [summary], nextCursor: "opaque" } },
		{
			schemaVersion: 1,
			ok: true,
			action: "list",
			value: { items: [{ ...summary, head: { artefactId, version: 2 }, versionCount: 2 }] },
		},
		failure,
	])("validates serialised output with the released TypeBox checker %#", (output) => {
		const serialised = JSON.stringify(output);
		const wire: unknown = JSON.parse(serialised);
		expect(check(artefactToolOutputSchema, wire)).toBe(true);
		expect(() => {
			validateArtefactToolOutput(wire);
		}).not.toThrow();
	});

	it.each([
		{ schemaVersion: 1, ok: true, action: "answer", value: { ...reply, replyId: bindingId } },
		{ schemaVersion: 1, ok: true, action: "answer", value: { ...reply, text: "\t" } },
		{ schemaVersion: 1, ok: true, action: "answer", value: { ...reply, extra: true } },
		...[
			{ ...partial, status: "complete" },
			{ ...partial, status: "failed" },
			{ ...partial, omittedDiagnostics: -1 },
			{ ...partial, diagnostics: [{ ...diagnostic, kind: "unknown" }] },
			{ ...partial, shots: [{ ...shot, png: [1, 2] }] },
			{ ...partial, shots: [{ ...shot, viewport: { width: 390, height: 800 } }] },
			{ ...partial, shots: [{ ...shot, image: { ...image, assetUrl: "https://example.org" } }] },
			{ ...partial, shots: [{ ...shot, image: { ...image, sha256: "bad" } }] },
			{ ...partial, shots: [{ ...shot, image: { ...image, path: "" } }] },
			{ ...unavailable, shots: [] },
		].map((value) => ({ schemaVersion: 1, ok: true, action: "check", value })),
		{ schemaVersion: 1, ok: true, action: "create", value: { ...receipt, extra: true } },
		{ schemaVersion: 1, ok: true, action: "bindings", value: { items: [{ ...binding, generation: "bad" }] } },
		{
			schemaVersion: 1,
			ok: true,
			action: "create",
			value: { ...receipt, binding: { ...binding, draft: { ...binding.draft, entryFile: "index.md" } } },
		},
		{ schemaVersion: 1, ok: true, action: "operation", value: { ...operation, kind: "publish" } },
		{ schemaVersion: 1, ok: true, action: "operations", value: { items: [{ ...operation, status: "unknown" }] } },
		{ schemaVersion: 1, ok: true, action: "bindings", value: { items: [], nextCursor: "x".repeat(257) } },
		{ schemaVersion: 1, ok: true, action: "create" },
		...[
			{ items: [{ ...version, extra: true }] },
			{ items: [{ ...version, ref: { ...version.ref, extra: true } }] },
			{ items: [{ ...version, files: [{ ...version.files[0], extra: true }] }] },
			{ items: [{ ...version, sha256: "invalid" }] },
			{ items: [{ ...version, createdAt: "yesterday" }] },
			{ items: [{ ...version, libraryBundleId: "invalid" }] },
			{ items: [], nextCursor: "x".repeat(1025) },
			{ items: [], extra: true },
		].map((value) => ({ schemaVersion: 1, ok: true, action: "versions", value })),
		{ schemaVersion: 1, ok: true, action: "publish", value: receipt },
		...[
			{ ...opened, access: "granted" },
			{ ...opened, url: viewerUrl },
			{ ...opened, viewerId: "viewer" },
			{ ...opened, launch: "failed" },
			{ ...opened, launch: "not-requested", instruction: bindingInstruction },
			{ ...opened, url: "https://example.com/viewer" },
			{ ...opened, url: new URL("gallery", viewerUrl).href },
			{ ...galleryOpened, url: new URL("gallery", viewerUrl).href },
			{ kind: "gallery", launch: "failed" },
			{ kind: "gallery", launch: "not-requested", instruction: new URL("gallery", viewerUrl).href },
			{ ...galleryOpened, instruction: galleryInstruction },
			{ ...opened, launch: true },
			{ ...opened, execution: { status: "locked" } },
			{ ...opened, execution: { status: "inert", reason: viewerUrl } },
			{ ...opened, operationId },
			{ ...opened, extra: true },
			{ url: viewerUrl, launch: opened.launch, execution: opened.execution },
		].map((value) => ({ schemaVersion: 1, ok: true, action: "open", value })),
		{ schemaVersion: 1, ok: true, action: "read", value: { ...read, truncated: "yes" } },
		{ schemaVersion: 1, ok: true, action: "read", value: { version, files: [], truncated: true } },
		{
			schemaVersion: 1,
			ok: true,
			action: "read",
			value: {
				version,
				files: [],
				truncated: true,
				omitted: [{ path: "index.html", reason: "invalid" }],
				next: readInstructions,
			},
		},
		{ schemaVersion: 1, ok: true, action: "read", value: { ...read, files: [{ info: version.files[0], data: [] }] } },
		{
			schemaVersion: 1,
			ok: true,
			action: "read",
			value: { ...read, files: [{ info: version.files[0], content: { kind: "base64", data: "-_==" } }] },
		},
		...[
			{ items: [{ ...summary, id: "bad" }] },
			{ items: [{ ...summary, format: "markdown" }] },
			{ items: [{ ...summary, versionCount: -1 }] },
			{ items: [{ ...summary, workspaceId: undefined }] },
			{ items: [{ ...summary, sessionId: undefined }] },
			{ items: [{ ...summary, bindingId }] },
			{ items: [{ ...summary, head: { artefactId, version: 0 } }] },
			{ items: [], nextCursor: "x".repeat(1025) },
			{ items: [], extra: true },
		].map((value) => ({ schemaVersion: 1, ok: true, action: "list", value })),
		{ ...failure, error: { ...failure.error, cause: "internal-error" } },
	])("rejects invalid structured output with both checkers %#", (output) => {
		expect(check(artefactToolOutputSchema, output)).toBe(false);
		expect(() => {
			validateArtefactToolOutput(output);
		}).toThrow(InputValidationError);
	});

	it.each([
		{ action: "bindings", item: binding },
		{ action: "operations", item: operation },
		{ action: "versions", item: version },
		{ action: "list", item: summary },
	])("rejects excessive $action page counts with the portable schema and a typed limit", ({ action, item }) => {
		const output = {
			schemaVersion: 1,
			ok: true,
			action,
			value: { items: Array.from({ length: 101 }, () => item) },
		};
		expect(check(artefactToolOutputSchema, output)).toBe(false);
		expect(() => {
			validateArtefactToolOutput(output);
		}).toThrow(InputLimitError);
	});

	it.each([
		{ files: Array.from({ length: 10_000 }, (_, index) => ({ ...version.files[0], path: `file-${index}.txt` })) },
		{ files: [{ ...version.files[0], bytes: Number.MAX_SAFE_INTEGER }] },
	])("keeps version metadata bounds independent of wire payload defaults %#", ({ files }) => {
		const output = {
			schemaVersion: 1,
			ok: true,
			action: "publish",
			value: { ...publication, version: { ...version, files } },
		};
		expect(check(artefactToolOutputSchema, output)).toBe(true);
		expect(() => {
			validateArtefactToolOutput(output);
		}).not.toThrow();
	});

	it.each([
		{ files: Array.from({ length: 10_001 }, () => version.files[0]), error: InputLimitError },
		{ files: [{ ...version.files[0], bytes: Number.MAX_SAFE_INTEGER + 1 }], error: InputValidationError },
	])("rejects version metadata above its independent bounds %#", ({ files, error }) => {
		const output = {
			schemaVersion: 1,
			ok: true,
			action: "publish",
			value: { ...publication, version: { ...version, files } },
		};
		expect(check(artefactToolOutputSchema, output)).toBe(false);
		expect(() => {
			validateArtefactToolOutput(output);
		}).toThrow(error);
	});

	it("bounds returned wire file counts independently of version metadata", () => {
		const files = Array.from({ length: 201 }, (_, index) => ({ ...version.files[0], path: `file-${index}.txt` }));
		const output = {
			schemaVersion: 1,
			ok: true,
			action: "read",
			value: {
				version: { ...version, files },
				files: files.map((info) => ({ info, content: { kind: "utf8", text: "" } })),
				truncated: false,
			},
		};
		expect(check(artefactToolOutputSchema, output)).toBe(false);
		expect(() => {
			validateArtefactToolOutput(output);
		}).toThrow(InputLimitError);
	});

	it("rejects excessive read path counts with the portable schema and a typed limit", () => {
		const input = {
			action: "read",
			target: { kind: "binding", bindingId },
			paths: Array.from({ length: 201 }, () => "index.html"),
		};
		expect(check(artefactToolParameters, input)).toBe(false);
		expect(() => {
			validateArtefactToolInput(input);
		}).toThrow(InputLimitError);
	});

	it("bounds aggregate read output bytes beyond its per-file schema limits", () => {
		const oversized = {
			schemaVersion: 1,
			ok: true,
			action: "read",
			value: {
				version,
				truncated: false,
				files: [
					{ info: version.files[0], content: { kind: "utf8", text: "x".repeat(8 * 1024 * 1024 + 1) } },
					{
						info: { ...version.files[0], path: "other.txt" },
						content: { kind: "utf8", text: "y".repeat(8 * 1024 * 1024) },
					},
				],
			},
		};
		expect(() => {
			validateArtefactToolOutput(oversized);
		}).toThrow(InputLimitError);
	});

	it("rejects accessor fields after hooks without invoking them", () => {
		let accessed = false;
		const input = Object.defineProperty({ action: "bindings" }, "action", {
			enumerable: true,
			get() {
				accessed = true;
				return "bindings";
			},
		});
		expect(() => {
			validateArtefactToolInput(input);
		}).toThrow(InputValidationError);
		expect(accessed).toBe(false);
	});
});

describe("artefact tool display", () => {
	const pendingReceipt = { ...receipt, registry: { status: "pending", reason: "unrecorded", recordId: "internal" } };

	const recovered = {
		...operation,
		kind: "publish",
		receipt: { ...publication, version: { ...version, title: "A publication with a long title about 👩‍💻\u{1D173}" } },
	};
	const saved = String.raw`Published locally · A publication with a long title about 👩‍💻\u{1d173} · v1 · Conversation updated`;

	it.each([
		{ action: "operation", value: recovered, lines: [`Artefact  ${saved}`] },
		{ action: "reconcile", value: recovered, lines: [`Artefact  ${saved}`] },
		{
			action: "operations",
			value: { items: [recovered] },
			lines: ["Artefact  This session · 1 operation · Ask Pi to inspect an operation", saved],
		},
	])("shows the full publication title in expanded $action output", ({ action, value, lines }) => {
		initTheme("dark");
		const ui = new TuiMainScreen(captureTerminal(140, 24).terminal);
		const component = new ToolExecutionComponent(
			"artefact",
			"tool",
			{ action },
			{},
			artefactToolRendering,
			ui,
			"/fixture",
		);
		const result = { schemaVersion: 1, ok: true, action, value };
		component.updateResult({
			isError: false,
			content: [{ type: "text", text: JSON.stringify(result) }],
			details: { result },
		});
		component.setExpanded(true);
		expect(
			component
				.render(140)
				.map((line) => stripVTControlCharacters(line).trim())
				.filter(Boolean),
		).toStrictEqual(lines);
	});

	it.each([
		{
			action: "reconcile",
			value: { ...operation, receipt: pendingReceipt },
			display: "Draft saved · Conversation update pending · Ask Pi to reconcile it.",
		},
		{
			action: "operation",
			value: { ...operation, receipt: pendingReceipt },
			display: "Draft saved · Conversation update pending · Ask Pi to reconcile it.",
		},
		{
			action: "check",
			value: unavailable,
			display:
				"Checks unavailable · v1 · No browser installed. If Chromium is missing, run pnpm exec playwright-core install chromium in the extension checkout.",
		},
		{
			action: "check",
			value: { ...complete, omittedDiagnostics: 0, diagnostics: [] },
			display: "v1 · 4 layouts checked · No issues found",
		},
		{
			action: "publish",
			value: {
				...publication,
				version: {
					...version,
					title: "Eclipse",
					versionDescription: "Marked the corona",
					appData: true,
					ref: { ...version.ref, version: 2 },
				},
			},
			display:
				"Published locally · Eclipse · v2 · Marked the corona · Document access needs approval for each run · Open with /artefacts",
		},
		{ action: "answer", value: reply, display: "Replied to “Why?” on v1 · Done. Thank you 😀" },
		{
			action: "check",
			value: partial,
			display: "v1 · 4 layouts attempted · at least 1 with issues · Failure details unavailable. Retry the page check.",
		},
		{
			action: "check",
			value: { ...complete, omittedDiagnostics: 0, diagnostics: [diagnostic, diagnostic] },
			display: "v1 · 4 layouts checked · 1 with issues · 390×844 light · Check the page script.",
		},
		{ action: "open", value: opened, display: "Map · v1 · Read-only · Browser launch requested" },
		{
			action: "open",
			value: { ...opened, kind: "binding", access: "comment-controls" },
			display: "Map · v1 · Comment controls · Browser launch requested",
		},
		{ action: "open", value: galleryOpened, display: "Read-only library · Browser launch requested" },
		{
			action: "open",
			value: { kind: "gallery", launch: "failed", instruction: galleryInstruction },
			display: `Read-only library · Browser launch failed · ${galleryInstruction}`,
		},
		{
			action: "open",
			value: { kind: "gallery", launch: "unavailable", instruction: galleryInstruction },
			display: `Read-only library · Browser launch unavailable · ${galleryInstruction}`,
		},
		{
			action: "bindings",
			value: { items: [binding] },
			display: "This branch · 1 artefact · Ask Pi to publish a draft.",
		},
		{
			action: "bindings",
			value: { items: [binding, { ...binding, selectedVersion: version.ref }] },
			display: "This branch · 2 artefacts · Open with /artefacts",
		},
		{
			action: "check",
			value: {
				...partial,
				omittedDiagnostics: 1,
				diagnostics: [
					...Array.from({ length: 49 }, () => ({
						kind: "console-warning",
						message: "Missing label",
						viewport: desktop,
						scheme: "light",
					})),
					{ kind: "load-timeout", message: "Timeout", viewport: mobile, scheme: "dark" },
				],
			},
			display:
				"v1 · 4 layouts attempted · at least 2 with issues · 390×844 dark · Page load timed out. Check page startup and retry.",
		},
	])("renders saved $action results in Pi %#", ({ action, value, display }) => {
		initTheme("dark");
		const ui = new TuiMainScreen(captureTerminal(160, 24).terminal);
		const component = new ToolExecutionComponent(
			"artefact",
			"tool",
			{ action },
			{},
			artefactToolRendering,
			ui,
			"/fixture",
		);
		const result = { schemaVersion: 1, ok: true, action, value };
		component.updateResult({
			isError: false,
			content: [{ type: "text", text: JSON.stringify(result) }],
			details: { result, subject: { text: "Why?", version: 1 } },
		});
		expect(
			component
				.render(160)
				.map((line) => stripVTControlCharacters(line).trim())
				.filter(Boolean),
		).toStrictEqual([`Artefact  ${display}`]);
	});

	it.each([
		{
			kind: "version",
			advice: versionInstruction,
			displayed: "Check your browser setup and ask Pi to reopen this version.",
		},
		{
			kind: "binding",
			advice: bindingInstruction,
			displayed: "Use /artefacts and choose the publication on this branch.",
		},
	])("offers a way to retry a failed $kind launch", ({ kind, advice, displayed }) => {
		initTheme("dark");
		const ui = new TuiMainScreen(captureTerminal(140, 24).terminal);
		const component = new ToolExecutionComponent(
			"artefact",
			"tool",
			{ action: "open" },
			{},
			artefactToolRendering,
			ui,
			"/fixture",
		);
		const result = {
			schemaVersion: 1,
			ok: true,
			action: "open",
			value: { ...opened, kind, launch: "failed", instruction: advice },
		};
		component.updateResult({
			isError: false,
			content: [{ type: "text", text: JSON.stringify(result) }],
			details: { result },
		});
		const heading = `Artefact  Map · v1 · Read-only · Browser launch failed · ${displayed}`;
		const lines = () =>
			component
				.render(140)
				.map((line) => stripVTControlCharacters(line).trim())
				.filter(Boolean);
		expect(lines()).toStrictEqual([heading]);
		component.setExpanded(true);
		expect(lines()).toStrictEqual([heading, "Scripts are off."]);
	});

	it.each([
		{ comment: "Can you fix https://example.com/logo.svg?", display: "Can you fix https://example.com/logo.svg?" },
		{ comment: `Can you fix ${viewerUrl}?launch=${"f".repeat(64)}`, display: "Can you fix [private link]" },
	])("keeps the comment legible and hides private links in both views %#", ({ comment, display }) => {
		initTheme("dark");
		const ui = new TuiMainScreen(captureTerminal(140, 24).terminal);
		const component = new ToolExecutionComponent(
			"artefact",
			"tool",
			{ action: "answer" },
			{},
			artefactToolRendering,
			ui,
			"/fixture",
		);
		const result = {
			schemaVersion: 1,
			ok: true,
			action: "answer",
			value: { ...reply, text: `See ${viewerUrl}?launch=${"f".repeat(64)}` },
		};
		component.updateResult({
			isError: false,
			content: [{ type: "text", text: JSON.stringify(result) }],
			details: { result, subject: { text: comment, version: 1 } },
		});
		const heading = `Artefact  Replied to “${display}” on v1`;
		const lines = () =>
			component
				.render(140)
				.map((line) => stripVTControlCharacters(line).trim())
				.filter(Boolean);
		expect(lines()).toStrictEqual([`${heading} · See [private link]`]);
		component.setExpanded(true);
		expect(lines()).toStrictEqual([heading, "Reply · See [private link]"]);
	});

	it("shows the paths and reasons for omitted content in the expanded inventory", () => {
		initTheme("dark");
		const ui = new TuiMainScreen(captureTerminal(140, 24).terminal);
		const component = new ToolExecutionComponent(
			"artefact",
			"tool",
			{ action: "read" },
			{},
			artefactToolRendering,
			ui,
			"/fixture",
		);
		const result = {
			schemaVersion: 1,
			ok: true,
			action: "read",
			value: {
				version: { ...version, files: [{ ...version.files[0], bytes: 17 }] },
				files: [],
				truncated: true,
				omitted: [{ path: "index.html", reason: "byte-limit" }],
				next: readInstructions,
			},
		};
		component.updateResult({
			isError: false,
			content: [{ type: "text", text: JSON.stringify(result) }],
			details: { result },
		});
		component.setExpanded(true);
		expect(
			component
				.render(140)
				.map((line) => stripVTControlCharacters(line).trim())
				.filter(Boolean),
		).toStrictEqual([
			"Artefact  Published · v1 · Read 0 of 1 file",
			"index.html · 17 bytes · Exceeds the byte limit",
			"Ask Pi to read individual files or request complete content.",
		]);
	});

	it("renders saved Unicode text with joiners and supplementary controls safely", () => {
		initTheme("dark");
		const ui = new TuiMainScreen(captureTerminal(140, 24).terminal);
		const component = new ToolExecutionComponent(
			"artefact",
			"tool",
			{ action: "answer" },
			{},
			artefactToolRendering,
			ui,
			"/fixture",
		);
		const result = { schemaVersion: 1, ok: true, action: "answer", value: { ...reply, text: "Hi 👩‍💻\u{1D173}\u202E" } };
		component.updateResult({
			isError: false,
			content: [{ type: "text", text: JSON.stringify(result) }],
			details: { result, subject: { text: "Why?", version: 1 } },
		});
		component.setExpanded(true);
		expect(
			component
				.render(140)
				.map((line) => stripVTControlCharacters(line).trim())
				.filter(Boolean),
		).toContain(String.raw`Reply · Hi 👩‍💻\u{1d173}\u202e`);
	});
});
