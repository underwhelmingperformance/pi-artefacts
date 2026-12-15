import type { BindingSnapshot, CallOptions, Page, ReviewItem } from "../api/types.ts";
import { resolveAnnotation } from "../domain/annotation-resolution.ts";
import { sameReference } from "../domain/retained-reference.ts";
import {
	discardReviewInput,
	reviewReadInput,
	reviewScope,
	reviewDigest,
	reviewAnnotationId,
	reviewReceipt,
	saveReviewInput,
	submitReviewInput,
	ReviewConflictError,
} from "../domain/review-journal.ts";
import type {
	DiscardReviewDraftInput,
	ReviewDraft,
	ReviewCommit,
	ReviewOperation,
	ReviewReceipt,
	SaveReviewDraftInput,
	SubmitReviewInput,
} from "../domain/review-journal.ts";
import { reviewOwner } from "../domain/review-owner.ts";
import type { ReviewOwner } from "../domain/review-owner.ts";
import { decodeBindingSnapshot } from "../domain/storage-model.ts";
import { errorCause } from "../storage/errors.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../storage/publication-namespace.ts";
import type { CommittedPredecessor } from "../storage/publication-namespace.ts";
import { checkedPublishedReference } from "../storage/retained-reference-metadata.ts";
import { RetainedReferences } from "../storage/retained-references.ts";
import type { ReferenceFence } from "../storage/retained-references.ts";
import { ReviewJournals, withReviewLock } from "../storage/review-journals.ts";
import type { CheckedReviewJournal, ReviewJournalOptions } from "../storage/review-journals.ts";
import type { StoreRoot } from "../storage/store-root.ts";

export interface ReviewAdmission {
	readonly owner: ReviewOwner;
	readonly eligible: (candidate: CommittedPredecessor) => boolean;
	/** Actual current session, workspace, concrete branch membership and runtime lifetime; not a captured projection. */
	readonly validate: (owner: ReviewOwner) => BindingSnapshot | undefined;
}

export interface TrustedReviewAdmission extends ReviewAdmission {
	/** The trusted shell must still authorise submission when the worker requests approval to commit. */
	readonly authoriseSubmit: (draft: ReviewDraft) => boolean;
}

class ReviewRecoveryError extends AggregateError {
	override readonly name = "ReviewRecoveryError";
	constructor(primary: unknown, recovery: unknown) {
		const cause = errorCause(primary);
		super([cause, errorCause(recovery)], "Review commit recovery failed", { cause });
	}
}

interface CapturedAdmission {
	readonly owner: ReviewOwner;
	readonly eligible: ReviewAdmission["eligible"];
	readonly binding: (target?: ReviewDraft) => BindingSnapshot;
	readonly authoriseSubmit?: (draft: ReviewDraft) => boolean;
}

function capture(
	admission: ReviewAdmission,
	authoriseSubmit?: TrustedReviewAdmission["authoriseSubmit"],
): CapturedAdmission {
	const owner = reviewOwner(admission.owner);
	const { validate, eligible } = admission;
	if (
		typeof validate !== "function" ||
		typeof eligible !== "function" ||
		(authoriseSubmit !== undefined && typeof authoriseSubmit !== "function")
	) {
		throw new ReviewConflictError("authority");
	}
	return {
		owner,
		eligible,
		...(authoriseSubmit === undefined ? {} : { authoriseSubmit }),
		binding: (target) => {
			const current = validate(structuredClone(owner));
			if (!current) {
				throw new ReviewConflictError("authority");
			}
			const binding = decodeBindingSnapshot(current);
			if (
				binding.id !== owner.bindingId ||
				(target &&
					(binding.generation !== target.bindingGeneration ||
						!binding.selectedVersion ||
						!sameReference(binding.selectedVersion, target.ref)))
			) {
				throw new ReviewConflictError("authority");
			}
			return binding;
		},
	};
}

/**
 * Preparatory private service: no shell, bridge, tool or public submission API is installed by this module.
 * Draft and origin references are retained conservatively, including after failed commits; no release is inferred.
 */
export class ReviewService {
	readonly #root: StoreRoot;
	readonly #journals: ReviewJournals;
	constructor(root: StoreRoot, options: ReviewJournalOptions = {}) {
		this.#root = root;
		this.#journals = new ReviewJournals(root, options);
	}

	async readDraft(
		admission: ReviewAdmission,
		options: CallOptions = {},
	): Promise<{ readonly revision: number; readonly draft?: ReviewDraft }> {
		const captured = capture(admission);
		captured.binding();
		const result = await this.#root.run(
			(scope) =>
				this.#journals.run(captured.owner, scope, async (journal) => {
					const binding = captured.binding();
					const draft = binding.selectedVersion ? await journal.draft(binding.selectedVersion) : undefined;
					captured.binding(
						binding.selectedVersion === undefined
							? undefined
							: {
									ref: binding.selectedVersion,
									bindingGeneration: binding.generation,
									userComment: "",
								},
					);
					return structuredClone({ revision: journal.head.revision, ...(draft === undefined ? {} : { draft }) });
				}),
			options.signal,
		);
		options.signal?.throwIfAborted();
		return result;
	}

	async saveDraft(value: unknown, admission: ReviewAdmission, options: CallOptions = {}): Promise<ReviewReceipt> {
		const input = saveReviewInput(value);
		const result = await this.#mutate("save", input, capture(admission), options);
		return result;
	}

	async discardDraft(value: unknown, admission: ReviewAdmission, options: CallOptions = {}): Promise<ReviewReceipt> {
		const input = discardReviewInput(value);
		const result = await this.#mutate("discard", input, capture(admission), options);
		return result;
	}

	async submit(value: unknown, admission: TrustedReviewAdmission, options: CallOptions = {}): Promise<ReviewReceipt> {
		const input = submitReviewInput(value);
		if (typeof admission.authoriseSubmit !== "function") {
			throw new ReviewConflictError("authority");
		}
		const result = await this.#mutate("submit", input, capture(admission, admission.authoriseSubmit), options);
		return result;
	}

	async review(value: unknown, admission: ReviewAdmission, options: CallOptions = {}): Promise<Page<ReviewItem>> {
		const input = reviewReadInput(value);
		const captured = capture(admission);
		const binding = captured.binding();
		const target =
			"ref" in input
				? { ref: input.ref }
				: { ref: binding.selectedVersion, bindingGeneration: input.expectedBindingGeneration };
		if (
			!target.ref ||
			target.ref.artefactId !== binding.artefactId ||
			("expectedBindingGeneration" in input && binding.generation !== input.expectedBindingGeneration)
		) {
			throw new ReviewConflictError("authority");
		}
		const { ref } = target;
		const requireAuthority = () => {
			const current = captured.binding();
			if (
				current.artefactId !== ref.artefactId ||
				(target.bindingGeneration !== undefined &&
					(current.generation !== target.bindingGeneration ||
						!current.selectedVersion ||
						!sameReference(current.selectedVersion, ref)))
			) {
				throw new ReviewConflictError("authority");
			}
			return current;
		};
		const result = await this.#root.run(
			(scope) =>
				this.#journals.run(captured.owner, scope, (journal, operationScope) =>
					this.#withBinding(captured, operationScope, requireAuthority, async (_fence, fenceScope, requireCurrent) => {
						await checkedPublishedReference(this.#root, ref, fenceScope);
						const { lock } = this.#root.artefactPaths(ref.artefactId);
						return withReviewLock(this.#root, lock, fenceScope, async () => {
							const pageScope = reviewDigest({ scope: journal.head.scope, target, limit: input.limit });
							const page = await journal.submitted(pageScope, input.limit, input.cursor);
							const items: ReviewItem[] = page.items.map(({ annotation, anchor }) => ({
								kind: "annotation",
								value: structuredClone(annotation),
								resolution: resolveAnnotation(annotation, anchor, { ...target, ref, textNodes: [], elements: [] }),
							}));
							requireCurrent();
							return { ...page, items };
						});
					}),
				),
			options.signal,
		);
		options.signal?.throwIfAborted();
		return result;
	}

	async #mutate(
		action: "save" | "submit" | "discard",
		input: SaveReviewDraftInput | SubmitReviewInput | DiscardReviewDraftInput,
		captured: CapturedAdmission,
		options: CallOptions,
	): Promise<ReviewReceipt> {
		captured.binding();
		const digest = reviewDigest({ scope: reviewScope(this.#root.identity.storageId, captured.owner), action, input });
		const committed: { receipt: ReviewReceipt | undefined } = { receipt: undefined };
		const match = async (journal: CheckedReviewJournal): Promise<ReviewReceipt | undefined> => {
			const previous = await journal.operation(input.operationId);
			if (!previous) {
				return undefined;
			}
			if (previous.action !== action || previous.digest !== digest) {
				throw new ReviewConflictError("operation");
			}
			return reviewReceipt(previous);
		};
		try {
			return await this.#root.run(
				(admission) =>
					this.#journals.run(captured.owner, admission, async (journal, operationScope) => {
						const binding = captured.binding();
						const previous = await match(journal);
						operationScope.signal?.throwIfAborted();
						if (previous) {
							captured.binding();
							committed.receipt = previous;
							return structuredClone(previous);
						}
						if (journal.head.revision !== input.expectedRevision) {
							throw new ReviewConflictError("revision");
						}
						const ref = "ref" in input ? input.ref : binding.selectedVersion;
						const savedDraft = action === "save" || ref === undefined ? undefined : await journal.draft(ref);
						const draft: ReviewDraft | undefined =
							"userComment" in input
								? { ref: input.ref, bindingGeneration: input.expectedBindingGeneration, userComment: input.userComment }
								: savedDraft;
						if (!draft) {
							throw new ReviewConflictError("draft");
						}
						const validate = () => {
							if (action === "submit" && captured.authoriseSubmit?.(structuredClone(draft)) !== true) {
								throw new ReviewConflictError("authority");
							}
							return captured.binding(
								"expectedBindingGeneration" in input
									? { ...draft, bindingGeneration: input.expectedBindingGeneration }
									: draft,
							);
						};
						const annotationId =
							action === "submit"
								? reviewAnnotationId(reviewScope(this.#root.identity.storageId, captured.owner), input.operationId)
								: undefined;
						const operation: ReviewOperation = {
							operationId: input.operationId,
							revision: journal.head.revision + 1,
							action,
							digest,
							...(annotationId === undefined ? {} : { annotationId }),
						};
						const next: ReviewCommit = {
							schemaVersion: 1,
							scope: journal.head.scope,
							...(journal.head.commit === undefined ? {} : { previous: journal.head.commit }),
							operation,
							ref: draft.ref,
							bindingGeneration: draft.bindingGeneration,
							...(action === "save" ? { payloadDigest: reviewDigest(draft) } : {}),
							...(annotationId === undefined
								? {}
								: {
										submitted: {
											bindingGeneration: draft.bindingGeneration,
											anchor: { kind: "document" },
											annotation: {
												id: annotationId,
												ref: draft.ref,
												kind: "document",
												userComment: draft.userComment,
												submittedFrom: "trusted-shell",
											},
										},
									}),
						};
						return this.#withBinding(captured, operationScope, validate, async (fence, fenceScope, requireCurrent) => {
							const scopeId = reviewScope(this.#root.identity.storageId, captured.owner);
							// One conservative owner/ref claim protects compositions and submitted originals without a per-edit quota.
							await (action === "discard"
								? checkedPublishedReference(this.#root, draft.ref, fenceScope)
								: fence.retainPublished({
										id: `review-composition:${scopeId}:${draft.ref.artefactId}:${draft.ref.version}`,
										owner: { kind: "review-composition", ...captured.owner },
										ref: draft.ref,
									}));
							const { lock } = this.#root.artefactPaths(draft.ref.artefactId);
							return withReviewLock(this.#root, lock, fenceScope, async () => {
								requireCurrent();
								try {
									await journal.append(next, action === "save" ? draft : undefined, requireCurrent, () => {
										committed.receipt = reviewReceipt(operation);
									});
								} catch (error) {
									if (committed.receipt) {
										return structuredClone(committed.receipt);
									}
									try {
										committed.receipt = await match(journal);
									} catch (recoveryError) {
										throw new ReviewRecoveryError(error, recoveryError);
									}
									if (!committed.receipt) {
										throw error;
									}
								}
								return structuredClone(committed.receipt ?? reviewReceipt(operation));
							});
						});
					}),
				options.signal,
			);
		} catch (error) {
			if (committed.receipt) {
				return structuredClone(committed.receipt);
			}
			throw error;
		}
	}

	#withBinding<Value>(
		captured: CapturedAdmission,
		scope: LockScope,
		validate: () => BindingSnapshot,
		use: (fence: ReferenceFence, scope: LockScope, requireCurrent: () => void) => Promise<Value>,
	): Promise<Value> {
		const binding = validate();
		const namespace = new PublicationNamespace(this.#root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
		return namespace.withCommittedBindingAdvances(binding, scope, (advances, locked) => {
			const requireCurrent = () => {
				if (
					validate().generation !== binding.generation ||
					advances.some((candidate) => captured.eligible(candidate))
				) {
					throw new ReviewConflictError("binding");
				}
			};
			requireCurrent();
			return new RetainedReferences(this.#root).run(locked, (fence, fenceScope) =>
				use(fence, fenceScope, requireCurrent),
			);
		});
	}
}
