import type { AnnotationId } from "../api/types.ts";
import type { Reply, ViewerCommentInput, ViewerCommentRow } from "../protocol/viewer-comments.ts";
import type { CommentPage } from "./viewer-comment-reply.ts";

type Send = Extract<ViewerCommentInput, { readonly action: "send" | "ask" }>;
type Check = Extract<ViewerCommentInput, { readonly action: "check-send" }>;
export type FeedbackRequest = Send | Check;
export type FeedbackReply = Extract<Reply, { readonly kind: "feedback" | "error" }>;

export type FeedbackOutcome =
	| "sent"
	| "started"
	| "not-started"
	| "confirmed"
	| "pending"
	| "released"
	| "unknown"
	| "stale"
	| "binding-changed";

type State =
	| { readonly kind: "idle" }
	| { readonly kind: "confirm"; readonly page: CommentPage; readonly request: Send }
	| { readonly kind: "waiting"; readonly request: FeedbackRequest };

export class ViewerFeedback {
	#state: State = { kind: "idle" };

	preview(page: CommentPage, selected: ReadonlySet<AnnotationId>): readonly ViewerCommentRow[] | undefined {
		if (!page.canSend || this.#state.kind !== "idle") {
			return undefined;
		}
		const rows = page.comments.filter((row) => !row.feedback && selected.has(row.annotationId));
		if (rows.length === 0) {
			return undefined;
		}
		const { capability, operation, revision } = page;
		const annotationIds = rows.map((row) => row.annotationId);
		this.#state = {
			kind: "confirm",
			page,
			request: { action: "send", capability, operation, revision, annotationIds },
		};
		return rows;
	}

	check(page: CommentPage, row: ViewerCommentRow | undefined): Check | undefined {
		if (
			!page.canSend ||
			this.#state.kind !== "idle" ||
			row?.feedback?.status !== "pending" ||
			!page.comments.includes(row)
		) {
			return undefined;
		}
		const request: Check = { action: "check-send", capability: page.capability, batchId: row.feedback.batchId };
		this.#state = { kind: "waiting", request };
		return request;
	}

	confirm(page: CommentPage, action: Send["action"] = "send"): Send | undefined {
		if (this.#state.kind !== "confirm") {
			return undefined;
		}
		if (this.#state.page !== page) {
			this.reset();
			return undefined;
		}
		const request = { ...this.#state.request, action };
		this.#state = { kind: "waiting", request };
		return request;
	}

	receive(request: FeedbackRequest, reply: FeedbackReply | undefined): FeedbackOutcome | undefined {
		if (this.#state.kind !== "waiting" || this.#state.request !== request) {
			return undefined;
		}
		this.reset();
		if (reply?.kind !== "feedback") {
			return reply?.reason === "stale" || reply?.reason === "binding-changed" ? reply.reason : "unknown";
		}
		if (reply.status === "started" || reply.status === "not-started") {
			return request.action === "ask" ? reply.status : "unknown";
		}
		if (request.action === "check-send" && reply.status === "sent") {
			return "confirmed";
		}
		return reply.status === "released" && request.action !== "check-send" ? "unknown" : reply.status;
	}

	get pending() {
		return this.#state.kind === "waiting";
	}

	reset() {
		this.#state = { kind: "idle" };
	}
}
