import { isDeepStrictEqual } from "node:util";

import type { AnnotationId, ReplyId, ReplyReceipt, Generation, VersionRef } from "../api/types.ts";
import { exactReviewDraftScope, exactReviewMutation } from "../domain/exact-review-draft.ts";
import type {
	DraftRequestAuthority,
	ExactReviewDraftKey,
	ExactReviewDraftState,
	ReviewSavedPoint,
} from "../domain/exact-review-draft.ts";
import type { PinTargets } from "../domain/pin-placement.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { ReviewConflictError, reviewDigest } from "../domain/review-journal.ts";
import type { ReviewReceipt } from "../domain/review-journal.ts";
import type { ReplyPage } from "../domain/review-reply.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import type { FeedbackObservation, FeedbackResult } from "../service/annotation-feedback.ts";
import { DocumentAnnotations } from "../service/document-annotations.ts";
import type {
	AnnotationBindingAuthority,
	DocumentAnnotationPage,
	EarlierAnnotation,
	EarlierAnnotations,
	OriginalAnnotation,
} from "../service/document-annotations.ts";
import { ExactReviewDrafts } from "../storage/exact-review-drafts.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { checkedPublishedReference } from "../storage/retained-reference-metadata.ts";
import { RetainedReferences } from "../storage/retained-references.ts";
import type { ReviewJournals } from "../storage/review-journals.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import type { PiFeedbackDelivery } from "./feedback-delivery.ts";
import { feedbackTarget } from "./feedback-message.ts";
import { feedbackProof } from "./feedback-proof.ts";
import type { ReplyRequests } from "./reply-requests.ts";
import type { ReviewPointProof } from "./review-saved-points.ts";

interface ExactReviewAuthority {
	readonly replies?: ReplyRequests;
	readonly feedback?: PiFeedbackDelivery;
	readonly signal: Readonly<AbortSignal>;
	readonly requireOrigin: () => void;
	readonly observe: (signal: Readonly<AbortSignal>, receipt?: ReviewSavedPoint["point"]) => Promise<ReviewPointProof>;
	readonly useBinding: (scope: LockScope, use: (scope: LockScope) => Promise<void>) => Promise<void>;
}

interface ExactReviewSelection {
	readonly key: ExactReviewDraftKey;
	readonly generation: Generation;
	readonly workspaceId: string;
	readonly selectedVersion: VersionRef | undefined;
	readonly canSaveDrafts: boolean;
}

export class ExactReviewSession {
	readonly #root: StoreRoot;
	readonly #drafts: ExactReviewDrafts | undefined;
	readonly #annotations: DocumentAnnotations | undefined;
	readonly #selection: ExactReviewSelection;
	readonly #authority: ExactReviewAuthority;
	#proof: ReviewPointProof;

	constructor(
		root: StoreRoot,
		selection: ExactReviewSelection,
		authority: ExactReviewAuthority,
		proof: ReviewPointProof,
		journals?: ReviewJournals,
	) {
		this.#root = root;
		if (selection.canSaveDrafts) {
			this.#drafts = new ExactReviewDrafts(root);
		}
		if (selection.selectedVersion !== undefined && sameReference(selection.selectedVersion, selection.key.ref)) {
			this.#annotations = new DocumentAnnotations(root, selection, journals);
		}
		this.#selection = selection;
		this.#authority = authority;
		this.#proof = proof;
	}

	get signal(): Readonly<AbortSignal> {
		return this.#authority.signal;
	}

	requireRecipient(): void {
		this.#authority.requireOrigin();
	}

	requireDelivery(access?: DraftRequestAuthority): void {
		access?.signal.throwIfAborted();
		this.requireRecipient();
		this.#proof.recheck();
		access?.requireCurrent();
	}

	async #refresh(signal: Readonly<AbortSignal>, access: DraftRequestAuthority | undefined): Promise<void> {
		access?.requireCurrent();
		this.requireRecipient();
		const proof = await this.#authority.observe(signal);
		const { file, point } = this.#selection.key;
		const saved: ReviewSavedPoint = { file, point };
		if (!isDeepStrictEqual(proof.point, saved)) {
			throw new ReviewConflictError("authority");
		}
		this.#proof = proof;
		this.requireDelivery(access);
	}

	#useVersion(use: (scope: LockScope) => Promise<void>, access?: DraftRequestAuthority): Promise<void> {
		return this.#withCurrentBinding(async (bindingScope) => {
			await new RetainedReferences(this.#root).run(bindingScope, async (_fence, fenceScope) => {
				this.requireDelivery(access);
				await checkedPublishedReference(this.#root, this.#selection.key.ref, fenceScope);
				await use(fenceScope);
			});
		}, access);
	}

	get canSend(): boolean {
		return this.#authority.feedback !== undefined;
	}

	get destination(): string | undefined {
		return this.#authority.feedback?.destination;
	}

	get canSaveDrafts(): boolean {
		return this.#selection.canSaveDrafts;
	}

	#selectedDrafts(): ExactReviewDrafts {
		if (this.#drafts === undefined) {
			throw new ReviewConflictError("authority");
		}
		return this.#drafts;
	}

	get viewerDraftSelection() {
		this.requireAnnotationSelection();
		const { key, generation, workspaceId } = this.#selection;
		return {
			owner: reviewDigest([exactReviewDraftScope(key), generation, workspaceId]),
			ref: key.ref,
			expectedBindingGeneration: generation,
		} as const;
	}

	async read(
		access?: DraftRequestAuthority,
		present?: (state: ExactReviewDraftState) => undefined,
	): Promise<ExactReviewDraftState> {
		const drafts = this.#selectedDrafts();
		const result: { state?: ExactReviewDraftState } = {};
		await this.#useVersion(async (scope) => {
			result.state = await drafts.read(
				this.#selection.key,
				{
					scope,
					requireAuthority: () => {
						this.requireDelivery(access);
					},
				},
				present,
			);
		}, access);
		this.requireDelivery(access);
		if (result.state === undefined) {
			throw new ReviewConflictError("authority");
		}
		return result.state;
	}

	async earlierDraft(
		access: DraftRequestAuthority,
		present: (state: Extract<ExactReviewDraftState, { status: "saved" }> | undefined) => undefined,
	): Promise<void> {
		this.requireAnnotationSelection();
		const drafts = this.#selectedDrafts();
		await this.#useVersion(async (scope) => {
			const { key } = this.#selection;
			const authority = {
				scope,
				requireAuthority: () => {
					this.requireDelivery(access);
				},
			};
			const current = await drafts.read(key, authority);
			const earlier =
				current.revision === 0 ? await drafts.findAncestor(key, this.#proof.ancestors, authority) : undefined;
			this.requireDelivery(access);
			present(earlier);
		}, access);
		this.requireDelivery(access);
	}

	async mutate(input: unknown, access?: DraftRequestAuthority): Promise<ReviewReceipt> {
		access?.requireCurrent();
		const request = exactReviewMutation(input);
		const drafts = this.#selectedDrafts();
		const { key, generation } = this.#selection;
		if (request.input.expectedBindingGeneration !== generation || !sameReference(request.input.ref, key.ref)) {
			throw new ReviewConflictError("authority");
		}
		const committed: { receipt?: ReviewReceipt } = {};
		try {
			await this.#useVersion(async (scope) => {
				await drafts.mutate(key, request, {
					scope,
					requireAuthority: () => {
						this.requireDelivery(access);
					},
					committed: (receipt) => {
						committed.receipt = receipt;
					},
				});
			}, access);
		} catch (error) {
			if (committed.receipt !== undefined) {
				return committed.receipt;
			}
			throw error;
		}
		if (committed.receipt === undefined) {
			throw new ReviewConflictError("authority");
		}
		return committed.receipt;
	}

	async documentAnnotations(
		input: unknown,
		access: DraftRequestAuthority,
		present?: (page: DocumentAnnotationPage) => undefined,
	): Promise<DocumentAnnotationPage> {
		const annotations = this.#selectedAnnotations();
		const signal = AbortSignal.any([this.signal, access.signal]);
		const page = await this.#root.run(
			(scope) => annotations.page(input, this.#annotationAuthority(scope, signal, access), present),
			signal,
		);
		this.requireDelivery(access);
		return page;
	}

	async earlierAnnotations(
		input: { readonly cursor?: string },
		access: DraftRequestAuthority,
		pinTargets: PinTargets,
		present: (page: EarlierAnnotations) => undefined,
	): Promise<EarlierAnnotations> {
		const annotations = this.#selectedAnnotations();
		const signal = AbortSignal.any([this.signal, access.signal]);
		const page = await this.#root.run(
			(scope) =>
				annotations.earlierAnnotations(input, this.#annotationAuthority(scope, signal, access), pinTargets, present),
			signal,
		);
		this.requireDelivery(access);
		return page;
	}

	async originalAnnotation(pin: EarlierAnnotation, access: DraftRequestAuthority): Promise<OriginalAnnotation> {
		const annotations = this.#selectedAnnotations();
		const signal = AbortSignal.any([this.signal, access.signal]);
		const original = await this.#root.run(
			(scope) => annotations.originalAnnotation(pin, this.#annotationAuthority(scope, signal, access)),
			signal,
		);
		this.requireDelivery(access);
		return original;
	}

	async confirmEarlierQuote(
		item: EarlierAnnotation,
		choice: unknown,
		access: DraftRequestAuthority,
		text: string,
	): Promise<EarlierAnnotation> {
		const annotations = this.#selectedAnnotations();
		const signal = AbortSignal.any([this.signal, access.signal]);
		const result = await this.#root.run(
			(scope) => annotations.confirmEarlierQuote(item, choice, this.#annotationAuthority(scope, signal, access), text),
			signal,
		);
		this.requireDelivery(access);
		return result;
	}

	async confirmEarlierPin(
		pin: EarlierAnnotation,
		choice: unknown,
		access: DraftRequestAuthority,
		pinTargets: PinTargets,
	): Promise<EarlierAnnotation> {
		const annotations = this.#selectedAnnotations();
		const signal = AbortSignal.any([this.signal, access.signal]);
		const result = await this.#root.run(
			(scope) =>
				annotations.confirmEarlierPin(pin, choice, this.#annotationAuthority(scope, signal, access), pinTargets),
			signal,
		);
		this.requireDelivery(access);
		return result;
	}

	replayDocument(input: unknown, access: DraftRequestAuthority): Promise<ReviewReceipt | undefined> {
		return this.#replayDocument(access, (annotations, authority) => annotations.replay(input, authority));
	}

	replayDocumentRevision(input: unknown, access: DraftRequestAuthority): Promise<ReviewReceipt | undefined> {
		return this.#replayDocument(access, (annotations, authority) => annotations.replayRevision(input, authority));
	}

	async #replayDocument(
		access: DraftRequestAuthority,
		replay: (
			annotations: DocumentAnnotations,
			authority: AnnotationBindingAuthority,
		) => Promise<ReviewReceipt | undefined>,
	): Promise<ReviewReceipt | undefined> {
		const annotations = this.#selectedAnnotations();
		const signal = AbortSignal.any([this.signal, access.signal]);
		const receipt = await this.#root.run(
			(scope) => replay(annotations, this.#annotationAuthority(scope, signal, access)),
			signal,
		);
		this.requireDelivery(access);
		return receipt;
	}

	submitDocument(input: unknown, access: DraftRequestAuthority): Promise<ReviewReceipt> {
		return this.#writeDocument(access, (annotations, authority) => annotations.submit(input, authority));
	}

	reviseDocument(input: unknown, access: DraftRequestAuthority): Promise<ReviewReceipt> {
		return this.#writeDocument(access, (annotations, authority) => annotations.revise(input, authority));
	}

	async answer(operation: OperationKey, input: Pick<ReplyReceipt, "batchId" | "annotationId" | "text">) {
		const delivery = this.#authority.feedback;
		if (!delivery) {
			throw new ReviewConflictError("authority");
		}
		const annotations = this.#selectedAnnotations();
		const access = { signal: this.signal, requireCurrent: this.#authority.requireOrigin };
		const preview: { subject?: { readonly version: number; readonly text: string } } = {};
		const receipt = await this.#root.run(
			(scope) =>
				annotations.answer(operation, input, this.#annotationAuthority(scope, this.signal, access), (record, title) => {
					const evidence = feedbackProof(this.#proof, record, delivery, feedbackTarget(record, title));
					const target = record.annotations.find(({ annotation }) => annotation.id === input.annotationId);
					if (target === undefined || evidence.kind !== "confirmed" || evidence.entryId !== record.entryId) {
						throw new ReviewConflictError("authority");
					}
					preview.subject = { version: record.selection.ref.version, text: target.annotation.userComment };
				}),
			this.signal,
		);
		return { ...receipt, ...preview };
	}

	async replies(
		source: AnnotationId | EarlierAnnotation,
		before: ReplyId | undefined,
		limit: number,
		access: DraftRequestAuthority,
		present: (page: ReplyPage) => undefined,
	): Promise<ReplyPage> {
		const annotations = this.#selectedAnnotations();
		const signal = AbortSignal.any([this.signal, access.signal]);
		const page = await this.#root.run(
			(scope) => annotations.replies(source, before, limit, this.#annotationAuthority(scope, signal, access), present),
			signal,
		);
		this.requireDelivery(access);
		return page;
	}

	async feedback(input: unknown, access: DraftRequestAuthority): Promise<FeedbackResult> {
		const delivery = this.#authority.feedback;
		if (!delivery) {
			throw new ReviewConflictError("authority");
		}
		const annotations = this.#selectedAnnotations();
		const signal = AbortSignal.any([this.signal, access.signal]);

		const result = await this.#root.run(
			(scope) =>
				annotations.feedback(
					input,
					this.#annotationAuthority(scope, signal, access),
					async (record, action, title): Promise<FeedbackObservation> => {
						const coverage = action === "check-send" ? "receipt" : "branch";
						const target = feedbackTarget(record, title);
						const proof = await this.#authority.observe(signal, action === "check-send" ? record.selection : undefined);
						signal.throwIfAborted();
						const evidence = feedbackProof(proof, record, delivery, target, coverage);
						if (evidence.kind === "confirmed") {
							return {
								...evidence,
								recheck: () => {
									signal.throwIfAborted();
									const checked = feedbackProof(proof, record, delivery, target, coverage);
									if (checked.kind !== "confirmed" || checked.entryId !== evidence.entryId) {
										throw new ReviewConflictError("authority");
									}
								},
							};
						}
						const recheck = () => {
							signal.throwIfAborted();
							if (feedbackProof(proof, record, delivery, target, coverage).kind !== evidence.kind) {
								throw new ReviewConflictError("authority");
							}
						};
						if (evidence.kind === "moved" || action === "check-send") {
							return { kind: "moved", recheck };
						}
						return {
							kind: "absent",
							recheck,
							send: (validate) => {
								delivery.send(target, () => {
									validate();
									recheck();
								});
							},
						};
					},
				),
			signal,
		);
		if (result.status !== "ready") {
			return result;
		}
		const reply = this.#authority.replies?.request(result.sessionId, result.entryId, () => {
			access.requireCurrent();
			result.recheck();
		});
		return { status: "sent", reply: reply ?? "not-started" };
	}

	async #writeDocument(
		access: DraftRequestAuthority,
		write: (annotations: DocumentAnnotations, authority: AnnotationBindingAuthority) => Promise<ReviewReceipt>,
	): Promise<ReviewReceipt> {
		const annotations = this.#selectedAnnotations();
		const result: { receipt?: ReviewReceipt } = {};
		const signal = AbortSignal.any([this.signal, access.signal]);
		try {
			await this.#root.run(async (scope) => {
				result.receipt = await write(annotations, this.#annotationAuthority(scope, signal, access));
			}, signal);
		} catch (error) {
			if (result.receipt !== undefined) {
				return result.receipt;
			}
			throw error;
		}
		if (result.receipt === undefined) {
			throw new ReviewConflictError("authority");
		}
		return result.receipt;
	}

	#annotationAuthority(
		scope: LockScope,
		signal: Readonly<AbortSignal>,
		access: DraftRequestAuthority,
	): AnnotationBindingAuthority {
		return {
			scope,
			requireCurrent: () => {
				this.requireDelivery(access);
			},
			useBinding: (use) => this.#useCurrentBinding(scope, signal, use, access),
		};
	}

	requireAnnotationSelection(): void {
		this.#selectedAnnotations();
	}

	/** Start the viewer prompt synchronously under the binding fence, without opening a journal. */
	async admitAnnotationReview(admit: () => void): Promise<void> {
		this.requireAnnotationSelection();
		await this.#withCurrentBinding(() => Promise.try(admit));
		this.requireDelivery();
	}

	withAnnotationPairingBinding(effect: () => undefined, access: DraftRequestAuthority): Promise<void> {
		this.requireAnnotationSelection();
		return this.#withCurrentBinding(() => Promise.try(effect), access);
	}

	#selectedAnnotations(): DocumentAnnotations {
		if (this.#annotations === undefined) {
			throw new ReviewConflictError("authority");
		}
		return this.#annotations;
	}

	present(use: () => undefined, access: DraftRequestAuthority): Promise<void> {
		return this.#useVersion(
			() =>
				Promise.try(() => {
					this.requireDelivery(access);
					use();
				}),
			access,
		);
	}

	#withCurrentBinding(use: (scope: LockScope) => Promise<void>, access?: DraftRequestAuthority): Promise<void> {
		const signal = access === undefined ? this.signal : AbortSignal.any([this.signal, access.signal]);
		return this.#root.run((scope) => this.#useCurrentBinding(scope, signal, use, access), signal);
	}

	async #useCurrentBinding(
		scope: LockScope,
		signal: Readonly<AbortSignal>,
		use: (scope: LockScope) => Promise<void>,
		access: DraftRequestAuthority | undefined,
	): Promise<void> {
		await this.#refresh(signal, access);
		await this.#authority.useBinding(scope, (bindingScope) => {
			this.requireDelivery(access);
			return use(bindingScope);
		});
	}
}
