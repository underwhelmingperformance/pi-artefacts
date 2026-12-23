import { createHash } from "node:crypto";

import type { ReviewContent } from "../export/static-html.ts";
import { escapeSource } from "./source-highlighting.ts";

function viewerEarlierPinsMarkup(version: number): string {
	return `<details id="earlier-pins" data-version="${version}" aria-labelledby="earlier-pins-summary" hidden>
<summary id="earlier-pins-summary">Earlier comments</summary>
<p id="earlier-pins-status" role="status"></p><ol></ol>
<button type="button" id="earlier-pins-pager" aria-disabled="true">Newest earlier comments</button>
</details>`;
}

export function viewerCommentControls({ targets, text }: ReviewContent): string {
	if (!targets) {
		return '<button type="button" id="open-comment" aria-controls="comment-composer">Comment</button>';
	}
	const passage =
		text !== undefined && text.trim() !== ""
			? '<button type="button" id="select-passage" aria-controls="rendition-panel" disabled>Select text</button>'
			: "";
	const pick =
		targets.size > 0
			? '<button type="button" id="pick-element" aria-pressed="false" disabled>Point on page</button>'
			: "";
	return `<div id="comment-targets" role="group" aria-labelledby="comment-targets-label">
<span id="comment-targets-label">Comment</span>
<button type="button" id="open-comment" aria-controls="comment-composer">Whole artefact</button>
${passage}${pick}</div>`;
}

export function viewerCommentsMarkup(path: string, title: string, version: number, earlierAvailable = false): string {
	const recovery = createHash("sha256").update(path).digest("hex");
	return `<div id="viewer-comments" data-url="${escapeSource(path)}" data-recovery="${recovery}" hidden>
<section id="review-pairing" aria-label="Connect this tab to Pi" hidden>
<h2>Connect this tab to Pi</h2>
<p>Read and save private comments here. You choose what to send.</p>
<div id="pairing-help" hidden>
<code id="pairing-code"></code>
<p>In Pi, press <kbd>F8</kbd>. Press <kbd>Enter</kbd> only if the codes match. Otherwise press <kbd>Esc</kbd>.</p>
<p>No F8 key? Paste or type this code at the pairing prompt in Pi and press Enter.</p>
</div>
<div class="pairing-actions">
<button type="button" id="copy-code" aria-describedby="pairing-help" hidden>Copy code</button>
<button type="button" id="continue-review">Continue in this tab</button>
</div>
<p role="status" id="copy-status"></p>
</section>
<section id="comment-composer" aria-labelledby="comment-heading" hidden>
<h2 id="comment-heading">Whole artefact</h2>
<p>${escapeSource(title)} · Version ${version}</p>
<p id="comment-target" role="status" tabindex="0" hidden><strong></strong> <bdi></bdi></p>
<form id="comment-form" method="post" autocomplete="off">
<label id="comment-label" for="whole-artefact-comment">Comment on the page</label>
<textarea id="whole-artefact-comment" placeholder="Ask a question or describe a change" rows="4" maxlength="16384" required disabled spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off" writingsuggestions="false"></textarea>
<div id="draft-feedback">
<p id="draft-status" role="status"></p>
<button type="button" id="find-earlier-draft" hidden>Find earlier draft</button>
<div id="earlier-draft" role="region" aria-labelledby="earlier-draft-title" tabindex="-1" hidden>
<strong id="earlier-draft-title">Earlier private draft</strong>
<p id="earlier-target"></p>
<blockquote dir="auto"></blockquote>
<button type="button" id="copy-earlier-draft">Copy draft here</button>
<button type="button" id="dismiss-earlier-draft">Dismiss earlier draft</button>
</div>
<div id="draft-conflict" hidden>
<p id="local-target"></p>
<strong>Saved draft</strong>
<p id="saved-target"></p>
<blockquote dir="auto"></blockquote>
<button type="button" id="use-saved">Use saved draft</button>
<button type="button" id="keep-edits">Keep my edits</button>
</div>
<button type="button" id="retry-draft" hidden>Retry draft</button>
</div>
<div class="composer-actions">
<button type="submit" id="add-comment" disabled>Keep private</button>
<button type="submit" id="ask-comment" hidden disabled>Ask Pi…</button>
</div>
<button type="button" id="discard-draft" hidden>Discard draft</button>
<button type="button" id="new-submission" hidden>Use a new submission</button>
<button type="button" id="refresh-comments" hidden>Refresh comments</button>
</form>
</section>
<p id="comment-status" role="status" tabindex="-1"></p>
<dialog id="revise-comment" aria-labelledby="revision-heading" aria-describedby="revision-status">
<h2 id="revision-heading"></h2>
<p id="revision-target"></p>
<blockquote dir="auto"></blockquote>
<textarea id="revision-text" aria-label="Comment" dir="auto" rows="5" maxlength="16384" spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off" writingsuggestions="false"></textarea>
<p id="revision-status" role="status"></p>
<div><button type="button" id="cancel-revision">Cancel</button>
<button type="button" id="confirm-revision"></button></div>
</dialog>
<dialog id="comment-replies" aria-labelledby="reply-heading" aria-describedby="reply-status">
<h2 id="reply-heading">Replies from Pi</h2>
<p id="reply-version" hidden></p>
<blockquote dir="auto" tabindex="0"></blockquote>
<p id="reply-status" role="status" tabindex="-1"></p>
<ol aria-label="Pi replies" tabindex="0" hidden></ol>
<div><button type="button" id="newest-replies">Newest replies</button>
<button type="button" id="older-replies" hidden>Older replies</button>
<button type="button" id="close-replies">Close</button></div>
</dialog>
<dialog id="send-comments" aria-labelledby="send-heading" aria-describedby="send-version send-status">
<h2 id="send-heading"></h2>
<p id="send-version"><bdi>${escapeSource(title)}</bdi> · Version ${version}</p>
<p id="send-status" role="status"></p>
<ol aria-label="Comments to send" tabindex="0" hidden></ol>
<div><button type="button" id="cancel-send">Cancel</button>
<button type="button" id="confirm-send">Send only</button>
<button type="button" id="confirm-ask">Ask Pi</button></div>
</dialog>
<details id="comments"><summary>Comments</summary>
<p id="send-privacy" hidden>Choose which notes to share with Pi.</p>
<p id="check-help" hidden>Check delivery looks for the original message in Pi. If Pi confirms the message is missing, all comments in that message become private again. You can edit them or choose to share them again.</p>
<button type="button" id="retry-comments" hidden>Refresh comments</button>
<p id="empty-comments" hidden>No comments yet.</p>
<ol id="submitted-annotations" aria-label="Saved comments" tabindex="-1" hidden></ol>
<p id="send-restriction" hidden>Wait for your draft to save or resolve any unsaved edits before sending or checking delivery.</p>
<button type="button" id="send-selected" hidden disabled>Share selected…</button>
<button type="button" id="newest-comments" hidden>Newest comments</button>
<button type="button" id="older-comments" hidden>Older comments</button>
${earlierAvailable ? viewerEarlierPinsMarkup(version) : ""}
</details>
<button type="button" id="close-review" hidden>Disconnect comments</button>
<button type="button" id="dismiss-review" hidden>Hide comments in this tab</button>
</div>`;
}
