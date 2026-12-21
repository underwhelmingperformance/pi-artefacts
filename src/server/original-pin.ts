import type { ReadonlyDeep } from "type-fest";

import { omitsScripts, StaticHtmlError, transformReviewRendition } from "../export/static-html.ts";
import type { EarlierAnnotation, OriginalAnnotation } from "../service/document-annotations.ts";
import { originalEntrySource, previewHtml } from "./inert-preview.ts";

const highlight = `<style>#original-pin {
 outline: 2px solid CanvasText !important;
 outline-offset: -4px !important;
 box-shadow: inset 0 0 0 6px Canvas !important;
 scroll-margin: 2rem;
}</style>`;

export async function originalRendition(
	pin: EarlierAnnotation,
	original: ReadonlyDeep<OriginalAnnotation>,
): Promise<string | undefined> {
	const { snapshot } = original;
	const { ref } = snapshot.version;
	if (ref.artefactId !== pin.resolvedAgainst.artefactId || ref.version !== pin.version) {
		return undefined;
	}
	if (!("point" in original)) {
		const options = "quote" in original ? { originalQuote: original.quote } : "review";
		try {
			const { document } = await transformReviewRendition(snapshot, options);
			const html = previewHtml(document.html);
			if ("document" in original && omitsScripts(document)) {
				return html.replace(
					"<article>",
					'<header><p role="status">Scripts are off. If content is missing, ask Pi to add a static version.</p></header><article>',
				);
			}
			return html;
		} catch (error) {
			if (!(error instanceof StaticHtmlError) || !("document" in original)) {
				throw error;
			}
			return originalEntrySource(snapshot, ref);
		}
	}
	const { point } = original;
	const { document, targets } = await transformReviewRendition(snapshot, { originalPin: point.nodeId });
	if (targets?.has(point.nodeId) !== true) {
		return undefined;
	}
	return previewHtml(document.html).replace("</head>", `${highlight}</head>`);
}
