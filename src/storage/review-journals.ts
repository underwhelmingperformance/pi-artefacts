import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { AnnotationId, BatchId, OperationId, VersionRef, ReplyId, ReplyReceipt } from "../api/types.ts";
import type { FeedbackSelection, FeedbackRecord } from "../domain/feedback.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { reviewDigest, reviewScope, ReviewConflictError } from "../domain/review-journal.ts";
import type { ReviewCommit, ReviewHead, ReviewOperation, SubmittedReview } from "../domain/review-journal.ts";
import type { ReviewOwner } from "../domain/review-owner.ts";
import type { ReviewReply } from "../domain/review-reply.ts";
import type { RuntimeLeaseFileIdentity } from "../domain/runtime-lease.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { errorCause } from "./errors.ts";
import type { KernelLock, LockOptions, LockScope } from "./kernel-lock.ts";
import type {
	ReplyPage,
	PinPlacementChange,
	ReviewChange,
	ReviewCommitEntry,
	ReviewJournalPosition,
	ReviewRevision,
	SavedDraftSubmission,
	SavedPinPlacement,
} from "./sqlite-reviews.ts";
import type { StoreRoot } from "./store-root.ts";

export type ReviewQueries = Pick<
	ReturnType<StoreRoot["publications"]>,
	| "reviewHead"
	| "reviewOperation"
	| "reviewSubmissions"
	| "appendReview"
	| "pinPlacements"
	| "savePinPlacement"
	| "feedback"
	| "freezeFeedback"
	| "deliverFeedback"
	| "releaseFeedback"
	| "reply"
	| "replies"
>;

export type { SavedPinPlacement } from "./sqlite-reviews.ts";

export interface SavePinPlacement extends Omit<PinPlacementChange, "sourceScope" | "targetScope"> {
	readonly sourceOwner: ReviewOwner;
}

export interface ReviewJournalOptions {
	readonly queries?: (scope: LockScope) => ReviewQueries;
}

export interface ReviewJournalContinuation {
	readonly token: string;
}

interface CheckedDocumentContinuation {
	readonly head: ReviewHead;
	readonly limit: number;
	readonly position: ReviewJournalPosition;
}

export interface FeedbackJournal {
	readonly reply: (input: ReviewReply, validate: () => void) => Promise<ReplyReceipt>;
	readonly replies: (id: AnnotationId, before: ReplyId | undefined, limit: number) => Promise<ReplyPage>;
	readonly scopeId: string;
	readonly get: (id: BatchId) => Promise<FeedbackRecord | undefined>;
	readonly freeze: (selection: FeedbackSelection, validate: () => void) => Promise<FeedbackRecord>;
	readonly release: (batchId: BatchId, validate: () => void) => Promise<void>;
	readonly deliver: (batchId: BatchId, entryId: string, validate: () => void) => Promise<FeedbackRecord>;
}

interface DocumentReviewPage {
	readonly items: readonly (SubmittedReview & Pick<ReviewCommitEntry, "feedback">)[];
	readonly next?: ReviewJournalContinuation;
}

interface DocumentPageRequest {
	readonly limit: number;
	readonly continuation: ReviewJournalContinuation | undefined;
}

export interface CheckedDocumentJournal {
	readonly head: ReviewHead;
	readonly revise: (change: ReviewRevision, validate: () => void) => Promise<ReviewOperation>;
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

function before(position: ReviewJournalPosition | undefined) {
	if (!position || position.revision === Number.MAX_SAFE_INTEGER) {
		return {};
	}
	return { before: position.revision + 1 };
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

	async #head(scopeId: string, scope: LockScope): Promise<ReviewHead> {
		scope.signal?.throwIfAborted();
		const head = await this.#queries(scope).reviewHead(scopeId);
		scope.signal?.throwIfAborted();
		return Object.freeze(head);
	}

	async #append(
		scope: LockScope,
		change: ReviewChange | ReviewRevision,
		validate: () => void,
	): Promise<ReviewOperation> {
		const queries = this.#queries(scope);
		try {
			return await queries.appendReview(change, validate);
		} catch (error) {
			if (error instanceof ReviewConflictError) {
				throw error;
			}
			const { scopeId } = change;
			const ref = "next" in change ? change.next.ref : change.ref;
			const expected =
				"next" in change
					? change.next.operation
					: {
							action: change.action,
							operationId: change.operationId,
							annotationId: change.annotationId,
							digest: change.digest,
							revision: change.expectedRevision + 1,
						};
			const [receipt] = await Promise.allSettled([queries.reviewOperation(scopeId, expected.operationId, ref)]);
			if (receipt.status === "rejected") {
				throw new AggregateError([errorCause(error), errorCause(receipt.reason)], "Annotation commit recovery failed", {
					cause: error,
				});
			}
			if (!receipt.value || !isDeepStrictEqual(receipt.value, expected)) {
				throw error;
			}
			return receipt.value;
		}
	}

	#snapshot(scopeId: string, head: ReviewHead): DocumentJournalSnapshot {
		return {
			head,
			run: (admission, use) =>
				this.#withSelectedHistoryOwnerLock(scopeId, admission, async (scope) =>
					use(
						{
							head: await this.#head(scopeId, scope),
							append: async (next, validate, committed, savedDraft) => {
								await this.#append(scope, { scopeId, next, ...(savedDraft ? { savedDraft } : {}) }, validate);
								committed();
							},
							revise: (change, validate) => this.#append(scope, { ...change, scopeId }, validate),
						},
						scope,
					),
				),
		};
	}

	#withDocument<Value>(
		scopeId: string,
		admission: LockScope,
		existingOnly: boolean,
		use: (scope: LockScope) => Promise<Value>,
	) {
		if (existingOnly) {
			return this.#withSelectedHistoryOwnerLock(scopeId, admission, use);
		}
		return withReviewLock(this.#root, this.#lockPath(scopeId), admission, use);
	}

	withFeedback<Value>(
		owner: ReviewOwner,
		admission: LockScope,
		use: (journal: FeedbackJournal, scope: LockScope) => Promise<Value>,
	): Promise<Value> {
		const scopeId = this.#scopeId(owner);
		return this.#withSelectedHistoryOwnerLock(scopeId, admission, (scope) => {
			const queries = this.#queries(scope);
			return use(
				{
					scopeId,
					get: (id) => queries.feedback(scopeId, id),
					reply: (input, validate) => queries.reply(input, validate),
					replies: (id, cursor, limit) => queries.replies(scopeId, id, cursor, limit),
					freeze: (selection, validate) => queries.freezeFeedback({ ...selection, scopeId }, validate),
					release: (batchId, validate) => queries.releaseFeedback({ scopeId, batchId }, validate),
					deliver: (batchId, entryId, validate) => queries.deliverFeedback({ scopeId, batchId, entryId }, validate),
				},
				scope,
			);
		});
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
		const scopeId = this.#scopeId(owner);
		const head = await this.#withDocument(scopeId, admission, existingOnly, (scope) => this.#head(scopeId, scope));
		const operation = await this.#queries(admission).reviewOperation(scopeId, operationId, ref);
		admission.signal?.throwIfAborted();
		return { snapshot: this.#snapshot(scopeId, head), operation };
	}

	async inspectDocumentPage(owner: ReviewOwner, admission: LockScope, { limit, continuation }: DocumentPageRequest) {
		const scopeId = this.#scopeId(owner);
		const head = await this.#withDocument(scopeId, admission, false, (scope) => this.#head(scopeId, scope));
		const start = this.#documentPosition(head, limit, continuation);
		const { entries, position } = await this.#documentEntries(scopeId, admission, start, limit);
		const items: DocumentReviewPage["items"] = entries.map(({ value, feedback }) => {
			if (!feedback) {
				return value.submitted;
			}
			const { annotation, anchor, bindingGeneration, submissionPoint } = value.submitted;
			return { annotation, anchor, bindingGeneration, submissionPoint, feedback };
		});
		const page: DocumentReviewPage = { items };
		const snapshot = this.#snapshot(scopeId, head);
		if (!position) {
			return { snapshot, page };
		}
		const next = Object.freeze({ token: reviewDigest([head.scope, head.commit, limit, position]) });
		this.#documentContinuations.set(next, { head, limit, position });
		return { snapshot, page: { items, next } };
	}

	async #documentEntries(scopeId: string, scope: LockScope, start: ReviewJournalPosition | undefined, limit: number) {
		const page = await this.#queries(scope).reviewSubmissions(scopeId, { ...before(start), limit });
		const { entries } = page;
		scope.signal?.throwIfAborted();
		if (start && (entries[0]?.id !== start.id || entries[0].value.operation.revision !== start.revision)) {
			throw new ReviewConflictError("revision");
		}
		return page;
	}

	pinPlacements(
		owner: ReviewOwner,
		scope: LockScope,
		commitIds: readonly string[],
	): Promise<ReadonlyMap<string, SavedPinPlacement>> {
		return this.#queries(scope).pinPlacements(this.#scopeId(owner), commitIds);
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
		const sourceScope = this.#scopeId(sourceOwner);
		const targetScope = this.#scopeId(owner);
		return this.#queries(scope).savePinPlacement({ ...change, sourceScope, targetScope }, validate);
	}

	async inspectDocumentHistoryHead(owner: ReviewOwner, admission: LockScope): Promise<DocumentHistoryHeadSnapshot> {
		const scopeId = this.#scopeId(owner);
		const head = await this.#withSelectedHistoryOwnerLock(scopeId, admission, (scope) => this.#head(scopeId, scope));
		return {
			head,
			run: (delivery, use) =>
				this.#withSelectedHistoryOwnerLock(scopeId, delivery, async (scope) =>
					use(await this.#head(scopeId, scope), scope),
				),
		};
	}

	async inspectDocumentHistory(
		owner: ReviewOwner,
		ref: VersionRef,
		admission: LockScope,
		limit: number,
		continuation?: ReviewJournalContinuation,
	): Promise<{ records: readonly ReviewCommitEntry[]; next?: ReviewJournalContinuation }> {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
			throw new InputValidationError("Invalid document annotation history limit");
		}
		const scopeId = this.#scopeId(owner);
		let verifyLock = await this.#admitHistoryOwnerLock(scopeId, admission);
		if (!verifyLock) {
			const head = await this.#head(scopeId, admission);
			if (head.revision === 0 && !continuation) {
				return { records: [] };
			}
			verifyLock = await this.#admitHistoryOwnerLock(scopeId, admission);
			if (!verifyLock) {
				throw new UnsafeStoreEntryError(this.#lockPath(scopeId));
			}
		}
		return this.#withCheckedHistoryOwnerLock(scopeId, admission, verifyLock, async (scope) => {
			const head = await this.#head(scopeId, scope);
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
			const { entries: records, position } = await this.#documentEntries(scopeId, scope, start?.position, limit);
			for (const { id, value } of records) {
				if (!sameReference(value.ref, ref)) {
					throw new StorageRecordError(id, new InputValidationError("Invalid document annotation history"));
				}
			}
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

	#scopeId(owner: ReviewOwner): string {
		const ownerScope = reviewScope(this.#root.identity.storageId, owner);
		return reviewDigest(["pi-artefacts:document-review-journal:v1", ownerScope]);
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
