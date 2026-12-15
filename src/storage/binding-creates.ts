import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
	bindingCreateOwner,
	BindingCreateConflictError,
	decodeBindingCreateRecord,
	ownBindingCreate,
} from "../domain/binding-create.ts";
import type {
	BindingCreateInput,
	BindingCreateRecord,
	CommittedBinding,
	CreateOrigin,
} from "../domain/binding-create.ts";
import { draftEntry, draftIdentifier } from "../domain/draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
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
import type { PublicationOperationLimits } from "./publication-namespace.ts";
import { withClosedHandle } from "./sealed-tree-io.ts";
import type { StoreRoot } from "./store-root.ts";

export interface BindingCreateGate {
	readonly revision?: number;
	readonly beforeCommit?: () => void;
	/** True only while the original session, active ancestry and runtime lifetime remain eligible. */
	readonly validate: (origin: CreateOrigin) => boolean;
	/** Refreshes canonical authority only after a deferred attempt has released all mutation locks. */
	readonly refresh?: (origin: CreateOrigin, scope: LockScope) => Promise<boolean>;
	/** Installs the committed binding idempotently. Must not throw or append to Pi. */
	readonly consume: (origin: CreateOrigin, result: CommittedBinding) => void;
}

export interface BindingCreateOptions {
	readonly operationLimits?: PublicationOperationLimits;
	readonly recordIo?: AtomicFileIo;
	readonly drafts?: DraftsOptions;
}

interface BindingCreateRetry {
	readonly kind: "refresh";
	readonly origin: CreateOrigin;
	readonly failure: Error;
}

class BindingCreateRecoveryError extends AggregateError {
	override readonly name = "BindingCreateRecoveryError";
	constructor(primaryFailure: unknown, recoveryFailure: unknown) {
		const primary = errorCause(primaryFailure);
		super([primary, errorCause(recoveryFailure)], "Binding creation failed and commit recovery was unavailable", {
			cause: primary,
		});
	}
}

/** Concrete recoverable CREATE storage. Branch authority and protocol recording remain with the caller. */
export class BindingCreates {
	readonly #root: StoreRoot;
	readonly #gate: BindingCreateGate;
	readonly #options: BindingCreateOptions;
	readonly #namespace: PublicationNamespace;

	constructor(root: StoreRoot, gate: BindingCreateGate, options: BindingCreateOptions = {}) {
		this.#root = root;
		this.#gate = gate;
		this.#options = options;
		this.#namespace = new PublicationNamespace(
			root,
			parsePublicationOperationLimits(options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS),
			options.recordIo,
		);
	}

	create(value: unknown, admission: LockScope): Promise<CommittedBinding> {
		const record = this.createRecord(value, admission);
		const pending = Promise.try(async () => {
			const committed = await record;
			return structuredClone(committed.result);
		});
		void Promise.allSettled([pending]);
		return pending;
	}

	/** Returns the canonical committed metadata at the same drained boundary as the binding result. */
	createRecord(value: unknown, admission: LockScope): Promise<BindingCreateRecord> {
		const input = ownBindingCreate(value, this.#root.identity.storageId);
		const create = async (scope: LockScope): Promise<BindingCreateRecord> => {
			const attempt = await this.#attempt(input, scope);
			if (attempt.kind === "create") {
				return attempt;
			}
			if (this.#gate.refresh && (await this.#gate.refresh(structuredClone(attempt.origin), scope))) {
				return create(scope);
			}
			throw attempt.failure;
		};
		return this.#root.track(admission, create);
	}

	#attempt(input: BindingCreateInput, admission: LockScope): Promise<BindingCreateRecord | BindingCreateRetry> {
		const gate = this.#gate;
		let reserved: BindingCreateRecord | undefined = undefined;
		let committed: BindingCreateRecord | undefined = undefined;
		let retry: BindingCreateRetry | undefined = undefined;
		let admissionFailure: Error | undefined = undefined;
		let canRecover = true;

		const requireOrigin = (origin: CreateOrigin) => {
			if (!gate.validate(structuredClone(origin))) {
				retry = { kind: "refresh", origin, failure: new BindingCreateConflictError("origin") };
				throw retry.failure;
			}
		};

		const complete = (record: BindingCreateRecord) => {
			committed = record;
			this.#consume(record);
			return record;
		};

		const terminal = (failure: Readonly<Error>) => {
			if (committed) {
				return committed;
			}
			if (retry?.failure === failure && gate.refresh) {
				return retry;
			}
			throw errorCause(failure);
		};

		const run = async (scope: LockScope) => {
			const database = this.#root.publications(scope);

			const recover = async (failure: unknown) => {
				const primary = errorCause(failure);
				if (committed || (retry?.failure === primary && gate.refresh) || !canRecover) {
					return terminal(primary);
				}
				canRecover = false;
				const record = await this.#root.track(
					scope,
					(child) => this.#readRecord(input, child, reserved),
					(error) => {
						if (admissionFailure === primary) {
							throw primary;
						}
						throw new BindingCreateRecoveryError(primary, error);
					},
				);
				if (record?.state !== "committed") {
					throw primary;
				}
				return complete(record);
			};

			const locked = async (
				path: string,
				use: (child: LockScope) => Promise<BindingCreateRecord | BindingCreateRetry>,
			) => {
				const lock = await acquireManagedLock(this.#root, path, scope.signal ? { signal: scope.signal } : {});
				return withClosedHandle(lock.native, async () => {
					const result = await lock.native.run((child) => use(child).catch(recover), scope.signal);
					await lock.verify();
					return result;
				});
			};

			try {
				const operationLock = this.#root.operationPaths(input.operation).lock;
				const namespaceLock = join(this.#root.paths.locks, "operations.lock");
				const admitted = await locked(namespaceLock, async (child) => {
					const existing = await this.#readRecord(input, scope).catch((error: unknown) => {
						admissionFailure = errorCause(error);
						throw admissionFailure;
					});
					if (existing) {
						reserved = existing;
						return existing.state === "committed" ? complete(existing) : existing;
					}
					requireOrigin(input.origin);
					await this.#namespace.admit(input.operation, child, () => new BindingCreateConflictError("operation"));
					reserved = this.#reservation(input);
					const record = await database.reserveCreate(reserved);
					this.#checkReservation(record, reserved);
					return record.state === "committed" ? complete(record) : record;
				});
				if (admitted.kind === "refresh" || admitted.state === "committed") {
					return admitted;
				}
				return await locked(operationLock, async (child) => {
					const record = await this.#readRecord(input, scope, admitted);
					if (!record) {
						throw new PublicationOperationMissingError();
					}
					if (record.state === "committed") {
						return complete(record);
					}
					requireOrigin(record.origin);
					await this.#materialise(record, child);
					return locked(namespaceLock, async (commitScope) => {
						const result = await database.commitCreate(record, {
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
						return complete(result);
					});
				});
			} catch (error) {
				return recover(error);
			}
		};
		return this.#root.track(admission, run, terminal);
	}

	async #materialise(record: BindingCreateRecord, scope: LockScope): Promise<void> {
		const draft = await new Drafts(this.#root, this.#options.drafts).createReserved(
			{
				id: record.result.binding.draft.id,
				owner: bindingCreateOwner(record),
				format: record.result.initialArtefact.format,
			},
			scope,
		);
		if (!isDeepStrictEqual(draft, record.result.binding.draft)) {
			throw new StorageRecordError(
				"binding create draft",
				new InputValidationError("Materialised draft disagrees with reservation"),
			);
		}
	}

	#reservation(input: BindingCreateInput): BindingCreateRecord {
		const artefactId = draftIdentifier("artefact", `artefact_${randomUUID()}`);
		const bindingId = draftIdentifier("binding", `binding_${randomUUID()}`);
		const generation = draftIdentifier("generation", `generation_${randomUUID()}`);
		const draftId = draftIdentifier("draft", `draft_${randomUUID()}`);
		return decodeBindingCreateRecord(
			{
				schemaVersion: 1,
				kind: "create",
				operation: input.operation,
				origin: input.origin,
				requestDigest: input.requestDigest,
				state: "reserved",
				result: {
					binding: {
						id: bindingId,
						artefactId,
						generation,
						draft: {
							id: draftId,
							directory: join(this.#root.paths.drafts, draftId, "files"),
							entryFile: draftEntry(input.request.format),
						},
						feedback: {
							kind: input.request.feedback,
							sessionId: input.origin.sessionId,
							bindingId,
							...(input.request.feedback === "consumer" ? { consumerId: input.origin.consumerId } : {}),
						},
					},
					initialArtefact: {
						format: input.request.format,
						title: input.request.title,
						description: input.request.description,
						workspaceId: input.workspaceId,
						sessionId: input.origin.sessionId,
					},
				},
			},
			input.operation,
		);
	}

	#consume(record: BindingCreateRecord): void {
		let eligible = false;
		try {
			eligible = this.#gate.validate(structuredClone(record.origin));
		} catch {
			// Unavailable branch authority forbids consumption, not returning independently committed storage facts.
			return;
		}
		if (eligible) {
			this.#gate.consume(structuredClone(record.origin), structuredClone(record.result));
		}
	}

	async #readRecord(
		input: BindingCreateInput,
		scope: LockScope,
		original?: BindingCreateRecord,
	): Promise<BindingCreateRecord | undefined> {
		const record = await this.#root.publications(scope).read(input.operation);
		if (!record) {
			return undefined;
		}
		if (
			record.kind !== "create" ||
			record.requestDigest !== input.requestDigest ||
			record.result.initialArtefact.workspaceId !== input.workspaceId
		) {
			throw new BindingCreateConflictError("operation");
		}
		this.#checkReservation(record, original);
		return record;
	}

	#checkReservation(record: BindingCreateRecord, original?: BindingCreateRecord): void {
		if (
			record.result.binding.draft.directory !==
				join(this.#root.paths.drafts, record.result.binding.draft.id, "files") ||
			(original && !isDeepStrictEqual(record, { ...original, state: record.state }))
		) {
			throw new StorageRecordError(
				"binding create commit",
				new InputValidationError("Reservation and binding disagree"),
			);
		}
	}
}
