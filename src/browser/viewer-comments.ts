import type { ElementPinPoint } from "../domain/annotation-resolution.ts";
import type { ViewerCommentInput } from "../protocol/viewer-comments.ts";
import { showSource } from "./source-view.ts";
import { ViewerActions } from "./viewer-actions.ts";
import { createViewerAddSubmission } from "./viewer-add-submission.ts";
import { decodeCommentReply, record } from "./viewer-comment-reply.ts";
import type { CommentPage, SelectedReply } from "./viewer-comment-reply.ts";
import { data, element } from "./viewer-dom.ts";
import { createViewerEarlierPins } from "./viewer-earlier-pins.ts";
import { createElementPicker } from "./viewer-element-picker.ts";
import type { FrameInput, Placement, RestoreFocus } from "./viewer-element-picker.ts";
import { createViewerPairing } from "./viewer-pairing.ts";
import { ViewerPinPages } from "./viewer-pin-pages.ts";
import type { SelectedText } from "./viewer-quote.ts";

type Request = ViewerCommentInput<string, string, string, SelectedText>;
type SelectedRequest = Exclude<Request, { readonly action: "earlier" | "place" | "original" }>;
type Authority =
	| { readonly kind: "unpaired" | "changed"; readonly page?: never; readonly older?: never }
	| { readonly kind: "paired"; readonly page: CommentPage; readonly older: boolean }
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

const composerLabels = {
	document: ["Whole artefact", "Whole-artefact comment"],
	element: ["Element pin", "Element comment"],
	lost: ["Element pin", "Element comment"],
	quote: ["Selected text", "Text comment"],
} as const;

type PairingOrigin = { readonly kind: "review" } | { readonly kind: "pick"; readonly view: number };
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

async function encodeQuote({ start, end, exact }: SelectedText): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(exact));
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	const digest = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return JSON.stringify({ start, end, digest });
}

async function encodeRequest(input: Request): Promise<ViewerCommentInput<string, string, string, string>> {
	if (input.action !== "add" || input.quote === undefined) {
		return input;
	}
	return { ...input, quote: await encodeQuote(input.quote) };
}

async function request(endpoint: string, input: Request, signal: Readonly<AbortSignal>): Promise<unknown> {
	try {
		const fields = new URLSearchParams();
		for (const [key, value] of Object.entries(await encodeRequest(input))) {
			fields.set(key, String(value));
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

function reviewComments() {
	const review = element("#viewer-comments", HTMLElement);
	const endpoint = data(review, "url");
	const open = element("#open-comment", HTMLButtonElement);

	const pairing = element("#review-pairing", HTMLElement);
	const pairingHelp = element("#pairing-help", HTMLElement);
	const code = element("#pairing-code", HTMLElement);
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
	const newSubmission = element("#new-submission", HTMLButtonElement);
	const refresh = element("#refresh-comments", HTMLButtonElement);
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
	let revealingMarker = false;
	let focusEpoch = 0;
	let pickWindowEpoch = 0;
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
			}
		},
		syncControls,
		() => focusEpoch,
		(quote) => {
			if (actions.current || submission.attempt || authority.kind === "changed" || authority.kind === "uncertain") {
				return;
			}
			clearPairingPick();
			selection = { kind: "quote", quote };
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

	function syncLocate(locate: Readonly<Pick<HTMLButtonElement, "toggleAttribute">>) {
		if (picker) {
			locate.toggleAttribute("hidden", !picker.visible());
			locate.toggleAttribute(
				"disabled",
				actions.current?.action === "close" || authority.kind === "uncertain" || !picker.available(),
			);
		}
	}

	const pinPages = picker
		? new ViewerPinPages(picker, syncLocate, () => {
				if (!details.open) {
					revealingMarker = true;
					details.open = true;
				}
				return summary;
			})
		: undefined;
	const earlierPins = createViewerEarlierPins(
		pinPages,
		details,
		document.querySelector("#rendition-panel"),
		{
			earlier: (fields, signal) => request(endpoint, { action: "earlier", ...fields }, signal),
			original: (fields, signal) => request(endpoint, fields, signal),
		},
		() =>
			actions.current?.action === "close" || authority.kind === "uncertain" || authority.kind === "changed"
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
		picker?.button
			? { picker, save: (fields, signal) => request(endpoint, { action: "place", ...fields }, signal) }
			: undefined,
	);

	function syncComposerTarget(pendingAdd: typeof submission.attempt) {
		const point = pendingAdd ? pendingAdd.pin : selection.point;
		const selected = selection.kind === "quote" ? selection.quote : undefined;
		const quote = pendingAdd ? pendingAdd.quote : selected;
		const pickAgain = selection.kind === "lost" && !pendingAdd;
		const isElement = Boolean(point) || pickAgain;
		const hint = pickAgain ? "In Preview, choose Pick element again before adding this comment." : "";
		const label = quote?.exact ?? (point && picker ? picker.label(point) : hint);
		target.toggleAttribute("data-quote", quote !== undefined);
		const ordinal = point && picker ? `Target ${picker.ordinal(point)}` : "";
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
	const retryAdd = "A previous submission may have saved. Retry Add comment to check the same submission.";
	const pickPaired = "Review paired. Choose Pick element in Preview to select a target.";

	function clearPairingPick() {
		pairingOrigin = { kind: "review" };
		if (notice.textContent === pickPaired) {
			notice.textContent = "";
		}
	}

	function withReloadWarning(message: string) {
		return submission.reloadWarning ? `${message} This tab cannot recover the submission after a reload.` : message;
	}

	function busy(disabled = false) {
		return disabled || actions.current !== undefined;
	}

	function syncPairing() {
		const { state } = pairingFlow;
		pairing.hidden = state.kind === "inactive";
		proceed.textContent =
			state.kind === "offered" || state.kind === "offer-hidden" ? "Continue review" : "Start review";
		const shownCode = state.kind === "offered" ? state.code : "";
		if (code.textContent !== shownCode) {
			code.textContent = shownCode;
		}
		const hideInstructions = shownCode === "";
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
		syncComposerTarget(pendingAdd);
		const closing = actions.current?.action === "close";
		syncPairing();
		open.disabled = authority.kind === "changed";
		text.disabled = authority.page === undefined && authority.kind !== "changed" && text.value.length === 0;
		const picking = picker?.picking() === true;
		text.readOnly =
			authority.page === undefined || actions.current !== undefined || picking || pendingAdd !== undefined;
		add.disabled = busy(
			authority.page === undefined ||
				picking ||
				recovery === "refresh" ||
				recovery === "unverifiable" ||
				(selection.kind === "lost" && !pendingAdd) ||
				(Boolean(selection.point ?? pendingAdd?.pin) && picker?.visible() !== true),
		);
		const pinsSuspended = closing || authority.kind === "uncertain";
		if (picker) {
			if (pairingOrigin.kind === "pick" && pairingOrigin.view !== picker.viewEpoch()) {
				clearPairingPick();
			}
			picker.setReview(pinsSuspended ? undefined : authority.page?.capability);
			picker.enableQuote(!busy(pinsSuspended || picking || pendingAdd !== undefined || authority.kind === "changed"));
			if (picker.button) {
				picker.button.hidden = !picker.visible();
				picker.button.disabled = busy(
					pinsSuspended || !picker.available() || pendingAdd !== undefined || authority.kind === "changed",
				);
			}
			for (const locate of details.querySelectorAll<HTMLButtonElement>("button[data-locate-quote]")) {
				locate.hidden = !picker.visible();
				locate.disabled = pinsSuspended || !picker.canSubmit();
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

	function showPage(result: CommentPage, fromCursor = false) {
		authority = { kind: authority.kind === "uncertain" ? "uncertain" : "paired", page: result, older: fromCursor };
		const pins = new Map(
			result.pins?.map(({ index, annotationId, nodeId, position }) => [
				index,
				{ annotationId, point: { nodeId, position } },
			]),
		);
		const quotes = new Map(result.quotes?.map((quote) => [quote.index, quote]));
		const placements: Placement[] = [];
		const items = result.comments.map((comment, index) => {
			const item = document.createElement("li");
			item.textContent = comment;
			const quote = quotes.get(index);
			if (quote) {
				const passage = document.createElement("blockquote");
				passage.dir = "auto";
				passage.textContent = quote.exact;
				item.prepend(passage);
				if (picker) {
					const locate = document.createElement("button");
					locate.type = "button";
					locate.dataset["locateQuote"] = "";
					locate.textContent = "Locate text";
					locate.addEventListener("click", (event) => {
						if (event.isTrusted && !locate.disabled && locate.isConnected) {
							picker.revealQuote(quote);
						}
					});
					item.append(locate);
				}
			}
			const pin = pins.get(index);
			if (pin && pinPages) {
				placements.push(pinPages.control(item, pin.annotationId, pin.point));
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
		clearPairingPick();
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
		clearReview(restoreFocus);
		notice.textContent = withReloadWarning(
			`Review ended. Choose ${openLabel} to pair again.${submission.attempt ? ` ${checkPreviousAdd}` : ""}`,
		);
		return open;
	}

	function endChangedBinding(restoreFocus?: RestoreFocus) {
		clearReview(restoreFocus);
		authority = { kind: "changed" };
		if (submission.attempt) {
			composer.hidden = false;
		}
		notice.textContent = withReloadWarning(
			`The binding changed. Reopen the artefact from Pi to review the current version.${
				submission.attempt ? " A previous submission may have saved on this version." : ""
			}`,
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
				const outcome = pairingFlow.receiveStart(result);
				if (outcome === "expired") {
					return endExpiredReview();
				}
				if (outcome === "retry") {
					notice.textContent = "Could not start review. Retry Start review.";
					return proceed;
				}
				notice.textContent = submission.attempt ? checkPreviousAdd : "";
				return proceed;
			},
			origin,
		);
	}

	function start() {
		if (authority.kind === "changed" || actions.current) {
			return;
		}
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
		if (actions.current || !authority.page || submission.state.kind === "retry") {
			return;
		}
		const fields =
			cursor === undefined
				? { capability: authority.page.capability }
				: { capability: authority.page.capability, cursor };
		void act({ action: "read", ...fields }, (result): HTMLElement | undefined => {
			if (result?.kind === "error" && result.reason === "unavailable") {
				return endExpiredReview();
			}
			if (result?.kind !== "page") {
				notice.textContent = readFailed;
				return undefined;
			}
			showPage(result, cursor !== undefined && result.newest !== true);
			if (notice.textContent === readFailed) {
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
					notice.textContent = "Could not check review. Choose Pick element to try again.";
					return picker.button;
				}
				if (check.kind === "start") {
					picker.start();
					return undefined;
				}
				selection = { kind: "element", point: check.point };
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
			clearPairingPick();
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
		clearPairingPick();
		picker?.stop();
		actions.clearSelection();
		if (!submission.attempt) {
			selection = { kind: "document" };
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
				if (
					!submission.attempt &&
					picker?.visible() === true &&
					pairingOrigin.kind === "pick" &&
					pairingOrigin.view === picker.viewEpoch()
				) {
					notice.textContent = pickPaired;
					return notice;
				}
				notice.textContent = submission.attempt ? withReloadWarning(retryAdd) : "";
				return composer.hidden === false ? text : summary;
			}
			const outcome = pairingFlow.receiveContinue(result);
			if (outcome === "expired") {
				return endExpiredReview();
			}
			if (outcome === "invalid") {
				clearPairingPick();
				notice.textContent = `This pairing is no longer valid. Choose ${openLabel} to pair again.`;
				return composer.hidden === false ? open : summary;
			}
			notice.textContent =
				outcome === "offered"
					? "Confirm the pairing code in Pi, then continue."
					: "Could not continue review. Retry Continue review.";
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
		const fields = submission.begin({
			operation: authority.page.operation,
			revision: authority.page.revision,
			comment: text.value,
			...selectionFields(selection),
		});
		if (!fields) {
			return;
		}
		void act({ action: "add", capability: authority.page.capability, ...fields }, (result) => {
			const outcome = submission.finish(result);
			if ("hadTarget" in outcome && outcome.hadTarget && selection.kind === "document") {
				selection = { kind: "lost" };
			}
			const { kind } = outcome;
			switch (kind) {
				case "saved": {
					if (result?.kind !== "page") {
						return add;
					}
					if (!selection.point) {
						selection = { kind: "document" };
					}
					showPage(result);
					text.value = "";
					notice.textContent = "Comment added locally";
					return text;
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
					notice.textContent = withReloadWarning(
						"Could not verify that the comment was added. Retry Add comment to check the same submission.",
					);
					return add;
				}
				default: {
					return kind satisfies never;
				}
			}
		});
	});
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
		notice.textContent = "Refresh comments before adding the text with a new submission.";
		syncControls();
		refresh.focus();
	});
	details.addEventListener("toggle", () => {
		earlierPins?.syncDisclosure();
		if (revealingMarker) {
			revealingMarker = false;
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
		if (actions.current?.action === "prepare") {
			actions.cancel()?.abort();
			hideReview();
			notice.textContent = `Review request cancelled in this tab.${submission.attempt ? ` ${checkPreviousAdd}` : ""}`;
			syncControls();
			open.focus();
			return;
		}
		const fields = closeRequest(authority, pairingFlow.ticket);
		if (actions.current?.action === "close" || !fields) {
			return;
		}
		clearPairingPick();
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
					"Could not confirm that Pi closed review. Retry Close review or dismiss review in this tab.",
				);
				return close;
			}
			hideReview();
			notice.textContent = withReloadWarning(`Review closed.${submission.attempt ? ` ${checkPreviousAdd}` : ""}`);
			return open;
		});
	});
	dismiss.addEventListener("click", () => {
		if (actions.current?.action !== "close" && authority.kind !== "uncertain") {
			return;
		}
		actions.cancel()?.abort();
		hideReview();
		notice.textContent = withReloadWarning(
			`Review dismissed in this tab. Could not confirm that Pi closed review.${
				submission.attempt ? ` ${checkPreviousAdd}` : ""
			}`,
		);
		syncControls();
		open.focus();
	});
	if (submission.attempt) {
		if (submission.attempt.quote) {
			selection = { kind: "quote", quote: submission.attempt.quote };
		}
		text.value = submission.attempt.comment;
		notice.textContent = checkPreviousAdd;
	}
	syncControls();
	review.hidden = false;
}
showSource();
reviewComments();
