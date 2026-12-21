import { createHash } from "node:crypto";

import { renditionReviewBridge } from "#rendition-review-bridge-script";

export { renditionReviewBridge } from "#rendition-review-bridge-script";

export const renditionReviewBridgeHash = createHash("sha256").update(renditionReviewBridge).digest("base64");

export const renditionReviewOutline = `[data-review-outline],[data-review-hover]{outline:2px solid CanvasText!important;outline-offset:2px!important;box-shadow:0 0 0 4px Canvas!important}[data-review-hover]{outline-style:dashed!important}[data-review-interior]{position:fixed;z-index:1;pointer-events:none;box-sizing:border-box;border:2px solid CanvasText;box-shadow:inset 0 0 0 2px Canvas}[data-review-interior=pointer]{border-style:dashed}
@media (forced-colors:none){::highlight(review-quote-background){color:color-mix(in srgb,CanvasText 45%,Canvas);background-color:Canvas}}
::highlight(review-quote){background-color:Highlight;color:HighlightText}
[data-review-interior],[data-review-spotlight]{visibility:visible}
[data-review-spotlight]{position:fixed;inset:0;z-index:2;overflow:clip;pointer-events:none}
[data-review-spotlight] canvas{position:absolute;inset:0;color-scheme:only light;color:CanvasText;opacity:.48}
[data-review-option],[data-review-candidate] span{cursor:pointer}
[data-review-candidate]{
	position:absolute;outline:2px dashed CanvasText;box-shadow:0 0 0 2px Canvas;
	--badge-bg:Canvas;--badge-fg:CanvasText
}
[data-review-candidate][data-current]{
	z-index:1;outline:3px solid Highlight;box-shadow:0 0 0 5px Canvas;
	--badge-bg:Highlight;--badge-fg:HighlightText
}
[data-review-point]{
	position:absolute;z-index:2;transform:translate(-50%,-50%);width:.5rem;height:.5rem;
	border:2px solid Canvas;border-radius:50%;background:Highlight;forced-color-adjust:none
}
[data-review-candidate] span{
	position:absolute;left:var(--badge-left);top:var(--badge-top);
	display:grid;place-items:center;box-sizing:border-box;min-width:1.625rem;height:1.625rem;padding:0 .25rem;
	border:2px solid var(--badge-fg);border-radius:2rem;background:var(--badge-bg);color:var(--badge-fg);
	font:700 .875rem/1 system-ui,sans-serif;font-variant-numeric:tabular-nums;
	pointer-events:auto;user-select:none;forced-color-adjust:none
}
@media(forced-colors:active){
	[data-review-candidate],[data-review-candidate][data-current]{forced-color-adjust:none;box-shadow:none}
}`;
