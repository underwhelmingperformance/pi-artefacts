import type { ReplyId } from "../api/types.ts";
import type { ViewerCommentInput, ViewerCommentRow } from "../protocol/viewer-comments.ts";
import type { SelectedReply } from "./viewer-comment-reply.ts";
import { element } from "./viewer-dom.ts";

type Request = Extract<ViewerCommentInput, { readonly action: "replies" }>;

type Thread =
	| { readonly kind: "closed" }
	| { readonly kind: "open"; readonly request: Request; readonly next?: ReplyId };

interface ReplyHost {
	readonly read: (input: Request, apply: (reply?: SelectedReply) => HTMLElement | undefined) => void;
	readonly interrupt: () => void;
	readonly expire: () => HTMLElement;
	readonly stale: () => void;
}

export function createViewerReplies(host: ReplyHost) {
	const dialog = element("#comment-replies", HTMLDialogElement);
	const version = element("#reply-version", HTMLElement);
	const original = element("#comment-replies blockquote", HTMLElement);
	const status = element("#reply-status", HTMLElement);
	const list = element("#comment-replies ol", HTMLOListElement);
	const newest = element("#newest-replies", HTMLButtonElement);
	const older = element("#older-replies", HTMLButtonElement);
	const dismiss = element("#close-replies", HTMLButtonElement);
	let thread: Thread = { kind: "closed" };

	function close() {
		if (!dialog.open) {
			return;
		}
		host.interrupt();
		dialog.close();
		thread = { kind: "closed" };
		original.textContent = "";
		list.replaceChildren();
		list.hidden = true;
		older.hidden = true;
	}

	function load(before?: ReplyId) {
		if (thread.kind === "closed") {
			return;
		}
		status.textContent = "Loading replies…";
		status.focus();
		newest.disabled = true;
		older.disabled = true;
		const { request } = thread;
		host.read(before ? { ...request, before } : request, (reply): HTMLElement | undefined => {
			if (reply?.kind === "error" && reply.reason === "unavailable") {
				return host.expire();
			}
			if (reply?.kind === "error" && reply.reason === "stale") {
				close();
				host.stale();
				return undefined;
			}
			newest.disabled = false;
			older.disabled = false;
			if (reply?.kind !== "replies") {
				status.textContent = "Could not load replies. Try again.";
				return before ? older : newest;
			}
			const { next } = reply;
			thread = { kind: "open", request, ...(next ? { next } : {}) };
			older.hidden = !next;
			const items = reply.comments.map((text) => {
				const item = document.createElement("li");
				item.dir = "auto";
				item.textContent = text;
				return item;
			});
			list.replaceChildren(...items);
			list.hidden = items.length === 0;
			list.scrollTop = 0;
			status.textContent = list.hidden ? "No replies yet." : "Newest first";
			return list.hidden ? newest : list;
		});
	}

	dialog.addEventListener("cancel", (event) => {
		event.preventDefault();
		close();
	});
	dismiss.addEventListener("click", close);
	older.addEventListener("click", () => {
		if (thread.kind === "open" && thread.next) {
			load(thread.next);
		}
	});
	newest.addEventListener("click", () => {
		load();
	});

	return {
		close,
		get active() {
			return dialog.open;
		},
		control(
			this: void,
			capability: string,
			row: Pick<ViewerCommentRow, "annotationId" | "comment"> & { readonly version?: number },
		) {
			const sent = document.createElement("span");
			sent.className = "feedback-status";
			sent.textContent = "Sent";
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = "Replies";
			button.setAttribute("aria-haspopup", "dialog");
			button.setAttribute("aria-description", row.comment);
			button.dataset["replies"] = "";
			button.addEventListener("click", (event) => {
				if (!event.isTrusted || !button.isConnected || button.disabled || dialog.open) {
					return;
				}
				thread = { kind: "open", request: { action: "replies", capability, annotationId: row.annotationId } };
				version.hidden = row.version === undefined;
				version.textContent = row.version === undefined ? "" : `Original version ${row.version}`;
				original.textContent = row.comment;
				dialog.showModal();
				load();
			});
			const controls = document.createDocumentFragment();
			controls.append(sent, button);
			return controls;
		},
	};
}
