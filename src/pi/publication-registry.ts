// Node 24.15 supports Error.isError; TypeScript's ES2025 library does not declare it.
/// <reference lib="esnext.error" />

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { OperationOrigin, RegistryStatus } from "../api/types.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import { publicationRecordId } from "../domain/publication.ts";
import type { CommittedPublication } from "../domain/publication.ts";
import { parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";

export const PUBLICATION_REFERENCE_TYPE = "pi-artefacts.publication-reference";

/** Binding and publication facts remain solely in the storage operation record. */
export interface PublicationReference {
	readonly schemaVersion: 1;
	readonly kind: "publish";
	readonly operation: OperationKey;
	readonly recordId: string;
}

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
export type PublicationRegistryAuthority = (
	origin: OperationOrigin,
	result: CommittedPublication,
	branch: PiRegistryBranch,
) => boolean;

function errorCause(value: unknown): Error {
	return Error.isError(value) ? value : new Error("Pi threw a non-Error value", { cause: value });
}

function pending(recordId: string, reason: "transition" | "stale-branch" | "append-failed"): RegistryStatus {
	return { status: "pending", recordId, reason };
}

function readReference(value: unknown): PublicationReference {
	const fields = fixedDataFields(value, [["schemaVersion", "kind", "operation", "recordId"]]);
	const operation = parseOperationKey(fields.get("operation"));
	const recordId = publicationRecordId(operation);
	if (fields.get("schemaVersion") !== 1 || fields.get("kind") !== "publish" || fields.get("recordId") !== recordId) {
		throw new InputValidationError("Invalid Pi publication reference");
	}
	return { schemaVersion: 1, kind: "publish", operation, recordId };
}

function observe(branch: PiRegistryBranch, reference: PublicationReference): PiRegistryObservation | undefined {
	for (const entry of branch.entries) {
		if (entry.type !== "custom" || entry.customType !== PUBLICATION_REFERENCE_TYPE) {
			continue;
		}
		const candidate = readReference(entry.data);
		if (candidate.operation.sessionId !== branch.sessionId) {
			continue;
		}
		if (
			candidate.recordId === reference.recordId &&
			candidate.operation.storageId === reference.operation.storageId &&
			candidate.operation.sessionId === reference.operation.sessionId &&
			candidate.operation.consumerId === reference.operation.consumerId &&
			candidate.operation.operationId === reference.operation.operationId
		) {
			return { sessionId: branch.sessionId, entryId: entry.id, parentId: entry.parentId };
		}
	}
	return undefined;
}

type PiRegistryContext = Readonly<Pick<ExtensionContext, "sessionManager" | "isIdle">> & {
	readonly signal: Readonly<AbortSignal> | undefined;
};

/** Create at operation admission to retain that agent run's cancellation signal. No lifecycle is installed here. */
export class PiPublicationRegistryAppend {
	readonly #pi: Readonly<Pick<ExtensionAPI, "appendEntry">>;
	readonly #ctx: PiRegistryContext;
	readonly #lifetime: Readonly<AbortSignal>;
	readonly #signal: Readonly<AbortSignal> | undefined;
	readonly #sessionId: string;
	readonly #authority: PublicationRegistryAuthority;

	constructor(
		pi: Readonly<Pick<ExtensionAPI, "appendEntry">>,
		ctx: PiRegistryContext,
		lifetime: Readonly<AbortSignal>,
		authority: PublicationRegistryAuthority,
	) {
		this.#pi = pi;
		this.#ctx = ctx;
		this.#lifetime = lifetime;
		this.#signal = ctx.signal;
		this.#sessionId = ctx.sessionManager.getSessionId();
		this.#authority = authority;
	}

	#branch(manager = this.#ctx.sessionManager): PiRegistryBranch {
		return { sessionId: manager.getSessionId(), leafId: manager.getLeafId(), entries: manager.getBranch() };
	}

	#unsafe(origin: OperationOrigin, branch: PiRegistryBranch): "transition" | "stale-branch" | undefined {
		if (
			this.#lifetime.aborted ||
			this.#signal?.aborted === true ||
			this.#ctx.signal?.aborted === true ||
			branch.sessionId !== this.#sessionId ||
			origin.sessionId !== this.#sessionId ||
			(origin.anchorEntryId !== undefined && !branch.entries.some((entry) => entry.id === origin.anchorEntryId))
		) {
			return "stale-branch";
		}
		if (!this.#ctx.isIdle() && this.#ctx.signal === undefined) {
			return "transition";
		}
		return undefined;
	}

	record(
		operation: OperationKey,
		origin: OperationOrigin,
		recordId: string,
		result: CommittedPublication,
	): PiRegistryAttempt {
		const reference = readReference({ schemaVersion: 1, kind: "publish", operation, recordId });
		if (reference.operation.sessionId !== origin.sessionId || reference.operation.consumerId !== origin.consumerId) {
			throw new InputValidationError("Pi publication reference does not match its origin");
		}
		let branch: PiRegistryBranch | undefined = undefined;
		let manager: ExtensionContext["sessionManager"] | undefined = undefined;
		let previousEntryIds: ReadonlySet<string> = new Set();
		try {
			branch = this.#branch();
			if (branch.sessionId !== reference.operation.sessionId || branch.sessionId !== this.#sessionId) {
				return { registry: pending(recordId, "stale-branch") };
			}
			// Replaying an accepted reference is a read, not a new mutation requiring current write authority.
			const existing = observe(branch, reference);
			if (existing) {
				return { registry: { status: "recorded", recordId, persistence: "session-managed" }, observation: existing };
			}
			const unsafe = this.#unsafe(origin, branch);
			if (unsafe) {
				return { registry: pending(recordId, unsafe) };
			}
			if (!this.#authority(origin, result, branch)) {
				return { registry: pending(recordId, "stale-branch") };
			}
			manager = this.#ctx.sessionManager;
			previousEntryIds = new Set(manager.getEntries().map((entry) => entry.id));
			const finalBranch = this.#branch(manager);
			const finalUnsafe = this.#unsafe(origin, finalBranch);
			if (finalUnsafe || finalBranch.leafId !== branch.leafId || finalBranch.sessionId !== branch.sessionId) {
				return { registry: pending(recordId, finalUnsafe ?? "stale-branch") };
			}
		} catch (error) {
			return {
				registry: pending(recordId, "stale-branch"),
				error: new PiRegistryAttemptError("validate", errorCause(error)),
			};
		}

		let appendError: PiRegistryAttemptError | undefined = undefined;
		try {
			this.#pi.appendEntry(PUBLICATION_REFERENCE_TYPE, reference);
		} catch (error) {
			appendError = new PiRegistryAttemptError("append", errorCause(error));
		}
		// The SDK can throw from a subscriber after committing. The void return is never an acknowledgement.
		let observation: PiRegistryObservation | undefined = undefined;
		try {
			// Subscribers can abandon the new entry and restore the old leaf before append returns or throws.
			const parentId = branch.leafId;
			const accepted: PiRegistryBranch = {
				sessionId: manager.getSessionId(),
				leafId: parentId,
				entries: manager.getEntries().filter((entry) => entry.parentId === parentId && !previousEntryIds.has(entry.id)),
			};
			observation = accepted.sessionId === branch.sessionId ? observe(accepted, reference) : undefined;
			const current = this.#branch();
			const active = current.sessionId === branch.sessionId && observe(current, reference) !== undefined;
			return {
				registry: active
					? { status: "recorded", recordId, persistence: "session-managed" }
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
