import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";

import type { CommittedBinding } from "../domain/binding-create.ts";
import {
	copyAttachmentOwner,
	CopyAttachmentConflictError,
	decodeCopyAttachmentRecord,
	ownCopyAttachment,
} from "../domain/copy-attachment.ts";
import type { CopyAttachmentInput, CopyAttachmentRecord } from "../domain/copy-attachment.ts";
import { draftEntry, draftIdentifier } from "../domain/draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import type { AttachmentOrigin } from "../domain/reference-attachment.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import { nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { BindingCreateGate, BindingCreateOptions } from "./binding-creates.ts";
import { Drafts } from "./drafts.ts";
import { errorCause, LockCancelledError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	isCopyAttachment,
	parsePublicationOperationLimits,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "./publication-namespace.ts";
import type { StoredOperation } from "./publication-namespace.ts";
import { readReferenceManifest } from "./retained-reference-metadata.ts";
import { RetainedReferences } from "./retained-references.ts";
import type { StoreRoot } from "./store-root.ts";

class CopyAttachmentRecoveryError extends AggregateError {
	override readonly name = "CopyAttachmentRecoveryError";
	constructor(primaryFailure: unknown, recoveryFailure: unknown) {
		const primary = errorCause(primaryFailure);
		super([primary, errorCause(recoveryFailure)], "Copy attachment failed and commit recovery was unavailable", {
			cause: primary,
		});
	}
}

/** Recoverable, unpublished COPY storage. The caller retains branch and protocol recording authority. */
export class CopyAttachments {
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

	attach(value: unknown, admission: LockScope): Promise<CommittedBinding> {
		const input = ownCopyAttachment(value, this.#root.identity.storageId);
		const recovery: {
			record?: CopyAttachmentRecord;
			receipt?: CommittedBinding;
			unavailable: boolean;
			conflicted: boolean;
		} = {
			unavailable: false,
			conflicted: false,
		};
		const markUnavailable = (): void => {
			recovery.unavailable = true;
		};
		const operationConflict = (options?: Readonly<ErrorOptions>): CopyAttachmentConflictError => {
			recovery.conflicted = true;
			return new CopyAttachmentConflictError("operation", options);
		};
		return this.#root.track(
			admission,
			async () => {
				const acceptCommitted = (record: CopyAttachmentRecord): CommittedBinding => {
					if (record.state !== "committed") {
						throw new InputValidationError("COPY commitment has not been established");
					}
					if (!recovery.receipt) {
						recovery.receipt = structuredClone(record.result);
						this.#consume(record);
					}
					return structuredClone(recovery.receipt);
				};
				const recover = async (failure: unknown): Promise<CommittedBinding> => {
					if (recovery.receipt) {
						return structuredClone(recovery.receipt);
					}
					if (recovery.unavailable || recovery.conflicted) {
						throw errorCause(failure);
					}
					return acceptCommitted(
						await this.#recoverRecord(input, recovery.record, failure, markUnavailable, operationConflict),
					);
				};
				try {
					const namespaceResult = await this.#locked<CommittedBinding | undefined>(
						join(this.#root.paths.locks, "operations.lock"),
						admission,
						async (scope): Promise<CommittedBinding | undefined> => {
							const existing = await this.#namespace.read(input.operation);
							if (existing && (!isCopyAttachment(existing) || !this.#matchesInput(existing, input))) {
								throw operationConflict();
							}
							if (existing && isCopyAttachment(existing)) {
								recovery.record = existing;
								return existing.state === "committed" ? acceptCommitted(existing) : undefined;
							}
							this.#requireOrigin(input.origin);
							await this.#namespace.admit(input.operation);
							recovery.record = await this.#reservation(input, scope);
							await this.#namespace.write(recovery.record, scope);
							return undefined;
						},
						recover,
					);
					if (namespaceResult) {
						return namespaceResult;
					}
					return await this.#locked(
						this.#root.operationPaths(input.operation).lock,
						admission,
						async (scope) => {
							const record = await this.#requireRecord(input, recovery.record, operationConflict);
							recovery.record ??= record;
							if (record.state === "committed") {
								return acceptCommitted(record);
							}
							this.#requireOrigin(record.origin);
							const draft = await new Drafts(this.#root, this.#options.drafts).copyVersionReserved(
								{ id: record.result.binding.draft.id, owner: copyAttachmentOwner(record), ref: record.request.ref },
								scope,
							);
							if (JSON.stringify(draft) !== JSON.stringify(record.result.binding.draft)) {
								throw new StorageRecordError(
									"copy attachment draft",
									new InputValidationError("Materialised draft disagrees with reservation"),
								);
							}
							return this.#locked(
								join(this.#root.paths.locks, "operations.lock"),
								scope,
								async (namespaceScope) => {
									const namespaceRecord = await this.#requireRecord(input, record, operationConflict);
									if (namespaceRecord.state === "committed") {
										return acceptCommitted(namespaceRecord);
									}
									return this.#locked(
										join(this.#root.paths.locks, `binding-${record.result.binding.id}.lock`),
										namespaceScope,
										async (commitScope) => {
											const current = await this.#requireRecord(input, record, operationConflict);
											if (current.state === "committed") {
												return acceptCommitted(current);
											}
											await this.#namespace.write({ ...record, state: "committed" }, commitScope, (temporary, path) => {
												try {
													if (commitScope.signal?.aborted === true) {
														throw new LockCancelledError(path);
													}
													this.#requireOrigin(record.origin);
													(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
													acceptCommitted({ ...record, state: "committed" });
												} catch (error) {
													throw errorCause(error);
												}
											});
											return acceptCommitted({ ...record, state: "committed" });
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
			},
			(failure) => {
				if (recovery.receipt) {
					return structuredClone(recovery.receipt);
				}
				throw errorCause(failure);
			},
		);
	}

	#reservation(input: CopyAttachmentInput, scope: LockScope): Promise<CopyAttachmentRecord> {
		return new RetainedReferences(this.#root).run(scope, async (fence, referenceScope) => {
			await fence.retainPublished({
				id: `attachment:${operationKeyDigest(input.operation)}:${input.request.ref.artefactId}:${input.request.ref.version}`,
				owner: { kind: "operation", operation: input.operation },
				ref: input.request.ref,
			});
			const manifest = await readReferenceManifest(this.#root, input.request.ref, referenceScope);
			const version = manifest?.versions.find((candidate) => sameReference(candidate.ref, input.request.ref));
			if (!manifest || !version) {
				throw new StorageRecordError(
					"copy attachment source",
					new InputValidationError("Missing source manifest version"),
				);
			}
			const artefactId = draftIdentifier("artefact", `artefact_${randomUUID()}`);
			const bindingId = draftIdentifier("binding", `binding_${randomUUID()}`);
			const generation = draftIdentifier("generation", `generation_${randomUUID()}`);
			const draftId = draftIdentifier("draft", `draft_${randomUUID()}`);
			return decodeCopyAttachmentRecord(
				{
					...input,
					schemaVersion: 1,
					kind: "attach",
					state: "reserved",
					result: {
						binding: {
							id: bindingId,
							artefactId,
							generation,
							draft: {
								id: draftId,
								directory: join(this.#root.paths.drafts, draftId, "files"),
								entryFile: draftEntry(manifest.format),
							},
							feedback: {
								kind: input.request.feedback,
								sessionId: input.origin.sessionId,
								bindingId,
								...(input.request.feedback === "consumer" ? { consumerId: input.origin.consumerId } : {}),
							},
						},
						initialArtefact: {
							format: manifest.format,
							title: version.title,
							description: manifest.description,
							workspaceId: input.workspaceId,
							sessionId: input.origin.sessionId,
						},
					},
				},
				input.operation,
			);
		});
	}

	#requireOrigin(origin: AttachmentOrigin): void {
		if (!this.#gate.validate(structuredClone(origin))) {
			throw new CopyAttachmentConflictError("origin");
		}
	}

	#consume(record: CopyAttachmentRecord): void {
		try {
			if (this.#gate.validate(structuredClone(record.origin))) {
				this.#gate.consume(structuredClone(record.origin), structuredClone(record.result));
			}
		} catch {
			// Notification cannot revoke an independently committed binding record.
		}
	}

	#matchesInput(record: CopyAttachmentRecord, input: CopyAttachmentInput): boolean {
		return record.requestDigest === input.requestDigest && record.workspaceId === input.workspaceId;
	}

	#matchesReservation(record: CopyAttachmentRecord, expected: CopyAttachmentRecord): boolean {
		return (
			!(expected.state === "committed" && record.state !== "committed") &&
			JSON.stringify({ ...record, state: expected.state }) === JSON.stringify(expected)
		);
	}

	async #requireRecord(
		input: CopyAttachmentInput,
		expected: CopyAttachmentRecord | undefined,
		operationConflict: () => CopyAttachmentConflictError,
	): Promise<CopyAttachmentRecord> {
		const record = await this.#namespace.read(input.operation);
		if (!record) {
			throw new PublicationOperationMissingError();
		}
		if (
			!isCopyAttachment(record) ||
			!this.#matchesInput(record, input) ||
			(expected !== undefined && !this.#matchesReservation(record, expected))
		) {
			throw operationConflict();
		}
		return record;
	}

	async #recoverRecord(
		input: CopyAttachmentInput,
		record: CopyAttachmentRecord | undefined,
		primary: unknown,
		markUnavailable: () => void,
		operationConflict: (options?: Readonly<ErrorOptions>) => CopyAttachmentConflictError,
	): Promise<CopyAttachmentRecord> {
		const failure = errorCause(primary);
		let stored: StoredOperation | undefined = undefined;
		try {
			stored = await this.#namespace.read(input.operation);
		} catch (error) {
			markUnavailable();
			throw new CopyAttachmentRecoveryError(failure, error);
		}
		if (stored && (!isCopyAttachment(stored) || !this.#matchesInput(stored, input))) {
			throw operationConflict({ cause: failure });
		}
		if (record && stored && !this.#matchesReservation(stored, record)) {
			markUnavailable();
			throw new CopyAttachmentRecoveryError(
				failure,
				new StorageRecordError("copy attachment commit", new InputValidationError("Reservation and binding disagree")),
			);
		}
		if (stored?.state !== "committed") {
			throw failure;
		}
		return stored;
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
					throw new InputValidationError("Missing copy attachment lock");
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
					? new AggregateError([primary, errorCause(released.reason)], "Copy attachment and lock release failed", {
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
