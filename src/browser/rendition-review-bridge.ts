import type { FrameBox, FrameEvent, FrameRoute, PickCommand } from "./rendition-messages.ts";
import { adjacentCandidate, frameCommand } from "./rendition-messages.ts";
import { Spotlight } from "./rendition-spotlight.ts";
import { closedDisclosures, paintedHit, RenditionText, visibleText } from "./rendition-text.ts";
import { checkedClip, checkedRectangle, contains, intersect, visiblePoint } from "./review-pin-geometry.ts";
import type { Clip, Rectangle } from "./review-pin-geometry.ts";

interface Point {
	readonly x: number;
	readonly y: number;
}

interface VisibleTarget extends Rectangle {
	readonly id: string;
	readonly visible: Clip;
}

interface ActivePick {
	view: PickCommand;
	pointer: Point | undefined;
	announced: { readonly keyboard: string | undefined; readonly pointer: string | undefined } | undefined;
	outlineFrame: number | undefined;
}

interface Watch {
	readonly id: number;
	readonly keys: ReadonlySet<string>;
}

interface Review {
	placement:
		| { readonly kind: "select-quote" | "compare-quote"; readonly request: number }
		| { readonly kind: "preview-quote"; readonly request: number; shown?: boolean }
		| undefined;
	channel: string | undefined;
	picking: ActivePick | undefined;
	spotlight: Spotlight | undefined;
	selections: { readonly pick: number; readonly first: number; last: number } | undefined;
	watch: Watch | undefined;
	geometryFrame: number | undefined;
}
type ReviewNode = HTMLElement | SVGElement;
const root = document.documentElement;
const viewport = () => `${innerWidth}:${innerHeight}`;
const frameClip = (): Clip => ({ left: 0, top: 0, right: root.clientWidth, bottom: root.clientHeight });
const inputTime = (event: Readonly<Pick<Event, "timeStamp">>) => performance.timeOrigin + event.timeStamp;
function currentClip(picking: Readonly<ActivePick>) {
	return picking.view.viewport === viewport() ? checkedClip(picking.view.clip) : undefined;
}

function targetsById() {
	const targets = new Map<string, ReviewNode>();
	const seen = new Set<string>();
	for (const node of document.querySelectorAll("[data-review-node]")) {
		if (!(node instanceof HTMLElement || node instanceof SVGElement)) {
			continue;
		}
		const id = node.dataset["reviewNode"];
		if (id === undefined) {
			continue;
		}
		if (seen.has(id)) {
			targets.delete(id);
			continue;
		}
		seen.add(id);
		targets.set(id, node);
	}
	return targets;
}

function paddingBox(
	node: Readonly<Pick<Element, "getBoundingClientRect" | "clientLeft" | "clientTop" | "clientHeight" | "clientWidth">>,
): Clip {
	const rect = node.getBoundingClientRect();
	const left = rect.left + node.clientLeft;
	const top = rect.top + node.clientTop;
	return { left, top, right: left + node.clientWidth, bottom: top + node.clientHeight };
}

function outlineVisible({ left, top, right, bottom }: Clip, clip: Clip) {
	// The outline and its shadow extend four pixels beyond the target.
	return (
		intersect(clip, { left: left - 4, top: top - 4, right: left, bottom: bottom + 4 }) ??
		intersect(clip, { left: right, top: top - 4, right: right + 4, bottom: bottom + 4 }) ??
		intersect(clip, { left, top: top - 4, right, bottom: top }) ??
		intersect(clip, { left, top: bottom, right, bottom: bottom + 4 })
	);
}

function clipTarget(id: string, rectangle: Rectangle, outer: Clip | undefined): VisibleTarget | undefined {
	const clip = intersect(rectangle.clip, outer);
	const visible = intersect(rectangle.box, clip);
	return clip && visible ? { id, box: rectangle.box, clip, visible } : undefined;
}
// Native hit testing rounds painted edges to pixels, so the hit can be outside the fractional box.
const relative = (value: number, offset: number, length: number) => Math.max(0, Math.min(1, (value - offset) / length));
function targetPoint(target: VisibleTarget | undefined, horizontal: number, vertical: number): Point | undefined {
	if (!target || !contains(target.clip, horizontal, vertical)) {
		return undefined;
	}
	const { box, visible } = target;
	const position = { x: relative(horizontal, box.left, box.width), y: relative(vertical, box.top, box.height) };
	return visiblePoint(target, visible, position) ? position : undefined;
}

function selectionPoint(target: VisibleTarget | undefined, point: Point | undefined): Point | undefined {
	if (!target) {
		return undefined;
	}
	if (point) {
		return targetPoint(target, point.x, point.y);
	}
	const { left, top, right, bottom } = target.visible;
	return targetPoint(target, (left + right) / 2, (top + bottom) / 2);
}
const scrollable = (overflow: string) => overflow !== "visible" && overflow !== "clip";

function listen(route: FrameRoute) {
	const shellOrigin = location.origin;
	const text = new RenditionText();
	const targets = targetsById();
	const review: Review = {
		placement: undefined,
		channel: undefined,
		picking: undefined,
		spotlight: undefined,
		selections: undefined,
		watch: undefined,
		geometryFrame: undefined,
	};
	// Scrolling back to Use passage can suspend animation frames in the offscreen preview.
	document.addEventListener("selectionchange", () => {
		const { picking, spotlight, placement } = review;
		if (picking || spotlight) {
			return;
		}
		if (placement?.kind === "select-quote") {
			emit({ kind: "quote-selection", request: placement.request, quote: text.selection() });
		}
		if (!placement) {
			parent.postMessage({ ...route, kind: "selection", quote: text.selection() }, shellOrigin);
		}
	});
	document.addEventListener("pointerdown", () => {
		if (!review.placement) {
			text.clear();
		}
	});
	let selectionSerial = 0;
	const pickTabStops = new Map<string, { readonly attribute: string | null; readonly index: number }>();
	function emit(message: FrameEvent) {
		if (review.channel !== undefined) {
			parent.postMessage({ ...message, ...route, channel: review.channel }, shellOrigin);
		}
	}

	function targetBox(id: string): DOMRect | undefined {
		const node = targets.get(id);
		if (
			!node ||
			!node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
			closedDisclosures(node).next().done !== true
		) {
			return undefined;
		}
		const box = node.getBoundingClientRect();
		return box.width > 0 && box.height > 0 ? box : undefined;
	}
	type ClipTarget =
		| { readonly kind: "element"; readonly id: string }
		| { readonly kind: "quote"; readonly node: () => Node };
	function* clippingAncestors(target: ClipTarget) {
		const node = target.kind === "quote" ? target.node() : targets.get(target.id);
		for (let ancestor = node?.parentElement; ancestor && ancestor !== root; ancestor = ancestor.parentElement) {
			const { overflowX, overflowY } = getComputedStyle(ancestor);
			if (overflowX !== "visible" || overflowY !== "visible") {
				yield { ancestor, overflowX, overflowY };
			}
		}
	}

	function clipFor(target: ClipTarget): Clip {
		let { left, top, right, bottom } = frameClip();
		for (const { ancestor, overflowX, overflowY } of clippingAncestors(target)) {
			const clip = paddingBox(ancestor);
			if (overflowX !== "visible") {
				left = Math.max(left, clip.left);
				right = Math.min(right, clip.right);
			}
			if (overflowY !== "visible") {
				top = Math.max(top, clip.top);
				bottom = Math.min(bottom, clip.bottom);
			}
		}
		return { left, top, right, bottom };
	}

	function measure(id: string): Rectangle | undefined {
		const box = targetBox(id);
		if (!box) {
			return undefined;
		}
		const { left, top, right, bottom } = clipFor({ kind: "element", id });
		const rectangle = checkedRectangle([box.left, box.top, box.width, box.height, left, top, right, bottom]);
		return rectangle && intersect(rectangle.box, rectangle.clip) ? rectangle : undefined;
	}

	function targetAt(value: unknown): string | undefined {
		if (!(value instanceof Element)) {
			return undefined;
		}
		const node = value.closest("[data-review-node]");
		const id = node instanceof HTMLElement || node instanceof SVGElement ? node.dataset["reviewNode"] : undefined;
		return typeof id === "string" && targets.get(id) === node ? id : undefined;
	}

	function createOutline(mode: "keyboard" | "pointer") {
		const attribute = mode === "keyboard" ? "data-review-outline" : "data-review-hover";
		const interior = document.createElement("div");
		interior.dataset["reviewInterior"] = mode;
		interior.setAttribute("aria-hidden", "true");
		const state: { outlined: ReviewNode | undefined } = { outlined: undefined };
		return (target?: VisibleTarget) => {
			const node = target ? targets.get(target.id) : undefined;
			if (state.outlined !== node) {
				state.outlined?.removeAttribute(attribute);
				state.outlined = node;
				node?.setAttribute(attribute, "");
			}
			if (!target || outlineVisible(target.box, target.clip)) {
				interior.remove();
				return;
			}
			const { left, top, right, bottom } = target.visible;
			interior.style.left = `${left}px`;
			interior.style.top = `${top}px`;
			interior.style.width = `${right - left}px`;
			interior.style.height = `${bottom - top}px`;
			if (!interior.isConnected) {
				document.body.append(interior);
			}
		};
	}
	const pointerOutline = createOutline("pointer");
	const keyboardOutline = createOutline("keyboard");
	function keyboardPoint(id: string, visible: Clip): Point | undefined {
		const node = targets.get(id);
		if (!node) {
			return undefined;
		}
		const { left, top, right, bottom } = visible;
		const centre = { x: (left + right) / 2, y: (top + bottom) / 2 };
		const hit = paintedHit(centre.x, centre.y);
		if (!hit) {
			return undefined;
		}
		if (node.contains(hit)) {
			return centre;
		}
		const cover = hit.getBoundingClientRect();
		const gaps = [
			{ left, top, right: cover.left, bottom },
			{ left: cover.right, top, right, bottom },
			{ left, top, right, bottom: cover.top },
			{ left, top: cover.bottom, right, bottom },
		];
		for (const gap of gaps) {
			const area = intersect(visible, gap);
			if (!area) {
				continue;
			}
			const point = { x: (area.left + area.right) / 2, y: (area.top + area.bottom) / 2 };
			const candidate = paintedHit(point.x, point.y);
			if (candidate && node.contains(candidate)) {
				return point;
			}
		}
		return undefined;
	}

	function visibleTarget(id: string | undefined, outer: Clip | undefined, point?: Point): VisibleTarget | undefined {
		if (id === undefined) {
			return undefined;
		}
		const rectangle = measure(id);
		const target = rectangle && clipTarget(id, rectangle, outer);
		if (target && !point && !keyboardPoint(id, target.visible)) {
			return undefined;
		}
		return target;
	}

	function pointerTarget(horizontal: number, vertical: number, clip: Clip | undefined): VisibleTarget | undefined {
		if (!contains(clip, horizontal, vertical)) {
			return undefined;
		}
		const id = targetAt(document.elementFromPoint(horizontal, vertical));
		if (id === undefined) {
			return undefined;
		}
		// A move before the frame reports its new origin can project onto a different target.
		const hovered = document.querySelectorAll(":hover");
		if (targetAt(hovered.item(hovered.length - 1)) !== id) {
			return undefined;
		}
		const target = visibleTarget(id, clip, { x: horizontal, y: vertical });
		return targetPoint(target, horizontal, vertical) ? target : undefined;
	}

	function restoreTabStop(id: string, attribute: string | null) {
		const node = targets.get(id);
		if (attribute === null) {
			node?.removeAttribute("tabindex");
		} else {
			node?.setAttribute("tabindex", attribute);
		}
	}

	function updateTabStops() {
		const laidOut: string[] = [];
		for (const [id, node] of targets) {
			const box = targetBox(id);
			const visible = box && intersect(box, clipFor({ kind: "element", id }));
			const available = box !== undefined && (!visible || keyboardPoint(id, visible) !== undefined);
			if (box) {
				laidOut.push(id);
			}
			const original = pickTabStops.get(id) ?? { attribute: node.getAttribute("tabindex"), index: node.tabIndex };
			const enable = available && original.attribute === null && original.index < 0;
			const disable = !available && original.index >= 0;
			if (enable || disable) {
				const index = enable ? 0 : -1;
				pickTabStops.set(id, original);
				if (node.tabIndex !== index) {
					node.tabIndex = index;
				}
			} else if (pickTabStops.delete(id)) {
				restoreTabStop(id, original.attribute);
			}
		}
		return laidOut;
	}

	function stop() {
		if (review.picking?.outlineFrame !== undefined) {
			cancelAnimationFrame(review.picking.outlineFrame);
		}
		review.picking = undefined;
		pointerOutline();
		keyboardOutline();
		for (const [id, original] of pickTabStops) {
			restoreTabStop(id, original.attribute);
		}
		pickTabStops.clear();
	}

	function renderOutline() {
		const { picking } = review;
		if (!picking) {
			return;
		}
		const clip = currentClip(picking);
		const keyboard = document.hasFocus() ? visibleTarget(targetAt(document.activeElement), clip) : undefined;
		const {
			pointer,
			view: { origin },
			announced,
		} = picking;
		const pointed = pointer && pointerTarget(pointer.x - origin[0], pointer.y - origin[1], clip);
		pointerOutline(pointed?.id === keyboard?.id ? undefined : pointed);
		keyboardOutline(keyboard);
		if (!announced || announced.keyboard !== keyboard?.id || announced.pointer !== pointed?.id) {
			picking.announced = { keyboard: keyboard?.id, pointer: pointed?.id };
			emit({ kind: "highlight", pick: picking.view.pick, ...picking.announced });
		}
	}

	function refreshOutline() {
		const { picking } = review;
		if (!picking || picking.outlineFrame !== undefined) {
			return;
		}
		picking.outlineFrame = requestAnimationFrame(() => {
			picking.outlineFrame = undefined;
			renderOutline();
		});
	}

	function select(target: unknown, inputAt: number, point?: Point) {
		const { picking, selections } = review;
		if (!picking || !document.hasFocus()) {
			return;
		}
		const inner = visibleTarget(targetAt(target), frameClip(), point);
		if (!inner || !selectionPoint(inner, point)) {
			return;
		}
		const {
			view: { pick, revision },
		} = picking;
		const nodeId = inner.id;
		const clipped = clipTarget(nodeId, inner, currentClip(picking));
		const selected = point ?? (clipped && keyboardPoint(nodeId, clipped.visible));
		const position = selected && selectionPoint(clipped, selected);
		if (!position) {
			emit({ kind: "pick-geometry-unavailable", pick, nodeId, inputAt, revision });
			return;
		}
		const interaction = ++selectionSerial;
		// The shell can confirm an earlier input after the frame has sent later selections during the same focus visit.
		if (selections?.pick === pick) {
			selections.last = interaction;
		} else {
			review.selections = { pick, first: interaction, last: interaction };
		}
		emit({ kind: "select", pick, interaction, inputAt, revision, nodeId, ...position });
	}
	addEventListener(
		"pointermove",
		(event) => {
			const { picking } = review;
			if (!picking || !event.isTrusted || event.pointerType === "touch") {
				return;
			}
			const { origin } = picking.view;
			// Keep shell coordinates because the frame can move under a stationary pointer.
			picking.pointer = { x: event.clientX + origin[0], y: event.clientY + origin[1] };
			refreshOutline();
		},
		true,
	);
	root.addEventListener("pointerleave", () => {
		if (review.picking) {
			review.picking.pointer = undefined;
		}
		refreshOutline();
	});
	addEventListener("focus", renderOutline, true);
	addEventListener("blur", refreshOutline, true);
	addEventListener("blur", (event) => {
		if (!event.isTrusted || document.hasFocus()) {
			return;
		}
		review.selections = undefined;
		emit({ kind: "focus-lost", departedAt: Math.ceil(performance.timeOrigin + performance.now()) });
	});
	document.addEventListener("visibilitychange", (event) => {
		if (event.isTrusted && document.hidden) {
			review.selections = undefined;
		}
	});
	addEventListener(
		"click",
		(event) => {
			if (!event.isTrusted) {
				return;
			}
			const { spotlight } = review;
			if (spotlight) {
				const nodeId = spotlight.candidate(event.composedPath());
				if (nodeId !== undefined && measure(nodeId)) {
					event.preventDefault();
					event.stopImmediatePropagation();
					emit({ kind: "candidate", request: spotlight.view.request, nodeId });
				}
				return;
			}
			if (!review.picking) {
				return;
			}
			event.preventDefault();
			event.stopImmediatePropagation();
			if (event.detail > 0) {
				select(document.elementFromPoint(event.clientX, event.clientY), inputTime(event), {
					x: event.clientX,
					y: event.clientY,
				});
				return;
			}
			select(event.target, inputTime(event));
		},
		true,
	);
	addEventListener(
		"keydown",
		(event) => {
			if (!event.isTrusted) {
				return;
			}
			const { key } = event;
			if (
				review.placement &&
				!event.altKey &&
				!event.metaKey &&
				!event.ctrlKey &&
				(key === "Escape" ||
					(review.placement.kind !== "select-quote" && (key === "ArrowRight" || key === "ArrowLeft")))
			) {
				event.preventDefault();
				event.stopImmediatePropagation();
				emit({ kind: "quote-key", request: review.placement.request, key });
				return;
			}
			if (
				review.spotlight &&
				!event.altKey &&
				!event.metaKey &&
				!event.ctrlKey &&
				(event.key === "ArrowRight" || event.key === "ArrowLeft")
			) {
				event.preventDefault();
				event.stopImmediatePropagation();
				const { view } = review.spotlight;
				const nodeId = adjacentCandidate(view, event.key === "ArrowRight" ? 1 : -1);
				if (nodeId !== undefined) {
					emit({ kind: "candidate", request: view.request, nodeId });
				}
				return;
			}
			if (review.spotlight && event.key === "Escape" && !event.repeat) {
				event.preventDefault();
				event.stopImmediatePropagation();
				emit({ kind: "cancel-spotlight", request: review.spotlight.view.request });
				clearSpotlight();
				return;
			}
			if (!review.picking) {
				return;
			}
			if (event.key === "Tab") {
				updateTabStops();
			}
			if (!["Escape", "Enter", " "].includes(event.key)) {
				return;
			}
			event.preventDefault();
			event.stopImmediatePropagation();
			if (event.repeat) {
				return;
			}
			if (event.key === "Escape") {
				emit({ kind: "cancel", pick: review.picking.view.pick, inputAt: Math.floor(inputTime(event)) });
				stop();
			} else if (event.key === "Enter") {
				select(event.target, inputTime(event));
			}
		},
		true,
	);
	function measureGeometry() {
		const { watch } = review;
		if (!watch) {
			return;
		}
		const boxes: FrameBox[] = [];
		for (const id of watch.keys) {
			const rectangle = measure(id);
			if (!rectangle) {
				continue;
			}
			const { box, clip } = rectangle;
			boxes.push([id, box.left, box.top, box.width, box.height, clip.left, clip.top, clip.right, clip.bottom]);
		}
		emit({ kind: "geometry", watch: watch.id, viewport: viewport(), boxes });
	}

	function renderSpotlight(confirmation?: number) {
		const { spotlight } = review;
		if (!spotlight) {
			return;
		}
		const point = spotlight.render(measure, frameClip());
		const measurement = { request: spotlight.view.request, viewport: viewport(), point };
		if (confirmation !== undefined) {
			emit({ kind: "confirm-spotlight-ack", confirmation, ...measurement });
			return;
		}
		emit({ kind: "spotlight-visibility", ...measurement });
	}

	function quoteVisible(): boolean {
		const range = text.preview;
		if (!range) {
			return false;
		}
		const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
		walker.currentNode = range.startContainer;
		const fragment = new Range();
		const target: ClipTarget = { kind: "quote", node: () => fragment.startContainer };
		for (let node: Node | null = walker.currentNode; node instanceof Text; node = walker.nextNode()) {
			const start = node === range.startContainer ? range.startOffset : 0;
			const end = node === range.endContainer ? range.endOffset : node.length;
			if (start < end && visibleText(node)) {
				fragment.setStart(node, start);
				fragment.setEnd(node, end);
				const clip = clipFor(target);
				if ([...fragment.getClientRects()].some((rect) => intersect(rect, clip) !== undefined)) {
					return true;
				}
			}
			if (node === range.endContainer) {
				break;
			}
		}
		return false;
	}

	function updateQuoteVisibility(confirmation?: number) {
		const { placement } = review;
		if (placement?.kind !== "preview-quote") {
			return;
		}
		const shown = quoteVisible();
		if (placement.shown !== shown) {
			placement.shown = shown;
			emit({ kind: "quote-preview", request: placement.request, shown });
		}
		if (confirmation !== undefined) {
			emit({ kind: "confirm-quote-ack", request: placement.request, confirmation, shown });
		}
	}

	function refreshPicker() {
		refreshOutline();
		if ((!review.watch && !review.spotlight && !text.preview) || review.geometryFrame !== undefined) {
			return;
		}
		review.geometryFrame = requestAnimationFrame(() => {
			review.geometryFrame = undefined;
			measureGeometry();
			renderSpotlight();
			updateQuoteVisibility();
		});
	}
	const resize = new ResizeObserver(refreshPicker);
	addEventListener("resize", refreshPicker);
	addEventListener("scroll", refreshPicker, true);
	addEventListener(
		"toggle",
		() => {
			if (review.picking) {
				updateTabStops();
			}
			refreshPicker();
		},
		true,
	);
	let observedGeometry = new Set<Element>();
	function observeTargets() {
		const { watch, spotlight } = review;
		const observed = new Set<Element>(watch || spotlight ? [document.body] : []);
		for (const id of [...(watch?.keys ?? []), ...(spotlight?.view.keys ?? [])]) {
			const node = targets.get(id);
			if (!node) {
				continue;
			}
			observed.add(node);
			for (const { ancestor } of clippingAncestors({ kind: "element", id })) {
				observed.add(ancestor);
			}
		}
		for (const node of observedGeometry) {
			if (!observed.has(node)) {
				resize.unobserve(node);
			}
		}
		for (const node of observed) {
			if (!observedGeometry.has(node)) {
				resize.observe(node);
			}
		}
		observedGeometry = observed;
	}

	function clearSpotlight() {
		if (review.spotlight) {
			review.spotlight.remove();
			review.spotlight = undefined;
			observeTargets();
		}
	}

	function resetWatch(next?: Watch) {
		review.watch = next;
		observeTargets();
		// A replacement watch can complete Locate before an offscreen frame receives an animation frame.
		measureGeometry();
	}

	function locate(id: string, point: Point) {
		const node = targets.get(id);
		if (!node) {
			return;
		}
		for (const ancestor of closedDisclosures(node)) {
			ancestor.open = true;
		}
		if (!targetBox(id)) {
			return;
		}
		const pointOffset = ({ left, top, right, bottom }: Clip) => {
			const rect = node.getBoundingClientRect();
			return {
				left: rect.left + rect.width * point.x - (left + right) / 2,
				top: rect.top + rect.height * point.y - (top + bottom) / 2,
			};
		};
		for (const { ancestor, overflowX, overflowY } of clippingAncestors({ kind: "element", id })) {
			const { left, top } = pointOffset(paddingBox(ancestor));
			ancestor.scrollBy({
				left: scrollable(overflowX) ? left : 0,
				top: scrollable(overflowY) ? top : 0,
				behavior: "instant",
			});
		}
		globalThis.scrollBy({ ...pointOffset(frameClip()), behavior: "instant" });
	}

	function acknowledge(data: PickCommand) {
		emit({ kind: "pick-viewport-ack", pick: data.pick, revision: data.revision });
		refreshOutline();
	}

	function begin(data: PickCommand) {
		clearSpotlight();
		stop();
		review.selections = undefined;
		const laidOut = updateTabStops();
		if (laidOut.length === 0) {
			stop();
			const collapsed = [...targets.values()].some((node) => closedDisclosures(node).next().done !== true);
			emit({ kind: "unavailable", pick: data.pick, reason: collapsed ? "collapsed" : "no-boxes" });
			return;
		}
		review.picking = {
			view: data,
			pointer: undefined,
			announced: undefined,
			outlineFrame: undefined,
		};
		acknowledge(data);
		if (!document.hasFocus()) {
			return;
		}
		const clip = currentClip(review.picking);
		for (const id of laidOut) {
			const node = targets.get(id);
			if (!node || !visibleTarget(id, clip)) {
				continue;
			}
			node.focus({ preventScroll: true });
			if (document.activeElement === node) {
				break;
			}
		}
	}
	// The departing document must still own the WindowProxy when it reports its departure.
	addEventListener("beforeunload", (event) => {
		if (event.isTrusted) {
			emit({ kind: "departed" });
		}
	});
	addEventListener("message", (event) => {
		if (event.source !== parent || event.origin !== shellOrigin) {
			return;
		}
		const data = frameCommand(event.data, route);
		if (!data || (data.kind !== "connect" && data.channel !== review.channel)) {
			return;
		}
		const { picking, watch, selections } = review;
		switch (data.kind) {
			case "connect":
			case "disconnect": {
				review.placement = undefined;
				text.clear();
				clearSpotlight();
				stop();
				review.selections = undefined;
				resetWatch();
				review.channel = data.kind === "connect" ? data.channel : undefined;
				if (data.kind === "connect") {
					emit({ kind: "ready" });
				}
				return;
			}
			case "stop": {
				stop();
				return;
			}
			case "confirm-focus": {
				const { request, pick, interaction } = data;
				const owned =
					selections?.pick === pick &&
					interaction >= selections.first &&
					interaction <= selections.last &&
					document.hasFocus();
				emit({ kind: "confirm-focus-ack", request, pick, interaction, owned });
				return;
			}
			case "confirm-quote": {
				if (review.placement?.request === data.request) {
					updateQuoteVisibility(data.confirmation);
				}
				return;
			}
			case "clear-quote": {
				review.placement = undefined;
				text.clear();
				return;
			}
			case "compare-quote":
			case "select-quote":
			case "preview-quote": {
				if (picking || review.spotlight) {
					return;
				}
				const { kind, request } = data;
				review.placement = { kind, request };
				document.getSelection()?.removeAllRanges();
				if (data.kind === "preview-quote") {
					text.reveal(data, true);
					updateQuoteVisibility();
					return;
				}
				text.clear();
				return;
			}
			case "locate-quote": {
				if (!picking && !review.spotlight && !text.reveal(data)) {
					emit({ kind: "quote-unavailable" });
				}
				return;
			}
			case "pick": {
				text.clear();
				begin(data);
				return;
			}
			case "pick-viewport": {
				if (picking && picking.view.pick === data.pick && data.revision > picking.view.revision) {
					picking.view = data;
					acknowledge(data);
				}
				return;
			}
			case "spotlight": {
				text.clear();
				if (!data.keys.every((key) => targets.has(key))) {
					return;
				}
				stop();
				review.selections = undefined;
				review.spotlight?.remove();
				review.spotlight = new Spotlight(data, targets);
				locate(data.current, data);
				observeTargets();
				renderSpotlight();
				return;
			}
			case "confirm-spotlight": {
				if (review.spotlight?.view.request === data.request) {
					renderSpotlight(data.confirmation);
				}
				return;
			}
			case "clear-spotlight": {
				clearSpotlight();
				return;
			}
			case "watch": {
				if (data.keys.every((id) => targets.has(id))) {
					resetWatch({ id: data.watch, keys: new Set(data.keys) });
				}
				return;
			}
			case "locate": {
				text.clear();
				if (!watch || !watch.keys.has(data.nodeId) || data.watch <= watch.id) {
					return;
				}
				review.watch = { id: data.watch, keys: watch.keys };
				if (document.visibilityState === "visible") {
					locate(data.nodeId, data);
				}
				// An offscreen iframe may receive no animation frame until the shell reveals the point.
				measureGeometry();
			}
		}
	});
}

function listenForSections(version: string) {
	addEventListener("message", (event) => {
		const [reply] = event.ports;
		if (
			event.source !== parent ||
			event.origin !== location.origin ||
			event.data !== `export-sections:${version}` ||
			!reply
		) {
			return;
		}
		const sections = document.querySelectorAll<HTMLDetailsElement>("body > article details:not(meter details)");
		reply.postMessage(Array.from(sections, (section) => (section.open ? "1" : "0")).join(""), []);
	});
}

if (!Object.is(parent, globalThis) && document.currentScript) {
	const { navigation, version } = document.currentScript.dataset;
	if (version !== undefined) {
		listenForSections(version);
		if (navigation !== undefined) {
			listen({ navigation, version });
		}
	}
}
