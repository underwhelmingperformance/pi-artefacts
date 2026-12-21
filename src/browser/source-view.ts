import { mountInteractiveView } from "./interactive-view.ts";
import { data, element } from "./viewer-dom.ts";

interface TextAnchor {
	readonly textOffset: number;
	readonly offset: number;
}

interface Position {
	readonly anchor: TextAnchor | undefined;
	readonly ratio: number;
	readonly left: number;
}

type Mode = "source" | "rendition";

interface FileLink {
	readonly href: string;
	readonly file: string;
	readonly sourceUrl: string;
	readonly focus: () => void;
	readonly setCurrent: (active: boolean) => void;
	readonly listen: (choose: () => void) => void;
}

interface PreviousEntry {
	readonly sourceUrl: string;
	readonly version: string;
	readonly file: "index.html";
}

type Selection =
	| { readonly action: "push" | "traverse" | "retry"; readonly link: FileLink }
	| { readonly action: "inspect"; readonly link: FileLink | PreviousEntry };

interface NavigationState {
	pending: AbortController | undefined;
	latestFailedTraversal: FileLink | undefined;
}

interface Recovery {
	readonly item: HTMLLIElement;
	provenance: "explicit" | "traversal-only";
}

function clamp(value: number, maximum: number) {
	return Math.max(0, Math.min(maximum, value));
}

function isUnmodifiedPrimaryClick(event: Pick<MouseEvent, "button" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">) {
	return event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

function mountFrame(mode: "bridge" | "static") {
	const frame = document.createElement("iframe");
	frame.title = "Limited source-derived preview";
	frame.setAttribute("sandbox", mode === "bridge" ? "allow-scripts" : "");
	frame.referrerPolicy = "no-referrer";
	element("#rendition-viewport", HTMLElement).append(frame);
	return frame;
}

export function showSource() {
	const source = element("#source", HTMLElement);
	const title = element("#selected-file", HTMLElement);
	const notice = element("#selection-status", HTMLElement);
	const navigation = element("nav[data-source-path]", HTMLElement);
	const sourcePath = data(navigation, "sourcePath");
	const links = [...navigation.querySelectorAll("a")];
	if (links.length === 0) {
		return;
	}
	const files: FileLink[] = links.map((link) => ({
		href: link.href.split("#", 1)[0] ?? "",
		file: link.textContent,
		sourceUrl: sourcePath + new URL(link.href).search,
		focus: () => {
			link.focus();
		},
		setCurrent(active) {
			if (active) {
				link.setAttribute("aria-current", "page");
			} else {
				link.removeAttribute("aria-current");
			}
		},
		listen(choose) {
			link.addEventListener("click", (event) => {
				if (!isUnmodifiedPrimaryClick(event)) {
					return;
				}
				event.preventDefault();
				choose();
			});
		},
	}));
	const inventory = new Map(files.map((link) => [link.href, link]));
	const opening = files[links.findIndex((link) => link.hasAttribute("aria-current"))];
	const route: NavigationState = { pending: undefined, latestFailedTraversal: undefined };
	let current: Selection["link"] | undefined = opening;
	let canonical = opening;
	const retrySource = document.querySelector<HTMLButtonElement>("#retry-source");
	const versionLabel = element("#source-version", HTMLElement);
	const openingVersion = data(versionLabel, "version");
	const previousLink = document.querySelector<HTMLAnchorElement>("#previous-source-link");
	const previous = canonical && previousLink ? element("#previous-source", HTMLButtonElement) : undefined;
	const recoveryList = previous ? element("#source-recoveries", HTMLElement) : undefined;
	const entry: PreviousEntry | undefined =
		previous && previousLink
			? { file: "index.html", version: data(previous, "version"), sourceUrl: data(previousLink, "sourceUrl") }
			: undefined;
	const recoveries = new Map<FileLink, Recovery>();
	const readPreviousLabel = previous?.textContent ?? "";
	const positions = new Map<string, Position>();
	const sourcePanel = element("#source-panel", HTMLElement);
	const renditionPanel = document.querySelector<HTMLElement>("#rendition-panel");
	const modeControls = element("#view-mode", HTMLElement);
	const sourceButton = element("#show-source", HTMLButtonElement);
	const renditionButton = element("#show-rendition", HTMLButtonElement);
	let mode: Mode = "source";
	let modeChoice = 0;

	// The review picker attaches to the frame even when the page opens in Exact source.
	let frame = renditionPanel?.dataset["navigation"] === undefined ? undefined : mountFrame("bridge");

	function showMode(next: Mode) {
		if (!renditionPanel || next === mode) {
			return;
		}
		if (next === "rendition") {
			remember();
			frame ??= mountFrame(renditionPanel.dataset["exportSections"] === undefined ? "static" : "bridge");
			if (!frame.hasAttribute("src")) {
				frame.addEventListener(
					"load",
					(event) => {
						if (event.currentTarget instanceof HTMLIFrameElement) {
							event.currentTarget.dataset["loaded"] = "";
						}
					},
					{ once: true },
				);
				frame.src = data(renditionPanel, "url");
			}
		}
		sourcePanel.hidden = next !== "source";
		renditionPanel.hidden = next !== "rendition";
		sourceButton.setAttribute("aria-pressed", String(next === "source"));
		renditionButton.setAttribute("aria-pressed", String(next === "rendition"));
		mode = next;
		renditionPanel.dispatchEvent(new Event("rendition-mode"));
		if (next === "source" && current) {
			restore(current.sourceUrl);
		}
	}

	mountInteractiveView();
	modeControls.hidden = false;
	sourceButton.addEventListener("click", (event) => {
		chooseMode("source");
		if (event.detail === 0 && current === canonical) {
			canonical?.focus();
		}
	});
	renditionButton.addEventListener("click", () => {
		chooseMode("rendition");
	});
	showMode(historyMode(opening));

	function historyMode(link: FileLink | undefined): Mode {
		if (location.hash === "#source" || history.state === "source") {
			return "source";
		}
		return link === files[0] || history.state === "rendition" ? "rendition" : "source";
	}

	function chooseMode(next: Mode) {
		modeChoice++;
		if (location.hash === "#source" && next === "rendition") {
			history.replaceState(next, "", location.pathname + location.search);
		} else {
			history.replaceState(next, "");
		}
		showMode(next);
	}

	function* sourceTextNodes() {
		const code = source.querySelector("pre > code");
		if (!code) {
			return;
		}
		const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
		while (walker.nextNode()) {
			const node = walker.currentNode;
			if (!(node instanceof Text)) {
				continue;
			}
			yield {
				node,
				characterRect: (index: number) => {
					const range = document.createRange();
					range.setStart(node, index);
					range.setEnd(node, index + 1);
					const rect = range.getBoundingClientRect();
					return rect.height > 0 ? rect : undefined;
				},
			};
		}
	}

	function readAnchor(): TextAnchor | undefined {
		const bounds = source.getBoundingClientRect();
		const top = bounds.top + source.clientTop;
		const caret = document.caretPositionFromPoint?.(bounds.left + source.clientLeft + 1, top);
		if (!caret) {
			return undefined;
		}
		let textOffset = 0;
		for (const { node, characterRect } of sourceTextNodes()) {
			if (node === caret.offsetNode && node.length > 0) {
				const index = Math.min(caret.offset, node.length - 1);
				const rect = characterRect(index);
				if (!rect || rect.bottom <= top || rect.top >= top + source.clientHeight) {
					return undefined;
				}
				return { textOffset: textOffset + index, offset: top - rect.top };
			}
			textOffset += node.length;
		}
		return undefined;
	}

	function anchorScrollTop(anchor: TextAnchor | undefined): number | undefined {
		if (!anchor) {
			return undefined;
		}
		let index = anchor.textOffset;
		for (const { node, characterRect } of sourceTextNodes()) {
			if (index < node.length) {
				const rect = characterRect(index);
				if (!rect) {
					return undefined;
				}
				return source.scrollTop + rect.top - source.getBoundingClientRect().top - source.clientTop + anchor.offset;
			}
			index -= node.length;
		}
		return undefined;
	}

	function remember() {
		if (!current || mode !== "source") {
			return;
		}
		const maximum = source.scrollHeight - source.clientHeight;
		positions.set(current.sourceUrl, {
			anchor: readAnchor(),
			ratio: maximum > 0 ? clamp(source.scrollTop / maximum, 1) : 0,
			left: source.scrollLeft,
		});
	}

	function restore(url: string) {
		const position = positions.get(url);
		const maximum = source.scrollHeight - source.clientHeight;
		const anchoredTop = anchorScrollTop(position?.anchor);
		const top =
			anchoredTop !== undefined && anchoredTop >= 0 && anchoredTop <= maximum
				? anchoredTop
				: (position?.ratio ?? 0) * maximum;
		source.scrollTo(clamp(position?.left ?? 0, source.scrollWidth - source.clientWidth), clamp(top, maximum));
	}

	function linkAtLocation() {
		return inventory.get(location.href.split("#", 1)[0] ?? "");
	}

	function matchesCanonicalLocation() {
		// Back and Forward can change the URL before the corresponding source is displayed.
		return canonical !== undefined && canonical === linkAtLocation();
	}

	function pushLocation(link: FileLink) {
		if (linkAtLocation() === link) {
			return;
		}
		history.pushState(mode, "", link.href);
	}

	function finishSelection() {
		route.pending = undefined;
		source.removeAttribute("aria-busy");
		retrySource?.removeAttribute("aria-disabled");
		if (previous) {
			previous.disabled = !matchesCanonicalLocation();
		}
	}

	function cancelSelection() {
		route.pending?.abort();
		if (retrySource) {
			retrySource.hidden = true;
		}
		notice.textContent = "";
		finishSelection();
	}

	function sourcePage(link: FileLink) {
		return link === files[0] ? `${link.href}#source` : link.href;
	}

	function recordRecovery(link: FileLink, traversal: boolean) {
		if (!recoveryList || inventory.get(link.href) !== link) {
			return;
		}
		if (traversal) {
			route.latestFailedTraversal = link;
		}
		const recovery = recoveries.get(link);
		if (recovery) {
			if (!traversal) {
				recovery.provenance = "explicit";
			}
			return;
		}
		const item = document.createElement("li");
		const action = document.createElement("a");
		action.href = sourcePage(link);
		action.textContent = `Open ${link.file} as a page`;
		action.addEventListener("click", (event) => {
			if (event.defaultPrevented || !isUnmodifiedPrimaryClick(event)) {
				return;
			}
			if (action.target && action.target.toLowerCase() !== "_self") {
				return;
			}
			cancelSelection();
			if (linkAtLocation() === link && link === files[0]) {
				event.preventDefault();
				history.replaceState(history.state, "", action.href);
				location.reload();
			}
		});
		item.append(action);
		recoveries.set(link, { item, provenance: traversal ? "traversal-only" : "explicit" });
		recoveryList.append(item);
		recoveryList.hidden = false;
	}

	function clearRecovery(link: FileLink) {
		const recovery = recoveries.get(link);
		if (!recoveryList || !recovery) {
			return;
		}
		recovery.item.remove();
		recoveries.delete(link);
		if (route.latestFailedTraversal === link) {
			route.latestFailedTraversal = undefined;
		}
		recoveryList.hidden = recoveries.size === 0;
	}

	function abandonTraversal() {
		const link = route.latestFailedTraversal;
		route.latestFailedTraversal = undefined;
		if (link && link !== canonical && recoveries.get(link)?.provenance === "traversal-only") {
			clearRecovery(link);
		}
	}
	async function select({ action, link }: Selection) {
		const push = action === "push";
		const inspect = action === "inspect";
		if (inspect && (route.pending || !matchesCanonicalLocation())) {
			return;
		}
		const traversal = !push && !inspect;
		const requested = action === "traverse" ? historyMode(link) : "source";
		const deferredMode = !inspect && retrySource !== null && requested === "source";
		const choice = modeChoice;
		if (!inspect && (!deferredMode || link === current)) {
			showMode(requested);
		}
		if (action !== "retry" || link === current) {
			cancelSelection();
		}
		if (link === current) {
			if (!inspect) {
				abandonTraversal();
			}
			if (push) {
				pushLocation(link);
			}
			if (previous) {
				previous.disabled = !matchesCanonicalLocation();
			}
			return;
		}
		if (traversal && route.latestFailedTraversal !== link) {
			route.latestFailedTraversal = undefined;
		}
		if (previous && !inspect) {
			previous.disabled = true;
		}
		const earlier = "version" in link;
		const { file } = link;
		const version = earlier ? link.version : openingVersion;
		const controller = new AbortController();
		route.pending = controller;
		if (action === "retry") {
			retrySource?.setAttribute("aria-disabled", "true");
		}
		source.setAttribute("aria-busy", "true");
		const label = inspect ? `version ${version} source` : file;
		let failureNotice = `Could not read ${earlier ? label : file}. Source and preview unchanged.`;
		notice.textContent = `Loading ${label}…`;
		try {
			const response = await fetch(link.sourceUrl, {
				signal: controller.signal,
				credentials: "omit",
				redirect: "error",
				referrerPolicy: "no-referrer",
			});
			if (earlier && response.status === 429) {
				failureNotice = "An earlier source read is still in progress. Try again.";
			}
			if (!response.ok) {
				throw new Error("Source selection failed");
			}
			const html = await response.text();
			if (controller !== route.pending) {
				return;
			}
			// Only the finite checked-source endpoint supplies escaped source in this fixed grammar.
			const fragment = new DOMParser().parseFromString(html, "text/html");
			const root = fragment.body.firstElementChild;
			const imageLabel = root instanceof HTMLImageElement ? data(root, "label") : undefined;
			const tokens = ["tag", "comment", "string", "keyword", "number", "punctuation"];
			const valid =
				root &&
				fragment.body.childNodes.length === 1 &&
				fragment.head.childNodes.length === 0 &&
				((root instanceof HTMLImageElement &&
					root.attributes.length === 3 &&
					root.alt === file &&
					/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u.test(root.src)) ||
					(root.tagName === "P" &&
						root.attributes.length === 1 &&
						root.getAttribute("role") === "status" &&
						root.children.length === 0) ||
					(root.tagName === "PRE" &&
						root.attributes.length === 0 &&
						root.childNodes.length === 1 &&
						root.firstElementChild?.tagName === "CODE" &&
						root.firstElementChild.attributes.length === 0 &&
						[...root.firstElementChild.childNodes].every(
							(node) =>
								node.nodeType === Node.TEXT_NODE ||
								(node instanceof HTMLElement &&
									node.tagName === "SPAN" &&
									node.attributes.length === 1 &&
									tokens.some((token) => node.className === `syntax-${token}`) &&
									node.children.length === 0),
						)));
			if (valid !== true) {
				throw new Error("Invalid source fragment");
			}
			remember();
			if (push) {
				pushLocation(link);
			}
			source.replaceChildren(document.importNode(root, true));
			current = link;
			if (!earlier) {
				clearRecovery(link);
			}
			if (!inspect) {
				route.latestFailedTraversal = undefined;
				canonical?.setCurrent(false);
				canonical = link;
				link.setCurrent(true);
			}
			title.textContent = file;
			versionLabel.textContent = imageLabel ?? `Exact source — version ${version}`;
			if (previous) {
				previous.textContent = earlier ? `Return to version ${openingVersion} source` : readPreviousLabel;
			}
			if (deferredMode && choice === modeChoice && mode !== "source") {
				chooseMode("source");
			} else if (mode === "source") {
				restore(link.sourceUrl);
			}
			if (action === "retry" && retrySource) {
				if (document.activeElement === retrySource && mode === "source") {
					link.focus();
				}
				retrySource.hidden = true;
			}
			const selected = root.tagName === "P" || mode !== "source" ? "" : `Showing ${label}.`;
			notice.textContent = inspect ? `Loaded ${label}. Preview unchanged.` : selected;
		} catch {
			if (controller !== route.pending) {
				return;
			}
			notice.textContent = failureNotice;
			if (earlier) {
				return;
			}
			if (retrySource && traversal) {
				notice.textContent = `Could not read ${file}. Still showing ${title.textContent}.`;
				retrySource.hidden = false;
				return;
			}
			if (recoveryList) {
				recordRecovery(link, traversal);
				// Full navigation would discard the current comment or its retry state.
			} else if (!inspect && !retrySource) {
				if (push) {
					location.assign(sourcePage(link));
				} else {
					location.reload();
				}
			}
		} finally {
			if (controller === route.pending) {
				finishSelection();
			}
		}
	}
	for (const link of files) {
		link.listen(() => {
			void select({ action: "push", link });
		});
	}
	if (previous && previousLink && entry) {
		previous.addEventListener("click", () => {
			const link = current === entry ? canonical : entry;
			if (link) {
				void select({ action: "inspect", link });
			}
		});
		previousLink.hidden = true;
		previous.hidden = false;
		document.querySelector("#previous-source-help")?.removeAttribute("hidden");
	}
	retrySource?.addEventListener("click", () => {
		const link = linkAtLocation();
		if (!link || route.pending) {
			return;
		}
		void select({ action: "retry", link });
	});
	addEventListener("popstate", () => {
		const link = linkAtLocation();
		if (link) {
			void select({ action: "traverse", link });
		} else {
			location.reload();
		}
	});
}
