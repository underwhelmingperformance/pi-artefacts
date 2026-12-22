import { parseIdentifier } from "../api/identifiers.ts";
import type { BatchId } from "../api/types.ts";
import type { FeedbackSelection, FeedbackRecord } from "../domain/feedback.ts";
import { feedbackAnnotationIds, feedbackRevision } from "../domain/feedback.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import type { FeedbackJournal } from "../storage/review-journals.ts";

type Destination = Omit<FeedbackSelection, "scopeId" | "batchId" | "expectedRevision" | "annotationIds">;
export type FeedbackRequest =
	| ({ readonly action: "send" | "ask" } & Pick<FeedbackSelection, "batchId" | "expectedRevision" | "annotationIds">)
	| { readonly action: "check-send"; readonly batchId: BatchId };
type DeliveryStatus = { readonly status: "sent" } | { readonly status: "pending" | "released" };
export type FeedbackDelivery =
	| DeliveryStatus
	| { readonly status: "ready"; readonly sessionId: string; readonly entryId: string; readonly recheck: () => void };
export type FeedbackResult =
	| { readonly status: "sent"; readonly reply?: "started" | "not-started" }
	| { readonly status: "released" | "pending" };

export class FeedbackUncertainError extends Error {
	override readonly name = "FeedbackUncertainError";
	constructor(cause: unknown) {
		super("Reopen review and check whether Pi saved the feedback.", { cause });
	}
}
export type FeedbackObservation =
	| { readonly kind: "confirmed"; readonly entryId: string; readonly recheck: () => void }
	| { readonly kind: "moved"; readonly recheck: () => void }
	| { readonly kind: "absent"; readonly recheck: () => void; readonly send: (requireCurrent: () => void) => void };
export type ObserveFeedback = (
	record: FeedbackRecord,
	action: FeedbackRequest["action"],
) => Promise<FeedbackObservation>;

export function feedbackRequest(value: unknown): FeedbackRequest {
	return validateInput(() => {
		const fields = fixedDataFields(value, [
			["action", "batchId"],
			["action", "batchId", "annotationIds", "expectedRevision"],
		]);
		const action = fields.get("action");
		const batch = parseIdentifier("batch", fields.get("batchId"));
		if (batch.ok && (action === "send" || action === "ask")) {
			return {
				action,
				batchId: batch.value,
				annotationIds: feedbackAnnotationIds(fields.get("annotationIds")),
				expectedRevision: feedbackRevision(fields.get("expectedRevision")),
			};
		}
		if (batch.ok && action === "check-send" && fields.size === 2) {
			return { action, batchId: batch.value };
		}
		throw new InputValidationError("Expected a feedback selection or a saved batch identifier.");
	});
}

function checkDestination(selection: FeedbackSelection, destination: Destination, action: FeedbackRequest["action"]) {
	if (
		selection.sessionId !== destination.sessionId ||
		selection.bindingId !== destination.bindingId ||
		(action !== "check-send" && selection.bindingGeneration !== destination.bindingGeneration) ||
		!sameReference(selection.ref, destination.ref)
	) {
		throw new ReviewConflictError("authority");
	}
}

export async function deliverFeedback(
	request: FeedbackRequest,
	journal: FeedbackJournal,
	destination: Destination,
	observe: ObserveFeedback,
	requireCurrent: () => void,
): Promise<FeedbackDelivery> {
	const { batchId } = request;
	const record =
		request.action === "check-send"
			? await journal.get(batchId)
			: await journal.freeze(
					{
						...destination,
						scopeId: journal.scopeId,
						batchId,
						annotationIds: request.annotationIds,
						expectedRevision: request.expectedRevision,
					},
					requireCurrent,
				);
	requireCurrent();
	if (!record) {
		throw new ReviewConflictError("operation");
	}
	const { selection } = record;
	checkDestination(selection, destination, request.action);
	let evidence = await observe(record, request.action);
	requireCurrent();
	if (evidence.kind !== "confirmed") {
		if (record.entryId !== undefined) {
			throw new ReviewConflictError("authority");
		}
		if (request.action === "check-send") {
			const { recheck } = evidence;
			await journal.release(batchId, () => {
				requireCurrent();
				recheck();
			});
			return { status: "released" };
		}
		if (
			evidence.kind === "moved" ||
			selection.ancestryDigest !== destination.ancestryDigest ||
			selection.leafId !== destination.leafId
		) {
			throw new ReviewConflictError("authority");
		}
	}
	const ask = request.action === "ask" && evidence.kind === "absent";
	try {
		if (evidence.kind === "absent") {
			evidence.send(requireCurrent);
			evidence = await observe(record, request.action);
			if (evidence.kind !== "confirmed") {
				return { status: "pending" };
			}
		}
		await journal.deliver(batchId, evidence.entryId, evidence.recheck);
		if (ask) {
			return { status: "ready", sessionId: selection.sessionId, entryId: evidence.entryId, recheck: evidence.recheck };
		}
		return { status: "sent" };
	} catch (error) {
		throw new FeedbackUncertainError(error);
	}
}
