import { describe, expect, it } from "vitest";

import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { draftCopyGate, draftCopyRecord, draftCopySource } from "./draft-copy-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function ownerDrainFailure(root: StoreRoot, failure: Readonly<Error>) {
	const observed = { injected: false, acquired: 0, closed: 0 };
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const native = await root.locks.acquire(path, options);
			observed.acquired += 1;
			return {
				...(native.ownedFileIdentity ? { ownedFileIdentity: native.ownedFileIdentity } : {}),
				run: (use, signal) =>
					native.run(async (scope) => {
						const result = await use(scope);
						if (path.includes("/binding-") && !observed.injected) {
							observed.injected = true;
							void Promise.allSettled([
								scope.track(() => {
									throw errorCause(failure);
								}),
							]);
						}
						return result;
					}, signal),
				close: async () => {
					await native.close();
					observed.closed += 1;
				},
			};
		},
	};
	return { locks, observed };
}

describe("unpublished COPY owner-tracked drainage", () => {
	it("returns retained committed A after the real binding scope drains a rejected tracked child", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const fault = ownerDrainFailure(root, new Error("Tracked child failed after the core committed"));
			const reopened = await StoreRoot.open(root.path, { locks: fault.locks });
			const gate = draftCopyGate();
			try {
				const outcomes = await Promise.allSettled([
					reopened.run((scope) => new CopyAttachments(reopened, gate).attachDraft(input, scope)),
				]);
				const record = await draftCopyRecord(root, input);
				await reopened.close();
				expect({
					state: record.state,
					consumed: gate.consumed,
					injected: fault.observed.injected,
					allClosed: fault.observed.acquired === fault.observed.closed,
				}).toStrictEqual({
					state: "committed",
					consumed: [{ origin: input.origin, result: record.result }],
					injected: true,
					allClosed: true,
				});
				expect(outcomes).toStrictEqual([{ status: "fulfilled", value: record.result }]);
			} finally {
				await reopened.close();
			}
		});
	});
});
