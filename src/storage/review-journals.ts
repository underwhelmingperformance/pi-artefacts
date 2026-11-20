import { Buffer } from "node:buffer";
import { unlink } from "node:fs/promises";
import { join } from "node:path";

import type { OperationId, Page, VersionRef } from "../api/types.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import { sameReference } from "../domain/retained-reference.ts";
import {
	decodeReviewCommit,
	decodeReviewHead,
	REVIEW_RECORD_MAXIMUM_BYTES,
	reviewDigest,
	reviewDraft,
	reviewHash,
	reviewScope,
} from "../domain/review-journal.ts";
import type {
	ReviewCommit,
	ReviewDraft,
	ReviewHead,
	ReviewOperation,
	SubmittedReview,
} from "../domain/review-journal.ts";
import type { ReviewOwner } from "../domain/review-owner.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { finaliseAtomicText } from "./atomic-file.ts";
import { CheckedJsonRecordReader } from "./checked-json-record.ts";
import { errorCause, LockCancelledError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import type { ManagedDirectoryIo } from "./managed-descendants.ts";
import type { StoreRoot } from "./store-root.ts";

export interface ReviewJournalOptions {
	readonly io?: AtomicFileIo;
	readonly directoryIo?: ManagedDirectoryIo;
	readonly reader?: Pick<CheckedJsonRecordReader, "read">;
	readonly rename?: (temporary: string, path: string) => void;
	readonly stageRename?: (temporary: string, path: string) => void;
	readonly unlink?: (path: string) => Promise<void>;
}

export interface CheckedReviewJournal {
	readonly head: ReviewHead;
	readonly operation: (id: OperationId) => Promise<ReviewOperation | undefined>;
	readonly draft: (ref: VersionRef) => Promise<ReviewDraft | undefined>;
	readonly submitted: (pageScope: string, limit: number, cursor?: string) => Promise<Page<SubmittedReview>>;
	readonly append: (
		next: ReviewCommit,
		draft: ReviewDraft | undefined,
		validate: () => void,
		committed: () => void,
	) => Promise<void>;
}

interface ReviewNamespace {
	readonly directory: ManagedDirectory;
	readonly records: ManagedDirectory;
	readonly drafts: ManagedDirectory;
	readonly head: ReviewHead;
}

interface CommitEntry {
	readonly id: string;
	readonly value: ReviewCommit;
}

/** One owner CAS; staged records grant no visibility until reachable from the atomic head. */
export class ReviewJournals {
	readonly #root: StoreRoot;
	readonly #options: ReviewJournalOptions;
	readonly #reader: Pick<CheckedJsonRecordReader, "read">;
	constructor(root: StoreRoot, options: ReviewJournalOptions = {}) {
		this.#root = root;
		this.#options = options;
		this.#reader =
			options.reader ??
			new CheckedJsonRecordReader({
				maximumBytes: REVIEW_RECORD_MAXIMUM_BYTES,
				failure: (_kind, path, cause) =>
					new StorageRecordError(path, cause ?? new InputValidationError("Missing or oversized review record")),
			});
	}

	async read(owner: ReviewOwner, scope: Pick<LockScope, "signal">): Promise<CheckedReviewJournal> {
		const ancestor = await ManagedDirectory.admit(this.#root.path, this.#options.directoryIo);
		const reviews = await ancestor.child("reviews");
		const scopeId = reviewScope(this.#root.identity.storageId, owner);
		const directory = await reviews.child(scopeId, true);
		const names = await directory.names(64);
		for (const name of names) {
			if (
				name !== "head.json" &&
				name !== "records" &&
				name !== "drafts" &&
				!/^\.atomic-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.tmp$/u.test(name)
			) {
				throw new UnsafeStoreEntryError(directory.path);
			}
		}
		await Promise.all(
			names
				.filter((name) => name !== "records" && name !== "drafts")
				.map(async (name) => {
					if (!(await directory.file(name))) {
						throw new UnsafeStoreEntryError(directory.path);
					}
				}),
		);
		const records = await directory.child("records", true);
		const drafts = await directory.child("drafts", true);
		if (!(await directory.file("head.json"))) {
			// Operation staging starts only after the empty head exists; evidence here means its authority was lost.
			const rejectEvidence = () => {
				throw new StorageRecordError(directory.path, new InputValidationError("Missing review owner head"));
			};
			await records.inspectEntries(1, rejectEvidence);
			await drafts.inspectEntries(1, rejectEvidence);
			await this.#stage(directory, "head.json", { schemaVersion: 1, scope: scopeId, revision: 0 }, scope);
		}
		const record = await this.#reader.read(directory, "head.json", scope);
		const head = decodeReviewHead(record.value, scopeId);
		await record.verify();
		const namespace = { directory, records, drafts, head };
		return {
			head,
			operation: async (id): Promise<ReviewOperation | undefined> => {
				for await (const entry of this.#history(namespace, scope)) {
					if (entry.value.operation.operationId === id) {
						return entry.value.operation;
					}
				}
				return undefined;
			},
			draft: async (ref) => {
				const latest = await this.#latest(namespace, ref, scope);
				return latest?.value.operation.action === "save" ? this.#readDraft(namespace, latest, scope) : undefined;
			},
			submitted: (pageScope, limit, cursor) => this.#submitted(namespace, pageScope, limit, cursor, scope),
			append: (next, draft, validate, committed) => this.#append(namespace, next, draft, scope, validate, committed),
		};
	}

	async #readDraft(
		namespace: ReviewNamespace,
		latest: CommitEntry,
		scope: Pick<LockScope, "signal">,
	): Promise<ReviewDraft> {
		const name = `${latest.id}.json`;
		const record = await this.#reader.read(namespace.drafts, name, scope);
		const value = await Promise.try(() => reviewDraft(record.value)).catch((error: unknown) => {
			throw new StorageRecordError(name, errorCause(error));
		});
		if (
			reviewDigest(value) !== latest.value.payloadDigest ||
			!sameReference(value.ref, latest.value.ref) ||
			value.bindingGeneration !== latest.value.bindingGeneration
		) {
			throw new StorageRecordError(name, new InputValidationError("Review draft disagrees with its commit"));
		}
		await record.verify();
		return value;
	}

	run<Value>(
		owner: ReviewOwner,
		admission: LockScope,
		use: (journal: CheckedReviewJournal, scope: LockScope) => Promise<Value>,
	): Promise<Value> {
		const lockPath = join(this.#root.paths.locks, `review-${reviewScope(this.#root.identity.storageId, owner)}.lock`);
		return withReviewLock(this.#root, lockPath, admission, async (scope) => use(await this.read(owner, scope), scope));
	}

	#history(namespace: ReviewNamespace, scope: Pick<LockScope, "signal">): AsyncIterable<CommitEntry> {
		let id = namespace.head.commit;
		let { revision } = namespace.head;
		return {
			[Symbol.asyncIterator]: () => ({
				next: async (): Promise<IteratorResult<CommitEntry>> => {
					if (id === undefined) {
						return { done: true, value: undefined };
					}
					const name = `${id}.json`;
					const record = await this.#reader.read(namespace.records, name, scope);
					const value = decodeReviewCommit(record.value, namespace.head.scope);
					if (reviewDigest(value) !== id || value.operation.revision !== revision) {
						throw new StorageRecordError(id, new InputValidationError("Broken review ancestry"));
					}
					await record.verify();
					const entry = { id, value };
					id = value.previous;
					revision -= 1;
					return { done: false, value: entry };
				},
			}),
		};
	}

	async #latest(
		namespace: ReviewNamespace,
		ref: VersionRef,
		scope: Pick<LockScope, "signal">,
	): Promise<CommitEntry | undefined> {
		for await (const entry of this.#history(namespace, scope)) {
			if (sameReference(entry.value.ref, ref)) {
				return entry;
			}
		}
		return undefined;
	}

	async #submitted(
		namespace: ReviewNamespace,
		pageScope: string,
		limit: number,
		cursor: string | undefined,
		scope: Pick<LockScope, "signal">,
	): Promise<Page<SubmittedReview>> {
		let start: string | undefined = undefined;
		let revision: number | undefined = undefined;
		if (cursor !== undefined) {
			try {
				const parsed: unknown = JSON.parse(cursor);
				const fields = fixedDataFields(parsed, [["scope", "next", "revision"]]);
				start = reviewHash(fields.get("next"));
				const value = fields.get("revision");
				if (
					fields.get("scope") !== pageScope ||
					typeof value !== "number" ||
					!Number.isSafeInteger(value) ||
					value < 1
				) {
					throw new InputValidationError("Invalid review cursor");
				}
				revision = value;
			} catch (error) {
				throw new InputValidationError("Invalid review cursor", { cause: error });
			}
		}
		const items: SubmittedReview[] = [];
		let reached = cursor === undefined;
		for await (const entry of this.#history(namespace, scope)) {
			if (!reached) {
				reached = entry.id === start && entry.value.operation.revision === revision;
			}
			if (!reached || !entry.value.submitted) {
				continue;
			}
			if (items.length === limit) {
				return {
					items,
					nextCursor: JSON.stringify({ scope: pageScope, next: entry.id, revision: entry.value.operation.revision }),
				};
			}
			items.push(entry.value.submitted);
		}
		if (!reached) {
			throw new InputValidationError("Review cursor is not committed in this owner history");
		}
		return { items };
	}

	async #stage(
		directory: ManagedDirectory,
		name: string,
		value: unknown,
		scope: Pick<LockScope, "signal">,
	): Promise<void> {
		const text = JSON.stringify(value);
		if (Buffer.byteLength(text, "utf8") > REVIEW_RECORD_MAXIMUM_BYTES) {
			throw new InputValidationError("Oversized review record");
		}
		if (await directory.file(name)) {
			const record = await this.#reader.read(directory, name, scope);
			if (reviewDigest(record.value) !== reviewDigest(value)) {
				throw new StorageRecordError(name, new InputValidationError("Conflicting staged review record"));
			}
			await record.verify();
		} else {
			await finaliseAtomicText(
				directory.path,
				name,
				text,
				this.#options.stageRename ?? nodeAtomicMetadataIo.rename,
				scope.signal ? { signal: scope.signal } : {},
				this.#options.io ?? nodeAtomicFileIo,
			);
		}
	}

	async #append(
		namespace: ReviewNamespace,
		next: ReviewCommit,
		draft: ReviewDraft | undefined,
		scope: Pick<LockScope, "signal">,
		validate: () => void,
		committed: () => void,
	): Promise<void> {
		const checked = decodeReviewCommit(next, namespace.head.scope);
		if (
			checked.operation.revision !== namespace.head.revision + 1 ||
			checked.previous !== namespace.head.commit ||
			(checked.operation.action === "save"
				? draft === undefined || reviewDigest(reviewDraft(draft)) !== checked.payloadDigest
				: draft !== undefined)
		) {
			throw new InputValidationError("Review replacement must advance exactly once with its payload");
		}
		const obsolete = await this.#latest(namespace, checked.ref, scope);
		const id = reviewDigest(checked);
		if (draft) {
			await this.#stage(namespace.drafts, `${id}.json`, draft, scope);
		}
		await this.#stage(namespace.records, `${id}.json`, checked, scope);
		const head: ReviewHead = {
			schemaVersion: 1,
			scope: checked.scope,
			revision: checked.operation.revision,
			commit: id,
		};
		try {
			await finaliseAtomicText(
				namespace.directory.path,
				"head.json",
				JSON.stringify(head),
				(temporary, path) => {
					if (scope.signal?.aborted === true) {
						throw new LockCancelledError(path);
					}
					validate();
					(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
					committed();
				},
				scope.signal ? { signal: scope.signal } : {},
				this.#options.io ?? nodeAtomicFileIo,
			);
		} finally {
			// Only a checked, published head permits retiring a superseded body. Cleanup is best effort, not erasure.
			await this.#retire(namespace, head, obsolete);
		}
		await namespace.directory.verify();
	}

	async #retire(namespace: ReviewNamespace, expected: ReviewHead, obsolete: CommitEntry | undefined): Promise<void> {
		if (obsolete?.value.operation.action !== "save") {
			return;
		}
		try {
			const record = await this.#reader.read(namespace.directory, "head.json");
			const actual = decodeReviewHead(record.value, expected.scope);
			await record.verify();
			if (actual.commit === expected.commit && actual.revision === expected.revision) {
				const name = `${obsolete.id}.json`;
				const verify = await namespace.drafts.file(name);
				if (verify) {
					await verify();
					await (this.#options.unlink ?? unlink)(join(namespace.drafts.path, name));
				}
			}
		} catch {
			// A cleanup failure leaves private garbage; it cannot revoke a committed receipt.
		}
	}
}

export function withReviewLock<Value>(
	root: StoreRoot,
	path: string,
	admission: LockScope,
	use: (scope: LockScope) => Promise<Value>,
): Promise<Value> {
	return root.track(admission, async () => {
		const lock = await root.locks.acquire(path, admission.signal ? { signal: admission.signal } : {});
		const [result] = await Promise.allSettled([Promise.try(() => lock.run(use, admission.signal))]);
		const [release] = await Promise.allSettled([Promise.try(() => lock.close())]);
		if (result.status === "rejected") {
			const primary = errorCause(result.reason);
			if (release.status === "rejected") {
				throw new AggregateError([primary, errorCause(release.reason)], "Review operation and lock release failed", {
					cause: primary,
				});
			}
			throw primary;
		}
		if (release.status === "rejected") {
			throw errorCause(release.reason);
		}
		return result.value;
	});
}
