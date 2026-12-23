import type { ElementPinPoint } from "../domain/annotation-resolution.ts";
import type {
	ViewerCommentInput,
	ViewerDraftInput,
	ViewerDraftTarget,
	ViewerEarlierDraftInput,
} from "../protocol/viewer-comments.ts";
import { showSource } from "./source-view.ts";
import { ViewerActions } from "./viewer-actions.ts";
import { createViewerAddSubmission } from "./viewer-add-submission.ts";
import { ViewerAutosave } from "./viewer-autosave.ts";
import {
	decodeCommentReply,
	decodeDraftReply,
	decodeEarlierDraftReply,
	decodeFeedbackReply,
	record,
} from "./viewer-comment-reply.ts";
import type { CommentPage, SelectedReply } from "./viewer-comment-reply.ts";
import { createCommentRevision } from "./viewer-comment-revision.ts";
import { data, element } from "./viewer-dom.ts";
import { sameTarget } from "./viewer-draft.ts";
import type { DraftContent } from "./viewer-draft.ts";
import { createViewerEarlierPins } from "./viewer-earlier-pins.ts";
import { createElementPicker } from "./viewer-element-picker.ts";
import type { FrameInput, Placement, RestoreFocus } from "./viewer-element-picker.ts";
import { createFeedbackControls } from "./viewer-feedback-controls.ts";
import type { FeedbackOutcome, FeedbackReply, FeedbackRequest } from "./viewer-feedback.ts";
import { createViewerPairing } from "./viewer-pairing.ts";
import { ViewerPinPages } from "./viewer-pin-pages.ts";
import type { QuoteRequest } from "./viewer-quote-chooser.ts";
import type { SelectedText } from "./viewer-quote.ts";
import { createViewerReplies } from "./viewer-replies.ts";

type Request = ViewerCommentInput<string, string, string, SelectedText>;
type WireRequest =
	| Exclude<Request, { readonly action: "place-quote" }>
	| QuoteRequest
	| ViewerDraftInput<string, string, SelectedText>
	| ViewerEarlierDraftInput;
type SelectedRequest = Exclude<
	Request,
	{ readonly action: "earlier" | "place" | QuoteRequest["action"] | "original" | FeedbackRequest["action"] }
>;
type Authority =
	| { readonly kind: "unpaired" | "blocked"; readonly page?: never; readonly older?: never }
	| {
			readonly kind: "paired";
			readonly page: CommentPage;
			readonly older: boolean;
			readonly freshness: "current" | "stale" | "released";
	  }
	| { readonly kind: "uncertain"; readonly page: CommentPage | undefined; readonly older: boolean };
type Selection =
	| { readonly kind: "document" | "lost"; readonly point?: never }
	| { readonly kind: "quote"; readonly quote: SelectedText; readonly point?: never }
	| { readonly kind: "element"; readonly point: ElementPinPoint };

function selectionFields(selection: Selection) {
	if (selection.kind === "quote") {
		return { quote: selection.quote };
	}
	return selection.point ? { pin: selection.point } : {};
}

const earlierDraftMessages = {
	loading: "Looking for an earlier private draft…",
	empty: "No earlier private draft found.",
	failed: "Could not check for an earlier private draft. Try again.",
	found: "Earlier private draft found. Check the wording and location before copying.",
};

const composerLabels = {
	document: ["Whole artefact", "Comment on the page"],
	element: ["Selected detail", "Comment on this detail"],
	lost: ["Selected detail", "Comment on this detail"],
	quote: ["Selected text", "Comment on this text"],
} as const;

type PairingOrigin =
	| { readonly kind: "review" }
	| { readonly kind: "quote"; readonly quote: SelectedText }
	| { readonly kind: "pick"; readonly view: number };
interface FocusSnapshot {
	readonly active: EventTarget | null;
	readonly epoch: number;
}
type PickTarget =
	| { readonly kind: "start" }
	| { readonly kind: "select"; readonly point: ElementPinPoint; readonly frameInput: FrameInput };
type PickCheck = PickTarget &
	FocusSnapshot & {
		readonly visit: number;
		readonly view: number;
		readonly capability: string;
	};
type ControlOrigin = FocusSnapshot & { readonly kind: "control" };
type FocusOrigin = ControlOrigin | PickCheck;
type Apply = (result: SelectedReply | undefined) => HTMLElement | undefined;

async function quoteDigest(exact: string): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(exact));
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function encodeRequest(
	input: WireRequest,
): Promise<
	| ViewerCommentInput<string, string, string, string>
	| ViewerDraftInput<string, string, string>
	| ViewerEarlierDraftInput
> {
	if (input.action === "place-quote") {
		const { start, end, exact } = input.range;
		return { ...input, range: { start, end }, digest: await quoteDigest(exact) };
	}
	if ((input.action !== "add" && input.action !== "save-draft") || input.quote === undefined) {
		return input;
	}
	const { start, end, exact } = input.quote;
	return { ...input, quote: JSON.stringify({ start, end, digest: await quoteDigest(exact) }) };
}

async function request(endpoint: string, input: WireRequest, signal: Readonly<AbortSignal>): Promise<unknown> {
	try {
		const fields = new URLSearchParams();
		for (const [key, value] of Object.entries(await encodeRequest(input))) {
			if (key === "range" && input.action === "place-quote") {
				fields.set(key, JSON.stringify(value));
				continue;
			}
			fields.set(
				key,
				key === "annotationIds" && (input.action === "send" || input.action === "ask")
					? input.annotationIds.join(",")
					: String(value),
			);
		}
		const response = await fetch(endpoint, {
			method: "POST",
			signal,
			credentials: "omit",
			redirect: "error",
			referrerPolicy: "no-referrer",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: fields,
		});
		const reply: unknown = await response.json();
		return response.ok || (record(reply) && reply["kind"] === "error") ? reply : undefined;
	} catch {
		// A failed exchange does not establish whether a submission committed.
		return undefined;
	}
}

function closeRequest(
	authority: Authority,
	ticket: string | undefined,
): Extract<SelectedRequest, { readonly action: "close" }> | undefined {
	if (authority.page) {
		return { action: "close", capability: authority.page.capability };
	}
	return ticket === undefined ? undefined : { action: "close", ticket };
}

function reviewComments(copy: (value: string) => Promise<void>) {
	const review = element("#viewer-comments", HTMLElement);
	const endpoint = data(review, "url");
	const open = element("#open-comment", HTMLButtonElement);

	const pairing = element("#review-pairing", HTMLElement);
	const pairingHelp = element("#pairing-help", HTMLElement);
	const code = element("#pairing-code", HTMLElement);
	const copyCode = element("#copy-code", HTMLButtonElement);
	const copyStatus = element("#copy-status", HTMLElement);
	const proceed = element("#continue-review", HTMLButtonElement);
	const composer = element("#comment-composer", HTMLElement);
	const heading = element("#comment-heading", HTMLElement);
	const target = element("#comment-target", HTMLElement);
	const targetOrdinal = element("#comment-target strong", HTMLElement);
	const targetLabel = element("#comment-target bdi", HTMLElement);
	const textLabel = element("#comment-label", HTMLElement);
	const form = element("#comment-form", HTMLFormElement);
	const text = element("#whole-artefact-comment", HTMLTextAreaElement);
	const add = element("#add-comment", HTMLButtonElement);
	const ask = element("#ask-comment", HTMLButtonElement);
	const newSubmission = element("#new-submission", HTMLButtonElement);
	const refresh = element("#refresh-comments", HTMLButtonElement);
	const retryComments = element("#retry-comments", HTMLButtonElement);
	const notice = element("#comment-status", HTMLElement);
	const details = element("#comments", HTMLDetailsElement);
	const summary = element("#comments > summary", HTMLElement);
	const list = element("#submitted-annotations", HTMLElement);
	const empty = element("#empty-comments", HTMLElement);
	const newest = element("#newest-comments", HTMLButtonElement);
	const older = element("#older-comments", HTMLButtonElement);
	const close = element("#close-review", HTMLButtonElement);
	const dismiss = element("#dismiss-review", HTMLButtonElement);
	const pairingFlow = createViewerPairing();
	const actions = new ViewerActions<AbortController, Extract<PickCheck, { readonly kind: "select" }>>();
	let pairingOrigin: PairingOrigin = { kind: "review" };
	let authority: Authority = { kind: "unpaired" };
	let selection: Selection = { kind: "document" };
	let revealingComments = false;
	let focusEpoch = 0;
	let pickWindowEpoch = 0;
	function revealComposer() {
		if (document.activeElement !== text || !matchMedia("(max-width: 48rem)").matches) {
			return;
		}
		const height = visualViewport?.height ?? document.documentElement.clientHeight;
		if (composer.offsetHeight <= height) {
			composer.scrollIntoView({ block: "nearest" });
			return;
		}
		const { top } = (target.hidden === false ? target : text).getBoundingClientRect();
		const { bottom } = add.getBoundingClientRect();
		const offset = visualViewport?.offsetTop ?? 0;
		if (bottom - top <= height && (top < offset || bottom > offset + height)) {
			window.scrollBy(0, (top + bottom - height) / 2 - offset);
		}
	}
	text.addEventListener("focus", revealComposer);
	visualViewport?.addEventListener("resize", revealComposer);
	new ResizeObserver(revealComposer).observe(composer);
	document.addEventListener("focusin", () => {
		focusEpoch++;
	});
	// A tab round trip can return window focus without focusing a shell control.

	function retirePickFocus() {
		pickWindowEpoch++;
	}
	addEventListener("focus", retirePickFocus);
	addEventListener("blur", () => {
		if (!document.hasFocus()) {
			retirePickFocus();
		}
	});
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) {
			retirePickFocus();
		}
	});
	const picker = createElementPicker(
		(point, frameInput) => {
			if (earlierPins?.picked(point) !== true) {
				requestPick({ kind: "select", point, frameInput });
			}
		},
		() => {
			actions.clearSelection();
			if (selection.kind === "element") {
				selection = { kind: "lost" };
				drafts.edit();
			}
		},
		syncControls,
		() => focusEpoch,
		(quote) => {
			if (actions.current || submission.attempt || authority.kind === "blocked" || authority.kind === "uncertain") {
				return;
			}
			selection = { kind: "quote", quote };
			if (authority.page) {
				resetPairingOrigin();
				drafts.edit();
			} else {
				pairingOrigin = { kind: "quote", quote };
			}
			composer.hidden = false;
			notice.textContent = "";
			syncControls();
			if (authority.page) {
				text.focus();
			} else {
				start();
			}
		},
	);
	const submission = createViewerAddSubmission({
		storage: {
			read: (key) => sessionStorage.getItem(key) ?? undefined,
			write: (key, value) => {
				sessionStorage.setItem(key, value);
			},
			remove: (key) => {
				sessionStorage.removeItem(key);
			},
		},
		recovery: data(review, "recovery"),
		commentLimit: text.maxLength,
		isPin: (pin): pin is ElementPinPoint => picker?.validPoint(pin) === true,
	});

	let pendingRestore = submission.attempt;

	const revision = createCommentRevision({
		pinLabel: (point) => picker?.label(point) ?? "Open Preview to locate this pin",
		send: (change, receive) => {
			void act(change, receive);
		},
		saved: (page, change) => {
			showPage(page);
			notice.textContent = change.action === "edit" ? "Comment updated locally" : "Comment deleted";
			syncControls();
			const index = page.comments.findIndex((row) => row.annotationId === change.annotationId);
			const edit = list.children[index]?.querySelector<HTMLButtonElement>("button[data-revision=edit]");
			(edit ?? (list.hidden === true ? summary : list)).focus();
		},
		refresh: () => {
			if (authority.kind === "paired") {
				authority = { ...authority, freshness: "stale" } as const;
			}
			read(undefined, true);
		},
		interrupt: () => {
			actions.cancel()?.abort();
			syncControls();
		},
		closeReview: () => {
			void closeReview();
		},
		expire: () => {
			endExpiredReview();
			syncControls();
		},
	});

	const replies = createViewerReplies({
		read: (input, apply) => {
			void act(input, apply);
		},
		interrupt: () => {
			if (actions.current?.action === "replies") {
				actions.cancel()?.abort();
				syncControls();
			}
		},
		expire: () => endExpiredReview(),
		stale: () => {
			finishFeedback("stale");
		},
	});

	const feedback = createFeedbackControls({
		occurrence: (point) => picker?.occurrence(point) ?? "",
		page: () => (authority.kind === "paired" && authority.freshness === "current" ? authority.page : undefined),
		send: (input, receive) => {
			void submitFeedback(input, receive);
		},
		interrupt: () => {
			actions.cancel()?.abort();
		},
		finish: finishFeedback,
	});

	const discard = element("#discard-draft", HTMLButtonElement);
	const retryDraft = element("#retry-draft", HTMLButtonElement);
	const draftStatus = element("#draft-status", HTMLElement);
	const findEarlier = element("#find-earlier-draft", HTMLButtonElement);
	const earlierDraft = element("#earlier-draft", HTMLElement);
	const earlierText = element("#earlier-draft blockquote", HTMLElement);
	const earlierTarget = element("#earlier-target", HTMLElement);
	const copyEarlier = element("#copy-earlier-draft", HTMLButtonElement);
	const dismissEarlier = element("#dismiss-earlier-draft", HTMLButtonElement);
	const conflict = element("#draft-conflict", HTMLElement);
	const localTarget = element("#local-target", HTMLElement);
	const savedText = element("#draft-conflict blockquote", HTMLElement);
	const savedTarget = element("#saved-target", HTMLElement);
	const useSaved = element("#use-saved", HTMLButtonElement);
	const keepEdits = element("#keep-edits", HTMLButtonElement);
	const rejectedDraft = document.createTextNode("This comment was not accepted. Check the text and try again.");

	function draftContent(): DraftContent {
		const userComment = text.value;
		if (selection.kind === "quote") {
			return { userComment, target: { kind: "quote", ...selection.quote } };
		}
		if (selection.kind === "element") {
			return { userComment, target: { kind: "pin", point: selection.point } };
		}
		return { userComment, target: { kind: selection.kind } };
	}

	const drafts = new ViewerAutosave({
		request: async (input, signal) => {
			const decode = input.action === "earlier-draft" ? decodeEarlierDraftReply : decodeDraftReply;
			return decode(
				await request(endpoint, input, signal),
				(point) => picker?.validPoint(point) === true,
				text.maxLength,
			);
		},
		schedule: (task) => {
			const timer = globalThis.setTimeout(task, 350);
			return () => {
				globalThis.clearTimeout(timer);
			};
		},
		content: draftContent,
		restore: ({ userComment, target: anchor }) => {
			if (text.value !== userComment) {
				text.value = userComment;
			}
			if (userComment !== "") {
				composer.hidden = false;
			}
			if (anchor.kind === "quote") {
				const { end, exact } = anchor;
				selection = { kind: "quote", quote: { start: anchor.start, end, exact } };
			} else if (anchor.kind === "pin") {
				selection = { kind: "element", point: anchor.point };
			} else {
				selection = { kind: anchor.kind };
			}
		},
		update: syncControls,
		refuse: (reason) => {
			if (reason === "invalid") {
				notice.replaceChildren(rejectedDraft);
				return;
			}
			actions.cancel()?.abort();
			if (reason === "unavailable") {
				endExpiredReview();
			} else {
				endChangedBinding();
			}
			syncControls();
		},
	});

	function describeTarget(anchor: ViewerDraftTarget) {
		switch (anchor.kind) {
			case "quote": {
				return `Text at offsets ${anchor.start} to ${anchor.end} · ${anchor.exact}`;
			}
			case "pin": {
				const { position } = anchor.point;
				return picker
					? `Target ${picker.ordinal(anchor.point)} · ${picker.label(anchor.point)} · x ${position.x}, y ${position.y}`
					: "Selected detail";
			}
			case "document": {
				return "Whole artefact";
			}
			case "lost": {
				return "Target unavailable";
			}
			default: {
				return anchor satisfies never;
			}
		}
	}

	function draftMessage() {
		const { unsaved } = drafts;
		if (!submission.attempt && unsaved !== "none") {
			return unsaved === "conflict"
				? "Your edit conflicts with the saved draft. Pair again to compare them before reloading."
				: "This edit may only be in this tab. Pair again to check it before reloading.";
		}
		if (drafts.status === "moved") {
			return "Choose whether to copy your previous edit to this conversation point.";
		}
		if (drafts.status === "temporary") {
			return "Draft stays in this tab until you reload. Pi cannot reopen this conversation point.";
		}
		if (drafts.status === "loading") {
			return "Checking for a private draft…";
		}
		if (drafts.status === "failed") {
			return "Could not load the private draft. Retry before editing.";
		}
		const { editor } = drafts;
		if (!editor) {
			return "";
		}
		if (drafts.earlier.kind !== "idle") {
			return earlierDraftMessages[drafts.earlier.kind];
		}
		const { state } = editor;
		switch (state.kind) {
			case "clean": {
				if (!editor.saved) {
					return "";
				}
				return editor.content.userComment === ""
					? "The saved draft remains until you choose Discard draft."
					: "Draft saved privately.";
			}
			case "dirty": {
				if (editor.content.target.kind === "lost") {
					return "Choose a target to save your edits.";
				}
				return "Unsaved edits";
			}
			case "saving": {
				return state.change.action === "save-draft" ? "Saving privately…" : "Discarding draft…";
			}
			case "uncertain": {
				return "Could not confirm the draft change. Retry to check it.";
			}
			case "conflict": {
				return state.saved.userComment === editor.content.userComment && editor.content.target.kind === "quote"
					? "Choose the selected text or the saved target for this draft."
					: "Choose which draft to keep.";
			}
			default: {
				return state satisfies never;
			}
		}
	}

	function syncDraft() {
		const { editor } = drafts;
		const state = editor?.state;
		if (state?.kind === "clean") {
			rejectedDraft.remove();
		}
		const message = draftMessage();
		if (draftStatus.textContent !== message) {
			draftStatus.textContent = message;
		}
		const { moved } = drafts;
		conflict.hidden = !moved && state?.kind !== "conflict";
		if (moved) {
			composer.hidden = false;
			localTarget.textContent = "Edit from the previous conversation point";
			savedTarget.textContent = moved.userComment ? describeTarget(moved.target) : "No draft here";
			savedText.textContent = moved.userComment;
			useSaved.textContent = moved.userComment ? "Use this point’s draft" : "Clear my editor";
			keepEdits.textContent = "Copy to this point";
		} else if (state?.kind === "conflict") {
			const { userComment, target: anchor } = state.saved;
			localTarget.textContent = `Your edit · ${describeTarget(draftContent().target)}`;
			savedTarget.textContent =
				userComment === "" ? "No draft is saved. Check Comments before adding this text." : describeTarget(anchor);
			savedText.textContent = userComment;
			useSaved.textContent = userComment === "" ? "Clear my editor" : "Use saved draft";
			keepEdits.textContent =
				userComment === text.value && selection.kind === "quote" ? "Use selected text" : "Keep my edits";
		} else {
			localTarget.textContent = "";
			savedText.textContent = "";
			savedTarget.textContent = "";
		}
		const locked = busy(authority.kind !== "paired" || submission.attempt !== undefined);
		const { earlier } = drafts;
		const found = earlier.kind === "found";
		const disabled = locked || picker?.picking() === true;
		findEarlier.hidden = found || !drafts.canFindEarlier;
		findEarlier.disabled = disabled || earlier.kind === "loading";
		earlierDraft.hidden = !found;
		earlierText.textContent = found ? earlier.content.userComment : "";
		earlierTarget.textContent = found ? describeTarget(earlier.content.target) : "";
		copyEarlier.disabled = disabled || !found;
		dismissEarlier.disabled = disabled || !found;
		useSaved.disabled = locked;
		keepEdits.disabled = locked;
		if (drafts.status === "failed") {
			composer.hidden = false;
		}
		retryDraft.hidden = state?.kind !== "uncertain" && drafts.status !== "failed";
		retryDraft.disabled = locked;
		if (drafts.status === "failed" && feedback.active && !feedback.pending) {
			feedback.dismiss();
			retryDraft.focus();
		}
		discard.hidden = editor === undefined || (!editor.saved && !text.value) || submission.attempt !== undefined;
		discard.disabled = locked || state?.kind === "conflict" || state?.kind === "saving" || state?.kind === "uncertain";
	}

	async function showEarlierDraft() {
		const origin = focusOrigin();
		const visit = pickWindowEpoch;
		await drafts.findEarlier();
		if (visit === pickWindowEpoch && document.hasFocus() && unchanged(origin)) {
			(drafts.earlier.kind === "found" ? earlierDraft : findEarlier).focus();
		}
	}

	findEarlier.addEventListener("click", (event) => {
		if (event.isTrusted && !findEarlier.disabled) {
			void showEarlierDraft();
		}
	});
	copyEarlier.addEventListener("click", (event) => {
		if (!event.isTrusted || copyEarlier.disabled) {
			return;
		}
		void drafts.copyEarlier();
		text.focus();
	});
	dismissEarlier.addEventListener("click", () => {
		drafts.dismissEarlier();
		findEarlier.focus();
	});
	text.addEventListener("input", () => {
		drafts.edit();
	});

	function resolveDraft(choice: "saved" | "local") {
		picker?.stop();
		drafts.resolve(choice);
		text.focus();
	}

	useSaved.addEventListener("click", () => {
		resolveDraft("saved");
	});
	keepEdits.addEventListener("click", () => {
		resolveDraft("local");
	});
	discard.addEventListener("click", () => {
		picker?.stop();
		void drafts.flush("discard");
	});
	retryDraft.addEventListener("click", () => {
		const state = drafts.editor?.state;
		if (state?.kind === "uncertain" && state.change.action === "discard-draft") {
			picker?.stop();
		}
		void drafts.retry();
	});

	function syncLocate(locate: Readonly<Pick<HTMLButtonElement, "toggleAttribute">>, kind: "pin" | "quote" = "pin") {
		if (picker) {
			const ready = kind === "quote" ? picker.canSubmit() : picker.available();
			locate.toggleAttribute("hidden", !picker.visible());
			locate.toggleAttribute(
				"disabled",
				actions.current?.action === "close" || authority.kind === "uncertain" || !ready,
			);
		}
	}

	function quoteControl(range: SelectedText): HTMLButtonElement | undefined {
		if (!picker) {
			return undefined;
		}
		const locate = document.createElement("button");
		locate.type = "button";
		locate.dataset["locateQuote"] = "";
		locate.textContent = "Locate text";
		syncLocate(locate, "quote");
		locate.addEventListener("click", (event) => {
			if (event.isTrusted && !locate.disabled && locate.isConnected) {
				picker.revealQuote(range);
			}
		});
		return locate;
	}

	function revealComments() {
		if (!details.open) {
			revealingComments = true;
			details.open = true;
		}
		return summary;
	}

	const pinPages = picker ? new ViewerPinPages(picker, syncLocate, revealComments) : undefined;
	const earlierPins = createViewerEarlierPins(
		pinPages,
		quoteControl,
		replies.control,
		details,
		document.querySelector("#rendition-panel"),
		{
			earlier: (fields, signal) => request(endpoint, { action: "earlier", ...fields }, signal),
			original: (fields, signal) => request(endpoint, fields, signal),
		},
		() =>
			actions.current?.action === "close" || authority.kind === "uncertain" || authority.kind === "blocked"
				? undefined
				: authority.page?.capability,
		() => actions.current === undefined,
		(reason) => {
			if (reason === "binding-changed") {
				endChangedBinding("removed-pin");
			} else {
				endExpiredReview("removed-pin");
			}
			syncControls();
		},
		picker
			? {
					picker,
					canPickElements: picker.button !== undefined,
					save: (fields, signal) => request(endpoint, { action: "place", ...fields }, signal),
					quote: (fields, signal) => request(endpoint, fields, signal),
				}
			: undefined,
	);

	function syncComposerTarget(pendingAdd: typeof submission.attempt) {
		const point = pendingAdd ? pendingAdd.pin : selection.point;
		const selected = selection.kind === "quote" ? selection.quote : undefined;
		const quote = pendingAdd ? pendingAdd.quote : selected;
		const pickAgain = selection.kind === "lost" && !pendingAdd;
		const isElement = Boolean(point) || pickAgain;
		const hint = pickAgain ? "In Preview, choose Point on page again before adding this comment." : "";
		const label = quote?.exact ?? (point && picker ? picker.label(point) : hint);
		target.toggleAttribute("data-quote", quote !== undefined);
		const ordinal = point && picker ? picker.occurrence(point) : "";
		const [title, fieldLabel] = composerLabels[point ? "element" : selection.kind];
		heading.textContent = title;
		textLabel.textContent = fieldLabel;
		if (targetOrdinal.textContent !== ordinal) {
			targetOrdinal.textContent = ordinal;
		}
		if (targetLabel.textContent !== label) {
			targetLabel.textContent = label;
		}
		target.hidden = !isElement && !quote;
		if (isElement || quote) {
			text.setAttribute("aria-describedby", target.id);
		} else {
			text.removeAttribute("aria-describedby");
		}
	}
	const openLabel = open.textContent;
	const checkPreviousAdd = "A previous submission may have saved. Pair with Pi to check the same submission.";
	const pickPaired = "Connected. Choose Point on page and select a detail.";

	function loadDraft(capability: string) {
		if (pairingOrigin.kind === "quote") {
			const selected = pairingOrigin;
			resetPairingOrigin();
			void drafts.open(capability, selected);
			return;
		}
		void drafts.open(capability);
	}

	function resetPairingOrigin() {
		pairingOrigin = { kind: "review" };
		if (notice.textContent === pickPaired) {
			notice.textContent = "";
		}
	}

	function withReloadWarning(message: string) {
		return submission.reloadWarning ? `${message} This tab cannot recover the submission after a reload.` : message;
	}

	function retryAdd(message: string) {
		const requirement = submission.attempt?.pin ? " Open Preview to comment on this detail." : "";
		return withReloadWarning(`${message}${requirement} Try saving again to check the same submission.`);
	}

	function busy(disabled = false) {
		return disabled || actions.current !== undefined;
	}

	async function copyOffer() {
		const { state } = pairingFlow;
		if (state.kind !== "offered") {
			return;
		}
		let message = "Code copied.";
		try {
			await copy(state.code);
		} catch {
			message = "Could not copy. Type the code in Pi.";
		}
		if (pairingFlow.state === state) {
			copyStatus.textContent = message;
		}
	}

	copyCode.addEventListener("click", (event) => {
		if (event.isTrusted) {
			void copyOffer();
		}
	});

	function syncPairing() {
		const { state } = pairingFlow;
		pairing.hidden = state.kind === "inactive";
		proceed.textContent =
			state.kind === "offered" || state.kind === "offer-hidden" ? "Continue in this tab" : "Connect to Pi";
		const shownCode = state.kind === "offered" ? state.code : "";
		if (code.textContent !== shownCode) {
			code.textContent = shownCode;
			copyStatus.textContent = "";
		}
		const hideInstructions = shownCode === "";
		copyCode.hidden = hideInstructions;
		if (pairingHelp.hidden !== hideInstructions) {
			pairingHelp.hidden = hideInstructions;
			if (hideInstructions) {
				proceed.removeAttribute("aria-describedby");
			} else {
				proceed.setAttribute("aria-describedby", pairingHelp.id);
			}
		}
		proceed.disabled = busy();
	}

	function syncControls() {
		const pendingAdd = submission.attempt;
		const recovery = submission.state.kind;
		syncComposerTarget(pendingRestore ? undefined : pendingAdd);
		syncDraft();
		const draftState = drafts.editor?.state;
		const draftPending =
			authority.kind === "paired" &&
			!pendingAdd &&
			drafts.status !== "temporary" &&
			(!draftState || (draftState.kind === "saving" && draftState.change.action === "discard-draft"));
		const closing = actions.current?.action === "close";
		syncPairing();
		open.disabled = authority.kind === "blocked" || actions.savingDraft || draftPending;
		text.disabled = authority.page === undefined && authority.kind !== "blocked" && text.value.length === 0;
		const picking = picker?.picking() === true;
		text.readOnly = authority.kind !== "paired" || busy() || picking || pendingAdd !== undefined || draftPending;
		const stale = authority.kind === "paired" && authority.freshness !== "current";
		retryComments.hidden = !stale;
		retryComments.disabled = busy();
		add.disabled = busy(
			stale ||
				authority.kind !== "paired" ||
				draftPending ||
				(!pendingAdd && draftState?.kind === "conflict") ||
				(draftState?.kind === "uncertain" && draftState.change.action === "discard-draft") ||
				picking ||
				recovery === "refresh" ||
				recovery === "unverifiable" ||
				(selection.kind === "lost" && !pendingAdd) ||
				(Boolean(selection.point ?? pendingAdd?.pin) && picker?.visible() !== true),
		);
		ask.hidden = authority.kind !== "paired" || !authority.page.canSend;
		ask.disabled = ask.hidden || add.disabled;
		const locked = busy(stale || authority.kind !== "paired" || picking || recovery !== "editable");
		feedback.sync(locked, drafts.feedbackState);
		for (const button of list.querySelectorAll<HTMLButtonElement>("button[data-revision], button[data-replies]")) {
			button.disabled = locked;
		}
		const pinsSuspended = closing || authority.kind === "uncertain";
		if (picker) {
			if (pairingOrigin.kind === "pick" && pairingOrigin.view !== picker.viewEpoch()) {
				resetPairingOrigin();
			}
			picker.setReview(pinsSuspended ? undefined : authority.page?.capability);
			picker.enableQuote(
				!busy(draftPending || pinsSuspended || picking || pendingAdd !== undefined || authority.kind === "blocked"),
			);
			if (picker.button) {
				picker.button.hidden = !picker.visible();
				picker.button.disabled = busy(
					draftPending ||
						pinsSuspended ||
						!picker.available() ||
						pendingAdd !== undefined ||
						authority.kind === "blocked",
				);
			}
			for (const locate of details.querySelectorAll<HTMLButtonElement>("button[data-locate-quote]")) {
				syncLocate(locate, "quote");
			}
			for (const locate of details.querySelectorAll<HTMLButtonElement>("button[data-locate]")) {
				syncLocate(locate);
			}
		}
		newSubmission.hidden = authority.page === undefined || recovery !== "unverifiable";
		newSubmission.disabled = busy();
		refresh.hidden = recovery !== "refresh";
		refresh.disabled = busy();
		close.hidden =
			authority.page === undefined && pairingFlow.state.kind === "inactive" && actions.current?.action !== "prepare";
		close.disabled = closing;
		dismiss.hidden = !closing && authority.kind !== "uncertain";
		newest.hidden = authority.older !== true;
		older.hidden = authority.page?.cursor === undefined;
		const selectedPagingDisabled = recovery === "retry";
		newest.disabled = busy(selectedPagingDisabled);
		older.disabled = busy(selectedPagingDisabled);
		earlierPins?.sync();
	}

	function focusOrigin(): ControlOrigin {
		return { kind: "control", active: document.activeElement, epoch: focusEpoch };
	}

	function unchanged(origin: FocusOrigin) {
		return (
			focusEpoch === origin.epoch &&
			(origin.kind === "control" || (pickWindowEpoch === origin.visit && document.hasFocus())) &&
			(document.activeElement === origin.active || document.activeElement === document.body)
		);
	}

	function ownsPick(check: PickCheck) {
		return authority.page?.capability === check.capability && picker?.viewEpoch() === check.view && unchanged(check);
	}

	async function act(input: SelectedRequest, apply: Apply, origin: FocusOrigin = focusOrigin()) {
		const previous = actions.current;
		const controller = new AbortController();
		if (!actions.begin(input.action, controller)) {
			return;
		}
		previous?.handle.abort();
		syncControls();
		const raw = await request(endpoint, input, controller.signal);
		const result = decodeCommentReply(raw, picker?.validPoint);
		if (actions.current?.handle !== controller) {
			return;
		}
		let owned = true;
		if (result?.kind === "checked" && origin.kind === "select") {
			owned = (await (ownsPick(origin) && picker?.confirmFocus(origin.frameInput, controller.signal))) === true;
		}
		const completed = actions.finish(controller);
		if (!completed) {
			return;
		}
		if (!owned) {
			syncControls();
			return;
		}
		const focus = result?.kind === "error" && result.reason === "binding-changed" ? endChangedBinding() : apply(result);
		syncControls();
		if (
			focus &&
			unchanged(origin) &&
			(result?.kind === "checked" ||
				origin.kind !== "select" ||
				picker?.frameFocusSince(origin.frameInput.inputAt) === true)
		) {
			focus.focus();
		}
		if (completed.action === "read" && completed.selection) {
			checkPick(completed.selection);
		}
	}

	async function submitFeedback(input: FeedbackRequest, receive: (reply?: FeedbackReply) => void) {
		const controller = new AbortController();
		if (
			authority.kind !== "paired" ||
			authority.page.capability !== input.capability ||
			authority.freshness !== "current" ||
			!actions.begin(input.action, controller)
		) {
			receive();
			return;
		}
		syncControls();
		const raw = await request(endpoint, input, controller.signal);
		if (!actions.finish(controller)) {
			return;
		}
		receive(decodeFeedbackReply(raw));
		syncControls();
	}

	const staleFeedback = "Comments changed. Refresh comments and make a new selection.";
	const deliveryUnknown =
		"Could not confirm delivery. Reopen the artefact from Pi and reconnect in Comments. If you see Sent, Pi received your comment. Use Check delivery if available. Editable notes are still private.";

	const releasedFeedback = "Pi found no delivery. The comments are private again.";

	function finishFeedback(outcome: FeedbackOutcome) {
		if (outcome === "released" && authority.kind === "paired") {
			authority = { ...authority, freshness: "released" } as const;
			notice.textContent = `${releasedFeedback} Refreshing comments…`;
			read(undefined, true);
			return;
		}
		if (outcome === "stale" && authority.kind === "paired") {
			authority = { ...authority, freshness: "stale" } as const;
			notice.textContent = staleFeedback;
			syncControls();
			retryComments.focus();
			return;
		}
		if (outcome === "binding-changed") {
			endChangedBinding();
		} else {
			hideReview();
			const messages = {
				sent: "Comments sent to Pi. To request a reply, tell Pi “Please answer my comments.” Pair again to read replies.",
				started:
					"Sent. Pi started a reply. Watch in the terminal or reconnect in Comments to check for a saved answer. On a newer version, open Earlier comments.",
				"not-started":
					"Comments sent to Pi. A reply did not start. In the paired conversation, tell Pi “Please answer my comments.” You do not need to send them again.",
				confirmed: "Pi received your comments in the original conversation. Reconnect to read replies.",
				pending: deliveryUnknown,
				released: releasedFeedback,
				unknown: deliveryUnknown,
				stale: staleFeedback,
			};
			notice.textContent = messages[outcome];
			review.dataset["delivery"] = "";
		}
		syncControls();
		notice.focus();
	}

	function showPage(result: CommentPage, fromCursor = false) {
		feedback.replace(result);
		authority =
			authority.kind === "uncertain"
				? { kind: "uncertain", page: result, older: fromCursor }
				: { kind: "paired", page: result, older: fromCursor, freshness: "current" };
		const placements: Placement[] = [];
		const items = result.comments.map((row, index) => {
			const item = document.createElement("li");
			const message = document.createElement("p");
			message.dir = "auto";
			message.textContent = row.comment;
			item.append(message);
			const control = result.canSend && row.feedback?.status !== "sent" ? feedback.control(row, index) : undefined;
			if (control && !row.feedback) {
				item.append(control);
			}
			if (row.kind === "quote") {
				const passage = document.createElement("blockquote");
				passage.dir = "auto";
				passage.textContent = row.exact;
				item.prepend(passage);
				const locate = quoteControl(row);
				if (locate) {
					item.append(locate);
				}
			}
			if (row.kind === "pin" && row.locatable && pinPages) {
				placements.push(pinPages.control(item, row.annotationId, row.point));
			}
			if (!row.feedback) {
				const controls = revision.controls(result, row);
				if (result.canSend) {
					controls.append(feedback.askControl(result, row));
				}
				item.append(controls);
			} else if (row.feedback.status === "sent") {
				item.append(replies.control(result.capability, row));
			} else if (control) {
				item.append(control);
			}
			return item;
		});
		const replaceEntries = () => {
			list.replaceChildren(...items);
			list.hidden = items.length === 0;
			empty.hidden = !list.hidden;
		};
		if (!pinPages) {
			replaceEntries();
			return;
		}
		pinPages.replace("selected", placements, replaceEntries);
	}
	const clearEntries = () => {
		earlierPins?.clear();
		list.replaceChildren();
		list.hidden = true;
		empty.hidden = true;
	};

	function clearReview(restoreFocus: RestoreFocus = true) {
		delete review.dataset["delivery"];
		if (feedback.pending) {
			actions.cancel()?.abort();
		}
		replies.close();
		feedback.replace();
		revision.endReview();
		drafts.stop();
		resetPairingOrigin();
		pairingFlow.clear();
		authority = { kind: "unpaired" };
		submission.resetReview();
		if (pinPages) {
			pinPages.clear(clearEntries, restoreFocus);
		} else {
			clearEntries();
		}
	}

	function endExpiredReview(restoreFocus?: RestoreFocus) {
		const { pending } = feedback;
		clearReview(restoreFocus);
		if (pending) {
			notice.textContent = deliveryUnknown;
			return notice;
		}
		notice.textContent = withReloadWarning(
			`This tab is no longer connected to Pi. Choose ${openLabel} to pair again.${submission.attempt ? ` ${checkPreviousAdd}` : ""}`,
		);
		return open;
	}

	function endChangedBinding(restoreFocus?: RestoreFocus) {
		return requireReopen("This tab no longer matches the conversation. Reopen the artefact from Pi.", restoreFocus);
	}

	function requireReopen(message: string, restoreFocus?: RestoreFocus) {
		const { pending } = feedback;
		clearReview(restoreFocus);
		authority = { kind: "blocked" };
		if (pending) {
			notice.textContent = deliveryUnknown;
			return notice;
		}
		if (submission.attempt) {
			composer.hidden = pendingRestore !== undefined;
		}
		notice.textContent = withReloadWarning(
			`${message}${submission.attempt ? " A previous submission may have saved on this version." : ""}`,
		);
		return composer.hidden === false ? text : summary;
	}

	function startPrepared(origin?: ControlOrigin) {
		const { state } = pairingFlow;
		if (state.kind !== "prepared") {
			return;
		}
		void act(
			{ action: "start", ticket: state.ticket },
			(result) => {
				if (result?.kind === "error" && result.reason === "unsafe-session-path") {
					composer.hidden = !submission.attempt && text.value.length === 0;
					return requireReopen(
						"Reopen the Pi session using an absolute path without symbolic links. Then reopen the artefact from Pi.",
					);
				}
				const outcome = pairingFlow.receiveStart(result);
				if (outcome === "expired") {
					return endExpiredReview();
				}
				if (outcome === "retry") {
					notice.textContent = "Couldn’t connect to Pi. Try again.";
					return proceed;
				}
				notice.textContent = submission.attempt ? checkPreviousAdd : "";
				return copyCode;
			},
			origin,
		);
	}

	function start() {
		if (authority.kind === "blocked" || actions.current) {
			return;
		}
		delete review.dataset["delivery"];
		const { state } = pairingFlow;
		if (state.kind !== "inactive") {
			if (state.kind === "prepared") {
				startPrepared();
			} else {
				proceed.focus();
			}
			return;
		}
		const origin = focusOrigin();
		void act(
			{ action: "prepare" },
			(result): HTMLElement | undefined => {
				if (!pairingFlow.prepare(result)) {
					notice.textContent = `Could not prepare review. Choose ${openLabel} to try again.`;
					return open;
				}
				startPrepared(origin);
				return undefined;
			},
			origin,
		);
	}
	const readFailed = "Could not read comments. Try again.";

	function read(cursor: string | undefined, moveFocus: boolean) {
		if (
			revision.active ||
			feedback.active ||
			replies.active ||
			actions.current ||
			!authority.page ||
			submission.state.kind === "retry"
		) {
			return;
		}
		const fields =
			cursor === undefined
				? { capability: authority.page.capability }
				: { capability: authority.page.capability, cursor };
		const released = authority.kind === "paired" && authority.freshness === "released";
		void act({ action: "read", ...fields }, (result): HTMLElement | undefined => {
			if (result?.kind === "error" && result.reason === "unavailable") {
				return endExpiredReview();
			}
			if (result?.kind !== "page") {
				notice.textContent = released ? `${releasedFeedback} Refresh comments to see them.` : readFailed;
				return retryComments.hidden === false ? retryComments : undefined;
			}
			showPage(result, cursor !== undefined && result.newest !== true);
			if (released) {
				notice.textContent = `${releasedFeedback} Select comments again to send them.`;
				return notice;
			}
			if (notice.textContent === readFailed || notice.textContent === staleFeedback) {
				notice.textContent = "";
			}
			if (result.newest === true) {
				notice.textContent = "Comments changed. Showing the newest comments.";
			}
			if (submission.refreshed()) {
				notice.textContent = "Comments refreshed. You can add your comment now.";
				return text;
			}
			if (moveFocus && details.open) {
				return list.hidden === false ? list : summary;
			}
			return undefined;
		});
	}

	function requestPick(intent: PickTarget) {
		if (!picker || !authority.page) {
			return;
		}
		const check = {
			...focusOrigin(),
			...intent,
			visit: pickWindowEpoch,
			view: picker.viewEpoch(),
			capability: authority.page.capability,
		};
		if (actions.current) {
			if (check.kind === "select") {
				actions.deferSelection(check);
			}
			return;
		}
		checkPick(check);
	}

	function checkPick(check: PickCheck) {
		if (!picker || !ownsPick(check)) {
			return;
		}
		void act(
			{ action: "check", capability: check.capability },
			(result): HTMLElement | undefined => {
				if (result?.kind === "error" && result.reason === "unavailable") {
					return endExpiredReview();
				}
				if (!ownsPick(check)) {
					return undefined;
				}
				if (result?.kind !== "checked") {
					if (check.kind === "select" && !picker.frameFocusSince(check.frameInput.inputAt)) {
						return undefined;
					}
					notice.textContent = "Couldn’t check the connection. Choose Point on page to try again.";
					return picker.button;
				}
				if (check.kind === "start") {
					picker.start();
					return undefined;
				}
				selection = { kind: "element", point: check.point };
				drafts.edit();
				composer.hidden = false;
				notice.textContent = "";
				return text;
			},
			check,
		);
	}
	picker?.button?.addEventListener("click", (event) => {
		if (!event.isTrusted || actions.current || picker.button?.disabled !== false || submission.attempt) {
			return;
		}
		if (authority.page) {
			resetPairingOrigin();
			if (picker.picking()) {
				picker.stop(true);
				syncControls();
			} else {
				requestPick({ kind: "start" });
			}
		} else {
			if (pairingFlow.state.kind === "inactive") {
				pairingOrigin = { kind: "pick", view: picker.viewEpoch() };
			}
			start();
		}
	});
	open.addEventListener("click", () => {
		resetPairingOrigin();
		picker?.stop();
		actions.clearSelection();
		if (!submission.attempt && (authority.page || text.value === "")) {
			selection = { kind: "document" };
			drafts.edit();
		}
		syncControls();
		composer.hidden = false;
		if (authority.page) {
			text.focus();
		} else {
			start();
		}
	});
	proceed.addEventListener("click", () => {
		if (actions.current) {
			return;
		}
		if (pairingFlow.state.kind === "prepared") {
			startPrepared();
			return;
		}
		const fields = pairingFlow.beginContinue();
		if (!fields) {
			return;
		}
		notice.textContent = submission.attempt ? checkPreviousAdd : "";
		void act({ action: "pair", ...fields }, (result) => {
			if (result?.kind === "page" && pairingFlow.admit()) {
				showPage(result);
				if (pendingRestore) {
					if (pendingRestore.quote) {
						selection = { kind: "quote", quote: pendingRestore.quote };
					}
					text.value = pendingRestore.comment;
					pendingRestore = undefined;
				}
				if (!submission.attempt) {
					loadDraft(result.capability);
				}
				if (
					!submission.attempt &&
					picker?.visible() === true &&
					pairingOrigin.kind === "pick" &&
					pairingOrigin.view === picker.viewEpoch()
				) {
					notice.textContent = pickPaired;
					return notice;
				}
				notice.textContent = submission.attempt ? retryAdd("A previous submission may have saved.") : "";
				return composer.hidden === false ? text : summary;
			}
			const outcome = pairingFlow.receiveContinue(result);
			if (outcome === "expired") {
				return endExpiredReview();
			}
			if (outcome === "invalid") {
				resetPairingOrigin();
				notice.textContent = `This pairing is no longer valid. Choose ${openLabel} to pair again.`;
				return composer.hidden === false ? open : summary;
			}
			notice.textContent =
				outcome === "offered"
					? "Confirm the pairing code in Pi, then continue."
					: "Couldn’t connect. Check the code in Pi and try again.";
			return proceed;
		});
	});
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		if (
			actions.current ||
			!event.isTrusted ||
			!navigator.userActivation.isActive ||
			add.disabled ||
			(event.submitter === ask && ask.disabled) ||
			!authority.page ||
			picker?.picking() === true
		) {
			return;
		}
		const pendingAdd = submission.attempt;
		if (pendingAdd?.pin && picker?.visible() !== true) {
			return;
		}
		if (!pendingAdd && selection.point && picker?.canSubmit() !== true) {
			return;
		}
		void submitComment(authority.page, event.submitter === ask ? "preview" : "private");
	});

	async function saveBefore(action: "save-before-add" | "save-before-close") {
		const previous = actions.current;
		const controller = new AbortController();
		if (!actions.begin(action, controller)) {
			return false;
		}
		previous?.handle.abort();
		syncControls();
		await drafts.flush();
		return actions.finish(controller) !== undefined;
	}

	function matchesSubmission(page: CommentPage, result: CommentPage) {
		if (result.capability !== page.capability) {
			return false;
		}
		if (!result.addedAnnotationId) {
			return true;
		}
		const { attempt } = submission;
		const row = result.comments.find((entry) => entry.annotationId === result.addedAnnotationId);
		if (!attempt || result.revision !== attempt.revision + 1 || row?.comment !== attempt.comment) {
			return false;
		}
		if (attempt.quote) {
			return sameTarget({ kind: "quote", ...attempt.quote }, row);
		}
		return attempt.pin ? sameTarget({ kind: "pin", point: attempt.pin }, row) : row.kind === "document";
	}

	async function submitComment(page: CommentPage, intent: "private" | "preview") {
		const snapshot = focusOrigin();
		if (!submission.attempt && drafts.status !== "temporary") {
			if (!(await saveBefore("save-before-add"))) {
				return;
			}
			syncControls();
			if (
				authority.kind !== "paired" ||
				authority.page !== page ||
				actions.current ||
				drafts.editor?.state.kind !== "clean" ||
				!drafts.editor.saved ||
				(selection.point && picker?.canSubmit() !== true)
			) {
				if (unchanged(snapshot)) {
					text.focus();
				}
				return;
			}
		}
		const state = drafts.editor?.state;
		const fields = submission.begin({
			operation: page.operation,
			revision: page.revision,
			...(state?.kind === "clean" ? { draftRevision: state.revision } : {}),
			comment: text.value,
			...selectionFields(selection),
		});
		if (!fields) {
			return;
		}
		drafts.stop();
		void act({ action: "add", capability: page.capability, ...fields }, (result): HTMLElement | undefined => {
			const outcome = submission.finish(
				result?.kind === "page" && !matchesSubmission(page, result) ? undefined : result,
			);
			if ("hadTarget" in outcome && outcome.hadTarget && selection.kind === "document") {
				selection = { kind: "lost" };
				drafts.edit();
			}
			const { kind } = outcome;
			if (kind === "invalid" || kind === "stale") {
				void drafts.open(page.capability, "recover");
			}
			switch (kind) {
				case "saved": {
					if (result?.kind !== "page") {
						return add;
					}
					selection = { kind: "document" };
					showPage(result);
					text.value = "";
					composer.hidden = true;
					void drafts.open(result.capability, "added");
					if (result.addedAnnotationId === undefined) {
						notice.textContent = "Note saved. Open Comments to check its status.";
						return unchanged(snapshot) ? summary : undefined;
					}
					notice.textContent = "Saved privately. Not sent to Pi.";
					if (intent === "preview") {
						if (!unchanged(snapshot)) {
							return undefined;
						}
						revealComments();
						list.focus();
						feedback.previewOne(result, result.addedAnnotationId);
						return undefined;
					}
					return summary;
				}
				case "expired": {
					return endExpiredReview();
				}
				case "unverifiable": {
					notice.textContent = withReloadWarning(
						"Pi can no longer verify this submission. Check Comments before choosing to use a new submission.",
					);
					return newSubmission;
				}
				case "stale": {
					notice.textContent = "Comments changed before your comment was saved. Refresh comments to try again.";
					return refresh;
				}
				case "invalid": {
					notice.textContent = "This comment was not accepted. Check the text and try again.";
					return text;
				}
				case "uncertain": {
					notice.textContent = retryAdd("Could not verify that the comment was added.");
					return add;
				}
				default: {
					return kind satisfies never;
				}
			}
		});
	}
	newSubmission.addEventListener("click", () => {
		if (!authority.page || actions.current) {
			return;
		}
		const next = submission.startNew();
		if (!next) {
			return;
		}
		if (next.hadTarget && selection.kind === "document") {
			selection = { kind: "lost" };
		}
		void drafts.open(authority.page.capability, "recover");
		notice.textContent = "Refresh comments before adding the text with a new submission.";
		syncControls();
		refresh.focus();
	});
	details.addEventListener("toggle", () => {
		earlierPins?.syncDisclosure();
		if (revealingComments) {
			revealingComments = false;
			return;
		}
		if (!details.open) {
			return;
		}
		if (authority.page) {
			read(undefined, false);
		} else {
			start();
		}
	});
	retryComments.addEventListener("click", () => {
		read(undefined, true);
	});
	refresh.addEventListener("click", () => {
		read(undefined, true);
	});
	newest.addEventListener("click", () => {
		read(undefined, true);
	});
	older.addEventListener("click", () => {
		read(authority.page?.cursor, true);
	});

	function hideReview() {
		clearReview();
		composer.hidden = !submission.attempt && text.value.length === 0;
		details.open = false;
	}
	close.addEventListener("click", () => {
		void closeReview();
	});

	async function closeReview() {
		if (
			actions.current?.action !== "save-before-close" &&
			!submission.attempt &&
			authority.kind === "paired" &&
			drafts.editor &&
			(drafts.editor.state.kind === "dirty" ||
				drafts.editor.state.kind === "saving" ||
				drafts.editor.state.kind === "uncertain")
		) {
			if (!(await saveBefore("save-before-close"))) {
				return;
			}
			syncControls();
		}
		if (actions.current?.action === "prepare") {
			actions.cancel()?.abort();
			hideReview();
			notice.textContent = `Connection cancelled.${submission.attempt ? ` ${checkPreviousAdd}` : ""}`;
			syncControls();
			open.focus();
			return;
		}
		const fields = closeRequest(authority, pairingFlow.ticket);
		if (actions.current?.action === "close" || !fields) {
			return;
		}
		resetPairingOrigin();
		drafts.stop();
		notice.textContent = "Closing review…";
		void act(fields, (result) => {
			if (result?.kind === "error" && result.reason === "unavailable") {
				composer.hidden = !submission.attempt && text.value.length === 0;
				details.open = false;
				return endExpiredReview();
			}
			if (result?.kind !== "closed") {
				authority = { kind: "uncertain", page: authority.page, older: authority.older === true };
				notice.textContent = withReloadWarning(
					"Pi didn’t confirm the disconnection. Try again or hide comments in this tab.",
				);
				return close;
			}
			hideReview();
			notice.textContent = withReloadWarning(
				`Private comments disconnected.${submission.attempt ? ` ${checkPreviousAdd}` : ""}`,
			);
			return open;
		});
	}
	dismiss.addEventListener("click", () => {
		if (actions.current?.action !== "close" && authority.kind !== "uncertain") {
			return;
		}
		actions.cancel()?.abort();
		hideReview();
		notice.textContent = withReloadWarning(
			`Comments hidden in this tab. Pi didn’t confirm the disconnection.${
				submission.attempt ? ` ${checkPreviousAdd}` : ""
			}`,
		);
		syncControls();
		open.focus();
	});
	if (pendingRestore) {
		notice.textContent = checkPreviousAdd;
	}
	syncControls();
	review.hidden = false;
}
showSource();
reviewComments((value) => navigator.clipboard.writeText(value));
