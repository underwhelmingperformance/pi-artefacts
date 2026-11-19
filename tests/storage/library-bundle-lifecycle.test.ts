import { constants } from "node:fs";
import { open, readFile, readdir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { errorCause, LockCancelledError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import {
	BundlePreparationLimitError,
	DEFAULT_LIBRARY_BUNDLE_LIMITS,
	LibraryBundleEvidenceError,
	LibraryBundles,
	libraryBundleInfo,
} from "../../src/storage/library-bundles.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import type { TreeReadIo } from "../../src/storage/sealed-tree.ts";
import { bundleInput, bundleInventory, bundleWriteIo, textFile, withBundleStore } from "./library-bundle-fixtures.ts";

function gatedIo() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const handles: FileHandle[] = [];
	const io = bundleWriteIo(async (path, handle) => {
		handles.push(handle);
		if (basename(path) === "index") {
			entered.resolve();
			await release.promise;
		}
	});
	return {
		io,
		entered: entered.promise,
		release: () => {
			release.resolve();
		},
		descriptors: () => handles.map((handle) => handle.fd),
	};
}

function gatedReadIo() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const handles: FileHandle[] = [];
	const io: TreeReadIo = {
		openRead: async (path) => {
			const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			handles.push(handle);
			if (basename(path) === "index") {
				entered.resolve();
				await release.promise;
			}
			return handle;
		},
	};
	return {
		io,
		entered: entered.promise,
		release: () => {
			release.resolve();
		},
		descriptors: () => handles.map((handle) => handle.fd),
	};
}

function aggregateRejection(results: readonly Readonly<PromiseSettledResult<unknown>>[]): AggregateError {
	const [result] = results;
	if (result?.status !== "rejected") {
		throw new Error("Expected bundle failure");
	}
	const error: unknown = result.reason;
	if (!(error instanceof AggregateError)) {
		throw new Error("Expected aggregate bundle failure", { cause: error });
	}
	return error;
}

function cancelAfterSealClose(
	path: string,
	handle: FileHandle,
	controller: Readonly<Pick<AbortController, "abort">>,
): void {
	if (basename(path) !== "sealed.json") {
		return;
	}
	const close = handle.close.bind(handle);
	vi.spyOn(handle, "close").mockImplementation(async () => {
		await close();
		controller.abort();
	});
}

function failingReader(primary: Readonly<Error>, secondary: Readonly<Error>) {
	const handles: FileHandle[] = [];
	const io: TreeReadIo = {
		openRead: async (path) => {
			const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			handles.push(handle);
			vi.spyOn(handle, "stat").mockRejectedValue(primary);
			const close = handle.close.bind(handle);
			vi.spyOn(handle, "close").mockImplementation(async () => {
				await close();
				throw errorCause(secondary);
			});
			return handle;
		},
	};
	return { io, descriptors: () => handles.map((handle) => handle.fd) };
}

describe("library bundle lifetime and error draining", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("drains detached ensure writes and closes before releasing the bundle lock and lease", async () => {
		await withBundleStore(async (root) => {
			const gate = gatedIo();
			const bundles = new LibraryBundles(root, undefined, { write: gate.io });
			const pending = root.run((scope) => {
				void bundles.ensure(bundleInput, scope);
				return Promise.resolve("early");
			});
			await gate.entered;
			const closing = root.close();
			const lock = join(root.paths.locks, `library-${bundleInventory.digest}.lock`);
			expect({
				lock: await new KernelLocks().probe(lock),
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({ lock: "held", lease: "held" });
			gate.release();
			await expect(pending).resolves.toBe("early");
			await closing;
			expect({
				lock: await new KernelLocks().probe(lock),
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
				descriptors: gate.descriptors(),
			}).toStrictEqual({ lock: "free", lease: "free", descriptors: [-1, -1] });
		});
	});

	it.each([
		{ method: "open", descriptors: [-1, -1, -1] },
		{ method: "readExisting", descriptors: [-1, -1, -1, -1] },
	] as const)(
		"drains detached $method verification before releasing locks or lease",
		async ({ method, descriptors }) => {
			await withBundleStore(async (root, initial) => {
				await root.run((scope) => initial.ensure(bundleInput, scope));
				const gate = gatedReadIo();
				const bundles = new LibraryBundles(root, undefined, { read: gate.io });
				const pending = root.run((scope) => {
					void bundles[method](bundleInventory.digest, scope);
					return Promise.resolve("early");
				});
				await gate.entered;
				const closing = root.close();
				const lock = join(root.paths.locks, `library-${bundleInventory.digest}.lock`);
				expect({
					lock: await new KernelLocks().probe(lock),
					lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
				}).toStrictEqual({ lock: "held", lease: "held" });
				gate.release();
				await expect(pending).resolves.toBe("early");
				await closing;
				expect({ lock: await new KernelLocks().probe(lock), descriptors: gate.descriptors() }).toStrictEqual({
					lock: "free",
					descriptors,
				});
			});
		},
	);

	it("keeps cancelled writes admitted until close and preserves the partial digest", async () => {
		await withBundleStore(async (root) => {
			const gate = gatedIo();
			const bundles = new LibraryBundles(root, undefined, { write: gate.io });
			const controller = new AbortController();
			const results = Promise.allSettled([root.run((scope) => bundles.ensure(bundleInput, scope), controller.signal)]);
			await gate.entered;
			controller.abort();
			const lock = join(root.paths.locks, `library-${bundleInventory.digest}.lock`);
			await expect(new KernelLocks().probe(lock)).resolves.toBe("held");
			gate.release();
			const path = join(root.paths.libraries, bundleInventory.digest);
			await expect(results).resolves.toStrictEqual([
				{ status: "rejected", reason: new LockCancelledError(join(path, "files")) },
			]);
			expect({
				names: await readdir(path),
				payload: await readFile(join(path, "files/index"), "utf8"),
				descriptors: gate.descriptors(),
				lock: await new KernelLocks().probe(lock),
			}).toStrictEqual({ names: ["files"], payload: "original", descriptors: [-1], lock: "free" });
			await expect(root.run((scope) => bundles.ensure(bundleInput, scope))).rejects.toStrictEqual(
				new LibraryBundleEvidenceError("unsealed", path),
			);
		});
	});

	it("recovers a complete seal after cancellation during its close", async () => {
		await withBundleStore(async (root) => {
			const controller = new AbortController();
			const write = bundleWriteIo((path, handle) => {
				cancelAfterSealClose(path, handle, controller);
				return Promise.resolve();
			});
			const bundles = new LibraryBundles(root, undefined, { write });
			const path = join(root.paths.libraries, bundleInventory.digest);
			await expect(root.run((scope) => bundles.ensure(bundleInput, scope), controller.signal)).rejects.toStrictEqual(
				new LockCancelledError(path),
			);
			const recovered = await root.run((scope) => bundles.ensure(bundleInput, scope));
			expect(libraryBundleInfo(recovered)).toStrictEqual({
				id: bundleInventory.digest,
				files: bundleInventory.files,
				totalBytes: 8,
			});
		});
	});

	it("bounds queued owned snapshots at the default preparation capacity and restores it", async () => {
		await withBundleStore(async (root) => {
			const gate = gatedIo();
			const bundles = new LibraryBundles(root, undefined, { write: gate.io });
			const pending = root.run((scope) => {
				const snapshots = Array.from({ length: DEFAULT_LIBRARY_BUNDLE_LIMITS.maxPreparations }, () =>
					bundles.ensure(bundleInput, scope),
				);
				expect(() => bundles.ensure({}, scope)).toThrow(new BundlePreparationLimitError(8));
				return Promise.all(snapshots);
			});
			await gate.entered;
			gate.release();
			const results = await pending;
			expect(results.map((bundle) => libraryBundleInfo(bundle))).toStrictEqual(
				Array.from({ length: 8 }, () => ({ id: bundleInventory.digest, files: bundleInventory.files, totalBytes: 8 })),
			);
			const recovered = await root.run((scope) => bundles.ensure(bundleInput, scope));
			expect(libraryBundleInfo(recovered)).toStrictEqual(libraryBundleInfo(results[0]));
		});
	});

	it("allows another digest to complete while the first bundle lock is held", async () => {
		await withBundleStore(async (root) => {
			const gate = gatedIo();
			const bundles = new LibraryBundles(root, undefined, { write: gate.io });
			const first = root.run((scope) => bundles.ensure(bundleInput, scope));
			await gate.entered;
			try {
				const second = await root.run((scope) => bundles.ensure([textFile("another", "new")], scope));
				expect(libraryBundleInfo(second).files.map((file) => file.path)).toStrictEqual(["another"]);
				await expect(
					new KernelLocks().probe(join(root.paths.locks, `library-${bundleInventory.digest}.lock`)),
				).resolves.toBe("held");
			} finally {
				gate.release();
				await first;
			}
		});
	});

	it("reports detached ensure failure through admission without an unhandled derived promise", async () => {
		await withBundleStore(async (root) => {
			const primary = new Error("Detached payload close failed");
			const write = bundleWriteIo((_path, handle) => {
				const close = handle.close.bind(handle);
				vi.spyOn(handle, "close").mockImplementation(async () => {
					await close();
					throw primary;
				});
				return Promise.resolve();
			});
			const bundles = new LibraryBundles(root, undefined, { write });
			await expect(
				root.run((scope) => {
					void bundles.ensure(bundleInput, scope);
					return Promise.resolve("early");
				}),
			).rejects.toBe(primary);
		});
	});

	it("preserves primary read and secondary close Error instances in order", async () => {
		await withBundleStore(async (root, initial) => {
			await root.run((scope) => initial.ensure(bundleInput, scope));
			const primary = new Error("Read failed");
			const secondary = new Error("Close failed");
			const controlled = failingReader(primary, secondary);
			const bundles = new LibraryBundles(root, undefined, { read: controlled.io });
			const results = await Promise.allSettled([root.run((scope) => bundles.open(bundleInventory.digest, scope))]);
			const actual = aggregateRejection(results);
			expect(actual.errors).toStrictEqual([primary, secondary]);
			expect(actual.errors[0]).toBe(primary);
			expect(actual.errors[1]).toBe(secondary);
			expect(actual.cause).toBe(primary);
			expect(controlled.descriptors()).toStrictEqual([-1]);
		});
	});

	it("preserves payload close and bundle lock close Error instances in order", async () => {
		await withBundleStore(async (root) => {
			const primary = new Error("Payload close failed");
			const secondary = new Error("Lock close failed");
			const write = bundleWriteIo((_path, handle) => {
				const close = handle.close.bind(handle);
				vi.spyOn(handle, "close").mockImplementation(async () => {
					await close();
					throw primary;
				});
				return Promise.resolve();
			});
			const acquire = root.locks.acquire.bind(root.locks);
			vi.spyOn(root.locks, "acquire").mockImplementation(async (path, options) => {
				const lock = await acquire(path, options);
				return {
					run: lock.run.bind(lock),
					close: async () => {
						await lock.close();
						throw secondary;
					},
				};
			});
			try {
				const results = await Promise.allSettled([
					root.run((scope) => new LibraryBundles(root, undefined, { write }).ensure(bundleInput, scope)),
				]);
				const actual = aggregateRejection(results);
				expect(actual.errors).toStrictEqual([primary, secondary]);
				expect(actual.errors[0]).toBe(primary);
				expect(actual.errors[1]).toBe(secondary);
				expect(actual.cause).toBe(primary);
			} finally {
				vi.restoreAllMocks();
			}
		});
	});
});
