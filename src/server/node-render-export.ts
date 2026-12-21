import { mkdtempDisposable } from "node:fs/promises";
import type { DisposableTempDir } from "node:fs/promises";
import { join } from "node:path";

import { hasInterruptsOnly, isFailReason, squash } from "effect/Cause";
import { acquireUseRelease, andThen, runPromiseExit, succeed, tryPromise, uninterruptible } from "effect/Effect";
import { isFailure } from "effect/Exit";
import type { Browser } from "playwright-core";

import { CheckUnavailableError } from "../service/preview-checks.ts";
import { errorCause } from "../storage/errors.ts";
import { managedChromium } from "./managed-chromium.ts";
import { ExportRenderError, ExportSizeError } from "./render-export.ts";
import type { RenderExport } from "./render-export.ts";

interface RenderRect {
	readonly top: number;
	readonly bottom: number;
	readonly left: number;
	readonly right: number;
}
interface RenderElement {
	readonly localName: string;
	readonly parentElement: RenderElement | null;
	readonly getBoundingClientRect: () => RenderRect;
	readonly clientTop: number;
	readonly clientLeft: number;
	readonly childNodes: Iterable<object> & { readonly length: number };
	readonly scrollHeight: number;
	readonly clientHeight: number;
	readonly scrollWidth: number;
	readonly clientWidth: number;
	readonly style: { readonly setProperty: (property: string, value: string, priority: "important") => void };
	readonly computedStyleMap: () => {
		readonly get: (property: string) => { readonly toString: () => string } | undefined;
	};
}
interface RenderImage extends RenderElement {
	readonly decode: () => Promise<void>;
}
declare const getComputedStyle: (element: RenderElement) => {
	readonly overflowX: string;
	readonly overflowY: string;
	readonly height: string;
};
declare const document: {
	readonly body: RenderElement;
	readonly querySelector: (selector: "body > header") => RenderElement | null;
	readonly createRange: () => {
		readonly selectNode: (node: object) => void;
		readonly getBoundingClientRect: () => RenderRect;
	};
	readonly head: { readonly insertAdjacentHTML: (position: "beforeend", html: string) => void };
	readonly fonts: { readonly ready: Promise<unknown> };
	readonly images: Iterable<RenderImage>;
	readonly querySelectorAll: {
		(selector: "body > header > details" | "body > article details:not(meter details)"): Iterable<{ open: boolean }>;
		(selector: "body *"): Iterable<RenderElement>;
	};
	readonly documentElement: RenderElement;
};

const screen = { width: 1280, height: 800 };
// Round A4 to multiples of eight CSS pixels so the viewport and Chromium's print dimensions agree.
const paper = { width: 792, height: 1120 };
const chromiumLayoutLimit = 2 ** 25;
const maxPixels = (128 * 1024 * 1024) / 4;

async function capture(
	browser: Readonly<Pick<Browser, "newContext">>,
	format: "pdf" | "png",
	html: string,
	openSections?: readonly boolean[],
) {
	await using context = await browser.newContext({
		viewport: format === "pdf" ? paper : screen,
		colorScheme: "light",
		offline: true,
		javaScriptEnabled: false,
		serviceWorkers: "block",
		acceptDownloads: false,
	});
	await context.route("**/*", (route) => route.abort());
	const page = await context.newPage();
	if (format === "pdf") {
		await page.emulateMedia({ media: "print" });
	}
	await page.setContent(html);
	const { width, height, clipped } = await page.evaluate(
		async ({ open, printing }) => {
			if (open !== undefined) {
				const authored = [...document.querySelectorAll("body > article details:not(meter details)")];
				if (authored.length !== open.length) {
					throw new TypeError("The section count differs from the published document.");
				}
				for (const [index, details] of authored.entries()) {
					details.open = open[index]!;
				}
			}
			for (const details of document.querySelectorAll("body > header > details")) {
				details.open = true;
			}
			await Promise.all(Array.from(document.images, (image) => image.decode()));
			await document.fonts.ready;

			const elements = Array.from(document.querySelectorAll("body *"), (element) => ({
				element,
				initialWidth: element.clientWidth,
				initialHeight: element.clientHeight,
				horizontal: element.scrollWidth - element.clientWidth,
				vertical: element.scrollHeight - element.clientHeight,
			}));

			const header = document.querySelector("body > header");
			const range = document.createRange();

			// Reflow can push a sibling above the page or behind a clipping ancestor
			// without increasing scrollHeight. Include anonymous flex and grid items.
			const crops = () => {
				const pageBounds = {
					top: header?.getBoundingClientRect().bottom ?? 0,
					left: 0,
					right: Infinity,
					bottom: Infinity,
				};
				const bounds = new Map<RenderElement, RenderRect>([[document.body, pageBounds]]);
				const amounts = new Map<object, RenderRect>();
				const measure = (node: object, box: RenderRect, clip: RenderRect) => {
					const boxWidth = box.right - box.left;
					const boxHeight = box.bottom - box.top;
					if (boxWidth <= 0 || boxHeight <= 0) {
						return;
					}
					const crop = {
						top: Math.round(Math.min(boxHeight, Math.max(0, clip.top - box.top))),
						left: Math.round(Math.min(boxWidth, Math.max(0, clip.left - box.left))),
						right: Math.round(Math.min(boxWidth, Math.max(0, box.right - clip.right))),
						bottom: Math.round(Math.min(boxHeight, Math.max(0, box.bottom - clip.bottom))),
					};
					amounts.set(node, crop);
				};
				for (const { element } of elements) {
					const clip = element.parentElement && bounds.get(element.parentElement);
					if (!clip || element === header) {
						continue;
					}
					const box = element.getBoundingClientRect();
					measure(element, box, clip);
					const { overflowX, overflowY } = getComputedStyle(element);
					const left = box.left + element.clientLeft;
					const top = box.top + element.clientTop;
					const inner = {
						top: overflowY === "visible" ? clip.top : Math.max(clip.top, top),
						left: overflowX === "visible" ? clip.left : Math.max(clip.left, left),
						right: overflowX === "visible" ? clip.right : Math.min(clip.right, left + element.clientWidth),
						bottom: overflowY === "visible" ? clip.bottom : Math.min(clip.bottom, top + element.clientHeight),
					};
					bounds.set(element, inner);
					for (const node of element.childNodes) {
						if (!("localName" in node)) {
							range.selectNode(node);
							measure(node, range.getBoundingClientRect(), inner);
						}
					}
				}
				return amounts;
			};
			const initialCrops = crops();

			// Playwright's addStyleTag waits for a load handler that cannot run with JavaScript disabled.
			document.head.insertAdjacentHTML(
				"beforeend",
				`<style>
					body{overflow-wrap:anywhere}
					body>header,body>header summary{white-space:normal}
					pre,pre *,table{overflow-wrap:anywhere!important}
					pre,pre *{white-space:pre-wrap!important}
				</style>`,
			);

			if (header) {
				const { top, bottom } = header.getBoundingClientRect();
				document.documentElement.style.setProperty("--π-notice", `${bottom - top}px`, "important");
			}

			if (printing) {
				const scalable = [...document.images].filter((image) => {
					const style = image.computedStyleMap();
					return (
						style.get("height")?.toString() === "auto" &&
						style.get("min-height")?.toString() === "auto" &&
						style.get("max-width")?.toString() === "none"
					);
				});
				for (const image of scalable) {
					image.style.setProperty("max-width", "100%", "important");
				}
			}

			const scrollable = new Set(["auto", "scroll"]);
			const sections = elements
				.filter(
					({ element }) =>
						element.scrollHeight > element.clientHeight && scrollable.has(getComputedStyle(element).overflowY),
				)
				.map(({ element }) => ({ element, height: element.scrollHeight }));

			// With an automatic container height, percentage heights can revert to intrinsic sizes.
			const affected = new Set(sections.map(({ element }) => element));
			const heights = new Map<RenderElement, string>();
			for (const { element } of elements) {
				if (!element.parentElement || !affected.has(element.parentElement) || affected.has(element)) {
					continue;
				}
				affected.add(element);
				const style = element.computedStyleMap();
				const relative = ["height", "min-height", "max-height"].some(
					(property) => style.get(property)?.toString().includes("%") ?? false,
				);
				if (!relative) {
					continue;
				}
				const used = getComputedStyle(element).height;
				if (used.endsWith("px")) {
					heights.set(element, used);
				}
			}
			for (const [element, used] of heights) {
				element.style.setProperty("height", used, "important");
			}
			for (const { element, height: minimum } of sections) {
				element.style.setProperty("height", "auto", "important");
				element.style.setProperty("max-height", "none", "important");
				element.style.setProperty("min-height", `${minimum}px`, "important");
			}

			const displaced = [...crops()].some(([node, current]) => {
				const previous = initialCrops.get(node);
				return (
					previous !== undefined &&
					(current.top > previous.top ||
						current.left > previous.left ||
						current.right > previous.right ||
						current.bottom > previous.bottom)
				);
			});

			const cutOff = (mode: string, before: number, after: number) =>
				after > 0 && mode !== "visible" && (scrollable.has(mode) || after > before);
			const expanded = new Set<object>();
			const containers = new Set<RenderElement>();
			const contentClipped = elements.some(({ element, horizontal, vertical, initialWidth, initialHeight }) => {
				// SVG shapes outside a smaller viewport need not contribute to its scroll dimensions.
				if (initialWidth > 0 && initialHeight > 0) {
					if (element.clientWidth === 0 || element.clientHeight === 0) {
						return true;
					}
					if (
						element.localName === "svg" &&
						(element.clientWidth < initialWidth || element.clientHeight < initialHeight)
					) {
						return true;
					}
				}
				if (element.clientHeight > initialHeight) {
					let child = element;
					while (child.parentElement && child.parentElement !== document.body && !expanded.has(child)) {
						expanded.add(child);
						child = child.parentElement;
						containers.add(child);
					}
				}
				const across = element.scrollWidth - element.clientWidth;
				const down = element.scrollHeight - element.clientHeight;
				if (across <= 0 && down <= 0) {
					return false;
				}
				const style = getComputedStyle(element);
				return cutOff(style.overflowX, horizontal, across) || cutOff(style.overflowY, vertical, down);
			});

			// Grid rows can overlap without overflowing the grid. Ranges include anonymous text items.
			const overlaps = [...containers].some(({ childNodes }) => {
				if (childNodes.length < 2) {
					return false;
				}
				const boxes = Array.from(childNodes, (node) => {
					range.selectNode(node);
					const { left, top, right, bottom } = range.getBoundingClientRect();
					return { left, top, right, bottom, grew: expanded.has(node) };
				}).filter((box) => box.left < box.right && box.top < box.bottom);
				const columns = boxes.toSorted((first, second) => first.left - second.left);
				if (columns.every((box, index) => index === 0 || columns[index - 1]!.right <= box.left)) {
					return false;
				}

				const rows = boxes.toSorted((first, second) => first.top - second.top);
				return rows.some((box, index) => {
					for (let next = index + 1; next < rows.length; next++) {
						const other = rows[next]!;
						if (other.top >= box.bottom) {
							break;
						}
						if ((box.grew || other.grew) && other.left < box.right && box.left < other.right) {
							return true;
						}
					}
					return false;
				});
			});

			return {
				width: document.documentElement.scrollWidth,
				height: document.documentElement.scrollHeight,
				clipped: contentClipped || overlaps || displaced,
			};
		},
		{ open: openSections, printing: format === "pdf" },
	);
	if (clipped) {
		throw new ExportSizeError("Some content may be cut off. Download static HTML to see the whole page.");
	}
	if (format === "pdf") {
		if (width > paper.width || height >= chromiumLayoutLimit) {
			throw new ExportSizeError("The document exceeds the printable area. Download static HTML.");
		}
		return await page.pdf({ ...paper, printBackground: true, tagged: true });
	}
	if (width * height > maxPixels) {
		throw new ExportSizeError("The image would exceed 33,554,432 pixels. Download PDF or static HTML.");
	}
	const png = await page.screenshot({ fullPage: true });
	if (png.readUInt32BE(16) < width || png.readUInt32BE(20) < height) {
		throw new ExportSizeError("Chromium cropped the image. Download PDF or static HTML.");
	}
	return png;
}

export function nodeRenderExport(
	temporaryRoot: string,
	executablePath?: string,
	environment?: () => Readonly<NodeJS.ProcessEnv>,
) {
	return renderWithChromium(temporaryRoot, managedChromium("export", executablePath, environment));
}

type Managed = ReturnType<typeof managedChromium>;
type ExportBrowser = Pick<Browser, "newContext" | "close">;
interface BrowserHost extends Pick<Managed, "deadline" | "requireHeadlessLocalBrowser"> {
	readonly launch: (home: string, signal: Readonly<AbortSignal>, remaining: () => number) => Promise<ExportBrowser>;
}

class ExportSession {
	#profile: DisposableTempDir | undefined;
	#browser: ExportBrowser | undefined;
	#closing: Promise<void> | undefined;

	async open(root: string, managed: BrowserHost, signal: Readonly<AbortSignal>, remaining: () => number) {
		signal.throwIfAborted();
		this.#profile = await mkdtempDisposable(join(root, "pi-artefacts-export-"));
		this.#browser = await managed.launch(this.#profile.path, signal, remaining);
		return this.#browser;
	}

	async close() {
		if (this.#closing) {
			return this.#closing;
		}

		this.#closing = this.#release();
		try {
			await this.#closing;
		} finally {
			this.#closing = undefined;
		}
	}

	async #release() {
		await this.#browser?.close();
		this.#browser = undefined;
		await this.#profile?.remove();
		this.#profile = undefined;
	}
}

export function renderWithChromium(temporaryRoot: string, managed: BrowserHost) {
	const pending = new Set<ExportSession>();
	const active = new Set<Promise<Uint8Array>>();

	async function retryCleanup() {
		const results = await Promise.allSettled(
			Array.from(pending, async (session) => {
				await session.close();
				pending.delete(session);
			}),
		);
		const failures = results.flatMap((result) => (result.status === "rejected" ? [errorCause(result.reason)] : []));
		if (failures.length > 0) {
			throw new AggregateError(failures, "Could not release the export resources.", { cause: failures[0] });
		}
	}

	const run: RenderExport = async (format, html, signal, sections) => {
		signal.throwIfAborted();
		const deadline = managed.deadline();
		const combined = AbortSignal.any([signal, deadline.signal]);
		try {
			await retryCleanup();
			combined.throwIfAborted();
			managed.requireHeadlessLocalBrowser();
			const owner = acquireUseRelease(
				succeed(new ExportSession()),
				(session) =>
					andThen(
						uninterruptible(
							tryPromise({
								try: () => session.open(temporaryRoot, managed, combined, deadline.remaining),
								catch: errorCause,
							}),
						),
						(browser) => tryPromise({ try: () => capture(browser, format, html, sections), catch: errorCause }),
					),
				(session) =>
					tryPromise({
						try: () => session.close(),
						catch: (error) => {
							pending.add(session);
							return errorCause(error);
						},
					}),
			);
			const result = await runPromiseExit(owner, { signal: combined });
			if (isFailure(result)) {
				const failures = result.cause.reasons.flatMap((reason) => (isFailReason(reason) ? [reason.error] : []));
				if (failures.length > 1) {
					throw new AggregateError(failures, "The export and its cleanup failed.", { cause: failures[0] });
				}
				const failure = errorCause(squash(result.cause));
				if (hasInterruptsOnly(result.cause) || failure instanceof CheckUnavailableError) {
					combined.throwIfAborted();
				}
				throw failure;
			}
			combined.throwIfAborted();
			return result.value;
		} catch (error) {
			if (combined.aborted && combined.reason === error) {
				if (error === deadline.signal.reason) {
					throw new ExportRenderError("Chromium did not finish the export within two minutes.", { cause: error });
				}
				throw error;
			}
			if (error instanceof CheckUnavailableError || error instanceof ExportRenderError) {
				throw error;
			}
			throw new ExportRenderError("Chromium could not render the document.", { cause: error });
		}
	};

	const render: RenderExport = async (...args) => {
		const task = run(...args);
		active.add(task);
		try {
			return await task;
		} finally {
			active.delete(task);
		}
	};
	return Object.assign(render, {
		async close() {
			await Promise.allSettled(active);
			await retryCleanup();
		},
	});
}
