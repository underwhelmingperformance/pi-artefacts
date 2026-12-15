import { createHash } from "node:crypto";

import { renditionReviewBridge } from "#rendition-review-bridge-script";

export { renditionReviewBridge } from "#rendition-review-bridge-script";

export const renditionReviewBridgeHash = createHash("sha256").update(renditionReviewBridge).digest("base64");

export const renditionReviewOutline = `[data-review-outline],[data-review-hover]{outline:2px solid CanvasText!important;outline-offset:2px!important;box-shadow:0 0 0 4px Canvas!important}[data-review-hover]{outline-style:dashed!important}[data-review-interior]{position:fixed;z-index:1;pointer-events:none;box-sizing:border-box;border:2px solid CanvasText;box-shadow:inset 0 0 0 2px Canvas}[data-review-interior=pointer]{border-style:dashed}`;
