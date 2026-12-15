import { Buffer } from "node:buffer";
import { basename, join } from "node:path";

import pMap from "p-map";

import type {
	BindingId,
	BindingSnapshot,
	DraftSnapshot,
	OperationOrigin,
	OperationsInput,
	Page,
} from "../api/types.ts";
import type { CaptureCleanupRecord } from "../domain/capture-cleanup.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import type { PublicationScope } from "../domain/publication.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import type { BindingChange, StoredOperation } from "../domain/stored-operation.ts";
import { errorCause, LockCancelledError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import type { RecoveryReceipts } from "./sqlite-publications.ts";
import type { StoreRoot } from "./store-root.ts";

export interface CommittedPredecessor {
	readonly operation: OperationKey;
	readonly origin: OperationOrigin;
}

export { isCopyAttachment, isReferenceAttachment } from "../domain/stored-operation.ts";
export type { StoredOperation } from "../domain/stored-operation.ts";

export class CaptureCleanupRecordLimitError extends Error {
	override readonly name = "CaptureCleanupRecordLimitError";
	readonly maximum: number;
	constructor(maximum: number) {
		super(`Capture cleanup record exceeds ${maximum} bytes`);
		this.maximum = maximum;
	}
}

export interface PublicationOperationLimits {
	readonly recordBytes: number;
}

export const DEFAULT_PUBLICATION_OPERATION_LIMITS: PublicationOperationLimits = Object.freeze({
	recordBytes: 1_048_576,
});

export function parsePublicationOperationLimits(value: unknown): PublicationOperationLimits {
	const fields = fixedDataFields(value, [["recordBytes"]]);
	const recordBytes = fields.get("recordBytes");
	if (
		typeof recordBytes !== "number" ||
		!Number.isSafeInteger(recordBytes) ||
		recordBytes === Number.MAX_SAFE_INTEGER ||
		recordBytes < 1
	) {
		throw new InputValidationError("Invalid publication operation limits");
	}
	return { recordBytes };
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

async function visitPages<Item>(
	read: (cursor?: string) => Promise<Page<Item>>,
	visit: (item: Item) => void | Promise<void>,
	cursor?: string,
): Promise<void> {
	const page = await read(cursor);
	await pMap(page.items, visit, { concurrency: 1 });
	if (page.nextCursor !== undefined) {
		await visitPages(read, visit, page.nextCursor);
	}
}

/** Read under the operation lock or namespace fence; mutate only under the common namespace fence. */
export class PublicationNamespace {
	readonly #root: StoreRoot;
	readonly #limits: PublicationOperationLimits;
	constructor(root: StoreRoot, limits: PublicationOperationLimits) {
		this.#root = root;
		this.#limits = limits;
	}

	async admit(operation: OperationKey, scope: LockScope): Promise<void> {
		const directory = this.#root.managedDirectory("operations");
		const check = () => scope.signal?.throwIfAborted();
		if (await directory.contains(basename(this.#root.operationPaths(operation).capture), check)) {
			throw new PublicationPartialOperationError();
		}
	}

	async read(operation: OperationKey, scope: LockScope): Promise<StoredOperation | undefined> {
		const receipt = await this.#root.publications(scope).read(operation);
		if (receipt) {
			this.#verifyRecord(receipt);
		}
		return receipt;
	}

	/** Returns the prefix before the first missing receipt so the caller can report earlier failures first. */
	async readBatch(operations: readonly OperationKey[], scope: LockScope): Promise<readonly StoredOperation[]> {
		const records = await this.#root.publications(scope).readBatch(operations);
		for (const record of records) {
			this.#verifyRecord(record);
		}
		return records;
	}

	#verifyRecord(record: StoredOperation): void {
		if (record.kind === "capture-cleanup" && Buffer.byteLength(JSON.stringify(record)) > this.#limits.recordBytes) {
			throw new CaptureCleanupRecordLimitError(this.#limits.recordBytes);
		}
		if (record.kind === "create" || record.kind === "attach" || record.kind === "checkout") {
			this.#verifyDraftDirectory(record.result.binding.draft);
		}
	}

	#verifyDraftDirectory(draft: DraftSnapshot | undefined): void {
		if (!draft || draft.directory !== join(this.#root.paths.drafts, draft.id, "files")) {
			throw new StorageRecordError(
				"binding operation",
				new InputValidationError("Reserved draft path disagrees with its store"),
			);
		}
	}

	async bindingCreation(scope: LockScope, sessionId: string, id: BindingId) {
		const creation = await this.#root.publications(scope).bindingCreation(sessionId, id);
		scope.signal?.throwIfAborted();
		if (creation) {
			this.#verifyRecord(creation);
		}
		return creation;
	}

	async bindingChanges(
		scope: LockScope,
		sessionId: string,
		projected: readonly OperationKey[] = [],
	): Promise<readonly BindingChange[]> {
		const db = this.#root.publications(scope);
		const changes: BindingChange[] = [];
		const known = projected
			.filter((key) => key.sessionId === sessionId)
			.map((key) => operationKeyDigest(key))
			.toSorted();
		const limit = 100;
		let offset = 0;
		await visitPages(
			async (cursor) => {
				this.#checkRecovery(scope);
				const exclude = known.slice(offset, offset + limit);
				const through = offset + limit < known.length ? exclude.at(-1) : undefined;
				const page = await db.bindingChanges(sessionId, limit, cursor, { exclude, through });
				this.#checkRecovery(scope);
				if (page.nextCursor !== undefined || through === undefined) {
					return page;
				}
				offset += limit;
				return { items: page.items, nextCursor: through };
			},
			(change) => {
				this.#checkRecovery(scope);
				if (change.kind !== "publish") {
					this.#verifyDraftDirectory(change.binding.draft);
				}
				changes.push(change);
			},
		);
		return changes;
	}

	#checkRecovery(scope: LockScope): void {
		if (scope.signal?.aborted === true) {
			throw new LockCancelledError(join(this.#root.paths.locks, "operations.lock"), scope.signal);
		}
	}

	async recoveryAnchors(
		scope: LockScope,
		filter: PublicationScope,
		entries: readonly string[],
	): Promise<readonly string[]> {
		const db = this.#root.publications(scope);
		const limit = 100;
		const batches = Array.from({ length: Math.ceil(entries.length / limit) }, (_, index) => index * limit);
		const matches = await pMap(
			batches,
			(offset) => {
				this.#checkRecovery(scope);
				return db.recoveryAnchors(filter, entries.slice(offset, offset + limit));
			},
			{ concurrency: 1 },
		);
		return matches.flat();
	}

	async recoveryReceipts(
		scope: LockScope,
		filter: PublicationScope,
		status: OperationsInput["status"],
		limit: number,
		after?: string,
	): Promise<RecoveryReceipts> {
		const page = await this.#root.publications(scope).recoveryReceipts(filter, status, limit, after);
		this.#checkRecovery(scope);
		for (const record of page.items) {
			this.#verifyRecord(record);
		}
		return page;
	}

	async visitAuthoring(
		scope: LockScope,
		filter: { readonly sessionId: string; readonly consumerId?: string },
		visit: (record: Exclude<StoredOperation, CaptureCleanupRecord>) => void,
	): Promise<void> {
		const db = this.#root.publications(scope);
		await visitPages(
			(cursor) => db.receipts(100, cursor, filter),
			(item) => {
				scope.signal?.throwIfAborted();
				this.#verifyRecord(item.record);
				if (item.record.kind === "capture-cleanup") {
					throw new StorageRecordError("authoring operation", new InputValidationError("Unexpected cleanup receipt"));
				}
				visit(item.record);
			},
		);
	}

	async visitReceipts(
		scope: LockScope,
		visit: (entry: { readonly record: StoredOperation; readonly bytes: number }) => Promise<void> | void,
	): Promise<void> {
		const db = this.#root.publications(scope);
		await visitPages(
			(cursor) => db.receipts(100, cursor),
			async (item) => {
				scope.signal?.throwIfAborted();
				this.#verifyRecord(item.record);
				await visit(item);
			},
		);
	}

	/** Use exact-generation evidence under the canonical writer fence. Only removal may try a data fence without waiting. */
	async withCommittedBindingAdvances<Value>(
		binding: BindingSnapshot,
		admission: LockScope,
		use: (advances: readonly CommittedPredecessor[], scope: LockScope) => Value | Promise<Value>,
		requireAdmission?: () => void,
		onReleaseFailure?: (error: Readonly<Error>) => void,
	): Promise<Value> {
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
					const advances: CommittedPredecessor[] = [];
					const db = this.#root.publications(scope);
					const read = (cursor?: string) => {
						requireAdmission?.();
						scope.signal?.throwIfAborted();
						return db.committedPredecessors(binding, 100, cursor);
					};
					await visitPages(read, (advance) => {
						advances.push(advance);
					});
					requireAdmission?.();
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
		return work.value;
	}
}
