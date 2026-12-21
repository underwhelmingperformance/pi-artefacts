import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import { checkDraftPaths, draftEntry, draftIdentifier } from "../domain/draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { OwnedFiles } from "../domain/owned-files.ts";
import {
	attachmentOwner,
	decodeReferenceAttachmentRecord,
	ownReferenceAttachment,
	PUBLISHED_INHERITANCE_CONSUMER,
	ReferenceAttachmentConflictError,
} from "../domain/reference-attachment.ts";
import type {
	AttachmentOrigin,
	CommittedAttachment,
	ReferenceAttachmentInput,
	ReferenceAttachmentRecord,
} from "../domain/reference-attachment.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import { Drafts } from "./drafts.ts";
import type { DraftsOptions } from "./drafts.ts";
import { errorCause } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { acquireManagedLock } from "./managed-lock.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	isReferenceAttachment,
	parsePublicationOperationLimits,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "./publication-namespace.ts";
import type { PublicationOperationLimits, StoredOperation } from "./publication-namespace.ts";
import { RetainedReferences } from "./retained-references.ts";
import type { StoreRoot } from "./store-root.ts";

export interface ReferenceAttachmentGate {
	readonly revision?: number;
	readonly beforeCommit?: () => void;
	/** True only while the original session, active ancestry and runtime lifetime remain eligible. */
	readonly validate: (origin: AttachmentOrigin) => boolean;
	/** Refreshes canonical authority only after a deferred attempt has released all mutation locks. */
	readonly refresh?: (origin: AttachmentOrigin, scope: LockScope) => Promise<boolean>;
	/** Installs the committed binding idempotently. Must not append to Pi. */
	readonly consume: (origin: AttachmentOrigin, result: CommittedAttachment) => void;
}

export interface ReferenceAttachmentOptions {
	readonly operationLimits?: PublicationOperationLimits;
	readonly drafts?: DraftsOptions;
}

export type ReferenceAttachmentNamespace = Readonly<Pick<PublicationNamespace, "admit">>;

interface ReferenceAttachmentRetry {
	readonly kind: "refresh";
	readonly origin: AttachmentOrigin;
	readonly failure: Error;
}

interface AttachmentProposal extends ReferenceAttachmentInput {
	readonly initialDraftDigest?: string;
}

class ReferenceAttachmentRecoveryError extends AggregateError {
	override readonly name = "ReferenceAttachmentRecoveryError";
	constructor(primaryFailure: unknown, recoveryFailure: unknown) {
		const primary = errorCause(primaryFailure);
		super([primary, errorCause(recoveryFailure)], "Reference attachment failed and commit recovery was unavailable", {
			cause: primary,
		});
	}
}

function matchesAttachment(input: AttachmentProposal, record: StoredOperation): record is ReferenceAttachmentRecord {
	return (
		isReferenceAttachment(record) &&
		record.requestDigest === input.requestDigest &&
		record.workspaceId === input.workspaceId &&
		(input.initialDraftDigest === undefined || input.initialDraftDigest === record.initialDraftDigest)
	);
}

function sameReservation(original: ReferenceAttachmentRecord, current: ReferenceAttachmentRecord): boolean {
	return (
		(original.state === "reserved" || current.state === "committed") &&
		isDeepStrictEqual({ ...current, state: original.state }, original)
	);
}

/** Recoverable reference attachment only. Branch authority and protocol recording remain with the caller. */
export class ReferenceAttachments {
	readonly #root: StoreRoot;
	readonly #gate: ReferenceAttachmentGate;
	readonly #options: ReferenceAttachmentOptions;
	readonly #namespace: ReferenceAttachmentNamespace;

	constructor(
		root: StoreRoot,
		gate: ReferenceAttachmentGate,
		options: ReferenceAttachmentOptions = {},
		namespace?: ReferenceAttachmentNamespace,
	) {
		this.#root = root;
		this.#gate = gate;
		this.#options = options;
		const limits = parsePublicationOperationLimits(options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS);
		this.#namespace = namespace ?? new PublicationNamespace(root, limits);
	}

	attach(value: unknown, admission: LockScope): Promise<CommittedAttachment> {
		const record = this.attachRecord(value, admission);
		const pending = Promise.try(async () => {
			const committed = await record;
			return structuredClone(committed.result);
		});
		void Promise.allSettled([pending]);
		return pending;
	}

	/** Returns the first canonical committed record only after the owned native scope drains. */
	attachRecord(value: unknown, admission: LockScope, initialFiles?: OwnedFiles): Promise<ReferenceAttachmentRecord> {
		const input = this.#proposal(value, initialFiles);
		const known: { record?: ReferenceAttachmentRecord } = {};
		const recovery: { record?: ReferenceAttachmentRecord; failure?: Error } = {};
		const operationConflict = (): ReferenceAttachmentConflictError => {
			const failure = new ReferenceAttachmentConflictError("operation");
			recovery.failure = failure;
			return failure;
		};
		const runAttachment = async (
			attemptScope: LockScope,
		): Promise<ReferenceAttachmentRecord | ReferenceAttachmentRetry> => {
			const gate = this.#gate;
			let retry: ReferenceAttachmentRetry | undefined = undefined;
			const requireOrigin = (origin: AttachmentOrigin): void => {
				if (!gate.validate(structuredClone(origin))) {
					retry = {
						kind: "refresh",
						origin: structuredClone(origin),
						failure: new ReferenceAttachmentConflictError("origin"),
					};
					throw retry.failure;
				}
			};
			const complete = (record: ReferenceAttachmentRecord): ReferenceAttachmentRecord => {
				if (!known.record) {
					known.record = { ...structuredClone(record), state: "committed" };
					this.#consume(known.record);
				}
				return structuredClone(known.record);
			};
			const recover = async (
				failure: unknown,
				allowRefresh = false,
			): Promise<ReferenceAttachmentRecord | ReferenceAttachmentRetry> => {
				if (!allowRefresh) {
					retry = undefined;
				}
				if (known.record) {
					return structuredClone(known.record);
				}
				const primary = errorCause(failure);
				if (recovery.failure) {
					throw primary;
				}
				if (this.#gate.refresh && retry && failure === retry.failure) {
					return { ...retry, failure: primary };
				}
				let stored: ReferenceAttachmentRecord | undefined = undefined;
				try {
					stored = await this.#recoverRecord(input, recovery.record, primary, attemptScope);
				} catch (error) {
					recovery.failure = errorCause(error);
					throw recovery.failure;
				}
				if (stored) {
					recovery.record = stored;
				}
				if (stored?.state !== "committed") {
					throw primary;
				}
				return complete(stored);
			};
			try {
				const recovered = await this.#locked<ReferenceAttachmentRecord | ReferenceAttachmentRetry | void>(
					join(this.#root.paths.locks, "operations.lock"),
					admission,
					async (scope): Promise<ReferenceAttachmentRecord | ReferenceAttachmentRetry | void> => {
						const existing = await this.#read(input, attemptScope);
						if (existing && !matchesAttachment(input, existing)) {
							throw operationConflict();
						}
						if (existing && isReferenceAttachment(existing)) {
							if (recovery.record && !sameReservation(recovery.record, existing)) {
								throw new StorageRecordError(
									"reference attachment commit",
									new InputValidationError("Reservation and binding disagree"),
								);
							}
							recovery.record = existing;
							if (existing.state === "committed") {
								return complete(existing);
							}
							return;
						}
						requireOrigin(input.origin);
						await this.#namespace.admit(input.operation, scope);
						recovery.record = await this.#reservation(input, scope);
						const reserved = await this.#root
							.publications(scope)
							.reserveReference(
								recovery.record,
								initialFiles === undefined ? undefined : OwnedFiles.filesOf(initialFiles),
							);
						if (!sameReservation(recovery.record, reserved)) {
							throw operationConflict();
						}
						recovery.record = reserved;
						if (reserved.state === "committed") {
							return complete(reserved);
						}
					},
					recover,
				);
				if (recovered) {
					return recovered;
				}
				const reserved = recovery.record;
				if (!reserved) {
					throw new PublicationOperationMissingError();
				}
				return await this.#locked(
					this.#root.operationPaths(input.operation).lock,
					admission,
					async (scope) => {
						const record = await this.#requireRecord(input, reserved, operationConflict, scope);
						recovery.record = record;
						if (record.state === "committed") {
							return complete(record);
						}
						requireOrigin(record.origin);
						const draft = await new Drafts(this.#root, this.#options.drafts).cloneVersionReserved(
							{
								id: record.result.binding.draft.id,
								owner: attachmentOwner(record),
								ref: record.request.ref,
							},
							scope,
							record.initialDraftDigest === undefined
								? undefined
								: { operation: record.operation, digest: record.initialDraftDigest },
						);
						if (!isDeepStrictEqual(draft, record.result.binding.draft)) {
							throw new StorageRecordError(
								"reference attachment draft",
								new InputValidationError("Materialised draft disagrees with reservation"),
							);
						}
						return this.#locked(
							join(this.#root.paths.locks, "operations.lock"),
							scope,
							(commitScope) =>
								this.#root.track<ReferenceAttachmentRecord | ReferenceAttachmentRetry>(
									commitScope,
									async (child) => {
										const committed = await this.#root.publications(child).commitReference(record, {
											get revision() {
												return gate.revision ?? 0;
											},
											signal: commitScope.signal,
											validate: (origin) => {
												requireOrigin(origin);
												gate.beforeCommit?.();
												return true;
											},
										});
										return complete(committed);
									},
									(failure) => {
										if (gate.refresh && retry?.failure === failure) {
											return retry;
										}
										throw errorCause(failure);
									},
								),
							recover,
						);
					},
					recover,
				);
			} catch (error) {
				return recover(error);
			}
		};
		const attach = async (scope: LockScope): Promise<ReferenceAttachmentRecord> => {
			const attempt = await runAttachment(scope);
			if (attempt.kind === "attach") {
				return attempt;
			}
			if (this.#gate.refresh && (await this.#gate.refresh(attempt.origin, scope))) {
				return attach(scope);
			}
			throw attempt.failure;
		};
		return this.#root.track(admission, attach, (failure) => {
			if (known.record) {
				return structuredClone(known.record);
			}
			throw errorCause(failure);
		});
	}

	#proposal(value: unknown, initialFiles?: OwnedFiles): AttachmentProposal {
		const input = ownReferenceAttachment(value, this.#root.identity.storageId);
		if (initialFiles === undefined) {
			return input;
		}
		if (input.origin.consumerId !== PUBLISHED_INHERITANCE_CONSUMER || input.request.feedback !== "pi") {
			throw new InputValidationError("Working draft files require published inheritance with Pi feedback");
		}
		const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(initialFiles), this.#root.fileLimits);
		checkDraftPaths(
			inventory.files.map((file) => file.path),
			"html",
		);
		return { ...input, initialDraftDigest: inventory.digest };
	}

	#reservation(input: AttachmentProposal, scope: LockScope): Promise<ReferenceAttachmentRecord> {
		return new RetainedReferences(this.#root).run(scope, async (fence, referenceScope) => {
			// Retention can survive a failed first record write; it must not become a second reservation authority.
			await fence.retainPublished({
				id: `attachment:${operationKeyDigest(input.operation)}:${input.request.ref.artefactId}:${input.request.ref.version}`,
				owner: { kind: "operation", operation: input.operation },
				ref: input.request.ref,
			});
			const published = await this.#root.publications(referenceScope).publishedReference(input.request.ref);
			if (!published) {
				throw new StorageRecordError(
					"reference attachment source",
					new InputValidationError("Missing published source version"),
				);
			}
			const bindingId = draftIdentifier("binding", `binding_${randomUUID()}`);
			const generation = draftIdentifier("generation", `generation_${randomUUID()}`);
			const draftId = draftIdentifier("draft", `draft_${randomUUID()}`);
			return decodeReferenceAttachmentRecord(
				{
					...input,
					schemaVersion: 1,
					kind: "attach",
					state: "reserved",
					result: {
						binding: {
							id: bindingId,
							artefactId: input.request.ref.artefactId,
							generation,
							selectedVersion: input.request.ref,
							draft: {
								id: draftId,
								directory: join(this.#root.paths.drafts, draftId, "files"),
								entryFile: draftEntry(published.initialArtefact.format),
								sourceVersion: input.request.ref,
							},
							feedback: {
								kind: input.request.feedback,
								sessionId: input.origin.sessionId,
								bindingId,
								...(input.request.feedback === "consumer" ? { consumerId: input.origin.consumerId } : {}),
							},
						},
					},
				},
				input.operation,
			);
		});
	}

	#consume(record: ReferenceAttachmentRecord): void {
		try {
			if (this.#gate.validate(structuredClone(record.origin))) {
				this.#gate.consume(structuredClone(record.origin), structuredClone(record.result));
			}
		} catch {
			// Branch notification cannot revoke an independently committed binding record.
		}
	}

	async #read(input: ReferenceAttachmentInput, scope: LockScope): Promise<StoredOperation | undefined> {
		const record = await this.#root.publications(scope).read(input.operation);
		if (record && isReferenceAttachment(record)) {
			const { draft } = record.result.binding;
			if (draft.directory !== join(this.#root.paths.drafts, draft.id, "files")) {
				throw new StorageRecordError(
					"reference attachment",
					new InputValidationError("Reserved draft path disagrees with its store"),
				);
			}
		}
		return record;
	}

	async #requireRecord(
		input: AttachmentProposal,
		original: ReferenceAttachmentRecord,
		operationConflict: () => ReferenceAttachmentConflictError,
		scope: LockScope,
	): Promise<ReferenceAttachmentRecord> {
		const record = await this.#read(input, scope);
		if (!record) {
			throw new PublicationOperationMissingError();
		}
		if (!matchesAttachment(input, record)) {
			throw operationConflict();
		}
		if (!sameReservation(original, record)) {
			throw new StorageRecordError(
				"reference attachment commit",
				new InputValidationError("Reservation and binding disagree"),
			);
		}
		return record;
	}

	async #recoverRecord(
		input: AttachmentProposal,
		record: ReferenceAttachmentRecord | undefined,
		primary: unknown,
		scope: LockScope,
	): Promise<ReferenceAttachmentRecord | undefined> {
		const failure = errorCause(primary);
		let stored: StoredOperation | undefined = undefined;
		try {
			stored = await this.#read(input, scope);
		} catch (error) {
			throw new ReferenceAttachmentRecoveryError(failure, error);
		}
		if (stored && !matchesAttachment(input, stored)) {
			throw new ReferenceAttachmentConflictError("operation", { cause: failure });
		}
		if (record && stored && !sameReservation(record, stored)) {
			throw new ReferenceAttachmentRecoveryError(
				failure,
				new StorageRecordError(
					"reference attachment commit",
					new InputValidationError("Reservation and binding disagree"),
				),
			);
		}
		return stored;
	}

	async #locked<Output>(
		path: string,
		admission: LockScope,
		use: (scope: LockScope) => Promise<Output>,
		recover: (failure: unknown, allowRefresh?: boolean) => Promise<Output>,
	): Promise<Output> {
		const held = await acquireManagedLock(this.#root, path, admission.signal ? { signal: admission.signal } : {});
		const [result] = await Promise.allSettled([
			Promise.try(async () => {
				const output = await held.native.run(async (scope) => {
					try {
						return await use(scope);
					} catch (error) {
						return recover(error, true);
					}
				}, admission.signal);
				await held.verify();
				return output;
			}),
		]);
		const [released] = await Promise.allSettled([Promise.try(() => held.native.close())]);
		if (released.status === "rejected") {
			const primary = result.status === "rejected" ? errorCause(result.reason) : errorCause(released.reason);
			return recover(
				result.status === "rejected"
					? new AggregateError([primary, errorCause(released.reason)], "Reference attachment and lock release failed", {
							cause: primary,
						})
					: primary,
			);
		}
		if (result.status === "rejected") {
			return recover(result.reason);
		}
		return result.value;
	}
}
