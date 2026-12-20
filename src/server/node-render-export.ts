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

declare const document: {
	readonly head: { readonly insertAdjacentHTML: (position: "beforeend", html: string) => void };
	readonly fonts: { readonly ready: Promise<unknown> };
	readonly images: Iterable<{ readonly decode: () => Promise<void> }>;
	readonly querySelectorAll: (selector: "details") => Iterable<{ open: boolean }>;
	readonly documentElement: { readonly scrollHeight: number; readonly scrollWidth: number };
};

const screen = { width: 1280, height: 800 };
// Measure at the whole CSS pixels available on A4 at 96 dpi.
const paper = { width: 793, height: 1123 };
const chromiumLayoutLimit = 2 ** 25;
const maxPixels = (128 * 1024 * 1024) / 4;

async function capture(browser: Readonly<Pick<Browser, "newContext">>, format: "pdf" | "png", html: string) {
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
	const { width, height } = await page.evaluate(async () => {
		// Playwright's addStyleTag waits for a load handler that cannot run with JavaScript disabled.
		document.head.insertAdjacentHTML(
			"beforeend",
			"<style>pre{overflow:visible;white-space:pre-wrap}table{display:table;overflow:visible;overflow-wrap:anywhere}</style>",
		);
		for (const details of document.querySelectorAll("details")) {
			details.open = true;
		}
		await Promise.all(Array.from(document.images, (image) => image.decode()));
		await document.fonts.ready;
		return { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight };
	});
	if (format === "pdf") {
		if (width > paper.width || height >= chromiumLayoutLimit) {
			throw new ExportSizeError("The document exceeds the printable area. Download static HTML.");
		}
		return await page.pdf({ format: "A4", printBackground: true, tagged: true });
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

	const run: RenderExport = async (format, html, signal) => {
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
						(browser) => tryPromise({ try: () => capture(browser, format, html), catch: errorCause }),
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
