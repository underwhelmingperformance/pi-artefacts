import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { RENDER_LIMITS } from "../../src/render/bounds.ts";
import { renderDocument } from "../../src/render/document.ts";
import { RenderError } from "../../src/render/types.ts";
import { resources } from "./fixtures.ts";

const nullValue: unknown = JSON.parse("null");

describe("per-render limit configuration", () => {
	it.each([nullValue, 0, "limits"])("rejects invalid limit records, case %#", async (limits) => {
		await expect(renderDocument({ format: "html", title: "", source: "", resources, limits })).rejects.toStrictEqual(
			new RenderError("invalid-input", "Invalid renderer limits"),
		);
	});

	it("rejects limit arrays through descriptor-based record validation", async () => {
		const expected = new RenderError("invalid-input", "Invalid renderer limits", {
			cause: new Error("Input inspection failed", {
				cause: new InputValidationError("Expected a plain record."),
			}),
		});
		await expect(
			renderDocument({ format: "html", title: "", source: "", resources, limits: [] }),
		).rejects.toStrictEqual(expected);
	});

	it.each(["codeBytes", "mathBytes", "mathWork"])("rejects retired Markdown renderer limit %s", async (name) => {
		await expect(
			renderDocument({
				format: "html",
				title: "",
				source: "<!doctype html><p>HTML</p>",
				resources,
				limits: { [name]: 1 },
			}),
		).rejects.toStrictEqual(new RenderError("invalid-input", "Unknown renderer limit"));
	});

	it("rejects unknown budget names", async () => {
		await expect(
			renderDocument({ format: "html", title: "", source: "", resources, limits: { unknown: 1 } }),
		).rejects.toStrictEqual(new RenderError("invalid-input", "Unknown renderer limit"));
	});

	it.each(Object.keys(RENDER_LIMITS))("validates a positive safe integer for %s", async (name) => {
		await expect(
			renderDocument({ format: "html", title: "", source: "", resources, limits: { [name]: 0 } }),
		).rejects.toStrictEqual(
			new RenderError("invalid-input", `Renderer limit must be a positive safe integer: ${name}`),
		);
	});

	it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "1"])(
		"rejects invalid numeric budgets, case %#",
		async (sourceBytes) => {
			await expect(
				renderDocument({ format: "html", title: "", source: "", resources, limits: { sourceBytes } }),
			).rejects.toStrictEqual(
				new RenderError("invalid-input", "Renderer limit must be a positive safe integer: sourceBytes"),
			);
		},
	);

	it.each([
		{
			source: "abc",
			title: "",
			format: "html",
			limits: { sourceBytes: 2 },
			message: "Document source exceeds 2 bytes",
		},
		{ source: "", title: "é", format: "html", limits: { titleBytes: 1 }, message: "Document title exceeds 1 bytes" },
		{
			source: "<p>x",
			title: "",
			format: "html",
			limits: { astNodes: 2 },
			message: "Document AST exceeds the node or depth limit",
		},
		{
			source: "<p>x",
			title: "",
			format: "html",
			limits: { astDepth: 1 },
			message: "Document AST exceeds the node or depth limit",
		},
		{
			source: "abc",
			title: "",
			format: "html",
			limits: { outputBytes: 1 },
			message: "Rendered document exceeds 1 bytes",
		},
	] as const)("threads the configured budget through $format, case %#", async ({ message, ...input }) => {
		await expect(renderDocument({ ...input, resources })).rejects.toStrictEqual(new RenderError("limit", message));
	});

	it("renders a shallow wide HTML tree with an explicitly raised AST-node budget", async () => {
		const source = `<!doctype html>${"<br>".repeat(200_000)}`;
		await expect(
			renderDocument({
				format: "html",
				title: "",
				source,
				resources: {},
				limits: { astNodes: 200_010 },
			}),
		).resolves.toStrictEqual({
			html: source,
			requiredResources: [],
			diagnostics: [],
			omittedDiagnostics: 0,
		});
	});

	it.each(["x", "é"])("admits the completed output after shrinking multiple %s URLs", async (character) => {
		const script = `<script data-artefact-library="d3" src="${character.repeat(1000)}"></script>`;
		const source = `<!doctype html>${script.repeat(2)}`;
		await expect(
			renderDocument({
				format: "html",
				title: "",
				source,
				resources: { d3: "/d3.js" },
				limits: { outputBytes: 200 },
			}),
		).resolves.toStrictEqual({
			html: '<!doctype html><script data-artefact-library="d3" src="/d3.js"></script><script data-artefact-library="d3" src="/d3.js"></script>',
			requiredResources: [{ name: "d3", url: "/d3.js", kind: "script" }],
			diagnostics: [],
			omittedDiagnostics: 0,
		});
	});

	it("rejects rewritten tags whose completed output exceeds its budget", async () => {
		await expect(
			renderDocument({
				format: "html",
				title: "",
				source: `<!doctype html>${'<script data-artefact-library="d3"></script>'.repeat(2)}`,
				resources: { d3: "/d3.js" },
				limits: { outputBytes: 100 },
			}),
		).rejects.toStrictEqual(new RenderError("limit", "Rendered document exceeds 100 bytes"));
	});

	it("threads both diagnostic count and message-byte budgets", async () => {
		const result = await renderDocument({
			format: "html",
			title: "",
			source: "<!doctype html><p id=a id=b>x</p><p id=a id=b>y</p>",
			resources,
			limits: { diagnostics: 1, diagnosticBytes: 8 },
		});
		expect({ diagnostics: result.diagnostics, omitted: result.omittedDiagnostics }).toStrictEqual({
			diagnostics: [{ code: "html-parse", message: "dupli…", line: 1, column: 26 }],
			omitted: 1,
		});
	});
});
