import { createHash } from "node:crypto";

import { reviewPinGeometry } from "./review-pin-geometry.ts";

// Fixed bytes are admitted by hash; the opaque frame only receives presentation commands.
export const renditionReviewBridge = String.raw`(() => {
	if (parent === window) return;
	const { navigation, version } = document.currentScript.dataset;
	const shellOrigin = location.origin;
	const targets = new Map();
	for (const node of document.querySelectorAll('[data-review-node]')) {
		const id = node.dataset.reviewNode;
		targets.set(id, targets.has(id) ? undefined : node);
	}
	for (const [id, node] of targets) {
		if (!node) targets.delete(id);
	}
	${reviewPinGeometry}
	let channel;
	let pick;
	let pickViewport;
	let focusVisit = 0;
	let selectionSerial = 0;
	let selectionRange;
	let watch;
	let geometryFrame;
	let outlineFrame;
	let pointer;
	let announcedKeyboard;
	let announcedPointer;
	const pickTabStops = new Map();
	const key = (text) => typeof text === 'string' && /^[a-f0-9]{64}$/.test(text);
	const emit = (kind, fields) => parent.postMessage({ kind, navigation, version, channel, ...fields }, shellOrigin);
	const fraction = (n) => Number.isFinite(n) && n >= 0 && n <= 1;
	const root = document.documentElement;
	const viewport = () => innerWidth + ':' + innerHeight;
	const frameClip = () => ({ left: 0, top: 0, right: root.clientWidth, bottom: root.clientHeight });
	const currentPickViewport = () => pickViewport?.clip && pickViewport.key === viewport() ? pickViewport : undefined;
	function* closedDisclosures(node) {
		for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
			if (ancestor.tagName === 'DETAILS' && !ancestor.open &&
				!ancestor.querySelector(':scope > summary')?.contains(node)) yield ancestor;
		}
	}
	function targetBox(node) {
		if (!node?.checkVisibility({ visibilityProperty: true }) || !closedDisclosures(node).next().done) return;
		const box = node.getBoundingClientRect();
		if (box.width > 0 && box.height > 0) return box;
	}
	function* clippingAncestors(node) {
		for (let ancestor = node.parentElement; ancestor && ancestor !== root; ancestor = ancestor.parentElement) {
			const { overflowX, overflowY } = getComputedStyle(ancestor);
			if (overflowX !== 'visible' || overflowY !== 'visible') yield { ancestor, overflowX, overflowY };
		}
	}
	function paddingBox(node) {
		const rect = node.getBoundingClientRect();
		const left = rect.left + node.clientLeft;
		const top = rect.top + node.clientTop;
		return { left, top, right: left + node.clientWidth, bottom: top + node.clientHeight };
	}
	function clipFor(node) {
		let { left, top, right, bottom } = frameClip();
		for (const { ancestor, overflowX, overflowY } of clippingAncestors(node)) {
			const clip = paddingBox(ancestor);
			if (overflowX !== 'visible') {
				left = Math.max(left, clip.left);
				right = Math.min(right, clip.right);
			}
			if (overflowY !== 'visible') {
				top = Math.max(top, clip.top);
				bottom = Math.min(bottom, clip.bottom);
			}
		}
		return [left, top, right, bottom];
	}
	function measure(node) {
		const box = targetBox(node);
		if (!box) return;
		const values = [box.left, box.top, box.width, box.height, ...clipFor(node)];
		const rectangle = checkedRectangle(values);
		if (rectangle && intersect(rectangle.box, rectangle.clip)) return { values, ...rectangle };
	}
	function outlineVisible({ left, top, right, bottom }, clip) {
		// The review outline and shadow extend four pixels beyond the target box.
		const crosses = (left, top, right, bottom) => intersect(clip, { left, top, right, bottom });
		return crosses(left - 4, top - 4, left, bottom + 4) || crosses(right, top - 4, right + 4, bottom + 4) ||
			crosses(left, top - 4, right, top) || crosses(left, bottom, right, bottom + 4);
	}
	function targetAt(node) {
		const target = node instanceof Element ? node.closest('[data-review-node]') : null;
		return target && targets.get(target.dataset.reviewNode) === target ? target : null;
	}
	function createOutline(mode) {
		const attribute = mode === 'keyboard' ? 'data-review-outline' : 'data-review-hover';
		const interior = document.createElement('div');
		interior.setAttribute('data-review-interior', mode);
		interior.setAttribute('aria-hidden', 'true');
		let outlined;
		return (target) => {
			const node = target?.node;
			if (outlined !== node) {
				outlined?.removeAttribute(attribute);
				outlined = node;
				node?.setAttribute(attribute, '');
			}
			if (!target || outlineVisible(target.box, target.clip)) {
				interior.remove();
				return;
			}
			const { left, top, right, bottom } = target.visible;
			interior.style.left = left + 'px';
			interior.style.top = top + 'px';
			interior.style.width = (right - left) + 'px';
			interior.style.height = (bottom - top) + 'px';
			if (!interior.isConnected) document.body.append(interior);
		};
	}
	const pointerOutline = createOutline('pointer');
	const keyboardOutline = createOutline('keyboard');
	function clipTarget(node, rectangle, outer) {
		const clip = intersect(rectangle.clip, outer);
		const visible = intersect(rectangle.box, clip);
		if (visible) return { node, box: rectangle.box, clip, visible };
	}
	function visibleTarget(node, outer) {
		const rectangle = measure(node);
		if (rectangle) return clipTarget(node, rectangle, outer);
	}
	function targetPoint(target, x, y) {
		if (!contains(target?.clip, x, y)) return;
		const { box, visible } = target;
		// A native hit on a painted edge can sit just outside the fractional box.
		const relative = (value, offset, length) => Math.max(0, Math.min(1, (value - offset) / length));
		const position = { x: relative(x, box.left, box.width), y: relative(y, box.top, box.height) };
		if (visiblePoint(target, visible, position)) return position;
	}
	function pointerTarget(x, y, clip) {
		if (!contains(clip, x, y)) return;
		const node = targetAt(document.elementFromPoint(x, y));
		if (!node) return;
		// A move received before the frame's new origin can project onto a different target.
		const hovered = document.querySelectorAll(':hover');
		if (targetAt(hovered[hovered.length - 1]) !== node) return;
		const target = visibleTarget(node, clip);
		if (targetPoint(target, x, y)) return target;
	}
	function restoreTabStop(node, attribute) {
		if (attribute === null) node.removeAttribute('tabindex');
		else node.setAttribute('tabindex', attribute);
	}
	function updateTabStops() {
		const laidOut = [];
		for (const node of targets.values()) {
			const box = targetBox(node);
			if (box) laidOut.push(node);
			const original = pickTabStops.get(node) ?? { attribute: node.getAttribute('tabindex'), index: node.tabIndex };
			const index = box && original.attribute === null && original.index < 0 ? 0 : !box && original.index >= 0 ? -1 : undefined;
			if (index !== undefined) {
				pickTabStops.set(node, original);
				if (node.tabIndex !== index) node.tabIndex = index;
			} else if (pickTabStops.delete(node)) restoreTabStop(node, original.attribute);
		}
		return laidOut;
	}
	function stop() {
		pick = pickViewport = undefined;
		cancelAnimationFrame(outlineFrame);
		outlineFrame = pointer = announcedKeyboard = announcedPointer = undefined;
		pointerOutline();
		keyboardOutline();
		for (const [node, original] of pickTabStops) restoreTabStop(node, original.attribute);
		pickTabStops.clear();
	}
	function renderOutline() {
		if (!pick) return;
		const clip = currentPickViewport()?.clip;
		const keyboard = document.hasFocus() ? visibleTarget(targetAt(document.activeElement), clip) : undefined;
		const origin = pickViewport?.origin;
		const pointed = pointer && origin && pointerTarget(pointer.x - origin[0], pointer.y - origin[1], clip);
		const keyboardId = keyboard?.node.dataset.reviewNode ?? null;
		const pointerId = pointed?.node.dataset.reviewNode ?? null;
		pointerOutline(pointerId === keyboardId ? undefined : pointed);
		keyboardOutline(keyboard);
		if (announcedKeyboard !== keyboardId || announcedPointer !== pointerId) {
			announcedKeyboard = keyboardId;
			announcedPointer = pointerId;
			emit('highlight', { pick, keyboard: keyboardId, pointer: pointerId });
		}
	}
	function refreshOutline() {
		if (!pick || outlineFrame !== undefined) return;
		outlineFrame = requestAnimationFrame(() => {
			outlineFrame = undefined;
			renderOutline();
		});
	}
	function refreshPicker() {
		refreshOutline();
		geometry();
	}
	const inputTime = (event) => performance.timeOrigin + event.timeStamp;
	function selectionPoint(target, event, pointed) {
		if (!target) return;
		if (pointed) return targetPoint(target, event.clientX, event.clientY);
		const { left, top, right, bottom } = target.visible;
		return targetPoint(target, (left + right) / 2, (top + bottom) / 2);
	}
	function select(event, pointed = false) {
		if (!document.hasFocus()) return;
		const node = targetAt(pointed ? document.elementFromPoint(event.clientX, event.clientY) : event.target);
		const inner = visibleTarget(node, frameClip());
		if (!selectionPoint(inner, event, pointed)) return;
		const current = currentPickViewport();
		const nodeId = node.dataset.reviewNode;
		const inputAt = inputTime(event);
		const position = current && selectionPoint(clipTarget(node, inner, current.clip), event, pointed);
		if (!position) {
			emit('pick-geometry-unavailable', {
				pick, nodeId, inputAt, revision: pickViewport?.revision ?? null,
			});
			return;
		}
		const interaction = ++selectionSerial;
		// The shell can validate an earlier selection after the frame has emitted later inputs in this visit.
		if (selectionRange?.pick === pick && selectionRange.focusVisit === focusVisit) selectionRange.last = interaction;
		else selectionRange = { pick, focusVisit, first: interaction, last: interaction };
		emit('select', { pick, interaction, inputAt, revision: current.revision, nodeId, ...position });
	}
	addEventListener('pointermove', (event) => {
		const origin = pickViewport?.origin;
		if (!pick || !origin || !event.isTrusted || event.pointerType === 'touch') return;
		// Keep the pointer in shell coordinates so frame translation does not invalidate a stationary hit.
		pointer = { x: event.clientX + origin[0], y: event.clientY + origin[1] };
		refreshOutline();
	}, true);
	root.addEventListener('pointerleave', () => { pointer = undefined; refreshOutline(); });
	function retireFocusVisit() {
		focusVisit++;
		selectionRange = undefined;
	}
	addEventListener('focus', renderOutline, true);
	addEventListener('blur', refreshOutline, true);
	addEventListener('blur', (event) => {
		if (!event.isTrusted || document.hasFocus()) return;
		retireFocusVisit();
		if (channel) emit('focus-lost', { departedAt: Math.ceil(performance.timeOrigin + performance.now()) });
	});
	document.addEventListener('visibilitychange', (event) => { if (event.isTrusted && document.hidden) retireFocusVisit(); });
	addEventListener('click', (event) => {
		if (!pick || !event.isTrusted) return;
		event.preventDefault();
		event.stopImmediatePropagation();
		select(event, event.detail > 0);
	}, true);
	addEventListener('keydown', (event) => {
		if (!pick || !event.isTrusted) return;
		if (event.key === 'Tab') updateTabStops();
		if (!['Escape', 'Enter', ' '].includes(event.key)) return;
		event.preventDefault();
		event.stopImmediatePropagation();
		if (event.repeat) return;
		if (event.key === 'Escape') {
			emit('cancel', { pick, inputAt: Math.floor(inputTime(event)) });
			stop();
		} else if (event.key === 'Enter') {
			select(event);
		}
	}, true);
	function measureGeometry() {
		if (!watch) return;
		const boxes = [];
		for (const id of watch.keys) {
			const rectangle = measure(targets.get(id));
			if (rectangle) boxes.push([id, ...rectangle.values]);
		}
		emit('geometry', { watch: watch.id, viewport: viewport(), boxes });
	}
	function geometry() {
		if (!watch || geometryFrame !== undefined) return;
		geometryFrame = requestAnimationFrame(() => {
			geometryFrame = undefined;
			measureGeometry();
		});
	}
	const resize = new ResizeObserver(refreshPicker);
	addEventListener('resize', refreshPicker);
	addEventListener('scroll', refreshPicker, true);
	addEventListener('toggle', () => {
		if (pick) updateTabStops();
		refreshPicker();
	}, true);
	let observedGeometry = new Set();
	function observeGeometry() {
		const nodes = [...(watch?.keys ?? [])].map((id) => targets.get(id));
		const observed = new Set(watch ? [document.body] : []);
		for (const node of nodes) {
			observed.add(node);
			for (const { ancestor } of clippingAncestors(node)) observed.add(ancestor);
		}
		for (const node of observedGeometry) if (!observed.has(node)) resize.unobserve(node);
		for (const node of observed) if (!observedGeometry.has(node)) resize.observe(node);
		observedGeometry = observed;
	}
	function resetWatch(next) {
		watch = next;
		observeGeometry();
		// A replacement watch can complete a Locate before an offscreen frame gets an animation frame.
		measureGeometry();
	}
	function locate(node, x, y) {
		for (const ancestor of closedDisclosures(node)) ancestor.open = true;
		if (!targetBox(node)) return;
		const pointOffset = ({ left, top, right, bottom }) => {
			const rect = node.getBoundingClientRect();
			return [rect.left + rect.width * x - (left + right) / 2, rect.top + rect.height * y - (top + bottom) / 2];
		};
		const scrollable = (overflow) => overflow !== 'visible' && overflow !== 'clip';
		for (const { ancestor, overflowX, overflowY } of clippingAncestors(node)) {
			const [dx, dy] = pointOffset(paddingBox(ancestor));
			ancestor.scrollBy({ left: scrollable(overflowX) ? dx : 0, top: scrollable(overflowY) ? dy : 0, behavior: 'instant' });
		}
		const [left, top] = pointOffset(frameClip());
		window.scrollBy({ left, top, behavior: 'instant' });
	}
	function updatePickViewport(data) {
		const clip = checkedClip(data.clip);
		if (typeof data.viewport !== 'string' || !/^\d{1,8}:\d{1,8}$/.test(data.viewport) || (data.clip !== 'outside' && !clip) ||
			!Array.isArray(data.origin) || data.origin.length !== 2 || !data.origin.every(bounded) ||
			!Number.isSafeInteger(data.revision) || data.revision <= (pickViewport?.revision ?? pick)) return;
		pickViewport = { key: data.viewport, clip, origin: data.origin, revision: data.revision };
		// All earlier selections on this stream precede acknowledgement of the new clip.
		emit('pick-viewport-ack', { pick, revision: data.revision });
		refreshOutline();
	}
	// Report while the departing document still owns the WindowProxy used to authenticate its messages.
	addEventListener('beforeunload', (event) => {
		if (event.isTrusted && channel) emit('departed', {});
	});
	addEventListener('message', (event) => {
		const data = event.data;
		if (event.source !== parent || event.origin !== shellOrigin || !data ||
			data.navigation !== navigation || data.version !== version || !key(data.channel)) return;
		if (data.kind === 'connect') {
			stop();
			selectionRange = undefined;
			resetWatch();
			channel = data.channel;
			emit('ready', {});
			return;
		}
		if (data.channel !== channel) return;
		if (data.kind === 'disconnect') {
			stop();
			selectionRange = undefined;
			resetWatch();
			channel = undefined;
		} else if (data.kind === 'stop') {
			stop();
		} else if (data.kind === 'confirm-focus' && Number.isSafeInteger(data.request) &&
			Number.isSafeInteger(data.pick) && Number.isSafeInteger(data.interaction)) {
			const { request, pick, interaction } = data;
			const owned = selectionRange?.pick === pick && selectionRange.focusVisit === focusVisit &&
				interaction >= selectionRange.first && interaction <= selectionRange.last && document.hasFocus();
			emit('confirm-focus-ack', { request, pick, interaction, owned });
		} else if (data.kind === 'pick' && Number.isSafeInteger(data.pick) && data.pick > 0) {
			stop();
			selectionRange = undefined;
			const laidOut = updateTabStops();
			if (laidOut.length === 0) {
				stop();
				const collapsed = [...targets.values()].some((node) => !closedDisclosures(node).next().done);
				emit('unavailable', { pick: data.pick, reason: collapsed ? 'collapsed' : 'no-boxes' });
				return;
			}
			pick = data.pick;
			updatePickViewport(data);
			if (!document.hasFocus()) return;
			for (const node of laidOut) {
				if (!visibleTarget(node, currentPickViewport()?.clip)) continue;
				node.focus({ preventScroll: true });
				if (document.activeElement === node) break;
			}
		} else if (data.kind === 'pick-viewport' && pick !== undefined && data.pick === pick) {
			updatePickViewport(data);
		} else if (data.kind === 'watch' && Number.isSafeInteger(data.watch) && Array.isArray(data.keys) &&
			data.keys.length <= 10 && data.keys.every((id) => targets.has(id))) {
			resetWatch({ id: data.watch, keys: new Set(data.keys) });
		} else if (data.kind === 'locate' && watch?.keys.has(data.nodeId) && Number.isSafeInteger(data.watch) &&
			data.watch > watch.id && fraction(data.x) && fraction(data.y)) {
			watch.id = data.watch;
			if (document.visibilityState === 'visible') locate(targets.get(data.nodeId), data.x, data.y);
			// An offscreen iframe may not receive an animation frame until the shell reveals the point.
			measureGeometry();
		}
	});
})();`;

export const renditionReviewBridgeHash = createHash("sha256").update(renditionReviewBridge).digest("base64");

export const renditionReviewOutline = `[data-review-outline],[data-review-hover]{outline:2px solid CanvasText!important;outline-offset:2px!important;box-shadow:0 0 0 4px Canvas!important}[data-review-hover]{outline-style:dashed!important}[data-review-interior]{position:fixed;z-index:1;pointer-events:none;box-sizing:border-box;border:2px solid CanvasText;box-shadow:inset 0 0 0 2px Canvas}[data-review-interior=pointer]{border-style:dashed}`;
