import { isDeepStrictEqual } from "node:util";

import { parseIdentifier, parseVersionRef } from "../api/identifiers.ts";
import type { BindingSnapshot, OpenInput, OpenReceipt, Scope, VersionRef } from "../api/types.ts";
import type { ExactReviewDraftSelection } from "../domain/exact-review-draft.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import type { GalleryRead, SetGalleryResponseGuard } from "../server/gallery.ts";
import { InertPreviewError } from "../server/inert-preview.ts";
import type {
	CheckedPublishedReader,
	InertPreview,
	PreviousSource,
	ReadPreviousSource,
	StaticViewer,
} from "../server/inert-preview.ts";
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
import type { GalleryPage, GalleryQuery } from "./gallery-reads.ts";

const STATIC_PREVIEW_LAUNCH_TIMEOUT_MS = 5000;
type StaticPreviewLauncher = (url: string, signal: Readonly<AbortSignal>, requireCurrent: () => void) => Promise<void>;
type StaticPreviewLaunchScheduler = (expire: () => void, milliseconds: number) => () => void;
type StaticPreviewLaunchResult = "opened" | "cancelled" | Readonly<Error>;

export type StaticViewerOpenMode = "open" | "handoff";

interface StaticViewerOpen {
	readonly receipt: Promise<OpenReceipt>;
	readonly accept: () => void;
	readonly revoke: () => Promise<void>;
}

export interface StaticPreviewDependencies {
	readonly start: (
		ref: VersionRef,
		reader: CheckedPublishedReader,
		previousSource?: PreviousSource,
		selection?: ExactReviewDraftSelection,
	) => Promise<InertPreview>;
	readonly startGallery?: (scope: Scope, read: GalleryRead, isRequestActive?: () => boolean) => Promise<StaticViewer>;
	readonly viewerId: () => string;
	readonly reader?: (root: StoreRoot, scope: LockScope) => CheckedPublishedReader;
	/** A deferred launcher must recheck admission synchronously immediately before transferring the URL. */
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
	requireCurrent: () => void,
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
				return launch(url, opener.signal, requireCurrent);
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

export function staticOpenInput(value: unknown): { readonly target: OpenInput["target"]; readonly launch: boolean } {
	return validateInput(() => {
		const fields = fixedDataFields(value, [
			["target", "viewer"],
			["target", "viewer", "launch"],
		]);
		if (fields.get("viewer") !== "static" || (fields.has("launch") && typeof fields.get("launch") !== "boolean")) {
			throw new InputValidationError("Only static viewing is supported");
		}
		const target = fixedDataFields(fields.get("target"), [
			["kind", "bindingId"],
			["kind", "ref"],
			["kind", "scope"],
		]);
		const scope = target.get("scope");
		if (target.get("kind") === "gallery" && (scope === "session" || scope === "workspace" || scope === "global")) {
			return { target: { kind: "gallery", scope }, launch: fields.get("launch") === true };
		}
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
		throw new InputValidationError("Invalid static viewing target");
	});
}

function requireCanonicalGalleryUrl(url: unknown): void {
	if (
		typeof url !== "string" ||
		!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/p\/[0-9a-f]{64}\/gallery$/u.test(url) ||
		URL.parse(url)?.href !== url
	) {
		throw new InertPreviewError("The gallery starter returned an invalid IPv4 loopback URL.");
	}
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
			readonly readPreviousSource?: ReadPreviousSource;
			readonly readGallery: (
				query: GalleryQuery,
				setResponseGuard: SetGalleryResponseGuard,
				startupSignal?: Readonly<AbortSignal>,
			) => Promise<GalleryPage>;
		},
		dependencies: StaticPreviewDependencies,
		mode: StaticViewerOpenMode = "open",
	): StaticViewerOpen {
		const ready = Promise.withResolvers<OpenReceipt>();
		let unlaunched: OpenReceipt | undefined = undefined;
		const stopped = Promise.withResolvers<void>();
		// An accepted reader can outlive the originating run and caller.
		const startupCancellation = new AbortController();
		const startupSignal = AbortSignal.any([context.signal, startupCancellation.signal]);
		let preview: StaticViewer | undefined = undefined;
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
		const completeStartup = (): void => {
			pending = false;
			context.admissionSignal.removeEventListener("abort", cancelStartup);
		};
		const requireStartupAdmission = (): void => {
			context.requireAdmission();
			if (startupSignal.aborted) {
				throw new AuthoringAdmissionError("stale_runtime");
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
				const usePreview = async (
					start: () => Promise<StaticViewer>,
					selection?: { readonly refresh: () => Promise<void>; readonly binding: BindingSnapshot },
				): Promise<void> => {
					const failures: Error[] = [];
					try {
						context.requireAdmission();
						preview = await start();
						const { url } = preview;
						if (input.target.kind === "gallery") {
							requireCanonicalGalleryUrl(url);
						}
						const requireCurrent = (): void => {
							requireStartupAdmission();
							if (selection !== undefined) {
								context.requireSelection(selection.binding);
							}
						};
						if (selection !== undefined) {
							await selection.refresh();
						}
						const viewerId = dependencies.viewerId();
						requireCurrent();
						let launch: OpenReceipt["launch"] = "not-requested";
						if (input.launch) {
							launch = "failed";
							if (dependencies.launch !== undefined) {
								const handoff = await launchStaticPreview(
									dependencies.launch,
									url,
									startupSignal,
									requireCurrent,
									this.#scheduleLaunchTimeout,
								);
								if (handoff === "opened") {
									launch = "opened";
								} else if (
									handoff instanceof AuthoringAdmissionError ||
									handoff instanceof AuthoringCallCancelledError
								) {
									throw handoff;
								} else if (handoff !== "cancelled") {
									this.#diagnose(handoff);
								}
							}
						}
						if (selection !== undefined) {
							await selection.refresh();
						}
						const receipt: OpenReceipt = {
							viewerId,
							url,
							launch,
							execution: preview.execution,
						};
						requireCurrent();
						if (mode !== "open" && launch !== "opened") {
							unlaunched = receipt;
						} else {
							// Handoffs stay pending until the consumer accepts the result under its original authority.
							if (mode === "open") {
								completeStartup();
							}
							ready.resolve(receipt);
							await stopped.promise;
						}
					} catch (error) {
						failures.push(errorCause(error));
					}
					if (pending && input.target.kind === "gallery" && input.launch) {
						// The listener drains catalogue work admitted during the handoff.
						startupCancellation.abort();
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
							// Keep ownership and any version pin until a later drain closes the listener.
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
				};
				const { target } = input;
				if (target.kind === "gallery") {
					const { startGallery } = dependencies;
					if (startGallery === undefined) {
						throw new InputValidationError("Static gallery viewing is unavailable in this host");
					}
					if (!input.launch) {
						await usePreview(() => startGallery(target.scope, context.readGallery));
						return;
					}
					const requireRequestAdmission = (): void => {
						if (!pending) {
							return;
						}
						try {
							requireStartupAdmission();
						} catch (error) {
							// The detecting request is itself owned by the listener being drained.
							cancelStartup();
							throw error;
						}
					};
					const isRequestActive = (): boolean => {
						try {
							requireRequestAdmission();
							return true;
						} catch (error) {
							if (error instanceof AuthoringAdmissionError || error instanceof AuthoringCallCancelledError) {
								return false;
							}
							throw error;
						}
					};
					const read: GalleryRead = async (query, setResponseGuard) => {
						requireRequestAdmission();
						const result = await context.readGallery(query, setResponseGuard, pending ? startupSignal : undefined);
						requireRequestAdmission();
						return result;
					};
					await usePreview(() => startGallery(target.scope, read, isRequestActive));
					return;
				}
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
				const readPreviousSource = target.kind === "version" ? context.readPreviousSource : undefined;
				await new ActiveUses(store).use(
					admission,
					ref,
					(_pin, scope, previousRef) => {
						const start = () => {
							const reader = dependencies.reader?.(store, scope) ?? {
								readPublished: (read) => new PublishedReads(store).read(read, scope),
							};
							const previousSource =
								previousRef === undefined || readPreviousSource === undefined
									? undefined
									: { ref: previousRef, read: readPreviousSource };
							if (selected === undefined) {
								return dependencies.start(ref, reader, previousSource);
							}
							return dependencies.start(ref, reader, previousSource, {
								bindingId: selected.id,
								expectedBindingGeneration: selected.generation,
								ref,
							});
						};
						if (selected === undefined) {
							return usePreview(start);
						}
						return usePreview(start, {
							binding: selected,
							refresh: async () => {
								const currentBindings = await context.bindings(scope);
								const current = currentBindings.find((binding) => binding.id === selected.id);
								if (current?.generation !== selected.generation || !isDeepStrictEqual(current.selectedVersion, ref)) {
									throw new AuthoringAdmissionError("stale_runtime");
								}
							},
						});
					},
					{ includePreviousRef: readPreviousSource !== undefined },
				);
			}, startupSignal);
		});
		const completion = Promise.try(async () => {
			try {
				await task;
				if (unlaunched !== undefined) {
					context.requireAdmission();
					ready.resolve(unlaunched);
				}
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
		const waitForCleanupFailure = async (): Promise<never> => {
			throw await cleanupFailure.promise;
		};
		const waitForDrain = (): Promise<void> => Promise.race([completion, waitForCleanupFailure()]);
		this.#tasks.set(completion, () => {
			if (closeFailed) {
				closeFailed = false;
				cleanupFailure = Promise.withResolvers<Error>();
				retry.resolve();
			}
			return waitForDrain();
		});
		void Promise.allSettled([completion]);
		return {
			receipt: ready.promise,
			accept: () => {
				requireStartupAdmission();
				completeStartup();
			},
			revoke: () => {
				startupCancellation.abort();
				close();
				return waitForDrain();
			},
		};
	}

	async drain(): Promise<void> {
		const results = await Promise.allSettled([...this.#tasks.values()].map((drain) => drain()));
		const errors = results.filter((result) => result.status === "rejected").map((result) => errorCause(result.reason));
		if (errors.length > 0) {
			throw new AggregateError(errors, "Static viewer drainage failed");
		}
	}
}
