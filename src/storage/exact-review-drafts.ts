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
	ReviewAncestryPoint,
} from "../domain/exact-review-draft.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import type { ReviewReceipt } from "../domain/review-journal.ts";
import type { LockScope } from "./kernel-lock.ts";
import { withReviewLock } from "./review-journals.ts";
import { REVIEW_DRAFT_SCOPE_BATCH } from "./sqlite-reviews.ts";
import type { StoreRoot } from "./store-root.ts";

interface DraftAccess {
	readonly scope: LockScope;
	readonly requireAuthority: () => void;
}

interface DraftMutationAccess extends DraftAccess {
	readonly committed: (receipt: ReviewReceipt) => void;
}

function prepare(scope: string, mutation: ExactReviewDraftMutation): ExactReviewDraftRecord {
	const { operationId, expectedRevision, expectedBindingGeneration } = mutation.input;
	const revision = expectedRevision + 1;
	const state: ExactReviewDraftState =
		mutation.action === "save"
			? {
					status: "saved",
					revision,
					userComment: mutation.input.userComment,
					target: mutation.target ?? { kind: "document" },
				}
			: { status: "empty", revision };
	const next = { schemaVersion: 1 as const, scope, operationId, generation: expectedBindingGeneration, state };
	return decodeExactReviewDraft({ ...next, digest: exactReviewMutationDigest(next) }, scope);
}

export class ExactReviewDrafts {
	readonly #root: StoreRoot;

	constructor(root: StoreRoot) {
		this.#root = root;
	}

	read(
		key: ExactReviewDraftKey,
		access: DraftAccess,
		present?: (state: ExactReviewDraftState) => undefined,
	): Promise<ExactReviewDraftState> {
		const id = exactReviewDraftScope(key);
		return this.#withLock(id, access.scope, async (scope) => {
			const state = (await this.#root.publications(scope).exactReviewDraft(id)) ?? { status: "empty", revision: 0 };
			scope.signal?.throwIfAborted();
			access.requireAuthority();
			present?.(state);
			return state;
		});
	}

	async findAncestor(
		key: ExactReviewDraftKey,
		ancestors: Iterable<ReviewAncestryPoint>,
		access: DraftAccess,
	): Promise<Extract<ExactReviewDraftState, { status: "saved" }> | undefined> {
		let nearest: string | undefined = undefined;
		for await (const match of this.#ancestorScopes(key, ancestors, access.scope)) {
			nearest = match ?? nearest;
		}
		const state =
			nearest === undefined ? undefined : await this.#root.publications(access.scope).exactReviewDraft(nearest);
		access.scope.signal?.throwIfAborted();
		access.requireAuthority();
		return state?.status === "saved" ? state : undefined;
	}

	async *#ancestorScopes(key: ExactReviewDraftKey, ancestors: Iterable<ReviewAncestryPoint>, scope: LockScope) {
		const database = this.#root.publications(scope);
		let batch: string[] = [];
		for (const { leafId, ancestryDigest } of ancestors) {
			scope.signal?.throwIfAborted();
			const point = { sessionId: key.point.sessionId, leafId, ancestryDigest };
			batch.push(exactReviewDraftScope({ ...key, point }));
			if (batch.length === REVIEW_DRAFT_SCOPE_BATCH) {
				yield database.lastReviewDraftScope(batch);
				batch = [];
			}
		}
		if (batch.length > 0) {
			yield database.lastReviewDraftScope(batch);
		}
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
		return this.#withLock(id, access.scope, async (scope) => {
			const receipt = await this.#root
				.publications(scope)
				.replaceExactReviewDraft(replacement, access.requireAuthority);
			access.committed(receipt);
			return receipt;
		});
	}

	#withLock<Value>(id: string, scope: LockScope, use: (locked: LockScope) => Promise<Value>): Promise<Value> {
		return withReviewLock(this.#root, join(this.#root.paths.locks, `review-${id}.lock`), scope, use);
	}
}
