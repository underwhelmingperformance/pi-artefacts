import { createHash } from "node:crypto";

import { escapeSource } from "./source-highlighting.ts";
import { viewerElementPickerScript, viewerElementPickerStylesheet } from "./viewer-element-picker.ts";

function viewerEarlierPinsMarkup(version: number): string {
	return `<details id="earlier-pins" data-version="${version}" aria-labelledby="earlier-pins-summary" hidden>
<summary id="earlier-pins-summary">Earlier pins</summary>
<p id="earlier-pins-status" role="status"></p><ol></ol>
<button type="button" id="earlier-pins-pager" aria-disabled="true">Newest earlier pins</button>
</details>`;
}

export function viewerCommentsMarkup(path: string, title: string, version: number, earlierAvailable = false): string {
	const recovery = createHash("sha256").update(path).digest("hex");
	return `<div id="viewer-comments" data-url="${escapeSource(path)}" data-recovery="${recovery}" hidden>
<section id="review-pairing" aria-label="Pair review with Pi" hidden>
<p id="pairing-help" hidden>Enter this code in Pi and press Enter. Pairing code: <code id="pairing-code"></code></p>
<button type="button" id="continue-review">Continue review</button>
</section>
<section id="comment-composer" aria-labelledby="comment-heading" hidden>
<h2 id="comment-heading">Whole artefact</h2>
<p>${escapeSource(title)} · Version ${version}</p>
<p id="comment-target" role="status" hidden><strong></strong> <bdi></bdi></p>
<form id="comment-form" method="post" autocomplete="off">
<label id="comment-label" for="whole-artefact-comment">Whole-artefact comment</label>
<textarea id="whole-artefact-comment" rows="4" maxlength="16384" required disabled spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off" writingsuggestions="false"></textarea>
<button type="submit" id="add-comment" disabled>Add comment</button>
<button type="button" id="new-submission" hidden>Use a new submission</button>
<button type="button" id="refresh-comments" hidden>Refresh comments</button>
</form>
</section>
<p id="comment-status" role="status" tabindex="-1"></p>
<details id="comments"><summary>Comments</summary>
<p id="empty-comments" hidden>No comments submitted.</p>
<ol id="submitted-annotations" aria-label="Submitted annotations" tabindex="-1" hidden></ol>
<button type="button" id="newest-comments" hidden>Newest comments</button>
<button type="button" id="older-comments" hidden>Older comments</button>
${earlierAvailable ? viewerEarlierPinsMarkup(version) : ""}
</details>
<button type="button" id="close-review" hidden>Close review</button>
<button type="button" id="dismiss-review" hidden>Dismiss review in this tab</button>
</div>`;
}

const viewerEarlierPinsStylesheet = `#earlier-pins{margin-block-start:.75rem}#earlier-pins-status:empty{display:none}#earlier-pins li p{white-space:pre-wrap;overflow-wrap:anywhere}#earlier-pins-pager[aria-disabled="true"]{color:GrayText}`;

export const viewerCommentsStylesheet = `${viewerElementPickerStylesheet}\n${viewerEarlierPinsStylesheet}\n#view-mode[data-preview-first]:not([hidden]){display:flex;flex-wrap:wrap;gap:.5rem}#viewer-comments{max-width:44rem;overflow-wrap:anywhere}#viewer-comments section,#comments{border:1px solid var(--source-comment);padding:.75rem;margin-block:.75rem}#viewer-comments h2,#review-pairing p{margin-block-start:0}#comment-form textarea{display:block;box-sizing:border-box;width:100%;margin-block:.5rem;padding:.5rem;resize:vertical;font:inherit;color:inherit;background:var(--source-bg);border:1px solid var(--source-comment)}#comments summary{cursor:pointer}#submitted-annotations li{white-space:pre-wrap;margin-block:.5rem}#submitted-annotations li[data-marker-group]{border-inline-start:3px solid var(--source-tag);padding-inline-start:.35rem}#viewer-comments :is(summary,textarea,ol):focus-visible{outline:2px solid var(--source-tag);outline-offset:3px}#comment-status:empty{margin:0}@media(min-width:70rem){#review-layout:has(#comment-composer:not([hidden]),#comments[open],#review-pairing:not([hidden])){display:grid;grid-template-columns:minmax(0,1fr) minmax(18rem,26rem);gap:1rem;align-items:start}#viewer-comments{grid-column:2;grid-row:1}#rendition-panel{grid-column:1;grid-row:1;min-width:0}}`;

const viewerEarlierPinsController = String.raw`function createViewerEarlierPins(comments, panel, request, useCapability, foregroundIdle, loseAuthority) {
	const disclosure = comments.querySelector('#earlier-pins');
	if (!disclosure || !panel) return;
	const version = Number(disclosure.dataset.version);
	const list = disclosure.querySelector('ol');
	const status = disclosure.querySelector('#earlier-pins-status');
	const pager = disclosure.querySelector('button');
	let batch;
	let reading;
	let opening = false;
	const visible = () => !panel.hidden && comments.open && disclosure.open;
	const owns = (read) => !read.retired && visible() && useCapability() === read.capability;
	function render(pins) {
		list.replaceChildren(...pins.map((pin) => {
			const item = document.createElement('li');
			const original = document.createElement('strong');
			original.textContent = 'Original version ' + pin.version;
			const comment = document.createElement('p');
			comment.dir = 'auto';
			comment.textContent = pin.comment;
			item.append(original, comment);
			return item;
		}));
	}
	function syncPager() {
		const label = batch?.cursor ? 'More earlier pins' : 'Newest earlier pins';
		if (pager.textContent !== label) pager.textContent = label;
		pager.setAttribute('aria-disabled', String(!visible() || !useCapability() || !foregroundIdle() || opening || !!reading));
	}
	function suspend() {
		if (opening || (reading && !reading.retired)) status.textContent = '';
		opening = false;
		if (reading && !reading.retired) {
			// A retired reply may consume the checked cursor. Keep the transport occupied until it settles.
			reading.retired = true;
			if (reading.authorityLoss) reading = undefined;
			batch = undefined;
			render([]);
		}
	}
	function retireAfterCollapse(records) {
		const closed = new Set([comments, disclosure].filter((details) => !details.open));
		for (const { target, oldValue } of records.reverse()) {
			if (oldValue === null) closed.add(target);
			else if (closed.has(target)) {
				suspend();
				syncPager();
				return;
			}
		}
	}
	const disclosureChanges = new MutationObserver(retireAfterCollapse);
	const openChanges = { attributeFilter: ['open'], attributeOldValue: true };
	disclosureChanges.observe(comments, openChanges);
	disclosureChanges.observe(disclosure, openChanges);
	function reset() {
		disclosure.open = false;
		suspend();
		batch = undefined;
		render([]);
		status.textContent = '';
		syncPager();
	}
	function clear() {
		reading?.controller.abort();
		reset();
	}
	function resume() {
		retireAfterCollapse(disclosureChanges.takeRecords());
		const capability = useCapability();
		if (!visible() || !capability || !foregroundIdle()) return;
		if (reading?.authorityLoss && owns(reading)) {
			loseAuthority(reading.authorityLoss);
		} else if (opening && !reading) {
			opening = false;
			void discover(capability);
		}
	}
	function sync() {
		if (reading && useCapability() !== reading.capability && !reading.controller.signal.aborted) {
			reading.controller.abort();
			suspend();
		} else if (!visible()) suspend();
		syncPager();
		if ((opening && !reading) || reading?.authorityLoss) queueMicrotask(resume);
	}
	async function discover(capability, cursor) {
		const view = cursor ? batch.view : Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
		const read = { capability, controller: new AbortController() };
		reading = read;
		status.textContent = 'Reading earlier pins…';
		syncPager();
		const result = await request('earlier', { capability, view, ...(cursor ? { cursor } : {}) }, read.controller.signal);
		retireAfterCollapse(disclosureChanges.takeRecords());
		if (!owns(read)) {
			if (!read.retired) suspend();
			reading = undefined;
			sync();
			return;
		}
		if (result?.kind === 'error' && (result.reason === 'binding-changed' || result.reason === 'unavailable')) {
			// Let an already-admitted selected action handle its own outcome first.
			read.authorityLoss = result.reason;
			resume();
			return;
		}
		reading = undefined;
		if (result?.kind === 'earlier') {
			batch = { view, cursor: result.cursor };
			render(result.pins);
			status.textContent = result.pins.length > 0 ? '' : result.cursor || cursor ?
				'No pins in this part of checked history.' : 'No pins in checked history.';
		} else if (result?.kind === 'error' && result.reason === 'conflict') {
			// Slot refusal happens before the request can use the checked cursor.
			status.textContent = 'An earlier read is still finishing. Try again with ' + pager.textContent + '.';
		} else {
			batch = undefined;
			render([]);
			status.textContent = 'Could not read checked history. Start again with Newest earlier pins.';
		}
		syncPager();
	}
	function updatePreview() {
		disclosure.hidden = panel.hidden;
		if (panel.hidden) reset();
	}
	panel.addEventListener('rendition-mode', updatePreview);
	updatePreview();
	function syncDisclosure() {
		retireAfterCollapse(disclosureChanges.takeRecords());
		if (visible() && !batch && (!reading || reading.retired)) {
			opening = true;
			status.textContent = useCapability() ? 'Reading earlier pins…' : 'Pair with Pi to read earlier pins.';
		}
		sync();
	}
	disclosure.addEventListener('toggle', syncDisclosure);
	pager.addEventListener('click', (event) => {
		const capability = useCapability();
		if (!event.isTrusted || !visible() || !capability || !foregroundIdle() || opening || reading) return;
		void discover(capability, batch?.cursor);
	});
	return {
		clear, sync, syncDisclosure,
		valid(result, annotationId) {
			return Array.isArray(result.pins) && result.pins.length <= 10 &&
				(result.cursor === undefined || (typeof result.cursor === 'string' && /^[a-f0-9]{64}$/.test(result.cursor))) &&
				result.pins.every((pin) => pin && annotationId(pin.annotationId) &&
					typeof pin.comment === 'string' && pin.comment.length <= 16384 &&
					Number.isSafeInteger(pin.version) && pin.version > 0 && pin.version < version) &&
				new Set(result.pins.map((pin) => pin.annotationId)).size === result.pins.length;
		},
	};
}`;

export const viewerCommentsScript = String.raw`(() => {
	${viewerElementPickerScript}
	${viewerEarlierPinsController}
	const review = document.querySelector("#viewer-comments");
	const endpoint = review?.dataset.url;
	const open = document.querySelector("#open-comment");
	if (!endpoint || !open) return;
	const pairing = review.querySelector("#review-pairing");
	const pairingHelp = review.querySelector("#pairing-help");
	const code = review.querySelector("#pairing-code");
	const proceed = review.querySelector("#continue-review");
	const composer = review.querySelector("#comment-composer");
	const heading = review.querySelector("#comment-heading");
	const target = review.querySelector("#comment-target");
	const targetOrdinal = target.querySelector("strong");
	const targetLabel = target.querySelector("bdi");
	const textLabel = review.querySelector("#comment-label");
	const form = review.querySelector("#comment-form");
	const text = review.querySelector("#whole-artefact-comment");
	const add = review.querySelector("#add-comment");
	const newSubmission = review.querySelector("#new-submission");
	const refresh = review.querySelector("#refresh-comments");
	const notice = review.querySelector("#comment-status");
	const details = review.querySelector("#comments");
	const summary = details.querySelector("summary");
	const list = review.querySelector("#submitted-annotations");
	const empty = review.querySelector("#empty-comments");
	const newest = review.querySelector("#newest-comments");
	const older = review.querySelector("#older-comments");
	const close = review.querySelector("#close-review");
	const dismiss = review.querySelector("#dismiss-review");
	let ticket;
	let offerReceived = false;
	let pairingPickEpoch;
	let page;
	let showingOlder = false;
	let selectedPin;
	let checkSelectionAfterRead;
	let selectionRequired = false;
	let revealingMarker = false;
	let focusEpoch = 0;
	let pickWindowEpoch = 0;
	document.addEventListener("focusin", () => { focusEpoch++; });
	// A tab round trip can return window focus without focusing a shell control.
	function retirePickFocus() { pickWindowEpoch++; }
	addEventListener("focus", retirePickFocus);
	addEventListener("blur", () => { if (!document.hasFocus()) retirePickFocus(); });
	document.addEventListener("visibilitychange", () => { if (document.hidden) retirePickFocus(); });
	const picker = createElementPicker((point, frameInput) => {
		checkPick(() => {
			selectedPin = point;
			selectionRequired = false;
			composer.hidden = false;
			notice.textContent = "";
			return text;
		}, frameInput);
	}, () => {
		checkSelectionAfterRead = undefined;
		if (selectedPin) selectionRequired = true;
		selectedPin = undefined;
	}, syncControls, () => focusEpoch, summary);
	const recoveryKey = "pi-artefacts:pending-comment";
	let pendingAdd = restoreAdd();
	let reloadRecoveryAvailable = pendingAdd !== undefined;
	let retryUnavailable = false;
	let refreshRequired = false;
	let activity;
	let closeUnverified = false;
	let changedBinding = false;
	const earlierPins = createViewerEarlierPins(details, document.querySelector('#rendition-panel'), request,
		() => activity?.action === 'close' || closeUnverified || changedBinding ? undefined : page?.capability,
		() => activity === undefined,
		(reason) => {
			if (reason === 'binding-changed') endChangedBinding('removed-pin');
			else endExpiredReview('removed-pin');
			syncControls();
		});

	function syncComposerTarget() {
		const point = pendingAdd ? pendingAdd.pin : selectedPin;
		const pickAgain = selectionRequired && !pendingAdd;
		const element = !!point || pickAgain;
		const label = point ? picker.label(point) : pickAgain ? "In Preview, choose Pick element again before adding this comment." : "";
		const ordinal = point ? "Target " + picker.ordinal(point) : "";
		heading.textContent = element ? "Element pin" : "Whole artefact";
		textLabel.textContent = element ? "Element comment" : "Whole-artefact comment";
		if (targetOrdinal.textContent !== ordinal) targetOrdinal.textContent = ordinal;
		if (targetLabel.textContent !== label) targetLabel.textContent = label;
		target.hidden = !element;
		if (element) text.setAttribute("aria-describedby", target.id);
		else text.removeAttribute("aria-describedby");
	}
	function restoreAdd() {
		try {
			const saved = JSON.parse(sessionStorage.getItem(recoveryKey));
			if (saved?.recovery === review.dataset.recovery && typeof saved.operation === "string" &&
				/^[a-z0-9_-]{1,64}$/.test(saved.operation) && Number.isSafeInteger(saved.revision) && saved.revision >= 0 &&
				typeof saved.comment === "string" && saved.comment.length <= text.maxLength &&
				(saved.pin === undefined || picker?.validPoint(saved.pin))) {
				return { operation: saved.operation, revision: saved.revision, comment: saved.comment, ...(saved.pin ? { pin: saved.pin } : {}) };
			}
		} catch {}
	}
	function keepAdd(attempt) {
		pendingAdd = attempt;
		try {
			sessionStorage.setItem(recoveryKey, JSON.stringify({ recovery: review.dataset.recovery, ...attempt }));
			reloadRecoveryAvailable = true;
		} catch {
			reloadRecoveryAvailable = false;
		}
	}
	function clearAdd() {
		pendingAdd = undefined;
		reloadRecoveryAvailable = false;
		retryUnavailable = false;
		try { sessionStorage.removeItem(recoveryKey); } catch {}
	}
	const openLabel = open.textContent;
	const checkPreviousAdd = "A previous submission may have saved. Pair with Pi to check the same submission.";
	const retryAdd = "A previous submission may have saved. Retry Add comment to check the same submission.";
	const pickPaired = "Review paired. Choose Pick element in Preview to select a target.";
	function clearPairingPick() {
		pairingPickEpoch = undefined;
		if (notice.textContent === pickPaired) notice.textContent = "";
	}
	function withReloadWarning(message) {
		return pendingAdd && !reloadRecoveryAvailable ? message + " This tab cannot recover the submission after a reload." : message;
	}

	function syncBusyControl(button, disabled = false) {
		button.disabled = disabled || activity !== undefined;
	}
	function syncControls() {
		syncComposerTarget();
		const closing = activity?.action === "close";
		pairing.hidden = ticket === undefined;
		proceed.textContent = offerReceived ? "Continue review" : "Start review";
		syncBusyControl(proceed);
		open.disabled = changedBinding;
		text.disabled = page === undefined && !changedBinding && text.value.length === 0;
		const picking = picker?.picking() === true;
		text.readOnly = page === undefined || activity !== undefined || picking || pendingAdd !== undefined || changedBinding;
		syncBusyControl(add, page === undefined || picking || refreshRequired || retryUnavailable ||
			(selectionRequired && !pendingAdd) || (!!(selectedPin || pendingAdd?.pin) && !picker?.visible()));
		const pinsSuspended = closing || closeUnverified;
		if (picker) {
			if (pairingPickEpoch !== undefined && pairingPickEpoch !== picker.viewEpoch()) clearPairingPick();
			picker.setReview(pinsSuspended ? undefined : page?.capability);
			picker.button.hidden = !picker.visible();
			syncBusyControl(picker.button, pinsSuspended || !picker.available() || pendingAdd !== undefined || changedBinding);
			for (const locate of list.querySelectorAll("button")) {
				locate.hidden = !picker.visible();
				locate.disabled = pinsSuspended || !picker.available();
			}
		}
		newSubmission.hidden = page === undefined || !retryUnavailable;
		syncBusyControl(newSubmission);
		refresh.hidden = !refreshRequired;
		syncBusyControl(refresh);
		close.hidden = page === undefined && ticket === undefined && activity?.action !== "prepare";
		close.disabled = closing;
		dismiss.hidden = !closing && !closeUnverified;
		newest.hidden = !showingOlder;
		older.hidden = page?.cursor === undefined;
		const selectedPagingDisabled = pendingAdd !== undefined && !retryUnavailable;
		syncBusyControl(newest, selectedPagingDisabled);
		syncBusyControl(older, selectedPagingDisabled);
		earlierPins?.sync();
	}
	const nonEmptyString = (value) => typeof value === "string" && value.length > 0;
	const annotationId = (value) => typeof value === 'string' && /^annotation_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
	function validPins(pins, count) {
		if (pins === undefined) return true;
		return picker && Array.isArray(pins) && pins.length <= count &&
			pins.every((pin) => pin && Number.isSafeInteger(pin.index) && pin.index >= 0 && pin.index < count &&
				annotationId(pin.annotationId) &&
				picker.validPoint({ nodeId: pin.nodeId, position: pin.position })) &&
			new Set(pins.map((pin) => pin.index)).size === pins.length &&
			new Set(pins.map((pin) => pin.annotationId)).size === pins.length;
	}
	async function request(action, fields, signal) {
		try {
			const response = await fetch(endpoint, {
				method: "POST",
				signal,
				credentials: "omit",
				redirect: "error",
				referrerPolicy: "no-referrer",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ action, ...fields }),
			});
			const result = await response.json();
			if (result?.kind === "error" && ["unavailable", "invalid", "conflict", "stale", "unverified", "binding-changed", "attempt-unavailable"].includes(result.reason)) return result;
			if (!response.ok) return;
			if (result?.kind === "prepared" && nonEmptyString(result.ticket)) return result;
			if (result?.kind === "pair" && nonEmptyString(result.code) && nonEmptyString(result.ticket)) return result;
			if (result?.kind === "checked" || result?.kind === "closed") return result;
			if (action === 'earlier' && result?.kind === 'earlier' && earlierPins?.valid(result, annotationId)) return result;
			if (result?.kind === "page" && nonEmptyString(result.capability) && nonEmptyString(result.operation) &&
				Number.isSafeInteger(result.revision) && result.revision >= 0 && Array.isArray(result.comments) && result.comments.length <= 10 && result.comments.every((comment) => typeof comment === "string") &&
				validPins(result.pins, result.comments.length) &&
				(result.cursor === undefined || nonEmptyString(result.cursor)) &&
				(result.saved === undefined || result.saved === true) &&
				(result.newest === undefined || result.newest === true)) return result;
		} catch {
			// A failed exchange does not establish whether a submission committed.
		}
	}
	function focusOrigin() {
		return { element: document.activeElement, epoch: focusEpoch };
	}
	function windowFocusOrigin() {
		return { ...focusOrigin(), pickWindowEpoch };
	}
	function sameFocusEpoch(origin) {
		return focusEpoch === origin.epoch &&
			(origin.pickWindowEpoch === undefined || (origin.pickWindowEpoch === pickWindowEpoch && document.hasFocus()));
	}
	function sameFocus(origin) {
		return sameFocusEpoch(origin) && (document.activeElement === origin.element || document.activeElement === document.body);
	}
	async function act(action, fields, apply, origin = focusOrigin(), confirm) {
		if (activity && (action !== "close" || activity.action === "close")) return;
		activity?.controller.abort();
		const current = { action, controller: new AbortController() };
		activity = current;
		syncControls();
		const result = await request(action, fields, current.controller.signal);
		if (activity !== current) return;
		if (result?.kind === "checked" && confirm) {
			const owned = await confirm(current.controller.signal);
			if (activity !== current) return;
			if (!owned) {
				activity = undefined;
				syncControls();
				return;
			}
		}
		activity = undefined;
		const focus = result?.kind === 'error' && result.reason === 'binding-changed' ? endChangedBinding() : apply(result);
		syncControls();
		if (focus && sameFocus(origin) &&
			(result?.kind === "checked" || !origin.frameInput || picker.frameFocusSince(origin.frameInput.inputAt))) focus.focus();
		if (action === 'read') {
			const checkSelection = checkSelectionAfterRead;
			checkSelectionAfterRead = undefined;
			checkSelection?.();
		}
	}
	function showPairing(offer) {
		ticket = offer.ticket;
		offerReceived = true;
		code.textContent = offer.code;
		pairingHelp.hidden = false;
		proceed.setAttribute("aria-describedby", pairingHelp.id);
	}
	function hidePairingInstructions() {
		pairingHelp.hidden = true;
		code.textContent = "";
		proceed.removeAttribute("aria-describedby");
	}
	function showPage(result, fromCursor = false) {
		page = result;
		showingOlder = fromCursor;
		const pins = new Map(result.pins?.map(({ index, annotationId, nodeId, position }) => [index, { annotationId, point: { nodeId, position } }]));
		const placements = [];
		const items = result.comments.map((comment, index) => {
			const item = document.createElement("li");
			item.textContent = comment;
			const pin = pins.get(index);
			if (pin) {
				item.id = "submitted-pin-" + (index + 1);
				const locate = document.createElement("button");
				locate.type = "button";
				locate.textContent = "Locate " + picker.label(pin.point);
				item.append(locate);
				placements.push({ ...pin, locate });
			}
			return item;
		});
		const replaceEntries = () => {
			list.replaceChildren(...items);
			list.hidden = items.length === 0;
			empty.hidden = !list.hidden;
		};
		if (!picker) return replaceEntries();
		picker.setPins(placements, replaceEntries, (locates) => {
			for (const { locate } of placements) {
				locate.parentElement.toggleAttribute("data-marker-group", locates.length > 1 && locates.includes(locate));
			}
			if (!details.open) revealingMarker = details.open = true;
			const [locate] = locates;
			(locate && !locate.disabled && !locate.hidden ? locate : summary).focus();
		});
	}
	function clearReview(restoreFocus = true) {
		clearPairingPick();
		ticket = undefined;
		offerReceived = false;
		hidePairingInstructions();
		page = undefined;
		earlierPins?.clear();
		showingOlder = false;
		retryUnavailable = false;
		closeUnverified = false;
		refreshRequired = false;
		const clearEntries = () => {
			list.replaceChildren();
			list.hidden = empty.hidden = true;
		};
		if (picker) picker.setPins([], clearEntries, undefined, restoreFocus);
		else clearEntries();
	}
	function endExpiredReview(restoreFocus) {
		clearReview(restoreFocus);
		notice.textContent = withReloadWarning("Review ended. Choose " + openLabel + " to pair again." + (pendingAdd ? " " + checkPreviousAdd : ""));
		return open;
	}
	function endChangedBinding(restoreFocus) {
		changedBinding = true;
		clearReview(restoreFocus);
		if (pendingAdd) composer.hidden = false;
		notice.textContent = withReloadWarning("The binding changed. Reopen the artefact from Pi to review the current version." +
			(pendingAdd ? " A previous submission may have saved on this version." : ""));
		return composer.hidden ? summary : text;
	}
	function startPrepared(origin) {
		void act("start", { ticket }, (result) => {
			if (result?.kind === "error" && result.reason === "unavailable") return endExpiredReview();
			if (result?.kind !== "pair" || result.ticket !== ticket) {
				notice.textContent = "Could not start review. Retry Start review.";
				return proceed;
			}
			showPairing(result);
			notice.textContent = pendingAdd ? checkPreviousAdd : "";
			return proceed;
		}, origin);
	}
	function start() {
		if (changedBinding || activity) return;
		if (ticket !== undefined) {
			if (offerReceived) proceed.focus();
			else startPrepared();
			return;
		}
		const origin = focusOrigin();
		void act("prepare", {}, (result) => {
			if (result?.kind !== "prepared") {
				notice.textContent = "Could not prepare review. Choose " + openLabel + " to try again.";
				return open;
			}
			ticket = result.ticket;
			startPrepared(origin);
		}, origin);
	}
	const readFailed = "Could not read comments. Try again.";
	function read(cursor, moveFocus) {
		if (activity || !page || (pendingAdd && !retryUnavailable)) return;
		const fields = cursor === undefined ? { capability: page.capability } : { capability: page.capability, cursor };
		void act("read", fields, (result) => {
			if (result?.kind === "error" && result.reason === "unavailable") return endExpiredReview();
			if (result?.kind !== "page") {
				notice.textContent = readFailed;
				return;
			}
			showPage(result, cursor !== undefined && result.newest !== true);
			if (notice.textContent === readFailed) notice.textContent = "";
			if (result.newest === true) notice.textContent = "Comments changed. Showing the newest comments.";
			if (refreshRequired) {
				refreshRequired = false;
				notice.textContent = "Comments refreshed. You can add your comment now.";
				return text;
			}
			if (moveFocus && details.open) return list.hidden ? summary : list;
		});
	}
	function checkPick(use, frameInput) {
		if (!page) return;
		const { capability } = page;
		const view = picker.viewEpoch();
		const origin = { ...windowFocusOrigin(), frameInput };
		const ownsPick = () => page?.capability === capability && view === picker.viewEpoch() && sameFocus(origin);
		const confirm = frameInput && ((signal) => ownsPick() && picker.confirmFocus(frameInput, signal));
		const check = () => {
			if (!ownsPick()) return;
			void act("check", { capability }, (result) => {
				if (result?.kind === "error" && result.reason === "unavailable") return endExpiredReview();
				if (!ownsPick()) return;
				if (result?.kind !== "checked") {
					if (frameInput && !picker.frameFocusSince(frameInput.inputAt)) return;
					notice.textContent = "Could not check review. Choose Pick element to try again.";
					return picker.button;
				}
				return use();
			}, origin, confirm);
		};
		// Only an already-active picker can select while a read occupies the request slot.
		if (activity?.action === 'read') checkSelectionAfterRead = check;
		else if (!activity) check();
	}
	picker?.button.addEventListener("click", (event) => {
		if (!event.isTrusted || activity || picker.button.disabled || pendingAdd) return;
		if (page) {
			clearPairingPick();
			if (picker.picking()) {
				picker.stop(true);
				syncControls();
			} else checkPick(picker.start);
		} else {
			if (ticket === undefined) pairingPickEpoch = picker.viewEpoch();
			start();
		}
	});
	open.addEventListener("click", () => {
		clearPairingPick();
		picker?.stop();
		checkSelectionAfterRead = undefined;
		if (!pendingAdd) {
			selectedPin = undefined;
			selectionRequired = false;
		}
		syncControls();
		composer.hidden = false;
		if (page) text.focus();
		else start();
	});
	proceed.addEventListener("click", () => {
		if (activity || ticket === undefined) return;
		if (!offerReceived) {
			startPrepared();
			return;
		}
		hidePairingInstructions();
		notice.textContent = pendingAdd ? checkPreviousAdd : "";
		void act("pair", { ticket }, (result) => {
			if (result?.kind === "pair") {
				showPairing(result);
				notice.textContent = "Confirm the pairing code in Pi, then continue.";
				return proceed;
			}
			if (result?.kind === "error" && result.reason === "unavailable") return endExpiredReview();
			if (result?.kind === "error" && result.reason === "invalid") {
				clearPairingPick();
				ticket = undefined;
				offerReceived = false;
				notice.textContent = "This pairing is no longer valid. Choose " + openLabel + " to pair again.";
				return composer.hidden ? summary : open;
			}
			if (result?.kind !== "page") {
				notice.textContent = "Could not continue review. Retry Continue review.";
				return proceed;
			}
			ticket = undefined;
			offerReceived = false;
			showPage(result);
			if (!pendingAdd && picker?.visible() && pairingPickEpoch === picker.viewEpoch()) {
				notice.textContent = pickPaired;
				return notice;
			}
			notice.textContent = pendingAdd ? withReloadWarning(retryAdd) : "";
			return composer.hidden ? summary : text;
		});
	});
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		if (activity || !event.isTrusted || !navigator.userActivation.isActive || add.disabled || !page || picker?.picking()) return;
		if (pendingAdd?.pin && !picker.visible()) return;
		if (!pendingAdd && selectedPin && !picker.canSubmit()) return;
		const attempt = pendingAdd ?? { operation: page.operation, revision: page.revision, comment: text.value, ...(selectedPin ? { pin: selectedPin } : {}) };
		if (!pendingAdd) keepAdd(attempt);
		const { pin, ...fields } = attempt;
		void act("add", { capability: page.capability, ...fields, ...(pin ? { pin: JSON.stringify(pin) } : {}) }, (result) => {
			if (result?.kind === "page" && result.saved === true) {
				clearAdd();
				if (!selectedPin) selectionRequired = false;
				showPage(result);
				text.value = "";
				notice.textContent = "Comment added locally";
				return text;
			}
			if (result?.kind === "error" && result.reason === "unavailable") return endExpiredReview();
			if (result?.kind === "error" && result.reason === "attempt-unavailable") {
				retryUnavailable = true;
				notice.textContent = withReloadWarning("Pi can no longer verify this submission. Check Comments before choosing to use a new submission.");
				return newSubmission;
			}
			if (result?.kind === "error" && result.reason === "stale") {
				if (pin && !selectedPin) selectionRequired = true;
				clearAdd();
				refreshRequired = true;
				notice.textContent = "Comments changed before your comment was saved. Refresh comments to try again.";
				return refresh;
			}
			if (result?.kind === "error" && result.reason === "invalid") {
				if (pin && !selectedPin) selectionRequired = true;
				clearAdd();
				notice.textContent = "This comment was not accepted. Check the text and try again.";
				return text;
			}
			notice.textContent = withReloadWarning("Could not verify that the comment was added. Retry Add comment to check the same submission.");
			return add;
		});
	});
	newSubmission.addEventListener("click", () => {
		if (!page || activity || !retryUnavailable) return;
		if (pendingAdd?.pin && !selectedPin) selectionRequired = true;
		clearAdd();
		refreshRequired = true;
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
		if (!details.open) return;
		if (page) read(undefined, false);
		else start();
	});
	refresh.addEventListener("click", () => read(undefined, true));
	newest.addEventListener("click", () => read(undefined, true));
	older.addEventListener("click", () => read(page?.cursor, true));
	function hideReview() {
		clearReview();
		composer.hidden = !pendingAdd && text.value.length === 0;
		details.open = false;
	}
	close.addEventListener("click", () => {
		if (activity?.action === "prepare") {
			activity.controller.abort();
			activity = undefined;
			hideReview();
			notice.textContent = "Review request cancelled in this tab." + (pendingAdd ? " " + checkPreviousAdd : "");
			syncControls();
			open.focus();
			return;
		}
		if (activity?.action === "close" || (!page && ticket === undefined)) return;
		const fields = page ? { capability: page.capability } : { ticket };
		clearPairingPick();
		notice.textContent = "Closing review…";
		void act("close", fields, (result) => {
			if (result?.kind === "error" && result.reason === "unavailable") {
				composer.hidden = !pendingAdd && text.value.length === 0;
				details.open = false;
				return endExpiredReview();
			}
			if (result?.kind !== "closed") {
				closeUnverified = true;
				notice.textContent = withReloadWarning("Could not confirm that Pi closed review. Retry Close review or dismiss review in this tab.");
				return close;
			}
			hideReview();
			notice.textContent = withReloadWarning("Review closed." + (pendingAdd ? " " + checkPreviousAdd : ""));
			return open;
		});
	});
	dismiss.addEventListener("click", () => {
		if (activity?.action !== "close" && !closeUnverified) return;
		activity?.controller.abort();
		activity = undefined;
		hideReview();
		notice.textContent = withReloadWarning("Review dismissed in this tab. Could not confirm that Pi closed review." + (pendingAdd ? " " + checkPreviousAdd : ""));
		syncControls();
		open.focus();
	});
	if (pendingAdd) {
		text.value = pendingAdd.comment;
		notice.textContent = checkPreviousAdd;
	}
	syncControls();
	review.hidden = false;
})();`;
