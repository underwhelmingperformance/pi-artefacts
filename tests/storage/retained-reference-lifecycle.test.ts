import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { errorCause, LeaseClosedError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import type { ReferenceFence } from "../../src/storage/retained-references.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import type { StoreRoot as Root } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { allocation } from "../domain/storage-model-fixtures.ts";
import { pendingReference, referenceOperation, withReferenceStore } from "./retained-reference-fixtures.ts";

async function prepare(root: Root) {
	const operation = referenceOperation(root);
	await root.run((scope) => new VersionAllocations(root).allocate(allocation.ref.artefactId, operation, scope));
	return pendingReference(operation);
}

function renameGate() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		rename: async (source, destination) => {
			entered.resolve();
			await release.promise;
			await nodeAtomicFileIo.rename(source, destination);
		},
	};
	return {
		io,
		entered: entered.promise,
		release: () => {
			release.resolve();
		},
	};
}

function cancellingIo(controller: Readonly<Pick<AbortController, "abort">>, phase: "before" | "after"): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				close: async () => {
					await handle.close();
					if (phase === "before") {
						controller.abort(new Error("Before rename"));
					}
				},
			};
		},
		rename: async (source, destination) => {
			await nodeAtomicFileIo.rename(source, destination);
			if (phase === "after") {
				controller.abort(new Error("After rename"));
			}
		},
	};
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
	it("drains a detached snapshot replacement before releasing the fence and lifetime lease", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const gate = renameGate();
			const ledger = new RetainedReferences(root, undefined, gate.io);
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

	it("keeps pre-rename cancellation uncommitted and removes only its own sibling temp", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const controller = new AbortController();
			const ledger = new RetainedReferences(root, undefined, cancellingIo(controller, "before"));
			await expect(
				root.run(
					(admission) => ledger.run(admission, (fence) => fence.retainPendingPublication(request)),
					controller.signal,
				),
			).rejects.toStrictEqual(
				new AtomicFileError("cancelled", join(root.paths.references, "ledger.json"), {
					cause: new Error("Before rename"),
				}),
			);
			await expect(readdir(root.paths.references)).resolves.toStrictEqual([]);
			const receipt = await root.run((admission) =>
				new RetainedReferences(root).run(admission, (fence) => fence.retainPendingPublication(request)),
			);
			expect(receipt.revision).toBe(1);
		});
	});

	it("returns the committed receipt after post-rename cancellation and replays it after restart", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const controller = new AbortController();
			const ledger = new RetainedReferences(root, undefined, cancellingIo(controller, "after"));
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

	it("returns detached receipts and checked snapshots rather than mutable store state", async () => {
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

	it("rejects overlapping scoped methods rather than racing snapshot reservations", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const gate = renameGate();
			const ledger = new RetainedReferences(root, undefined, gate.io);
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

	it("preserves write, close and cleanup failures as actual ordered causes", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const write = new Error("Write failure");
			const close = new Error("Close failure");
			const cleanup = new Error("Cleanup failure");
			const io: AtomicFileIo = {
				...nodeAtomicFileIo,
				open: async (path, flags, mode) => {
					const handle = await nodeAtomicFileIo.open(path, flags, mode);
					return {
						...handle,
						write: () => Promise.reject(write),
						close: async () => {
							await handle.close();
							throw close;
						},
					};
				},
				unlink: () => Promise.reject(cleanup),
			};
			const failure = await captureFailure(
				root.run((scope) =>
					new RetainedReferences(root, undefined, io).run(scope, (fence) => fence.retainPendingPublication(request)),
				),
			);
			const causes = aggregate(failure.cause);
			const first: unknown = causes.errors[0];
			expect(causes.errors).toStrictEqual([
				new AtomicFileError("io", join(root.paths.references, "ledger.json"), { cause: write }),
				close,
				cleanup,
			]);
			expect(Object.getOwnPropertyDescriptor(first, "cause")?.value).toBe(write);
			expect(causes.errors[1]).toBe(close);
			expect(causes.errors[2]).toBe(cleanup);
			await expect(readdir(root.paths.references)).resolves.toHaveLength(1);
		});
	});
});
