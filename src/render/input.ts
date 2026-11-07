import { types } from "node:util";

import { parseRenderLimits } from "./bounds.ts";
import { renderDataFields } from "./input-fields.ts";
import { isResourceName } from "./resources.ts";
import { RenderError } from "./types.ts";
import type { RenderInput, RenderLimits, RendererResourceName } from "./types.ts";

export function parseRenderInput(input: unknown): RenderInput & { readonly limits: RenderLimits } {
	if (input === null || typeof input !== "object") {
		throw new RenderError("invalid-input", "Invalid document render input");
	}
	const fields = renderDataFields(input, "Invalid document render input");
	const format = fields.get("format");
	const title = fields.get("title");
	const source = fields.get("source");
	const resourceRecord = fields.get("resources");
	const limitRecord = fields.get("limits");
	if (
		format !== "html" ||
		typeof title !== "string" ||
		(typeof source !== "string" && !types.isUint8Array(source)) ||
		resourceRecord === null ||
		typeof resourceRecord !== "object"
	) {
		throw new RenderError("invalid-input", "Invalid document render input");
	}
	const resources: Partial<Record<RendererResourceName, string>> = {};
	for (const [name, value] of renderDataFields(resourceRecord, "Invalid renderer resource map")) {
		if (!isResourceName(name) || typeof value !== "string") {
			throw new RenderError("invalid-input", "Invalid renderer resource map");
		}
		resources[name] = value;
	}
	return { format, source, title, resources, limits: parseRenderLimits(limitRecord) };
}
