import type { ElementPinPoint } from "../domain/annotation-resolution.ts";
import type { FrameCommand } from "./rendition-messages.ts";
import { bounded, checkedRectangle, contains, intersect, visiblePoint } from "./review-pin-geometry.ts";
import type { Clip, Rectangle } from "./review-pin-geometry.ts";
import { pinPoint, record } from "./viewer-comment-reply.ts";
import { element } from "./viewer-dom.ts";
import { acknowledgeFrame, connectFrame, initialFrame, resetFrame } from "./viewer-frame-connection.ts";
import type { FrameChange, FrameConnection } from "./viewer-frame-connection.ts";
import { PickSession } from "./viewer-pick-session.ts";
import type { PickViewport } from "./viewer-pick-session.ts";
import { selectedText } from "./viewer-quote.ts";
import type { SelectedText } from "./viewer-quote.ts";

export interface FrameInput {
	readonly pick: number;
	readonly interaction: number;
	readonly inputAt: number;
}
type LocateControl = Readonly<Pick<HTMLButtonElement, "focus" | "addEventListener" | "disabled" | "hidden">>;

export interface Placement {
	readonly itemId: string;
	readonly annotationId: string;
	readonly point: ElementPinPoint;
	readonly locate: LocateControl;
}

type Reveal = (buttons: readonly LocateControl[]) => void;
export type RestoreFocus = boolean | "removed-pin";

type QuoteKey = (key: "Escape" | "ArrowLeft" | "ArrowRight") => void;
interface PendingConfirmation {
	readonly confirmation: number;
	readonly accept: () => void;
}
interface QuotePreview {
	readonly shown: (visible: boolean) => void;
	readonly key: QuoteKey;
}
interface QuoteSelection {
	readonly select: (range: SelectedText) => void;
	readonly key: QuoteKey;
}
type QuoteMode = { readonly request: number } & (
	| { readonly kind: "compare"; readonly key: QuoteKey }
	| ({ readonly kind: "preview" } & QuotePreview)
	| ({ readonly kind: "select" } & QuoteSelection)
);

export interface ElementPicker {
	readonly button: HTMLButtonElement | undefined;
	readonly enableQuote: (enabled: boolean) => void;
	readonly revealQuote: (range: SelectedText, preview?: QuotePreview) => void;
	readonly compareQuote: (key: QuoteKey) => void;
	readonly selectQuote: (selection: QuoteSelection) => void;
	readonly confirmQuote: (accept: () => void) => void;
	readonly clearQuote: () => void;
	readonly start: () => void;
	readonly spotlight: (
		keys: readonly string[],
		point: ElementPinPoint,
		select: (id: string) => void,
		cancel: () => void,
		visibility: (visible: boolean) => void,
	) => void;
	readonly confirmSpotlight: (accept: () => void) => void;
	readonly clearSpotlight: () => void;
	readonly stop: (restoreFocus?: boolean) => void;
	readonly setReview: (next: string | undefined) => void;
	readonly validPoint: (point: unknown) => point is ElementPinPoint;
	readonly confirmFocus: (input: FrameInput, signal: Readonly<AbortSignal>) => boolean | Promise<boolean>;
	readonly frameFocusSince: (inputAt: number) => boolean;
	readonly picking: () => boolean;
	readonly label: (point: ElementPinPoint) => string;
	readonly ordinal: (point: ElementPinPoint) => number;
	readonly occurrence: (point: ElementPinPoint) => string;
	readonly available: () => boolean;
	readonly canSubmit: () => boolean;
	readonly visible: () => boolean;
	readonly viewEpoch: () => number;
	readonly setPins: (
		pins: readonly Placement[],
		replace: () => void,
		reveal: Reveal | undefined,
		restoreFocus?: RestoreFocus,
	) => void;
}

interface Marker extends ElementPinPoint {
	readonly itemId: string;
	readonly annotationId: string;
	readonly locate: LocateControl;
	readonly marker: HTMLButtonElement;
	readonly number: number;
	readonly label: string;
}

interface MarkerState {
	geometry: { readonly viewport: string; readonly boxes: ReadonlyMap<string, Rectangle> } | undefined;
	focus:
		| {
				readonly annotationId: string;
				readonly group: readonly string[];
				readonly located: boolean;
				readonly epoch: number;
		  }
		| undefined;
	located: { readonly marker: HTMLButtonElement; readonly annotationId: string } | undefined;
	locating: string | undefined;
	reveal: Reveal | undefined;
}

interface PendingFocus {
	readonly pick: number;
	readonly interaction: number;
	readonly request: number;
	readonly finish: (owned: boolean) => void;
}

interface Target {
	readonly label: string;
	readonly ordinal: number;
}

function newChannel() {
	return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function targets() {
	const raw: unknown = JSON.parse(element("#rendition-targets", HTMLTemplateElement).content.textContent ?? "");
	const result = new Map<string, Target>();
	if (!Array.isArray(raw)) {
		throw new TypeError("Expected the list of preview targets.");
	}
	for (const pair of raw) {
		if (!Array.isArray(pair)) {
			throw new TypeError("Invalid preview target.");
		}
		const id: unknown = pair[0];
		const value: unknown = pair[1];
		if (
			typeof id !== "string" ||
			!record(value) ||
			typeof value["label"] !== "string" ||
			typeof value["ordinal"] !== "number"
		) {
			throw new TypeError("Invalid preview target.");
		}
		result.set(id, { label: value["label"], ordinal: value["ordinal"] });
	}
	return result;
}

function sameGroup(before: readonly string[], after: readonly { readonly annotationId: string }[] | undefined) {
	return before.length === after?.length && before.every((id) => after.some((pin) => pin.annotationId === id));
}

function groupIds(group: readonly { readonly annotationId: string }[] | undefined) {
	return group?.map((pin) => pin.annotationId);
}

function integer(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value);
}

export function createElementPicker(
	selectPoint: (point: ElementPinPoint, input: FrameInput) => void,
	invalidatePoint: () => void,
	syncControls: () => void,
	focusEpoch: () => number,
	selectText: (quote: SelectedText) => void,
): ElementPicker | undefined {
	const panel = document.querySelector<HTMLElement>("#rendition-panel[data-navigation]");
	if (!panel) {
		return undefined;
	}
	const button = document.querySelector<HTMLButtonElement>("#pick-element") ?? undefined;
	const frame = element("#rendition-panel iframe", HTMLIFrameElement);
	const commentsSummary = element("#comments > summary", HTMLElement);
	const { navigation, version } = panel.dataset;
	const inventory = targets();
	const repeats = new Map<string, number>();
	const occurrence = new Map<string, number>();
	for (const [id, { label }] of inventory) {
		const next = (repeats.get(label) ?? 0) + 1;
		repeats.set(label, next);
		occurrence.set(id, next);
	}

	function target(id: string) {
		const row = inventory.get(id);
		if (!row) {
			throw new TypeError("Unknown preview target.");
		}
		return row;
	}
	const status = element("#element-picker-status", HTMLElement);
	let connection: FrameConnection = initialFrame;
	let pendingFocus: PendingFocus | undefined = undefined;
	let animation: number | undefined = undefined;
	let picking: PickSession | undefined = undefined;
	const marks: MarkerState = {
		geometry: undefined,
		focus: undefined,
		located: undefined,
		locating: undefined,
		reveal: undefined,
	};
	const markers = document.createElement("div");
	markers.id = "pin-markers";
	const passage = document.querySelector<HTMLButtonElement>("#select-passage");
	const help = document.createElement("p");
	help.id = "passage-help";
	help.hidden = true;
	help.textContent = "Select text in the preview, then choose Comment on selection or Use passage.";
	panel.prepend(help);
	function hidePassageHelp() {
		help.hidden = true;
		frame.removeAttribute("aria-describedby");
	}
	const quoteButton = document.createElement("button");
	quoteButton.id = "comment-selection";
	quoteButton.type = "button";
	quoteButton.textContent = "Comment on selection";
	quoteButton.hidden = true;
	quoteButton.setAttribute("aria-controls", "comment-composer");
	let offered: SelectedText | undefined = undefined;
	let quoteMode: QuoteMode | undefined = undefined;
	let pendingQuote: PendingConfirmation | undefined = undefined;
	let quoteEnabled = false;
	function setQuoteMode(mode?: QuoteMode) {
		quoteMode = mode;
		pendingQuote = undefined;
		offer();
		const selecting = mode?.kind === "select";
		quoteButton.textContent = selecting ? "Use selection" : "Comment on selection";
		quoteButton.setAttribute("aria-controls", selecting ? "quote-choice" : "comment-composer");
		quoteButton.disabled = !selecting && !quoteEnabled;
	}
	function offer(quote?: SelectedText) {
		offered = quote;
		quoteButton.hidden = !quote;
		if (passage) {
			passage.textContent = quote ? "Use passage" : "Select text";
			passage.setAttribute("aria-controls", quote ? "comment-composer" : "rendition-panel");
		}
	}
	quoteButton.addEventListener("keydown", (event) => {
		if (
			event.isTrusted &&
			event.key === "Escape" &&
			!event.altKey &&
			!event.metaKey &&
			!event.ctrlKey &&
			quoteMode?.kind === "select"
		) {
			event.preventDefault();
			quoteMode.key(event.key);
		}
	});
	function choosePassage(event: Readonly<Pick<MouseEvent, "isTrusted" | "currentTarget">>) {
		if (!event.isTrusted || quoteButton.disabled || !visible() || picking || spotlight) {
			return;
		}
		if (event.currentTarget === passage && !offered) {
			help.hidden = false;
			frame.setAttribute("aria-describedby", help.id);
			help.scrollIntoView({ block: "start" });
			frame.focus({ preventScroll: true });
			return;
		}
		if (!offered) {
			return;
		}
		const quote = offered;
		offer();
		hidePassageHelp();
		if (quoteMode?.kind === "select") {
			quoteMode.select(quote);
			return;
		}
		selectText(quote);
	}
	passage?.addEventListener("click", choosePassage);
	quoteButton.addEventListener("click", choosePassage);
	frame.after(markers, quoteButton);
	const viewportKey = () => `${frame.clientWidth}:${frame.clientHeight}`;
	const pickHelp = "Click a detail or use Tab and Enter. Scroll to see more. Press Escape to cancel.";
	const pickAdvisory = "Select the element again when it’s visible in the preview.";
	let spotlight:
		| {
				readonly request: number;
				readonly keys: readonly string[];
				readonly select: (id: string) => void;
				readonly visibility: (visible: boolean) => void;
				readonly cancel: () => void;
				visible: boolean | undefined;
				point: { readonly viewport: string; readonly x: number; readonly y: number } | "outside" | undefined;
				pending: PendingConfirmation | undefined;
		  }
		| undefined = undefined;
	let serial = 0;
	let frameDepartedAt = 0;
	let watchedKeys = new Set<string>();
	let pins: Marker[] = [];
	let locateHandlers: AbortController | undefined = undefined;
	let groups = new Map<Marker, Marker[]>();
	let watch = 0;
	const budget = new Map<string, { start: number; count: number }>();
	const validPoint = (point: unknown): point is ElementPinPoint => pinPoint(point) && inventory.has(point.nodeId);
	const visible = () =>
		panel.hidden === false &&
		frame.parentElement === markers.parentElement &&
		frame.getAttribute("src") === (panel.dataset["url"] ?? "");

	const ready = () => connection.kind === "ready" && visible();

	function post(command: FrameCommand) {
		if ("channel" in connection && frame.isConnected) {
			frame.contentWindow?.postMessage({ ...command, channel: connection.channel, navigation, version }, "*");
		}
	}
	const ownsPickFocus = () => document.activeElement === frame && document.hasFocus();

	function retirePickFocus() {
		if (picking !== undefined) {
			picking.departedAt = Math.ceil(performance.timeOrigin + performance.now());
		}
	}
	// Window focus can return to the shell without focusing a shell control.
	addEventListener("focus", retirePickFocus);
	addEventListener("blur", () => {
		if (!document.hasFocus()) {
			retirePickFocus();
		}
	});
	document.addEventListener("focusin", (event) => {
		if (event.target !== frame) {
			retirePickFocus();
		}
	});
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) {
			retirePickFocus();
		}
	});
	// Compare monotonic times across the two documents; ambiguous precision cannot keep a retired visit alive.
	const frameFocusSince = (inputAt: number) => inputAt > frameDepartedAt;
	const ownsPickInput = (inputAt: unknown): inputAt is number =>
		typeof inputAt === "number" &&
		ownsPickFocus() &&
		Number.isFinite(inputAt) &&
		inputAt <= Math.ceil(performance.timeOrigin + performance.now()) &&
		picking !== undefined &&
		Math.floor(inputAt) > picking.departedAt &&
		frameFocusSince(Math.floor(inputAt));

	function confirmFocus({ pick: confirmedPick, interaction }: FrameInput, signal: Readonly<AbortSignal>) {
		if (pendingFocus || !ready() || !ownsPickFocus() || signal.aborted) {
			return false;
		}
		const request = ++serial;
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const cancel = () => {
			finish(false);
		};
		const timeout = setTimeout(cancel, 1000);
		function finish(owned: boolean) {
			pendingFocus = undefined;
			clearTimeout(timeout);
			signal.removeEventListener("abort", cancel);
			resolve(owned);
		}
		pendingFocus = { pick: confirmedPick, interaction, request, finish };
		signal.addEventListener("abort", cancel, { once: true });
		post({ kind: "confirm-focus", pick: confirmedPick, interaction, request });
		return promise;
	}

	function stop(restoreFocus = false) {
		hidePassageHelp();
		pendingFocus?.finish(false);
		if (picking === undefined) {
			return;
		}
		picking = undefined;
		post({ kind: "stop" });
		status.textContent = "";
		button?.setAttribute("aria-pressed", "false");
		markers.hidden = false;
		if (restoreFocus) {
			button?.focus();
		}
	}

	function outerChanged() {
		if (animation !== undefined || (!picking && !spotlight && !marks.geometry)) {
			return;
		}
		animation = requestAnimationFrame(() => {
			animation = undefined;
			sendPickViewport();
			refreshSpotlight();
			refreshMarks();
			if (picking !== undefined) {
				positionPickStatus();
			}
		});
	}
	const outerResize = new ResizeObserver(outerChanged);
	outerResize.observe(frame);
	outerResize.observe(document.body);
	addEventListener("scroll", outerChanged, { capture: true, passive: true });
	addEventListener("resize", outerChanged);
	visualViewport?.addEventListener("scroll", outerChanged, { passive: true });
	visualViewport?.addEventListener("resize", outerChanged);

	function hideMarks() {
		groups.clear();
		for (const pin of pins) {
			pin.marker.hidden = true;
		}
	}

	function invalidateWatch() {
		const focused = markerFocusOrigin();
		watch = ++serial;
		marks.locating = undefined;
		marks.focus = undefined;
		marks.located = undefined;
		marks.geometry = undefined;
		hideMarks();
		if (focused) {
			marks.reveal?.(ready() ? [focused.pin.locate] : []);
		}
	}

	function updateWatch() {
		invalidateWatch();
		if (connection.kind === "ready") {
			post({ kind: "watch", watch, keys: [...watchedKeys] });
		}
	}

	function reconnect(change: FrameChange) {
		const next = resetFrame(connection, change);
		if (!next) {
			return;
		}

		stop();
		spotlight = undefined;
		status.textContent = "";
		post({ kind: "disconnect" });
		connection = next;
		setQuoteMode();
		budget.clear();
		invalidatePoint();
		if (pins.some(({ locate }) => Object.is(locate, document.activeElement))) {
			commentsSummary.focus();
		}
		updateWatch();
		connection = connectFrame(connection, visible(), newChannel);
		if (connection.kind === "connecting") {
			post({ kind: "connect" });
		}
		syncControls();
	}

	frame.addEventListener("load", () => {
		reconnect({ kind: "load" });
	});
	panel.addEventListener("rendition-mode", () => {
		reconnect({ kind: "mode" });
	});

	function setReview(review: string | undefined) {
		reconnect({ kind: "review", review });
	}

	function start() {
		if (!ready() || picking !== undefined) {
			return;
		}
		offer();
		const session = new PickSession(() => ++serial);
		picking = session;
		button?.setAttribute("aria-pressed", "true");
		renderPickStatus();
		markers.hidden = true;
		frame.scrollIntoView({ block: "nearest" });
		frame.focus({ preventScroll: true });
		session.departedAt = 0;
		outerChanged();
	}

	function limited(kind: string) {
		const now = performance.now();
		const recent = budget.get(kind);
		if (!recent || now - recent.start >= 1000) {
			budget.set(kind, { start: now, count: 1 });
			return false;
		}
		return ++recent.count > 300;
	}

	function outerViewport() {
		const rect = frame.getBoundingClientRect();
		const origin = { x: rect.left + frame.clientLeft, y: rect.top + frame.clientTop };
		const { clientWidth, clientHeight } = document.documentElement;
		const left = visualViewport?.offsetLeft ?? 0;
		const top = visualViewport?.offsetTop ?? 0;
		const right = Math.min(clientWidth, left + (visualViewport?.width ?? clientWidth));
		const bottom = Math.min(clientHeight, top + (visualViewport?.height ?? clientHeight));
		return { origin, left, top, right, bottom };
	}

	function positionPickStatus() {
		const { left, top, right, bottom } = outerViewport();
		// Round inward so fixed-layout quantisation cannot place the paint clip outside the visual viewport.
		const horizontal = Math.ceil(left);
		const vertical = Math.ceil(top);
		status.style.setProperty("--pick-status-left", `${horizontal}px`);
		status.style.setProperty("--pick-status-top", `${vertical}px`);
		status.style.setProperty("--pick-status-width", `${Math.max(0, Math.floor(right) - horizontal)}px`);
		status.style.setProperty("--pick-status-height", `${Math.max(0, Math.floor(bottom) - vertical)}px`);
		fitPickStatus();
	}

	function fitPickStatus() {
		const content = status.querySelector<HTMLElement>(".pick-status-content");
		const advisory = content?.querySelector(".pick-status-advisory");
		if (!advisory || !content) {
			return;
		}
		// Only visual layout changes here; the live region keeps the same accessible text.
		delete content.dataset["presentation"];
		const fits = (text: Pick<Element, "getBoundingClientRect">) => {
			const area = content.getBoundingClientRect();
			const { right, bottom } = text.getBoundingClientRect();
			return right <= area.right && bottom <= area.bottom;
		};
		if (fits(advisory)) {
			return;
		}
		content.dataset["presentation"] = "compact";
		if (!fits(element(".pick-status-compact", HTMLElement))) {
			content.dataset["presentation"] = "accessible-only";
		}
	}
	const frameClip = () => ({ left: 0, top: 0, right: frame.clientWidth, bottom: frame.clientHeight });

	function visibleFrame({ origin, left, top, right, bottom } = outerViewport()): Clip | undefined {
		const clip = intersect(frameClip(), {
			left: left - origin.x,
			top: top - origin.y,
			right: right - origin.x,
			bottom: bottom - origin.y,
		});
		return clip && [clip.left, clip.top, clip.right, clip.bottom].every((value) => bounded(value)) ? clip : undefined;
	}

	function refreshSpotlight() {
		if (!spotlight || spotlight.point === undefined) {
			return false;
		}
		const { point } = spotlight;
		const inView =
			point !== "outside" && point.viewport === viewportKey() && contains(visibleFrame(), point.x, point.y);
		if (!inView) {
			spotlight.pending = undefined;
		}
		if (spotlight.visible !== inView) {
			spotlight.visible = inView;
			spotlight.visibility(inView);
		}
		return inView;
	}

	function receiveSpotlight(viewport: unknown, point: unknown) {
		if (!spotlight || viewport !== viewportKey()) {
			return false;
		}
		if (point === "outside") {
			spotlight.point = "outside";
		} else if (Array.isArray(point) && point.length === 2 && bounded(point[0]) && bounded(point[1])) {
			spotlight.point = { viewport, x: point[0], y: point[1] };
		} else {
			return false;
		}
		return refreshSpotlight();
	}

	function samplePickViewport(): PickViewport | undefined {
		const outer = outerViewport();
		const {
			origin: { x, y },
			left,
			top,
			right,
			bottom,
		} = outer;
		const edges = [x, y, left, top, right, bottom];
		if (!frame.isConnected || !edges.every((value) => bounded(value))) {
			return undefined;
		}
		const viewport = viewportKey();
		const clip = visibleFrame(outer);
		return {
			key: [viewport, ...edges].join("/"),
			viewport,
			origin: [x, y],
			clip: clip ? [clip.left, clip.top, clip.right, clip.bottom] : undefined,
		};
	}

	function sendPickViewport() {
		// Sample the latest geometry again after the ordered acknowledgement; never queue intermediate revisions.
		if (!picking || picking.awaiting) {
			return;
		}
		const sample = samplePickViewport();
		const command = sample && picking.send(sample);
		if (command) {
			post(command);
		}
	}

	function renderPickStatus() {
		if (!picking) {
			return;
		}
		const labels: string[] = [];
		const { keyboard, pointer } = picking.highlight ?? {};
		if (typeof keyboard === "string") {
			labels.push(`Keyboard: ${target(keyboard).label}`);
		}
		if (typeof pointer === "string" && pointer !== keyboard) {
			labels.push(`Pointer: ${target(pointer).label}`);
		}
		const content = document.createElement("span");
		content.className = "pick-status-content";
		if (picking.advisory) {
			const advisory = document.createElement("span");
			advisory.className = "pick-status-advisory";
			advisory.textContent = pickAdvisory;
			const compact = document.createElement("span");
			compact.className = "pick-status-compact";
			compact.setAttribute("aria-hidden", "true");
			content.append(advisory, compact);
		}
		if (labels.length > 0) {
			const detail = document.createElement("span");
			detail.className = "pick-status-labels";
			detail.textContent = (picking.advisory ? " · " : "") + labels.join(" · ");
			content.append(detail);
		}
		if (!content.hasChildNodes()) {
			content.textContent = pickHelp;
		}
		const box = document.createElement("span");
		box.className = "pick-status-box";
		box.append(content);
		status.replaceChildren(box);
		fitPickStatus();
	}

	function advisePick(current: ReturnType<typeof samplePickViewport>) {
		if (!picking) {
			return;
		}
		picking.advisory = true;
		renderPickStatus();
		if (!current || current.key !== picking.acknowledged?.key) {
			outerChanged();
		}
	}

	function admitSelection(data: FrameInput & { readonly revision: number }, point: ElementPinPoint) {
		// Layout can already have changed before the browser delivers a scroll or resize notification.
		const current = samplePickViewport();
		if (!current?.clip || !picking || !picking.matches(current.key, data.revision)) {
			advisePick(current);
			return;
		}
		stop();
		selectPoint(point, { pick: data.pick, interaction: data.interaction, inputAt: Math.floor(data.inputAt) });
	}

	function groupMarks(clip: Clip | undefined) {
		const next = new Map<Marker, Marker[]>();
		const points = pins.flatMap((pin) => {
			const point = measuredPoint(pin, clip);
			return point ? [{ pin, ...point }] : [];
		});
		const [first] = points;
		if (!first || !clip) {
			return next;
		}
		const size = Number(getComputedStyle(first.pin.marker).width.replace(/px$/u, ""));
		const bound = (position: number, minimum: number, maximum: number) => {
			const inset = Math.min(size / 2 + 2, (maximum - minimum) / 2);
			return Math.min(maximum - inset, Math.max(minimum + inset, position));
		};
		const centres = points.map(({ pin, x: horizontal, y: vertical }) => ({
			pin,
			x: bound(horizontal, clip.left, clip.right),
			y: bound(vertical, clip.top, clip.bottom),
		}));
		const ungrouped = new Set(centres);
		// A chain of overlapping hit areas shares the first visible pin's centre in Comments order.
		for (const centre of centres) {
			if (!ungrouped.delete(centre)) {
				continue;
			}
			const members = [centre];
			for (const member of members) {
				for (const other of ungrouped) {
					if ((member.x - other.x) ** 2 + (member.y - other.y) ** 2 < size ** 2) {
						ungrouped.delete(other);
						members.push(other);
					}
				}
			}
			const { pin } = centre;
			const group = members.map((member) => member.pin);
			next.set(pin, group);
			pin.marker.style.left = `${centre.x + frame.clientLeft}px`;
			pin.marker.style.top = `${centre.y + frame.clientTop}px`;
			pin.marker.textContent = String(group.length);
			const action = group.length === 1 ? "Show comment on " : `Show ${group.length} overlapping pin comments near `;
			pin.marker.setAttribute("aria-label", `${action + pin.label} (pin ${pin.number})`);
			pin.marker.setAttribute("aria-controls", group.map((entry) => entry.itemId).join(" "));
		}
		return next;
	}
	const pinById = (id: string | undefined) => pins.find((pin) => pin.annotationId === id);
	const groupRepresentative = ({ annotationId }: Pick<Marker, "annotationId">) =>
		[...groups].find(([, group]) => group.some((member) => member.annotationId === annotationId))?.[0];

	function markerFocusOrigin():
		| {
				readonly pin: Marker;
				readonly representative: Marker;
				readonly group: readonly string[];
				readonly located: boolean;
		  }
		| undefined {
		const active = document.activeElement;
		const representative = pins.find((pin) => pin.marker === active);
		if (!representative) {
			return undefined;
		}
		const group = groupIds(groups.get(representative));
		if (!group) {
			return undefined;
		}
		const located = marks.located !== undefined && marks.located.marker === active;
		const pin = located ? pinById(marks.located?.annotationId) : representative;
		return pin ? { pin, representative, group, located } : undefined;
	}

	function focusMarker(representative: Pick<Marker, "annotationId">, annotationId: string | undefined) {
		const marker = pinById(representative.annotationId)?.marker;
		if (!marker) {
			return false;
		}
		marker.focus({ preventScroll: true });
		if (document.activeElement !== marker) {
			return false;
		}
		if (annotationId !== undefined) {
			marks.located = { marker, annotationId };
		}
		return true;
	}

	function restoreMarkerFocus(annotationId: string, group: readonly string[], located: boolean) {
		const pin = pinById(annotationId);
		if (!pin) {
			return false;
		}
		const replacement = located ? groupRepresentative(pin) : pin;
		return (
			replacement !== undefined &&
			sameGroup(group, groups.get(replacement)) &&
			focusMarker(replacement, located ? annotationId : undefined)
		);
	}
	commentsSummary.addEventListener("click", (event) => {
		if (event.isTrusted) {
			marks.focus = undefined;
		}
	});
	const ownsLocate = (pin: Pick<Marker, "locate">) =>
		document.hasFocus() && Object.is(document.activeElement, pin.locate);

	function measuredPoint(pin: ElementPinPoint, clip: Clip | undefined) {
		const rectangle = marks.geometry?.boxes.get(pin.nodeId);
		return rectangle ? visiblePoint(rectangle, clip, pin.position) : undefined;
	}

	function refreshMarks(locate?: Pick<Marker, "annotationId" | "locate" | "position" | "nodeId">) {
		if (!marks.geometry || !ready()) {
			return;
		}
		if (marks.geometry.viewport !== viewportKey()) {
			marks.geometry = undefined;
			markers.dataset["measuring"] = "";
			for (const { marker } of pins) {
				marker.tabIndex = -1;
			}
			return;
		}
		let outer = outerViewport();
		const located = locate && ownsLocate(locate) ? measuredPoint(locate, frameClip()) : undefined;
		if (located) {
			const horizontal = outer.origin.x + located.x;
			const vertical = outer.origin.y + located.y;
			const dx = horizontal < outer.left || horizontal >= outer.right ? horizontal - (outer.left + outer.right) / 2 : 0;
			const dy = vertical < outer.top || vertical >= outer.bottom ? vertical - (outer.top + outer.bottom) / 2 : 0;
			if (dx || dy) {
				window.scrollBy({ left: dx, top: dy, behavior: "instant" });
				outer = outerViewport();
			}
		}
		const clip = visibleFrame(outer);
		const focused = markerFocusOrigin();
		groups = groupMarks(clip);
		for (const pin of pins) {
			pin.marker.hidden = !groups.has(pin);
			pin.marker.tabIndex = pin.marker.hidden ? -1 : 0;
		}
		delete markers.dataset["measuring"];
		if (focused && !sameGroup(focused.group, groups.get(focused.representative))) {
			marks.reveal?.([focused.pin.locate]);
		}
		if (located && locate && ownsLocate(locate)) {
			const marker = groupRepresentative(locate);
			if (marker) {
				focusMarker(marker, locate.annotationId);
			}
		}
	}

	function pendingMarkerFocus() {
		const pending = marks.focus;
		return pending &&
			document.hasFocus() &&
			document.activeElement === commentsSummary &&
			focusEpoch() === pending.epoch
			? pending
			: undefined;
	}

	function receiveGeometry(viewport: string, boxes: unknown) {
		if (!Array.isArray(boxes) || boxes.length > watchedKeys.size) {
			return;
		}
		const checked = new Map<string, Rectangle>();
		for (const box of boxes) {
			if (
				!Array.isArray(box) ||
				box.length !== 9 ||
				typeof box[0] !== "string" ||
				!watchedKeys.has(box[0]) ||
				checked.has(box[0])
			) {
				return;
			}
			const rectangle = checkedRectangle(box.slice(1));
			if (!rectangle) {
				return;
			}
			checked.set(box[0], rectangle);
		}
		marks.geometry = { viewport, boxes: checked };
		const locate = pinById(marks.locating);
		const handoff = pendingMarkerFocus();
		marks.locating = undefined;
		marks.focus = undefined;
		refreshMarks(locate);
		if (handoff && !restoreMarkerFocus(handoff.annotationId, handoff.group, handoff.located) && handoff.located) {
			const pin = pinById(handoff.annotationId);
			if (pin) {
				marks.reveal?.([pin.locate]);
			}
		}
	}
	addEventListener("message", (event) => {
		if (!visible() || event.source !== frame.contentWindow || event.origin !== "null") {
			return;
		}
		const data: unknown = event.data;
		if (!record(data)) {
			return;
		}
		if (data["navigation"] !== navigation || data["version"] !== version) {
			return;
		}
		if (data["kind"] === "selection" && !quoteMode) {
			const { quote } = data;
			offer(connection.kind !== "unloaded" && !picking && !spotlight && selectedText(quote) ? quote : undefined);
			return;
		}
		if (!("channel" in connection) || data["channel"] !== connection.channel) {
			return;
		}
		if (typeof data !== "object" || Object.getPrototypeOf(data) !== Object.prototype) {
			return;
		}
		let size = 0;
		for (const key in data) {
			if (!Object.hasOwn(data, key) || ++size > 11) {
				return;
			}
		}
		if (data["kind"] === "departed" && size === 4) {
			reconnect({ kind: "departed" });
			return;
		}
		if (data["kind"] === "ready" && size === 4) {
			const next = acknowledgeFrame(connection, data["channel"]);
			if (next) {
				connection = next;
				updateWatch();
				syncControls();
			}
			return;
		}
		if (connection.kind !== "ready") {
			return;
		}
		if (quoteMode && data["request"] === quoteMode.request && size === 6) {
			const { kind, key, shown, quote } = data;
			if (kind === "quote-key" && (key === "Escape" || key === "ArrowLeft" || key === "ArrowRight")) {
				quoteMode.key(key);
				return;
			}
			if (kind === "quote-selection" && quoteMode.kind === "select") {
				offer(selectedText(quote) && Object.keys(quote).length === 3 ? quote : undefined);
				return;
			}
			if (kind === "quote-preview" && quoteMode.kind === "preview" && typeof shown === "boolean") {
				if (!shown) {
					pendingQuote = undefined;
				}
				quoteMode.shown(shown);
				return;
			}
		}
		if (
			data["kind"] === "confirm-quote-ack" &&
			size === 7 &&
			quoteMode?.kind === "preview" &&
			data["request"] === quoteMode.request &&
			pendingQuote &&
			data["confirmation"] === pendingQuote.confirmation &&
			typeof data["shown"] === "boolean"
		) {
			const { accept } = pendingQuote;
			pendingQuote = undefined;
			if (!data["shown"]) {
				quoteMode.shown(false);
				return;
			}
			accept();
			return;
		}
		if (data["kind"] === "quote-unavailable" && size === 4) {
			status.textContent = "This browser could not highlight the passage. The selected text is in Comments.";
			return;
		}
		if (
			data["kind"] === "focus-lost" &&
			size === 5 &&
			integer(data["departedAt"]) &&
			data["departedAt"] > frameDepartedAt &&
			data["departedAt"] <= Math.ceil(performance.timeOrigin + performance.now())
		) {
			frameDepartedAt = data["departedAt"];
			return;
		}
		if (
			data["kind"] === "confirm-focus-ack" &&
			size === 8 &&
			pendingFocus &&
			data["request"] === pendingFocus.request &&
			data["pick"] === pendingFocus.pick &&
			data["interaction"] === pendingFocus.interaction &&
			typeof data["owned"] === "boolean"
		) {
			pendingFocus.finish(data["owned"] && ownsPickFocus());
			return;
		}
		if (
			data["kind"] === "geometry" &&
			size === 7 &&
			data["watch"] === watch &&
			data["viewport"] === viewportKey() &&
			!limited("geometry")
		) {
			receiveGeometry(data["viewport"], data["boxes"]);
			return;
		}
		if (spotlight && data["request"] === spotlight.request) {
			const id = data["nodeId"];
			if (
				data["kind"] === "candidate" &&
				size === 6 &&
				typeof id === "string" &&
				spotlight.keys.includes(id) &&
				!limited("candidate")
			) {
				spotlight.select(id);
			}
			if (data["kind"] === "spotlight-visibility" && size === 7) {
				receiveSpotlight(data["viewport"], data["point"]);
			}
			if (
				data["kind"] === "confirm-spotlight-ack" &&
				size === 8 &&
				spotlight.pending &&
				data["confirmation"] === spotlight.pending.confirmation
			) {
				const { accept } = spotlight.pending;
				spotlight.pending = undefined;
				if (receiveSpotlight(data["viewport"], data["point"])) {
					accept();
				}
			}
			if (data["kind"] === "cancel-spotlight" && size === 5) {
				spotlight.cancel();
			}
			return;
		}
		if (!picking) {
			return;
		}
		if (data["kind"] === "pick-viewport-ack" && size === 6 && picking.acknowledge(data["pick"], data["revision"])) {
			outerChanged();
			return;
		}
		if (data["pick"] !== picking.pick) {
			return;
		}
		if (
			data["kind"] === "unavailable" &&
			size === 6 &&
			(data["reason"] === "collapsed" || data["reason"] === "no-boxes")
		) {
			stop(picking.departedAt === 0 && ownsPickFocus());
			status.textContent =
				data["reason"] === "collapsed"
					? "Open a disclosure in Preview, then choose Point on page again."
					: "There are no elements with selectable layout boxes in this preview. You can still comment on the whole artefact.";
			syncControls();
		} else if (data["kind"] === "highlight" && size === 7 && !limited("highlight")) {
			const { keyboard, pointer } = data;
			if (
				!Object.hasOwn(data, "keyboard") ||
				!Object.hasOwn(data, "pointer") ||
				!(keyboard === undefined || (typeof keyboard === "string" && inventory.has(keyboard))) ||
				!(pointer === undefined || (typeof pointer === "string" && inventory.has(pointer)))
			) {
				return;
			}
			picking.highlight = { keyboard, pointer };
			renderPickStatus();
		} else if (data["kind"] === "cancel" && size === 6 && integer(data["inputAt"])) {
			stop(ownsPickInput(data["inputAt"]));
			syncControls();
		} else if (
			data["kind"] === "pick-geometry-unavailable" &&
			size === 8 &&
			typeof data["nodeId"] === "string" &&
			inventory.has(data["nodeId"]) &&
			picking.acknowledged &&
			data["revision"] === picking.acknowledged.revision &&
			ownsPickInput(data["inputAt"]) &&
			!limited("pick-geometry-unavailable")
		) {
			advisePick(samplePickViewport());
		} else if (
			data["kind"] === "select" &&
			size === 11 &&
			integer(data["revision"]) &&
			integer(data["interaction"]) &&
			data["interaction"] > 0 &&
			ownsPickInput(data["inputAt"])
		) {
			const { nodeId, x: horizontal, y: vertical } = data;
			const point = { nodeId, position: { x: horizontal, y: vertical } };
			if (validPoint(point)) {
				admitSelection(
					{
						pick: picking.pick,
						interaction: data["interaction"],
						inputAt: data["inputAt"],
						revision: data["revision"],
					},
					point,
				);
			}
		}
	});
	document.addEventListener("keydown", (event) => {
		if (!event.isTrusted || event.key !== "Escape" || picking === undefined) {
			return;
		}
		if (event.target === button && document.activeElement === button) {
			event.preventDefault();
		}
		stop();
		syncControls();
	});
	return {
		button,
		enableQuote(enabled) {
			quoteEnabled = enabled;
			if (passage) {
				passage.hidden = !visible();
				passage.disabled = !enabled || connection.kind === "unloaded";
			}
			if (!enabled) {
				hidePassageHelp();
			}
			quoteButton.disabled = !enabled && quoteMode?.kind !== "select";
		},
		compareQuote(key) {
			const request = quoteMode?.request ?? ++serial;
			setQuoteMode({ kind: "compare", request, key });
			post({ kind: "compare-quote", request });
		},
		selectQuote(selection) {
			const request = ++serial;
			setQuoteMode({ kind: "select", request, ...selection });
			status.textContent = "";
			post({ kind: "select-quote", request });
		},
		confirmQuote(accept) {
			if (quoteMode?.kind !== "preview" || !ready() || pendingQuote) {
				return;
			}
			const confirmation = ++serial;
			pendingQuote = { confirmation, accept };
			post({ kind: "confirm-quote", request: quoteMode.request, confirmation });
		},
		clearQuote() {
			setQuoteMode();
			post({ kind: "clear-quote" });
		},
		revealQuote(range, preview) {
			if (!ready() || picking || spotlight) {
				return;
			}
			offer();
			status.textContent = "";
			if (preview) {
				const request = ++serial;
				setQuoteMode({ kind: "preview", request, ...preview });
				post({ kind: "preview-quote", request, start: range.start, end: range.end, exact: range.exact });
				return;
			}
			frame.scrollIntoView({ block: "center" });
			post({ kind: "locate-quote", start: range.start, end: range.end, exact: range.exact });
		},
		start,
		stop,
		setReview,
		validPoint,
		confirmFocus,
		frameFocusSince,
		picking: () => picking !== undefined,
		label: (point) => target(point.nodeId).label,
		ordinal: (point) => target(point.nodeId).ordinal,
		occurrence: (point) => {
			const count = repeats.get(target(point.nodeId).label);
			return count !== undefined && count > 1 ? `${occurrence.get(point.nodeId)} of ${count}` : "";
		},
		available: () => (connection.kind === "unpaired" || connection.kind === "ready") && visible(),
		canSubmit: () => ready() && Boolean(connection.review) && picking === undefined,
		visible,
		viewEpoch: () => connection.viewEpoch,
		spotlight(keys, point, select, cancel, visibility) {
			offer();
			spotlight = {
				request: ++serial,
				keys,
				select,
				cancel,
				visibility,
				visible: undefined,
				point: undefined,
				pending: undefined,
			};
			post({ kind: "spotlight", request: spotlight.request, keys, current: point.nodeId, ...point.position });
		},
		confirmSpotlight(accept) {
			if (spotlight?.visible !== true || !ready() || !refreshSpotlight()) {
				return;
			}
			const confirmation = ++serial;
			spotlight.pending = { confirmation, accept };
			post({ kind: "confirm-spotlight", request: spotlight.request, confirmation });
		},
		clearSpotlight() {
			if (spotlight) {
				spotlight = undefined;
				post({ kind: "clear-spotlight" });
			}
		},
		setPins(next, replaceEntries, reveal, restoreFocus = true) {
			const focused = restoreFocus === true ? markerFocusOrigin() : undefined;
			const handoff = restoreFocus === true ? pendingMarkerFocus() : undefined;
			const active = document.activeElement;
			const activeLocate = pins.find((pin) => Object.is(pin.locate, active));
			const removedFocus =
				restoreFocus === "removed-pin" &&
				document.hasFocus() &&
				(activeLocate || pins.some((pin) => pin.marker === active))
					? active
					: undefined;
			const pendingLocate = activeLocate?.annotationId === marks.locating ? activeLocate : undefined;
			marks.locating = undefined;
			marks.focus = undefined;
			marks.located = undefined;
			groups.clear();
			marks.reveal = reveal;
			locateHandlers?.abort();
			locateHandlers = new AbortController();
			const { signal } = locateHandlers;
			pins = next.map(({ annotationId, point, locate, itemId }, index) => {
				const marker = document.createElement("button");
				marker.type = "button";
				marker.hidden = true;
				const pin = {
					annotationId,
					...point,
					marker,
					locate,
					itemId,
					label: target(point.nodeId).label,
					number: index + 1,
				};
				marker.addEventListener("blur", () => {
					if (marks.located?.marker === marker) {
						marks.located = undefined;
					}
				});
				marker.addEventListener("click", (event) => {
					if (!event.isTrusted) {
						return;
					}
					const keyboardActivation = event.detail === 0 && document.activeElement === marker;
					if (!keyboardActivation) {
						refreshMarks();
					}
					const group = groups.get(pin);
					if (group && (keyboardActivation || !Object.hasOwn(markers.dataset, "measuring"))) {
						marks.reveal?.(group.map((entry) => entry.locate));
					}
				});
				locate.addEventListener(
					"blur",
					() => {
						if (marks.locating === annotationId) {
							marks.locating = undefined;
						}
					},
					{ signal },
				);
				locate.addEventListener(
					"click",
					(event) => {
						if (!event.isTrusted || !document.hasFocus() || !ready()) {
							return;
						}
						stop();
						syncControls();
						locate.focus({ preventScroll: true });
						if (!ownsLocate(pin)) {
							return;
						}
						invalidateWatch();
						marks.locating = annotationId;
						post({ kind: "locate", watch, nodeId: point.nodeId, ...point.position });
					},
					{ signal },
				);
				return pin;
			});
			replaceEntries();
			markers.replaceChildren(...pins.map((pin) => pin.marker));
			const keys = new Set(pins.map((pin) => pin.nodeId));
			const sameWatch = keys.size === watchedKeys.size && [...keys].every((key) => watchedKeys.has(key));
			if (sameWatch) {
				refreshMarks();
			} else {
				watchedKeys = keys;
				updateWatch();
			}
			if (document.activeElement !== document.body) {
				if (handoff && pinById(handoff.annotationId)) {
					marks.focus = handoff;
				}
				if (
					pendingLocate &&
					ownsLocate(pendingLocate) &&
					pinById(pendingLocate.annotationId)?.locate === pendingLocate.locate
				) {
					marks.locating = pendingLocate.annotationId;
				}
				return;
			}
			if (restoreFocus === "removed-pin") {
				if (removedFocus && !removedFocus.isConnected && document.hasFocus()) {
					commentsSummary.focus();
				}
				return;
			}
			if (!restoreFocus) {
				return;
			}
			if (activeLocate) {
				const replacement = ready() ? pinById(activeLocate.annotationId) : undefined;
				if (!replacement) {
					commentsSummary.focus();
					return;
				}
				if (!document.hasFocus()) {
					return;
				}
				replacement.locate.focus({ preventScroll: true });
				// The replacement watch is posted after Locate and measures the resulting inner view.
				if (
					pendingLocate?.nodeId === replacement.nodeId &&
					pendingLocate.position.x === replacement.position.x &&
					pendingLocate.position.y === replacement.position.y &&
					ownsLocate(replacement)
				) {
					marks.locating = replacement.annotationId;
				}
			} else if (focused) {
				const {
					pin: { annotationId },
					group,
					located,
				} = focused;
				if (restoreMarkerFocus(annotationId, group, located)) {
					return;
				}
				const replacement = ready() ? pinById(annotationId) : undefined;
				if (marks.geometry && located && replacement) {
					marks.reveal?.([replacement.locate]);
					return;
				}
				// Keep focus on Comments until the current watch's first valid measurement, without scrolling the marker away.
				const remeasuring = !marks.geometry && Boolean(replacement);
				commentsSummary.focus({ preventScroll: remeasuring });
				if (remeasuring && document.activeElement === commentsSummary) {
					marks.focus = { annotationId, group, located, epoch: focusEpoch() };
				}
			}
		},
	};
}
