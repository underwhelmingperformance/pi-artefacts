/// <reference lib="esnext.error" />

import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";

import type { CommittedBinding } from "../domain/binding-create.ts";
import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import {
	copyAttachmentOwner,
	CopyAttachmentConflictError,
	decodeCopyAttachmentRecord,
	ownCopyAttachment,
	ownDraftCopyAttachment,
} from "../domain/copy-attachment.ts";
import type { CopyAttachmentInput, CopyAttachmentRecord } from "../domain/copy-attachment.ts";
import { checkDraftPaths, draftEntry, draftIdentifier } from "../domain/draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import type { InitialArtefact } from "../domain/publication.ts";
import type { AttachmentOrigin } from "../domain/reference-attachment.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import { AtomicFileError } from "./atomic-errors.ts";
import { nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { BindingCreateGate, BindingCreateOptions } from "./binding-creates.ts";
import { Drafts } from "./drafts.ts";
import { errorCause, LockCancelledError } from "./errors.ts";
import type { KernelLock, LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	isCopyAttachment,
	parsePublicationOperationLimits,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "./publication-namespace.ts";
import type { StoredOperation } from "./publication-namespace.ts";
import { referenceFailure } from "./reference-fence.ts";
import { readReferenceManifest } from "./retained-reference-metadata.ts";
import { RetainedReferences } from "./retained-references.ts";
import { CaptureEvidenceError, SealedCaptures, sealedCaptureInfo } from "./sealed-captures.ts";
import type { StoreRoot } from "./store-root.ts";

export type CopyAttachmentNamespace = Readonly<Pick<PublicationNamespace, "read" | "admit" | "write">>;

class CopyAttachmentRecoveryError extends AggregateError {
	override readonly name = "CopyAttachmentRecoveryError";
	constructor(primaryFailure: unknown, recoveryFailure: unknown) {
		const primary = errorCause(primaryFailure);
		super([primary, errorCause(recoveryFailure)], "Copy attachment failed and commit recovery was unavailable", {
			cause: primary,
		});
	}
}

interface CopyAttachmentRetry {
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

interface AcquiredCopyLock {
	readonly native: KernelLock;
	readonly verify: () => Promise<void>;
}

function missingCapture(value: unknown): boolean {
	if (!Error.isError(value)) {
		return false;
	}
	try {
		return value instanceof CaptureEvidenceError && value.kind === "missing";
	} catch {
		return false;
	}
}

/** Recoverable, unpublished COPY storage. The caller retains branch and protocol recording authority. */
export class CopyAttachments {
	readonly #root: StoreRoot;
	readonly #gate: BindingCreateGate;
	readonly #options: BindingCreateOptions;
	readonly #namespace: CopyAttachmentNamespace;

	constructor(
		root: StoreRoot,
		gate: BindingCreateGate,
		options: BindingCreateOptions = {},
		namespace?: CopyAttachmentNamespace,
	) {
		this.#root = root;
		this.#gate = gate;
		this.#options = options;
		const limits = parsePublicationOperationLimits(options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS);
		this.#namespace = namespace ?? new PublicationNamespace(root, limits, options.recordIo);
	}

	attach(value: unknown, admission: LockScope): Promise<CommittedBinding> {
		return this.#receipt(this.attachRecord(value, admission));
	}

	/** Returns the first checked committed record after the owned native scope drains. */
	attachRecord(value: unknown, admission: LockScope): Promise<CopyAttachmentRecord> {
		return this.#attach(ownCopyAttachment(value, this.#root.identity.storageId), admission);
	}

	/** Private inheritance entry; public AttachInput remains version-addressed. */
	attachDraft(value: unknown, admission: LockScope): Promise<CommittedBinding> {
		return this.#receipt(this.attachDraftRecord(value, admission));
	}

	/** The same checked commit boundary as public copy attachment, for native inheritance recording. */
	attachDraftRecord(value: unknown, admission: LockScope): Promise<CopyAttachmentRecord> {
		return this.#attach(ownDraftCopyAttachment(value, this.#root.identity.storageId), admission);
	}

	#receipt(record: Promise<CopyAttachmentRecord>): Promise<CommittedBinding> {
		const pending = Promise.try(async () => {
			const committed = await record;
			return structuredClone(committed.result);
		});
		void Promise.allSettled([pending]);
		return pending;
	}

	#attach(input: CopyAttachmentInput, admission: LockScope): Promise<CopyAttachmentRecord> {
		const recovery: {
			record?: CopyAttachmentRecord;
			committed?: CopyAttachmentRecord;
			unavailable: boolean;
			conflicted: boolean;
		} = { unavailable: false, conflicted: false };
		const markUnavailable = (): void => {
			recovery.unavailable = true;
		};
		const operationConflict = (options?: Readonly<ErrorOptions>): CopyAttachmentConflictError => {
			recovery.conflicted = true;
			return new CopyAttachmentConflictError("operation", options);
		};
		const runAttachment = async (): Promise<CopyAttachmentRecord | CopyAttachmentRetry> => {
			let retry: CopyAttachmentRetry | undefined = undefined;
			const requireOrigin = (origin: AttachmentOrigin): void => {
				if (!this.#gate.validate(structuredClone(origin))) {
					retry = {
						kind: "refresh",
						origin: structuredClone(origin),
						failure: new CopyAttachmentConflictError("origin"),
					};
					throw retry.failure;
				}
			};
			const ownership: { lock?: AcquiredCopyLock } = {};
			let fresh = false;
			const acceptCommitted = (record: CopyAttachmentRecord): CopyAttachmentRecord => {
				if (record.state !== "committed") {
					throw new InputValidationError("COPY commitment has not been established");
				}
				if (!recovery.committed) {
					recovery.committed = structuredClone(record);
					this.#consume(record);
				}
				return structuredClone(recovery.committed);
			};
			const recover = async (
				failure: unknown,
				allowRefresh = false,
			): Promise<CopyAttachmentRecord | CopyAttachmentRetry> => {
				if (!allowRefresh) {
					retry = undefined;
				}
				if (recovery.committed) {
					return structuredClone(recovery.committed);
				}
				if (recovery.unavailable || recovery.conflicted) {
					throw errorCause(failure);
				}
				if (this.#gate.refresh && retry && isDeferredOriginFailure(failure, retry.failure)) {
					return { ...retry, failure: errorCause(failure) };
				}
				return acceptCommitted(
					await this.#recoverRecord(input, recovery.record, failure, markUnavailable, operationConflict),
				);
			};
			try {
				const namespaceResult = await this.#locked<CopyAttachmentRecord | CopyAttachmentRetry | undefined>(
					join(this.#root.paths.locks, "operations.lock"),
					admission,
					async (scope): Promise<CopyAttachmentRecord | CopyAttachmentRetry | undefined> => {
						const existing = await this.#namespace.read(input.operation);
						if (
							existing &&
							(!isCopyAttachment(existing) ||
								!this.#matchesInput(existing, input) ||
								(recovery.record !== undefined && !this.#matchesReservation(existing, recovery.record)))
						) {
							throw operationConflict();
						}
						if (existing && isCopyAttachment(existing)) {
							recovery.record = existing;
							return existing.state === "committed" ? acceptCommitted(existing) : undefined;
						}
						requireOrigin(input.origin);
						await this.#namespace.admit(input.operation);
						recovery.record = await this.#reservation(input, scope);
						await this.#namespace.write(recovery.record, scope);
						if ("source" in input.request) {
							// Existing owners need the namespace fence; only the fresh reserver acquires here.
							ownership.lock = await this.#acquireLock(this.#root.operationPaths(input.operation).lock, scope);
							fresh = true;
						}
						return undefined;
					},
					recover,
				);
				if (namespaceResult) {
					const { lock } = ownership;
					delete ownership.lock;
					if (lock) {
						await lock.native.close();
					}
					return namespaceResult;
				}
				const acquired = ownership.lock;
				delete ownership.lock;
				return await this.#locked(
					acquired ?? this.#root.operationPaths(input.operation).lock,
					admission,
					async (scope) => {
						let record = await this.#requireRecord(input, recovery.record, operationConflict);
						recovery.record ??= record;
						if (record.state === "committed") {
							return acceptCommitted(record);
						}
						requireOrigin(record.origin);
						if ("source" in record.request) {
							record = await this.#captureDraft(record, scope, fresh, operationConflict);
							recovery.record = record;
						}
						const drafts = new Drafts(this.#root, this.#options.drafts);
						const draft =
							"ref" in record.request
								? await drafts.copyVersionReserved(
										{
											id: record.result.binding.draft.id,
											owner: copyAttachmentOwner(record),
											ref: record.request.ref,
										},
										scope,
									)
								: await drafts.copyCaptureReserved(
										{
											id: record.result.binding.draft.id,
											owner: copyAttachmentOwner(record),
											format: record.request.source.format,
											captureDigest: record.capture?.digest,
										},
										await new SealedCaptures(this.#root, this.#root.fileLimits).read(record.operation, scope),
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
												requireOrigin(record.origin);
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
				if (ownership.lock) {
					const [closed] = await Promise.allSettled([Promise.try(() => ownership.lock?.native.close())]);
					if (closed.status === "rejected") {
						return recover(referenceFailure(error, closed.reason, "COPY admission and lock release failed"));
					}
				}
				return recover(error);
			}
		};
		const attach = async (): Promise<CopyAttachmentRecord> => {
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
			if (recovery.committed) {
				return structuredClone(recovery.committed);
			}
			throw errorCause(failure);
		});
	}

	async #captureDraft(
		record: CopyAttachmentRecord,
		scope: LockScope,
		fresh: boolean,
		operationConflict: () => CopyAttachmentConflictError,
	): Promise<CopyAttachmentRecord> {
		if (!("source" in record.request)) {
			throw operationConflict();
		}
		const captures = new SealedCaptures(this.#root, this.#root.fileLimits);
		const inspected = await captures.inspect(record.operation, scope);
		const capture = inspected.ok
			? inspected.capture
			: await Promise.try(async () => {
					if (!fresh || record.capture || !missingCapture(inspected.error)) {
						throw inspected.error;
					}
					if (!("source" in record.request)) {
						throw operationConflict();
					}
					const { source } = record.request;
					const drafts = new Drafts(this.#root, this.#options.drafts);
					const files = await drafts.collect({ id: source.id, owner: source.birthOwner }, scope, source.format);
					return captures.create(record.operation, files, scope);
				});
		const info = sealedCaptureInfo(capture);
		const inventory = parseCaptureInventory(info.files, this.#root.fileLimits);
		checkDraftPaths(
			inventory.files.map((file) => file.path),
			record.request.source.format,
		);
		if (record.capture && JSON.stringify(record.capture) !== JSON.stringify(inventory)) {
			throw new CaptureEvidenceError("mismatch", info.directory);
		}
		if (record.capture) {
			return record;
		}
		const captured = { ...record, capture: inventory };
		await this.#locked(
			join(this.#root.paths.locks, "operations.lock"),
			scope,
			async (namespaceScope) => {
				const current = await this.#requireRecord(record, record, operationConflict);
				if (current.state !== "reserved") {
					throw operationConflict();
				}
				if (current.capture) {
					if (JSON.stringify(current.capture) !== JSON.stringify(inventory)) {
						throw new CaptureEvidenceError("mismatch", info.directory);
					}
					return;
				}
				await this.#namespace.write(captured, namespaceScope);
			},
			(failure) => Promise.reject(errorCause(failure)),
		);
		return captured;
	}

	#reservation(input: CopyAttachmentInput, scope: LockScope): Promise<CopyAttachmentRecord> {
		if ("source" in input.request) {
			return Promise.resolve(this.#allocate(input, input.request.source));
		}
		const { ref } = input.request;
		return new RetainedReferences(this.#root).run(scope, async (fence, referenceScope) => {
			await fence.retainPublished({
				id: `attachment:${operationKeyDigest(input.operation)}:${ref.artefactId}:${ref.version}`,
				owner: { kind: "operation", operation: input.operation },
				ref,
			});
			const manifest = await readReferenceManifest(this.#root, ref, referenceScope);
			const version = manifest?.versions.find((candidate) => sameReference(candidate.ref, ref));
			if (!manifest || !version) {
				throw new StorageRecordError(
					"copy attachment source",
					new InputValidationError("Missing source manifest version"),
				);
			}
			return this.#allocate(input, {
				format: manifest.format,
				title: version.title,
				description: manifest.description,
			});
		});
	}

	#allocate(
		input: CopyAttachmentInput,
		metadata: Pick<InitialArtefact, "format" | "title" | "description">,
	): CopyAttachmentRecord {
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
							entryFile: draftEntry(metadata.format),
						},
						feedback: {
							kind: input.request.feedback,
							sessionId: input.origin.sessionId,
							bindingId,
							...(input.request.feedback === "consumer" ? { consumerId: input.origin.consumerId } : {}),
						},
					},
					initialArtefact: {
						format: metadata.format,
						title: metadata.title,
						description: metadata.description,
						workspaceId: input.workspaceId,
						sessionId: input.origin.sessionId,
					},
				},
			},
			input.operation,
		);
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
		const { state: _state, capture, ...core } = record;
		const { state: _expectedState, capture: expectedCapture, ...expectedCore } = expected;
		return (
			!(expected.state === "committed" && record.state !== "committed") &&
			JSON.stringify(core) === JSON.stringify(expectedCore) &&
			(expectedCapture === undefined || JSON.stringify(capture) === JSON.stringify(expectedCapture))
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

	async #acquireLock(path: string, admission: LockScope): Promise<AcquiredCopyLock> {
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		const locks = await ancestor.child("locks");
		const before = await locks.file(basename(path));
		const native = await this.#root.locks.acquire(path, admission.signal ? { signal: admission.signal } : {});
		try {
			await before?.();
			const verifyFile = await locks.file(basename(path));
			if (!verifyFile) {
				throw new InputValidationError("Missing copy attachment lock");
			}
			return {
				native,
				verify: async () => {
					await verifyFile();
					await locks.verify();
				},
			};
		} catch (error) {
			const [released] = await Promise.allSettled([Promise.try(() => native.close())]);
			if (released.status === "rejected") {
				throw referenceFailure(error, released.reason, "COPY lock admission and release failed");
			}
			throw errorCause(error);
		}
	}

	async #locked<Output>(
		lock: string | AcquiredCopyLock,
		admission: LockScope,
		use: (scope: LockScope) => Promise<Output>,
		recover: (failure: unknown, allowRefresh?: boolean) => Promise<Output>,
	): Promise<Output> {
		const held = typeof lock === "string" ? await this.#acquireLock(lock, admission) : lock;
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
