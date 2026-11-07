import { errorCause } from "../storage/errors.ts";

const initialRetryDelayMs = 25;
const maximumRetryDelayMs = 1000;

export interface PendingReconciliationSchedulerOptions {
	readonly signal: Readonly<AbortSignal>;
	/** Recheck current eligibility; return true only while eligible pending work needs another pass. */
	readonly pass: () => Promise<boolean>;
	readonly onError?: (error: Readonly<Error>) => void | Promise<void>;
}

export class PendingReconciliationScheduler {
	readonly #signal: Readonly<AbortSignal>;
	readonly #pass: () => Promise<boolean>;
	readonly #onError: ((error: Readonly<Error>) => void | Promise<void>) | undefined;
	readonly #abort = (): void => {
		this.dispose();
	};
	#disposed = false;
	#requested = false;
	#timer: NodeJS.Timeout | undefined;
	#running: Promise<void> | undefined;
	#retryDelayMs = initialRetryDelayMs;

	constructor(options: PendingReconciliationSchedulerOptions) {
		this.#signal = options.signal;
		this.#pass = options.pass;
		this.#onError = options.onError;
		if (this.#signal.aborted) {
			this.#disposed = true;
			return;
		}
		this.#signal.addEventListener("abort", this.#abort, { once: true });
	}

	request(): void {
		if (this.#disposed) {
			return;
		}
		this.#requested = true;
		this.#retryDelayMs = initialRetryDelayMs;
		if (this.#running) {
			return;
		}
		this.#clearTimer();
		this.#schedule(0);
	}

	dispose(): void {
		if (this.#disposed) {
			return;
		}
		this.#disposed = true;
		this.#requested = false;
		this.#clearTimer();
		this.#signal.removeEventListener("abort", this.#abort);
	}

	/** Dispose first, then drain already-started persistence before releasing the runtime lease. */
	async drain(): Promise<void> {
		await this.#running;
	}

	#clearTimer(): void {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}

	#schedule(delayMs: number): void {
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#requested = false;
			this.#running = this.#run();
		}, delayMs);
		this.#timer.unref();
	}

	async #run(): Promise<void> {
		let retry = false;
		try {
			// Publish the in-flight promise before entering an injected pass that could request more work.
			await Promise.resolve();
			if (!this.#disposed) {
				retry = await this.#pass();
			}
		} catch (error) {
			retry = true;
			void this.#report(error);
		}
		this.#running = undefined;
		if (this.#disposed) {
			return;
		}
		if (this.#requested) {
			this.#schedule(0);
			return;
		}
		if (retry) {
			this.#schedule(this.#retryDelayMs);
			this.#retryDelayMs = Math.min(this.#retryDelayMs * 2, maximumRetryDelayMs);
			return;
		}
		this.#retryDelayMs = initialRetryDelayMs;
	}

	async #report(error: unknown): Promise<void> {
		try {
			await this.#onError?.(errorCause(error));
		} catch {
			// Diagnostics neither gate persistence nor feed their own failures back into reconciliation.
		}
	}
}
