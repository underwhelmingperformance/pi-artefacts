import type { FeedbackRecord, FeedbackSelection } from "../domain/feedback.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import type { PiFeedbackDelivery, PiFeedbackTarget } from "./feedback-delivery.ts";
import type { ReviewPointProof } from "./review-saved-points.ts";

type FeedbackProof = { readonly kind: "confirmed"; readonly entryId: string } | { readonly kind: "absent" | "moved" };

function matchesOrigin(proof: ReviewPointProof, selection: FeedbackSelection): boolean {
	const { point } = proof.point;
	if (point.leafId === selection.leafId) {
		return point.ancestryDigest === selection.ancestryDigest;
	}
	for (const ancestor of proof.ancestors) {
		if (ancestor.leafId === selection.leafId) {
			return ancestor.ancestryDigest === selection.ancestryDigest;
		}
	}
	return false;
}

export function feedbackProof(
	proof: ReviewPointProof,
	record: FeedbackRecord,
	delivery: Pick<PiFeedbackDelivery, "observe">,
	target: PiFeedbackTarget,
	scope: "branch" | "receipt" = "branch",
): FeedbackProof {
	const { selection } = record;
	const { point } = proof.point;
	if (
		point.sessionId !== selection.sessionId ||
		target.sessionId !== selection.sessionId ||
		target.leafId !== selection.leafId ||
		target.message.details.batchId !== selection.batchId ||
		!matchesOrigin(proof, selection)
	) {
		throw new ReviewConflictError("authority");
	}

	const entryId = delivery.observe(target, scope);
	proof.recheck({ target, entryId });
	if (record.entryId !== undefined && record.entryId !== entryId) {
		throw new ReviewConflictError("authority");
	}
	if (entryId !== undefined) {
		return { kind: "confirmed", entryId };
	}
	return { kind: point.leafId === selection.leafId ? "absent" : "moved" };
}
