import { sourceStylesheet } from "./source-highlighting.ts";

export const sourceViewStylesheet = `${sourceStylesheet}body{margin:1rem;font-family:system-ui,sans-serif}main{max-width:90rem;margin:auto}nav ul{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;padding-left:1.5rem}nav li{min-width:0}a{color:var(--source-tag);overflow-wrap:anywhere}a[aria-current]{font-weight:bold}a:focus-visible,#source:focus-visible{outline:2px solid var(--source-tag);outline-offset:3px}#source{height:60vh;min-height:12rem;overflow:auto;border:1px solid var(--source-comment);line-height:1.25rem;overflow-anchor:none}#source pre{margin:0;line-height:inherit}#source code{font-size:.875rem;line-height:inherit}#source p{margin:1rem}#selection-status{min-height:1.5em}#view-mode{margin-block:1rem}button{font:inherit;color:inherit;background:var(--source-bg);border:1px solid var(--source-comment);padding:.5rem;cursor:pointer}button[aria-pressed="true"]{font-weight:bold}button:focus-visible{outline:2px solid var(--source-tag);outline-offset:3px}button:disabled{cursor:default;opacity:.6}#rendition-panel iframe{display:block;width:100%;height:60vh;min-height:12rem;border:1px solid var(--source-comment)}`;

// Literal bytes keep Pi's host-side transpilation helpers out of the hash-authorised browser controller.
export const sourceViewScript = String.raw`(() => {
	const source = document.querySelector("#source");
	const title = document.querySelector("#selected-file");
	const notice = document.querySelector("#selection-status");
	const navigation = document.querySelector("nav[data-source-path]");
	const sourcePath = navigation?.dataset.sourcePath;
	if (!source || !title || !notice || !sourcePath) return;
	const links = [...navigation.querySelectorAll("a")];
	if (links.length === 0) return;
	const inventory = new Map(links.map((link) => [link.href, link]));
	let current = links.find((link) => link.hasAttribute("aria-current"));
	let canonical = current;
	const retrySource = document.querySelector("#retry-source");
	const versionLabel = document.querySelector("#source-version");
	const openingVersion = versionLabel?.dataset.version;
	const previousLink = document.querySelector("#previous-source-link");
	const previous = canonical && previousLink ? document.querySelector("#previous-source") : null;
	const recoveryList = previous ? document.querySelector("#source-recoveries") : null;
	const recoveries = new Map();
	let latestFailedTraversal;
	const readPreviousLabel = previous?.textContent;
	let pending;
	let sequence = 0;
	const positions = new Map();
	const sourcePanel = document.querySelector("#source-panel");
	const renditionPanel = document.querySelector("#rendition-panel");
	const modeControls = document.querySelector("#view-mode");
	const sourceButton = document.querySelector("#show-source");
	const renditionButton = document.querySelector("#show-rendition");
	let mode = "source";
	let modeChoice = 0;
	function sourceUrl(link) {
		return link === previous ? previousLink.dataset.sourceUrl : sourcePath + new URL(link.href).search;
	}
	function showMode(next) {
		if (!sourcePanel || !renditionPanel || !sourceButton || !renditionButton || next === mode) return;
		if (next === "rendition") {
			remember();
			if (!renditionPanel.querySelector("iframe")) {
				const frame = document.createElement("iframe");
				frame.title = "Limited source-derived preview";
				frame.setAttribute("sandbox", renditionPanel.dataset.navigation === undefined ? "" : "allow-scripts");
				frame.referrerPolicy = "no-referrer";
				frame.src = renditionPanel.dataset.url;
				renditionPanel.querySelector("#rendition-viewport").append(frame);
			}
		}
		sourcePanel.hidden = next !== "source";
		renditionPanel.hidden = next !== "rendition";
		sourceButton.setAttribute("aria-pressed", String(next === "source"));
		renditionButton.setAttribute("aria-pressed", String(next === "rendition"));
		mode = next;
		renditionPanel.dispatchEvent(new Event("rendition-mode"));
		if (next === "source" && current) restore(sourceUrl(current));
	}
	if (modeControls && sourceButton && renditionButton) {
		modeControls.hidden = false;
		sourceButton.addEventListener("click", () => chooseMode("source"));
		renditionButton.addEventListener("click", () => chooseMode("rendition"));
		if (modeControls.hasAttribute("data-preview-first")) showMode("rendition");
	}
	function chooseMode(next) {
		modeChoice++;
		showMode(next);
	}
	function* sourceTextNodes(code) {
		const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
		while (walker.nextNode()) yield walker.currentNode;
	}
	function characterRect(node, index) {
		const range = document.createRange();
		range.setStart(node, index);
		range.setEnd(node, index + 1);
		const rect = range.getBoundingClientRect();
		return rect.height > 0 ? rect : undefined;
	}
	function readAnchor() {
		const code = source.querySelector("pre > code");
		if (!code) return;
		const bounds = source.getBoundingClientRect();
		const top = bounds.top + source.clientTop;
		const caret = document.caretPositionFromPoint?.(bounds.left + source.clientLeft + 1, top);
		const node = caret?.offsetNode;
		if (!(node instanceof Text) || node.length === 0 || !code.contains(node)) return;
		const index = Math.min(caret.offset, node.length - 1);
		const rect = characterRect(node, index);
		if (!rect || rect.bottom <= top || rect.top >= top + source.clientHeight) return;
		// A text offset stays exact for this immutable URL, even when the fragment recreates the token nodes.
		let textOffset = index;
		for (const text of sourceTextNodes(code)) {
			if (text === node) return { textOffset, offset: top - rect.top };
			textOffset += text.length;
		}
	}
	function anchorScrollTop(anchor) {
		const code = source.querySelector("pre > code");
		if (!code || !anchor) return;
		let index = anchor.textOffset;
		for (const node of sourceTextNodes(code)) {
			if (index < node.length) {
				const rect = characterRect(node, index);
				if (!rect) return;
				return source.scrollTop + rect.top - source.getBoundingClientRect().top - source.clientTop + anchor.offset;
			}
			index -= node.length;
		}
	}
	function clamp(value, maximum) {
		return Math.max(0, Math.min(maximum, value));
	}
	function remember() {
		if (!current || mode !== "source") return;
		const maximum = source.scrollHeight - source.clientHeight;
		positions.set(sourceUrl(current), {
			anchor: readAnchor(),
			ratio: maximum > 0 ? clamp(source.scrollTop / maximum, 1) : 0,
			left: source.scrollLeft,
		});
	}
	function restore(url) {
		const position = positions.get(url);
		const maximum = source.scrollHeight - source.clientHeight;
		const anchoredTop = anchorScrollTop(position?.anchor);
		const top = anchoredTop !== undefined && anchoredTop >= 0 && anchoredTop <= maximum
			? anchoredTop
			: (position?.ratio ?? 0) * maximum;
		source.scrollTo(clamp(position?.left ?? 0, source.scrollWidth - source.clientWidth), clamp(top, maximum));
	}
	function linkAtLocation() {
		return inventory.get(location.href.split("#", 1)[0]);
	}
	function matchesCanonicalLocation() {
		// Back and Forward can change the URL before the corresponding source is displayed.
		return canonical !== undefined && canonical === linkAtLocation();
	}
	function pushLocation(link) {
		if (linkAtLocation() === link) return;
		history.pushState(undefined, "", link.href);
	}
	function isUnmodifiedPrimaryClick(event) {
		return event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
	}
	function finishSelection() {
		pending = undefined;
		source.removeAttribute("aria-busy");
		if (previous) previous.disabled = !matchesCanonicalLocation();
	}
	function cancelSelection() {
		const request = ++sequence;
		pending?.abort();
		if (retrySource) retrySource.hidden = true;
		notice.textContent = "";
		finishSelection();
		return request;
	}
	function recordRecovery(link, traversal) {
		if (!recoveryList || inventory.get(link.href) !== link) return;
		if (traversal) latestFailedTraversal = link;
		const recovery = recoveries.get(link);
		if (recovery) {
			if (!traversal) recovery.provenance = "explicit";
			return;
		}
		const item = document.createElement("li");
		const action = document.createElement("a");
		action.href = link.href;
		action.textContent = "Open " + link.textContent + " as a page";
		action.addEventListener("click", (event) => {
			if (!pending || event.defaultPrevented || !isUnmodifiedPrimaryClick(event)) return;
			if (action.target && action.target.toLowerCase() !== "_self") return;
			cancelSelection();
		});
		item.append(action);
		recoveries.set(link, { item, provenance: traversal ? "traversal-only" : "explicit" });
		recoveryList.append(item);
		recoveryList.hidden = false;
	}
	function clearRecovery(link) {
		const recovery = recoveries.get(link);
		if (!recoveryList || !recovery) return;
		recovery.item.remove();
		recoveries.delete(link);
		if (latestFailedTraversal === link) latestFailedTraversal = undefined;
		recoveryList.hidden = recoveries.size === 0;
	}
	function abandonTraversal() {
		const link = latestFailedTraversal;
		latestFailedTraversal = undefined;
		if (link !== canonical && recoveries.get(link)?.provenance === "traversal-only") clearRecovery(link);
	}
	async function select(link, push, inspect = false) {
		if (inspect && (pending || !matchesCanonicalLocation())) return;
		const traversal = !push && !inspect;
		const deferredMode = !inspect && retrySource !== null;
		const choice = modeChoice;
		if (!inspect && !deferredMode) showMode("source");
		const request = cancelSelection();
		if (link === current) {
			if (!inspect) {
				showMode("source");
				abandonTraversal();
			}
			if (push) pushLocation(link);
			if (previous) previous.disabled = !matchesCanonicalLocation();
			return;
		}
		if (traversal && latestFailedTraversal !== link) latestFailedTraversal = undefined;
		if (previous && !inspect) previous.disabled = true;
		const earlier = link === previous;
		const file = earlier ? "index.html" : link.textContent;
		const version = earlier ? previous.dataset.version : openingVersion;
		const controller = new AbortController();
		pending = controller;
		source.setAttribute("aria-busy", "true");
		const label = inspect ? "version " + version + " source" : file;
		let failureNotice = "Could not read " + (earlier ? label : file) + ". Source and preview unchanged.";
		notice.textContent = "Loading " + label + "…";
		try {
			const response = await fetch(sourceUrl(link), {
				signal: controller.signal,
				credentials: "omit",
				redirect: "error",
				referrerPolicy: "no-referrer",
			});
			if (earlier && response.status === 429) failureNotice = "An earlier source read is still in progress. Try again.";
			if (!response.ok) throw new Error("Source selection failed");
			const html = await response.text();
			if (request !== sequence) return;
			// Only the finite checked-source endpoint supplies escaped source in this fixed grammar.
			const fragment = new DOMParser().parseFromString(html, "text/html");
			const root = fragment.body.firstElementChild;
			const tokens = ["tag", "comment", "string", "keyword", "number", "punctuation"];
			const valid = root && fragment.body.childNodes.length === 1 && fragment.head.childNodes.length === 0 &&
				((root.tagName === "P" && root.attributes.length === 1 && root.getAttribute("role") === "status" && root.children.length === 0) ||
				(root.tagName === "PRE" && root.attributes.length === 0 && root.childNodes.length === 1 &&
				root.firstElementChild?.tagName === "CODE" && root.firstElementChild.attributes.length === 0 &&
				[...root.firstElementChild.childNodes].every((node) => node.nodeType === Node.TEXT_NODE ||
					(node instanceof HTMLElement && node.tagName === "SPAN" && node.attributes.length === 1 &&
						tokens.some((token) => node.className === "syntax-" + token) && node.children.length === 0))));
			if (!valid) throw new Error("Invalid source fragment");
			remember();
			if (push) pushLocation(link);
			source.replaceChildren(document.importNode(root, true));
			current = link;
			if (!earlier) clearRecovery(link);
			if (!inspect) {
				latestFailedTraversal = undefined;
				canonical?.removeAttribute("aria-current");
				canonical = link;
				link.setAttribute("aria-current", "page");
			}
			title.textContent = file;
			document.title = "Inert artefact preview: " + file;
			if (versionLabel) versionLabel.textContent = "Exact source — version " + version;
			if (previous) previous.textContent = earlier ? "Return to version " + openingVersion + " source" : readPreviousLabel;
			if (deferredMode && choice === modeChoice && mode !== "source") showMode("source");
			else if (mode === "source") restore(sourceUrl(link));
			notice.textContent = inspect ? "Loaded " + label + ". Preview unchanged." : "Showing " + label + ".";
		} catch {
			if (request !== sequence) return;
			notice.textContent = failureNotice;
			if (earlier) return;
			if (retrySource && traversal) {
				notice.textContent = "Could not read " + file + ". Still showing " + title.textContent + ".";
				retrySource.hidden = false;
				return;
			}
			if (recoveryList) {
				recordRecovery(link, traversal);
			// Full navigation would discard the current comment or its retry state.
			} else if (!inspect && !retrySource) {
				if (push) location.assign(link.href);
				else location.reload();
			}
		} finally {
			if (request === sequence) finishSelection();
		}
	}
	for (const link of links) {
		link.addEventListener("click", (event) => {
			if (!isUnmodifiedPrimaryClick(event)) return;
			event.preventDefault();
			void select(link, true);
		});
	}
	if (previous) {
		previous.addEventListener("click", () => {
			void select(current === previous ? canonical : previous, false, true);
		});
		previousLink.hidden = true;
		previous.hidden = false;
		document.querySelector("#previous-source-help")?.removeAttribute("hidden");
	}
	retrySource?.addEventListener("click", () => {
		const link = linkAtLocation();
		if (!link) return;
		link.focus();
		void select(link, false);
	});
	addEventListener("popstate", () => {
		const link = linkAtLocation();
		if (link) void select(link, false);
		else location.reload();
	});
})();`;
