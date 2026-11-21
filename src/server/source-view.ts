import { sourceStylesheet } from "./source-highlighting.ts";

export const sourceViewStylesheet = `${sourceStylesheet}body{margin:1rem;font-family:system-ui,sans-serif}main{max-width:90rem;margin:auto}nav ul{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;padding-left:1.5rem}nav li{min-width:0}a{color:var(--source-tag);overflow-wrap:anywhere}a[aria-current]{font-weight:bold}a:focus-visible,#source:focus-visible{outline:2px solid var(--source-tag);outline-offset:3px}#source{height:60vh;min-height:12rem;overflow:auto;border:1px solid var(--source-comment);line-height:20px;overflow-anchor:none}#source pre{margin:0;line-height:inherit}#source code{font-size:14px;line-height:inherit}#source p{margin:1rem}#selection-status{min-height:1.5em}#view-mode{margin-block:1rem}button{font:inherit;color:inherit;background:var(--source-bg);border:1px solid var(--source-comment);padding:.5rem;cursor:pointer}button[aria-pressed="true"]{font-weight:bold}button:focus-visible{outline:2px solid var(--source-tag);outline-offset:3px}button:disabled{cursor:default;opacity:.6}#rendition-panel iframe{display:block;width:100%;height:60vh;min-height:12rem;border:1px solid var(--source-comment)}`;

// Literal bytes keep Pi's host-side transpilation helpers out of the hash-authorised browser controller.
export const sourceViewScript = String.raw`(() => {
	const source = document.querySelector("#source");
	const title = document.querySelector("#selected-file");
	const notice = document.querySelector("#selection-status");
	const links = [...document.querySelectorAll("nav a[data-source]")];
	if (!source || !title || !notice || links.length === 0) return;
	const inventory = new Map(links.map((link) => [link.href, link]));
	let current = links.find((link) => link.hasAttribute("aria-current"));
	let pending;
	let sequence = 0;
	const positions = new Map();
	const sourcePanel = document.querySelector("#source-panel");
	const renditionPanel = document.querySelector("#rendition-panel");
	const modeControls = document.querySelector("#view-mode");
	const sourceButton = document.querySelector("#show-source");
	const renditionButton = document.querySelector("#show-rendition");
	let mode = "source";
	function showMode(next) {
		if (!sourcePanel || !renditionPanel || !sourceButton || !renditionButton || next === mode) return;
		if (next === "rendition") {
			remember();
			if (!renditionPanel.querySelector("iframe")) {
				const frame = document.createElement("iframe");
				frame.title = "Limited source-derived preview";
				frame.setAttribute("sandbox", "");
				frame.referrerPolicy = "no-referrer";
				frame.src = renditionPanel.dataset.url;
				renditionPanel.append(frame);
			}
		}
		sourcePanel.hidden = next !== "source";
		renditionPanel.hidden = next !== "rendition";
		sourceButton.setAttribute("aria-pressed", String(next === "source"));
		renditionButton.setAttribute("aria-pressed", String(next === "rendition"));
		mode = next;
		if (next === "source" && current) restore(current.href);
	}
	if (modeControls && sourceButton && renditionButton) {
		modeControls.hidden = false;
		sourceButton.addEventListener("click", () => showMode("source"));
		renditionButton.addEventListener("click", () => showMode("rendition"));
	}
	function remember() {
		if (!current || mode !== "source") return;
		const height = Number(getComputedStyle(source).lineHeight.replace("px", ""));
		const line = Math.floor(source.scrollTop / height);
		positions.set(current.href, {
			line,
			offset: source.scrollTop - line * height,
			ratio: source.scrollTop / Math.max(1, source.scrollHeight - source.clientHeight),
			left: source.scrollLeft,
		});
	}
	function restore(url) {
		const position = positions.get(url);
		const maximum = Math.max(0, source.scrollHeight - source.clientHeight);
		const height = Number(getComputedStyle(source).lineHeight.replace("px", ""));
		const anchor = position === undefined ? 0 : position.line * height + position.offset;
		const top = Number.isFinite(anchor) ? anchor : (position?.ratio ?? 0) * maximum;
		source.scrollTo(Math.max(0, position?.left ?? 0), Math.max(0, Math.min(maximum, top)));
	}
	async function select(url, push) {
		const link = inventory.get(url);
		if (!link) {
			location.reload();
			return;
		}
		showMode("source");
		const request = ++sequence;
		pending?.abort();
		pending = undefined;
		notice.textContent = "";
		source.removeAttribute("aria-busy");
		if (link === current) {
			if (push && location.href !== link.href) history.pushState(undefined, "", link.href);
			return;
		}
		const controller = new AbortController();
		pending = controller;
		source.setAttribute("aria-busy", "true");
		notice.textContent = "Loading " + (link.textContent ?? "source") + "…";
		try {
			const response = await fetch(link.dataset.source, {
				signal: controller.signal,
				credentials: "omit",
				redirect: "error",
				referrerPolicy: "no-referrer",
			});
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
			if (push) history.pushState(undefined, "", link.href);
			source.replaceChildren(document.importNode(root, true));
			current?.removeAttribute("aria-current");
			current = link;
			link.setAttribute("aria-current", "page");
			title.textContent = link.textContent;
			document.title = "Inert artefact preview: " + (link.textContent ?? "");
			restore(link.href);
			notice.textContent = "Showing " + (link.textContent ?? "source") + ".";
		} catch {
			if (request === sequence) {
				// Ordinary navigation keeps the canonical no-script page as the failure path too.
				if (push) location.assign(link.href);
				else location.replace(link.href);
			}
		} finally {
			if (request === sequence) {
				pending = undefined;
				source.removeAttribute("aria-busy");
			}
		}
	}
	for (const link of links) {
		link.addEventListener("click", (event) => {
			if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
			event.preventDefault();
			void select(link.href, true);
		});
	}
	addEventListener("popstate", () => { void select(location.href, false); });
})();`;
