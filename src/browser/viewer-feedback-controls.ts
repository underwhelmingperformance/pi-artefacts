import type { AnnotationId } from "../api/types.ts";
import type { ElementPinPoint } from "../domain/annotation-resolution.ts";
import type { ViewerCommentRow } from "../protocol/viewer-comments.ts";
import type { ViewerAutosave } from "./viewer-autosave.ts";
import type { CommentPage } from "./viewer-comment-reply.ts";
import { element } from "./viewer-dom.ts";
import { ViewerFeedback } from "./viewer-feedback.ts";
import type { FeedbackOutcome, FeedbackReply, FeedbackRequest } from "./viewer-feedback.ts";

interface FeedbackHost {
	readonly occurrence: (point: ElementPinPoint) => string;
	readonly page: () => CommentPage | undefined;
	readonly send: (request: FeedbackRequest, receive: (reply: FeedbackReply | undefined) => void) => void;
	readonly finish: (outcome: FeedbackOutcome) => void;
	readonly interrupt: () => void;
}

function preventRepeat(event: Readonly<Pick<KeyboardEvent, "key" | "repeat" | "preventDefault">>) {
	if (event.repeat && (event.key === "Escape" || event.key === "Enter" || event.key === " ")) {
		event.preventDefault();
	}
}

function previewItem(row: ViewerCommentRow, occurrence: FeedbackHost["occurrence"]) {
	const item = document.createElement("li");
	const target = document.createElement("strong");
	target.textContent = { document: "Whole artefact", pin: "Selected detail", quote: "Selected text" }[row.kind];
	item.append(target);
	function addPassage(text: string) {
		const passage = document.createElement("blockquote");
		passage.dir = "auto";
		passage.textContent = text;
		item.append(passage);
	}
	const comment = document.createElement("p");
	comment.dir = "auto";
	comment.textContent = row.comment;
	const details = document.createElement("details");
	const summary = document.createElement("summary");
	summary.textContent = "Location details";
	details.append(summary);
	function field(label: string, value: string) {
		const line = document.createElement("p");
		const data = document.createElement("bdi");
		data.textContent = value;
		line.append(`${label} `, data);
		details.append(line);
	}
	if (row.kind === "quote") {
		addPassage(row.exact);
		field("Start offset", String(row.start));
	}
	if (row.kind === "pin") {
		const position = row.locatable ? occurrence(row.point) : "";
		if (position) {
			target.append(` · ${position}`);
		}
		if (row.context !== undefined) {
			addPassage(row.context);
		}
		if (row.elementId !== undefined) {
			field("Element ID", row.elementId);
		}
		const { x, y } = row.point.position;
		field("Relative position", `x ${x}, y ${y}`);
	}
	item.append(comment);
	if (row.kind !== "document") {
		item.append(details);
	}
	return item;
}

export function createFeedbackControls(host: FeedbackHost) {
	const privacy = element("#send-privacy", HTMLElement);
	const checkHelp = element("#check-help", HTMLElement);
	const restriction = element("#send-restriction", HTMLElement);
	const send = element("#send-selected", HTMLButtonElement);
	const dialog = element("#send-comments", HTMLDialogElement);
	const heading = element("#send-heading", HTMLElement);
	const status = element("#send-status", HTMLElement);
	const list = element("#send-comments ol", HTMLOListElement);
	const ask = element("#confirm-ask", HTMLButtonElement);
	const confirm = element("#confirm-send", HTMLButtonElement);
	const cancel = element("#cancel-send", HTMLButtonElement);
	const feedback = new ViewerFeedback();
	const selected = new Set<AnnotationId>();
	const controls: (HTMLInputElement | HTMLButtonElement)[] = [];

	function close() {
		feedback.reset();
		dialog.close();
		list.replaceChildren();
		list.hidden = true;
	}

	function dismiss() {
		const waiting = feedback.pending;
		close();
		if (waiting) {
			host.interrupt();
			host.finish("unknown");
		}
	}

	function show(rows: readonly ViewerCommentRow[], destination: string | undefined) {
		heading.textContent = "Send to Pi?";
		const recipient = document.createElement("bdi");
		recipient.textContent = destination ?? "Paired session";
		const guidance = document.createElement("span");
		guidance.className = "send-guidance";
		guidance.textContent =
			"Ask Pi for a reply now, or send without requesting one. Your other notes stay private. You can’t edit or delete sent comments.";
		status.replaceChildren("Pi conversation · ", recipient, " ", guidance);
		list.replaceChildren(...rows.map((row) => previewItem(row, host.occurrence)));
		list.hidden = false;
		list.scrollTop = 0;
		ask.hidden = false;
		confirm.hidden = false;
		cancel.textContent = "Cancel";
		dialog.showModal();
		cancel.focus();
	}

	function run(input: FeedbackRequest) {
		const checking = input.action === "check-send";
		heading.textContent = checking ? "Check delivery" : "Send comments to Pi";
		status.textContent = checking ? "Checking delivery…" : "Sending comments…";
		ask.hidden = true;
		confirm.hidden = true;
		cancel.textContent = "Stop waiting";
		if (!dialog.open) {
			dialog.showModal();
		}
		cancel.focus();
		host.send(input, (reply) => {
			const result = feedback.receive(input, reply);
			if (result === undefined) {
				return;
			}
			close();
			host.finish(result);
		});
	}

	dialog.addEventListener("keydown", preventRepeat);
	dialog.addEventListener("cancel", (event) => {
		event.preventDefault();
		dismiss();
	});
	cancel.addEventListener("click", dismiss);
	function submit(event: Readonly<Pick<MouseEvent, "isTrusted" | "detail" | "currentTarget">>) {
		const page = host.page();
		if (
			!event.isTrusted ||
			!navigator.userActivation.isActive ||
			event.detail > 1 ||
			!page ||
			!dialog.open ||
			confirm.hidden !== false ||
			confirm.disabled
		) {
			return;
		}
		const input = feedback.confirm(page, event.currentTarget === ask ? "ask" : "send");
		if (input) {
			run(input);
		}
	}
	confirm.addEventListener("click", submit);
	ask.addEventListener("click", submit);
	function preview(page: CommentPage, ids: ReadonlySet<AnnotationId>) {
		if (dialog.open || host.page() !== page) {
			return;
		}
		const rows = feedback.preview(page, ids);
		if (rows) {
			show(rows, page.destination);
		}
	}

	function previewOne(page: CommentPage, id: AnnotationId) {
		preview(page, new Set([id]));
	}

	function askControl(page: CommentPage, row: ViewerCommentRow) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "ask-private";
		button.textContent = "Ask Pi…";
		button.setAttribute("aria-description", row.comment);
		button.addEventListener("keydown", preventRepeat);
		button.addEventListener("click", (event) => {
			if (event.isTrusted && !button.disabled && button.isConnected) {
				previewOne(page, row.annotationId);
			}
		});
		controls.push(button);
		return button;
	}

	send.addEventListener("keydown", preventRepeat);
	send.addEventListener("click", (event) => {
		const page = host.page();
		if (event.isTrusted && !send.disabled && page) {
			preview(page, selected);
		}
	});

	function control(row: ViewerCommentRow, index: number) {
		if (row.feedback) {
			const check = document.createElement("button");
			check.type = "button";
			check.textContent = "Check delivery";
			check.setAttribute("aria-describedby", checkHelp.id);
			check.addEventListener("keydown", preventRepeat);
			check.addEventListener("click", (event) => {
				const page = host.page();
				if (!event.isTrusted || check.disabled || !check.isConnected || !page || dialog.open) {
					return;
				}
				const request = feedback.check(page, row);
				if (request) {
					run(request);
				}
			});
			controls.push(check);
			return check;
		}
		const input = document.createElement("input");
		input.type = "checkbox";
		input.autocomplete = "off";
		input.setAttribute("aria-label", `Select comment ${index + 1}`);
		input.setAttribute("aria-description", row.comment);
		input.addEventListener("keydown", preventRepeat);
		input.addEventListener("change", (event) => {
			if (!event.isTrusted || input.disabled || !input.isConnected || dialog.open) {
				return;
			}
			if (input.checked) {
				selected.add(row.annotationId);
			} else {
				selected.delete(row.annotationId);
			}
			send.disabled = selected.size === 0;
		});
		controls.push(input);
		return input;
	}
	return {
		dismiss,
		control,
		askControl,
		previewOne,
		replace(page?: CommentPage) {
			close();
			selected.clear();
			controls.length = 0;
			send.hidden = !page?.canSend || !page.comments.some((row) => !row.feedback);
			privacy.hidden = send.hidden;
			checkHelp.hidden = !page?.canSend || !page.comments.some((row) => row.feedback?.status === "pending");
		},
		sync(disabled: boolean, draft: ViewerAutosave["feedbackState"]) {
			restriction.hidden = draft !== "blocked" || controls.length === 0;
			const locked = disabled || draft !== "ready";
			for (const input of controls) {
				input.disabled = locked;
			}
			send.disabled = locked || selected.size === 0;
			ask.disabled = locked;
			confirm.disabled = locked;
		},
		get active() {
			return dialog.open;
		},
		get pending() {
			return feedback.pending;
		},
	};
}
