import { isDeepStrictEqual } from "node:util";

import { parseIdentifier, parseVersionRef } from "../api/identifiers.ts";
import type { BindingSnapshot, ContentTarget, OpenReceipt, VersionRef } from "../api/types.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import type { CheckedPublishedReader, InertPreview } from "../server/inert-preview.ts";
import { ActiveUses } from "../storage/active-uses.ts";
import { AtomicFileError } from "../storage/atomic-errors.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { PublishedReads } from "../storage/published-reads.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import {
	AuthoringAdmissionError,
	AuthoringCallCancelledError,
	AuthoringReadMissingError,
} from "./authoring-service.ts";
import type { AuthoringReadContext } from "./authoring-service.ts";

const STATIC_PREVIEW_LAUNCH_TIMEOUT_MS = 5000;
type StaticPreviewLauncher = (url: string, signal: Readonly<AbortSignal>) => Promise<void>;
type StaticPreviewLaunchScheduler = (expire: () => void, milliseconds: number) => () => void;
type StaticPreviewLaunchResult = "opened" | "cancelled" | Readonly<Error>;

export interface StaticPreviewDependencies {
	readonly start: (ref: VersionRef, reader: CheckedPublishedReader) => Promise<InertPreview>;
	readonly viewerId: () => string;
	readonly reader?: (root: StoreRoot, scope: LockScope) => CheckedPublishedReader;
	readonly launch?: StaticPreviewLauncher;
	readonly scheduleLaunchTimeout?: StaticPreviewLaunchScheduler;
}

export class StaticPreviewLaunchTimeoutError extends Error {
	override readonly name = "StaticPreviewLaunchTimeoutError";
	constructor() {
		super("Static viewer URL handoff deadline exceeded");
	}
}

async function launchStaticPreview(
	launch: StaticPreviewLauncher,
	url: string,
	startup: Readonly<AbortSignal>,
	schedule: StaticPreviewLaunchScheduler,
): Promise<StaticPreviewLaunchResult> {
	if (startup.aborted) {
		return "cancelled";
	}
	const opener = new AbortController();
	const interruption = Promise.withResolvers<"cancelled" | Readonly<StaticPreviewLaunchTimeoutError>>();
	const interrupt = (result: "cancelled" | Readonly<StaticPreviewLaunchTimeoutError>, reason: unknown): void => {
		if (!opener.signal.aborted) {
			// Queue the interruption before giving the callback a chance to reject in response to abort.
			interruption.resolve(result);
			opener.abort(reason);
		}
	};
	const cancel = (): void => {
		interrupt("cancelled", startup.reason);
	};
	startup.addEventListener("abort", cancel, { once: true });
	try {
		const handoff = (() => {
			try {
				return launch(url, opener.signal);
			} catch (error) {
				return Promise.reject(errorCause(error));
			}
		})();
		const completion = Promise.try(async (): Promise<StaticPreviewLaunchResult> => {
			// Race the original promise to preserve rejections already queued before cancellation.
			const waits = opener.signal.aborted ? [interruption.promise, handoff] : [handoff, interruption.promise];
			try {
				return (await Promise.race(waits)) ?? "opened";
			} catch (error) {
				return errorCause(error);
			}
		});
		const clear = opener.signal.aborted
			? undefined
			: schedule(() => {
					const error = new StaticPreviewLaunchTimeoutError();
					interrupt(error, error);
				}, STATIC_PREVIEW_LAUNCH_TIMEOUT_MS);
		try {
			return await completion;
		} finally {
			clear?.();
		}
	} finally {
		startup.removeEventListener("abort", cancel);
	}
}

export function staticOpenInput(value: unknown): { readonly target: ContentTarget; readonly launch: boolean } {
	return validateInput(() => {
		const fields = fixedDataFields(value, [
			["target", "viewer"],
			["target", "viewer", "launch"],
		]);
		if (fields.get("viewer") !== "static" || (fields.has("launch") && typeof fields.get("launch") !== "boolean")) {
			throw new InputValidationError("Only static content viewing is supported");
		}
		const target = fixedDataFields(fields.get("target"), [
			["kind", "bindingId"],
			["kind", "ref"],
		]);
		if (target.get("kind") === "binding" && target.has("bindingId")) {
			const id = parseIdentifier("binding", target.get("bindingId"));
			if (id.ok) {
				return { target: { kind: "binding", bindingId: id.value }, launch: fields.get("launch") === true };
			}
		}
		if (target.get("kind") === "version" && target.has("ref")) {
			const ref = parseVersionRef(target.get("ref"));
			if (ref.ok) {
				return { target: { kind: "version", ref: ref.value }, launch: fields.get("launch") === true };
			}
		}
		throw new InputValidationError("Invalid static content target");
	});
}

/** Tracks owned listener drainage only; ActiveUses remains the sole retention authority. */
export class StaticPreviews {
	readonly #tasks = new Map<Promise<void>, () => Promise<void>>();
	readonly #diagnose: (error: Readonly<Error>) => void;
	readonly #scheduleLaunchTimeout: StaticPreviewLaunchScheduler;
	constructor(diagnose: (error: Readonly<Error>) => void, scheduleLaunchTimeout: StaticPreviewLaunchScheduler) {
		this.#diagnose = diagnose;
		this.#scheduleLaunchTimeout = scheduleLaunchTimeout;
	}

	open(
		root: Promise<StoreRoot>,
		input: ReturnType<typeof staticOpenInput>,
		context: AuthoringReadContext & {
			readonly admissionSignal: Readonly<AbortSignal>;
			readonly requireAdmission: () => void;
			readonly requireSelection: (binding: BindingSnapshot) => void;
		},
		dependencies: StaticPreviewDependencies,
	): Promise<OpenReceipt> {
		const ready = Promise.withResolvers<OpenReceipt>();
		const stopped = Promise.withResolvers<void>();
		// The admitted reader can outlive startup; forward run and caller abort only until the receipt is ready.
		const startupCancellation = new AbortController();
		const startupSignal = AbortSignal.any([context.signal, startupCancellation.signal]);
		let preview: InertPreview | undefined = undefined;
		let closing: Promise<void> | undefined = undefined;
		let closeFailed = false;
		let cleanupFailure = Promise.withResolvers<Error>();
		let retry = Promise.withResolvers<void>();
		let pending = true;
		const close = (): void => {
			stopped.resolve();
			if (preview !== undefined) {
				closing ??= Promise.try(preview.close);
				void Promise.allSettled([closing]);
			}
		};
		const cancelStartup = (): void => {
			if (pending) {
				startupCancellation.abort();
				close();
			}
		};
		const startupFailure = (failure: unknown): Error => {
			const cause = errorCause(failure);
			if (
				pending &&
				startupSignal.aborted &&
				(cause instanceof LockCancelledError ||
					failure === startupSignal.reason ||
					(cause instanceof AtomicFileError && cause.kind === "cancelled" && cause.cause === startupSignal.reason))
			) {
				try {
					context.requireAdmission();
				} catch (error) {
					return errorCause(error);
				}
			}
			return cause;
		};
		context.signal.addEventListener("abort", close, { once: true });
		context.admissionSignal.addEventListener("abort", cancelStartup, { once: true });
		const task = Promise.try(async () => {
			context.requireAdmission();
			const store = await root;
			await store.run(async (admission) => {
				context.requireAdmission();
				const { target } = input;
				const bindings = target.kind === "binding" ? await context.bindings(admission) : [];
				const selected =
					target.kind === "binding" ? bindings.find((binding) => binding.id === target.bindingId) : undefined;
				if (target.kind === "binding" && selected?.selectedVersion === undefined) {
					throw new AuthoringReadMissingError(selected === undefined ? "binding" : "selected-version");
				}
				const ref = target.kind === "version" ? target.ref : selected?.selectedVersion;
				if (ref === undefined) {
					throw new AuthoringReadMissingError("selected-version");
				}
				await new ActiveUses(store).use(admission, ref, async (_pin, scope) => {
					const failures: Error[] = [];
					try {
						context.requireAdmission();
						const reader = dependencies.reader?.(store, scope) ?? {
							readPublished: (read) => new PublishedReads(store).read(read, scope),
						};
						preview = await dependencies.start(ref, reader);
						const requireSelection = async (): Promise<void> => {
							if (target.kind === "binding") {
								const currentBindings = await context.bindings(scope);
								const current = currentBindings.find((binding) => binding.id === target.bindingId);
								if (current?.generation !== selected?.generation || !isDeepStrictEqual(current?.selectedVersion, ref)) {
									throw new AuthoringAdmissionError("stale_runtime");
								}
							}
						};
						const requireCurrent = (): void => {
							context.requireAdmission();
							if (selected !== undefined) {
								context.requireSelection(selected);
							}
						};
						await requireSelection();
						const viewerId = dependencies.viewerId();
						requireCurrent();
						let launch: OpenReceipt["launch"] = "not-requested";
						if (input.launch) {
							launch = "failed";
							if (dependencies.launch !== undefined) {
								const handoff = await launchStaticPreview(
									dependencies.launch,
									preview.url,
									startupSignal,
									this.#scheduleLaunchTimeout,
								);
								if (handoff === "opened") {
									launch = "opened";
								} else if (handoff !== "cancelled") {
									this.#diagnose(handoff);
								}
							}
						}
						await requireSelection();
						const receipt: OpenReceipt = {
							viewerId,
							url: preview.url,
							launch,
							execution: preview.execution,
						};
						requireCurrent();
						pending = false;
						context.admissionSignal.removeEventListener("abort", cancelStartup);
						ready.resolve(receipt);
						await stopped.promise;
					} catch (error) {
						failures.push(errorCause(error));
					}
					close();
					let reported = false;
					const cleanup = async (): Promise<void> => {
						try {
							await closing;
						} catch (error) {
							const causes = [...failures.map((failure) => startupFailure(failure)), errorCause(error)];
							const failure =
								causes.length > 1
									? new AggregateError(causes, "Static viewer startup and cleanup failed", { cause: causes[0] })
									: errorCause(error);
							ready.reject(failure);
							this.#diagnose(failure);
							reported = true;
							closeFailed = true;
							cleanupFailure.resolve(failure);
							// Keep the admitted callback and its pin alive until a later drain retries closure successfully.
							await retry.promise;
							retry = Promise.withResolvers<void>();
							closing = undefined;
							close();
							await cleanup();
						}
					};
					await cleanup();
					if (reported) {
						return;
					}
					const [failure] = failures;
					if (failure !== undefined) {
						throw failure;
					}
				});
			}, startupSignal);
		});
		const completion = Promise.try(async () => {
			try {
				await task;
			} catch (error) {
				// Normalise after scope drainage so joined storage failures retain their identity during unwinding.
				const cause = startupFailure(error);
				ready.reject(cause);
				if (
					pending &&
					(cause instanceof AuthoringAdmissionError ||
						cause instanceof AuthoringCallCancelledError ||
						cause instanceof LockCancelledError)
				) {
					return;
				}
				this.#diagnose(cause);
				throw cause;
			} finally {
				context.signal.removeEventListener("abort", close);
				context.admissionSignal.removeEventListener("abort", cancelStartup);
				this.#tasks.delete(completion);
			}
		});
		this.#tasks.set(completion, async () => {
			if (closeFailed) {
				closeFailed = false;
				cleanupFailure = Promise.withResolvers<Error>();
				retry.resolve();
			}
			await Promise.race([
				completion,
				cleanupFailure.promise.then((error) => {
					throw error;
				}),
			]);
		});
		void Promise.allSettled([completion]);
		return ready.promise;
	}

	async drain(): Promise<void> {
		const results = await Promise.allSettled([...this.#tasks.values()].map((drain) => drain()));
		const errors = results.filter((result) => result.status === "rejected").map((result) => errorCause(result.reason));
		if (errors.length > 0) {
			throw new AggregateError(errors, "Static viewer drainage failed");
		}
	}
}
