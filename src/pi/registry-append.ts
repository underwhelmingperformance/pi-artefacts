// Node 24.15 supports Error.isError; TypeScript's ES2025 library does not declare it.
/// <reference lib="esnext.error" />

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";

import type { OperationOrigin, RegistryStatus } from "../api/types.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import {
	BINDING_MUTATION_REFERENCE_TYPE,
	PUBLICATION_REFERENCE_TYPE,
	readRegistryReference,
	referenceType,
} from "./registry-reference.ts";
import type { PiRegistryReference } from "./registry-reference.ts";

export interface PiRegistryBranch {
	readonly sessionId: string;
	readonly leafId: string | null;
	readonly entries: readonly {
		readonly id: string;
		readonly parentId: string | null;
		readonly type: string;
		readonly customType?: string;
		readonly data?: unknown;
	}[];
}

/** Session-managed entry evidence, possibly on an abandoned branch; not a disk-flush acknowledgement. */
export interface PiRegistryObservation {
	readonly sessionId: string;
	readonly entryId: string;
	readonly parentId: string | null;
}

/** Transient diagnostics are not part of the serialised RegistryStatus. */
export class PiRegistryAttemptError extends Error {
	override readonly name = "PiRegistryAttemptError";
	override readonly cause: Error;
	readonly stage: "validate" | "append" | "observe";
	constructor(stage: PiRegistryAttemptError["stage"], cause: Readonly<Error>) {
		super("Pi publication registry attempt failed", { cause });
		this.stage = stage;
		this.cause = cause;
	}
}

/** Pending can retain commit evidence after a subscriber moves the leaf or invalidates the active SDK context. */
export interface PiRegistryAttempt {
	readonly registry: RegistryStatus;
	readonly observation?: PiRegistryObservation;
	readonly error?: PiRegistryAttemptError;
}

/** Must synchronously check original ancestry and the complete current successor, including generation,
 * draft and feedback routing. A missing origin anchor does not relax that obligation. Must not mutate Pi.
 */
export type PiRegistryAuthority<Result> = (
	origin: OperationOrigin,
	result: Result,
	branch: PiRegistryBranch,
) => boolean;

export type PiRegistryContext = Readonly<Pick<ExtensionContext, "sessionManager" | "isIdle">> & {
	readonly signal: Readonly<AbortSignal> | undefined;
};

function errorCause(value: unknown): Error {
	return Error.isError(value) ? value : new Error("Pi threw a non-Error value", { cause: value });
}

function pending(
	recordId: string,
	reason: "transition" | "stale-branch" | "append-failed" | "unrecorded",
): RegistryStatus {
	return { status: "pending", recordId, reason };
}

export function* registryReferences(branch: PiRegistryBranch) {
	for (const entry of branch.entries) {
		if (
			entry.type !== "custom" ||
			(entry.customType !== PUBLICATION_REFERENCE_TYPE && entry.customType !== BINDING_MUTATION_REFERENCE_TYPE)
		) {
			continue;
		}
		const candidate = readRegistryReference(entry.customType, entry.data);
		if (candidate.operation.sessionId !== branch.sessionId) {
			continue;
		}
		yield { entry, reference: candidate };
	}
}

function observe(
	branch: PiRegistryBranch,
	reference: PiRegistryReference,
	onObservation?: (observation: PiRegistryObservation) => void,
): PiRegistryObservation | undefined {
	let observation: PiRegistryObservation | undefined = undefined;
	for (const { entry, reference: candidate } of registryReferences(branch)) {
		if (
			observation === undefined &&
			candidate.kind === reference.kind &&
			candidate.recordId === reference.recordId &&
			candidate.operation.storageId === reference.operation.storageId &&
			candidate.operation.sessionId === reference.operation.sessionId &&
			candidate.operation.consumerId === reference.operation.consumerId &&
			candidate.operation.operationId === reference.operation.operationId
		) {
			observation = { sessionId: branch.sessionId, entryId: entry.id, parentId: entry.parentId };
			onObservation?.(observation);
		}
	}
	return observation;
}

function recorded(recordId: string): RegistryStatus {
	return { status: "recorded", recordId, persistence: "session-managed" };
}

function entryCount(manager: ExtensionContext["sessionManager"]): number {
	return manager instanceof SessionManager ? manager.getEntryCount() : manager.getEntries().length;
}

function appendedEntries(
	manager: ExtensionContext["sessionManager"],
	parentId: string | null,
	before: number,
	submitted: PiRegistryReference,
): PiRegistryBranch["entries"] {
	const added = entryCount(manager) - before;
	if (added <= 0) {
		return [];
	}
	// Pi 1.10 stores the submitted object itself. An older sibling can contain identical serialised data.
	const leaf = manager.getLeafEntry();
	if (added === 1 && leaf?.type === "custom" && leaf.parentId === parentId && leaf.data === submitted) {
		return [leaf];
	}

	// A subscriber can reload the file or append siblings and restore the leaf before appendEntry returns.
	return manager
		.getEntries()
		.slice(-added)
		.filter((entry) => entry.parentId === parentId);
}

export class PiRegistryInspection {
	readonly #ctx: PiRegistryContext;
	readonly #lifetime: Readonly<AbortSignal>;
	readonly #signal: Readonly<AbortSignal> | undefined;
	readonly #admittedSignal: Readonly<AbortSignal> | undefined;
	readonly sessionId: string;

	constructor(ctx: PiRegistryContext, lifetime: Readonly<AbortSignal>, admittedSignal?: Readonly<AbortSignal>) {
		this.#ctx = ctx;
		this.#lifetime = lifetime;
		this.#signal = ctx.signal;
		this.#admittedSignal = admittedSignal;
		this.sessionId = ctx.sessionManager.getSessionId();
	}

	status(
		recordId: string,
		observed: boolean | undefined,
		origin: OperationOrigin,
		branch: PiRegistryBranch,
		anchors?: ReadonlySet<string>,
	): RegistryStatus {
		if (branch.sessionId !== this.sessionId || origin.sessionId !== this.sessionId) {
			return pending(recordId, "stale-branch");
		}
		if (observed === undefined) {
			return pending(recordId, "unrecorded");
		}
		if (observed) {
			return recorded(recordId);
		}
		return pending(recordId, this.unsafe(origin, branch, anchors) ?? "unrecorded");
	}

	unsafe(
		origin: OperationOrigin,
		branch: PiRegistryBranch,
		anchors?: ReadonlySet<string>,
	): "transition" | "stale-branch" | undefined {
		const anchor = origin.anchorEntryId;
		if (
			this.#lifetime.aborted ||
			this.#signal?.aborted === true ||
			this.#admittedSignal?.aborted === true ||
			this.#ctx.signal?.aborted === true ||
			branch.sessionId !== this.sessionId ||
			origin.sessionId !== this.sessionId ||
			(anchor !== undefined && !(anchors?.has(anchor) ?? branch.entries.some((entry) => entry.id === anchor)))
		) {
			return "stale-branch";
		}
		if (!this.#ctx.isIdle() && this.#ctx.signal === undefined) {
			return "transition";
		}
		return undefined;
	}
}

/** Shared synchronous gate, append and independent observation for the concrete mutation adapters. */
export class PiRegistryAppend<Result> {
	readonly #pi: Readonly<Pick<ExtensionAPI, "appendEntry">>;
	readonly #ctx: PiRegistryContext;
	readonly #inspection: PiRegistryInspection;
	readonly #authority: PiRegistryAuthority<Result>;

	constructor(
		pi: Readonly<Pick<ExtensionAPI, "appendEntry">>,
		ctx: PiRegistryContext,
		lifetime: Readonly<AbortSignal>,
		authority: PiRegistryAuthority<Result>,
		admission?: { readonly signal: Readonly<AbortSignal> | undefined },
	) {
		this.#pi = pi;
		this.#ctx = ctx;
		this.#inspection = new PiRegistryInspection(ctx, lifetime, admission?.signal);
		this.#authority = authority;
	}

	#branch(manager = this.#ctx.sessionManager): PiRegistryBranch {
		return { sessionId: manager.getSessionId(), leafId: manager.getLeafId(), entries: manager.getBranch() };
	}

	record(reference: PiRegistryReference, origin: OperationOrigin, result: Result): PiRegistryAttempt {
		return this.#attempt(reference, origin, result, true);
	}

	inspect(reference: PiRegistryReference, origin: OperationOrigin, result: Result): PiRegistryAttempt {
		return this.#attempt(reference, origin, result, false);
	}

	#attempt(
		reference: PiRegistryReference,
		origin: OperationOrigin,
		result: Result,
		append: boolean,
	): PiRegistryAttempt {
		const { recordId } = reference;
		if (reference.operation.sessionId !== origin.sessionId || reference.operation.consumerId !== origin.consumerId) {
			throw new InputValidationError(
				reference.kind === "publish"
					? "Pi publication reference does not match its origin"
					: "Pi binding mutation reference does not match its origin",
			);
		}
		let branch: PiRegistryBranch | undefined = undefined;
		let manager: ExtensionContext["sessionManager"] | undefined = undefined;
		let before: number | undefined = undefined;
		try {
			branch = this.#branch();
			if (branch.sessionId !== reference.operation.sessionId || branch.sessionId !== this.#inspection.sessionId) {
				return { registry: pending(recordId, "stale-branch") };
			}
			// Replaying an accepted reference is a read, not a new mutation requiring current write authority.
			const existing = observe(branch, reference);
			if (existing || !append) {
				const registry = this.#inspection.status(recordId, existing !== undefined, origin, branch);
				return existing ? { registry, observation: existing } : { registry };
			}
			const unsafe = this.#inspection.unsafe(origin, branch);
			if (unsafe) {
				return { registry: pending(recordId, unsafe) };
			}
			if (!this.#authority(origin, result, branch)) {
				return { registry: pending(recordId, "stale-branch") };
			}
			manager = this.#ctx.sessionManager;
			before = entryCount(manager);
			const finalBranch = this.#branch(manager);
			const finalUnsafe = this.#inspection.unsafe(origin, finalBranch);
			if (finalUnsafe || finalBranch.leafId !== branch.leafId || finalBranch.sessionId !== branch.sessionId) {
				return { registry: pending(recordId, finalUnsafe ?? "stale-branch") };
			}
		} catch (error) {
			return {
				registry: pending(recordId, append ? "stale-branch" : "unrecorded"),
				error: new PiRegistryAttemptError("validate", errorCause(error)),
			};
		}

		let appendError: PiRegistryAttemptError | undefined = undefined;
		const submitted = structuredClone(reference);
		try {
			this.#pi.appendEntry(referenceType(reference), submitted);
		} catch (error) {
			appendError = new PiRegistryAttemptError("append", errorCause(error));
		}
		// The SDK can throw from a subscriber after committing. The void return is never an acknowledgement.
		let observation: PiRegistryObservation | undefined = undefined;
		try {
			const parentId = branch.leafId;
			const accepted: PiRegistryBranch = {
				sessionId: manager.getSessionId(),
				leafId: parentId,
				entries: appendedEntries(manager, parentId, before, submitted),
			};
			observation =
				accepted.sessionId === branch.sessionId
					? observe(accepted, reference, (checked) => {
							// Retain checked commit evidence even if a later sibling fails validation.
							observation = checked;
						})
					: undefined;
			const current = this.#branch();
			const active = current.sessionId === branch.sessionId && observe(current, reference) !== undefined;
			return {
				registry: active
					? recorded(recordId)
					: pending(
							recordId,
							observation === undefined && current.sessionId === branch.sessionId && current.leafId === branch.leafId
								? "append-failed"
								: "stale-branch",
						),
				...(observation ? { observation } : {}),
				...(appendError ? { error: appendError } : {}),
			};
		} catch (error) {
			const cause = appendError
				? new AggregateError([appendError, errorCause(error)], "Append and branch observation failed", {
						cause: appendError,
					})
				: errorCause(error);
			return {
				registry: pending(recordId, observation ? "stale-branch" : "append-failed"),
				...(observation ? { observation } : {}),
				error: new PiRegistryAttemptError("observe", cause),
			};
		}
	}
}
