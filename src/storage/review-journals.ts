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
	ReviewConflictError,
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
import type { LockOptions, LockScope } from "./kernel-lock.ts";
import type { ManagedDirectory, ManagedDirectoryIo } from "./managed-descendants.ts";
import type { StoreRoot } from "./store-root.ts";

export interface ReviewJournalOptions {
	readonly io?: AtomicFileIo;
	readonly directoryIo?: ManagedDirectoryIo;
	readonly reader?: Pick<CheckedJsonRecordReader, "read">;
	readonly rename?: (temporary: string, path: string) => void;
	readonly stageRename?: (temporary: string, path: string) => void;
	readonly unlink?: (path: string) => Promise<void>;
}

interface ReviewJournalPosition {
	readonly id: string;
	readonly revision: number;
}

export interface ReviewJournalContinuation {
	readonly token: string;
}

interface CheckedDocumentContinuation {
	readonly head: ReviewHead;
	readonly limit: number;
	readonly position: ReviewJournalPosition;
}

interface DocumentReviewPage {
	readonly items: readonly SubmittedReview[];
	readonly next?: ReviewJournalContinuation;
}

interface DocumentPageRequest {
	readonly limit: number;
	readonly continuation: ReviewJournalContinuation | undefined;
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

export interface CheckedDocumentJournal {
	readonly head: ReviewHead;
	readonly append: (next: ReviewCommit, validate: () => void, committed: () => void) => Promise<void>;
}

type ReviewJournalKind = "draft-review" | "document";

interface ReviewJournalKey {
	readonly kind: ReviewJournalKind;
	readonly scopeId: string;
}

interface ReviewNamespace {
	readonly kind: ReviewJournalKind;
	readonly directory: ManagedDirectory;
	readonly records: ManagedDirectory;
	readonly drafts: ManagedDirectory;
	readonly head: ReviewHead;
}

interface CommitEntry {
	readonly id: string;
	readonly value: ReviewCommit;
}

export interface DocumentJournalSnapshot {
	readonly head: ReviewHead;
	readonly run: <Value>(
		admission: LockScope,
		use: (journal: CheckedDocumentJournal, scope: LockScope) => Promise<Value>,
	) => Promise<Value>;
}

interface ReviewOperationInspection {
	readonly snapshot: DocumentJournalSnapshot;
	readonly operation: ReviewOperation | undefined;
}

class ReviewHeadRecoveryError extends AggregateError {
	override readonly name = "ReviewHeadRecoveryError";

	constructor(writeFailure: unknown, readFailure: unknown) {
		const cause = errorCause(writeFailure);
		super([cause, errorCause(readFailure)], "Review head recovery failed", { cause });
	}
}

/** One owner CAS; staged records grant no visibility until reachable from the atomic head. */
export class ReviewJournals {
	readonly #root: StoreRoot;
	readonly #options: ReviewJournalOptions;
	readonly #reader: Pick<CheckedJsonRecordReader, "read">;
	readonly #documentContinuations = new WeakMap<ReviewJournalContinuation, CheckedDocumentContinuation>();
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

	async #open(
		{ kind, scopeId }: ReviewJournalKey,
		scope: Pick<LockScope, "signal">,
		existingOnly = false,
	): Promise<ReviewNamespace> {
		const reviews = this.#root.managedDirectory("reviews", this.#options.directoryIo);
		const directory = await reviews.child(scopeId, !existingOnly);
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
		const records = await directory.child("records", !existingOnly);
		const drafts = await directory.child("drafts", !existingOnly);
		if (!existingOnly && !(await directory.file("head.json"))) {
			// Operation staging starts only after the empty head exists; evidence here means its authority was lost.
			const rejectEvidence = () => {
				throw new StorageRecordError(directory.path, new InputValidationError("Missing review owner head"));
			};
			await records.inspectEntries(1, rejectEvidence);
			await drafts.inspectEntries(1, rejectEvidence);
			await this.#stage(directory, "head.json", { schemaVersion: 1, scope: scopeId, revision: 0 }, scope);
		}
		const head = await this.#readHead(directory, scopeId, scope);
		return { kind, directory, records, drafts, head };
	}

	async #readHead(directory: ManagedDirectory, scopeId: string, scope: Pick<LockScope, "signal">): Promise<ReviewHead> {
		const record = await this.#reader.read(directory, "head.json", scope);
		const head = Object.freeze(decodeReviewHead(record.value, scopeId));
		await record.verify();
		return head;
	}

	async read(owner: ReviewOwner, scope: Pick<LockScope, "signal">): Promise<CheckedReviewJournal> {
		const namespace = await this.#open(this.#key(owner, "draft-review"), scope);
		return {
			head: namespace.head,
			operation: (id) => this.#operation(namespace, scope, id),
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
		const { scopeId } = this.#key(owner, "draft-review");
		return withReviewLock(this.#root, this.#lockPath(scopeId), admission, async (scope) =>
			use(await this.read(owner, scope), scope),
		);
	}

	#documentSnapshot(namespace: ReviewNamespace, existingOnly = false): DocumentJournalSnapshot {
		const scopeId = namespace.head.scope;
		return {
			head: namespace.head,
			run: (admission, use) =>
				this.#withDocumentLock(scopeId, admission, existingOnly, async (scope) => {
					await namespace.records.verify();
					const head = await this.#readHead(namespace.directory, scopeId, scope);
					return use(
						{
							head,
							append: (next, validate, committed) =>
								this.#append({ ...namespace, head }, next, undefined, scope, validate, committed),
						},
						scope,
					);
				}),
		};
	}

	async inspectDocumentOperation(
		owner: ReviewOwner,
		admission: LockScope,
		{
			ref,
			operationId,
			existingOnly = false,
		}: Readonly<{
			ref: VersionRef;
			operationId: OperationId;
			existingOnly?: boolean;
		}>,
	): Promise<ReviewOperationInspection> {
		const namespace = await this.#snapshotDocument(owner, admission, existingOnly);
		const snapshot = this.#documentSnapshot(namespace, existingOnly);
		for await (const { id, value } of this.#history(namespace, admission)) {
			if (!sameReference(value.ref, ref)) {
				throw new StorageRecordError(id, new InputValidationError("Invalid document annotation history"));
			}
			if (value.operation.operationId === operationId) {
				return { snapshot, operation: value.operation };
			}
		}
		return { snapshot, operation: undefined };
	}

	async inspectDocumentPage(owner: ReviewOwner, admission: LockScope, { limit, continuation }: DocumentPageRequest) {
		const namespace = await this.#snapshotDocument(owner, admission);
		const page = await this.#documentPage(namespace, limit, admission, continuation);
		return { snapshot: this.#documentSnapshot(namespace), page };
	}

	#snapshotDocument(owner: ReviewOwner, admission: LockScope, existingOnly = false): Promise<ReviewNamespace> {
		const key = this.#key(owner, "document");
		// Committed records are immutable and remain readable after the owner lock is released.
		return this.#withDocumentLock(key.scopeId, admission, existingOnly, (scope) =>
			this.#open(key, scope, existingOnly),
		);
	}

	#withDocumentLock<Value>(
		scopeId: string,
		admission: LockScope,
		existingOnly: boolean,
		use: (scope: LockScope) => Promise<Value>,
	): Promise<Value> {
		return withReviewLock(this.#root, this.#lockPath(scopeId), admission, use, { existingOnly });
	}

	#key(owner: ReviewOwner, kind: ReviewJournalKind): ReviewJournalKey {
		const ownerScope = reviewScope(this.#root.identity.storageId, owner);
		const scopeId =
			kind === "document" ? reviewDigest(["pi-artefacts:document-review-journal:v1", ownerScope]) : ownerScope;
		return { kind, scopeId };
	}

	#lockPath(scopeId: string): string {
		return join(this.#root.paths.locks, `review-${scopeId}.lock`);
	}

	async #operation(
		namespace: ReviewNamespace,
		scope: Pick<LockScope, "signal">,
		id: OperationId,
	): Promise<ReviewOperation | undefined> {
		for await (const { value } of this.#history(namespace, scope)) {
			if (value.operation.operationId === id) {
				return value.operation;
			}
		}
		return undefined;
	}

	#history(
		namespace: ReviewNamespace,
		scope: Pick<LockScope, "signal">,
		position?: ReviewJournalPosition,
	): AsyncIterable<CommitEntry> {
		let id = position?.id ?? namespace.head.commit;
		let revision = position?.revision ?? namespace.head.revision;
		return {
			[Symbol.asyncIterator]: () => ({
				next: async (): Promise<IteratorResult<CommitEntry>> => {
					if (id === undefined) {
						return { done: true, value: undefined };
					}
					const name = `${id}.json`;
					const record = await this.#reader.read(namespace.records, name, scope);
					const value = decodeReviewCommit(record.value, namespace.head.scope);
					if (
						reviewDigest(value) !== id ||
						value.operation.revision !== revision ||
						!this.#matchesKind(namespace, value)
					) {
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

	async #documentPage(
		namespace: ReviewNamespace,
		limit: number,
		scope: Pick<LockScope, "signal">,
		continuation?: ReviewJournalContinuation,
	): Promise<DocumentReviewPage> {
		const { head } = namespace;
		const start = this.#documentPosition(head, limit, continuation);
		const items: SubmittedReview[] = [];
		for await (const { id, value } of this.#history(namespace, scope, start)) {
			const { submitted } = value;
			if (submitted?.submissionPoint === undefined) {
				throw new StorageRecordError(id, new InputValidationError("Expected a checked document annotation"));
			}
			if (items.length === limit) {
				const position = { id, revision: value.operation.revision };
				const next = Object.freeze({ token: reviewDigest([head.scope, head.commit, limit, position]) });
				this.#documentContinuations.set(next, { head, limit, position });
				return { items, next };
			}
			items.push(submitted);
		}
		return { items };
	}

	#documentPosition(
		head: ReviewHead,
		limit: number,
		token: ReviewJournalContinuation | undefined,
	): ReviewJournalPosition | undefined {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
			throw new InputValidationError("Invalid document annotation page size");
		}
		if (token === undefined) {
			return undefined;
		}
		const checked = this.#documentContinuations.get(token);
		if (checked === undefined || checked.head.scope !== head.scope || checked.limit !== limit) {
			throw new InputValidationError("Invalid document annotation continuation");
		}
		if (checked.head.commit !== head.commit || checked.head.revision !== head.revision) {
			throw new ReviewConflictError("revision");
		}
		return checked.position;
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

	#matchesKind(namespace: ReviewNamespace, commit: ReviewCommit): boolean {
		return (namespace.kind === "document") === (commit.submitted?.submissionPoint !== undefined);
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
			!this.#matchesKind(namespace, checked) ||
			checked.operation.revision !== namespace.head.revision + 1 ||
			checked.previous !== namespace.head.commit ||
			(checked.operation.action === "save"
				? draft === undefined || reviewDigest(reviewDraft(draft)) !== checked.payloadDigest
				: draft !== undefined)
		) {
			throw new InputValidationError("Review replacement must advance exactly once with its payload");
		}
		const obsolete = namespace.kind === "draft-review" ? await this.#latest(namespace, checked.ref, scope) : undefined;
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
		let renameThrew = false;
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
					try {
						(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
					} catch (error) {
						renameThrew = true;
						throw error;
					}
					committed();
				},
				scope.signal ? { signal: scope.signal } : {},
				this.#options.io ?? nodeAtomicFileIo,
			);
		} catch (error) {
			if (!renameThrew) {
				throw error;
			}
			const [installed] = await Promise.allSettled([this.#hasHead(namespace, head)]);
			if (installed.status === "rejected") {
				throw new ReviewHeadRecoveryError(error, installed.reason);
			}
			if (!installed.value) {
				throw error;
			}
			committed();
		} finally {
			// Only a checked, published head permits retiring a superseded body. Cleanup is best effort, not erasure.
			await this.#retire(namespace, head, obsolete);
		}
		await namespace.directory.verify();
	}

	async #hasHead(namespace: ReviewNamespace, expected: ReviewHead): Promise<boolean> {
		const record = await this.#reader.read(namespace.directory, "head.json");
		const actual = decodeReviewHead(record.value, expected.scope);
		await record.verify();
		return actual.commit === expected.commit && actual.revision === expected.revision;
	}

	async #retire(namespace: ReviewNamespace, expected: ReviewHead, obsolete: CommitEntry | undefined): Promise<void> {
		if (obsolete?.value.operation.action !== "save") {
			return;
		}
		try {
			if (await this.#hasHead(namespace, expected)) {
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
	options: Pick<LockOptions, "existingOnly"> = {},
): Promise<Value> {
	return root.track(admission, async () => {
		const lock = await root.locks.acquire(path, admission.signal ? { ...options, signal: admission.signal } : options);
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
