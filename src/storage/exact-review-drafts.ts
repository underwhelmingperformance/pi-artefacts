import { Buffer } from "node:buffer";
import type { BigIntStats } from "node:fs";
import { join } from "node:path";

import {
	decodeExactReviewDraft,
	exactReviewDraftScope,
	exactReviewMutation,
	exactReviewMutationDigest,
} from "../domain/exact-review-draft.ts";
import type {
	ExactReviewDraftKey,
	ExactReviewDraftMutation,
	ExactReviewDraftRecord,
	ExactReviewDraftState,
} from "../domain/exact-review-draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { REVIEW_RECORD_MAXIMUM_BYTES, ReviewConflictError } from "../domain/review-journal.ts";
import type { ReviewReceipt } from "../domain/review-journal.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileIdentityStat, AtomicFileIo } from "./atomic-file-io.ts";
import { finaliseAtomicText } from "./atomic-file.ts";
import { CheckedJsonRecordReader } from "./checked-json-record.ts";
import { errorCause, StorageIoError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import type { ManagedDirectory } from "./managed-descendants.ts";
import { withReviewLock } from "./review-journals.ts";
import type { StoreRoot } from "./store-root.ts";

interface DraftAccess {
	readonly scope: LockScope;
	readonly requireAuthority: () => void;
}

interface DraftMutationAccess extends DraftAccess {
	readonly committed: (receipt: ReviewReceipt) => void;
}

type RecordStat = AtomicFileIdentityStat & Pick<BigIntStats, "isDirectory">;

interface DraftFileIdentity {
	readonly device: bigint;
	readonly inode: bigint;
}

interface CheckedDraft {
	readonly record: ExactReviewDraftRecord;
	readonly identity: DraftFileIdentity;
}

export interface ExactReviewDraftWriteIo {
	readonly atomic: AtomicFileIo;
	readonly rename: typeof nodeAtomicMetadataIo.rename;
	readonly stat?: (path: string) => Readonly<RecordStat>;
}

const nativeWriteIo = { atomic: nodeAtomicFileIo, rename: nodeAtomicMetadataIo.rename };

const reader = new CheckedJsonRecordReader({
	maximumBytes: REVIEW_RECORD_MAXIMUM_BYTES,
	failure: (_kind, path, cause) =>
		new StorageRecordError(path, cause ?? new InputValidationError("Invalid draft record")),
});

interface PreparedReplacement {
	readonly record: ExactReviewDraftRecord;
	readonly text: string;
}

function prepare(scope: string, mutation: ExactReviewDraftMutation): PreparedReplacement {
	const { operationId, expectedRevision, expectedBindingGeneration } = mutation.input;
	const revision = expectedRevision + 1;
	const state: ExactReviewDraftState =
		mutation.action === "save"
			? { status: "saved", revision, userComment: mutation.input.userComment }
			: { status: "empty", revision };
	const next = { schemaVersion: 1 as const, scope, operationId, generation: expectedBindingGeneration, state };
	const record = decodeExactReviewDraft({ ...next, digest: exactReviewMutationDigest(next) }, scope);
	const text = JSON.stringify(record);
	if (Buffer.byteLength(text, "utf8") > REVIEW_RECORD_MAXIMUM_BYTES) {
		throw new InputValidationError("Oversized private draft record");
	}
	return { record, text };
}

function privateIdentity(path: string, stat: Readonly<AtomicFileIdentityStat>): DraftFileIdentity {
	if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || (stat.mode & 0o077n) !== 0n) {
		throw new UnsafeStoreEntryError(path);
	}
	return { device: stat.dev, inode: stat.ino };
}

function sameIdentity(actual: DraftFileIdentity | undefined, expected: DraftFileIdentity | undefined): boolean {
	return actual?.device === expected?.device && actual?.inode === expected?.inode;
}

export class ExactReviewDrafts {
	readonly #root: StoreRoot;
	readonly #io: ExactReviewDraftWriteIo;
	readonly #stat: NonNullable<ExactReviewDraftWriteIo["stat"]>;

	constructor(root: StoreRoot, io: ExactReviewDraftWriteIo = nativeWriteIo) {
		this.#root = root;
		this.#io = io;
		this.#stat = io.stat ?? ((path) => nodeAtomicMetadataIo.lstat(path, { bigint: true }));
	}

	read(
		key: ExactReviewDraftKey,
		access: DraftAccess,
		present?: (state: ExactReviewDraftState) => undefined,
	): Promise<ExactReviewDraftState> {
		const id = exactReviewDraftScope(key);
		return this.#withLock(id, access.scope, async (scope) => {
			const record = await this.#read(id, this.#root.managedDirectory("reviews"), { ...access, scope });
			access.requireAuthority();
			const state = record?.record.state ?? { status: "empty", revision: 0 };
			present?.(state);
			return state;
		});
	}

	mutate(
		key: ExactReviewDraftKey,
		request: ExactReviewDraftMutation,
		access: DraftMutationAccess,
	): Promise<ReviewReceipt> {
		const mutation = exactReviewMutation(request);
		if (!sameReference(key.ref, mutation.input.ref)) {
			throw new ReviewConflictError("authority");
		}
		const id = exactReviewDraftScope(key);
		const replacement = prepare(id, mutation);
		return this.#withLock(id, access.scope, (scope) => this.#mutate(replacement, { ...access, scope }));
	}

	#withLock<Value>(id: string, scope: LockScope, use: (locked: LockScope) => Promise<Value>): Promise<Value> {
		return withReviewLock(this.#root, join(this.#root.paths.locks, `review-${id}.lock`), scope, use);
	}

	async #read(id: string, directory: ManagedDirectory, access: DraftAccess): Promise<CheckedDraft | undefined> {
		const { scope, requireAuthority } = access;
		const name = `native-${id}.json`;
		if (!(await directory.file(name, requireAuthority))) {
			return undefined;
		}
		const checked = await reader.read(directory, name, {
			signal: scope.signal,
			requireAdmission: requireAuthority,
			includeFileIdentity: true,
		});
		await checked.verify();
		const identity = checked.fileIdentity;
		if (identity === undefined) {
			throw new UnsafeStoreEntryError(join(directory.path, name));
		}
		try {
			return { record: decodeExactReviewDraft(checked.value, id), identity };
		} catch (error) {
			throw new StorageRecordError(join(directory.path, name), errorCause(error));
		}
	}

	async #mutate(replacement: PreparedReplacement, access: DraftMutationAccess): Promise<ReviewReceipt> {
		const { scope: id, operationId, digest, state } = replacement.record;
		const directory = this.#root.managedDirectory("reviews");
		const previous = await this.#read(id, directory, access);
		const record = previous?.record;
		const revision = record?.state.revision ?? 0;
		access.requireAuthority();
		if (record?.operationId === operationId) {
			if (record.digest !== digest) {
				throw new ReviewConflictError("operation");
			}
			const receipt = { operationId, revision };
			access.committed(receipt);
			return receipt;
		}
		if (state.revision !== revision + 1) {
			throw new ReviewConflictError("revision");
		}
		return this.#install(directory, replacement, previous?.identity, access);
	}

	#identityAt(path: string): DraftFileIdentity | undefined {
		try {
			return privateIdentity(path, this.#stat(path));
		} catch (error) {
			if (hasFileErrorCode(error, "ENOENT")) {
				return undefined;
			}
			if (error instanceof UnsafeStoreEntryError) {
				throw error;
			}
			throw new StorageIoError(path, errorCause(error));
		}
	}

	#requireFile(path: string, identity: DraftFileIdentity | undefined): void {
		if (!sameIdentity(this.#identityAt(path), identity)) {
			throw new UnsafeStoreEntryError(path);
		}
	}

	async #install(
		directory: ManagedDirectory,
		{ record, text }: PreparedReplacement,
		previous: DraftFileIdentity | undefined,
		{ scope, requireAuthority, committed }: DraftMutationAccess,
	): Promise<ReviewReceipt> {
		const name = `native-${record.scope}.json`;
		const stagingName = `.native-${record.scope}.tmp`;
		const stage = join(directory.path, stagingName);
		const obsolete = await directory.file(stagingName, requireAuthority);
		if (obsolete) {
			const identity = this.#identityAt(stage);
			if (identity === undefined) {
				throw new UnsafeStoreEntryError(stage);
			}
			await obsolete();
			requireAuthority();
			this.#requireFile(stage, identity);
			await this.#io.atomic.unlink(stage);
		}
		const receipt = { operationId: record.operationId, revision: record.state.revision };
		let owned: DraftFileIdentity | undefined = undefined;
		await finaliseAtomicText(
			directory.path,
			name,
			text,
			(source, destination) => {
				this.#root.verifyReviewDirectoryAtUse(this.#stat);
				if (owned === undefined) {
					throw new UnsafeStoreEntryError(stage);
				}
				this.#requireFile(source, owned);
				this.#requireFile(destination, previous);
				requireAuthority();
				this.#io.rename(source, destination);
				committed(receipt);
			},
			{
				stagingName,
				...(scope.signal === undefined ? {} : { signal: scope.signal }),
				checkStaged: async (handle) => {
					owned = privateIdentity(stage, await handle.statBigInt());
					this.#root.verifyReviewDirectoryAtUse(this.#stat);
					this.#requireFile(stage, owned);
					requireAuthority();
				},
				verifyStagedText: async (handle) => {
					const identity = privateIdentity(stage, await handle.statBigInt());
					if (!sameIdentity(identity, owned)) {
						throw new UnsafeStoreEntryError(stage);
					}
				},
				cleanupStaged: async (path) => {
					this.#root.verifyReviewDirectoryAtUse(this.#stat);
					const actual = this.#identityAt(path);
					if (actual === undefined) {
						return;
					}
					if (!sameIdentity(actual, owned)) {
						throw new UnsafeStoreEntryError(path);
					}
					await this.#io.atomic.unlink(path);
				},
			},
			this.#io.atomic,
		);
		return receipt;
	}
}
