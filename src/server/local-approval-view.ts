import { createHash } from "node:crypto";

import { galleryStylesheet } from "#gallery-stylesheet";

import { escapeSource, sourceStylesheet } from "./source-highlighting.ts";

export interface LocalApprovalView<Display> {
	readonly title: string;
	readonly action: string;
	/** Render trusted markup, escaping any interpolated display values. */
	readonly details: (display: Display) => string;
	readonly cancellationMessage: string;
}

const stylesheet = `${sourceStylesheet}\n${galleryStylesheet}`;
const styleHash = createHash("sha256").update(stylesheet).digest("base64");
const decisionField = "decision";
const cancelDecision = "cancel";

export function approvalPage(title: string, content: string): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${stylesheet}</style></head><body><main><h1>${title}</h1>${content}</main></body></html>`;
}

export function approvalFormPage<Display>(
	view: Pick<LocalApprovalView<Display>, "title" | "details">,
	display: Display,
	decisionPath: string,
	action: string,
): string {
	const title = escapeSource(view.title);
	return approvalPage(
		title,
		`${view.details(display)}
<form method="post" action="${escapeSource(decisionPath)}"><button type="submit" name="${decisionField}" value="${cancelDecision}">Cancel</button><button type="submit" name="${decisionField}" value="${escapeSource(action)}">${title}</button></form>`,
	);
}

export function approvalDecisionBody(action: string): string {
	return new URLSearchParams({ [decisionField]: action }).toString();
}

export const cancellationDecisionBody = approvalDecisionBody(cancelDecision);

export const approvalAcknowledgement = approvalPage("Response received", "<p>Return to Pi to see the outcome.</p>");

export function cancellationAcknowledgement(message: string): string {
	return approvalPage("Response received", `<p>${escapeSource(message)}</p>`);
}

export interface LocalApprovalResponse {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: string;
}

export function approvalResponse(status: number, body: string, formTarget?: string): LocalApprovalResponse {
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
