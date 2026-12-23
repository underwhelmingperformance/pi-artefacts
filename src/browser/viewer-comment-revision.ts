import type { ElementPinPoint } from "../domain/annotation-resolution.ts";
import type { ViewerCommentInput, ViewerCommentRow } from "../protocol/viewer-comments.ts";
import type { CommentPage, SelectedReply } from "./viewer-comment-reply.ts";
import { element } from "./viewer-dom.ts";

type Revision = Extract<ViewerCommentInput, { readonly action: "edit" | "delete" }>;
type State =
	| { readonly kind: "closed" }
	| { readonly kind: "ready"; readonly target: Omit<Revision, "comment"> }
	| { readonly kind: "pending" | "retry"; readonly request: Revision }
	| { readonly kind: "stale" | "expired" };

interface RevisionHost {
	readonly pinLabel: (point: ElementPinPoint) => string;
	readonly send: (request: Revision, apply: (reply: SelectedReply | undefined) => undefined) => void;
	readonly saved: (page: CommentPage, request: Revision) => void;
	readonly refresh: () => void;
	readonly interrupt: () => void;
	readonly closeReview: () => void;
	readonly expire: () => void;
}

function preventRepeatedActivation(event: Readonly<Pick<KeyboardEvent, "key" | "repeat" | "preventDefault">>) {
	if (event.repeat && (event.key === "Escape" || event.key === "Enter")) {
		event.preventDefault();
	}
}

function control(action: Revision["action"]) {
	const button = document.createElement("button");
	button.type = "button";
	button.title = action === "edit" ? "Edit comment" : "Delete comment";
	button.setAttribute("aria-label", button.title);
	button.dataset["revision"] = action;
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("aria-hidden", "true");
	const path = document.createElementNS(svg.namespaceURI, "path");
	path.setAttribute(
		"d",
		action === "edit"
			? "M4 16 16 4a2.83 2.83 0 0 1 4 4L8 20l-5 1z M14 6l4 4"
			: "M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7",
	);
	svg.append(path);
	button.append(svg);
	return button;
}

export function createCommentRevision(host: RevisionHost) {
	const dialog = element("#revise-comment", HTMLDialogElement);
	const heading = element("#revision-heading", HTMLElement);
	const target = element("#revision-target", HTMLElement);
	const editor = element("#revision-text", HTMLTextAreaElement);
	const original = element("#revise-comment blockquote", HTMLElement);
	const message = element("#revision-status", HTMLElement);
	const confirm = element("#confirm-revision", HTMLButtonElement);
	const cancel = element("#cancel-revision", HTMLButtonElement);
	let state: State = { kind: "closed" };

	function close() {
		state = { kind: "closed" };
		dialog.close();
		editor.value = "";
		original.textContent = "";
		target.textContent = "";
	}

	function dismiss() {
		if (state.kind === "pending") {
			host.interrupt();
			receive();
			return;
		}
		if (state.kind === "retry") {
			close();
			host.closeReview();
			return;
		}
		const refresh = state.kind === "stale";
		close();
		if (refresh) {
			host.refresh();
		}
	}

	function stopped(kind: "stale" | "expired") {
		const uncertain = state.kind === "pending" || state.kind === "retry";
		state = { kind };
		editor.readOnly = true;
		confirm.hidden = true;
		cancel.textContent = kind === "stale" ? "Refresh comments" : "Close";
		const outcome = uncertain
			? "The change may have been saved. Check the comment after pairing again."
			: "This tab is no longer connected to Pi.";
		const reason = kind === "stale" ? "Comments changed." : outcome;
		message.textContent = reason + (editor.hidden === true ? "" : " Copy your text before closing.");
		cancel.focus();
	}

	function receive(result?: SelectedReply): undefined {
		if (state.kind !== "pending") {
			return;
		}
		const { request } = state;
		if (result?.kind === "page" && result.saved && result.capability === request.capability) {
			close();
			host.saved(result, request);
			return;
		}
		if (result?.kind === "error") {
			if (result.reason === "stale") {
				stopped("stale");
				return;
			}
			if (result.reason === "invalid" && request.action === "edit") {
				const { action, capability, operation, revision, annotationId } = request;
				state = { kind: "ready", target: { action, capability, operation, revision, annotationId } };
				editor.readOnly = false;
				confirm.disabled = false;
				confirm.textContent = "Save changes";
				cancel.textContent = "Cancel";
				message.textContent = "Remove control characters such as tabs and try again.";
				editor.focus();
				return;
			}
			if (result.reason !== "unverified" && result.reason !== "conflict") {
				host.expire();
				return;
			}
		}
		state = { kind: "retry", request };
		message.textContent =
			request.action === "edit"
				? "The change may have been saved. Retry to confirm it or copy your text before closing review."
				: "The comment may have been deleted. Retry to confirm the deletion.";
		confirm.disabled = false;
		confirm.textContent = request.action === "edit" ? "Retry save" : "Retry deletion";
		cancel.textContent = "Disconnect comments";
		confirm.focus();
	}

	function prepare(): Revision | undefined {
		if (state.kind === "retry") {
			return state.request;
		}
		if (state.kind !== "ready") {
			return undefined;
		}
		const { action, ...identity } = state.target;
		if (action === "delete") {
			return { ...identity, action };
		}
		if (!editor.value.trim()) {
			message.textContent = "Enter a comment or cancel this edit.";
			editor.focus();
			return undefined;
		}
		return { ...identity, action, comment: editor.value };
	}

	dialog.addEventListener("keydown", preventRepeatedActivation);
	confirm.addEventListener("click", (event) => {
		if (!event.isTrusted || !navigator.userActivation.isActive) {
			return;
		}
		const request = prepare();
		if (!request) {
			return;
		}
		state = { kind: "pending", request };
		editor.readOnly = true;
		confirm.disabled = true;
		message.textContent = request.action === "edit" ? "Saving…" : "Deleting…";
		cancel.textContent = "Stop waiting";
		host.send(request, receive);
	});
	cancel.addEventListener("click", dismiss);
	dialog.addEventListener("cancel", (event) => {
		event.preventDefault();
		dismiss();
	});

	return {
		controls(page: CommentPage, row: ViewerCommentRow) {
			const group = document.createElement("span");
			group.className = "comment-actions";
			group.addEventListener("keydown", preventRepeatedActivation);
			function addButton(action: Revision["action"]) {
				const button = control(action);
				button.addEventListener("click", (event) => {
					if (!event.isTrusted || button.disabled || !button.isConnected || state.kind !== "closed") {
						return;
					}
					const { capability, operation, revision } = page;
					state = {
						kind: "ready",
						target: { action, capability, operation, revision, annotationId: row.annotationId },
					};
					const editing = action === "edit";
					switch (row.kind) {
						case "document": {
							target.textContent = "Whole artefact";
							break;
						}
						case "quote": {
							target.textContent = `Selected text · ${row.exact}`;
							break;
						}
						case "pin": {
							target.textContent = row.locatable ? `Selected detail · ${host.pinLabel(row.point)}` : "Selected detail";
							break;
						}
					}
					heading.textContent = editing ? "Edit comment" : "Delete this comment?";
					original.hidden = editing;
					original.textContent = editing ? "" : row.comment;
					editor.hidden = !editing;
					editor.readOnly = false;
					editor.value = editing ? row.comment : "";
					confirm.textContent = editing ? "Save changes" : "Delete comment";
					confirm.hidden = false;
					confirm.disabled = false;
					cancel.textContent = "Cancel";
					message.textContent = editing ? "Only the local comment will change." : "This cannot be undone.";
					dialog.showModal();
					(editing ? editor : cancel).focus();
				});
				group.append(button);
			}
			addButton("edit");
			addButton("delete");
			return group;
		},
		endReview() {
			if (state.kind !== "closed") {
				stopped("expired");
			}
		},
		get active() {
			return state.kind !== "closed";
		},
	};
}
