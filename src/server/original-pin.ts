import type { ReadonlyDeep } from "type-fest";

import { transformReviewRendition } from "../export/static-html.ts";
import type { EarlierDocumentPin, OriginalDocumentPin } from "../service/document-annotations.ts";

const highlight = `<style>#original-pin {
 outline: 2px solid CanvasText !important;
 outline-offset: -4px !important;
 box-shadow: inset 0 0 0 6px Canvas !important;
 scroll-margin: 2rem;
}</style>`;

export async function originalPinRendition(
	pin: EarlierDocumentPin,
	{ snapshot, point }: ReadonlyDeep<OriginalDocumentPin>,
): Promise<string | undefined> {
	const { ref } = snapshot.version;
	if (ref.artefactId !== pin.resolvedAgainst.artefactId || ref.version !== pin.version) {
		return undefined;
	}
	const { document, targets } = await transformReviewRendition(snapshot, { originalPin: point.nodeId });
	if (targets?.has(point.nodeId) !== true) {
		return undefined;
	}
	return document.html.replace("</head>", `${highlight}</head>`);
}
