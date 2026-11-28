import { isDeepStrictEqual } from "node:util";

import type { Generation } from "../api/types.ts";
import { exactReviewMutation } from "../domain/exact-review-draft.ts";
import type {
	DraftRequestAuthority,
	ExactReviewDraftKey,
	ExactReviewDraftState,
	ReviewSavedPoint,
} from "../domain/exact-review-draft.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import type { ReviewReceipt } from "../domain/review-journal.ts";
import { ExactReviewDrafts } from "../storage/exact-review-drafts.ts";
import type { ExactReviewDraftWriteIo } from "../storage/exact-review-drafts.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { checkedSelectedPublishedReference } from "../storage/retained-reference-metadata.ts";
import { RetainedReferences } from "../storage/retained-references.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import type { ReviewPointProof } from "./review-saved-points.ts";

interface ExactReviewAuthority {
	readonly signal: Readonly<AbortSignal>;
	readonly requireOrigin: () => void;
	readonly observe: (signal: Readonly<AbortSignal>) => Promise<ReviewPointProof>;
	readonly useBinding: (scope: LockScope, use: (scope: LockScope) => Promise<void>) => Promise<void>;
}

interface ExactReviewSelection {
	readonly key: ExactReviewDraftKey;
	readonly generation: Generation;
}

export class ExactReviewSession {
	readonly #root: StoreRoot;
	readonly #drafts: ExactReviewDrafts;
	readonly #selection: ExactReviewSelection;
	readonly #authority: ExactReviewAuthority;
	#proof: ReviewPointProof;

	constructor(
		root: StoreRoot,
		selection: ExactReviewSelection,
		authority: ExactReviewAuthority,
		proof: ReviewPointProof,
		io?: ExactReviewDraftWriteIo,
	) {
		this.#root = root;
		this.#drafts = new ExactReviewDrafts(root, io);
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
				await checkedSelectedPublishedReference(this.#root, this.#selection.key.ref, fenceScope);
				await use(fenceScope);
			});
		}, access);
	}

	async read(
		access?: DraftRequestAuthority,
		present?: (state: ExactReviewDraftState) => undefined,
	): Promise<ExactReviewDraftState> {
		const result: { state?: ExactReviewDraftState } = {};
		await this.#useVersion(async (scope) => {
			result.state = await this.#drafts.read(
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

	async mutate(input: unknown, access?: DraftRequestAuthority): Promise<ReviewReceipt> {
		access?.requireCurrent();
		const request = exactReviewMutation(input);
		const { key, generation } = this.#selection;
		if (request.input.expectedBindingGeneration !== generation || !sameReference(request.input.ref, key.ref)) {
			throw new ReviewConflictError("authority");
		}
		const committed: { receipt?: ReviewReceipt } = {};
		try {
			await this.#useVersion(async (scope) => {
				await this.#drafts.mutate(key, request, {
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
		return this.#root.run(async (scope) => {
			await this.#refresh(signal, access);
			await this.#authority.useBinding(scope, (bindingScope) => {
				this.requireDelivery(access);
				return use(bindingScope);
			});
		}, signal);
	}
}
