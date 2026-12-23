import type { AnnotationId, BatchId, OperationId, ReplyId } from "../api/types.ts";
import type { ElementPinPoint, NormalisedElementPosition } from "../domain/annotation-resolution.ts";
import type { PinChoice } from "../domain/pin-placement.ts";
import type { QuoteRange } from "../domain/review-text.ts";

export const commentPageSize = 10;

interface EarlierComment {
	readonly annotationId: AnnotationId;
	readonly delivery?: "pending" | "sent";
	readonly comment: string;
	readonly version: number;
}

type EarlierQuoteMatch =
	| { readonly kind: "missing" }
	| { readonly kind: "ambiguous"; readonly count: number }
	| { readonly kind: "unique" | "confirmed"; readonly range: QuoteRange & { readonly exact: string } };

export type EarlierCommentSummary =
	| EarlierPinSummary
	| (EarlierComment & { readonly placement?: string } & (
				| { readonly kind: "document" }
				| { readonly kind: "quote"; readonly exact: string; readonly match: EarlierQuoteMatch }
			));

export type EarlierPinSummary = EarlierComment & { readonly kind: "pin" } & (
		| {
				readonly point?: ElementPinPoint;
				readonly candidates?: never;
				readonly position?: never;
				readonly placement?: string;
		  }
		| {
				readonly candidates: readonly string[];
				readonly position: NormalisedElementPosition;
				readonly placement: string;
				readonly point?: never;
		  }
	);

interface ViewerMutation<Operation> {
	readonly capability: string;
	readonly operation: Operation;
	readonly revision: number;
}

type ViewerComment<Operation, Pin, Quote> = ViewerMutation<Operation> & { readonly comment: string } & (
		| { readonly pin?: Pin; readonly quote?: never }
		| { readonly quote: Quote; readonly pin?: never }
	);

export type ViewerDraftInput<
	Operation extends string = OperationId,
	Pin = ElementPinPoint,
	Quote = QuoteRange & { readonly digest: string },
> =
	| { readonly action: "draft"; readonly capability: string }
	| ({ readonly action: "save-draft" } & ViewerComment<Operation, Pin, Quote>)
	| ({ readonly action: "discard-draft" } & ViewerMutation<Operation>);

export interface ViewerEarlierDraftInput {
	readonly action: "earlier-draft";
	readonly capability: string;
}

export type ViewerDraftTarget =
	| { readonly kind: "document" }
	| { readonly kind: "pin"; readonly point: ElementPinPoint }
	| { readonly kind: "quote"; readonly start: number; readonly end: number; readonly exact: string }
	| { readonly kind: "lost" };

type ViewerDraftContent =
	| { readonly status: "empty" }
	| { readonly status: "saved"; readonly userComment: string; readonly target: ViewerDraftTarget };

export interface ViewerDraftReply {
	readonly kind: "draft";
	readonly owner: string;
	readonly operation: OperationId;
	readonly draft: { readonly revision: number } & ViewerDraftContent;
}

export interface ViewerTemporaryDraftReply {
	readonly kind: "temporary-draft";
	readonly owner: string;
}

export interface ViewerEarlierDraftReply {
	readonly kind: "earlier-draft";
	readonly owner: string;
	readonly draft: ViewerDraftContent;
}

export type ViewerCommentInput<
	Operation extends string = OperationId,
	Pin = ElementPinPoint,
	Choice = PinChoice,
	Quote = QuoteRange & { readonly digest: string },
> =
	| { readonly action: "prepare" }
	| { readonly action: "start"; readonly ticket: string }
	| { readonly action: "pair"; readonly ticket: string }
	| { readonly action: "check"; readonly capability: string; readonly original?: string }
	| { readonly action: "read"; readonly capability: string; readonly cursor?: string }
	| { readonly action: "quote-match"; readonly capability: string; readonly placement: string; readonly index: number }
	| {
			readonly action: "place-quote";
			readonly capability: string;
			readonly placement: string;
			readonly source: "manual" | "candidate";
			readonly range: QuoteRange;
			readonly digest: string;
	  }
	| { readonly action: "original"; readonly capability: string; readonly placement: string }
	| { readonly action: "place"; readonly capability: string; readonly placement: string; readonly choice: Choice }
	| { readonly action: "earlier"; readonly capability: string; readonly view: string; readonly cursor?: string }
	| ({ readonly action: "add"; readonly draftRevision?: number } & ViewerComment<Operation, Pin, Quote>)
	| ({
			readonly action: "edit";
			readonly annotationId: AnnotationId;
			readonly comment: string;
	  } & ViewerMutation<Operation>)
	| ({ readonly action: "delete"; readonly annotationId: AnnotationId } & ViewerMutation<Operation>)
	| ({ readonly action: "send"; readonly annotationIds: readonly AnnotationId[] } & ViewerMutation<Operation>)
	| ({ readonly action: "ask"; readonly annotationIds: readonly AnnotationId[] } & ViewerMutation<Operation>)
	| {
			readonly action: "replies";
			readonly capability: string;
			readonly annotationId: AnnotationId;
			readonly before?: ReplyId;
	  }
	| { readonly action: "check-send"; readonly capability: string; readonly batchId: BatchId }
	| { readonly action: "close"; readonly capability: string }
	| { readonly action: "close"; readonly ticket: string };

export type ViewerCommentRow = {
	readonly annotationId: AnnotationId;
	readonly comment: string;
	readonly feedback?: { readonly batchId: BatchId; readonly status: "pending" | "sent" };
} & (
	| { readonly kind: "document" }
	| {
			readonly kind: "pin";
			readonly point: ElementPinPoint;
			readonly locatable: boolean;
			readonly elementId?: string;
			readonly context?: string;
	  }
	| (QuoteRange & { readonly kind: "quote"; readonly exact: string })
);

export type Failure =
	| "unavailable"
	| "invalid"
	| "conflict"
	| "stale"
	| "unverified"
	| "binding-changed"
	| "unsafe-session-path"
	| "attempt-unavailable";
export type Reply =
	| { readonly kind: "feedback"; readonly status: "sent" | "started" | "not-started" | "pending" | "released" }
	| { readonly kind: "replies"; readonly comments: readonly string[]; readonly next?: ReplyId }
	| { readonly kind: "original"; readonly ticket: string; readonly version: number }
	| { readonly kind: "earlier"; readonly pins: readonly EarlierCommentSummary[]; readonly cursor?: string }
	| { readonly kind: "quote-match"; readonly index: number; readonly range: QuoteRange & { readonly exact: string } }
	| {
			readonly kind: "placed-quote";
			readonly placement: string;
			readonly range: QuoteRange & { readonly exact: string };
	  }
	| { readonly kind: "placed"; readonly placement: string; readonly point: ElementPinPoint }
	| { readonly kind: "prepared"; readonly ticket: string }
	| { readonly kind: "pair"; readonly code: string; readonly ticket: string }
	| { readonly kind: "checked" }
	| { readonly kind: "closed" }
	| { readonly kind: "error"; readonly reason: Failure }
	| {
			readonly kind: "page";
			readonly capability: string;
			readonly operation: OperationId;
			readonly revision: number;
			readonly comments: readonly ViewerCommentRow[];
			readonly cursor?: string;
			readonly canSend?: true;
			readonly destination?: string;
			readonly saved?: true;
			readonly addedAnnotationId?: AnnotationId;
			readonly newest?: true;
	  };
