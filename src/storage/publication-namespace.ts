import { Buffer } from "node:buffer";
import { constants } from "node:fs";
import { basename, join } from "node:path";

import type { BindingSnapshot, OperationOrigin, VersionInfo } from "../api/types.ts";
import { decodeBindingCheckoutRecord } from "../domain/binding-checkout.ts";
import type { BindingCheckoutRecord } from "../domain/binding-checkout.ts";
import { decodeBindingCreateRecord } from "../domain/binding-create.ts";
import type { BindingCreateRecord } from "../domain/binding-create.ts";
import { bindCaptureCleanupProposal, decodeCaptureCleanupRecord } from "../domain/capture-cleanup.ts";
import type { CaptureCleanupProposal, CaptureCleanupRecord, PendingCaptureCleanup } from "../domain/capture-cleanup.ts";
import { decodeCopyAttachmentRecord } from "../domain/copy-attachment.ts";
import type { CopyAttachmentRecord } from "../domain/copy-attachment.ts";
import { dataFields, fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import { decodeStoredPublicationRecord, PublicationConflictError } from "../domain/publication.ts";
import type { StoredPublicationRecord } from "../domain/publication.ts";
import { decodeReferenceAttachmentRecord } from "../domain/reference-attachment.ts";
import type { ReferenceAttachmentRecord } from "../domain/reference-attachment.ts";
import { sameReference } from "../domain/retained-reference.ts";
import type { RuntimeLeaseFileIdentity } from "../domain/runtime-lease.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import type { ArtefactManifest, OperationKey } from "../domain/storage-model.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { nodeAtomicFileIo } from "./atomic-file-io.ts";
import type { AtomicFileHandle, AtomicFileIo } from "./atomic-file-io.ts";
import { finaliseAtomicText, finaliseReservedAtomicText, readAtomicText, replaceAtomicText } from "./atomic-file.ts";
import { errorCause } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import type { ManagedDirectoryIo } from "./managed-descendants.ts";
import { PublicationCommitReads, publicationCommitVersionDigest } from "./publication-commit.ts";
import { mapDrained, withClosedHandle } from "./sealed-tree-io.ts";
import { checkTreeCancellation } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";

export interface CommittedPredecessor {
	readonly operation: OperationKey;
	readonly origin: OperationOrigin;
}

export type StoredOperation =
	| StoredPublicationRecord
	| BindingCreateRecord
	| ReferenceAttachmentRecord
	| CopyAttachmentRecord
	| BindingCheckoutRecord
	| CaptureCleanupRecord;

export function isReferenceAttachment(record: StoredOperation): record is ReferenceAttachmentRecord {
	return record.kind === "attach" && record.request.mode === "reference";
}

export function isCopyAttachment(record: StoredOperation): record is CopyAttachmentRecord {
	return record.kind === "attach" && record.request.mode === "copy";
}

const captureCleanupStagePrefix = ".capture-cleanup-";
const captureCleanupStageSuffix = ".tmp";
// Keep the completion reserve within the original .capture path budget.
const captureCleanupCompletionSuffix = ".cleanup";

function captureCleanupCompletionName(digest: string): string {
	return `${digest}${captureCleanupCompletionSuffix}`;
}

function captureCleanupCompletionDigest(name: string): string | undefined {
	if (!name.endsWith(captureCleanupCompletionSuffix)) {
		return undefined;
	}
	const digest = name.slice(0, -captureCleanupCompletionSuffix.length);
	return /^[a-f\d]{64}$/u.test(digest) ? digest : undefined;
}

export function isCaptureCleanupStagingName(name: string): boolean {
	return (
		captureCleanupCompletionDigest(name) !== undefined ||
		(name.startsWith(captureCleanupStagePrefix) &&
			name.endsWith(captureCleanupStageSuffix) &&
			/^[a-f\d]{64}$/u.test(name.slice(captureCleanupStagePrefix.length, -captureCleanupStageSuffix.length)))
	);
}

interface CleanupStageIdentity {
	readonly digest: string;
	readonly file: RuntimeLeaseFileIdentity;
	readonly verifyBirthTime: () => Promise<void>;
}

type IdentifyCleanupStage = (path: string, handle: AtomicFileHandle, empty: boolean) => Promise<CleanupStageIdentity>;

type RenameCaptureCleanup = (temporary: string, path: string) => void;

interface CaptureCleanupCommit {
	readonly rename: RenameCaptureCleanup;
	readonly remember: (record: CaptureCleanupRecord) => void;
	readonly requireCommitAuthority?: () => void;
}

export interface PublicationOperationLimits {
	readonly entries: number;
	readonly recordBytes: number;
}

export const DEFAULT_PUBLICATION_OPERATION_LIMITS: PublicationOperationLimits = Object.freeze({
	entries: 4096,
	recordBytes: 1_048_576,
});

export function parsePublicationOperationLimits(value: unknown): PublicationOperationLimits {
	const fields = fixedDataFields(value, [["entries", "recordBytes"]]);
	const entries = fields.get("entries");
	const recordBytes = fields.get("recordBytes");
	if (
		typeof entries !== "number" ||
		!Number.isSafeInteger(entries) ||
		entries < 3 ||
		typeof recordBytes !== "number" ||
		!Number.isSafeInteger(recordBytes) ||
		recordBytes === Number.MAX_SAFE_INTEGER ||
		recordBytes < 1
	) {
		throw new InputValidationError("Invalid publication operation limits");
	}
	return { entries, recordBytes };
}

export class PublicationOperationMissingError extends Error {
	override readonly name = "PublicationOperationMissingError";
	constructor() {
		super("Publication operation is not present in this scope");
	}
}

export class PublicationPartialOperationError extends Error {
	override readonly name = "PublicationPartialOperationError";
	constructor() {
		super("Unreserved operation content is preserved and cannot be adopted");
	}
}

export class PublicationOperationLimitError extends Error {
	override readonly name = "PublicationOperationLimitError";
	readonly kind: "entries" | "recordBytes";
	readonly maximum: number;
	constructor(kind: PublicationOperationLimitError["kind"], maximum: number, options?: Readonly<ErrorOptions>) {
		super("Publication operation capacity is full", options);
		this.kind = kind;
		this.maximum = maximum;
	}
}

async function verifyCleanupStage(
	verify: (opened: RuntimeLeaseFileIdentity) => Promise<void>,
	opened: CleanupStageIdentity,
): Promise<void> {
	await verify(opened.file);
	// The descriptor is closed; the pathname can now have the same device and inode but a different birth time.
	await opened.verifyBirthTime();
}

function completedCaptureCleanup({ completionStage: _stage, ...record }: PendingCaptureCleanup): CaptureCleanupRecord {
	return { ...record, deletion: "complete" };
}

async function requireCompletionPrefix(
	handle: AtomicFileHandle,
	expected: Readonly<Buffer>,
	offset = 0,
): Promise<void> {
	const remaining = expected.byteLength - offset;
	// Read one extra byte to distinguish a complete stage from one with trailing data.
	const chunk = Buffer.alloc(Math.min(65_536, remaining + 1));
	const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, offset);
	if (bytesRead === 0) {
		return;
	}
	if (
		!Number.isInteger(bytesRead) ||
		bytesRead < 0 ||
		bytesRead > chunk.byteLength ||
		bytesRead > remaining ||
		!chunk.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))
	) {
		throw new PublicationPartialOperationError();
	}
	return requireCompletionPrefix(handle, expected, offset + bytesRead);
}

function cleanupStageReleaseError(
	primary: Readonly<Error>,
	releaseFailures: readonly Readonly<Error>[],
): AggregateError {
	return new AggregateError([primary, ...releaseFailures], "Cleanup stage release failed", { cause: primary });
}

function cleanupRenameRecoveryError(primary: Readonly<Error>, recovery: unknown): AggregateError {
	return new AggregateError([primary, errorCause(recovery)], "Capture cleanup rename and head recovery failed", {
		cause: primary,
	});
}

function isStorageRecordError(value: unknown): value is StorageRecordError {
	if (!Error.isError(value)) {
		return false;
	}
	try {
		return value instanceof StorageRecordError;
	} catch {
		// Native Errors can retain their identity while their prototype chain becomes uninspectable.
		return false;
	}
}

/** Read under the operation lock or namespace fence; mutate only under the common namespace fence. */
export class PublicationNamespace {
	readonly #root: StoreRoot;
	readonly #limits: PublicationOperationLimits;
	readonly #io: AtomicFileIo | undefined;
	readonly #directoryIo: ManagedDirectoryIo | undefined;
	constructor(
		root: StoreRoot,
		limits: PublicationOperationLimits,
		io?: AtomicFileIo,
		directoryIo?: ManagedDirectoryIo,
	) {
		this.#root = root;
		this.#limits = limits;
		this.#io = io;
		this.#directoryIo = directoryIo;
	}

	async directory(beforeIo?: () => void): Promise<ManagedDirectory> {
		const ancestor = await ManagedDirectory.admit(this.#root.path, this.#directoryIo, beforeIo);
		return ancestor.child("operations", false, beforeIo);
	}

	async admit(operation: OperationKey): Promise<void> {
		const directory = await this.directory();
		const names = await directory.names(this.#limits.entries);
		const digest = operationKeyDigest(operation);
		if (names.includes(`${digest}.capture`) || names.includes(captureCleanupCompletionName(digest))) {
			throw new PublicationPartialOperationError();
		}
		this.#checkCapacity(names, digest);
	}

	#checkCapacity(names: readonly string[], digest: string, ownStagingName?: string): void {
		const roots = new Set<string>([digest]);
		const companionRoots = new Set<string>();
		let additionalEntries = 0;
		for (const name of names) {
			if (name === ownStagingName) {
				continue;
			}
			const match = /^(?<digest>[a-f\d]{64})\.(?<type>json|capture)$/u.exec(name);
			const completion = captureCleanupCompletionDigest(name);
			const root = match?.groups?.["digest"] ?? completion;
			if (root === undefined) {
				additionalEntries += 1;
				continue;
			}
			roots.add(root);
			if (completion !== undefined || match?.groups?.["type"] === "capture") {
				// A reserve and a capture at the same digest cannot share the operation's companion slot.
				additionalEntries += Number(companionRoots.has(root));
				companionRoots.add(root);
			}
		}
		// One shared sibling-temp slot is sufficient because record replacements use the common fence.
		if (roots.size * 2 + additionalEntries + 1 > this.#limits.entries) {
			throw new PublicationOperationLimitError("entries", this.#limits.entries);
		}
	}

	read(operation: OperationKey, signal?: Readonly<AbortSignal>): Promise<StoredOperation | undefined> {
		return this.readName(basename(this.#root.operationPaths(operation).record), operation, signal);
	}

	async readName(
		name: string,
		expected?: OperationKey,
		signal?: Readonly<AbortSignal>,
	): Promise<StoredOperation | undefined> {
		const beforeIo =
			signal &&
			(() => {
				signal.throwIfAborted();
			});
		const stored = await this.#readNamedRecord(await this.directory(beforeIo), name, expected, signal);
		return stored?.record;
	}

	async readNamedRecord(
		name: string,
		expected?: OperationKey,
	): Promise<{ readonly record: StoredOperation; readonly bytes: number } | undefined> {
		return this.#readNamedRecord(await this.directory(), name, expected);
	}

	async #readNamedRecord(
		directory: ManagedDirectory,
		name: string,
		expected?: OperationKey,
		signal?: Readonly<AbortSignal>,
		requireAdmission?: () => void,
	): Promise<{ readonly record: StoredOperation; readonly bytes: number } | undefined> {
		const beforeIo = () => {
			signal?.throwIfAborted();
			requireAdmission?.();
		};
		const verify = await directory.file(name, beforeIo);
		requireAdmission?.();
		const options = signal ? { signal } : {};
		const stored = await readAtomicText(directory.path, name, this.#limits.recordBytes, options, this.#io);
		await verify?.();
		beforeIo();
		await directory.verify();
		beforeIo();
		if (stored.status === "missing") {
			if (verify) {
				throw new StorageRecordError("publication operation", new InputValidationError("Operation disappeared"));
			}
			return undefined;
		}
		try {
			const value: unknown = JSON.parse(stored.text);
			const kind = dataFields(value).get("kind");
			let record: StoredOperation | undefined = undefined;
			if (kind === "create") {
				record = decodeBindingCreateRecord(value, expected);
			} else if (kind === "checkout") {
				record = decodeBindingCheckoutRecord(value, expected);
			} else if (kind === "attach") {
				record =
					dataFields(dataFields(value).get("request")).get("mode") === "copy"
						? decodeCopyAttachmentRecord(value, expected, this.#root.fileLimits)
						: decodeReferenceAttachmentRecord(value, expected);
			} else if (kind === "capture-cleanup") {
				record = decodeCaptureCleanupRecord(value, expected, this.#root.fileLimits);
			} else {
				record = decodeStoredPublicationRecord(value, expected, this.#root.modelLimits);
			}
			if (basename(this.#root.operationPaths(record.operation).record) !== name) {
				throw new InputValidationError("Operation filename disagrees with scope");
			}
			if (
				(record.kind === "create" || record.kind === "attach" || record.kind === "checkout") &&
				record.result.binding.draft.directory !== join(this.#root.paths.drafts, record.result.binding.draft.id, "files")
			) {
				throw new InputValidationError("Reserved draft path disagrees with its store");
			}
			return { record, bytes: stored.bytes };
		} catch (error) {
			if (isStorageRecordError(error)) {
				throw error;
			}
			throw new StorageRecordError("publication operation", errorCause(error));
		}
	}

	/** Check an exact manifest member against the canonical writer's record without taking another lock. */
	async requirePublicationMember(
		manifest: ArtefactManifest,
		version: VersionInfo,
		scope: LockScope,
		requireAdmission?: () => void,
	): Promise<void> {
		const member = manifest.publications.find((entry) => sameReference(entry.ref, version.ref));
		if (!member) {
			throw new StorageRecordError("publication commit", new InputValidationError("Missing publication evidence"));
		}
		const directory = this.#root.managedDirectory("operations", this.#directoryIo);
		const record = await this.#publication(member.operation, async (name, expected) => {
			const stored = await this.#readNamedRecord(directory, name, expected, scope.signal, requireAdmission);
			return stored?.record;
		});
		PublicationCommitReads.prove(record, {
			requestDigest: member.requestDigest,
			versionDigest: publicationCommitVersionDigest(version),
		});
	}

	/** Keep the namespace fence acquired until the final commit uses these original operation facts. */
	async committedPredecessors(
		binding: BindingSnapshot,
		operation: OperationKey,
		scope: LockScope,
	): Promise<readonly CommittedPredecessor[]> {
		return this.#committedAdvances(await this.directory(), binding, scope, { exclude: operationKeyDigest(operation) });
	}

	/** Use exact-generation evidence under the canonical writer fence. Only removal may try a data fence without waiting. */
	async withCommittedBindingAdvances(
		binding: BindingSnapshot,
		admission: LockScope,
		use: (advances: readonly CommittedPredecessor[], scope: LockScope) => void | Promise<void>,
		requireAdmission?: () => void,
		onReleaseFailure?: (error: Readonly<Error>) => void,
	): Promise<void> {
		const directory = this.#root.managedDirectory("operations", this.#directoryIo);
		const locks = this.#root.managedDirectory("locks");
		const path = join(locks.path, "operations.lock");
		const verify = await locks.file("operations.lock", requireAdmission);
		requireAdmission?.();
		const lock = await this.#root.locks.acquire(path, admission.signal ? { signal: admission.signal } : {});
		const [work] = await Promise.allSettled([
			Promise.try(() =>
				lock.run(async (scope) => {
					requireAdmission?.();
					await verify?.();
					requireAdmission?.();
					this.#root.verifyHeldManagedLock(path, lock);
					const advances = await this.#committedAdvances(directory, binding, scope, {
						consumer: scope,
						...(requireAdmission === undefined ? {} : { requireAdmission }),
					});
					scope.signal?.throwIfAborted();
					return use(advances, scope);
				}, admission.signal),
			),
		]);
		const [release] = await Promise.allSettled([Promise.try(() => lock.close())]);
		if (release.status === "rejected") {
			const failure = errorCause(release.reason);
			if (onReleaseFailure !== undefined) {
				onReleaseFailure(failure);
			} else if (work.status === "rejected") {
				const primary = errorCause(work.reason);
				throw new AggregateError([primary, failure], "Binding advance read and fence release failed", {
					cause: primary,
				});
			} else {
				throw failure;
			}
		}
		if (work.status === "rejected") {
			throw errorCause(work.reason);
		}
	}

	async #committedAdvances(
		directory: ManagedDirectory,
		binding: BindingSnapshot,
		scope: LockScope,
		{
			exclude,
			consumer,
			requireAdmission,
		}: {
			readonly exclude?: string;
			readonly consumer?: Pick<LockScope, "signal">;
			readonly requireAdmission?: () => void;
		},
	): Promise<readonly CommittedPredecessor[]> {
		const signal = consumer?.signal;
		const beforeIo = () => {
			signal?.throwIfAborted();
			requireAdmission?.();
		};
		beforeIo();
		const names = await directory.names(this.#limits.entries, consumer === undefined ? undefined : beforeIo);
		const readName = async (name: string, expected?: OperationKey) => {
			if (consumer === undefined) {
				return this.readName(name, expected);
			}
			const stored = await this.#readNamedRecord(directory, name, expected, signal, requireAdmission);
			return stored?.record;
		};
		const publications = new PublicationCommitReads(this.#root, (key) => this.#publication(key, readName));
		const predecessors = await mapDrained(
			names.filter((entry) => /^[a-f\d]{64}\.json$/u.test(entry)).toSorted(),
			async (name): Promise<CommittedPredecessor | undefined> => {
				const record = await readName(name);
				if (!record) {
					throw new PublicationOperationMissingError();
				}
				if (
					(record.kind !== "checkout" && record.kind !== "publish") ||
					(exclude !== undefined && operationKeyDigest(record.operation) === exclude)
				) {
					return undefined;
				}
				const expected = record.kind === "checkout" ? record.expectedBinding : record.binding;
				if (expected.id !== binding.id || expected.generation !== binding.generation) {
					return undefined;
				}
				beforeIo();
				const committed =
					record.kind === "checkout"
						? record.state === "committed"
						: (await publications.read(record, scope)) !== undefined;
				return committed ? structuredClone({ operation: record.operation, origin: record.origin }) : undefined;
			},
		);
		return predecessors.filter((record) => record !== undefined);
	}

	async #publication(
		operation: OperationKey,
		readName: (name: string, expected: OperationKey) => Promise<StoredOperation | undefined>,
	): Promise<StoredPublicationRecord> {
		const name = basename(this.#root.operationPaths(operation).record);
		const record = await readName(name, operation);
		if (!record) {
			throw new PublicationOperationMissingError();
		}
		if (record.kind !== "publish") {
			throw new PublicationConflictError("operation");
		}
		return record;
	}

	async installCaptureCleanup(
		proposal: CaptureCleanupProposal,
		scope: LockScope,
		identify: IdentifyCleanupStage,
		commit: CaptureCleanupCommit,
	): Promise<PendingCaptureCleanup> {
		const directory = await this.directory();
		const { capture, record: path } = this.#root.operationPaths(proposal.operation);
		const name = basename(path);
		const digest = operationKeyDigest(proposal.operation);
		const reserveName = captureCleanupCompletionName(digest);
		const reserve = join(directory.path, reserveName);
		const stagingName = `${captureCleanupStagePrefix}${digest}${captureCleanupStageSuffix}`;
		const staging = join(directory.path, stagingName);
		const names = await directory.names(this.#limits.entries);
		if (names.includes(basename(capture))) {
			throw new PublicationPartialOperationError();
		}
		const options = scope.signal ? { signal: scope.signal } : {};
		const verifyStaging = await directory.file(stagingName);
		if (verifyStaging) {
			const verifyCompletion = await directory.file(reserveName);
			if (!verifyCompletion) {
				throw new PublicationPartialOperationError();
			}
			const intent: { opened?: CleanupStageIdentity } = {};
			const staged = await readAtomicText(
				directory.path,
				stagingName,
				this.#limits.recordBytes,
				{
					...options,
					checkOpened: async (handle) => {
						intent.opened = await identify(staging, handle, false);
					},
				},
				this.#io,
			);
			const opened = await this.#readCompletionStage(reserve, constants.O_RDONLY, (handle) =>
				identify(reserve, handle, true),
			);
			const bound = bindCaptureCleanupProposal(proposal, opened.digest);
			if (!intent.opened || staged.status !== "found" || staged.text !== JSON.stringify(bound)) {
				throw new PublicationPartialOperationError();
			}
			this.#checkCapacity(names, digest, stagingName);
			await directory.file(name);
			await verifyCleanupStage(verifyCompletion, opened);
			await verifyCleanupStage(verifyStaging, intent.opened);
			await this.#commitCaptureCleanup(directory, bound, scope, commit, (rename) => {
				rename(staging, path);
			});
			await directory.verify();
			return bound;
		}
		if (names.includes(reserveName)) {
			throw new PublicationPartialOperationError();
		}
		this.#checkCapacity(names, digest);
		await directory.file(name);
		const io = this.#io ?? nodeAtomicFileIo;
		const handle = await io.open(
			reserve,
			constants.O_RDWR | constants.O_NOFOLLOW | constants.O_CREAT | constants.O_EXCL,
			0o600,
		);
		const owned: { reserve?: CleanupStageIdentity; intent?: CleanupStageIdentity } = {};
		let mayHaveCommitted = false;
		try {
			const opened = await withClosedHandle(handle, async () => {
				const identified = await identify(reserve, handle, true);
				owned.reserve = identified;
				return identified;
			});
			const bound = bindCaptureCleanupProposal(proposal, opened.digest);
			if (!(await this.#ownsCleanupStage(directory, reserveName, opened))) {
				throw new UnsafeStoreEntryError(reserve);
			}
			await this.#commitCaptureCleanup(
				directory,
				bound,
				scope,
				commit,
				(rename) =>
					finaliseAtomicText(
						directory.path,
						name,
						JSON.stringify(bound),
						rename,
						{
							...options,
							stagingName,
							// The intent and reserve must outlive an ambiguous rename until its head is checked.
							retainStageOnFailure: true,
							checkStaged: async (staged) => {
								const identity = await identify(staging, staged, true);
								owned.intent = identity;
								return () => this.#ownsCleanupStage(directory, stagingName, identity);
							},
						},
						io,
					),
				(possible) => {
					mayHaveCommitted = possible;
				},
			);
			await directory.verify();
			return bound;
		} catch (error) {
			const primary = errorCause(error);
			if (mayHaveCommitted) {
				throw primary;
			}
			const releaseFailures: Error[] = [];
			try {
				let retireReserve = true;
				if (owned.intent && (await this.#ownsCleanupStage(directory, stagingName, owned.intent))) {
					try {
						await io.unlink(staging);
					} catch (unlinkError) {
						if (!hasFileErrorCode(unlinkError, "ENOENT")) {
							releaseFailures.push(errorCause(unlinkError));
							// An unlink error can follow removal. Check the same admitted slot before retiring its witness.
							const present = await directory.file(stagingName);
							await directory.verify();
							retireReserve = present === undefined;
						}
					}
				}
				if (retireReserve && owned.reserve && (await this.#ownsCleanupStage(directory, reserveName, owned.reserve))) {
					await io.unlink(reserve);
				}
			} catch (releaseError) {
				releaseFailures.push(errorCause(releaseError));
			}
			if (releaseFailures.length > 0) {
				throw cleanupStageReleaseError(primary, releaseFailures);
			}
			throw primary;
		}
	}

	async #ownsCleanupStage(directory: ManagedDirectory, name: string, opened: CleanupStageIdentity): Promise<boolean> {
		try {
			const verify = await directory.file(name);
			if (!verify) {
				return false;
			}
			await verifyCleanupStage(verify, opened);
			return true;
		} catch (error) {
			if (error instanceof UnsafeStoreEntryError) {
				return false;
			}
			throw errorCause(error);
		}
	}

	async #commitCaptureCleanup(
		directory: ManagedDirectory,
		record: CaptureCleanupRecord,
		scope: LockScope,
		commit: CaptureCleanupCommit,
		write: (rename: RenameCaptureCleanup) => Promise<unknown> | void,
		markPossibleCommit?: (possible: boolean) => void,
	): Promise<void> {
		let renameFailed = false;
		try {
			await write((temporary, path) => {
				commit.requireCommitAuthority?.();
				checkTreeCancellation(path, scope.signal);
				markPossibleCommit?.(true);
				try {
					commit.rename(temporary, path);
				} catch (error) {
					renameFailed = true;
					throw errorCause(error);
				}
				commit.remember(record);
			});
		} catch (error) {
			const primary = errorCause(error);
			if (!renameFailed) {
				throw primary;
			}
			// Inspect the original admitted namespace even if cancellation accompanied the rename error.
			const { record: path } = this.#root.operationPaths(record.operation);
			const [head] = await Promise.allSettled([this.#readNamedRecord(directory, basename(path), record.operation)]);
			if (head.status === "rejected") {
				throw cleanupRenameRecoveryError(primary, head.reason);
			}
			const stored = head.value?.record;
			if (stored === undefined) {
				markPossibleCommit?.(false);
			} else if (stored.kind === "capture-cleanup" && JSON.stringify(stored) === JSON.stringify(record)) {
				commit.remember(stored);
			}
			throw primary;
		}
	}

	async #readCompletionStage(
		path: string,
		access: number,
		inspect: (handle: AtomicFileHandle) => Promise<CleanupStageIdentity>,
	): Promise<CleanupStageIdentity> {
		const io = this.#io ?? nodeAtomicFileIo;
		const handle = await io.open(path, access | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		return withClosedHandle(handle, () => inspect(handle));
	}

	async verifyCaptureCleanupCompletion(record: PendingCaptureCleanup, identify: IdentifyCleanupStage): Promise<void> {
		const directory = await this.directory();
		const reserveName = captureCleanupCompletionName(operationKeyDigest(record.operation));
		const reserve = join(directory.path, reserveName);
		const verify = await directory.file(reserveName);
		if (!verify) {
			throw new PublicationPartialOperationError();
		}
		// Prove write access and that any interrupted write can be resumed without truncation.
		const opened = await this.#readCompletionStage(reserve, constants.O_RDWR, async (handle) => {
			const identity = await identify(reserve, handle, false);
			if (record.completionStage !== identity.digest) {
				throw new PublicationPartialOperationError();
			}
			const text = JSON.stringify(completedCaptureCleanup(record));
			await requireCompletionPrefix(handle, Buffer.from(text));
			return identity;
		});
		await verifyCleanupStage(verify, opened);
	}

	async completeCaptureCleanup(
		record: PendingCaptureCleanup,
		scope: LockScope,
		identify: IdentifyCleanupStage,
		commit: CaptureCleanupCommit,
	): Promise<void> {
		const complete = completedCaptureCleanup(record);
		const directory = await this.directory();
		const { record: path } = this.#root.operationPaths(record.operation);
		const reserveName = captureCleanupCompletionName(operationKeyDigest(record.operation));
		const reserve = join(directory.path, reserveName);
		await directory.file(basename(path));
		const verify = await directory.file(reserveName);
		if (!verify) {
			throw new PublicationPartialOperationError();
		}
		await this.#commitCaptureCleanup(directory, complete, scope, commit, (rename) =>
			finaliseReservedAtomicText(
				directory.path,
				basename(path),
				reserveName,
				JSON.stringify(complete),
				rename,
				{
					...(scope.signal ? { signal: scope.signal } : {}),
					checkOpened: async (handle) => {
						const opened = await identify(reserve, handle, false);
						if (opened.digest !== record.completionStage) {
							throw new PublicationPartialOperationError();
						}
						return () => verifyCleanupStage(verify, opened);
					},
				},
				this.#io,
			),
		);
		await directory.verify();
	}

	prepareWrite(record: StoredPublicationRecord): (scope: LockScope) => Promise<void> {
		const text = this.#recordText(record);
		return (scope) => this.#writeText(record.operation, text, scope);
	}

	async write(
		record: Exclude<StoredOperation, CaptureCleanupRecord>,
		scope: LockScope,
		finalise?: (temporary: string, path: string) => void,
	): Promise<void> {
		const text = this.#recordText(record);
		await this.#writeText(record.operation, text, scope, finalise);
	}

	#recordText(record: Exclude<StoredOperation, CaptureCleanupRecord>): string {
		const text = JSON.stringify(record);
		if (Buffer.byteLength(text) > this.#limits.recordBytes) {
			throw new PublicationOperationLimitError("recordBytes", this.#limits.recordBytes);
		}
		return text;
	}

	async #writeText(
		operation: OperationKey,
		text: string,
		scope: LockScope,
		finalise?: (temporary: string, path: string) => void,
	): Promise<void> {
		const directory = await this.directory();
		const name = basename(this.#root.operationPaths(operation).record);
		const digest = operationKeyDigest(operation);
		const names = await directory.names(this.#limits.entries);
		const options = scope.signal ? { signal: scope.signal } : {};
		this.#checkCapacity(names, digest);
		await directory.file(name);
		await (finalise
			? finaliseAtomicText(directory.path, name, text, finalise, options, this.#io)
			: replaceAtomicText(directory.path, name, text, options, this.#io));
		await directory.verify();
	}
}
