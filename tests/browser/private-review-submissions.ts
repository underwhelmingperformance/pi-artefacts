import assert from "node:assert/strict";

import pMap from "p-map";
import type { ReadonlyDeep } from "type-fest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { ReadSnapshot } from "../../src/api/types.ts";
import type { DraftRequestAuthority } from "../../src/domain/exact-review-draft.ts";
import { quoteAt } from "../../src/domain/review-text.ts";
import { transformReviewRendition } from "../../src/export/static-html.ts";
import type { ExactReviewSession } from "../../src/pi/exact-review-session.ts";
import { earlierNotes, originalComment } from "./earlier-pin-notes.ts";

export async function submitEarlierPins(
	snapshot: ReadonlyDeep<ReadSnapshot>,
	review: Pick<ExactReviewSession, "submitDocument">,
	authority: DraftRequestAuthority,
): Promise<void> {
	const { targets, text } = await transformReviewRendition(snapshot);
	assert.ok(targets && text !== undefined);
	await review.submitDocument(
		{ operationId: newOperationId(), expectedRevision: 0, userComment: originalComment },
		authority,
	);
	await pMap(
		earlierNotes,
		([label, userComment], index) => {
			const target = [...targets].find(([, item]) => item.label === label);
			assert.ok(target, label);
			const [nodeId, { label: _label, ...evidence }] = target;
			const pin = {
				kind: "pin",
				nodeId,
				position: label === "Field review" ? { x: 0.2, y: 0.75 } : { x: 0.5, y: 0.5 },
				...evidence,
			};
			return review.submitDocument(
				{ operationId: newOperationId(), expectedRevision: index + 1, userComment, pin },
				authority,
			);
		},
		{ concurrency: 1 },
	);
	await pMap(
		[
			["Saturday sailings only.", "Check the weekend timetable."],
			["Field review", "Identify the quay under review."],
			["Old map", "Include a scale on the map."],
		] as const,
		([passage, userComment], index) => {
			const start = text.indexOf(passage);
			const quote = quoteAt(text, { start, end: start + passage.length });
			assert.ok(quote, passage);
			return review.submitDocument(
				{ operationId: newOperationId(), expectedRevision: earlierNotes.length + 1 + index, userComment, quote },
				authority,
			);
		},
		{ concurrency: 1 },
	);
}
