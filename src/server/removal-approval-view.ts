import { createHash } from "node:crypto";

import { galleryStylesheet } from "#gallery-stylesheet";

import type { OperationId } from "../api/types.ts";
import type { AppDataSelection } from "../domain/app-data-selection.ts";
import { escapeSource, sourceStylesheet } from "./source-highlighting.ts";

export interface RemovalApprovalDisplay {
	readonly selection: AppDataSelection;
	readonly operationId: OperationId;
}

const stylesheet = `${sourceStylesheet}\n${galleryStylesheet}`;
const styleHash = createHash("sha256").update(stylesheet).digest("base64");

function page(title: string, content: string): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${stylesheet}</style></head><body><main><h1>${title}</h1>${content}</main></body></html>`;
}

export function removalApprovalForm(display: RemovalApprovalDisplay, decisionPath: string): string {
	const { selection, operationId } = display;
	const { ref, bindingId, expectedBindingGeneration } = selection;
	return page(
		"Remove application data",
		`<p>This removes the entire live application database for the artefact below. Published HTML and assets are kept.</p>
<dl><dt>Artefact ID</dt><dd><code>${escapeSource(ref.artefactId)}</code></dd><dt>Version</dt><dd>${ref.version}</dd><dt>Binding ID</dt><dd><code>${escapeSource(bindingId)}</code></dd><dt>Binding generation</dt><dd><code>${escapeSource(expectedBindingGeneration)}</code></dd><dt>Retry operation ID</dt><dd><code>${escapeSource(operationId)}</code></dd></dl>
<form method="post" action="${escapeSource(decisionPath)}"><button type="submit" name="decision" value="cancel">Cancel</button><button type="submit" name="decision" value="remove">Remove application data</button></form>`,
	);
}

export const removalApprovalAcknowledgement = page("Response received", "<p>Return to Pi to see the outcome.</p>");
export const removalCancellationAcknowledgement = page(
	"Response received",
	"<p>Removal cancelled. This request will not remove application data.</p>",
);

export interface RemovalApprovalResponse {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: string;
}

export function removalApprovalResponse(status: number, body: string, formTarget?: string): RemovalApprovalResponse {
	return {
		status,
		body,
		headers: {
			"Cache-Control": "no-store",
			Connection: "close",
			"Content-Type": status === 200 ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
			"Content-Security-Policy": `default-src 'none'; style-src 'sha256-${styleHash}'; base-uri 'none'; frame-ancestors 'none'; form-action ${formTarget ?? "'none'"}`,
			"Cross-Origin-Opener-Policy": "same-origin",
			"Cross-Origin-Resource-Policy": "same-origin",
			// A no-referrer policy can make a native same-origin form POST send Origin: null.
			"Referrer-Policy": formTarget === undefined ? "no-referrer" : "same-origin",
			"X-Content-Type-Options": "nosniff",
			"X-Frame-Options": "DENY",
		},
	};
}
