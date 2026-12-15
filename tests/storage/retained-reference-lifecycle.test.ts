import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { errorCause, LeaseClosedError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import type { ReferenceFence } from "../../src/storage/retained-references.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import type { StoreRoot as Root } from "../../src/storage/store-root.ts";
import { observePublications } from "./publication-evidence.ts";
import {
	allocateReference,
	pendingReference,
	referenceOperation,
	withReferenceStore,
} from "./retained-reference-fixtures.ts";

async function prepare(root: Root) {
	const operation = referenceOperation(root);
	await root.run((scope) => allocateReference(root, operation, scope));
	return pendingReference(operation);
}

function retentionGate(root: Root) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	observePublications(root, {
		beforeRetain: () => {
			entered.resolve();
			return release.promise;
		},
	});
	return { entered: entered.promise, release: release.resolve };
}

function releaseFailureProvider(failure: Readonly<Error>): KernelLockProvider {
	const locks = new KernelLocks();
	return {
		probe: (path) => locks.probe(path),
		acquire: async (path, options) => {
			const lock = await locks.acquire(path, options);
			return {
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					if (path.endsWith("/references.lock")) {
						throw errorCause(failure);
					}
				},
			};
		},
	};
}

function aggregate(error: unknown): AggregateError {
	if (!(error instanceof AggregateError)) {
		throw new Error("Expected aggregate failure", { cause: error });
	}
	return error;
}

async function captureFailure(pending: Promise<unknown>): Promise<Error> {
	const [result] = await Promise.allSettled([pending]);
	if (result.status !== "rejected" || !(result.reason instanceof Error)) {
		throw new Error("Expected typed rejection");
	}
	return result.reason;
}

describe("retained reference scope and commit lifetime", () => {
	it("drains a detached retention request before releasing the fence and lifetime lease", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const gate = retentionGate(root);
			const ledger = new RetainedReferences(root);
			const captured = Promise.withResolvers<ReferenceFence>();
			const pending = root.run((admission) =>
				ledger.run(admission, (fence) => {
					captured.resolve(fence);
					void fence.retainPendingPublication(request);
					return Promise.resolve("early");
				}),
			);
			await gate.entered;
			const escaped = await captured.promise;
			await expect(escaped.inspect()).rejects.toStrictEqual(new LeaseClosedError());
			const closing = root.close();
			expect({
				fence: await new KernelLocks().probe(join(root.paths.locks, "references.lock")),
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({ fence: "held", lease: "held" });
			gate.release();
			await expect(pending).resolves.toBe("early");
			await closing;
			expect({
				fence: await new KernelLocks().probe(join(root.paths.locks, "references.lock")),
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({ fence: "free", lease: "free" });
		});
	});

	it("retains native exclusion through late I/O registered before callback settlement", async () => {
		await withReferenceStore(async (root) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const path = join(root.paths.temporary, "tracked");
			const pending = root.run((admission) =>
				new RetainedReferences(root).run(admission, (_fence, scope) => {
					void scope.track(async () => {
						entered.resolve();
						await release.promise;
						await writeFile(path, "late", { mode: 0o600 });
					});
					return Promise.resolve();
				}),
			);
			await entered.promise;
			await expect(new KernelLocks().probe(join(root.paths.locks, "references.lock"))).resolves.toBe("held");
			release.resolve();
			await pending;
			await expect(readFile(path, "utf8")).resolves.toBe("late");
		});
	});

	it("leaves no reference if cancelled before commit", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const controller = new AbortController();
			const cancelled = new Error("Cancelled before retention");
			const restore = observePublications(root, {
				beforeRetain: () => {
					controller.abort(cancelled);
				},
			});
			const ledger = new RetainedReferences(root);
			await expect(
				root.run(
					(admission) => ledger.run(admission, (fence) => fence.retainPendingPublication(request)),
					controller.signal,
				),
			).rejects.toBe(cancelled);
			restore();
			await expect(root.run((scope) => root.publications(scope).references(0, 1))).resolves.toStrictEqual({
				revision: 0,
				records: [],
			});
			const receipt = await root.run((admission) =>
				new RetainedReferences(root).run(admission, (fence) => fence.retainPendingPublication(request)),
			);
			expect(receipt.revision).toBe(1);
		});
	});

	it("returns and replays the receipt if cancellation follows the commit", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const controller = new AbortController();
			observePublications(root, {
				afterRetain: () => {
					controller.abort(new Error("Cancelled after retention"));
				},
			});
			const ledger = new RetainedReferences(root);
			const receipt = await root.run(
				(admission) => ledger.run(admission, (fence) => fence.retainPendingPublication(request)),
				controller.signal,
			);
			expect({ aborted: controller.signal.aborted, revision: receipt.revision }).toStrictEqual({
				aborted: true,
				revision: 1,
			});
			await root.close();
			const restarted = await StoreRoot.open(root.path);
			try {
				await expect(
					restarted.run((admission) =>
						new RetainedReferences(restarted).run(admission, (fence) => fence.retainPendingPublication(request)),
					),
				).resolves.toStrictEqual(receipt);
			} finally {
				await restarted.close();
			}
		});
	});

	it("returns detached receipts and inspection pages", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const ledger = new RetainedReferences(root);
			const receipt = await root.run((scope) => ledger.run(scope, (fence) => fence.retainPendingPublication(request)));
			const expected = structuredClone(receipt);
			Object.assign(receipt.record.target.ref, { version: 99 });
			const inspected = await root.run((scope) => ledger.run(scope, (fence) => fence.inspect()));
			Object.assign(inspected.records, { length: 0 });
			await expect(
				root.run((scope) => ledger.run(scope, (fence) => fence.retainPendingPublication(request))),
			).resolves.toStrictEqual(expected);
		});
	});

	it("rejects overlapping retention requests", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const gate = retentionGate(root);
			const ledger = new RetainedReferences(root);
			await expect(
				root.run((scope) =>
					ledger.run(scope, async (fence) => {
						const first = fence.retainPendingPublication(request);
						await gate.entered;
						const second = fence.retainPendingPublication({ ...request, id: "overlapping" });
						gate.release();
						await Promise.allSettled([first, second]);
					}),
				),
			).rejects.toStrictEqual(new InputValidationError("Reference fence methods must be awaited sequentially"));
			const inspected = await root.run((scope) => ledger.run(scope, (fence) => fence.inspect()));
			expect({ revision: inspected.revision, ids: inspected.records.map((record) => record.id) }).toStrictEqual({
				revision: 1,
				ids: [request.id],
			});
		});
	});

	it("preserves callback, detached-work and native release error instances in order", async () => {
		await withReferenceStore(async (base) => {
			const primary = new Error("Callback failure");
			const secondary = new Error("Tracked failure");
			const release = new Error("Release failure");
			const root = await StoreRoot.open(base.path, { locks: releaseFailureProvider(release) });
			try {
				const failure = await captureFailure(
					root.run((admission) =>
						new RetainedReferences(root).run(admission, (_fence, scope) => {
							void scope.track(() => Promise.reject(secondary));
							return Promise.reject(primary);
						}),
					),
				);
				const outer = aggregate(failure);
				const inner = aggregate(outer.errors[0]);
				expect({ outer: outer.errors, inner: inner.errors }).toStrictEqual({
					outer: [inner, release],
					inner: [primary, secondary],
				});
				expect(inner.errors[0]).toBe(primary);
				expect(inner.errors[1]).toBe(secondary);
				expect(outer.errors[1]).toBe(release);
				expect(outer.cause).toBe(inner);
			} finally {
				await root.close();
			}
		});
	});
});
