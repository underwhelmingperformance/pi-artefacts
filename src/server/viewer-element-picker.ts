import { reviewPinGeometry } from "./review-pin-geometry.ts";

export const viewerElementPickerStylesheet = `#rendition-viewport{position:relative}
main:has(#pick-element[aria-pressed="true"]) #element-picker-status{
	position:fixed;z-index:2;margin:0;overflow:clip;pointer-events:none;
	left:var(--pick-status-left,0px);top:var(--pick-status-top,0px);
	width:var(--pick-status-width,0px);height:var(--pick-status-height,0px)
}
.pick-status-box{
	--pick-status-inline-inset:min(1rem,var(--pick-status-width,0px) / 20);
	--pick-status-block-inset:min(1rem,var(--pick-status-height,0px) / 20);
	position:absolute;display:grid;grid-template-rows:minmax(0,1fr);
	inset:auto var(--pick-status-inline-inset) var(--pick-status-block-inset);
	box-sizing:border-box;max-inline-size:32rem;max-block-size:calc(100% - 2 * var(--pick-status-block-inset));
	margin:0 auto;padding:min(.5rem,var(--pick-status-height,0px) / 24) min(.75rem,var(--pick-status-width,0px) / 24);
	border:1px solid CanvasText;background:Canvas;color:CanvasText;overflow-wrap:anywhere
}
.pick-status-box:has(> .pick-status-content[data-presentation="accessible-only"]){
	border-color:transparent;background-color:transparent;forced-color-adjust:none
}
.pick-status-content{min-inline-size:0;overflow:clip}
.pick-status-content:has(.pick-status-advisory){display:flex;flex-direction:column}
.pick-status-advisory,.pick-status-compact{flex:none;inline-size:fit-content}
.pick-status-compact{display:none}
.pick-status-compact::before{content:'Select again'}
.pick-status-content[data-presentation="compact"] .pick-status-compact{display:block}
.pick-status-content:has(.pick-status-advisory) .pick-status-labels{min-block-size:0;overflow:clip}
.pick-status-content[data-presentation] :is(.pick-status-advisory,.pick-status-labels){
	position:absolute;inset:0 auto auto 0;inline-size:0;block-size:0;overflow:clip;white-space:nowrap
}
#element-picker-status:empty{display:none}#pin-markers{position:absolute;inset:0;overflow:hidden;pointer-events:none}#pin-markers button{position:absolute;transform:translate(-50%,-50%);pointer-events:auto;box-sizing:border-box;border:2px solid Canvas;border-radius:100%;padding:0;inline-size:2rem;block-size:2rem;background:CanvasText;color:Canvas;box-shadow:0 0 0 1px CanvasText}#pin-markers button:focus-visible{z-index:1}#pin-markers[data-measuring]{opacity:0}#pin-markers[data-measuring] button{pointer-events:none}#submitted-annotations button:not([hidden]){display:block;margin-block:.35rem}#comment-target{margin-block:.5rem}`;

export const viewerElementPickerScript = String.raw`function createElementPicker(selectPoint, invalidatePoint, syncControls, focusEpoch, commentsSummary) {
	const panel = document.querySelector('#rendition-panel[data-navigation]');
	const button = document.querySelector('#pick-element');
	const frame = panel?.querySelector('iframe');
	if (!frame || !button) return;
	const { navigation, version } = panel.dataset;
	const inventory = new Map(JSON.parse(panel.querySelector('#rendition-targets').content.textContent));
	const status = panel.querySelector('#element-picker-status');
	${reviewPinGeometry}
	const markers = document.createElement('div');
	markers.id = 'pin-markers';
	frame.after(markers);
	let geometry;
	let outerFrame;
	let viewEpoch = 0;
	const viewportKey = () => frame.clientWidth + ':' + frame.clientHeight;
	const pickHelp = 'Choose an element. Use Tab to move and Enter to select. Scroll the preview to see more targets. Press Escape to cancel.';
	const pickAdvisory = 'Select the element again when it’s visible in the preview.';
	let loaded = false;
	let review;
	let channel;
	let ready = false;
	let serial = 0;
	let pick;
	let pickDepartedAt;
	let frameDepartedAt = 0;
	let acknowledgedViewport;
	let sentViewport;
	let showPickAdvisory = false;
	let pickHighlight;
	let pendingConfirm;
	let watch;
	let markerFocus;
	let locatedMarker;
	let watchedKeys = new Set();
	let pins = [];
	let groups = new Map();
	let revealComments;
	let locating;
	const budget = new Map();
	const fraction = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
	const validPoint = (point) => point && Object.keys(point).length === 2 && inventory.has(point.nodeId) &&
		point.position && Object.keys(point.position).length === 2 && fraction(point.position.x) && fraction(point.position.y);
	const visible = () => !panel.hidden && frame.parentElement === markers.parentElement &&
		frame.getAttribute('src') === panel.dataset.url;
	function post(kind, fields = {}) {
		if (channel && frame.isConnected) frame.contentWindow?.postMessage({ kind, channel, navigation, version, ...fields }, '*');
	}
	const ownsPickFocus = () => document.activeElement === frame && document.hasFocus();
	function retirePickFocus() {
		if (pick !== undefined) pickDepartedAt = Math.ceil(performance.timeOrigin + performance.now());
	}
	// Window focus can return to the shell without focusing a shell control.
	addEventListener('focus', retirePickFocus);
	addEventListener('blur', () => { if (!document.hasFocus()) retirePickFocus(); });
	document.addEventListener('focusin', (event) => { if (event.target !== frame) retirePickFocus(); });
	document.addEventListener('visibilitychange', () => { if (document.hidden) retirePickFocus(); });
	// Compare monotonic times across the two documents; ambiguous precision cannot keep a retired visit alive.
	const frameFocusSince = (inputAt) => inputAt > frameDepartedAt;
	const ownsPickInput = (inputAt) => ownsPickFocus() && Number.isFinite(inputAt) &&
		inputAt <= Math.ceil(performance.timeOrigin + performance.now()) &&
		Math.floor(inputAt) > pickDepartedAt && frameFocusSince(Math.floor(inputAt));
	function confirmFocus({ pick, interaction }, signal) {
		if (pendingConfirm || !ready || !visible() || !ownsPickFocus() || signal.aborted) return false;
		const request = ++serial;
		const { promise, resolve } = Promise.withResolvers();
		const cancel = () => finish(false);
		const timeout = setTimeout(cancel, 1000);
		function finish(owned) {
			pendingConfirm = undefined;
			clearTimeout(timeout);
			signal.removeEventListener('abort', cancel);
			resolve(owned);
		}
		pendingConfirm = { pick, interaction, request, finish };
		signal.addEventListener('abort', cancel, { once: true });
		post('confirm-focus', { pick, interaction, request });
		return promise;
	}
	function stop(restoreFocus = false) {
		pendingConfirm?.finish(false);
		if (pick === undefined) return;
		pick = pickDepartedAt = acknowledgedViewport = sentViewport = undefined;
		showPickAdvisory = false;
		pickHighlight = undefined;
		post('stop');
		status.textContent = '';
		button.setAttribute('aria-pressed', 'false');
		markers.hidden = false;
		if (restoreFocus) button.focus();
	}
	function outerChanged() {
		if (outerFrame !== undefined || (pick === undefined && !geometry)) return;
		outerFrame = requestAnimationFrame(() => {
			outerFrame = undefined;
			sendPickViewport();
			refreshMarks();
			if (pick !== undefined) positionPickStatus();
		});
	}
	const outerResize = new ResizeObserver(outerChanged);
	outerResize.observe(frame);
	outerResize.observe(document.body);
	addEventListener('scroll', outerChanged, { capture: true, passive: true });
	addEventListener('resize', outerChanged);
	visualViewport?.addEventListener('scroll', outerChanged, { passive: true });
	visualViewport?.addEventListener('resize', outerChanged);
	function hideMarks() {
		groups.clear();
		for (const pin of pins) pin.marker.hidden = true;
	}
	function invalidateWatch() {
		const focused = markerFocusOrigin();
		watch = ++serial;
		locating = markerFocus = locatedMarker = geometry = undefined;
		hideMarks();
		if (focused) revealComments(ready && visible() ? [focused.pin.locate] : []);
	}
	function updateWatch() {
		invalidateWatch();
		if (ready) post('watch', { watch, keys: [...watchedKeys] });
	}
	function reconnect() {
		stop();
		status.textContent = '';
		post('disconnect');
		channel = undefined;
		ready = false;
		budget.clear();
		invalidatePoint();
		if (pins.some(({ locate }) => locate === document.activeElement)) commentsSummary.focus();
		updateWatch();
		if (review && loaded && visible()) {
			channel = Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) => n.toString(16).padStart(2, '0')).join('');
			post('connect');
		}
		syncControls();
	}
	function viewChanged() {
		viewEpoch++;
		reconnect();
	}
	frame.addEventListener('load', () => {
		loaded = true;
		viewChanged();
	});
	panel.addEventListener('rendition-mode', viewChanged);
	function setReview(next) {
		if (review === next) return;
		review = next;
		reconnect();
	}
	function start() {
		if (!ready || !review || !visible() || pick !== undefined) return;
		pick = ++serial;
		button.setAttribute('aria-pressed', 'true');
		renderPickStatus();
		markers.hidden = true;
		frame.scrollIntoView({ block: 'nearest' });
		frame.focus({ preventScroll: true });
		pickDepartedAt = 0;
		outerChanged();
	}
	function limited(kind) {
		const now = performance.now();
		const recent = budget.get(kind);
		if (!recent || now - recent.start >= 1000) {
			budget.set(kind, { start: now, count: 1 });
			return false;
		}
		return ++recent.count > 300;
	}
	function place(marker, x, y) {
		marker.style.left = (x + frame.clientLeft) + 'px';
		marker.style.top = (y + frame.clientTop) + 'px';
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
		const x = Math.ceil(left);
		const y = Math.ceil(top);
		status.style.setProperty('--pick-status-left', x + 'px');
		status.style.setProperty('--pick-status-top', y + 'px');
		status.style.setProperty('--pick-status-width', Math.max(0, Math.floor(right) - x) + 'px');
		status.style.setProperty('--pick-status-height', Math.max(0, Math.floor(bottom) - y) + 'px');
		fitPickStatus();
	}
	function fitPickStatus() {
		const content = status.querySelector('.pick-status-content');
		const advisory = content?.querySelector('.pick-status-advisory');
		if (!advisory) return;
		// Only visual layout changes here; the live region keeps the same accessible text.
		content.removeAttribute('data-presentation');
		const fits = (text) => {
			const area = content.getBoundingClientRect();
			const { right, bottom } = text.getBoundingClientRect();
			return right <= area.right && bottom <= area.bottom;
		};
		if (fits(advisory)) return;
		content.dataset.presentation = 'compact';
		if (!fits(content.querySelector('.pick-status-compact'))) content.dataset.presentation = 'accessible-only';
	}
	const frameClip = () => ({ left: 0, top: 0, right: frame.clientWidth, bottom: frame.clientHeight });
	function visibleFrame({ origin, left, top, right, bottom } = outerViewport()) {
		const clip = intersect(frameClip(), {
			left: left - origin.x, top: top - origin.y, right: right - origin.x, bottom: bottom - origin.y,
		});
		if (clip && [clip.left, clip.top, clip.right, clip.bottom].every(bounded)) return clip;
	}
	function samplePickViewport() {
		const outer = outerViewport();
		const { origin: { x, y }, left, top, right, bottom } = outer;
		const edges = [x, y, left, top, right, bottom];
		if (!frame.isConnected || !edges.every(bounded)) return;
		const viewport = viewportKey();
		const clip = visibleFrame(outer);
		return {
			key: [viewport, ...edges].join('/'), viewport, origin: [x, y],
			clip: clip ? [clip.left, clip.top, clip.right, clip.bottom] : null,
		};
	}
	function sendPickViewport() {
		// Sample the latest geometry again after the ordered acknowledgement; never queue intermediate revisions.
		if (pick === undefined || sentViewport) return;
		const sample = samplePickViewport();
		if (!sample || sample.key === acknowledgedViewport?.key) return;
		const { key, viewport, clip, origin } = sample;
		sentViewport = { key, revision: ++serial };
		post(acknowledgedViewport ? 'pick-viewport' : 'pick', { pick, viewport, clip, origin, revision: sentViewport.revision });
	}
	function renderPickStatus() {
		const labels = [];
		const { keyboard, pointer } = pickHighlight ?? {};
		if (keyboard) labels.push('Keyboard: ' + inventory.get(keyboard).label);
		if (pointer && pointer !== keyboard) labels.push('Pointer: ' + inventory.get(pointer).label);
		const content = document.createElement('span');
		content.className = 'pick-status-content';
		if (showPickAdvisory) {
			const advisory = document.createElement('span');
			advisory.className = 'pick-status-advisory';
			advisory.textContent = pickAdvisory;
			const compact = document.createElement('span');
			compact.className = 'pick-status-compact';
			compact.setAttribute('aria-hidden', 'true');
			content.append(advisory, compact);
		}
		if (labels.length) {
			const detail = document.createElement('span');
			detail.className = 'pick-status-labels';
			detail.textContent = (showPickAdvisory ? ' · ' : '') + labels.join(' · ');
			content.append(detail);
		}
		if (!content.hasChildNodes()) content.textContent = pickHelp;
		const box = document.createElement('span');
		box.className = 'pick-status-box';
		box.append(content);
		status.replaceChildren(box);
		fitPickStatus();
	}
	function advisePick(current) {
		showPickAdvisory = true;
		renderPickStatus();
		if (!current || current.key !== acknowledgedViewport?.key) outerChanged();
	}
	function admitSelection(data, point) {
		// Layout can already have changed before the browser delivers a scroll or resize notification.
		const current = samplePickViewport();
		if (!current?.clip || current.key !== acknowledgedViewport?.key || data.revision !== acknowledgedViewport.revision) {
			advisePick(current);
			return;
		}
		stop();
		selectPoint(point, { pick: data.pick, interaction: data.interaction, inputAt: Math.floor(data.inputAt) });
	}
	function groupMarks(points, clip) {
		const next = new Map();
		if (points.length === 0) return next;
		const size = parseFloat(getComputedStyle(points[0].pin.marker).width);
		const bound = (position, start, end) => {
			const inset = Math.min(size / 2 + 2, (end - start) / 2);
			return Math.min(end - inset, Math.max(start + inset, position));
		};
		const centres = points.map(({ pin, x, y }) => ({ pin, x: bound(x, clip.left, clip.right), y: bound(y, clip.top, clip.bottom) }));
		const ungrouped = new Set(centres);
		// A chain of overlapping hit areas shares the first visible pin's centre in Comments order.
		for (const centre of centres) {
			if (!ungrouped.delete(centre)) continue;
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
			place(pin.marker, centre.x, centre.y);
			pin.marker.textContent = String(group.length);
			const action = group.length === 1 ? 'Show comment on ' : 'Show ' + group.length + ' overlapping pin comments near ';
			pin.marker.setAttribute('aria-label', action + pin.label + ' (pin ' + pin.number + ')');
			pin.marker.setAttribute('aria-controls', group.map((entry) => entry.locate.parentElement.id).join(' '));
		}
		return next;
	}
	const pinById = (id) => pins.find((pin) => pin.annotationId === id);
	const groupRepresentative = (pin) => [...groups].find(([, group]) => group.includes(pin))?.[0];
	const groupIds = (group) => group?.map((pin) => pin.annotationId);
	const sameGroup = (before, after) => before.length === after?.length &&
		before.every((id) => after.some((pin) => pin.annotationId === id));
	function markerFocusOrigin() {
		const active = document.activeElement;
		const representative = pins.find((pin) => pin.marker === active);
		const group = groupIds(groups.get(representative));
		if (!group) return;
		const located = locatedMarker?.marker === active;
		const pin = located ? pinById(locatedMarker.annotationId) : representative;
		return { pin, representative, group, located };
	}
	function focusMarker(marker, annotationId) {
		marker.focus({ preventScroll: true });
		if (document.activeElement !== marker) return false;
		if (annotationId) locatedMarker = { marker, annotationId };
		return true;
	}
	function restoreMarkerFocus(annotationId, group, located) {
		const pin = pinById(annotationId);
		const replacement = located ? groupRepresentative(pin) : pin;
		return !!replacement && sameGroup(group, groups.get(replacement)) &&
			focusMarker(replacement.marker, located ? annotationId : undefined);
	}
	commentsSummary.addEventListener('click', (event) => {
		if (event.isTrusted) markerFocus = undefined;
	});
	const ownsLocate = (pin) => document.hasFocus() && document.activeElement === pin.locate;
	function measuredPoint(pin, clip) {
		const rectangle = geometry.boxes.get(pin.nodeId);
		if (rectangle) return visiblePoint(rectangle, clip, pin.position);
	}
	function refreshMarks(locate) {
		if (!geometry || !ready || !visible()) return;
		if (geometry.viewport !== viewportKey()) {
			geometry = undefined;
			markers.setAttribute('data-measuring', '');
			for (const { marker } of pins) marker.tabIndex = -1;
			return;
		}
		let outer = outerViewport();
		const located = locate && ownsLocate(locate) && measuredPoint(locate, frameClip());
		if (located) {
			const x = outer.origin.x + located.x;
			const y = outer.origin.y + located.y;
			const dx = x < outer.left || x >= outer.right ? x - (outer.left + outer.right) / 2 : 0;
			const dy = y < outer.top || y >= outer.bottom ? y - (outer.top + outer.bottom) / 2 : 0;
			if (dx || dy) {
				window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
				outer = outerViewport();
			}
		}
		const clip = visibleFrame(outer);
		const points = pins.flatMap((pin) => {
			const point = measuredPoint(pin, clip);
			return point ? [{ pin, ...point }] : [];
		});
		const focused = markerFocusOrigin();
		groups = groupMarks(points, clip);
		for (const pin of pins) {
			pin.marker.hidden = !groups.has(pin);
			pin.marker.tabIndex = pin.marker.hidden ? -1 : 0;
		}
		markers.removeAttribute('data-measuring');
		if (focused && !sameGroup(focused.group, groups.get(focused.representative))) revealComments([focused.pin.locate]);
		if (located && ownsLocate(locate)) {
			const marker = groupRepresentative(locate)?.marker;
			if (marker) focusMarker(marker, locate.annotationId);
		}
	}
	function receiveGeometry(viewport, boxes) {
		if (!Array.isArray(boxes) || boxes.length > watchedKeys.size) return;
		const checked = new Map();
		for (const box of boxes) {
			if (!Array.isArray(box) || box.length !== 9 || !watchedKeys.has(box[0]) || checked.has(box[0])) return;
			const rectangle = checkedRectangle(box.slice(1));
			if (!rectangle) return;
			checked.set(box[0], rectangle);
		}
		geometry = { viewport, boxes: checked };
		const locate = pinById(locating);
		const handoff = markerFocus;
		locating = markerFocus = undefined;
		refreshMarks(locate);
		if (handoff && document.hasFocus() && document.activeElement === commentsSummary && focusEpoch() === handoff.epoch &&
			!restoreMarkerFocus(handoff.annotationId, handoff.group, handoff.located) && handoff.located) {
			const pin = pinById(handoff.annotationId);
			if (pin) revealComments([pin.locate]);
		}
	}
	addEventListener('message', (event) => {
		if (!review || !channel || !visible() || event.source !== frame.contentWindow || event.origin !== 'null') return;
		const data = event.data;
		if (!data || data.channel !== channel || data.navigation !== navigation || data.version !== version) return;
		if (typeof data !== 'object' || Object.getPrototypeOf(data) !== Object.prototype) return;
		let size = 0;
		for (const key in data) {
			if (!Object.hasOwn(data, key) || ++size > 11) return;
		}
		if (data.kind === 'departed' && size === 4) {
			loaded = false;
			viewChanged();
			return;
		}
		if (data.kind === 'ready' && size === 4 && !ready) {
			ready = true;
			updateWatch();
			syncControls();
			return;
		}
		if (!ready) return;
		if (data.kind === 'focus-lost' && size === 5 && Number.isSafeInteger(data.departedAt) &&
			data.departedAt > frameDepartedAt && data.departedAt <= Math.ceil(performance.timeOrigin + performance.now())) {
			frameDepartedAt = data.departedAt;
			return;
		}
		if (data.kind === 'confirm-focus-ack' && size === 8 && pendingConfirm && data.request === pendingConfirm.request &&
			data.pick === pendingConfirm.pick && data.interaction === pendingConfirm.interaction && typeof data.owned === 'boolean') {
			pendingConfirm.finish(data.owned && ownsPickFocus());
			return;
		}
		if (data.kind === 'geometry' && size === 7 && data.watch === watch &&
			data.viewport === viewportKey() && !limited('geometry')) {
			receiveGeometry(data.viewport, data.boxes);
			return;
		}
		if (pick === undefined || data.pick !== pick) return;
		if (data.kind === 'pick-viewport-ack' && size === 6 && sentViewport && data.revision === sentViewport.revision) {
			acknowledgedViewport = sentViewport;
			sentViewport = undefined;
			outerChanged();
			return;
		}
		if (data.kind === 'unavailable' && size === 6 && ['collapsed', 'no-boxes'].includes(data.reason)) {
			stop(pickDepartedAt === 0 && ownsPickFocus());
			status.textContent = data.reason === 'collapsed'
				? 'Open a disclosure in Preview, then choose Pick element again.'
				: 'There are no elements with selectable layout boxes in this preview. You can still comment on the whole artefact.';
			syncControls();
		} else if (data.kind === 'highlight' && size === 7 && !limited('highlight')) {
			const { keyboard, pointer } = data;
			if (![keyboard, pointer].every((id) => id === null || inventory.has(id))) return;
			pickHighlight = { keyboard, pointer };
			renderPickStatus();
		} else if (data.kind === 'cancel' && size === 6 && Number.isSafeInteger(data.inputAt)) {
			stop(ownsPickInput(data.inputAt));
			syncControls();
		} else if (data.kind === 'pick-geometry-unavailable' && size === 8 && inventory.has(data.nodeId) &&
			data.revision === (acknowledgedViewport?.revision ?? null) && ownsPickInput(data.inputAt) &&
			!limited('pick-geometry-unavailable')) {
			advisePick(samplePickViewport());
		} else if (data.kind === 'select' && size === 11 && Number.isSafeInteger(data.revision) &&
			Number.isSafeInteger(data.interaction) && data.interaction > 0 && ownsPickInput(data.inputAt)) {
			const { nodeId, x, y } = data;
			const point = { nodeId, position: { x, y } };
			if (validPoint(point)) admitSelection(data, point);
		}
	});
	document.addEventListener('keydown', (event) => {
		if (!event.isTrusted || event.key !== 'Escape' || pick === undefined) return;
		if (event.target === button && document.activeElement === button) event.preventDefault();
		stop();
		syncControls();
	});
	return {
		button, start, stop, setReview, validPoint, confirmFocus, frameFocusSince,
		picking: () => pick !== undefined,
		label: (point) => inventory.get(point.nodeId).label,
		ordinal: (point) => inventory.get(point.nodeId).ordinal,
		available: () => loaded && visible() && (!review || ready),
		canSubmit: () => ready && !!review && visible() && pick === undefined,
		visible,
		viewEpoch: () => viewEpoch,
		setPins(next, replaceEntries, reveal, restoreFocus = true) {
			const focused = restoreFocus === true ? markerFocusOrigin() : undefined;
			const active = document.activeElement;
			const activeLocate = pins.find((pin) => pin.locate === active);
			const removedFocus = restoreFocus === 'removed-pin' && document.hasFocus() &&
				(activeLocate || pins.some((pin) => pin.marker === active)) ? active : undefined;
			const pendingLocate = activeLocate?.annotationId === locating ? activeLocate : undefined;
			locating = markerFocus = locatedMarker = undefined;
			groups.clear();
			revealComments = reveal;
			pins = next.map(({ annotationId, point, locate }, index) => {
				const marker = document.createElement('button');
				marker.type = 'button';
				marker.hidden = true;
				const pin = { annotationId, ...point, marker, locate, label: inventory.get(point.nodeId).label, number: index + 1 };
				marker.addEventListener('blur', () => {
					if (locatedMarker?.marker === marker) locatedMarker = undefined;
				});
				marker.addEventListener('click', (event) => {
					if (!event.isTrusted) return;
					refreshMarks();
					const group = groups.get(pin);
					if (group && !markers.hasAttribute('data-measuring')) revealComments(group.map((entry) => entry.locate));
				});
				locate.addEventListener('blur', () => {
					if (locating === annotationId) locating = undefined;
				});
				locate.addEventListener('click', (event) => {
					if (!event.isTrusted || !document.hasFocus() || !ready || !visible() || !review) return;
					stop();
					syncControls();
					locate.focus({ preventScroll: true });
					if (!ownsLocate(pin)) return;
					invalidateWatch();
					locating = annotationId;
					post('locate', { watch, nodeId: point.nodeId, ...point.position });
				});
				return pin;
			});
			replaceEntries?.();
			markers.replaceChildren(...pins.map((pin) => pin.marker));
			const keys = new Set(pins.map((pin) => pin.nodeId));
			const sameWatch = keys.size === watchedKeys.size && [...keys].every((key) => watchedKeys.has(key));
			if (!sameWatch) {
				watchedKeys = keys;
				updateWatch();
			} else refreshMarks();
			if (document.activeElement !== document.body) return;
			if (restoreFocus === 'removed-pin') {
				if (removedFocus && !removedFocus.isConnected && document.hasFocus()) commentsSummary.focus();
				return;
			}
			if (!restoreFocus) return;
			if (activeLocate) {
				const replacement = ready && visible() && pins.find((pin) => pin.annotationId === activeLocate.annotationId);
				if (!replacement) {
					commentsSummary.focus();
					return;
				}
				if (!document.hasFocus()) return;
				replacement.locate.focus({ preventScroll: true });
				// The replacement watch is posted after Locate and measures the resulting inner view.
				if (pendingLocate?.nodeId === replacement.nodeId && pendingLocate.position.x === replacement.position.x &&
					pendingLocate.position.y === replacement.position.y && ownsLocate(replacement)) locating = replacement.annotationId;
			} else if (focused) {
				const { pin: { annotationId }, group, located } = focused;
				if (restoreMarkerFocus(annotationId, group, located)) return;
				const replacement = ready && visible() && pinById(annotationId);
				if (geometry && located && replacement) {
					revealComments([replacement.locate]);
					return;
				}
				// Keep focus on Comments until the current watch's first valid measurement, without scrolling the marker away.
				const remeasuring = !geometry && !!replacement;
				commentsSummary.focus({ preventScroll: remeasuring });
				if (remeasuring && document.activeElement === commentsSummary) {
					markerFocus = { annotationId, group, located, epoch: focusEpoch() };
				}
			}
		},
	};
}`;
