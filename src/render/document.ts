import { InputValidationError } from "../domain/input-errors.ts";
import { inspectByteView } from "../domain/owned-files.ts";
import { boundBytes, Diagnostics } from "./bounds.ts";
import { renderHtml } from "./html.ts";
import { parseRenderInput } from "./input.ts";
import { RenderResources } from "./resources.ts";
import { RenderError } from "./types.ts";
import type { RenderLimits, RenderResult } from "./types.ts";

function decodeSource(source: string | Readonly<Uint8Array>, limits: RenderLimits): string {
	if (typeof source === "string") {
		boundBytes(source, limits.sourceBytes, "Document source");
		return source;
	}
	const owned = (() => {
		try {
			const view = inspectByteView(source);
			if (view.bytes > limits.sourceBytes) {
				throw new RenderError("limit", "Document source exceeds the byte limit");
			}
			return new Uint8Array(view.data);
		} catch (error) {
			if (!(error instanceof InputValidationError) && !(error instanceof TypeError)) {
				throw error;
			}
			throw new RenderError("invalid-input", "Invalid document source bytes", { cause: error });
		}
	})();
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(owned);
	} catch (error) {
		throw new RenderError("invalid-utf8", "Document source is not valid UTF-8", { cause: error });
	}
}

/** Transforms untrusted content, without authorising execution or enforcing a network boundary. */
export async function renderDocument(
	value: unknown,
	signal?: Readonly<AbortSignal>,
	destination: "document" | "srcdoc" = "document",
): Promise<RenderResult> {
	signal?.throwIfAborted();
	const input = parseRenderInput(value);
	const { limits } = input;
	boundBytes(input.title, limits.titleBytes, "Document title");
	const source = decodeSource(input.source, limits);
	const resources = new RenderResources(input.resources);
	const diagnostics = new Diagnostics(limits);
	function transform(): string {
		try {
			return renderHtml(source, resources, diagnostics, limits, destination);
		} catch (error) {
			if (error instanceof RenderError) {
				throw error;
			}
			throw new RenderError("transform", "Document transformation failed", {
				cause: error instanceof Error ? error : new Error("Renderer library threw a non-error value", { cause: error }),
			});
		}
	}
	const html = await Promise.resolve(transform());
	signal?.throwIfAborted();
	boundBytes(html, limits.outputBytes, "Rendered document");
	return {
		html,
		requiredResources: resources.required,
		diagnostics: diagnostics.items,
		omittedDiagnostics: diagnostics.omitted,
	};
}
