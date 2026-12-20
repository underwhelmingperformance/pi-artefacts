import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { LockScope } from "../../src/storage/kernel-lock.ts";
import type { ReviewJournalOptions, ReviewQueries } from "../../src/storage/review-journals.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";

export function reviewQueries(
	root: StoreRoot,
	observe: (queries: ReviewQueries, scope: LockScope) => Partial<ReviewQueries>,
): ReviewJournalOptions {
	return {
		queries: (scope) => {
			const store = root.publications(scope);
			const queries: ReviewQueries = {
				reviewHead: (...args) => store.reviewHead(...args),
				reviewOperation: (...args) => store.reviewOperation(...args),
				reviewSubmissions: (...args) => store.reviewSubmissions(...args),
				pinPlacements: (...args) => store.pinPlacements(...args),
				savePinPlacement: (...args) => store.savePinPlacement(...args),
				reviewDraft: (...args) => store.reviewDraft(...args),
				appendReview: (...args) => store.appendReview(...args),
			};
			return { ...queries, ...observe(queries, scope) };
		},
	};
}

export function reviewRecords(root: StoreRoot) {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"), { readOnly: true });
	return {
		commits: database.prepare("SELECT id, record, draft FROM review_commit ORDER BY scope, revision").all(),
		drafts: database.prepare("SELECT scope, record FROM exact_review_draft ORDER BY scope").all(),
	};
}
