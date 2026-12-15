import type { ElementPinPoint } from "../domain/annotation-resolution.ts";
import type { ViewerCommentInput } from "../protocol/viewer-comments.ts";
import { showSource } from "./source-view.ts";
import { createViewerAddSubmission } from "./viewer-add-submission.ts";
import { decodeCommentReply, record } from "./viewer-comment-reply.ts";
import type { CommentPage, SelectedReply } from "./viewer-comment-reply.ts";
import { data, element } from "./viewer-dom.ts";
import { createViewerEarlierPins } from "./viewer-earlier-pins.ts";
import { createElementPicker } from "./viewer-element-picker.ts";
import type { FrameInput, Placement, RestoreFocus } from "./viewer-element-picker.ts";
import { createViewerPairing } from "./viewer-pairing.ts";

type Request = ViewerCommentInput<string, string>;
type SelectedRequest = Exclude<Request, { readonly action: "earlier" }>;
type Authority =
	| { readonly kind: "unpaired" | "changed"; readonly page?: never; readonly older?: never }
	| { readonly kind: "paired"; readonly page: CommentPage; readonly older: boolean }
	| { readonly kind: "uncertain"; readonly page: CommentPage | undefined; readonly older: boolean };
type Selection =
	| { readonly kind: "document" | "lost"; readonly point?: never }
	| { readonly kind: "element"; readonly point: ElementPinPoint };

interface Activity {
	readonly action: SelectedRequest["action"];
	readonly controller: AbortController;
}

interface Actions {
	current: Activity | undefined;
	pairingPickEpoch: number | undefined;
	checkSelectionAfterRead: (() => void) | undefined;
}

interface FocusOrigin {
	readonly unchanged: () => boolean;
	readonly frameInput: FrameInput | undefined;
}
type ConfirmFocus = (signal: Readonly<AbortSignal>) => boolean | Promise<boolean>;
type Apply = (result: SelectedReply | undefined) => HTMLElement | undefined;

async function request(endpoint: string, input: Request, signal: Readonly<AbortSignal>): Promise<unknown> {
	try {
		const fields = new URLSearchParams();
		for (const [key, value] of Object.entries(input)) {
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
	const actions: Actions = { current: undefined, pairingPickEpoch: undefined, checkSelectionAfterRead: undefined };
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
			checkPick(() => {
				selection = { kind: "element", point };
				composer.hidden = false;
				notice.textContent = "";
				return text;
			}, frameInput);
		},
		() => {
			actions.checkSelectionAfterRead = undefined;
			if (selection.kind === "element") {
				selection = { kind: "lost" };
			}
		},
		syncControls,
		() => focusEpoch,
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

	const earlierPins = createViewerEarlierPins(
		details,
		document.querySelector("#rendition-panel"),
		(fields, signal) => request(endpoint, { action: "earlier", ...fields }, signal),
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
	);

	function syncComposerTarget(pendingAdd: typeof submission.attempt) {
		const point = pendingAdd ? pendingAdd.pin : selection.point;
		const pickAgain = selection.kind === "lost" && !pendingAdd;
		const isElement = Boolean(point) || pickAgain;
		const hint = pickAgain ? "In Preview, choose Pick element again before adding this comment." : "";
		const label = point && picker ? picker.label(point) : hint;
		const ordinal = point && picker ? `Target ${picker.ordinal(point)}` : "";
		heading.textContent = isElement ? "Element pin" : "Whole artefact";
		textLabel.textContent = isElement ? "Element comment" : "Whole-artefact comment";
		if (targetOrdinal.textContent !== ordinal) {
			targetOrdinal.textContent = ordinal;
		}
		if (targetLabel.textContent !== label) {
			targetLabel.textContent = label;
		}
		target.hidden = !isElement;
		if (isElement) {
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
		actions.pairingPickEpoch = undefined;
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
			if (actions.pairingPickEpoch !== undefined && actions.pairingPickEpoch !== picker.viewEpoch()) {
				clearPairingPick();
			}
			picker.setReview(pinsSuspended ? undefined : authority.page?.capability);
			picker.button.hidden = !picker.visible();
			picker.button.disabled = busy(
				pinsSuspended || !picker.available() || pendingAdd !== undefined || authority.kind === "changed",
			);
			for (const locate of list.querySelectorAll("button")) {
				locate.hidden = !picker.visible();
				locate.disabled = pinsSuspended || !picker.available();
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

	function focusOrigin(checkWindow = false, frameInput?: FrameInput): FocusOrigin {
		const active = document.activeElement;
		const epoch = focusEpoch;
		const visit = pickWindowEpoch;
		return {
			frameInput,
			unchanged: () =>
				focusEpoch === epoch &&
				(!checkWindow || (pickWindowEpoch === visit && document.hasFocus())) &&
				(document.activeElement === active || document.activeElement === document.body),
		};
	}
	async function act(input: SelectedRequest, apply: Apply, origin = focusOrigin(), confirm?: ConfirmFocus) {
		const { action } = input;
		if (actions.current && (action !== "close" || actions.current.action === "close")) {
			return;
		}
		actions.current?.controller.abort();
		const current = { action, controller: new AbortController() };
		actions.current = current;
		syncControls();
		const raw = await request(endpoint, input, current.controller.signal);
		const result = decodeCommentReply(raw, picker?.validPoint);
		if (actions.current !== current) {
			return;
		}
		if (result?.kind === "checked" && confirm) {
			const owned = await confirm(current.controller.signal);
			if (actions.current !== current) {
				return;
			}
			if (!owned) {
				actions.current = undefined;
				syncControls();
				return;
			}
		}
		actions.current = undefined;
		const focus = result?.kind === "error" && result.reason === "binding-changed" ? endChangedBinding() : apply(result);
		syncControls();
		if (
			focus &&
			origin.unchanged() &&
			(result?.kind === "checked" || !origin.frameInput || picker?.frameFocusSince(origin.frameInput.inputAt) === true)
		) {
			focus.focus();
		}
		if (action === "read") {
			const checkSelection = actions.checkSelectionAfterRead;
			actions.checkSelectionAfterRead = undefined;
			checkSelection?.();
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
		const placements: Placement[] = [];
		const items = result.comments.map((comment, index) => {
			const item = document.createElement("li");
			item.textContent = comment;
			const pin = pins.get(index);
			if (pin && picker) {
				item.id = `submitted-pin-${index + 1}`;
				const locate = document.createElement("button");
				locate.type = "button";
				locate.textContent = `Locate ${picker.label(pin.point)}`;
				item.append(locate);
				placements.push({ ...pin, locate, itemId: item.id });
			}
			return item;
		});
		const replaceEntries = () => {
			list.replaceChildren(...items);
			list.hidden = items.length === 0;
			empty.hidden = !list.hidden;
		};
		if (!picker) {
			replaceEntries();
			return;
		}
		picker.setPins(placements, replaceEntries, (locates) => {
			for (const { locate, itemId } of placements) {
				document
					.querySelector(`#${itemId}`)
					?.toggleAttribute("data-marker-group", locates.length > 1 && locates.includes(locate));
			}
			if (!details.open) {
				revealingMarker = true;
				details.open = true;
			}
			const [locate] = locates;
			(locate && !locate.disabled && locate.hidden === false ? locate : summary).focus();
		});
	}
	const clearEntries = () => {
		list.replaceChildren();
		list.hidden = true;
		empty.hidden = true;
	};

	function clearReview(restoreFocus: RestoreFocus = true) {
		clearPairingPick();
		pairingFlow.clear();
		authority = { kind: "unpaired" };
		earlierPins?.clear();

		submission.resetReview();

		if (picker) {
			picker.setPins([], clearEntries, undefined, restoreFocus);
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

	function startPrepared(origin?: FocusOrigin) {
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

	function checkPick(use: () => HTMLElement | void, frameInput?: FrameInput) {
		if (!picker || !authority.page) {
			return;
		}
		const { capability } = authority.page;
		const view = picker.viewEpoch();
		const origin = focusOrigin(true, frameInput);
		const ownsPick = () =>
			authority.page?.capability === capability && view === picker.viewEpoch() && origin.unchanged();
		const confirm: ConfirmFocus | undefined =
			frameInput && ((signal) => ownsPick() && picker.confirmFocus(frameInput, signal));
		const check = () => {
			if (!ownsPick()) {
				return;
			}
			void act(
				{ action: "check", capability },
				(result): HTMLElement | undefined => {
					if (result?.kind === "error" && result.reason === "unavailable") {
						return endExpiredReview();
					}
					if (!ownsPick()) {
						return undefined;
					}
					if (result?.kind !== "checked") {
						if (frameInput && !picker.frameFocusSince(frameInput.inputAt)) {
							return undefined;
						}
						notice.textContent = "Could not check review. Choose Pick element to try again.";
						return picker.button;
					}
					return use() ?? undefined;
				},
				origin,
				confirm,
			);
		};
		// Only an already-active picker can select while a read occupies the request slot.
		if (actions.current?.action === "read") {
			actions.checkSelectionAfterRead = check;
		} else if (!actions.current) {
			check();
		}
	}
	picker?.button.addEventListener("click", (event) => {
		if (!event.isTrusted || actions.current || picker.button.disabled || submission.attempt) {
			return;
		}
		if (authority.page) {
			clearPairingPick();
			if (picker.picking()) {
				picker.stop(true);
				syncControls();
			} else {
				checkPick(picker.start);
			}
		} else {
			if (pairingFlow.state.kind === "inactive") {
				actions.pairingPickEpoch = picker.viewEpoch();
			}
			start();
		}
	});
	open.addEventListener("click", () => {
		clearPairingPick();
		picker?.stop();
		actions.checkSelectionAfterRead = undefined;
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
				if (!submission.attempt && picker?.visible() === true && actions.pairingPickEpoch === picker.viewEpoch()) {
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
			...(selection.point ? { pin: selection.point } : {}),
		});
		if (!fields) {
			return;
		}
		void act({ action: "add", capability: authority.page.capability, ...fields }, (result) => {
			const outcome = submission.finish(result);
			if ("hadPin" in outcome && outcome.hadPin && !selection.point) {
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
		if (next.hadPin && !selection.point) {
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
			actions.current.controller.abort();
			actions.current = undefined;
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
		actions.current?.controller.abort();
		actions.current = undefined;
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
		text.value = submission.attempt.comment;
		notice.textContent = checkPreviousAdd;
	}
	syncControls();
	review.hidden = false;
}
showSource();
reviewComments();
