import type { ReadonlyDeep } from "type-fest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, VersionRef } from "../../src/api/types.ts";
import type { ReviewReceipt } from "../../src/domain/review-journal.ts";
import { ReviewService } from "../../src/service/review-service.ts";
import type { TrustedReviewAdmission } from "../../src/service/review-service.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "../storage/retained-reference-fixtures.ts";

class RecursiveReviewLockError extends Error {
	override readonly name = "RecursiveReviewLockError";
	constructor(path: string) {
		super(`Review operation reacquired held lock: ${path}`);
	}
}

/** Fail at recursive acquisition, not after the real provider's timeout; all admitted locks remain kernel-backed. */
export async function withNonRecursiveReviewStore(use: (root: StoreRoot) => Promise<void>): Promise<void> {
	await withReferenceStore(async (initial) => {
		await initial.close();
		const kernel = new KernelLocks();
		const held = new Set<string>();
		const locks: KernelLockProvider = {
			probe: (path) => kernel.probe(path),
			acquire: async (path, options) => {
				if (held.has(path)) {
					throw new RecursiveReviewLockError(path);
				}
				const lock = await kernel.acquire(path, options);
				held.add(path);
				const { ownedFileIdentity } = lock;
				return {
					...(ownedFileIdentity ? { ownedFileIdentity: () => ownedFileIdentity.call(lock) } : {}),
					run: (operation, signal) => lock.run(operation, signal),
					close: async () => {
						try {
							await lock.close();
						} finally {
							held.delete(path);
						}
					},
				};
			},
		};
		const root = await StoreRoot.open(initial.path, { locks });
		try {
			await use(root);
		} finally {
			await root.close();
		}
	});
}

export function reviewReleaseFailureLocks(ownerLock: string): KernelLockProvider {
	const kernel = new KernelLocks();
	return {
		probe: (path) => kernel.probe(path),
		acquire: async (path, options) => {
			const lock = await kernel.acquire(path, options);
			const { ownedFileIdentity } = lock;
			return {
				...(ownedFileIdentity ? { ownedFileIdentity: () => ownedFileIdentity.call(lock) } : {}),
				run: (operation, signal) => lock.run(operation, signal),
				close: async () => {
					await lock.close();
					if (path === ownerLock) {
						throw new Error("release failed after actual close");
					}
				},
			};
		},
	};
}

export async function reviewFixture(root: StoreRoot) {
	const { version } = await seedReferenceVersion(root);
	let current: BindingSnapshot | undefined = { ...binding, selectedVersion: version.ref };
	const owner = { sessionId: "session", workspaceId: "workspace", branchId: "concrete-leaf", bindingId: binding.id };
	const admission: TrustedReviewAdmission = {
		owner,
		eligible: () => true,
		validate: () => current,
		authoriseSubmit: () => true,
	};
	const service = new ReviewService(root);
	const save = {
		operationId: newOperationId(),
		expectedRevision: 0,
		ref: version.ref,
		expectedBindingGeneration: binding.generation,
		userComment: "Private whole-document comment 🦊",
	};
	const draft = { ref: version.ref, bindingGeneration: binding.generation, userComment: save.userComment };
	return {
		service,
		admission,
		save,
		draft,
		version,
		navigate: (value?: BindingSnapshot) => {
			current = value;
		},
	};
}

export type ReviewFixture = Awaited<ReturnType<typeof reviewFixture>>;

export async function submitFixture(fixture: ReadonlyDeep<ReviewFixture>): Promise<ReviewReceipt> {
	await fixture.service.saveDraft(fixture.save, fixture.admission);
	return fixture.service.submit({ operationId: newOperationId(), expectedRevision: 1 }, fixture.admission);
}

export function expectedReview(
	fixture: ReadonlyDeep<ReviewFixture>,
	receipt: ReviewReceipt,
	ref: VersionRef,
	selected = false,
) {
	return {
		items: [
			{
				kind: "annotation",
				value: {
					id: receipt.annotationId,
					ref: fixture.version.ref,
					kind: "document",
					userComment: fixture.save.userComment,
					submittedFrom: "trusted-shell",
				},
				resolution: {
					annotationId: receipt.annotationId,
					resolvedAgainst: ref,
					...(selected ? { bindingGeneration: binding.generation } : {}),
					status: "not-applicable",
				},
			},
		],
	};
}
