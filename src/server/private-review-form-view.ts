import type { DraftTarget, ExactReviewDraftSelection, ExactReviewDraftState } from "../domain/exact-review-draft.ts";
import type { DocumentAnnotationPage } from "../service/document-annotations.ts";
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

function reviewTarget({ ref, bindingId, expectedBindingGeneration }: ExactReviewDraftSelection): string {
	return `<dl><dt>Artefact ID</dt><dd><code>${escapeSource(ref.artefactId)}</code></dd><dt>Version</dt><dd>${ref.version}</dd><dt>Binding ID</dt><dd><code>${escapeSource(bindingId)}</code></dd><dt>Binding generation</dt><dd><code>${escapeSource(expectedBindingGeneration)}</code></dd></dl>`;
}

function draftTargetLabel(target: DraftTarget): string {
	switch (target.kind) {
		case "document": {
			return "Whole artefact";
		}
		case "pin": {
			const { x, y } = target.point.position;
			return `Element pin at x ${x}, y ${y} within the selected element. Open Preview to identify the element.`;
		}
		case "quote": {
			return `Selected text at offsets ${target.start} to ${target.end}`;
		}
		default: {
			return target satisfies never;
		}
	}
}

export function privateReviewPage(
	selection: ExactReviewDraftSelection,
	initial: "edit" | "discard",
	state: ExactReviewDraftState,
	origin: string,
	capability: string,
) {
	const target = `${origin}${reviewDecisionPath}`;
	const scope = `<p>This private draft is tied to the current saved point, binding and published version.</p>\n${reviewTarget(selection)}`;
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
	const label = draftTargetLabel(state.status === "saved" ? state.target : { kind: "document" });
	// The HTML parser strips the first newline after a textarea start tag.
	const edit = `<p>${recovery}</p><p><strong>${escapeSource(label)}</strong></p>
<form method="post" action="${reviewDecisionPath}" autocomplete="off">${capabilityInput(capability)}<input type="hidden" name="decision" value="save"><label>Private draft<textarea name="userComment" rows="10" cols="30" maxlength="${privateReviewCommentUnits}" required spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off">
${escapeSource(text)}</textarea></label><button type="submit">Save private draft</button></form>
${closeForm(capability, "Cancel")}`;
	return approvalResponse(200, approvalPage("Edit private draft", `${scope}${edit}`), target);
}

function submittedAnnotation({ userComment, pin, quote }: DocumentAnnotationPage["items"][number]): string {
	const comment = `<p class="annotation-comment">${escapeSource(userComment)}</p>`;
	if (quote !== undefined) {
		return `<li><p><strong>Selected text</strong></p><q class="annotation-comment">${escapeSource(quote.exact)}</q>${comment}</li>`;
	}
	if (pin === undefined) {
		return `<li><p><strong>Whole-artefact comment</strong></p>${comment}</li>`;
	}
	const context =
		pin.context?.text === undefined
			? "<p>Open the exact version in Preview to locate this pin.</p>"
			: `<p>Original context: <q>${escapeSource(pin.context.text)}</q></p>`;
	const originalId =
		pin.authorId?.unique === true && pin.authorId.text !== undefined
			? `<p>Original element ID: <code>${escapeSource(pin.authorId.text)}</code></p>`
			: "";
	return `<li><p><strong>Element pin</strong></p>${context}${originalId}${comment}</li>`;
}

export function documentAnnotationsPage(
	selection: ExactReviewDraftSelection,
	page: DocumentAnnotationPage,
	origin: string,
	capability: string,
) {
	const submitted =
		page.items.length === 0
			? "<p>No annotations have been submitted for this selection.</p>"
			: `<ol aria-label="Submitted annotations">${page.items.map(submittedAnnotation).join("")}</ol>`;
	const older =
		page.nextCursor === undefined
			? ""
			: `<form method="post" action="${reviewDecisionPath}">${capabilityInput(capability)}<input type="hidden" name="decision" value="older"><input type="hidden" name="cursor" value="${escapeSource(page.nextCursor)}"><button type="submit">Older annotations</button></form>`;
	const content = `<p>Add a submitted comment about the whole published document. This does not save a private draft or send feedback.</p>
${reviewTarget(selection)}
<form method="post" action="${reviewDecisionPath}" autocomplete="off">${capabilityInput(capability)}<input type="hidden" name="decision" value="annotate"><label>Whole-document comment<textarea name="userComment" rows="6" cols="30" maxlength="${privateReviewCommentUnits}" required spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off"></textarea></label><button type="submit">Add annotation</button></form>
<h2>Submitted annotations</h2>${submitted}${older}${closeForm(capability, "Close")}`;
	return approvalResponse(200, approvalPage("Whole-document annotations", content), `${origin}${reviewDecisionPath}`);
}

export function documentAnnotationResult(applied: boolean, origin: string, capability: string) {
	const title = applied ? "Annotation added" : "Annotation submission could not be verified";
	const detail = applied
		? "Reopen whole-document annotations in Pi to read the submitted comment."
		: "To retry the same submission, reload the submission page. Otherwise close it and return to Pi.";
	return approvalResponse(
		200,
		approvalPage(title, `<p>${detail}</p>${closeForm(capability, "Close")}`),
		`${origin}${reviewDecisionPath}`,
	);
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

export function privateReviewRetryPage(origin: string, capability: string, title: string) {
	const detail = "To retry, resubmit the original request in the browser. Otherwise close the form and return to Pi.";
	return approvalResponse(
		200,
		approvalPage(title, `<p>${detail}</p>${closeForm(capability, "Close")}`),
		`${origin}${reviewDecisionPath}`,
	);
}

function reviewClosed(title: string) {
	return approvalResponse(200, approvalPage(title, "<p>You can close this tab and return to Pi.</p>"));
}

export const privateReviewClosed = reviewClosed("Private draft form closed");
export const documentAnnotationsClosed = reviewClosed("Annotation form closed");
