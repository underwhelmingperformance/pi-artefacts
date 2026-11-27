import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";

import { parseIdentifier } from "../api/identifiers.ts";
import type { BindingSnapshot, OperationOrigin, Page, PublishInput, RegistryStatus } from "../api/types.ts";
import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import { DraftConflictError, DraftSourceChangedError } from "../domain/draft.ts";
import { InputLimitError, InputValidationError } from "../domain/input-errors.ts";
import { OwnedFiles } from "../domain/owned-files.ts";
import {
	decodePublicationRecord,
	decodeStoredPublicationRecord,
	ownDraftPublication,
	decodePublicationRegistry,
	ownPublication,
	parsePublicationScope,
	publicationFailureOutcome,
	publicationFollowsHead,
	publicationRecordId,
	requirePendingFilePublicationRequest,
	PublicationConflictError,
	PublicationFailedError,
	PublicationLimitError,
} from "../domain/publication.ts";
import type {
	CommittedPublication,
	DraftPublicationInput,
	DraftPublicationReservation,
	StoredPublicationRecord,
	PublicationInput,
	PublicationFailure,
	PublicationOperation,
	PublicationRecord,
} from "../domain/publication.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import {
	decodeArtefactManifest,
	decodeBindingSnapshot,
	operationKeyDigest,
	parseOperationKey,
} from "../domain/storage-model.ts";
import type { ArtefactManifest, OperationKey } from "../domain/storage-model.ts";
import { hasFileErrorCode, isAtomicFileFailure } from "./atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { finaliseAtomicText } from "./atomic-file.ts";
import { Drafts } from "./drafts.ts";
import type { DraftsOptions } from "./drafts.ts";
import { errorCause, LockCancelledError, StorageIoError } from "./errors.ts";
import type { KernelLock, LockScope } from "./kernel-lock.ts";
import { LibraryBundles } from "./library-bundles.ts";
import { ManagedDirectory, ManagedEntryLimitError } from "./managed-descendants.ts";
import { isDraftReservation, PublicationCommitReads, requirePublicationContinuation } from "./publication-commit.ts";
import type { PublicationInventory } from "./publication-commit.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	isCaptureCleanupStagingName,
	parsePublicationOperationLimits,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "./publication-namespace.ts";
import type { CommittedPredecessor, PublicationOperationLimits, StoredOperation } from "./publication-namespace.ts";
import { PublicationPage, publicationListingDigest } from "./publication-pages.ts";
import { readArtefactManifest, readReferenceManifest } from "./retained-reference-metadata.ts";
import { RetainedReferences } from "./retained-references.ts";
import { CaptureEvidenceError, SealedCaptures, sealedCaptureInfo } from "./sealed-captures.ts";
import type { SealedCapture } from "./sealed-captures.ts";
import { TreeVerificationError } from "./sealed-tree.ts";
import type { TreeReadIo } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";
import { VERSION_ALLOCATION_LIMITS, VersionAllocations } from "./version-allocations.ts";
import { VersionEnvelopes } from "./version-envelopes.ts";

export interface PublicationGate {
	/** Receives only canonical records proven by the manifest or the synchronous commit rename. Must not throw. */
	readonly committed?: (record: PublicationRecord & { readonly state: "committed" }) => void;
	/** Original branch eligibility, independent of the predecessor's current generation. */
	readonly eligible: (candidate: CommittedPredecessor) => boolean;
	/** Returns authoritative binding state only while runtime, ancestry and generation match; otherwise undefined. */
	readonly validate: (origin: OperationOrigin) => BindingSnapshot | undefined;
	/** Installs the validated pending successor idempotently. Must not throw or append to Pi. */
	readonly consume: (origin: OperationOrigin, result: CommittedPublication) => void;
	/** Optional real protocol attempt. Recheck ancestry/session and the complete expected successor, including routing,
	 * immediately before synchronous recording.
	 * Repeated attempts use the same logical record ID. Recorded does not assert a session-file flush.
	 */
	readonly record?: (origin: OperationOrigin, recordId: string, result: CommittedPublication) => RegistryStatus;
}

export interface PublicationOptions {
	readonly now?: () => Date;
	readonly operationLimits?: PublicationOperationLimits;
	readonly recordIo?: AtomicFileIo;
	readonly manifestIo?: AtomicFileIo;
	readonly captureReadIo?: TreeReadIo;
	readonly drafts?: DraftsOptions;
	readonly rename?: (temporary: string, path: string) => void;
}

interface AcquiredPublicationLock {
	readonly native: KernelLock;
	readonly directory: ManagedDirectory;
	readonly prior: (() => Promise<void>) | undefined;
}

function publicationFailure(primaryFailure: unknown, secondaryFailure: unknown, message: string): AggregateError {
	const primary = errorCause(primaryFailure);
	return new AggregateError([primary, errorCause(secondaryFailure)], message, {
		cause: primary,
	});
}

function rejectUnreservedPublication<Output>(failure: unknown): Promise<Output> {
	return Promise.reject(errorCause(failure));
}

class PublicationRecoveryError extends AggregateError {
	override readonly name = "PublicationRecoveryError";
	constructor(primaryFailure: unknown, recoveryFailure: unknown) {
		const primary = errorCause(primaryFailure);
		super([primary, errorCause(recoveryFailure)], "Publication failed and commit recovery was unavailable", {
			cause: primary,
		});
	}
}

class PublicationFailurePersistenceError extends AggregateError {
	override readonly name = "PublicationFailurePersistenceError";
	constructor(primaryFailure: unknown, writeFailure: unknown) {
		const primary = errorCause(primaryFailure);
		super([primary, errorCause(writeFailure)], "Publication failed and its terminal outcome could not be confirmed", {
			cause: primary,
		});
	}
}

function isPublicationError<Failure extends Error>(
	value: unknown,
	errorType: new (...arguments_: readonly never[]) => Failure,
): value is Failure {
	if (!Error.isError(value)) {
		return false;
	}
	try {
		return value instanceof errorType;
	} catch {
		// Native Errors can retain their identity while their prototype chain becomes uninspectable.
		return false;
	}
}

function primaryAttemptFailure(failure: unknown): unknown {
	const visited = new Set<unknown>();
	let current = failure;
	while (!visited.has(current)) {
		visited.add(current);
		// Uncertain recovery is not evidence that its original attempt failed before commit.
		if (
			!isPublicationError(current, AggregateError) ||
			isPublicationError(current, PublicationRecoveryError) ||
			isPublicationError(current, PublicationFailurePersistenceError)
		) {
			return current;
		}
		try {
			const errors: unknown = current.errors;
			const primary: unknown = current.cause ?? (Array.isArray(errors) ? errors[0] : undefined);
			if (primary === undefined || visited.has(primary)) {
				return current;
			}
			current = primary;
		} catch {
			return current;
		}
	}
	return current;
}

function headConflict(failure: unknown): boolean {
	const primary = primaryAttemptFailure(failure);
	try {
		return isPublicationError(primary, PublicationConflictError) && primary.kind === "head";
	} catch {
		return false;
	}
}

function draftSourceChanged(failure: unknown, draftPath: string): boolean {
	const primary = primaryAttemptFailure(failure);
	try {
		if (!isPublicationError(primary, DraftSourceChangedError)) {
			return false;
		}
		const path: unknown = primary.path;
		return typeof path === "string" && (path === draftPath || path.startsWith(`${draftPath}/`));
	} catch {
		return false;
	}
}

function captureSourceChanged(failure: unknown, capturePath: string): boolean {
	const visited = new Set<unknown>();
	function inspectSource(value: unknown): boolean {
		const primary = primaryAttemptFailure(value);
		if (visited.has(primary)) {
			return false;
		}
		visited.add(primary);
		try {
			if (!isPublicationError(primary, Error) || !("path" in primary)) {
				return false;
			}
			const { path } = primary;
			if (typeof path !== "string" || (path !== capturePath && !path.startsWith(`${capturePath}/`))) {
				return false;
			}
			if (isPublicationError(primary, CaptureEvidenceError)) {
				if (primary.kind === "exists") {
					return false;
				}
				const cause: unknown = primary.cause;
				return cause === undefined || inspectStructure(cause);
			}
			return (
				isPublicationError(primary, TreeVerificationError) ||
				isPublicationError(primary, UnsafeStoreEntryError) ||
				isPublicationError(primary, ManagedEntryLimitError) ||
				hasFileErrorCode(primary, "ENOENT") ||
				(isPublicationError(primary, StorageIoError) && hasFileErrorCode(primary.cause, "ENOENT"))
			);
		} catch {
			return false;
		}
	}
	function inspectStructure(value: unknown): boolean {
		if (visited.has(value)) {
			return false;
		}
		try {
			if (isPublicationError(value, InputLimitError) || isPublicationError(value, LockCancelledError)) {
				return false;
			}
			if (isPublicationError(value, Error) && "code" in value && value.code !== "ENOENT") {
				return false;
			}
			if (
				isPublicationError(value, InputValidationError) ||
				isPublicationError(value, StorageRecordError) ||
				isPublicationError(value, SyntaxError) ||
				isPublicationError(value, TypeError)
			) {
				visited.add(value);
				const cause: unknown = value.cause;
				return cause === undefined || inspectStructure(cause);
			}
			return inspectSource(value);
		} catch {
			return false;
		}
	}
	return inspectSource(failure);
}

function samePublicationReservation(first: StoredPublicationRecord, current: StoredPublicationRecord): boolean {
	const { state: _firstState, failure: _firstFailure, registry: _firstRegistry, ...firstCore } = first;
	const { state: _currentState, failure: _currentFailure, registry: _currentRegistry, ...currentCore } = current;
	return JSON.stringify(firstCore) === JSON.stringify(currentCore);
}

function mediaType(path: string): string {
	const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
	const types: Readonly<Record<string, string>> = {
		html: "text/html",
		htm: "text/html",
		md: "text/markdown",
		css: "text/css",
		js: "text/javascript",
		mjs: "text/javascript",
		json: "application/json",
		txt: "text/plain",
		svg: "image/svg+xml",
		png: "image/png",
		jpg: "image/jpeg",
		jpeg: "image/jpeg",
		gif: "image/gif",
		webp: "image/webp",
		woff: "font/woff",
		woff2: "font/woff2",
		pdf: "application/pdf",
	};
	return types[extension] ?? "application/octet-stream";
}

/** Commits content and reserves a pending successor. Registry attempts require an explicit protocol gate. */
export class Publications {
	readonly #root: StoreRoot;
	readonly #gate: PublicationGate;
	readonly #options: PublicationOptions;
	readonly #namespace: PublicationNamespace;
	readonly #operationLimits: PublicationOperationLimits;
	constructor(root: StoreRoot, gate: PublicationGate, options: PublicationOptions = {}) {
		this.#root = root;
		this.#gate = gate;
		this.#options = options;
		this.#operationLimits = parsePublicationOperationLimits(
			options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS,
		);
		this.#namespace = new PublicationNamespace(root, this.#operationLimits, options.recordIo);
	}

	publish(value: unknown, admission: LockScope): Promise<CommittedPublication> {
		const input = ownPublication(value, this.#root.identity.storageId, this.#root.modelLimits);
		const recovery: {
			record?: PublicationRecord;
			committed?: CommittedPublication;
			outcome?: Promise<CommittedPublication>;
			recordFailure?: PublicationConflictError;
			headConflict?: Readonly<PublicationConflictError>;
			primaryOnly: boolean;
		} = { primaryOnly: false };
		const remember = (result: CommittedPublication): void => {
			recovery.committed = structuredClone(result);
		};
		const validateRecord: (
			record: StoredPublicationRecord,
			primary?: unknown,
		) => asserts record is PublicationRecord = (record, primary) => {
			if (
				isDraftReservation(record) ||
				operationKeyDigest(record.operation) !== operationKeyDigest(input.operation) ||
				record.requestDigest !== input.requestDigest ||
				record.draftSource !== undefined ||
				(recovery.record && !samePublicationReservation(recovery.record, record))
			) {
				const failure = new PublicationConflictError(
					"operation",
					primary === undefined ? undefined : { cause: errorCause(primary) },
				);
				recovery.recordFailure = failure;
				throw failure;
			}
		};
		const onHeadConflict = (failure: Readonly<PublicationConflictError>): void => {
			recovery.headConflict = failure;
		};
		return this.#root.track(
			admission,
			async () => {
				let inspect = (failure: unknown): Promise<CommittedPublication> =>
					this.#recoverExisting(input, failure, remember);
				const recover = (failure: unknown): Promise<CommittedPublication> => {
					if (recovery.committed) {
						return Promise.resolve(structuredClone(recovery.committed));
					}
					if (recovery.recordFailure || recovery.outcome) {
						return rejectUnreservedPublication(failure);
					}
					const primary = errorCause(failure);
					recovery.outcome = Promise.try(async () => {
						try {
							return await inspect(primary);
						} catch (error) {
							// Retain later cleanup causes and terminal settlement when recovery only returns its primary.
							recovery.primaryOnly = error === primary;
							throw error;
						}
					});
					return recovery.outcome;
				};
				try {
					const recovered = await this.#namespaceLock<CommittedPublication | void>(
						admission,
						async (scope) => {
							// Once entered, the authoritative record read owns its failures; do not retry a rejected read.
							inspect = rejectUnreservedPublication;
							const existing = await this.#namespace.read(input.operation);
							if (
								existing &&
								(existing.kind !== "publish" ||
									existing.requestDigest !== input.requestDigest ||
									isDraftReservation(existing) ||
									existing.draftSource !== undefined)
							) {
								throw new PublicationConflictError("operation");
							}
							if (!existing) {
								await this.#namespace.admit(input.operation);
							}
							recovery.record =
								existing?.kind === "publish" && !isDraftReservation(existing)
									? existing
									: await this.#reserve(input, scope);
							inspect = async (failure: unknown): Promise<CommittedPublication> => {
								if (!recovery.record) {
									throw errorCause(failure);
								}
								const result = await this.#recoverCommit(recovery.record, failure);
								remember(result);
								this.#consumeIfEligible(recovery.record);
								return result;
							};
						},
						(failure) => recover(failure),
					);
					if (recovered) {
						return recovered;
					}
					return await this.#locked(
						this.#root.operationPaths(input.operation).lock,
						admission,
						async (scope) => {
							const record = await this.#requireRecord(input.operation);
							validateRecord(record);
							try {
								return await this.#publish(input, record, scope, recover, remember, onHeadConflict);
							} catch (error) {
								if (recovery.committed || recovery.recordFailure || (recovery.outcome && !recovery.primaryOnly)) {
									return recover(error);
								}
								try {
									const result = await this.#settleFailure(
										record,
										error,
										scope,
										validateRecord,
										(failure) =>
											recovery.headConflict !== undefined && primaryAttemptFailure(failure) === recovery.headConflict,
									);
									if (result) {
										remember(result);
										this.#consumeIfEligible(record);
										return result;
									}
								} catch (settlementError) {
									recovery.primaryOnly = false;
									recovery.outcome = rejectUnreservedPublication(settlementError);
									return recovery.outcome;
								}
								throw errorCause(error);
							}
						},
						recover,
					);
				} catch (error) {
					return recover(error);
				}
			},
			(failure) => {
				if (recovery.committed) {
					return structuredClone(recovery.committed);
				}
				throw errorCause(failure);
			},
		);
	}

	/** Journals the immutable selector and allocation before reading any editable source bytes. */
	publishDraft(value: unknown, admission: LockScope): Promise<CommittedPublication> {
		const input = ownDraftPublication(value, this.#root.identity.storageId, this.#root.modelLimits);
		const recovery: {
			record?: StoredPublicationRecord;
			inventory?: PublicationInventory;
			committed?: CommittedPublication;
			outcome?: Promise<CommittedPublication>;
			recordFailure?: Error;
			headConflict?: Readonly<PublicationConflictError>;
			primaryOnly: boolean;
		} = { primaryOnly: false };
		const remember = (result: CommittedPublication): void => {
			recovery.committed = structuredClone(result);
		};
		const validateRecord = (record: StoredPublicationRecord, primary?: unknown): void => {
			try {
				if (
					record.requestDigest !== input.requestDigest ||
					!record.draftSource ||
					operationKeyDigest(record.operation) !== operationKeyDigest(input.operation)
				) {
					throw new PublicationConflictError(
						"operation",
						primary === undefined ? undefined : { cause: errorCause(primary) },
					);
				}
				if (recovery.record) {
					requirePublicationContinuation(recovery.record, record, recovery.inventory);
				}
			} catch (error) {
				recovery.recordFailure = errorCause(error);
				throw recovery.recordFailure;
			}
		};
		const adopt = (record: StoredPublicationRecord, primary?: unknown): void => {
			validateRecord(record, primary);
			recovery.record = record;
		};
		const rememberCapture = (record: PublicationRecord): void => {
			recovery.inventory = { sha256: record.result.version.sha256, files: record.result.version.files };
		};
		const onHeadConflict = (failure: Readonly<PublicationConflictError>): void => {
			recovery.headConflict = failure;
		};
		return this.#root.track(
			admission,
			async () => {
				let inspect = (failure: unknown): Promise<CommittedPublication> =>
					this.#recoverExisting(input, failure, remember, adopt);
				const inspectRecord = async (failure: unknown): Promise<CommittedPublication> => {
					if (!recovery.record) {
						throw errorCause(failure);
					}
					const result = await this.#recoverCommit(recovery.record, failure, adopt);
					remember(result);
					this.#consumeIfEligible(recovery.record);
					return result;
				};
				const recover = (failure: unknown): Promise<CommittedPublication> => {
					if (recovery.committed) {
						return Promise.resolve(structuredClone(recovery.committed));
					}
					if (recovery.recordFailure || recovery.outcome) {
						return rejectUnreservedPublication(failure);
					}
					const primary = errorCause(failure);
					recovery.outcome = Promise.try(async () => {
						try {
							return await inspect(primary);
						} catch (error) {
							recovery.primaryOnly = error === primary;
							throw error;
						}
					});
					return recovery.outcome;
				};
				const settle = async (
					record: StoredPublicationRecord,
					failure: unknown,
					scope: LockScope,
				): Promise<CommittedPublication> => {
					if (recovery.committed || recovery.recordFailure || (recovery.outcome && !recovery.primaryOnly)) {
						return recover(failure);
					}
					try {
						const result = await this.#settleFailure(
							record,
							failure,
							scope,
							validateRecord,
							(error) => recovery.headConflict !== undefined && primaryAttemptFailure(error) === recovery.headConflict,
						);
						if (result) {
							remember(result);
							this.#consumeIfEligible(recovery.record ?? record);
							return result;
						}
					} catch (error) {
						recovery.primaryOnly = false;
						recovery.outcome = rejectUnreservedPublication(error);
						return recovery.outcome;
					}
					throw errorCause(failure);
				};
				const ownership: { lock?: AcquiredPublicationLock } = {};
				const operationLock = this.#root.operationPaths(input.operation).lock;
				let fresh = false;
				const recoverRecord = async (failure: unknown): Promise<StoredPublicationRecord> => {
					await recover(failure);
					if (!recovery.record) {
						throw errorCause(failure);
					}
					return recovery.record;
				};
				try {
					await this.#namespaceLock<StoredPublicationRecord | void>(
						admission,
						async (scope) => {
							inspect = rejectUnreservedPublication;
							const existing = await this.#namespace.read(input.operation);
							if (existing && existing.kind !== "publish") {
								throw new PublicationConflictError("operation");
							}
							if (!existing) {
								await this.#namespace.admit(input.operation);
							}
							adopt(existing ?? (await this.#reserveDraft(input, scope)));
							inspect = inspectRecord;
							if (!existing) {
								// Existing owners need this fence; only a fresh reserver may acquire its operation lock here.
								ownership.lock = await this.#acquireLock(operationLock, scope);
								fresh = true;
							}
						},
						recoverRecord,
					);
					if (recovery.committed) {
						return structuredClone(recovery.committed);
					}
					const acquired = ownership.lock;
					delete ownership.lock;
					return await this.#locked(
						operationLock,
						admission,
						async (scope) => {
							let record = await this.#namespaceLock(
								scope,
								async () => {
									inspect = rejectUnreservedPublication;
									const current = await this.#requireRecord(input.operation);
									adopt(current);
									inspect = inspectRecord;
									return current;
								},
								recoverRecord,
							);
							if (recovery.committed) {
								return structuredClone(recovery.committed);
							}
							try {
								if (record.state === "draft-failed") {
									throw new PublicationFailedError(record.failure);
								}
								if (record.state === "draft-reserved") {
									const reservation = record;
									await this.#namespaceLock(scope, async (namespaceScope) => {
										this.#requireBinding(reservation.origin, reservation.binding);
										const manifest = await readReferenceManifest(
											this.#root,
											reservation.result.version.ref,
											namespaceScope,
										);
										this.#checkHead(reservation, manifest, onHeadConflict);
										await this.#checkPendingAppData(reservation, manifest, namespaceScope);
									});
									record = await this.#captureDraft(reservation, scope, fresh, rememberCapture);
									adopt(record);
								}
								return await this.#publish(input, record, scope, recover, remember, onHeadConflict);
							} catch (error) {
								return settle(record, error, scope);
							}
						},
						recover,
						acquired,
					);
				} catch (error) {
					if (ownership.lock) {
						const [closed] = await Promise.allSettled([Promise.try(() => ownership.lock?.native.close())]);
						if (closed.status === "rejected") {
							return recover(publicationFailure(error, closed.reason, "Publication admission and lock release failed"));
						}
					}
					return recover(error);
				}
			},
			(failure) => {
				if (recovery.committed) {
					return structuredClone(recovery.committed);
				}
				throw errorCause(failure);
			},
		);
	}

	operation(
		scopeValue: unknown,
		id: unknown,
		admission: LockScope,
		consumer?: Pick<LockScope, "signal">,
	): Promise<PublicationOperation> {
		const key = this.#operationKey(scopeValue, id);
		const recovery: {
			record?: StoredPublicationRecord;
			committed?: Extract<PublicationOperation, { readonly status: "committed" }>;
			attempted: boolean;
		} = { attempted: false };
		const adopt = (record: StoredPublicationRecord): void => {
			if (recovery.record) {
				requirePublicationContinuation(recovery.record, record);
			}
			recovery.record = record;
		};
		const recover = async (failure: unknown): Promise<PublicationOperation> => {
			if (recovery.committed) {
				return structuredClone(recovery.committed);
			}
			if (!recovery.record || recovery.attempted || consumer?.signal?.aborted === true) {
				throw errorCause(failure);
			}
			recovery.attempted = true;
			const result = await this.#recoverCommit(recovery.record, failure, adopt, consumer);
			recovery.committed = this.#committedOperation(recovery.record, result);
			return structuredClone(recovery.committed);
		};
		return this.#root.track(
			admission,
			async () => {
				consumer?.signal?.throwIfAborted();
				await this.#namespaceLock(admission, async () => {
					adopt(await this.#requireRecord(key, consumer?.signal));
				});
				consumer?.signal?.throwIfAborted();
				return this.#locked(
					this.#root.operationPaths(key).lock,
					admission,
					async () => {
						const record = await this.#requireRecord(key, consumer?.signal);
						adopt(record);
						const inspection = await this.#inspect(record, adopt, consumer).catch((error: unknown) => {
							recovery.attempted = true;
							throw error;
						});
						if (inspection.status === "committed") {
							recovery.committed = structuredClone(inspection);
						}
						return inspection;
					},
					recover,
				);
			},
			(failure) => {
				if (recovery.committed) {
					return structuredClone(recovery.committed);
				}
				throw errorCause(failure);
			},
		);
	}

	operations(scopeValue: unknown, filter: unknown, admission: LockScope): Promise<Page<PublicationOperation>> {
		const originScope = parsePublicationScope(scopeValue);
		const page = new PublicationPage(this.#root.identity.storageId, originScope, filter);
		return this.#root.track(admission, () =>
			this.#namespaceLock(admission, async () => {
				const directory = await this.#namespace.directory();
				await directory.inspectEntries(this.#operationLimits.entries, async (name) => {
					if (!/^[a-f\d]{64}\.json$/u.test(name)) {
						if (!isCaptureCleanupStagingName(name)) {
							page.add(name);
						}
						return;
					}
					const record = await this.#namespace.readName(name);
					if (!record) {
						throw new PublicationOperationMissingError();
					}
					if (record.kind === "capture-cleanup") {
						return;
					}
					const matches =
						record.operation.sessionId === originScope.sessionId &&
						record.operation.consumerId === originScope.consumerId;
					const inspection = matches && record.kind === "publish" ? await this.#inspect(record) : undefined;
					page.add(name, publicationListingDigest([record, inspection]), inspection);
				});
				return page.finish();
			}),
		);
	}

	/** Inspects the actual commit first. Uncommitted sources are not recaptured without their original owned input. */
	reconcile(scopeValue: unknown, id: unknown, admission: LockScope): Promise<PublicationOperation> {
		const key = this.#operationKey(scopeValue, id);
		const recovery: {
			record?: StoredPublicationRecord;
			inventory?: PublicationInventory;
			committed?: Extract<PublicationOperation, { readonly status: "committed" }>;
			outcome?: Promise<CommittedPublication>;
			headConflict?: Readonly<PublicationConflictError>;
			primaryOnly: boolean;
		} = { primaryOnly: false };
		const remember = (result: CommittedPublication): void => {
			if (recovery.record) {
				recovery.committed = this.#committedOperation(recovery.record, result);
			}
		};
		const onHeadConflict = (failure: Readonly<PublicationConflictError>): void => {
			recovery.headConflict = failure;
		};
		const isHeadConflict = (failure: unknown): boolean =>
			recovery.headConflict !== undefined && primaryAttemptFailure(failure) === recovery.headConflict;
		const validateRecord = (record: StoredPublicationRecord): void => {
			if (recovery.record) {
				requirePublicationContinuation(recovery.record, record, recovery.inventory);
			}
		};
		const adopt = (record: StoredPublicationRecord): void => {
			validateRecord(record);
			recovery.record = record;
		};
		const rememberCapture = (record: PublicationRecord): void => {
			recovery.inventory = { sha256: record.result.version.sha256, files: record.result.version.files };
		};
		return this.#root.track(
			admission,
			async () => {
				let inspect = async (failure: unknown): Promise<CommittedPublication> => {
					const record = await this.#requireRecord(key)
						.then((candidate) => {
							adopt(candidate);
							return candidate;
						})
						.catch((error: unknown) => {
							throw new PublicationRecoveryError(failure, error);
						});
					return this.#recoverCommit(record, failure, adopt);
				};
				const recoverCommit = (failure: unknown): Promise<CommittedPublication> => {
					if (recovery.committed) {
						return Promise.resolve(structuredClone(recovery.committed.result));
					}
					if (recovery.outcome) {
						return rejectUnreservedPublication(failure);
					}
					const primary = errorCause(failure);
					recovery.outcome = Promise.try(async () => {
						try {
							const result = await inspect(primary);
							remember(result);
							return result;
						} catch (error) {
							recovery.primaryOnly = error === primary;
							throw error;
						}
					});
					return recovery.outcome;
				};
				const recover = async (failure: unknown): Promise<PublicationOperation> => {
					await recoverCommit(failure);
					if (!recovery.committed) {
						throw errorCause(failure);
					}
					return structuredClone(recovery.committed);
				};
				const settle = async (
					record: StoredPublicationRecord,
					failure: unknown,
					scope: LockScope,
				): Promise<CommittedPublication | undefined> => {
					if (recovery.committed || (recovery.outcome && !recovery.primaryOnly)) {
						return recoverCommit(failure);
					}
					try {
						const result = await this.#settleFailure(record, failure, scope, validateRecord, isHeadConflict);
						if (result) {
							remember(result);
						} else if (isPublicationError(failure, AggregateError) && isHeadConflict(failure)) {
							throw failure;
						}
						return result;
					} catch (error) {
						recovery.primaryOnly = false;
						recovery.outcome = rejectUnreservedPublication(error);
						return recovery.outcome;
					}
				};
				try {
					await this.#namespaceLock(admission, async () => {
						inspect = rejectUnreservedPublication;
						adopt(await this.#requireRecord(key));
						inspect = (failure) => {
							if (!recovery.record) {
								return rejectUnreservedPublication(failure);
							}
							return this.#recoverCommit(recovery.record, failure, adopt);
						};
					});
					return await this.#locked(
						this.#root.operationPaths(key).lock,
						admission,
						async (scope) => {
							let record = await this.#requireRecord(key);
							adopt(record);
							const committed = await this.#committed(record, scope, adopt).catch((error: unknown) => {
								recovery.outcome = rejectUnreservedPublication(error);
								return recovery.outcome;
							});
							if (committed) {
								remember(committed);
								if (record.state !== "committed") {
									await this.#complete(record, scope, recoverCommit);
								}
							} else {
								const resumed = await this.#reconcilePending(
									record,
									scope,
									recoverCommit,
									remember,
									(failure) => settle(record, failure, scope),
									onHeadConflict,
									rememberCapture,
								);
								if (!resumed) {
									const current = await this.#requireRecord(key);
									adopt(current);
									return this.#uncommittedOperation(current);
								}
							}
							if (isDraftReservation(record)) {
								record = await this.#requireCapturedRecord(key);
								adopt(record);
							}
							this.#consumeIfEligible(record);
							if (!this.#gate.record || record.registry?.status === "recorded") {
								return this.#committedOperation(record, record.result);
							}
							return this.#namespaceLock(scope, async (namespaceScope) => {
								try {
									if (namespaceScope.signal?.aborted === true) {
										throw new LockCancelledError(this.#root.operationPaths(key).record);
									}
									const registry = decodePublicationRegistry(
										this.#gate.record?.(
											structuredClone(record.origin),
											publicationRecordId(key),
											structuredClone(record.result),
										),
										key,
									);
									const { failure: _failure, ...core } = record;
									const completed: PublicationRecord = { ...core, state: "committed", registry };
									recovery.record = completed;
									remember(completed.result);
									await this.#namespace.write(completed, namespaceScope);
									return this.#committedOperation(completed, completed.result);
								} catch (error) {
									return recover(error);
								}
							});
						},
						recover,
					);
				} catch (error) {
					return recover(error);
				}
			},
			(failure) => {
				if (recovery.committed) {
					return structuredClone(recovery.committed);
				}
				throw errorCause(failure);
			},
		);
	}

	#operationKey(scopeValue: unknown, operationId: unknown): OperationKey {
		return parseOperationKey({
			storageId: this.#root.identity.storageId,
			...parsePublicationScope(scopeValue),
			operationId,
		});
	}

	async #requireRecord(key: OperationKey, signal?: Readonly<AbortSignal>): Promise<StoredPublicationRecord> {
		const record = await this.#namespace.read(key, signal);
		if (!record) {
			throw new PublicationOperationMissingError();
		}
		if (record.kind !== "publish") {
			throw new PublicationConflictError("operation");
		}
		return record;
	}

	async #requireCapturedRecord(key: OperationKey): Promise<PublicationRecord> {
		const record = await this.#requireRecord(key);
		if (isDraftReservation(record)) {
			throw new StorageRecordError("publication operation", new InputValidationError("Expected captured publication"));
		}
		return record;
	}

	async #inspect(
		record: StoredPublicationRecord,
		validateRecord?: (record: StoredPublicationRecord) => void,
		consumer?: Pick<LockScope, "signal">,
	): Promise<PublicationOperation> {
		const result = await this.#committed(record, {}, validateRecord, consumer);
		return result ? this.#committedOperation(record, result) : this.#uncommittedOperation(record);
	}

	#uncommittedOperation(record: StoredPublicationRecord): PublicationOperation {
		const core = {
			kind: "publish" as const,
			operationId: record.operation.operationId,
			origin: structuredClone(record.origin),
			requestDigest: record.requestDigest,
			recordId: publicationRecordId(record.operation),
		};
		if (record.state === "failed" || record.state === "draft-failed") {
			return { ...core, status: "failed", error: structuredClone(record.failure) };
		}
		return { ...core, status: "pending", phase: "capturing" };
	}

	#committedOperation(
		record: StoredPublicationRecord,
		result: CommittedPublication,
	): Extract<PublicationOperation, { readonly status: "committed" }> {
		return {
			kind: "publish",
			operationId: record.operation.operationId,
			origin: structuredClone(record.origin),
			requestDigest: record.requestDigest,
			recordId: publicationRecordId(record.operation),
			status: "committed",
			result: structuredClone(result),
			...(record.registry
				? {
						receipt: {
							operationId: record.operation.operationId,
							binding: structuredClone(result.successorBinding),
							version: structuredClone(result.version),
							registry: structuredClone(record.registry),
						},
					}
				: {}),
		};
	}

	async #acquireLock(path: string, admission: LockScope): Promise<AcquiredPublicationLock> {
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		const directory = await ancestor.child("locks");
		const prior = await directory.file(basename(path));
		const native = await this.#root.locks.acquire(path, admission.signal ? { signal: admission.signal } : {});
		return { native, directory, prior };
	}

	async #locked<Output>(
		path: string,
		admission: LockScope,
		use: (scope: LockScope) => Promise<Output>,
		recover: (failure: unknown) => Promise<Output>,
		acquired?: AcquiredPublicationLock,
	): Promise<Output> {
		const [ownership] = await Promise.allSettled([Promise.try(() => acquired ?? this.#acquireLock(path, admission))]);
		if (ownership.status === "rejected") {
			return recover(ownership.reason);
		}
		const { native: lock, directory: locks, prior: before } = ownership.value;
		const [result] = await Promise.allSettled([
			Promise.try(async () => {
				await before?.();
				const verify = await locks.file(basename(path));
				if (!verify) {
					throw new InputValidationError("Missing publication lock");
				}
				const output = await lock.run(async (scope) => {
					try {
						return await use(scope);
					} catch (error) {
						// Resolve committed descendants before their native child scope can retain a rejection.
						return recover(error);
					}
				}, admission.signal);
				await verify();
				await locks.verify();
				return output;
			}),
		]);
		const [released] = await Promise.allSettled([Promise.try(() => lock.close())]);
		if (released.status === "rejected") {
			const failure: unknown =
				result.status === "rejected"
					? publicationFailure(result.reason, released.reason, "Publication and lock release failed")
					: released.reason;
			return recover(failure);
		}
		if (result.status === "rejected") {
			return recover(result.reason);
		}
		return result.value;
	}

	#namespaceLock<Output>(
		admission: LockScope,
		use: (scope: LockScope) => Promise<Output>,
		recover: (failure: unknown) => Promise<Output> = rejectUnreservedPublication<Output>,
	): Promise<Output> {
		return this.#locked(join(this.#root.paths.locks, "operations.lock"), admission, use, recover);
	}

	#write(record: StoredPublicationRecord, scope: LockScope): Promise<void> {
		return this.#namespaceLock(scope, (namespaceScope) => this.#namespace.write(record, namespaceScope));
	}

	#currentBinding(origin: OperationOrigin): BindingSnapshot | undefined {
		const current = this.#gate.validate(origin);
		if (current === undefined) {
			return undefined;
		}
		const binding = decodeBindingSnapshot(current);
		if (
			binding.id !== origin.bindingId ||
			binding.generation !== origin.bindingGeneration ||
			binding.feedback.sessionId !== origin.sessionId
		) {
			return undefined;
		}
		return binding;
	}

	#requireBinding(origin: OperationOrigin, expected?: BindingSnapshot): BindingSnapshot {
		const current = this.#currentBinding(origin);
		if (!current || (expected && JSON.stringify(current) !== JSON.stringify(expected))) {
			throw new PublicationConflictError("generation");
		}
		return current;
	}

	#consumeIfEligible(record: StoredPublicationRecord): void {
		if (isDraftReservation(record)) {
			return;
		}
		const current = this.#currentBinding(record.origin);
		if (current && JSON.stringify(current) === JSON.stringify(record.binding)) {
			this.#gate.consume(record.origin, structuredClone(record.result));
		}
	}

	/** Keep the operations fence from the manifest read through the predecessor journal proof. */
	async #publicationAppData(
		appData: boolean | undefined,
		baseVersion: number | undefined,
		manifest: ArtefactManifest | undefined,
		scope: LockScope,
	): Promise<Pick<PublishInput, "appData">> {
		if (appData !== undefined) {
			return { appData };
		}
		if (!manifest?.head || manifest.head.version !== baseVersion) {
			return {};
		}
		const head = manifest.versions.find((version) => version.ref.version === manifest.head?.version);
		if (!head) {
			throw new StorageRecordError("publication commit", new InputValidationError("Missing head metadata"));
		}
		await this.#namespace.requirePublicationMember(manifest, head, scope);
		return head.appData === undefined ? {} : { appData: head.appData };
	}

	async #checkPendingAppData(
		record: StoredPublicationRecord,
		manifest: ArtefactManifest | undefined,
		scope: LockScope,
	): Promise<void> {
		const requested = record.draftSource?.request.appData ?? record.requestedAppData;
		const { appData } = await this.#publicationAppData(requested, record.base_version, manifest, scope);
		if (record.result.version.appData !== appData) {
			throw new StorageRecordError(
				"publication operation",
				new InputValidationError("Reserved application data setting disagrees with the request or predecessor"),
			);
		}
	}

	async #reserveDraft(input: DraftPublicationInput, scope: LockScope): Promise<DraftPublicationReservation> {
		const binding = this.#requireBinding(input.origin);
		if (
			binding.id !== input.request.bindingId ||
			binding.generation !== input.request.expectedBindingGeneration ||
			binding.draft?.id !== input.request.source.draftId
		) {
			throw new PublicationConflictError("generation");
		}
		const inspected = await new Drafts(this.#root, this.#options.drafts).inspect(
			{ id: input.request.source.draftId },
			scope,
		);
		const owner = inspected.birthOwner;
		if (
			JSON.stringify(inspected.draft) !== JSON.stringify(binding.draft) ||
			owner.artefactId !== binding.artefactId ||
			owner.bindingId !== binding.id ||
			owner.sessionId !== input.origin.sessionId
		) {
			throw new DraftConflictError(inspected.draft.id);
		}
		const manifest = await readArtefactManifest(this.#root, binding.artefactId, scope);
		const appData = await this.#publicationAppData(input.request.appData, input.request.base_version, manifest, scope);
		const metadata = manifest ?? input.initialArtefact;
		if (
			!metadata ||
			metadata.format !== inspected.format ||
			(!manifest && (metadata.workspaceId !== owner.workspaceId || metadata.sessionId !== owner.sessionId))
		) {
			throw new DraftConflictError(inspected.draft.id);
		}
		const generation = parseIdentifier("generation", `generation_${randomUUID()}`);
		if (!generation.ok) {
			throw new InputValidationError("Invalid generated binding generation");
		}
		const { record, write } = await new VersionAllocations(this.#root).prepareReservation(
			binding.artefactId,
			input.operation,
			scope,
			(claim) => {
				const reservation = decodeStoredPublicationRecord(
					{
						schemaVersion: 1,
						kind: "publish",
						operation: input.operation,
						origin: input.origin,
						binding,
						requestDigest: input.requestDigest,
						...(input.request.base_version === undefined ? {} : { base_version: input.request.base_version }),
						...(input.initialArtefact ? { initialArtefact: input.initialArtefact } : {}),
						draftSource: { request: input.request, birthOwner: owner },
						state: "draft-reserved",
						result: {
							version: {
								ref: claim.ref,
								title: input.request.title ?? metadata.title,
								versionDescription: input.request.versionDescription,
								createdAt: (this.#options.now?.() ?? new Date()).toISOString(),
								libraryBundleId: input.bundleDigest,
								...appData,
							},
							successorBinding: { ...binding, generation: generation.value, selectedVersion: claim.ref },
						},
					},
					input.operation,
					this.#root.modelLimits,
				);
				if (reservation.state !== "draft-reserved") {
					throw new InputValidationError("Expected draft reservation");
				}
				return { record: reservation, write: this.#namespace.prepareWrite(reservation) };
			},
		);
		await write(scope);
		return record;
	}

	async #captureDraft(
		record: DraftPublicationReservation,
		scope: LockScope,
		fresh: boolean,
		rememberCapture?: (record: PublicationRecord) => void,
	): Promise<PublicationRecord> {
		const captures = new SealedCaptures(this.#root, this.#root.fileLimits, undefined, this.#options.captureReadIo);
		let capture: SealedCapture | undefined = undefined;
		if (fresh) {
			const files = await new Drafts(this.#root, this.#options.drafts).collect(
				{ id: record.draftSource.request.source.draftId, owner: record.draftSource.birthOwner },
				scope,
			);
			capture = await captures.create(record.operation, files, scope);
		} else {
			const inspected = await captures.inspect(record.operation, scope);
			if (!inspected.ok) {
				throw inspected.error;
			}
			({ capture } = inspected);
		}
		const inventory = sealedCaptureInfo(capture);
		const captured = decodePublicationRecord(
			{
				...record,
				state: "capturing",
				result: {
					...record.result,
					version: {
						...record.result.version,
						sha256: inventory.digest,
						files: inventory.files.map(({ path, bytes, sha256 }) => ({
							path,
							bytes,
							sha256,
							mediaType: mediaType(path),
						})),
					},
				},
			},
			record.operation,
			this.#root.modelLimits,
		);
		rememberCapture?.(captured);
		await this.#write(captured, scope);
		return captured;
	}

	async #reserve(input: PublicationInput, scope: LockScope): Promise<PublicationRecord> {
		const binding = this.#requireBinding(input.origin);
		if (binding.id !== input.request.bindingId || binding.generation !== input.request.expectedBindingGeneration) {
			throw new PublicationConflictError("generation");
		}
		const manifest = await readArtefactManifest(this.#root, binding.artefactId, scope);
		const appData = await this.#publicationAppData(input.request.appData, input.request.base_version, manifest, scope);
		const metadata = manifest ?? input.initialArtefact;
		if (!metadata) {
			throw new InputValidationError("First publication requires initial artefact metadata");
		}
		const entry = "index.html";
		const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(input.files), this.#root.fileLimits);
		if (!inventory.files.some((file) => file.path === entry)) {
			throw new InputValidationError("Missing format entry file");
		}
		const generation = parseIdentifier("generation", `generation_${randomUUID()}`);
		if (!generation.ok) {
			throw new InputValidationError("Invalid generated binding generation");
		}
		const { record, write } = await new VersionAllocations(this.#root).prepareReservation(
			binding.artefactId,
			input.operation,
			scope,
			(claim) => {
				const result: CommittedPublication = {
					version: {
						ref: claim.ref,
						title: input.request.title ?? metadata.title,
						versionDescription: input.request.versionDescription,
						createdAt: (this.#options.now?.() ?? new Date()).toISOString(),
						sha256: inventory.digest,
						files: inventory.files.map(({ path, bytes, sha256 }) => ({
							path,
							bytes,
							sha256,
							mediaType: mediaType(path),
						})),
						libraryBundleId: input.bundleDigest,
						...appData,
					},
					successorBinding: { ...binding, generation: generation.value, selectedVersion: claim.ref },
				};
				const reservation = decodePublicationRecord(
					{
						schemaVersion: 1,
						kind: "publish",
						operation: input.operation,
						...(input.request.base_version === undefined ? {} : { base_version: input.request.base_version }),
						...(input.request.appData === undefined ? {} : { requestedAppData: input.request.appData }),
						origin: input.origin,
						binding,
						...(manifest ? {} : { initialArtefact: metadata }),
						requestDigest: input.requestDigest,
						state: "reserved",
						result,
					},
					input.operation,
					this.#root.modelLimits,
				);
				return { record: reservation, write: this.#namespace.prepareWrite(reservation) };
			},
		);
		await write(scope);
		return record;
	}

	#checkHead(
		record: StoredPublicationRecord,
		manifest: ArtefactManifest | undefined,
		onConflict?: (failure: Readonly<PublicationConflictError>) => void,
	): void {
		if (!publicationFollowsHead(record, manifest?.head?.version)) {
			const failure = new PublicationConflictError("head");
			onConflict?.(failure);
			throw failure;
		}
		if ((manifest?.versions.length ?? 0) >= this.#root.modelLimits.versions) {
			throw new PublicationLimitError(this.#root.modelLimits.versions);
		}
	}

	#checkCapture(record: PublicationRecord, capture: SealedCapture): void {
		const captured = sealedCaptureInfo(capture);
		const reserved = parseCaptureInventory(
			record.result.version.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
			this.#root.fileLimits,
		);
		if (
			captured.digest !== record.result.version.sha256 ||
			JSON.stringify(captured.files) !== JSON.stringify(reserved.files)
		) {
			throw new CaptureEvidenceError("mismatch", captured.directory);
		}
	}

	async #reconcilePending(
		reservation: StoredPublicationRecord,
		scope: LockScope,
		recover: (failure: unknown) => Promise<CommittedPublication>,
		remember: (result: CommittedPublication) => void,
		settle: (failure: unknown) => Promise<CommittedPublication | undefined>,
		onHeadConflict: (failure: Readonly<PublicationConflictError>) => void,
		rememberCapture?: (record: PublicationRecord) => void,
	): Promise<CommittedPublication | undefined> {
		if (reservation.state === "failed" || reservation.state === "draft-failed") {
			return undefined;
		}
		let preliminaryFailure: Error | undefined = undefined;
		let preliminaryConflict: Readonly<PublicationConflictError> | undefined = undefined;
		const checked = await this.#namespaceLock(scope, async (namespaceScope) => {
			const [head] = await Promise.allSettled([
				Promise.try(async () => {
					this.#requireBinding(reservation.origin, reservation.binding);
					const manifest = await readReferenceManifest(this.#root, reservation.result.version.ref, namespaceScope);
					this.#checkHead(reservation, manifest, (failure) => {
						preliminaryConflict = failure;
						onHeadConflict(failure);
					});
					return manifest;
				}),
			]);
			if (head.status === "rejected") {
				// Settlement can take the same fence, so retain the failure through native drainage.
				preliminaryFailure = errorCause(head.reason);
				return { status: "blocked" as const, failure: preliminaryFailure };
			}
			if (reservation.state === "capturing" && !reservation.draftSource) {
				// The sealed capture must prove this same inventory before the pending result can commit.
				requirePendingFilePublicationRequest(reservation);
			}
			await this.#checkPendingAppData(reservation, head.value, namespaceScope);
			return { status: "ready" as const };
		}).catch((error: unknown) => {
			if (!preliminaryFailure) {
				throw errorCause(error);
			}
			const failure = publicationFailure(
				preliminaryFailure,
				error,
				"Publication head check and namespace fence failed",
			);
			if (preliminaryFailure !== preliminaryConflict) {
				throw failure;
			}
			return { status: "blocked" as const, failure };
		});
		if (checked.status === "blocked") {
			return settle(checked.failure);
		}
		let record: StoredPublicationRecord = reservation;
		try {
			if (record.state === "draft-reserved") {
				record = await this.#captureDraft(record, scope, false, rememberCapture);
			}
			if (record.state !== "capturing") {
				return undefined;
			}
			const captured = await new SealedCaptures(
				this.#root,
				this.#root.fileLimits,
				undefined,
				this.#options.captureReadIo,
			).inspect(record.operation, scope);
			if (!captured.ok) {
				throw captured.error;
			}
			this.#checkCapture(record, captured.capture);
			const bundlePath = join(this.#root.paths.libraries, record.result.version.libraryBundleId);
			const available = await lstat(bundlePath).then(
				() => true,
				(error: unknown) => {
					if (hasFileErrorCode(error, "ENOENT")) {
						return false;
					}
					throw errorCause(error);
				},
			);
			if (!available) {
				return undefined;
			}
			await this.#retainPending(record, scope);
			await new LibraryBundles(this.#root).open(record.result.version.libraryBundleId, scope);
			return await this.#installAndCommit(record, captured.capture, scope, recover, remember, onHeadConflict);
		} catch (error) {
			return settle(error);
		}
	}

	async #settleFailure(
		record: StoredPublicationRecord,
		primary: unknown,
		scope: LockScope,
		validateRecord?: (record: StoredPublicationRecord, primary?: unknown) => void,
		isHeadConflict: (failure: unknown) => boolean = headConflict,
	): Promise<CommittedPublication | undefined> {
		try {
			const committed = await this.#committed(record, {}, validateRecord);
			if (committed) {
				return committed;
			}
		} catch (error) {
			throw new PublicationRecoveryError(primary, error);
		}
		const current = await this.#requireRecord(record.operation)
			.then((candidate) => {
				requirePublicationContinuation(record, candidate);
				return candidate;
			})
			.catch((error: unknown) => {
				throw new PublicationRecoveryError(primary, error);
			});
		validateRecord?.(current, primary);
		if (current.state === "failed" || current.state === "draft-failed") {
			return undefined;
		}
		let code: PublicationFailure["code"] | undefined = undefined;
		if (
			current.state === "draft-reserved" &&
			draftSourceChanged(primary, join(this.#root.paths.drafts, current.draftSource.request.source.draftId))
		) {
			code = "source_changed";
		} else if (isHeadConflict(primary)) {
			code = "conflict";
		} else if (
			(current.state === "capturing" || current.state === "draft-reserved") &&
			captureSourceChanged(primary, this.#root.operationPaths(record.operation).capture)
		) {
			code = "source_changed";
		}
		if (!code) {
			return undefined;
		}
		const failure = publicationFailureOutcome(current.operation, code);
		try {
			return await this.#namespaceLock<CommittedPublication | undefined>(scope, async (namespaceScope) => {
				const committed = await this.#committed(current, {}, validateRecord);
				if (committed) {
					return committed;
				}
				await this.#namespace.write(
					isDraftReservation(current)
						? { ...current, state: "draft-failed", failure }
						: { ...current, state: "failed", failure },
					namespaceScope,
				);
				return committed;
			});
		} catch (error) {
			try {
				const committed = await this.#committed(current, {}, validateRecord);
				if (committed) {
					return committed;
				}
			} catch (recoveryError) {
				throw new PublicationRecoveryError(
					primary,
					publicationFailure(error, recoveryError, "Terminal outcome write and commit recovery failed"),
				);
			}
			throw new PublicationFailurePersistenceError(primary, error);
		}
	}

	async #committed(
		record: StoredPublicationRecord,
		options: { readonly signal?: Readonly<AbortSignal> | undefined } = {},
		validateRecord?: (record: StoredPublicationRecord) => void,
		consumer?: Pick<LockScope, "signal">,
	): Promise<CommittedPublication | undefined> {
		let canonical = record;
		const reads = new PublicationCommitReads(this.#root, (operation) =>
			this.#requireRecord(operation, consumer?.signal),
		);
		const result = await reads.read(record, consumer ?? options, (current) => {
			validateRecord?.(current);
			canonical = current;
		});
		if (result && !isDraftReservation(canonical)) {
			this.#rememberCommitted(canonical);
		}
		return result;
	}

	#rememberCommitted(record: PublicationRecord): void {
		const { failure: _failure, ...core } = record;
		this.#gate.committed?.(structuredClone({ ...core, state: "committed" }));
	}

	async #publish(
		input: PublicationInput | DraftPublicationInput,
		reservation: PublicationRecord,
		scope: LockScope,
		recover: (failure: unknown) => Promise<CommittedPublication>,
		remember: (result: CommittedPublication) => void,
		onHeadConflict: (failure: Readonly<PublicationConflictError>) => void,
	): Promise<CommittedPublication> {
		let record = reservation;
		const recovered = await this.#committed(record, scope);
		if (recovered) {
			remember(recovered);
			if (record.state !== "committed") {
				await this.#complete(record, scope, recover);
			}
			this.#consumeIfEligible(record);
			return recovered;
		}
		if (record.state === "failed") {
			throw new PublicationFailedError(record.failure);
		}
		await this.#namespaceLock(scope, async (namespaceScope) => {
			this.#requireBinding(record.origin, record.binding);
			const manifest = await readReferenceManifest(this.#root, record.result.version.ref, namespaceScope);
			this.#checkHead(record, manifest, onHeadConflict);
			if ("files" in input && record.requestedAppData !== input.request.appData) {
				throw new StorageRecordError(
					"publication operation",
					new InputValidationError("Reserved application data request disagrees with the supplied request"),
				);
			}
			await this.#checkPendingAppData(record, manifest, namespaceScope);
		});
		await this.#retainPending(record, scope);
		const captures = new SealedCaptures(this.#root, this.#root.fileLimits, undefined, this.#options.captureReadIo);
		const captureExists = await lstat(this.#root.operationPaths(input.operation).capture).then(
			() => true,
			(error: unknown) => {
				if (hasFileErrorCode(error, "ENOENT")) {
					return false;
				}
				throw errorCause(error);
			},
		);
		const create = record.state === "reserved" && !captureExists;
		if (record.state === "reserved") {
			record = { ...record, state: "capturing" };
			await this.#write(record, scope);
		}
		if (create && !("files" in input)) {
			throw new PublicationFailedError(publicationFailureOutcome(record.operation, "source_changed"));
		}
		const capture =
			create && "files" in input
				? await captures.create(input.operation, input.files, scope)
				: await captures.open(input.operation, scope);
		this.#checkCapture(record, capture);
		await new LibraryBundles(this.#root).ensure(input.bundleFiles, scope);
		return this.#installAndCommit(record, capture, scope, recover, remember, onHeadConflict);
	}

	async #retainPending(record: PublicationRecord, scope: LockScope): Promise<void> {
		// Retain original operation dependencies conservatively, including throughout resumed commit attempts.
		await new RetainedReferences(this.#root).run(scope, (fence) =>
			fence.retainPendingPublication({
				id: publicationRecordId(record.operation),
				operation: record.operation,
				ref: record.result.version.ref,
				inventoryDigest: record.result.version.sha256,
				libraryBundleId: record.result.version.libraryBundleId,
			}),
		);
	}

	async #installAndCommit(
		record: PublicationRecord,
		capture: SealedCapture,
		scope: LockScope,
		recover: (failure: unknown) => Promise<CommittedPublication>,
		remember?: (result: CommittedPublication) => void,
		onHeadConflict?: (failure: Readonly<PublicationConflictError>) => void,
	): Promise<CommittedPublication> {
		const claim = { schemaVersion: 1 as const, operation: record.operation, ref: record.result.version.ref };
		const envelopes = new VersionEnvelopes(this.#root, this.#root.fileLimits);
		const allocations = new VersionAllocations(this.#root);
		const installed = await allocations.run(
			record.binding.artefactId,
			record.operation,
			scope,
			(allocated, _paths, allocationScope) => {
				if (allocated.ref.version !== claim.ref.version) {
					throw new PublicationConflictError("operation");
				}
				return envelopes.inspect(capture, claim, allocationScope);
			},
		);
		if (installed.status !== "installed") {
			const prepared = await envelopes.prepare(capture, scope);
			await allocations.run(
				record.binding.artefactId,
				record.operation,
				scope,
				(allocated, _paths, allocationScope) => {
					if (allocated.ref.version !== claim.ref.version) {
						throw new PublicationConflictError("operation");
					}
					return envelopes.install(prepared, claim, allocationScope);
				},
			);
		}
		// Pending retention excludes deletion throughout this final commit section.
		const result = await this.#namespaceLock(
			scope,
			(namespaceScope) =>
				this.#locked(
					join(this.#root.paths.locks, `binding-${record.binding.id}.lock`),
					namespaceScope,
					(bindingScope) =>
						this.#locked(
							this.#root.artefactPaths(record.binding.artefactId).lock,
							bindingScope,
							(commitScope) => this.#commit(record, commitScope, recover, remember, onHeadConflict),
							recover,
						),
					recover,
				),
			recover,
		);
		// Namespace allocation can acquire an artefact lock; complete only after the CAS locks are released.
		await this.#complete(record, scope, recover);
		return result;
	}

	async #commit(
		record: PublicationRecord,
		scope: LockScope,
		recover: (failure: unknown) => Promise<CommittedPublication>,
		remember?: (result: CommittedPublication) => void,
		onHeadConflict?: (failure: Readonly<PublicationConflictError>) => void,
	): Promise<CommittedPublication> {
		const paths = this.#root.artefactPaths(record.binding.artefactId);
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		const artefacts = await ancestor.child("artefacts");
		const directory = await artefacts.child(record.binding.artefactId);
		const manifest = await readReferenceManifest(this.#root, record.result.version.ref, scope);
		this.#checkHead(record, manifest, onHeadConflict);
		const predecessors = await this.#namespace.committedPredecessors(record.binding, record.operation, scope);
		const initial = manifest ?? record.initialArtefact;
		if (!initial) {
			throw new InputValidationError("Missing initial artefact metadata");
		}
		const next = decodeArtefactManifest(
			{
				...initial,
				schemaVersion: 1,
				storageId: this.#root.identity.storageId,
				id: record.binding.artefactId,
				revision: (manifest?.revision ?? 0) + 1,
				title: record.result.version.title,
				head: record.result.version.ref,
				versions: [...(manifest?.versions ?? []), record.result.version],
				publications: [
					...(manifest?.publications ?? []),
					{ operation: record.operation, requestDigest: record.requestDigest, ref: record.result.version.ref },
				],
			},
			this.#root.identity.storageId,
			record.binding.artefactId,
			this.#root.modelLimits,
		);
		const text = JSON.stringify(next);
		if (Buffer.byteLength(text) > VERSION_ALLOCATION_LIMITS.manifestBytes) {
			throw new InputValidationError("Manifest exceeds its byte limit");
		}
		await directory.verify();
		await directory.file("manifest.json");
		const attempt: { conflict?: PublicationConflictError } = {};
		try {
			await finaliseAtomicText(
				paths.directory,
				"manifest.json",
				text,
				(temporary, path) => {
					if (scope.signal?.aborted === true) {
						throw new LockCancelledError(path);
					}
					if (predecessors.some((candidate) => this.#gate.eligible(structuredClone(candidate)))) {
						attempt.conflict = new PublicationConflictError("generation");
						throw attempt.conflict;
					}
					this.#requireBinding(record.origin, record.binding);
					(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
					this.#rememberCommitted(record);
					remember?.(record.result);
					this.#consumeIfEligible(record);
				},
				scope.signal ? { signal: scope.signal } : {},
				this.#options.manifestIo ?? nodeAtomicFileIo,
			);
		} catch (error) {
			// Read independent of cancellation while native locks and the admitted pipeline remain alive.
			await recover(
				attempt.conflict !== undefined && isAtomicFileFailure(error, attempt.conflict) ? attempt.conflict : error,
			);
			this.#consumeIfEligible(record);
		}
		return structuredClone(record.result);
	}

	async #recoverExisting(
		input: PublicationInput | DraftPublicationInput,
		primaryFailure: unknown,
		remember: (result: CommittedPublication) => void,
		adopt?: (record: StoredPublicationRecord, primary?: unknown) => void,
	): Promise<CommittedPublication> {
		let existing: StoredOperation | undefined = undefined;
		try {
			// The owned key and canonical digest are available even before the first namespace lock callback.
			existing = await this.#namespace.read(input.operation);
		} catch (error) {
			throw new PublicationRecoveryError(primaryFailure, error);
		}
		if (
			existing &&
			(existing.kind !== "publish" ||
				existing.requestDigest !== input.requestDigest ||
				("files" in input
					? isDraftReservation(existing) || existing.draftSource !== undefined
					: existing.draftSource === undefined))
		) {
			throw new PublicationConflictError("operation", { cause: errorCause(primaryFailure) });
		}
		if (!existing) {
			throw errorCause(primaryFailure);
		}
		adopt?.(existing, primaryFailure);
		const result = await this.#recoverCommit(existing, primaryFailure, adopt);
		remember(result);
		this.#consumeIfEligible(existing);
		return result;
	}

	#recover(
		record: StoredPublicationRecord,
		primaryFailure: unknown,
		validateRecord?: (record: StoredPublicationRecord) => void,
	): Promise<CommittedPublication> {
		// Native descendants must retain the same failed recovery, not retry or wrap it at every boundary.
		if (
			isPublicationError(primaryFailure, PublicationRecoveryError) ||
			isPublicationError(primaryFailure, PublicationFailurePersistenceError)
		) {
			throw primaryFailure;
		}
		return this.#recoverCommit(record, primaryFailure, validateRecord);
	}

	async #recoverCommit(
		record: StoredPublicationRecord,
		primaryFailure: unknown,
		validateRecord?: (record: StoredPublicationRecord) => void,
		consumer?: Pick<LockScope, "signal">,
	): Promise<CommittedPublication> {
		let committed: CommittedPublication | undefined = undefined;
		try {
			committed = await this.#committed(record, {}, validateRecord, consumer);
		} catch (error) {
			throw new PublicationRecoveryError(primaryFailure, error);
		}
		if (!committed) {
			throw errorCause(primaryFailure);
		}
		return committed;
	}

	async #complete(
		record: StoredPublicationRecord,
		scope: LockScope,
		recoverCommit: (failure: unknown) => Promise<CommittedPublication> = (failure) => this.#recover(record, failure),
	): Promise<void> {
		if (isDraftReservation(record)) {
			const captured = await this.#requireCapturedRecord(record.operation);
			requirePublicationContinuation(record, captured);
			return this.#complete(captured, scope, recoverCommit);
		}
		const { failure: _failure, ...core } = record;
		const recover = async (error: unknown): Promise<void> => {
			await recoverCommit(error);
		};
		await this.#locked(
			join(this.#root.paths.locks, "operations.lock"),
			scope,
			async (namespaceScope) => {
				try {
					await this.#namespace.write({ ...core, state: "committed" }, namespaceScope);
				} catch (error) {
					// Recover before the native namespace child can retain a rejection.
					await recover(error);
				}
			},
			recover,
		);
	}
}
