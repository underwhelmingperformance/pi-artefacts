import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";

import type { BindingSnapshot, OperationOrigin } from "../api/types.ts";
import {
	BindingCheckoutConflictError,
	checkoutOwner,
	decodeBindingCheckoutRecord,
	ownBindingCheckout,
} from "../domain/binding-checkout.ts";
import type { BindingCheckoutInput, BindingCheckoutRecord, CommittedCheckout } from "../domain/binding-checkout.ts";
import { draftEntry, draftIdentifier } from "../domain/draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { decodeBindingSnapshot, operationKeyDigest } from "../domain/storage-model.ts";
import { isAtomicFileFailure } from "./atomic-errors.ts";
import { nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { Drafts } from "./drafts.ts";
import type { DraftsOptions } from "./drafts.ts";
import { errorCause, LockCancelledError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	parsePublicationOperationLimits,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "./publication-namespace.ts";
import type { CommittedPredecessor, PublicationOperationLimits, StoredOperation } from "./publication-namespace.ts";
import { readReferenceManifest } from "./retained-reference-metadata.ts";
import { RetainedReferences } from "./retained-references.ts";
import type { StoreRoot } from "./store-root.ts";

export interface BindingCheckoutGate {
	/** Original branch eligibility, independent of the predecessor's current generation. */
	readonly eligible: (candidate: CommittedPredecessor) => boolean;
	/** Actual active membership, current session/workspace and runtime lifetime, checked synchronously without mutation. */
	readonly validate: (origin: OperationOrigin, workspaceId: string) => BindingSnapshot | undefined;
	/** Installs the successor idempotently; must not append to Pi. */
	readonly consume: (origin: OperationOrigin, result: CommittedCheckout) => void;
}

export interface BindingCheckoutOptions {
	readonly operationLimits?: PublicationOperationLimits;
	readonly recordIo?: AtomicFileIo;
	readonly drafts?: DraftsOptions;
	readonly rename?: (temporary: string, path: string) => void;
}

class BindingCheckoutRecoveryError extends AggregateError {
	override readonly name = "BindingCheckoutRecoveryError";
	constructor(primaryFailure: unknown, recoveryFailure: unknown) {
		const primary = errorCause(primaryFailure);
		super([primary, errorCause(recoveryFailure)], "Checkout failed and commit recovery was unavailable", {
			cause: primary,
		});
	}
}

function matchesCheckout(input: BindingCheckoutInput, record: StoredOperation): record is BindingCheckoutRecord {
	return (
		record.kind === "checkout" &&
		record.requestDigest === input.requestDigest &&
		record.workspaceId === input.workspaceId
	);
}

function sameReservation(previous: BindingCheckoutRecord, current: BindingCheckoutRecord): boolean {
	return (
		!(previous.state === "committed" && current.state === "reserved") &&
		JSON.stringify({ ...current, state: previous.state }) === JSON.stringify(previous)
	);
}

/** Recoverable binding selection only; no head mutation or protocol registry claim. */
export class BindingCheckouts {
	readonly #root: StoreRoot;
	readonly #gate: BindingCheckoutGate;
	readonly #options: BindingCheckoutOptions;
	readonly #namespace: PublicationNamespace;
	constructor(root: StoreRoot, gate: BindingCheckoutGate, options: BindingCheckoutOptions = {}) {
		this.#root = root;
		this.#gate = gate;
		this.#options = options;
		this.#namespace = new PublicationNamespace(
			root,
			parsePublicationOperationLimits(options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS),
			options.recordIo,
		);
	}

	checkout(value: unknown, admission: LockScope): Promise<CommittedCheckout> {
		const input = ownBindingCheckout(value, this.#root.identity.storageId);
		const known: { core?: CommittedCheckout } = {};
		const operation = async (): Promise<CommittedCheckout> => {
			const recovery: {
				record?: BindingCheckoutRecord;
				failure?: Error;
			} = {};
			const complete = (record: BindingCheckoutRecord): CommittedCheckout => {
				if (known.core) {
					return structuredClone(known.core);
				}
				known.core = structuredClone(record.result);
				this.#consume(record);
				return structuredClone(known.core);
			};
			const operationConflict = (): BindingCheckoutConflictError => {
				const failure = new BindingCheckoutConflictError("operation");
				recovery.failure = failure;
				return failure;
			};
			const recover = async (primary: unknown): Promise<CommittedCheckout> => {
				if (known.core) {
					return structuredClone(known.core);
				}
				const failure = errorCause(primary);
				if (recovery.failure) {
					throw failure;
				}
				let stored: StoredOperation | undefined = undefined;
				try {
					stored = await this.#namespace.read(input.operation);
				} catch (error) {
					recovery.failure = new BindingCheckoutRecoveryError(failure, error);
					throw recovery.failure;
				}
				if (stored && !matchesCheckout(input, stored)) {
					recovery.failure = new BindingCheckoutConflictError("operation", { cause: failure });
					throw recovery.failure;
				}
				if (recovery.record && stored && !sameReservation(recovery.record, stored)) {
					recovery.failure = new BindingCheckoutRecoveryError(
						failure,
						new StorageRecordError("checkout commit", new InputValidationError("Reservation and binding disagree")),
					);
					throw recovery.failure;
				}
				if (stored) {
					recovery.record = stored;
				}
				if (stored?.state !== "committed") {
					throw failure;
				}
				return complete(stored);
			};
			try {
				const recovered = await this.#locked<CommittedCheckout | false>(
					join(this.#root.paths.locks, "operations.lock"),
					admission,
					async (scope): Promise<CommittedCheckout | false> => {
						const existing = await this.#namespace.read(input.operation);
						if (existing && !matchesCheckout(input, existing)) {
							throw operationConflict();
						}
						if (existing?.kind === "checkout") {
							recovery.record = existing;
							if (existing.state === "committed") {
								return complete(existing);
							}
							return false;
						}
						const binding = this.#requireBinding(input);
						await this.#namespace.admit(input.operation);
						recovery.record = await this.#reservation(input, binding, scope);
						await this.#namespace.write(recovery.record, scope);
						return false;
					},
					recover,
				);
				if (recovered !== false) {
					return recovered;
				}
				return await this.#locked(
					this.#root.operationPaths(input.operation).lock,
					admission,
					async (scope) => {
						const record = await this.#requireRecord(input, recovery.record, operationConflict);
						recovery.record = record;
						if (record.state === "committed") {
							return complete(record);
						}
						this.#requireBinding(record, record.expectedBinding);
						const draft = await new Drafts(this.#root, this.#options.drafts).cloneVersionReserved(
							{
								id: record.result.binding.draft.id,
								owner: checkoutOwner(record),
								ref: record.request.ref,
							},
							scope,
						);
						if (JSON.stringify(draft) !== JSON.stringify(record.result.binding.draft)) {
							throw new StorageRecordError(
								"checkout draft",
								new InputValidationError("Materialised draft disagrees with reservation"),
							);
						}
						return this.#locked(
							join(this.#root.paths.locks, "operations.lock"),
							scope,
							async (namespaceScope) => {
								const observed = await this.#requireRecord(input, recovery.record, operationConflict);
								recovery.record = observed;
								if (observed.state === "committed") {
									return complete(observed);
								}
								return this.#locked(
									join(this.#root.paths.locks, `binding-${observed.result.binding.id}.lock`),
									namespaceScope,
									async (commitScope) => {
										const current = await this.#requireRecord(input, recovery.record, operationConflict);
										recovery.record = current;
										if (current.state === "committed") {
											return complete(current);
										}
										const predecessors = await this.#namespace.committedPredecessors(
											current.expectedBinding,
											current.operation,
											commitScope,
										);
										const committed: BindingCheckoutRecord = { ...current, state: "committed" };
										const attempt: { conflict?: BindingCheckoutConflictError } = {};
										try {
											await this.#namespace.write(committed, commitScope, (temporary, path) => {
												try {
													if (commitScope.signal?.aborted === true) {
														throw new LockCancelledError(path);
													}
													if (predecessors.some((candidate) => this.#gate.eligible(structuredClone(candidate)))) {
														attempt.conflict = new BindingCheckoutConflictError("binding");
														throw attempt.conflict;
													}
													this.#requireBinding(current, current.expectedBinding);
													(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
													recovery.record = committed;
													complete(committed);
												} catch (error) {
													throw errorCause(error);
												}
											});
										} catch (error) {
											if (attempt.conflict !== undefined && isAtomicFileFailure(error, attempt.conflict)) {
												throw attempt.conflict;
											}
											throw error;
										}
										return structuredClone(committed.result);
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
		return this.#root.track(admission, operation, (failure) => {
			if (known.core) {
				return structuredClone(known.core);
			}
			throw errorCause(failure);
		});
	}

	#reservation(
		input: BindingCheckoutInput,
		expectedBinding: BindingSnapshot,
		scope: LockScope,
	): Promise<BindingCheckoutRecord> {
		return new RetainedReferences(this.#root).run(scope, async (fence, referenceScope) => {
			await fence.retainPublished({
				id: `checkout:${operationKeyDigest(input.operation)}:${input.request.ref.artefactId}:${input.request.ref.version}`,
				owner: { kind: "operation", operation: input.operation },
				ref: input.request.ref,
			});
			const manifest = await readReferenceManifest(this.#root, input.request.ref, referenceScope);
			if (!manifest) {
				throw new StorageRecordError("checkout source", new InputValidationError("Missing source manifest"));
			}
			const generation = draftIdentifier("generation", `generation_${randomUUID()}`);
			const draftId = draftIdentifier("draft", `draft_${randomUUID()}`);
			return decodeBindingCheckoutRecord(
				{
					...input,
					schemaVersion: 1,
					kind: "checkout",
					state: "reserved",
					expectedBinding,
					result: {
						binding: {
							...expectedBinding,
							generation,
							selectedVersion: input.request.ref,
							draft: {
								id: draftId,
								directory: join(this.#root.paths.drafts, draftId, "files"),
								entryFile: draftEntry(manifest.format),
								sourceVersion: input.request.ref,
							},
						},
					},
				},
				input.operation,
			);
		});
	}

	#requireBinding(input: BindingCheckoutInput, expected?: BindingSnapshot): BindingSnapshot {
		const current = this.#gate.validate(structuredClone(input.origin), input.workspaceId);
		if (!current) {
			throw new BindingCheckoutConflictError("binding");
		}
		const binding = decodeBindingSnapshot(current);
		if (
			binding.id !== input.request.bindingId ||
			binding.generation !== input.request.expectedBindingGeneration ||
			binding.artefactId !== input.request.ref.artefactId ||
			(expected !== undefined && JSON.stringify(binding) !== JSON.stringify(expected))
		) {
			throw new BindingCheckoutConflictError("binding");
		}
		return binding;
	}

	#consume(record: BindingCheckoutRecord): void {
		try {
			const current = this.#gate.validate(structuredClone(record.origin), record.workspaceId);
			if (current && JSON.stringify(decodeBindingSnapshot(current)) === JSON.stringify(record.expectedBinding)) {
				this.#gate.consume(structuredClone(record.origin), structuredClone(record.result));
			}
		} catch {
			// Notification cannot revoke an independently committed binding.
		}
	}

	async #requireRecord(
		input: BindingCheckoutInput,
		previous: BindingCheckoutRecord | undefined,
		operationConflict: () => BindingCheckoutConflictError,
	): Promise<BindingCheckoutRecord> {
		const record = await this.#namespace.read(input.operation);
		if (!record) {
			throw new PublicationOperationMissingError();
		}
		if (!matchesCheckout(input, record)) {
			throw operationConflict();
		}
		if (previous && !sameReservation(previous, record)) {
			throw new StorageRecordError(
				"checkout reservation",
				new InputValidationError("Reservation changed or regressed while awaiting its lock"),
			);
		}
		return record;
	}

	async #locked<Output>(
		path: string,
		admission: LockScope,
		use: (scope: LockScope) => Promise<Output>,
		recover: (failure: unknown) => Promise<Output>,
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
					throw new InputValidationError("Missing checkout lock");
				}
				const output = await lock.run(async (scope) => {
					try {
						return await use(scope);
					} catch (error) {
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
			const primary = result.status === "rejected" ? errorCause(result.reason) : errorCause(released.reason);
			return recover(
				result.status === "rejected"
					? new AggregateError([primary, errorCause(released.reason)], "Checkout and lock release failed", {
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
