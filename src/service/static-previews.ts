import { isDeepStrictEqual } from "node:util";

import { hasInterruptsOnly, squash } from "effect/Cause";
import { await as awaitDeferred, doneUnsafe, makeUnsafe } from "effect/Deferred";
import type { Deferred } from "effect/Deferred";
import {
	acquireUseRelease,
	andThen,
	as,
	never,
	repeat,
	runPromiseExit,
	exit as outcome,
	tryPromise,
	uninterruptible,
	void as unit,
} from "effect/Effect";
import { isFailure } from "effect/Exit";
import type { Exit } from "effect/Exit";
import type { ReadonlyDeep } from "type-fest";

import { parseIdentifier, parseVersionRef } from "../api/identifiers.ts";
import type { BindingSnapshot, OpenInput, OpenReceipt, Scope, VersionRef } from "../api/types.ts";
import type { ExactReviewDraftSelection } from "../domain/exact-review-draft.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import type { OpenFollowing, ReadFollowing } from "../server/following.ts";
import type { GalleryOpen, GalleryRead, SetGalleryResponseGuard } from "../server/gallery.ts";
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
import { errorCause, LockCancelledError, StorageIoError } from "../storage/errors.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { LibraryBundles } from "../storage/library-bundles.ts";
import { PublishedReads } from "../storage/published-reads.ts";
import { TreeVerificationError } from "../storage/sealed-tree.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import {
	AuthoringAdmissionError,
	AuthoringCallCancelledError,
	AuthoringReadMissingError,
} from "./authoring-service.ts";
import type { AuthoringReadContext } from "./authoring-service.ts";
import type { GalleryPage, GalleryQuery } from "./gallery-reads.ts";

const STATIC_PREVIEW_LAUNCH_TIMEOUT_MS = 5000;
export type StaticPreviewSender = (url: string, requireCurrent: () => void) => { readonly completion: Promise<void> };
type PrepareLaunch = (signal: Readonly<AbortSignal>) => StaticPreviewSender | Promise<StaticPreviewSender>;
type StaticPreviewTransfer = (signal: Readonly<AbortSignal>, send: () => Promise<void>) => Promise<void>;
type StaticPreviewLaunchScheduler = (expire: () => void, milliseconds: number) => () => void;
type StaticPreviewLaunchResult = "opened" | "cancelled" | Readonly<Error>;

export type StaticViewerOpenMode = "open" | "handoff";

export interface StaticViewerOpen {
	readonly receipt: Promise<OpenReceipt>;
	readonly viewer: OpenViewer | undefined;
	readonly accept: () => void;
	readonly revoke: () => Promise<void>;
}

export interface StaticPreviewDependencies {
	readonly start: (
		ref: VersionRef,
		reader: CheckedPublishedReader & { readonly readFollowing?: ReadFollowing; readonly openFollowing?: OpenFollowing },
		previousSource?: PreviousSource,
		selection?: ExactReviewDraftSelection,
	) => Promise<InertPreview>;
	readonly startGallery?: (
		scope: Scope,
		read: GalleryRead,
		isRequestActive?: () => boolean,
		open?: GalleryOpen,
	) => Promise<StaticViewer>;
	readonly viewerId: () => string;
	readonly now?: () => Date;
	readonly reader?: (root: StoreRoot, scope: LockScope) => CheckedPublishedReader;
	/** Transfer the URL synchronously in the returned function. Pi waits for completion outside the binding lock. */
	readonly prepareLaunch?: PrepareLaunch;
	readonly scheduleLaunchTimeout?: StaticPreviewLaunchScheduler;
	readonly scheduleCloseRetry?: (retry: () => Promise<void>, milliseconds: number) => void;
}

export class StaticPreviewLaunchTimeoutError extends Error {
	override readonly name = "StaticPreviewLaunchTimeoutError";
	constructor() {
		super("Static viewer URL handoff deadline exceeded");
	}
}

async function launchStaticPreview(
	prepareLaunch: PrepareLaunch,
	url: string,
	startup: Readonly<AbortSignal>,
	requireCurrent: () => void,
	schedule: StaticPreviewLaunchScheduler,
	withTransfer?: StaticPreviewTransfer,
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
		const sendUrl = (send: StaticPreviewSender) => {
			const transfer = () => {
				opener.signal.throwIfAborted();
				requireCurrent();
				return send(url, requireCurrent).completion;
			};
			return withTransfer === undefined ? transfer() : withTransfer(opener.signal, transfer);
		};
		const completion = Promise.try(async (): Promise<StaticPreviewLaunchResult> => {
			try {
				const prepared = prepareLaunch(opener.signal);
				const send = typeof prepared === "function" ? prepared : await Promise.race([prepared, interruption.promise]);
				if (typeof send !== "function") {
					return send;
				}
				const handoff = sendUrl(send);
				// Race the original promise to preserve rejections already queued before cancellation.
				const waits = opener.signal.aborted ? [interruption.promise, handoff] : [handoff, interruption.promise];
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

type StartupError =
	| AuthoringAdmissionError
	| AuthoringCallCancelledError
	| InertPreviewError
	| LockCancelledError
	| StorageIoError
	| TreeVerificationError
	| AtomicFileError;

function expectedStartupError(error: unknown): StartupError {
	if (
		error instanceof AuthoringAdmissionError ||
		error instanceof AuthoringCallCancelledError ||
		error instanceof InertPreviewError ||
		error instanceof LockCancelledError ||
		error instanceof StorageIoError ||
		error instanceof TreeVerificationError ||
		error instanceof AtomicFileError
	) {
		return error;
	}
	throw errorCause(error);
}

export interface OpenViewer {
	readonly openedAt: string;
	readonly access: "read-only" | "comment-controls";
	readonly target: Scope | (VersionRef & { readonly title: string });
}

export class ViewerCloseError extends Error {
	override readonly name = "ViewerCloseError";
	readonly retryable: boolean;

	constructor(retryable: boolean, cause: Readonly<Error>) {
		super(retryable ? "Viewer listener failed to close" : "Viewer cleanup failed after the listener closed", { cause });
		this.retryable = retryable;
	}
}

class ViewerDrain {
	#accepted:
		| {
				readonly viewer: OpenViewer;
				readonly cancellation: ReadonlyDeep<AbortController>;
				readonly owner: Readonly<AbortSignal>;
		  }
		| undefined;
	#attempt = Promise.withResolvers<Error | undefined>();
	#retry: Deferred<void> | undefined;
	#closing: Promise<void> | undefined;
	#detach: (() => void) | undefined;

	accept(viewer: OpenViewer, cancellation: ReadonlyDeep<AbortController>, owner: Readonly<AbortSignal>): void {
		this.#accepted = { viewer, cancellation, owner };
	}

	get viewer(): OpenViewer | undefined {
		if (this.#accepted === undefined || this.#accepted.owner.aborted) {
			return undefined;
		}
		const { cancellation, viewer } = this.#accepted;
		return cancellation.signal.aborted && !this.awaitingRetry ? undefined : viewer;
	}

	close(): Promise<void> {
		this.#accepted?.cancellation.abort();
		return this.drain();
	}

	watch(viewer: StaticViewer, signal: Readonly<AbortSignal>): void {
		// A gallery request can revoke its own listener before it dispatches the response.
		const revoke = (): void => {
			this.#closing = Promise.try(viewer.close);
			void Promise.allSettled([this.#closing]);
		};
		signal.addEventListener("abort", revoke, { once: true });
		this.#detach = () => {
			signal.removeEventListener("abort", revoke);
		};
	}

	release(viewer: StaticViewer, report: (error: Readonly<Error>) => Error) {
		this.#detach?.();
		const close = tryPromise({
			try: () => this.#closing ?? viewer.close(),
			catch: (error) => {
				if (error instanceof AggregateError || error instanceof InertPreviewError) {
					return error;
				}
				throw errorCause(error);
			},
		});
		// Even a defective closer must retain the version until a later drain succeeds.
		return repeat(outcome(close), {
			while: (result) => {
				if (!isFailure(result)) {
					return false;
				}
				this.#closing = undefined;
				const next = makeUnsafe<void>();
				this.#retry = next;
				const failure = errorCause(squash(result.cause));
				this.#attempt.resolve(report(failure));
				return as(awaitDeferred(next), true);
			},
		});
	}

	async complete(completion: Promise<void>): Promise<void> {
		// Racing each retry against completion would retain every failed attempt until the listener closes.
		const [result] = await Promise.allSettled([completion]);
		this.#attempt.resolve(result.status === "rejected" ? errorCause(result.reason) : undefined);
	}

	async wait(): Promise<void> {
		const failure = await this.#attempt.promise;
		if (failure !== undefined) {
			throw failure;
		}
	}

	get awaitingRetry(): boolean {
		return this.#retry !== undefined;
	}

	drain(): Promise<void> {
		if (this.#retry !== undefined) {
			const next = this.#retry;
			this.#retry = undefined;
			this.#attempt = Promise.withResolvers<Error | undefined>();
			doneUnsafe(next, unit);
		}
		return this.wait();
	}
}

export class StaticPreviews {
	readonly #tasks = new Set<ViewerDrain>();
	readonly #now: () => Date;
	readonly #diagnose: (error: Readonly<Error>) => void;
	readonly #scheduleLaunchTimeout: StaticPreviewLaunchScheduler;
	constructor(
		diagnose: (error: Readonly<Error>) => void,
		scheduleLaunchTimeout: StaticPreviewLaunchScheduler,
		now: () => Date,
	) {
		this.#now = now;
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
			readonly withTransfer?: StaticPreviewTransfer;
			readonly openFollowing: (opening: BindingSnapshot) => OpenFollowing;
			readonly follow: (binding: BindingSnapshot, viewerSignal: Readonly<AbortSignal>) => ReadFollowing;
			readonly readPreviousSource?: ReadPreviousSource;
			readonly openGalleryVersion: GalleryOpen;
			readonly readGallery: (
				query: GalleryQuery,
				setResponseGuard: SetGalleryResponseGuard,
				viewerSignal: Readonly<AbortSignal>,
			) => Promise<GalleryPage>;
		},
		dependencies: StaticPreviewDependencies,
		mode: StaticViewerOpenMode = "open",
	): StaticViewerOpen {
		const ready = Promise.withResolvers<OpenReceipt>();
		let unlaunched: OpenReceipt | undefined = undefined;
		const drain = new ViewerDrain();
		// An accepted reader can outlive the originating run and caller.
		const startupCancellation = new AbortController();
		const startupSignal = AbortSignal.any([context.signal, startupCancellation.signal]);
		let phase: "starting" | { readonly requireCurrent: () => void; readonly viewer: OpenViewer } | "accepted" =
			"starting";
		const cancelStartup = (): void => {
			if (phase !== "accepted") {
				startupCancellation.abort();
			}
		};
		const completeStartup = (viewer: OpenViewer): void => {
			drain.accept(viewer, startupCancellation, context.signal);
			phase = "accepted";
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
				phase !== "accepted" &&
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
		context.admissionSignal.addEventListener("abort", cancelStartup, { once: true });
		const task = Promise.try(async () => {
			context.requireAdmission();
			const store = await root;
			await store.run(async (admission) => {
				context.requireAdmission();
				const usePreview = async (
					start: () => Promise<StaticViewer>,
					viewerTarget: OpenViewer["target"],
					selection?: { readonly refresh: () => Promise<void>; readonly binding: BindingSnapshot },
				): Promise<void> => {
					requireStartupAdmission();
					const prepare = async (preview: StaticViewer): Promise<void> => {
						requireStartupAdmission();
						drain.watch(preview, startupSignal);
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
							requireStartupAdmission();
						}
						const viewerId = dependencies.viewerId();
						requireCurrent();
						let launch: OpenReceipt["launch"] = "not-requested";
						if (input.launch) {
							launch = "failed";
							if (dependencies.prepareLaunch !== undefined) {
								const handoff = await launchStaticPreview(
									dependencies.prepareLaunch,
									url,
									startupSignal,
									requireCurrent,
									this.#scheduleLaunchTimeout,
									context.withTransfer,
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
						if (mode === "handoff" && input.target.kind === "gallery" && launch !== "opened") {
							unlaunched = receipt;
						} else {
							// Handoffs stay pending until the consumer accepts the result under its original authority.
							phase = {
								requireCurrent,
								viewer: {
									target: viewerTarget,
									openedAt: this.#now().toISOString(),
									access: preview.commentControls === true ? "comment-controls" : "read-only",
								},
							};
							if (mode === "open") {
								completeStartup(phase.viewer);
							}
							ready.resolve(receipt);
						}
					};
					const failureOf = (exit: ReadonlyDeep<Exit<void, Error>>): Error | undefined => {
						if (!isFailure(exit)) {
							return undefined;
						}
						if (!hasInterruptsOnly(exit.cause)) {
							return errorCause(squash(exit.cause));
						}
						if (phase === "starting" && unlaunched === undefined) {
							try {
								requireStartupAdmission();
							} catch (error) {
								return errorCause(error);
							}
						}
						return undefined;
					};
					let reported = false;
					const owner = acquireUseRelease(
						tryPromise({ try: start, catch: expectedStartupError }),
						(viewer) =>
							andThen(
								// The storage scope must join binding reads even if the caller has already cancelled.
								uninterruptible(tryPromise({ try: () => prepare(viewer), catch: expectedStartupError })),
								() => (unlaunched === undefined ? never : unit),
							),
						(viewer, exit) => {
							const failure = failureOf(exit);
							const startup = failure === undefined ? undefined : startupFailure(failure);
							if (phase !== "accepted" && input.target.kind === "gallery" && input.launch) {
								startupCancellation.abort();
							}
							return drain.release(viewer, (cleanup) => {
								const combined =
									startup === undefined
										? cleanup
										: new AggregateError([startup, cleanup], "Static viewer startup and cleanup failed", {
												cause: startup,
											});
								reported = true;
								ready.reject(combined);
								this.#diagnose(combined);
								return combined;
							});
						},
					);
					const exit = await runPromiseExit(owner, { signal: startupSignal });
					if (!reported) {
						const failure = failureOf(exit);
						if (failure !== undefined) {
							throw failure;
						}
					}
				};
				const { target } = input;
				if (target.kind === "gallery") {
					const { startGallery } = dependencies;
					if (startGallery === undefined) {
						throw new InputValidationError("Static gallery viewing is unavailable in this host");
					}
					const readGallery: GalleryRead = (query, guard) => context.readGallery(query, guard, startupSignal);
					if (!input.launch) {
						await usePreview(
							() => startGallery(target.scope, readGallery, undefined, context.openGalleryVersion),
							target.scope,
						);
						return;
					}
					const requireRequestAdmission = (): void => {
						if (phase === "accepted") {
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
						const result = await readGallery(query, setResponseGuard);
						requireRequestAdmission();
						return result;
					};
					await usePreview(
						() => startGallery(target.scope, read, isRequestActive, context.openGalleryVersion),
						target.scope,
					);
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
					(pin, scope, previousRef, title) => {
						const start = () => {
							const reader: CheckedPublishedReader = dependencies.reader?.(store, scope) ?? {
								readPublished: (read) => new PublishedReads(store).read(read, scope),
								readLibraries: (id) => {
									if (id !== pin.libraryBundleId) {
										return Promise.reject(new InputValidationError("Library bundle does not match the pinned version"));
									}
									return new LibraryBundles(store).readExisting(id, scope);
								},
							};
							const previousSource =
								previousRef === undefined || readPreviousSource === undefined
									? undefined
									: { ref: previousRef, read: readPreviousSource };
							if (selected === undefined) {
								return dependencies.start(ref, reader, previousSource);
							}
							const readFollowing = context.follow(selected, startupSignal);
							const openFollowing = context.openFollowing(selected);
							return dependencies.start(ref, { ...reader, readFollowing, openFollowing }, previousSource, {
								bindingId: selected.id,
								expectedBindingGeneration: selected.generation,
								ref,
							});
						};
						const viewer = { ...ref, title };
						if (selected === undefined) {
							return usePreview(start, viewer);
						}
						return usePreview(start, viewer, {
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
					phase !== "accepted" &&
					(cause instanceof AuthoringAdmissionError ||
						cause instanceof AuthoringCallCancelledError ||
						cause instanceof LockCancelledError)
				) {
					return;
				}
				this.#diagnose(cause);
				throw cause;
			} finally {
				context.admissionSignal.removeEventListener("abort", cancelStartup);
				this.#tasks.delete(drain);
			}
		});
		this.#tasks.add(drain);
		void drain.complete(completion);
		return {
			receipt: ready.promise,
			get viewer() {
				return typeof phase === "object" ? phase.viewer : drain.viewer;
			},
			accept: () => {
				if (typeof phase === "string") {
					throw new AuthoringAdmissionError("stale_runtime");
				}
				phase.requireCurrent();
				completeStartup(phase.viewer);
			},
			revoke: () => {
				startupCancellation.abort();
				return drain.wait();
			},
		};
	}

	viewers() {
		return this.#tasks
			.values()
			.map((task) => task.viewer)
			.filter((viewer) => viewer !== undefined);
	}

	async close(viewer: OpenViewer): Promise<boolean> {
		const task = this.#tasks.values().find((candidate) => candidate.viewer === viewer);
		if (task === undefined) {
			return false;
		}
		try {
			await task.close();
			return true;
		} catch (error) {
			throw new ViewerCloseError(task.awaitingRetry, errorCause(error));
		}
	}

	get awaitingRetry(): boolean {
		return this.#tasks.values().some((drain) => drain.awaitingRetry);
	}

	async drain(): Promise<void> {
		const results = await Promise.allSettled(this.#tasks.values().map((drain) => drain.drain()));
		const errors = results.filter((result) => result.status === "rejected").map((result) => errorCause(result.reason));
		if (errors.length > 0) {
			throw new AggregateError(errors, "Static viewer drainage failed");
		}
	}
}
