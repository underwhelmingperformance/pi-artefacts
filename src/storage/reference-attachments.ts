import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";

import { draftEntry, draftIdentifier } from "../domain/draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import {
	attachmentOwner,
	decodeReferenceAttachmentRecord,
	ownReferenceAttachment,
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
import { AtomicFileError } from "./atomic-errors.ts";
import { nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { Drafts } from "./drafts.ts";
import type { DraftsOptions } from "./drafts.ts";
import { errorCause, LockCancelledError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	isReferenceAttachment,
	parsePublicationOperationLimits,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "./publication-namespace.ts";
import type { PublicationOperationLimits, StoredOperation } from "./publication-namespace.ts";
import { readReferenceManifest } from "./retained-reference-metadata.ts";
import { RetainedReferences } from "./retained-references.ts";
import type { StoreRoot } from "./store-root.ts";

export interface ReferenceAttachmentGate {
	/** True only while the original session, active ancestry and runtime lifetime remain eligible. */
	readonly validate: (origin: AttachmentOrigin) => boolean;
	/** Refreshes canonical authority only after a deferred attempt has released all mutation locks. */
	readonly refresh?: (origin: AttachmentOrigin, scope: LockScope) => Promise<boolean>;
	/** Installs the committed binding idempotently. Must not append to Pi. */
	readonly consume: (origin: AttachmentOrigin, result: CommittedAttachment) => void;
}

export interface ReferenceAttachmentOptions {
	readonly operationLimits?: PublicationOperationLimits;
	readonly recordIo?: AtomicFileIo;
	readonly drafts?: DraftsOptions;
	readonly rename?: (temporary: string, path: string) => void;
}

export type ReferenceAttachmentNamespace = Readonly<Pick<PublicationNamespace, "read" | "admit" | "write">>;

interface ReferenceAttachmentRetry {
	readonly kind: "refresh";
	readonly origin: AttachmentOrigin;
	readonly failure: Error;
}

function isDeferredOriginFailure(value: unknown, local: Readonly<Error>): boolean {
	if (value === local) {
		return true;
	}
	try {
		return Error.isError(value) && value instanceof AtomicFileError && value.cause === local;
	} catch {
		return false;
	}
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

function matchesAttachment(
	input: ReferenceAttachmentInput,
	record: StoredOperation,
): record is ReferenceAttachmentRecord {
	return (
		isReferenceAttachment(record) &&
		record.requestDigest === input.requestDigest &&
		record.workspaceId === input.workspaceId
	);
}

function sameReservation(original: ReferenceAttachmentRecord, current: ReferenceAttachmentRecord): boolean {
	return (
		(original.state === "reserved" || current.state === "committed") &&
		JSON.stringify({ ...current, state: original.state }) === JSON.stringify(original)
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
		this.#namespace = namespace ?? new PublicationNamespace(root, limits, options.recordIo);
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
	attachRecord(value: unknown, admission: LockScope): Promise<ReferenceAttachmentRecord> {
		const input = ownReferenceAttachment(value, this.#root.identity.storageId);
		const known: { record?: ReferenceAttachmentRecord } = {};
		const recovery: { record?: ReferenceAttachmentRecord; failure?: Error } = {};
		const operationConflict = (): ReferenceAttachmentConflictError => {
			const failure = new ReferenceAttachmentConflictError("operation");
			recovery.failure = failure;
			return failure;
		};
		const runAttachment = async (): Promise<ReferenceAttachmentRecord | ReferenceAttachmentRetry> => {
			let retry: ReferenceAttachmentRetry | undefined = undefined;
			const requireOrigin = (origin: AttachmentOrigin): void => {
				if (!this.#gate.validate(structuredClone(origin))) {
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
				if (this.#gate.refresh && retry && isDeferredOriginFailure(failure, retry.failure)) {
					return { ...retry, failure: primary };
				}
				let stored: ReferenceAttachmentRecord | undefined = undefined;
				try {
					stored = await this.#recoverRecord(input, recovery.record, primary);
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
						const existing = await this.#namespace.read(input.operation);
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
						await this.#namespace.admit(input.operation);
						recovery.record = await this.#reservation(input, scope);
						await this.#namespace.write(recovery.record, scope);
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
						const record = await this.#requireRecord(input, reserved, operationConflict);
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
						);
						if (JSON.stringify(draft) !== JSON.stringify(record.result.binding.draft)) {
							throw new StorageRecordError(
								"reference attachment draft",
								new InputValidationError("Materialised draft disagrees with reservation"),
							);
						}
						return this.#locked(
							join(this.#root.paths.locks, "operations.lock"),
							scope,
							async (namespaceScope) => {
								const afterNamespace = await this.#requireRecord(input, record, operationConflict);
								recovery.record = afterNamespace;
								if (afterNamespace.state === "committed") {
									return complete(afterNamespace);
								}
								return this.#locked(
									join(this.#root.paths.locks, `binding-${record.result.binding.id}.lock`),
									namespaceScope,
									async (commitScope) => {
										const current = await this.#requireRecord(input, afterNamespace, operationConflict);
										recovery.record = current;
										if (current.state === "committed") {
											return complete(current);
										}
										await this.#namespace.write({ ...current, state: "committed" }, commitScope, (temporary, path) => {
											try {
												if (commitScope.signal?.aborted === true) {
													throw new LockCancelledError(path);
												}
												requireOrigin(record.origin);
												(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
												complete(current);
											} catch (error) {
												throw errorCause(error);
											}
										});
										return complete(current);
									},
									recover,
								);
							},
							recover,
						);
					},
					recover,
				);
			} catch (error) {
				return recover(error);
			}
		};
		const attach = async (): Promise<ReferenceAttachmentRecord> => {
			const attempt = await runAttachment();
			if (attempt.kind === "attach") {
				return attempt;
			}
			if (this.#gate.refresh && (await this.#gate.refresh(attempt.origin, admission))) {
				return attach();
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

	#reservation(input: ReferenceAttachmentInput, scope: LockScope): Promise<ReferenceAttachmentRecord> {
		return new RetainedReferences(this.#root).run(scope, async (fence, referenceScope) => {
			// Retention can survive a failed first record write; it must not become a second reservation authority.
			await fence.retainPublished({
				id: `attachment:${operationKeyDigest(input.operation)}:${input.request.ref.artefactId}:${input.request.ref.version}`,
				owner: { kind: "operation", operation: input.operation },
				ref: input.request.ref,
			});
			const manifest = await readReferenceManifest(this.#root, input.request.ref, referenceScope);
			if (!manifest) {
				throw new StorageRecordError(
					"reference attachment source",
					new InputValidationError("Missing source manifest"),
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
								entryFile: draftEntry(manifest.format),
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

	async #requireRecord(
		input: ReferenceAttachmentInput,
		original: ReferenceAttachmentRecord,
		operationConflict: () => ReferenceAttachmentConflictError,
	): Promise<ReferenceAttachmentRecord> {
		const record = await this.#namespace.read(input.operation);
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
		input: ReferenceAttachmentInput,
		record: ReferenceAttachmentRecord | undefined,
		primary: unknown,
	): Promise<ReferenceAttachmentRecord | undefined> {
		const failure = errorCause(primary);
		let stored: StoredOperation | undefined = undefined;
		try {
			stored = await this.#namespace.read(input.operation);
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
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		const locks = await ancestor.child("locks");
		const before = await locks.file(basename(path));
		const lock = await this.#root.locks.acquire(path, admission.signal ? { signal: admission.signal } : {});
		const [result] = await Promise.allSettled([
			Promise.try(async () => {
				await before?.();
				const verify = await locks.file(basename(path));
				if (!verify) {
					throw new InputValidationError("Missing reference attachment lock");
				}
				const output = await lock.run(async (scope) => {
					try {
						return await use(scope);
					} catch (error) {
						return recover(error, true);
					}
				}, admission.signal);
				await verify();
				await locks.verify();
				return output;
			}),
		]);
		const [released] = await Promise.allSettled([Promise.try(() => lock.close())]);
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
