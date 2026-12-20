import { hasInterruptsOnly, isFailReason, squash } from "effect/Cause";
import { acquireUseRelease, andThen, runPromiseExit, succeed, tryPromise, uninterruptible } from "effect/Effect";
import { isFailure } from "effect/Exit";
import type { ReadonlyDeep } from "type-fest";

import type { CheckInput, CheckReport, ReadSnapshot, ToolCheckReport } from "../api/types.ts";
import type { OwnedFiles } from "../domain/owned-files.ts";
import { checkPreview } from "../domain/preview-check.ts";
import type { PreviewEvidence, PreviewView } from "../domain/preview-check.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";

interface CheckSource {
	readonly publication: ReadonlyDeep<ReadSnapshot>;
	readonly readLibraries: (id: string) => Promise<OwnedFiles | undefined>;
}

interface CheckResource {
	readonly close: () => Promise<void>;
}

interface CheckResources {
	active?: CheckResource;
	pin?: CheckResource;
}

export type RetainResource = (resource: CheckResource) => void;
type ReadCheckSource = (signal: Readonly<AbortSignal>, retain: RetainResource) => Promise<CheckSource>;

interface CheckBrowser extends CheckResource {
	readonly capture: (view: PreviewView, scroll: number) => Promise<PreviewEvidence>;
}

interface CheckImages extends CheckResource {
	readonly report: ToolCheckReport;
}

type CapturedReport = ReadonlyDeep<Exclude<CheckReport, { status: "unavailable" }>>;

export interface PreviewCheckHost {
	readonly deadline: () => { readonly signal: Readonly<AbortSignal>; readonly remaining: () => number };
	readonly open: (
		source: CheckSource,
		signal: Readonly<AbortSignal>,
		remaining: () => number,
		retain?: RetainResource,
	) => Promise<CheckBrowser>;
	readonly save: (report: CapturedReport, retain: RetainResource) => Promise<CheckImages>;
}

export class CheckUnavailableError extends Error {
	override readonly name = "CheckUnavailableError";
}

export class PreviewChecks {
	readonly #host: PreviewCheckHost;
	readonly #active = new Set<Promise<ToolCheckReport>>();
	readonly #resources = new Map<CheckResources, Error | undefined>();

	constructor(host: PreviewCheckHost) {
		this.#host = host;
	}

	async run(input: CheckInput, read: ReadCheckSource, signal: Readonly<AbortSignal>): Promise<ToolCheckReport> {
		signal.throwIfAborted();
		const deadline = this.#host.deadline();
		const combined = AbortSignal.any([signal, deadline.signal]);
		const task = this.#check(input, read, combined, deadline.remaining);
		this.#active.add(task);
		try {
			return await task;
		} catch (error) {
			if (
				deadline.signal.aborted &&
				combined.reason === deadline.signal.reason &&
				(error === deadline.signal.reason ||
					(error instanceof LockCancelledError && error.wasCancelledBy(deadline.signal.reason)))
			) {
				return {
					status: "unavailable",
					ref: input.ref,
					reason: "The browser did not finish the check within two minutes.",
				};
			}
			throw error;
		} finally {
			this.#active.delete(task);
		}
	}

	async #check(
		{ ref, scroll = 0 }: CheckInput,
		read: ReadCheckSource,
		signal: Readonly<AbortSignal>,
		remaining: () => number,
	): Promise<ToolCheckReport> {
		const resources: CheckResources = {};
		const open = async () => {
			signal.throwIfAborted();
			const source = await read(signal, (resource) => {
				resources.pin = resource;
			});
			signal.throwIfAborted();
			const browser = await this.#host.open(source, signal, remaining, (resource) => {
				resources.active = resource;
			});
			resources.active = browser;
			return browser;
		};
		const owner = acquireUseRelease(
			succeed(resources),
			() =>
				andThen(uninterruptible(tryPromise({ try: open, catch: errorCause })), (browser) =>
					tryPromise({
						try: () =>
							checkPreview(ref, (view) => {
								signal.throwIfAborted();
								return browser.capture(view, scroll);
							}),
						catch: errorCause,
					}),
				),
			(owned) => tryPromise({ try: () => this.#release(owned), catch: errorCause }),
		);
		const exit = await runPromiseExit(owner, { signal });
		if (isFailure(exit)) {
			if (hasInterruptsOnly(exit.cause)) {
				signal.throwIfAborted();
			}
			const failures = exit.cause.reasons.flatMap((reason) => (isFailReason(reason) ? [reason.error] : []));
			if (failures.length > 1) {
				throw new AggregateError(failures, "The browser check and its cleanup failed.", { cause: failures[0] });
			}
			const failure = errorCause(squash(exit.cause));
			if (failure instanceof CheckUnavailableError) {
				signal.throwIfAborted();
				return { status: "unavailable", ref, reason: failure.message };
			}
			throw failure;
		}
		signal.throwIfAborted();
		const images = await this.#save(exit.value);
		const saved = { active: images };
		if (signal.aborted) {
			await this.#release(saved);
			signal.throwIfAborted();
		}
		this.#resources.set(saved, undefined);
		return images.report;
	}

	async #save(report: CapturedReport): Promise<CheckImages> {
		let pending: CheckResource | undefined = undefined;
		try {
			return await this.#host.save(report, (resource) => {
				pending = resource;
			});
		} catch (error) {
			if (pending === undefined) {
				throw error;
			}
			const [cleanup] = await Promise.allSettled([this.#release({ active: pending })]);
			if (cleanup.status === "rejected") {
				throw new AggregateError(
					[errorCause(error), errorCause(cleanup.reason)],
					"Could not save or remove check images.",
					{ cause: error },
				);
			}
			throw error;
		}
	}

	async #release(resources: Readonly<CheckResources>): Promise<void> {
		try {
			await resources.active?.close();
		} catch (error) {
			const failure = errorCause(error);
			this.#resources.set(resources, failure);
			throw failure;
		}
		this.#resources.delete(resources);
		await resources.pin?.close();
	}

	get awaitingRetry(): boolean {
		return this.#resources.values().some((failure) => failure !== undefined);
	}

	async drain(): Promise<void> {
		const retry = new Set(this.#resources.keys());
		await Promise.allSettled(this.#active);
		const results = await Promise.allSettled(
			Array.from(this.#resources, ([resource, failure]) =>
				failure !== undefined && !retry.has(resource) ? Promise.reject(failure) : this.#release(resource),
			),
		);
		const errors = results.flatMap((result) => (result.status === "rejected" ? [errorCause(result.reason)] : []));
		if (errors.length > 0) {
			throw new AggregateError(errors, "Could not release the browser check resources.", { cause: errors[0] });
		}
	}
}
