import { errors } from "playwright-core";
import type { Browser, BrowserContext } from "playwright-core";

import type { PreviewEvidence, PreviewView } from "../domain/preview-check.ts";

const publishedURL = /^about:srcdoc(?:#.*)?$/u;

interface DocumentRoot {
	readonly scrollHeight: unknown;
	readonly scrollWidth: unknown;
	readonly scrollTo: (options: { readonly top: number; readonly behavior: "instant" }) => void;
}

declare const requestAnimationFrame: (render: () => void) => number;

declare const document: {
	readonly fonts: { readonly ready: Promise<unknown> };
	readonly scrollingElement: DocumentRoot | null;
	readonly documentElement: DocumentRoot;
};

function afterPaint(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	requestAnimationFrame(() => {
		requestAnimationFrame(resolve);
	});
	return promise;
}

function location({ line, column }: { readonly line: number; readonly column: number }): string {
	return `at line ${line + 1}, column ${column + 1}.`;
}

function watchDiagnostics(context: Readonly<Pick<BrowserContext, "on">>, { add }: PreviewView): void {
	context.on("console", (message) => {
		const kind = message.type();
		if (kind === "error" || kind === "assert") {
			add("console-error", `Console error ${location(message.location())}`);
		}
		if (kind === "warning") {
			add("console-warning", `Console warning ${location(message.location())}`);
		}
	});
	context.on("weberror", (error) => {
		add("console-error", `Uncaught exception ${location(error.location())}`);
	});
	context.on("requestfailed", () => {
		add("blocked-load", "The browser could not load a resource.");
	});
	context.on("response", (response) => {
		if (response.status() >= 400) {
			add("blocked-load", `A resource request returned HTTP ${response.status()}.`);
		}
	});
}

export async function capturePreview(
	browser: Readonly<Pick<Browser, "newContext">>,
	url: string,
	view: PreviewView,
	scroll: number,
): Promise<PreviewEvidence> {
	const context = await browser.newContext({
		colorScheme: view.scheme,
		viewport: view.viewport,
		serviceWorkers: "block",
		acceptDownloads: false,
	});
	try {
		watchDiagnostics(context, view);
		const page = await context.newPage();
		await page.goto(url);
		const [bootstrap] = page.mainFrame().childFrames();
		await bootstrap?.locator("iframe[srcdoc], [data-refused]").waitFor({ state: "attached" });
		const [publication] = bootstrap?.childFrames() ?? [];
		if (!publication) {
			view.add("bridge-missing", "The browser could not start the interactive preview.");
			return {};
		}
		await publication.waitForURL(publishedURL);
		const failed = (error: unknown, message: string) => {
			if (page.isClosed() || context.browser()?.isConnected() !== true) {
				throw error;
			}
			view.add(error instanceof errors.TimeoutError ? "load-timeout" : "measurement-failed", message);
		};
		const measure = async () => {
			await publication.evaluate(async (top) => {
				await document.fonts.ready;
				const root = document.scrollingElement ?? document.documentElement;
				root.scrollTo({ top, behavior: "instant" });
			}, scroll);
			await publication.evaluate(afterPaint);
			return publication.evaluate(() => {
				const root = document.scrollingElement ?? document.documentElement;
				const { scrollWidth: width, scrollHeight: height } = root;
				return typeof width === "number" && typeof height === "number" ? { width, height } : undefined;
			});
		};
		const measurement = await measure().catch((error: unknown) => {
			failed(error, "Could not measure the document.");
		});
		// The screenshot captures the outer page, which composites the embedded document separately.
		await page.evaluate(afterPaint);
		const png = await page.screenshot().catch((error: unknown) => {
			failed(error, "Could not capture the screenshot.");
		});
		if (publication.isDetached() || !publishedURL.test(publication.url())) {
			view.add("bridge-missing", "The published document changed during capture.");
			return {};
		}
		return { ...(measurement === undefined ? {} : { measurement }), ...(png === undefined ? {} : { png }) };
	} catch (error) {
		if (!(error instanceof errors.TimeoutError)) {
			throw error;
		}
		view.add("load-timeout", "Timed out while capturing the preview.");
		return {};
	} finally {
		await context.close();
	}
}
