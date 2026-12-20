import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { OperationId, Page, VersionRef } from "../api/types.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { reviewDigest, reviewHash, reviewScope, ReviewConflictError } from "../domain/review-journal.ts";
import type {
	ReviewCommit,
	ReviewDraft,
	ReviewHead,
	ReviewOperation,
	SubmittedReview,
} from "../domain/review-journal.ts";
import type { ReviewOwner } from "../domain/review-owner.ts";
import type { RuntimeLeaseFileIdentity } from "../domain/runtime-lease.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { errorCause } from "./errors.ts";
import type { KernelLock, LockOptions, LockScope } from "./kernel-lock.ts";
import type {
	PinPlacementChange,
	ReviewChange,
	ReviewCommitEntry,
	ReviewJournalKey,
	SavedDraftSubmission,
	SavedPinPlacement,
} from "./sqlite-reviews.ts";
import type { StoreRoot } from "./store-root.ts";

export type ReviewQueries = Pick<
	ReturnType<StoreRoot["publications"]>,
	| "reviewHead"
	| "reviewOperation"
	| "reviewSubmissions"
	| "reviewDraft"
	| "appendReview"
	| "pinPlacements"
	| "savePinPlacement"
>;

export type { SavedPinPlacement } from "./sqlite-reviews.ts";

export interface SavePinPlacement extends Omit<PinPlacementChange, "sourceScope" | "targetScope"> {
	readonly sourceOwner: ReviewOwner;
}

export interface ReviewJournalOptions {
	readonly queries?: (scope: LockScope) => ReviewQueries;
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
	readonly append: (
		next: ReviewCommit,
		validate: () => void,
		committed: () => void,
		savedDraft?: SavedDraftSubmission,
	) => Promise<void>;
}

export interface DocumentJournalSnapshot {
	readonly head: ReviewHead;
	readonly run: <Value>(
		admission: LockScope,
		use: (journal: CheckedDocumentJournal, scope: LockScope) => Promise<Value>,
	) => Promise<Value>;
}

interface DocumentHistoryHeadSnapshot {
	readonly head: ReviewHead;
	readonly run: <Value>(
		admission: LockScope,
		use: (head: ReviewHead, scope: LockScope) => Promise<Value>,
	) => Promise<Value>;
}

interface ReviewOperationInspection {
	readonly snapshot: DocumentJournalSnapshot;
	readonly operation: ReviewOperation | undefined;
}

function submission(entry: ReviewCommitEntry): SubmittedReview {
	if (!entry.value.submitted) {
		throw new StorageRecordError(entry.id, new InputValidationError("Missing review submission"));
	}
	return entry.value.submitted;
}

function before(position: ReviewJournalPosition | undefined) {
	if (!position || position.revision === Number.MAX_SAFE_INTEGER) {
		return {};
	}
	return { before: position.revision + 1 };
}

function reviewPosition(cursor: string, pageScope: string): ReviewJournalPosition {
	try {
		const parsed: unknown = JSON.parse(cursor);
		const fields = fixedDataFields(parsed, [["scope", "next", "revision"]]);
		const revision = fields.get("revision");
		if (
			fields.get("scope") !== pageScope ||
			typeof revision !== "number" ||
			!Number.isSafeInteger(revision) ||
			revision < 1
		) {
			throw new InputValidationError("Invalid review cursor");
		}
		return { id: reviewHash(fields.get("next")), revision };
	} catch (error) {
		throw new InputValidationError("Invalid review cursor", { cause: error });
	}
}

export class ReviewJournals {
	readonly #root: StoreRoot;
	readonly #queries: (scope: LockScope) => ReviewQueries;
	readonly #documentContinuations = new WeakMap<ReviewJournalContinuation, CheckedDocumentContinuation>();
	readonly #historyContinuations = new WeakMap<ReviewJournalContinuation, Omit<CheckedDocumentContinuation, "limit">>();

	constructor(root: StoreRoot, options: ReviewJournalOptions = {}) {
		this.#root = root;
		this.#queries = options.queries ?? ((scope) => root.publications(scope));
	}

	async #head(key: ReviewJournalKey, scope: LockScope): Promise<ReviewHead> {
		scope.signal?.throwIfAborted();
		const head = await this.#queries(scope).reviewHead(key);
		scope.signal?.throwIfAborted();
		return Object.freeze(head);
	}

	async #append(scope: LockScope, change: ReviewChange, validate: () => void, committed: () => void): Promise<void> {
		const queries = this.#queries(scope);
		try {
			await queries.appendReview(change, validate);
		} catch (error) {
			const { key, next } = change;
			if (key.kind !== "document") {
				throw error;
			}
			const [receipt] = await Promise.allSettled([queries.reviewOperation(key, next.operation.operationId, next.ref)]);
			if (receipt.status === "rejected") {
				throw new AggregateError([errorCause(error), errorCause(receipt.reason)], "Annotation commit recovery failed", {
					cause: error,
				});
			}
			if (!isDeepStrictEqual(receipt.value, next.operation)) {
				throw error;
			}
		}
		committed();
	}

	run<Value>(
		owner: ReviewOwner,
		admission: LockScope,
		use: (journal: CheckedReviewJournal, scope: LockScope) => Promise<Value>,
	): Promise<Value> {
		const key = this.#key(owner, "draft-review");
		return withReviewLock(this.#root, this.#lockPath(key.scopeId), admission, async (scope) => {
			const queries = this.#queries(scope);
			const head = await this.#head(key, scope);
			return use(
				{
					head,
					operation: (id) => queries.reviewOperation(key, id),
					draft: async (ref) => {
						const draft = await queries.reviewDraft(key, ref);
						scope.signal?.throwIfAborted();
						return draft;
					},
					submitted: (pageScope, limit, cursor) => this.#submitted(key, queries, pageScope, limit, cursor),
					append: (next, draft, validate, committed) => this.#append(scope, { key, next, draft }, validate, committed),
				},
				scope,
			);
		});
	}

	async #submitted(
		key: ReviewJournalKey,
		queries: ReviewQueries,
		pageScope: string,
		limit: number,
		cursor?: string,
	): Promise<Page<SubmittedReview>> {
		const start = cursor === undefined ? undefined : reviewPosition(cursor, pageScope);
		const entries = await queries.reviewSubmissions(key, { ...before(start), limit: limit + 1 });
		if (start && (entries[0]?.id !== start.id || entries[0].value.operation.revision !== start.revision)) {
			throw new InputValidationError("Review cursor is not committed in this owner history");
		}
		const items = entries.slice(0, limit).map((entry) => submission(entry));
		const next = entries[limit];
		if (!next) {
			return { items };
		}
		return {
			items,
			nextCursor: JSON.stringify({ scope: pageScope, next: next.id, revision: next.value.operation.revision }),
		};
	}

	#snapshot(key: ReviewJournalKey, head: ReviewHead): DocumentJournalSnapshot {
		return {
			head,
			run: (admission, use) =>
				this.#withSelectedHistoryOwnerLock(key.scopeId, admission, async (scope) =>
					use(
						{
							head: await this.#head(key, scope),
							append: (next, validate, committed, savedDraft) =>
								this.#append(
									scope,
									{ key, next, draft: undefined, ...(savedDraft ? { savedDraft } : {}) },
									validate,
									committed,
								),
						},
						scope,
					),
				),
		};
	}

	#withDocument<Value>(
		key: ReviewJournalKey,
		admission: LockScope,
		existingOnly: boolean,
		use: (scope: LockScope) => Promise<Value>,
	) {
		if (existingOnly) {
			return this.#withSelectedHistoryOwnerLock(key.scopeId, admission, use);
		}
		return withReviewLock(this.#root, this.#lockPath(key.scopeId), admission, use);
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
		const key = this.#key(owner, "document");
		const head = await this.#withDocument(key, admission, existingOnly, (scope) => this.#head(key, scope));
		const operation = await this.#queries(admission).reviewOperation(key, operationId, ref);
		admission.signal?.throwIfAborted();
		return { snapshot: this.#snapshot(key, head), operation };
	}

	async inspectDocumentPage(owner: ReviewOwner, admission: LockScope, { limit, continuation }: DocumentPageRequest) {
		const key = this.#key(owner, "document");
		const head = await this.#withDocument(key, admission, false, (scope) => this.#head(key, scope));
		const start = this.#documentPosition(head, limit, continuation);
		const { entries, position } = await this.#documentEntries(key, admission, start, limit);
		const items = entries.map((entry) => submission(entry));
		const page: DocumentReviewPage = { items };
		const snapshot = this.#snapshot(key, head);
		if (!position) {
			return { snapshot, page };
		}
		const next = Object.freeze({ token: reviewDigest([head.scope, head.commit, limit, position]) });
		this.#documentContinuations.set(next, { head, limit, position });
		return { snapshot, page: { items, next } };
	}

	async #documentEntries(
		key: ReviewJournalKey,
		scope: LockScope,
		start: ReviewJournalPosition | undefined,
		limit: number,
	) {
		const entries = await this.#queries(scope).reviewSubmissions(key, { ...before(start), limit });
		scope.signal?.throwIfAborted();
		if (start && (entries[0]?.id !== start.id || entries[0].value.operation.revision !== start.revision)) {
			throw new ReviewConflictError("revision");
		}
		const last = entries.at(-1)?.value;
		const position =
			last?.previous === undefined ? undefined : { id: last.previous, revision: last.operation.revision - 1 };
		return { entries, position };
	}

	pinPlacements(
		owner: ReviewOwner,
		scope: LockScope,
		commitIds: readonly string[],
	): Promise<ReadonlyMap<string, SavedPinPlacement>> {
		return this.#queries(scope).pinPlacements(this.#key(owner, "document").scopeId, commitIds);
	}

	savePinPlacement(
		owner: ReviewOwner,
		scope: LockScope,
		input: SavePinPlacement,
		validate: () => void,
	): Promise<SavedPinPlacement> {
		const { sourceOwner, ...change } = input;
		if (
			owner.sessionId !== sourceOwner.sessionId ||
			owner.workspaceId !== sourceOwner.workspaceId ||
			owner.bindingId !== sourceOwner.bindingId
		) {
			return Promise.reject(new ReviewConflictError("authority"));
		}
		const sourceScope = this.#key(sourceOwner, "document").scopeId;
		const targetScope = this.#key(owner, "document").scopeId;
		return this.#queries(scope).savePinPlacement({ ...change, sourceScope, targetScope }, validate);
	}

	async inspectDocumentHistoryHead(owner: ReviewOwner, admission: LockScope): Promise<DocumentHistoryHeadSnapshot> {
		const key = this.#key(owner, "document");
		const head = await this.#withSelectedHistoryOwnerLock(key.scopeId, admission, (scope) => this.#head(key, scope));
		return {
			head,
			run: (delivery, use) =>
				this.#withSelectedHistoryOwnerLock(key.scopeId, delivery, async (scope) =>
					use(await this.#head(key, scope), scope),
				),
		};
	}

	async inspectDocumentHistory(
		owner: ReviewOwner,
		ref: VersionRef,
		admission: LockScope,
		limit: number,
		continuation?: ReviewJournalContinuation,
	): Promise<{ records: ReviewCommit[]; next?: ReviewJournalContinuation }> {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
			throw new InputValidationError("Invalid document annotation history limit");
		}
		const key = this.#key(owner, "document");
		let verifyLock = await this.#admitHistoryOwnerLock(key.scopeId, admission);
		if (!verifyLock) {
			const head = await this.#head(key, admission);
			if (head.revision === 0 && !continuation) {
				return { records: [] };
			}
			verifyLock = await this.#admitHistoryOwnerLock(key.scopeId, admission);
			if (!verifyLock) {
				throw new UnsafeStoreEntryError(this.#lockPath(key.scopeId));
			}
		}
		return this.#withCheckedHistoryOwnerLock(key.scopeId, admission, verifyLock, async (scope) => {
			const head = await this.#head(key, scope);
			const start = continuation && this.#historyContinuations.get(continuation);
			if (
				continuation &&
				(!start ||
					start.head.scope !== head.scope ||
					start.head.revision !== head.revision ||
					start.head.commit !== head.commit)
			) {
				throw new ReviewConflictError("revision");
			}
			const { entries, position } = await this.#documentEntries(key, scope, start?.position, limit);
			const records = entries.map(({ id, value }) => {
				if (!sameReference(value.ref, ref)) {
					throw new StorageRecordError(id, new InputValidationError("Invalid document annotation history"));
				}
				return value;
			});
			if (!position) {
				return { records };
			}
			const next = Object.freeze({ token: reviewDigest([head, position]) });
			this.#historyContinuations.set(next, { head, position });
			return { records, next };
		});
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

	#admitHistoryOwnerLock(scopeId: string, admission: LockScope) {
		return this.#root
			.managedDirectory("locks")
			.file(basename(this.#lockPath(scopeId)), () => admission.signal?.throwIfAborted());
	}

	async #withSelectedHistoryOwnerLock<Value>(
		scopeId: string,
		admission: LockScope,
		use: (scope: LockScope) => Promise<Value>,
	): Promise<Value> {
		const verifyLock = await this.#admitHistoryOwnerLock(scopeId, admission);
		if (verifyLock === undefined) {
			throw new UnsafeStoreEntryError(this.#lockPath(scopeId));
		}
		return this.#withCheckedHistoryOwnerLock(scopeId, admission, verifyLock, use);
	}

	#withCheckedHistoryOwnerLock<Value>(
		scopeId: string,
		admission: LockScope,
		verifyLock: (opened: RuntimeLeaseFileIdentity) => Promise<void>,
		use: (scope: LockScope) => Promise<Value>,
	): Promise<Value> {
		const path = this.#lockPath(scopeId);
		return withReviewLock(
			this.#root,
			path,
			admission,
			async (scope, lock) => {
				const opened = lock.ownedFileIdentity?.();
				if (opened === undefined) {
					throw new UnsafeStoreEntryError(path);
				}
				await verifyLock(opened);
				return use(scope);
			},
			{ existingOnly: true },
		);
	}

	#key(owner: ReviewOwner, kind: ReviewJournalKey["kind"]): ReviewJournalKey {
		const ownerScope = reviewScope(this.#root.identity.storageId, owner);
		const scopeId =
			kind === "document" ? reviewDigest(["pi-artefacts:document-review-journal:v1", ownerScope]) : ownerScope;
		return { kind, scopeId };
	}

	#lockPath(scopeId: string): string {
		return join(this.#root.paths.locks, `review-${scopeId}.lock`);
	}
}

export function withReviewLock<Value>(
	root: StoreRoot,
	path: string,
	admission: LockScope,
	use: (scope: LockScope, lock: KernelLock) => Promise<Value>,
	options: Pick<LockOptions, "existingOnly"> = {},
): Promise<Value> {
	return root.track(admission, async () => {
		const lock = await root.locks.acquire(path, admission.signal ? { ...options, signal: admission.signal } : options);
		const [result] = await Promise.allSettled([
			Promise.try(() => lock.run((scope) => use(scope, lock), admission.signal)),
		]);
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
