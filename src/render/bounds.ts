import { renderDataFields } from "./input-fields.ts";
import { RenderError } from "./types.ts";
import type { RenderDiagnostic, RenderLimits } from "./types.ts";

export const RENDER_LIMITS: RenderLimits = Object.freeze({
	sourceBytes: 1_048_576,
	titleBytes: 4096,
	astNodes: 20_000,
	astDepth: 128,
	outputBytes: 8_388_608,
	diagnostics: 50,
	diagnosticBytes: 1024,
});

export function parseRenderLimits(value: unknown = {}): RenderLimits {
	if (value === null || typeof value !== "object") {
		throw new RenderError("invalid-input", "Invalid renderer limits");
	}
	const supplied = renderDataFields(value, "Invalid renderer limits");
	if ([...supplied.keys()].some((key) => !Object.hasOwn(RENDER_LIMITS, key))) {
		throw new RenderError("invalid-input", "Unknown renderer limit");
	}
	function limit(name: keyof RenderLimits): number {
		const candidate: unknown = supplied.has(name) ? supplied.get(name) : RENDER_LIMITS[name];
		if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate <= 0) {
			throw new RenderError("invalid-input", `Renderer limit must be a positive safe integer: ${name}`);
		}
		return candidate;
	}
	return {
		sourceBytes: limit("sourceBytes"),
		titleBytes: limit("titleBytes"),
		astNodes: limit("astNodes"),
		astDepth: limit("astDepth"),
		outputBytes: limit("outputBytes"),
		diagnostics: limit("diagnostics"),
		diagnosticBytes: limit("diagnosticBytes"),
	};
}

export function boundBytes(value: string, maximum: number, label: string): void {
	if (Buffer.byteLength(value, "utf8") > maximum) {
		throw new RenderError("limit", `${label} exceeds ${maximum} bytes`);
	}
}

export class AstBudget {
	readonly #limits: RenderLimits;
	#nodes = 0;
	constructor(limits: RenderLimits) {
		this.#limits = limits;
	}
	visit(depth: number): void {
		this.#nodes += 1;
		if (this.#nodes > this.#limits.astNodes || depth > this.#limits.astDepth) {
			throw new RenderError("limit", "Document AST exceeds the node or depth limit");
		}
	}
}

export class Diagnostics {
	readonly #limits: RenderLimits;
	readonly #items: RenderDiagnostic[] = [];
	omitted = 0;
	constructor(limits: RenderLimits) {
		this.#limits = limits;
	}
	get items(): readonly RenderDiagnostic[] {
		return this.#items;
	}
	add(diagnostic: RenderDiagnostic): void {
		if (this.#items.length >= this.#limits.diagnostics) {
			this.omitted += 1;
			return;
		}
		let { message } = diagnostic;
		if (Buffer.byteLength(message, "utf8") > this.#limits.diagnosticBytes) {
			const suffix = this.#limits.diagnosticBytes >= 3 ? "…" : ".";
			message = "";
			for (const part of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(diagnostic.message)) {
				if (Buffer.byteLength(message + part.segment + suffix, "utf8") > this.#limits.diagnosticBytes) {
					break;
				}
				message += part.segment;
			}
			message += suffix;
		}
		this.#items.push({ ...diagnostic, message });
	}
}
