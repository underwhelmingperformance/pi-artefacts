import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { BindingSnapshot, OperationOrigin } from "../api/types.ts";
import {
	BindingCheckoutConflictError,
	checkoutOwner,
	decodeBindingCheckoutRecord,
	ownBindingCheckout,
} from "../domain/binding-checkout.ts";
import type { BindingCheckoutInput, BindingCheckoutRecord } from "../domain/binding-checkout.ts";
import { draftEntry, draftIdentifier } from "../domain/draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { decodeBindingSnapshot, operationKeyDigest } from "../domain/storage-model.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { Drafts } from "./drafts.ts";
import type { DraftsOptions } from "./drafts.ts";
import { errorCause } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { acquireManagedLock } from "./managed-lock.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	parsePublicationOperationLimits,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "./publication-namespace.ts";
import type { CommittedPredecessor, PublicationOperationLimits, StoredOperation } from "./publication-namespace.ts";
import { RetainedReferences } from "./retained-references.ts";
import { withClosedHandle } from "./sealed-tree-io.ts";
import type { StoreRoot } from "./store-root.ts";

export interface BindingCheckoutGate {
	readonly revision?: number;
	readonly beforeCommit?: () => void;
	/** Original branch eligibility, independent of the predecessor's current generation. */
	readonly eligible: (candidate: CommittedPredecessor) => boolean;
	/** Actual active membership, current session/workspace and runtime lifetime, checked synchronously without mutation. */
	readonly validate: (origin: OperationOrigin, workspaceId: string) => BindingSnapshot | undefined;
	/** Receives the verified detached committed record synchronously; must not append to Pi. */
	readonly consume: (record: BindingCheckoutRecord) => void;
}

export interface BindingCheckoutOptions {
	readonly operationLimits?: PublicationOperationLimits;
	readonly recordIo?: AtomicFileIo;
	readonly drafts?: DraftsOptions;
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

	checkout(value: unknown, admission: LockScope): Promise<BindingCheckoutRecord> {
		const input = ownBindingCheckout(value, this.#root.identity.storageId);
		const gate = this.#gate;
		let reserved: BindingCheckoutRecord | undefined = undefined;
		let committed: BindingCheckoutRecord | undefined = undefined;
		let canRecover = true;

		const complete = (record: BindingCheckoutRecord) => {
			committed = record;
			this.#consume(record);
			return record;
		};

		const terminal = (failure: Readonly<Error>) => {
			if (committed) {
				return committed;
			}
			throw errorCause(failure);
		};

		const run = async (scope: LockScope) => {
			const database = this.#root.publications(scope);
			const read = async (cause?: Readonly<Error>): Promise<BindingCheckoutRecord | undefined> => {
				const record = await database.read(input.operation);
				if (!record) {
					return undefined;
				}
				if (!matchesCheckout(input, record)) {
					canRecover = false;
					throw new BindingCheckoutConflictError("operation", cause ? { cause } : undefined);
				}
				this.#checkReservation(record, reserved);
				return record;
			};

			const recover = async (failure: unknown) => {
				const primary = errorCause(failure);
				if (committed || !canRecover) {
					return terminal(primary);
				}
				const recovered = await read(primary).catch((error: unknown) => {
					if (!canRecover) {
						throw errorCause(error);
					}
					canRecover = false;
					throw new BindingCheckoutRecoveryError(primary, error);
				});
				canRecover = false;
				if (recovered?.state !== "committed") {
					throw primary;
				}
				return complete(recovered);
			};

			const locked = async (path: string, use: (child: LockScope) => Promise<BindingCheckoutRecord>) => {
				const lock = await acquireManagedLock(this.#root, path, scope.signal ? { signal: scope.signal } : {});
				return withClosedHandle(lock.native, async () => {
					const result = await lock.native.run((child) => use(child).catch(recover), scope.signal);
					await lock.verify();
					return result;
				});
			};

			try {
				const namespaceLock = join(this.#root.paths.locks, "operations.lock");
				const admitted = await locked(namespaceLock, async (child) => {
					const existing = await read();
					if (existing) {
						reserved = existing;
						return existing.state === "committed" ? complete(existing) : existing;
					}
					const binding = this.#requireBinding(input);
					await this.#namespace.admit(input.operation, child, () => new BindingCheckoutConflictError("operation"));
					reserved = await this.#reservation(input, binding, child);
					const record = await database.reserveCheckout(reserved);
					this.#checkReservation(record, reserved);
					return record.state === "committed" ? complete(record) : record;
				});
				if (admitted.state === "committed") {
					return admitted;
				}
				return await locked(this.#root.operationPaths(input.operation).lock, async (child) => {
					const record = await read();
					if (!record) {
						throw new PublicationOperationMissingError();
					}
					if (record.state === "committed") {
						return complete(record);
					}
					this.#requireBinding(record, record.expectedBinding);
					await this.#materialise(record, child);
					return locked(namespaceLock, async (commitScope) => {
						const result = await database.commitCheckout(record, {
							get revision() {
								return gate.revision ?? 0;
							},
							signal: commitScope.signal,
							eligible: (candidate) => gate.eligible(candidate),
							validate: () => {
								const binding = this.#requireBinding(record, record.expectedBinding);
								gate.beforeCommit?.();
								return binding;
							},
						});
						return complete(result);
					});
				});
			} catch (error) {
				return recover(error);
			}
		};

		return this.#root.track(admission, run, terminal);
	}

	#checkReservation(record: BindingCheckoutRecord, original?: BindingCheckoutRecord): void {
		const { draft } = record.result.binding;
		if (
			draft.directory !== join(this.#root.paths.drafts, draft.id, "files") ||
			(original && !isDeepStrictEqual(record, { ...original, state: record.state }))
		) {
			throw new StorageRecordError(
				"checkout reservation",
				new InputValidationError("Reservation and binding disagree"),
			);
		}
	}

	async #materialise(record: BindingCheckoutRecord, scope: LockScope): Promise<void> {
		const draft = await new Drafts(this.#root, this.#options.drafts).cloneVersionReserved(
			{
				id: record.result.binding.draft.id,
				owner: checkoutOwner(record),
				ref: record.request.ref,
			},
			scope,
		);
		if (!isDeepStrictEqual(draft, record.result.binding.draft)) {
			throw new StorageRecordError(
				"checkout draft",
				new InputValidationError("Materialised draft disagrees with reservation"),
			);
		}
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
			const source = await this.#root.publications(referenceScope).publishedReference(input.request.ref);
			if (!source) {
				throw new StorageRecordError("checkout source", new InputValidationError("Missing source publication"));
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
								entryFile: draftEntry(source.initialArtefact.format),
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
			(expected !== undefined && !isDeepStrictEqual(binding, expected))
		) {
			throw new BindingCheckoutConflictError("binding");
		}
		return binding;
	}

	#consume(record: BindingCheckoutRecord): void {
		try {
			const current = this.#gate.validate(structuredClone(record.origin), record.workspaceId);
			if (current && isDeepStrictEqual(decodeBindingSnapshot(current), record.expectedBinding)) {
				this.#gate.consume(structuredClone(record));
			}
		} catch {
			// Notification cannot revoke an independently committed binding.
		}
	}
}
