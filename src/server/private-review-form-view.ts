import type { ExactReviewDraftSelection, ExactReviewDraftState } from "../domain/exact-review-draft.ts";
import { approvalPage, approvalResponse } from "./local-approval-view.ts";
import { reviewFormPath } from "./private-review-pairing.ts";
import type { ReviewPairingOffer } from "./private-review-pairing.ts";
import { escapeSource } from "./source-highlighting.ts";

// Match the UTF-16 unit limit in reviewComment when bounding native form input and encoding.
export const privateReviewCommentUnits = 16_384;
export const reviewDecisionPath = "/decision";

const recovery = "To reopen a draft, return to this exact point and version in the original conversation.";

export function privateReviewPairingPage(origin: string, { code, ticket }: ReviewPairingOffer) {
	const page = approvalPage(
		"Pair private review with Pi",
		`<p>Enter this code in Pi and press Enter.</p><p><strong>Pairing code:</strong> <code id="pairing-code">${escapeSource(code)}</code></p>
<form method="post" action="${reviewFormPath}" autocomplete="off"><input type="hidden" name="pairing" value="${escapeSource(ticket)}"><button type="submit">Continue to private review</button></form>`,
	);
	return approvalResponse(200, page, `${origin}${reviewFormPath}`);
}

function capabilityInput(capability: string): string {
	return `<input type="hidden" name="capability" value="${escapeSource(capability)}">`;
}

function closeForm(capability: string, label: "Cancel" | "Close"): string {
	return `<form method="post" action="${reviewDecisionPath}">${capabilityInput(capability)}<button type="submit" name="decision" value="close">${label}</button></form>`;
}

export function privateReviewPage(
	selection: ExactReviewDraftSelection,
	initial: "edit" | "discard",
	state: ExactReviewDraftState,
	origin: string,
	capability: string,
) {
	const { ref, bindingId, expectedBindingGeneration } = selection;
	const target = `${origin}${reviewDecisionPath}`;
	const scope = `<p>This private draft is tied to the current saved point, binding and published version.</p>
<dl><dt>Artefact ID</dt><dd><code>${escapeSource(ref.artefactId)}</code></dd><dt>Version</dt><dd>${ref.version}</dd><dt>Binding ID</dt><dd><code>${escapeSource(bindingId)}</code></dd><dt>Binding generation</dt><dd><code>${escapeSource(expectedBindingGeneration)}</code></dd></dl>`;
	if (initial === "discard") {
		const hasDraft = state.status === "saved";
		const title = hasDraft ? "Discard private draft?" : "No private draft is saved";
		const confirmation = hasDraft
			? `<p>This discards the saved private draft for this point and version only.</p>${closeForm(capability, "Cancel")}
<form method="post" action="${reviewDecisionPath}">${capabilityInput(capability)}<button type="submit" name="decision" value="discard">Discard private draft</button></form>`
			: closeForm(capability, "Close");
		return approvalResponse(200, approvalPage(title, `${scope}${confirmation}`), target);
	}
	const text = state.status === "saved" ? state.userComment : "";
	// The HTML parser strips the first newline after a textarea start tag.
	const edit = `<p>${recovery}</p>
<form method="post" action="${reviewDecisionPath}" autocomplete="off">${capabilityInput(capability)}<input type="hidden" name="decision" value="save"><label>Private draft<textarea name="userComment" rows="10" cols="30" maxlength="${privateReviewCommentUnits}" required spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off">
${escapeSource(text)}</textarea></label><button type="submit">Save private draft</button></form>
${closeForm(capability, "Cancel")}`;
	return approvalResponse(200, approvalPage("Edit private draft", `${scope}${edit}`), target);
}

export function privateReviewResult(kind: "save" | "discard", applied: boolean, origin: string, capability: string) {
	const appliedTitle = kind === "save" ? "Private draft saved" : "Private draft discarded";
	const title = applied ? appliedTitle : "Private draft action could not be verified";
	const detail = applied
		? recovery
		: "To retry the same submission, reload the submission page. Otherwise close it and return to Pi.";
	return approvalResponse(
		200,
		approvalPage(title, `<p>${detail}</p>${closeForm(capability, "Close")}`),
		`${origin}${reviewDecisionPath}`,
	);
}

export function privateReviewRetryPage(origin: string, capability: string) {
	const detail = "To retry, resubmit the original request in the browser. Otherwise close the form and return to Pi.";
	return approvalResponse(
		200,
		approvalPage("Private draft submission received", `<p>${detail}</p>${closeForm(capability, "Close")}`),
		`${origin}${reviewDecisionPath}`,
	);
}

export const privateReviewClosed = approvalResponse(
	200,
	approvalPage("Private draft form closed", "<p>You can close this tab and return to Pi.</p>"),
);
