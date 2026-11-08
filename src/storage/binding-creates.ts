import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";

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
import type { PublicationOperationLimits } from "./publication-namespace.ts";
import type { StoreRoot } from "./store-root.ts";

export interface BindingCreateGate {
	/** True only while the original session, active ancestry and runtime lifetime remain eligible. */
	readonly validate: (origin: CreateOrigin) => boolean;
	/** Installs the committed binding idempotently. Must not throw or append to Pi. */
	readonly consume: (origin: CreateOrigin, result: CommittedBinding) => void;
}

export interface BindingCreateOptions {
	readonly operationLimits?: PublicationOperationLimits;
	readonly recordIo?: AtomicFileIo;
	readonly drafts?: DraftsOptions;
	readonly rename?: (temporary: string, path: string) => void;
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
		const input = ownBindingCreate(value, this.#root.identity.storageId);
		const recovery: {
			record?: BindingCreateRecord;
			result?: CommittedBinding;
			admissionFailure?: Error;
			attempted: boolean;
		} = {
			attempted: false,
		};
		const runCreate = async (): Promise<CommittedBinding> => {
			const complete = (record: BindingCreateRecord): CommittedBinding => {
				recovery.result = structuredClone(record.result);
				this.#consume(record);
				return structuredClone(recovery.result);
			};
			const recover = async (failure: unknown): Promise<CommittedBinding> => {
				if (recovery.result) {
					return structuredClone(recovery.result);
				}
				if (recovery.attempted) {
					throw errorCause(failure);
				}
				recovery.attempted = true;
				const record = await this.#recover(
					input,
					recovery.record,
					failure,
					recovery.admissionFailure !== undefined && recovery.admissionFailure === failure,
				);
				recovery.record = record;
				return complete(record);
			};
			const reread = async (): Promise<BindingCreateRecord> => {
				const record = await this.#readRecord(input, recovery.record);
				if (!record) {
					throw new PublicationOperationMissingError();
				}
				recovery.record = record;
				return record;
			};
			try {
				await this.#locked(
					join(this.#root.paths.locks, "operations.lock"),
					admission,
					async (scope) => {
						const existing = await this.#readRecord(input).catch((error: unknown) => {
							const failure = errorCause(error);
							recovery.admissionFailure = failure;
							throw failure;
						});
						if (existing) {
							recovery.record = existing;
							if (existing.state === "committed") {
								complete(existing);
							}
							return;
						}
						this.#requireOrigin(input.origin);
						await this.#namespace.admit(input.operation);
						recovery.record = this.#reservation(input);
						await this.#namespace.write(recovery.record, scope);
					},
					async (failure) => {
						await recover(failure);
					},
				);
				if (recovery.result) {
					return structuredClone(recovery.result);
				}
				return await this.#locked(
					this.#root.operationPaths(input.operation).lock,
					admission,
					async (scope) => {
						const record = await reread();
						if (record.state === "committed") {
							return complete(record);
						}
						this.#requireOrigin(record.origin);
						const draft = await new Drafts(this.#root, this.#options.drafts).createReserved(
							{
								id: record.result.binding.draft.id,
								owner: bindingCreateOwner(record),
								format: record.result.initialArtefact.format,
							},
							scope,
						);
						if (JSON.stringify(draft) !== JSON.stringify(record.result.binding.draft)) {
							throw new StorageRecordError(
								"binding create draft",
								new InputValidationError("Materialised draft disagrees with reservation"),
							);
						}
						return this.#locked(
							join(this.#root.paths.locks, "operations.lock"),
							scope,
							async (namespaceScope) => {
								const current = await reread();
								if (current.state === "committed") {
									return complete(current);
								}
								return this.#locked(
									join(this.#root.paths.locks, `binding-${current.result.binding.id}.lock`),
									namespaceScope,
									async (commitScope) => {
										const latest = await reread();
										if (latest.state === "committed") {
											return complete(latest);
										}
										await this.#namespace.write({ ...latest, state: "committed" }, commitScope, (temporary, path) => {
											if (commitScope.signal?.aborted === true) {
												throw new LockCancelledError(path);
											}
											this.#requireOrigin(latest.origin);
											(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
											complete(latest);
										});
										return structuredClone(latest.result);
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
		return this.#root.track(admission, runCreate, (failure) => {
			if (recovery.result) {
				return structuredClone(recovery.result);
			}
			throw errorCause(failure);
		});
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

	#requireOrigin(origin: CreateOrigin): void {
		if (!this.#gate.validate(structuredClone(origin))) {
			throw new BindingCreateConflictError("origin");
		}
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
		original?: BindingCreateRecord,
	): Promise<BindingCreateRecord | undefined> {
		const record = await this.#namespace.read(input.operation);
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
		if (
			original &&
			((original.state === "committed" && record.state !== "committed") ||
				JSON.stringify({ ...record, state: original.state }) !== JSON.stringify(original))
		) {
			throw new StorageRecordError(
				"binding create commit",
				new InputValidationError("Reservation and binding disagree"),
			);
		}
		return record;
	}

	async #recover(
		input: BindingCreateInput,
		record: BindingCreateRecord | undefined,
		primary: unknown,
		authoritativeAdmissionFailure: boolean,
	): Promise<BindingCreateRecord> {
		let committed: BindingCreateRecord | undefined = undefined;
		try {
			committed = await this.#readRecord(input, record);
		} catch (error) {
			if (authoritativeAdmissionFailure) {
				throw errorCause(primary);
			}
			throw new BindingCreateRecoveryError(primary, error);
		}
		if (committed?.state !== "committed") {
			throw errorCause(primary);
		}
		return committed;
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
					throw new InputValidationError("Missing binding create lock");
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
					? new AggregateError([primary, errorCause(released.reason)], "Binding creation and lock release failed", {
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
