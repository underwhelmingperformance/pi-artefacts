import { CheckUnavailableError } from "../service/preview-checks.ts";
import { previewResponse } from "./inert-preview.ts";
import { headersMatch } from "./local-approval.ts";
import type { NodeApprovalExchange } from "./node-local-approval.ts";
import { ExportSizeError } from "./render-export.ts";
import type { RenderExport } from "./render-export.ts";

export function viewerExport(origin: string, html: string, sectionCount: number, render: RenderExport) {
	const headers = {
		host: new URL(origin).host,
		origin,
		"content-encoding": undefined,
		"transfer-encoding": undefined,
		expect: undefined,
	};
	let busy = false;
	return async ({ method, rawHeaders, readBody, disconnected, respond }: NodeApprovalExchange) => {
		const length = headersMatch(rawHeaders, { "content-length": "0" }) ? 0 : sectionCount;
		const format = (["png", "pdf"] as const).find((value) =>
			headersMatch(rawHeaders, { ...headers, "content-length": String(length), "x-artefact-export": value }),
		);
		if (method !== "POST" || format === undefined || disconnected.aborted) {
			await respond(previewResponse(404, "Not found"));
			return;
		}
		if (busy) {
			await respond(previewResponse(409, "Another export is in progress. Try again when it finishes."));
			return;
		}
		busy = true;
		try {
			const flags = length === 0 ? "" : await readBody(length);
			if (flags.length !== length || /[^01]/u.test(flags)) {
				await respond(previewResponse(404, "Not found"));
				return;
			}
			const sections = length === 0 ? undefined : Array.from(flags, (flag) => flag === "1");
			const bytes = await render(format, html, disconnected, sections);
			if (!disconnected.aborted) {
				const response = previewResponse(200, "", undefined, format === "png" ? "image/png" : "application/pdf");
				await respond({ ...response, body: bytes });
			}
		} catch (error) {
			if (disconnected.aborted) {
				return;
			}
			if (error instanceof ExportSizeError) {
				await respond(previewResponse(422, error.message));
				return;
			}
			if (error instanceof CheckUnavailableError) {
				await respond(previewResponse(503, error.message));
				return;
			}
			await respond(previewResponse(500, "Could not render this version. Try downloading static HTML."));
		} finally {
			busy = false;
		}
	};
}
