import { createHash } from "node:crypto";

import { escapeSource } from "./source-highlighting.ts";
import { viewerElementPickerStylesheet } from "./viewer-element-picker.ts";

function viewerEarlierPinsMarkup(version: number): string {
	return `<details id="earlier-pins" data-version="${version}" aria-labelledby="earlier-pins-summary" hidden>
<summary id="earlier-pins-summary">Earlier pins</summary>
<p id="earlier-pins-status" role="status"></p><ol></ol>
<button type="button" id="earlier-pins-pager" aria-disabled="true">Newest earlier pins</button>
</details>`;
}

export function viewerCommentsMarkup(path: string, title: string, version: number, earlierAvailable = false): string {
	const recovery = createHash("sha256").update(path).digest("hex");
	return `<div id="viewer-comments" data-url="${escapeSource(path)}" data-recovery="${recovery}" hidden>
<section id="review-pairing" aria-label="Pair review with Pi" hidden>
<p id="pairing-help" hidden>Enter this code in Pi and press Enter. Pairing code: <code id="pairing-code"></code></p>
<button type="button" id="continue-review">Continue review</button>
</section>
<section id="comment-composer" aria-labelledby="comment-heading" hidden>
<h2 id="comment-heading">Whole artefact</h2>
<p>${escapeSource(title)} · Version ${version}</p>
<p id="comment-target" role="status" hidden><strong></strong> <bdi></bdi></p>
<form id="comment-form" method="post" autocomplete="off">
<label id="comment-label" for="whole-artefact-comment">Whole-artefact comment</label>
<textarea id="whole-artefact-comment" rows="4" maxlength="16384" required disabled spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off" writingsuggestions="false"></textarea>
<button type="submit" id="add-comment" disabled>Add comment</button>
<button type="button" id="new-submission" hidden>Use a new submission</button>
<button type="button" id="refresh-comments" hidden>Refresh comments</button>
</form>
</section>
<p id="comment-status" role="status" tabindex="-1"></p>
<details id="comments"><summary>Comments</summary>
<p id="empty-comments" hidden>No comments submitted.</p>
<ol id="submitted-annotations" aria-label="Submitted annotations" tabindex="-1" hidden></ol>
<button type="button" id="newest-comments" hidden>Newest comments</button>
<button type="button" id="older-comments" hidden>Older comments</button>
${earlierAvailable ? viewerEarlierPinsMarkup(version) : ""}
</details>
<button type="button" id="close-review" hidden>Close review</button>
<button type="button" id="dismiss-review" hidden>Dismiss review in this tab</button>
</div>`;
}

const viewerEarlierPinsStylesheet = `#earlier-pins{margin-block-start:.75rem}#earlier-pins-status:empty{display:none}#earlier-pins li p{white-space:pre-wrap;overflow-wrap:anywhere}#earlier-pins-pager[aria-disabled="true"]{color:GrayText}`;

export const viewerCommentsStylesheet = `${viewerElementPickerStylesheet}\n${viewerEarlierPinsStylesheet}\n#view-mode[data-preview-first]:not([hidden]){display:flex;flex-wrap:wrap;gap:.5rem}#viewer-comments{max-width:44rem;overflow-wrap:anywhere}#viewer-comments section,#comments{border:1px solid var(--source-comment);padding:.75rem;margin-block:.75rem}#viewer-comments h2,#review-pairing p{margin-block-start:0}#comment-form textarea{display:block;box-sizing:border-box;width:100%;margin-block:.5rem;padding:.5rem;resize:vertical;font:inherit;color:inherit;background:var(--source-bg);border:1px solid var(--source-comment)}#comments summary{cursor:pointer}#submitted-annotations li{white-space:pre-wrap;margin-block:.5rem}#submitted-annotations li[data-marker-group]{border-inline-start:3px solid var(--source-tag);padding-inline-start:.35rem}#viewer-comments :is(summary,textarea,ol):focus-visible{outline:2px solid var(--source-tag);outline-offset:3px}#comment-status:empty{margin:0}@media(min-width:70rem){#review-layout:has(#comment-composer:not([hidden]),#comments[open],#review-pairing:not([hidden])){display:grid;grid-template-columns:minmax(0,1fr) minmax(18rem,26rem);gap:1rem;align-items:start}#viewer-comments{grid-column:2;grid-row:1}#rendition-panel{grid-column:1;grid-row:1;min-width:0}}`;
