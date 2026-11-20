/// <reference lib="esnext.error" />

import { parseVersionRef } from "../api/identifiers.ts";
import { startInertPreview } from "./inert-preview.ts";
import type { CheckedPublishedReader, InertPreview, LoopbackListener, PreviewListener } from "./inert-preview.ts";

export interface OwnedChromiumProfile {
	readonly path: string;
	readonly close: () => Promise<void>;
}

export interface LockedChromium {
	readonly ready: Promise<void>;
	/** Resolves only after drainage; rejects on unexpected failure or uncertain drainage. */
	readonly closed: Promise<void>;
	readonly close: () => Promise<void>;
}

export interface LockedInertPreview extends InertPreview {
	/** Settles after ordered cleanup; rejects on browser failure or cleanup failure. */
	readonly closed: Promise<void>;
}

export interface LockedChromiumLaunch {
	readonly profilePath: string;
	readonly proxyOrigin: string;
	readonly url: string;
}

export interface LockedInertPreviewDependencies extends CheckedPublishedReader {
	readonly listen: LoopbackListener;
	readonly capability: () => string;
	readonly createProfile: () => Promise<OwnedChromiumProfile>;
	readonly startProxy: (origin: string) => Promise<PreviewListener>;
	/** Returns ownership immediately; ready resolves only after the inert viewer has loaded. */
	readonly launch: (input: LockedChromiumLaunch) => LockedChromium;
}

export class LockedPreviewError extends Error {
	constructor(message: string, options?: Readonly<ErrorOptions>) {
		super(message, options);
		this.name = "LockedPreviewError";
	}
}

export class ChromiumUnavailableError extends Error {
	constructor(options?: Readonly<ErrorOptions>) {
		super("The configured Chromium executable is unavailable.", options);
		this.name = "ChromiumUnavailableError";
	}
}

/** Private host operation, not an execution grant. The returned preview remains escaped source only. */
export async function startLockedInertPreview(
	ref: unknown,
	signal: Readonly<AbortSignal>,
	dependencies: LockedInertPreviewDependencies,
): Promise<LockedInertPreview> {
	const cleanup: (() => Promise<void>)[] = [];
	const aborted = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	// Retain the terminal result for callers without requiring an immediate subscription.
	void (async () => {
		try {
			await closed.promise;
		} catch {
			/* The owner can observe the retained terminal result. */
		}
	})();
	let terminalFailure: Error | undefined = undefined;
	let closing: Promise<void> | undefined = undefined;
	let started = false;
	let closeBrowser: (() => Promise<void>) | undefined = undefined;
	function close(): Promise<void> {
		closing ??= (async () => {
			try {
				signal.removeEventListener("abort", onAbort);
				// An observation failure is not drainage: retain every browser-dependent resource.
				await closeBrowser?.();
				// Ownership must unwind in order: Chromium, proxy, source listener, then its profile.
				const errors = await cleanup.toReversed().reduce<Promise<unknown[]>>(async (previous, dispose) => {
					const failures = await previous;
					try {
						await dispose();
					} catch (error) {
						failures.push(error);
					}
					return failures;
				}, Promise.resolve([]));
				if (errors.length > 0) {
					throw new AggregateError(errors, "Locked preview cleanup failed");
				}
				if (terminalFailure === undefined) {
					closed.resolve();
				} else {
					closed.reject(terminalFailure);
				}
			} catch (error) {
				closed.reject(
					terminalFailure === undefined || terminalFailure === error
						? error
						: new AggregateError([terminalFailure, error], "Locked preview termination and cleanup failed"),
				);
				throw error;
			}
		})();
		return closing;
	}
	function onAbort(): void {
		if (started) {
			// The same close promise remains available to the owner, including any cleanup failure.
			void (async () => {
				try {
					await close();
				} catch {
					/* The owner can observe the same rejected close promise. */
				}
			})();
		} else {
			aborted.resolve();
		}
	}
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const parsed = parseVersionRef(ref);
		if (!parsed.ok) {
			throw new LockedPreviewError(parsed.error.message);
		}
		signal.throwIfAborted();
		const profile = await dependencies.createProfile();
		cleanup.push(profile.close);
		signal.throwIfAborted();
		let sourceOrigin: string | undefined = undefined;
		const preview = await startInertPreview(parsed.value, {
			readPublished: dependencies.readPublished,
			capability: dependencies.capability,
			listen: async (handler) => {
				if (sourceOrigin !== undefined) {
					throw new LockedPreviewError("Expected exactly one source listener.");
				}
				const listener = await dependencies.listen(handler);
				sourceOrigin = listener.origin;
				return listener;
			},
		});
		cleanup.push(preview.close);
		signal.throwIfAborted();
		if (sourceOrigin === undefined) {
			throw new LockedPreviewError("Expected exactly one source listener.");
		}
		const proxy = await dependencies.startProxy(sourceOrigin);
		cleanup.push(proxy.close);
		signal.throwIfAborted();
		const browser = dependencies.launch({ profilePath: profile.path, proxyOrigin: proxy.origin, url: preview.url });
		closeBrowser = browser.close;
		const stopped = Promise.withResolvers<never>();
		// Subscribe before awaiting readiness, including already-settled launch results.
		void (async () => {
			try {
				await browser.closed;
				if (closing !== undefined) {
					return;
				}
				throw new LockedPreviewError("Owned Chromium closed unexpectedly.");
			} catch (error) {
				terminalFailure =
					error instanceof Error ? error : new LockedPreviewError("Owned Chromium failed.", { cause: error });
				stopped.reject(terminalFailure);
				try {
					await close();
				} catch {
					/* The terminal and close promises retain the cleanup failure. */
				}
			}
		})();
		await Promise.race([browser.ready, aborted.promise, stopped.promise]);
		signal.throwIfAborted();
		if (closing !== undefined) {
			await stopped.promise;
		}
		started = true;
		return { ...preview, close, closed: closed.promise };
	} catch (error) {
		try {
			await close();
		} catch (cleanupError) {
			throw new LockedPreviewError("Locked inert preview startup and cleanup failed.", {
				cause: new AggregateError([error, cleanupError], "Startup and cleanup failed"),
			});
		}
		throw new LockedPreviewError("Could not start the locked inert preview.", { cause: error });
	}
}
