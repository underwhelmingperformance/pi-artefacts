import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ownPublication, PublicationConflictError } from "../../src/domain/publication.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { observeAttachments } from "./attachment-evidence.ts";
import { draftCopyGate, draftCopySource } from "./draft-copy-fixtures.ts";
import { observePublications } from "./publication-evidence.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function observedLocks(
	root: StoreRoot,
	observing: Readonly<{ active: boolean }>,
	notify: () => void,
): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: (path, options) => {
			if (observing.active && path === join(root.paths.locks, "operations.lock")) {
				notify();
			}
			return root.locks.acquire(path, options);
		},
	};
}

describe("publication namespace lock order", () => {
	it("lets draft COPY finish reserving a key before a competing publication can lock it", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const submission = publicationInput();
			const { operation } = ownPublication(submission, root.identity.storageId, root.modelLimits);
			const copy = {
				...input,
				operationId: submission.operationId,
				origin: {
					sessionId: operation.sessionId,
					consumerId: operation.consumerId,
					anchorEntryId: input.origin.anchorEntryId,
				},
			};
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const waiting = Promise.withResolvers<void>();
			const observer = await StoreRoot.open(root.path, {
				locks: observedLocks(root, { active: true }, waiting.resolve),
			});
			observeAttachments(root, {
				beforeReserve: async () => {
					entered.resolve();
					await release.promise;
				},
			});
			const copying = root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(copy, scope));
			const cancel = new AbortController();
			try {
				await Promise.race([entered.promise, copying]);
				const publishing = observer.run(
					(scope) => new Publications(observer, new PublicationProtocol()).publish(submission, scope),
					cancel.signal,
				);
				void Promise.allSettled([publishing]);
				await Promise.race([waiting.promise, publishing]);
				await expect(root.locks.probe(root.operationPaths(operation).lock)).resolves.toBe("free");
				release.resolve();
				await copying;
				await expect(publishing).rejects.toStrictEqual(new PublicationConflictError("operation"));
			} finally {
				cancel.abort();
				release.resolve();
				await Promise.allSettled([copying]);
				await observer.close();
			}
		});
	});

	it("commits before a concurrent namespace reservation checks the head", async () => {
		await withReferenceStore(async (root) => {
			const staged = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const namespace = Promise.withResolvers<void>();
			const observing = { active: false };
			const admitted = await StoreRoot.open(root.path, { locks: observedLocks(root, observing, namespace.resolve) });
			try {
				observePublications(admitted, {
					beforeCommit: async () => {
						staged.resolve();
						await release.promise;
					},
				});
				const first = admitted.run((scope) =>
					new Publications(admitted, new PublicationProtocol()).publish(publicationInput(), scope),
				);
				await Promise.race([staged.promise, first]);
				observing.active = true;
				const second = admitted.run((scope) =>
					new Publications(admitted, new PublicationProtocol()).publish(publicationInput(), scope),
				);
				await Promise.race([namespace.promise, second]);
				release.resolve();
				const result = await first;
				await expect(second).rejects.toStrictEqual(new PublicationConflictError("head"));
				expect(result.version.ref.version).toBe(1);
			} finally {
				release.resolve();
				await admitted.close();
			}
		});
	});
});
