import type { ElementPinPoint } from "../domain/annotation-resolution.ts";
import { decodeEarlierCapability, decodeEarlierResult } from "./viewer-earlier-pins-input.ts";
import type { EarlierAuthorityLoss, EarlierCapability, EarlierComment } from "./viewer-earlier-pins-input.ts";
import {
	earlierDisclosureClosed,
	earlierPresentation,
	initialEarlierState,
	transitionEarlier,
} from "./viewer-earlier-pins-state.ts";
import type { EarlierContext, EarlierEvent, EarlierRead } from "./viewer-earlier-pins-state.ts";
import type { Placement } from "./viewer-element-picker.ts";
import { OriginalPinViewer } from "./viewer-original-pin.ts";
import type { RequestOriginal } from "./viewer-original-pin.ts";
import { ViewerPinChooser } from "./viewer-pin-chooser.ts";
import type { PlacementControls } from "./viewer-pin-chooser.ts";
import type { ViewerPinPages } from "./viewer-pin-pages.ts";
import { ViewerQuoteChooser } from "./viewer-quote-chooser.ts";
import type { QuoteControls } from "./viewer-quote-chooser.ts";
import type { SelectedText } from "./viewer-quote.ts";

interface EarlierFields {
	readonly capability: EarlierCapability;
	readonly view: string;
	readonly cursor?: string;
}

type RequestEarlier = (fields: EarlierFields, signal: Readonly<AbortSignal>) => Promise<unknown>;

interface EarlierControls {
	readonly picked: (point: ElementPinPoint) => boolean;
	readonly clear: () => void;
	readonly sync: () => void;
	readonly syncDisclosure: () => void;
}

function freshView(): string {
	return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

type QuoteControl = (range: SelectedText) => HTMLButtonElement | undefined;

function earlierRow(
	document: Readonly<Pick<Document, "createElement">>,
	row: EarlierComment,
	quoteControl: QuoteControl,
): HTMLLIElement {
	const item = document.createElement("li");
	const original = document.createElement("strong");
	original.textContent = `Original version ${row.version}`;
	item.append(original);
	if (row.kind === "document") {
		const target = document.createElement("p");
		target.textContent = "Whole artefact";
		item.append(target);
	}
	if (row.kind === "quote") {
		item.id = `quote-${row.annotationId}`;
		const passage = document.createElement("blockquote");
		passage.dir = "auto";
		passage.textContent = row.exact;
		item.append(passage);
	}
	const comment = document.createElement("p");
	comment.dir = "auto";
	comment.textContent = row.comment;
	item.append(comment);
	if (row.delivery === "pending") {
		const status = document.createElement("p");
		status.textContent = "Delivery unconfirmed. Check the original Pi conversation before sending this text again.";
		item.append(status);
	}
	if (row.kind !== "quote") {
		return item;
	}
	const { match } = row;
	if (match.kind === "missing" || match.kind === "ambiguous") {
		const status = document.createElement("p");
		status.textContent =
			match.kind === "missing"
				? "This passage is missing from this version."
				: `This passage appears ${match.count} times in this version.`;
		item.append(status);
		return item;
	}
	if (match.kind === "confirmed" && match.range.exact !== row.exact) {
		const passage = document.createElement("blockquote");
		passage.dir = "auto";
		passage.textContent = match.range.exact;
		passage.setAttribute("aria-label", "Passage on this version");
		item.append(passage);
	}
	const locate = quoteControl(match.range);
	if (locate) {
		item.append(locate);
	}
	return item;
}

interface EarlierElements {
	readonly comments: HTMLDetailsElement;
	readonly panel: HTMLElement;
	readonly disclosure: HTMLDetailsElement;
	readonly version: number;
	readonly list: HTMLOListElement;
	readonly status: HTMLParagraphElement;
	readonly pager: HTMLButtonElement;
}

function earlierElements(comments: unknown, panel: unknown): EarlierElements | undefined {
	if (!(comments instanceof HTMLDetailsElement) || !(panel instanceof HTMLElement)) {
		return undefined;
	}
	const disclosure = comments.querySelector("#earlier-pins");
	if (!(disclosure instanceof HTMLDetailsElement)) {
		return undefined;
	}
	const version = Number(disclosure.dataset["version"]);
	const list = disclosure.querySelector("ol");
	const status = disclosure.querySelector("#earlier-pins-status");
	const pager = disclosure.querySelector("#earlier-pins-pager");
	if (
		!Number.isSafeInteger(version) ||
		version < 1 ||
		!(list instanceof HTMLOListElement) ||
		!(status instanceof HTMLParagraphElement) ||
		!(pager instanceof HTMLButtonElement)
	) {
		return undefined;
	}
	return { comments, panel, disclosure, version, list, status, pager };
}

export function createViewerEarlierPins(
	pages: ViewerPinPages | undefined,
	quoteControl: QuoteControl,
	replyControl: (capability: string, row: EarlierComment) => DocumentFragment,
	commentsElement: unknown,
	panelElement: unknown,
	requests: { readonly earlier: RequestEarlier; readonly original: RequestOriginal },
	useCapability: () => unknown,
	selectedIdle: () => boolean,
	loseAuthority: (reason: EarlierAuthorityLoss) => void,
	placement: (PlacementControls & QuoteControls & { readonly canPickElements: boolean }) | undefined,
): EarlierControls | undefined {
	const elements = earlierElements(commentsElement, panelElement);
	if (!elements) {
		return undefined;
	}
	const { comments, panel, disclosure, version, list, status, pager } = elements;
	let state = initialEarlierState;
	let renderedPins: readonly EarlierComment[] | undefined = undefined;
	let visible = false;
	let transport: { readonly read: EarlierRead; readonly controller: AbortController } | undefined = undefined;
	const document = comments.ownerDocument;
	const context = (): EarlierContext => ({
		visible: panel.hidden === false && comments.open && disclosure.open,
		capability: decodeEarlierCapability(useCapability()),
		selectedIdle: selectedIdle(),
	});

	const rendition = panel.dataset["url"];
	const original =
		rendition === undefined ? undefined : new OriginalPinViewer(version, rendition, requests.original, loseAuthority);
	const chooser =
		placement?.canPickElements === true
			? new ViewerPinChooser(placement, (pin, result) => {
					afterDisclosureChanges({ kind: "placement", pin, result });
				})
			: undefined;
	const quotes = placement
		? new ViewerQuoteChooser(placement, (quote, result) => {
				afterDisclosureChanges({ kind: "quote-placement", quote, result });
			})
		: undefined;
	const admit = () => {
		const current = context();
		return earlierPresentation(state, current).disabled ? undefined : current.capability;
	};
	function render(input: EarlierContext): void {
		const capability = input.visible ? input.capability : undefined;
		original?.sync(capability);
		chooser?.sync(capability);
		quotes?.sync(earlierPresentation(state, input).disabled ? undefined : capability);
		const display = earlierPresentation(state, input);
		if (display.pins !== renderedPins || visible !== input.visible) {
			renderedPins = display.pins;
			({ visible } = input);
			const placements: Placement[] = [];
			const items = display.pins.map((row) => {
				const item = earlierRow(document, row, quoteControl);
				if (visible && row.kind === "pin" && row.point && pages) {
					placements.push(pages.control(item, row.annotationId, row.point));
				}
				if (row.delivery === "sent" && input.capability) {
					item.append(replyControl(input.capability, row));
				}
				const show = original?.control(row, admit);
				if (show) {
					item.append(show);
				}
				if (row.kind === "document") {
					return item;
				}
				const choose = row.kind === "pin" ? chooser?.control(row, admit) : quotes?.control(row, admit);
				if (choose) {
					item.append(choose);
				}
				return item;
			});
			const showRows = () => {
				list.replaceChildren(...items);
			};
			if (pages) {
				pages.replace("earlier", placements, showRows);
			} else {
				showRows();
			}
		}
		for (const control of list.querySelectorAll<HTMLButtonElement>("[data-original-pin], [data-replies]")) {
			control.disabled = display.disabled || placement?.picker.picking() === true;
		}
		for (const control of list.querySelectorAll<HTMLButtonElement>("[data-place-pin], [data-place-quote]")) {
			control.disabled = display.disabled || placement?.picker.canSubmit() !== true;
		}
		if (status.textContent !== display.status) {
			status.textContent = display.status;
		}
		const label = display.more ? "More earlier comments" : "Newest earlier comments";
		if (pager.textContent !== label) {
			pager.textContent = label;
		}
		const disabled = String(display.disabled);
		if (pager.getAttribute("aria-disabled") !== disabled) {
			pager.setAttribute("aria-disabled", disabled);
		}
	}

	function observeCollapse(records: readonly { readonly target: unknown; readonly oldValue: unknown }[]): void {
		if (
			earlierDisclosureClosed(
				{ comments: comments.open, earlier: disclosure.open },
				records.map(({ target, oldValue }) => ({
					disclosure: target === comments ? "comments" : "earlier",
					wasOpen: oldValue !== null,
				})),
			)
		) {
			dispatch({ kind: "collapse" });
		}
	}
	const disclosureChanges = new MutationObserver(observeCollapse);
	const openChanges = { attributeFilter: ["open"], attributeOldValue: true };
	disclosureChanges.observe(comments, openChanges);
	disclosureChanges.observe(disclosure, openChanges);

	function afterDisclosureChanges(event: EarlierEvent): void {
		observeCollapse(disclosureChanges.takeRecords());
		dispatch(event);
	}

	async function runRead(read: EarlierRead): Promise<void> {
		const controller = new AbortController();
		transport = { read, controller };
		const { capability, page } = read;
		const fields = { capability, view: page.view, ...(page.kind === "continuation" ? { cursor: page.cursor } : {}) };
		let payload: unknown = undefined;
		try {
			payload = await requests.earlier(fields, controller.signal);
		} catch {
			// A failed exchange cannot establish whether its continuation was consumed.
		}
		if (transport?.read === read) {
			transport = undefined;
		}
		afterDisclosureChanges({
			kind: "settled",
			read,
			result: decodeEarlierResult(payload, version, (point) => pages?.accepts(point) === true),
		});
	}

	function dispatch(event: EarlierEvent): void {
		const input = context();
		const { state: next, effect } = transitionEarlier(state, event, input, freshView);
		state = next;
		render(input);
		switch (effect?.kind) {
			case "read": {
				void runRead(effect.read);
				break;
			}
			case "abort": {
				if (transport?.read === effect.read) {
					transport.controller.abort();
				}
				break;
			}
			case "resume": {
				queueMicrotask(() => {
					afterDisclosureChanges({ kind: "resume" });
				});
				break;
			}
			case "lose-authority": {
				loseAuthority(effect.reason);
				break;
			}
			case undefined: {
				break;
			}
		}
	}

	function updatePreview(): void {
		disclosure.hidden = panel.hidden;
		if (panel.hidden !== false) {
			disclosure.open = false;
			dispatch({ kind: "hide" });
		}
	}
	function syncDisclosure(): void {
		afterDisclosureChanges({ kind: "disclosure" });
	}
	panel.addEventListener("rendition-mode", updatePreview);
	updatePreview();
	disclosure.addEventListener("toggle", syncDisclosure);
	pager.addEventListener("click", (event) => {
		if (event.isTrusted) {
			afterDisclosureChanges({ kind: "page" });
		}
	});
	return {
		picked: (point) => chooser?.picked(point) === true,
		clear() {
			disclosure.open = false;
			dispatch({ kind: "clear" });
		},
		sync() {
			afterDisclosureChanges({ kind: "sync" });
		},
		syncDisclosure,
	};
}
