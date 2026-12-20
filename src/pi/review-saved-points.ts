import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import type { ReviewAncestryPoint, ReviewSavedFile, ReviewSavedPoint } from "../domain/exact-review-draft.ts";
import type { PiProjectedBinding } from "./active-branch-binding-projection.ts";
import type { PiRegistryBranch, PiRegistryContext } from "./registry-append.ts";
import { referenceType } from "./registry-reference.ts";
import type { PiSavedPointIo } from "./saved-point-io.ts";
import {
	checkedPiAncestry,
	observePiSavedPoint,
	PiSavedPointError,
	PiSavedPointCache,
	pinPiSavedPointFile,
} from "./saved-point.ts";
import type { PiSavedPointRecheck } from "./saved-point.ts";

export interface ReviewPointProof {
	readonly point: ReviewSavedPoint;
	readonly ancestors: Iterable<ReviewAncestryPoint>;
	readonly recheck: PiSavedPointRecheck;
}

export function canSelectPointDirectly(entry: ReadonlyDeep<SessionEntry> | undefined): boolean {
	if (entry === undefined || entry.type === "usage" || entry.type === "custom_message") {
		return false;
	}
	if (entry.type !== "message") {
		return true;
	}
	const { message } = entry;
	if (message.role !== "assistant") {
		return message.role !== "user";
	}
	return (
		(Boolean(message.stopReason) && message.stopReason !== "stop" && message.stopReason !== "toolUse") ||
		message.content.some((content) => content.type === "text" && content.text.trim().length > 0)
	);
}

function bindingAncestors(ancestors: Iterable<ReviewAncestryPoint>, entryId: string): Iterable<ReviewAncestryPoint> {
	return Object.freeze({
		*[Symbol.iterator]() {
			let selected = false;
			for (const point of ancestors) {
				if (point.leafId === entryId) {
					selected = true;
				}
				if (selected) {
					yield point;
				}
			}
		},
	});
}

export class ReviewSavedPointUnavailableError extends Error {
	override readonly name = "ReviewSavedPointUnavailableError";
	constructor(options?: Readonly<ErrorOptions>) {
		super("The exact persisted Pi point for the private draft could not be verified", options);
	}
}

export function boundedReviewBranch({ sessionManager }: PiRegistryContext): PiRegistryBranch {
	try {
		const leafId = sessionManager.getLeafId();
		return {
			sessionId: sessionManager.getSessionId(),
			leafId,
			entries: checkedPiAncestry(sessionManager, leafId),
		};
	} catch (error) {
		throw savedPointFailure(error);
	}
}

/** File identity survives tree epochs; the authority to use a draft does not. */
export class PiReviewSavedPoints {
	readonly #active: () => ExtensionContext["sessionManager"];
	readonly #io: PiSavedPointIo;
	readonly #cache = new PiSavedPointCache();
	#file: ReviewSavedFile | undefined;
	#failure: PiSavedPointError | undefined;

	constructor(active: () => ExtensionContext["sessionManager"], io: PiSavedPointIo) {
		this.#active = active;
		this.#io = io;
	}

	pin(): void {
		if (this.#file || this.#failure) {
			return;
		}
		const manager = this.#active();
		const path = manager.getSessionFile();
		if (path === undefined) {
			return;
		}
		try {
			this.#file = pinPiSavedPointFile(path, this.#io);
			// Pi flushes a persistent session synchronously when it gets a user or assistant message.
			if (
				!this.#file &&
				manager
					.getEntries()
					.some(
						(entry) =>
							entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"),
					)
			) {
				this.#failure = new PiSavedPointError("file-changed");
			}
		} catch (error) {
			if (!(error instanceof PiSavedPointError)) {
				throw error;
			}
			this.#failure = error;
		}
	}

	async observe(
		signal: Readonly<AbortSignal>,
		selection?: Pick<PiProjectedBinding, "entryId" | "reference"> | { readonly receipt: ReviewAncestryPoint },
		observationSignal?: Readonly<AbortSignal>,
	): Promise<ReviewPointProof> {
		this.pin();
		if (!this.#file) {
			throw new ReviewSavedPointUnavailableError(this.#failure ? { cause: this.#failure } : undefined);
		}
		const selected = selection && "entryId" in selection ? selection : undefined;
		const saved: { proof?: ReviewPointProof } = {};
		try {
			await observePiSavedPoint(this.#active, this.#io, {
				signal,
				...(observationSignal === undefined ? {} : { observationSignal }),
				expectedFile: this.#file,
				cache: this.#cache,
				...(selection && "receipt" in selection ? { feedbackOrigin: selection.receipt } : {}),
				...(selected
					? {
							expectedCustomEntry: {
								id: selected.entryId,
								customType: referenceType(selected.reference),
								data: selected.reference,
							},
						}
					: {}),
				atFence: ({ file, point }, recheck, ancestors) => {
					saved.proof = {
						point: { file, point },
						ancestors: selected ? bindingAncestors(ancestors, selected.entryId) : ancestors,
						recheck: (feedback): undefined => {
							try {
								recheck(feedback);
							} catch (error) {
								throw savedPointFailure(error);
							}
						},
					};
				},
			});
		} catch (error) {
			throw savedPointFailure(error);
		}
		if (!saved.proof) {
			throw new ReviewSavedPointUnavailableError();
		}
		return saved.proof;
	}
}

function savedPointFailure(error: unknown): unknown {
	return error instanceof PiSavedPointError && error.kind !== "cancelled"
		? new ReviewSavedPointUnavailableError({ cause: error })
		: error;
}
