import {
	link,
	mkdir,
	mkdtemp,
	open,
	readFile,
	readdir,
	realpath,
	rename,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduler } from "node:timers/promises";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import {
	errorCause,
	LockCancelledError,
	LockDeviceMismatchError,
	LockTimeoutError,
	StorageIoError,
	UnsupportedFilesystemError,
} from "../../src/storage/errors.ts";
import { probeFilesystem } from "../../src/storage/filesystem.ts";
import type { KernelLockIo } from "../../src/storage/kernel-lock-io.ts";
import { nativeLocks as native } from "../../src/storage/kernel-lock-native.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { LockScope } from "../../src/storage/kernel-lock.ts";
import { storageIoFailure } from "./kernel-lock-fixtures.ts";
import { kernelLockIo, pendingLockDelay } from "./kernel-lock-io-fixtures.ts";

function barrier(): { promise: Promise<void>; resolve: () => void } {
	return Promise.withResolvers<void>();
}

async function temporaryDirectory(test: (directory: string, io: KernelLockIo) => Promise<void>): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "artefacts-lock-"));
	try {
		await test(directory, kernelLockIo());
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

async function manyNativeRetries(
	path: string,
	outcome: "acquired" | "cancelled" | "deadline" | "overslept",
): Promise<{ attempts: number; sleeps: number; now: number; error: Error | undefined }> {
	const io = kernelLockIo();
	const controller = new AbortController();
	const retries = 2048;
	let now = 0;
	let attempts = 0;
	let sleeps = 0;
	const clock = io.now.mockImplementation(() => now);
	const sleep = io.delay.mockImplementation((delay, signal) => {
		if (delay > 10) {
			return pendingLockDelay(delay, signal);
		}
		sleeps += 1;
		now += delay;
		if (outcome === "overslept" && sleeps === retries) {
			now += 1;
		}
		return Promise.resolve();
	});
	const locks = new KernelLocks(
		probeFilesystem,
		{
			tryLock: () => {
				attempts += 1;
				if (attempts === retries && outcome === "cancelled") {
					controller.abort();
				}
				return (outcome === "acquired" && attempts === retries) || attempts > retries + 1;
			},
		},
		io,
	);
	try {
		const waitMs = outcome === "acquired" || outcome === "cancelled" ? 2_147_483_647 : retries * 10;
		const [result] = await Promise.allSettled([locks.acquire(path, { waitMs, signal: controller.signal })]);
		if (result.status === "fulfilled") {
			await result.value.close();
		}
		return { attempts, sleeps, now, error: result.status === "rejected" ? errorCause(result.reason) : undefined };
	} finally {
		clock.mockRestore();
		sleep.mockReset();
	}
}

function mockNativeRetrySleep(dependencies: KernelLockIo, onRetry?: (delay: number) => void): () => void {
	const io = vi.mocked(dependencies);
	const sleep = io.delay.mockImplementation((delay, signal) => {
		if (delay > 10) {
			return pendingLockDelay(delay, signal);
		}
		onRetry?.(delay);
		return Promise.resolve();
	});
	return () => {
		sleep.mockReset();
	};
}

async function delayedDescriptorMetadata(
	path: string,
	precedingAttempts: number,
	outcome: "acquired" | "cancelled" | "deadline" | "contended",
	waitMs: number,
): Promise<{ attempts: number; descriptor: number; error: Error | undefined }> {
	const io = kernelLockIo();
	const handle = await open(path, "a+");
	const info = await handle.stat();
	const started = barrier();
	const resume = barrier();
	const controller = new AbortController();
	let now = 0;
	let attempts = 0;
	let metadataCalls = 0;
	const clock = io.now.mockImplementation(() => now);
	const restoreSleep = mockNativeRetrySleep(io);
	const descriptorStat = vi.spyOn(handle, "stat").mockImplementation(async () => {
		metadataCalls += 1;
		if (metadataCalls === precedingAttempts + 1) {
			started.resolve();
			await resume.promise;
		}
		return info;
	});
	io.open.mockResolvedValueOnce(handle);
	const locks = new KernelLocks(
		probeFilesystem,
		{
			tryLock: () => {
				attempts += 1;
				return attempts > precedingAttempts && (outcome !== "contended" || attempts > precedingAttempts + 1);
			},
		},
		io,
	);
	try {
		const pending = Promise.allSettled([locks.acquire(path, { waitMs, signal: controller.signal })]);
		await started.promise;
		now = waitMs + 1;
		if (outcome === "cancelled") {
			controller.abort();
		}
		resume.resolve();
		const [result] = await pending;
		if (result.status === "fulfilled") {
			await result.value.close();
		}
		return {
			attempts,
			descriptor: handle.fd,
			error: result.status === "rejected" ? errorCause(result.reason) : undefined,
		};
	} finally {
		resume.resolve();
		clock.mockRestore();
		restoreSleep();
		io.open.mockReset();
		descriptorStat.mockRestore();
		await handle.close();
		await locks.withLock(path, {}, () => Promise.resolve());
	}
}

type LockOperation = "acquire" | "probe" | "probeExisting";
type DescriptorOpening = "before" | "after";

function pauseDescriptorOpening(
	dependencies: KernelLockIo,
	opening: DescriptorOpening,
	started: () => void,
	resume: Promise<void>,
): void {
	const io = vi.mocked(dependencies);
	io.open.mockImplementationOnce(async (...args) => {
		const handle = opening === "after" ? await open(...args) : undefined;
		started();
		await resume;
		return handle ?? open(...args);
	});
}

async function pauseFinalDescriptorMetadata(
	handle: Readonly<FileHandle>,
	started: () => void,
	resume: Promise<void>,
): Promise<() => void> {
	const info = await handle.stat();
	let metadataCalls = 0;
	const descriptorStat = vi.spyOn(handle, "stat").mockImplementation(async () => {
		metadataCalls += 1;
		if (metadataCalls === 2) {
			started();
			await resume;
		}
		return info;
	});
	return (): void => {
		descriptorStat.mockRestore();
	};
}

async function replaceLockParent(
	parent: string,
	admitted: string,
	path: string,
	replacementFile: boolean,
): Promise<void> {
	await rename(parent, admitted);
	await mkdir(parent);
	if (replacementFile) {
		await writeFile(path, "");
	}
}

function runLockOperation(operation: LockOperation, locks: Readonly<KernelLocks>, path: string): Promise<unknown> {
	return operation === "acquire"
		? locks.withLock(path, { waitMs: 1000 }, () => Promise.resolve())
		: locks[operation](path);
}

async function rejection(operation: Promise<unknown>): Promise<Error> {
	try {
		await operation;
	} catch (error) {
		return errorCause(error);
	}
	throw new Error("Expected an operation failure");
}

const trackedFailureCallbacks = [
	{
		kind: "returned",
		run: (scope: Readonly<LockScope>, failure: Readonly<Error>) => scope.track(() => Promise.reject(failure)),
	},
	{
		kind: "awaited",
		run: async (scope: Readonly<LockScope>, failure: Readonly<Error>) => {
			await scope.track(() => Promise.reject(failure));
		},
	},
];

function expectFailures(error: unknown, failures: readonly Readonly<Error>[]): void {
	expect(error).toBeInstanceOf(AggregateError);
	if (!(error instanceof AggregateError)) {
		throw new Error("Expected multiple failures");
	}
	expect(error.errors).toStrictEqual(failures);
	const errors: readonly unknown[] = error.errors;
	for (const [index, failure] of failures.entries()) {
		expect(errors[index]).toBe(failure);
	}
	expect(error.cause).toBe(failures[0]);
}

function failLockCloseOnce(locks: KernelLocks, release: Readonly<Error>): () => void {
	const acquire = locks.acquire.bind(locks);
	const acquisition = vi.spyOn(locks, "acquire").mockImplementationOnce(async (...args) => {
		const lock = await acquire(...args);
		return {
			run: (operation, signal) => lock.run(operation, signal),
			close: async () => {
				await lock.close();
				throw errorCause(release);
			},
		};
	});
	return () => {
		acquisition.mockRestore();
	};
}

async function descriptorReleaseFailure(operation: Promise<unknown>): Promise<{
	error: AggregateError;
	primary: StorageIoError;
	release: StorageIoError;
}> {
	const error = await rejection(operation);
	if (!(error instanceof AggregateError)) {
		throw new Error("Expected operation and descriptor release failures", { cause: error });
	}
	const errors: readonly unknown[] = error.errors;
	const [primary, release] = errors;
	if (!(primary instanceof StorageIoError) || !(release instanceof StorageIoError)) {
		throw new Error("Expected typed storage failures", { cause: error });
	}
	return { error, primary, release };
}

function callbackAndTrackedFailure(error: unknown): {
	error: AggregateError;
	callback: unknown;
	tracked: Error;
	members: number;
} {
	if (!(error instanceof AggregateError)) {
		throw new Error("Expected callback and tracked I/O failures", { cause: error });
	}
	const errors: readonly unknown[] = error.errors;
	const [callback, tracked] = errors;
	if (!(tracked instanceof Error)) {
		throw new Error("Expected a native tracked I/O error", { cause: tracked });
	}
	return { error, callback, tracked, members: errors.length };
}

describe("kernel locks", () => {
	it("distinguishes a missing existing lock without creating it and keeps generic missing probes free", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "missing.lock");
			const tryLock = vi.fn<typeof native.tryLock>(native.tryLock);
			const locks = new KernelLocks(probeFilesystem, { tryLock });
			expect({
				strict: await locks.probeExisting(path),
				generic: await locks.probe(path),
				files: await readdir(directory),
				attempts: tryLock.mock.calls.length,
			}).toStrictEqual({ strict: "missing", generic: "free", files: [], attempts: 0 });
		});
	});

	it("reports free only after native acquisition excludes an independent contender and closes the probe", async () => {
		await temporaryDirectory(async (directory, dependencies) => {
			const io = vi.mocked(dependencies);
			const path = join(directory, "inactive.lock");
			await writeFile(path, "");
			const before = await stat(path);
			const contender = await open(path, "r+");
			const handle = await open(path, "r+");
			io.open.mockResolvedValueOnce(handle);
			const evidence: boolean[] = [];
			const locks = new KernelLocks(
				probeFilesystem,
				{
					tryLock: (descriptor) => {
						const acquired = native.tryLock(descriptor);
						evidence.push(acquired, native.tryLock(contender.fd));
						return acquired;
					},
				},
				io,
			);
			try {
				const state = await locks.probeExisting(path);
				const after = await stat(path);
				expect({
					state,
					evidence,
					descriptor: handle.fd,
					contender: native.tryLock(contender.fd),
					inode: after.ino,
					device: after.dev,
				}).toStrictEqual({
					state: "free",
					evidence: [true, false],
					descriptor: -1,
					contender: true,
					inode: before.ino,
					device: before.dev,
				});
			} finally {
				io.open.mockReset();
				await handle.close();
				await contender.close();
			}
		});
	});

	it("independently probes the same provider's owner without releasing its lock", async () => {
		await temporaryDirectory(async (directory, dependencies) => {
			const io = vi.mocked(dependencies);
			const path = join(directory, "owner.lock");
			const locks = new KernelLocks(probeFilesystem, native, io);
			const owner = await locks.acquire(path);
			const handle = await open(path, "r+");
			io.open.mockResolvedValueOnce(handle);
			try {
				expect({ state: await locks.probeExisting(path), descriptor: handle.fd }).toStrictEqual({
					state: "held",
					descriptor: -1,
				});
				await expect(new KernelLocks().probeExisting(path)).resolves.toBe("held");
				await expect(new KernelLocks().acquire(path, { waitMs: 0 })).rejects.toBeInstanceOf(LockTimeoutError);
				await owner.close();
				await expect(locks.probeExisting(path)).resolves.toBe("free");
			} finally {
				io.open.mockReset();
				await handle.close();
				await owner.close();
			}
		});
	});

	it.each([
		{ phase: "device", precedingReads: [] },
		{ phase: "inode", precedingReads: [1] },
	])(
		"preserves the actual $phase read failure before a close failure and releases the descriptor",
		async ({ precedingReads }) => {
			await temporaryDirectory(async (directory, dependencies) => {
				const io = vi.mocked(dependencies);
				const path = join(directory, "read-failure.lock");
				const handle = await open(path, "a+");
				const info = await handle.stat();
				const primary = Object.assign(new Error("Descriptor read failed"), { code: "ENOENT" });
				const release = new Error("Descriptor close failed");
				const metadata = vi.spyOn(handle, "stat");
				precedingReads.forEach(() => {
					metadata.mockResolvedValueOnce(info);
				});
				metadata.mockRejectedValueOnce(primary);
				const close = handle.close.bind(handle);
				const closing = vi.spyOn(handle, "close").mockImplementationOnce(async () => {
					await close();
					throw release;
				});
				io.open.mockResolvedValueOnce(handle);
				try {
					const failure = await descriptorReleaseFailure(
						new KernelLocks(probeFilesystem, native, io).probeExisting(path),
					);
					expectFailures(failure.error, [failure.primary, failure.release]);
					expect(failure.primary.cause).toBe(primary);
					expect(failure.release.cause).toBe(release);
					expect(handle.fd).toBe(-1);
					await expect(new KernelLocks().probeExisting(path)).resolves.toBe("free");
				} finally {
					metadata.mockRestore();
					closing.mockRestore();
					io.open.mockReset();
					await close();
				}
			});
		},
	);

	it.each(["EACCES", "EIO", "ENOTDIR"])(
		"preserves actual strict open failure %s rather than missing evidence",
		async (code) => {
			await temporaryDirectory(async (directory, dependencies) => {
				const io = vi.mocked(dependencies);
				const primary = Object.assign(new Error("Open failed"), { code });
				io.open.mockRejectedValueOnce(primary);
				try {
					const failure = await storageIoFailure(
						new KernelLocks(probeFilesystem, native, io).probeExisting(join(directory, "open.lock")),
					);
					expect(failure.cause).toBe(primary);
				} finally {
					io.open.mockReset();
				}
			});
		},
	);

	it("rejects replacement of the probed inode after native acquisition and closes the acquired descriptor", async () => {
		await temporaryDirectory(async (directory, dependencies) => {
			const io = vi.mocked(dependencies);
			const path = join(directory, "replaced.lock");
			const moved = join(directory, "original.lock");
			const handle = await open(path, "a+");
			const started = barrier();
			const resume = barrier();
			const restore = await pauseFinalDescriptorMetadata(handle, started.resolve, resume.promise);
			io.open.mockResolvedValueOnce(handle);
			const pending = storageIoFailure(new KernelLocks(probeFilesystem, native, io).probeExisting(path));
			try {
				await started.promise;
				await rename(path, moved);
				await writeFile(path, "");
				resume.resolve();
				await pending;
				expect(handle.fd).toBe(-1);
				await expect(new KernelLocks().probeExisting(moved)).resolves.toBe("free");
			} finally {
				resume.resolve();
				restore();
				io.open.mockReset();
				await handle.close();
			}
		});
	});

	it.each([
		{ kind: "symbolic alias", create: symlink },
		{ kind: "hard alias", create: link },
		{ kind: "directory", create: (_original: string, path: string) => mkdir(path) },
	])("rejects strict evidence from a $kind", async ({ create }) => {
		await temporaryDirectory(async (directory) => {
			const original = join(directory, "original.lock");
			const path = join(directory, "alias");
			await writeFile(original, "");
			await create(original, path);
			await expect(new KernelLocks().probeExisting(path)).rejects.toBeInstanceOf(StorageIoError);
			await rm(path, { recursive: true });
			await expect(new KernelLocks().probeExisting(original)).resolves.toBe("free");
		});
	});

	it("preserves callback failure when actual lock closure releases ownership then fails", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "release.lock");
			const primary = new Error("Operation failed");
			const release = new Error("Release failed");
			const locks = new KernelLocks();
			const restore = failLockCloseOnce(locks, release);
			try {
				const error = await rejection(
					locks.withLock(path, {}, async () => {
						await expect(new KernelLocks().probe(path)).resolves.toBe("held");
						throw primary;
					}),
				);
				expectFailures(error, [primary, release]);
				await expect(new KernelLocks().probe(path)).resolves.toBe("free");
				await expect(locks.withLock(path, { waitMs: 0 }, () => Promise.resolve("reacquired"))).resolves.toBe(
					"reacquired",
				);
			} finally {
				restore();
			}
		});
	});

	it("reports the exact release error after a successful callback", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "release-only.lock");
			const release = new Error("Release failed");
			const locks = new KernelLocks();
			const restore = failLockCloseOnce(locks, release);
			try {
				await expect(locks.withLock(path, {}, () => Promise.resolve("completed"))).rejects.toBe(release);
				await expect(new KernelLocks().probe(path)).resolves.toBe("free");
				await expect(locks.withLock(path, { waitMs: 0 }, () => Promise.resolve("reacquired"))).resolves.toBe(
					"reacquired",
				);
			} finally {
				restore();
			}
		});
	});

	it.each(["acquire", "probe", "probeExisting"] as const)(
		"preserves %s failure when closing the real descriptor also fails",
		async (operation) => {
			await temporaryDirectory(async (directory, dependencies) => {
				const io = vi.mocked(dependencies);
				const path = join(await realpath(directory), "descriptor-release.lock");
				const primary = new Error("Native operation failed");
				const release = new Error("Descriptor close failed");
				const handle = await open(path, "a+");
				const before = await handle.stat();
				const close = handle.close.bind(handle);
				const closing = vi.spyOn(handle, "close").mockImplementationOnce(async () => {
					await close();
					throw release;
				});
				io.open.mockResolvedValueOnce(handle);
				let acquired = false;
				const locks = new KernelLocks(
					probeFilesystem,
					{
						tryLock: vi.fn<typeof native.tryLock>(native.tryLock).mockImplementationOnce((descriptor) => {
							acquired = native.tryLock(descriptor);
							throw primary;
						}),
					},
					io,
				);
				try {
					const failure = await descriptorReleaseFailure(locks[operation](path));
					expectFailures(failure.error, [failure.primary, failure.release]);
					expect(failure.primary.cause).toBe(primary);
					expect(failure.release.cause).toBe(release);
					await expect(new KernelLocks().probe(path)).resolves.toBe("free");
					await expect(locks.withLock(path, { waitMs: 0 }, () => Promise.resolve("reacquired"))).resolves.toBe(
						"reacquired",
					);
					const after = await stat(path);
					expect({ acquired, descriptor: handle.fd, inode: after.ino, device: after.dev }).toStrictEqual({
						acquired: true,
						descriptor: -1,
						inode: before.ino,
						device: before.dev,
					});
				} finally {
					closing.mockRestore();
					io.open.mockReset();
					await close();
				}
			});
		},
	);

	it.each([
		{ operation: "probe", run: (locks: Readonly<KernelLocks>, path: string) => locks.probe(path) },
		{ operation: "probeExisting", run: (locks: Readonly<KernelLocks>, path: string) => locks.probeExisting(path) },
		{
			operation: "withLock",
			run: (locks: Readonly<KernelLocks>, path: string) => locks.withLock(path, {}, () => Promise.resolve("completed")),
		},
	])("reports a single real descriptor close failure from $operation", async ({ run }) => {
		await temporaryDirectory(async (directory, dependencies) => {
			const io = vi.mocked(dependencies);
			const path = join(directory, "close-only.lock");
			const release = new Error("Descriptor close failed");
			const handle = await open(path, "a+");
			const close = handle.close.bind(handle);
			const closing = vi.spyOn(handle, "close").mockImplementationOnce(async () => {
				await close();
				throw release;
			});
			io.open.mockResolvedValueOnce(handle);
			const locks = new KernelLocks(probeFilesystem, native, io);
			try {
				const failure = await storageIoFailure(run(locks, path));
				expect(failure.cause).toBe(release);
				expect(handle.fd).toBe(-1);
				await expect(new KernelLocks().probe(path)).resolves.toBe("free");
				await expect(locks.withLock(path, { waitMs: 0 }, () => Promise.resolve("reacquired"))).resolves.toBe(
					"reacquired",
				);
			} finally {
				closing.mockRestore();
				io.open.mockReset();
				await close();
			}
		});
	});

	it("sequences concurrent in-process callbacks without overlapping admissions", async () => {
		await temporaryDirectory(async (directory) => {
			const locks = new KernelLocks();
			let active = 0;
			const results = await Promise.all(
				Array.from({ length: 10 }, () =>
					locks.withLock(join(directory, "sequence.lock"), {}, async () => {
						const preceding = active;
						active += 1;
						await scheduler.yield();
						active -= 1;
						return preceding;
					}),
				),
			);
			expect({ active, results }).toStrictEqual({ active: 0, results: Array.from({ length: 10 }, () => 0) });
		});
	});

	it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER])(
		"rejects invalid wait duration %s",
		async (waitMs) => {
			const path = join(tmpdir(), "invalid.lock");
			await expect(new KernelLocks().acquire(path, { waitMs })).rejects.toBeInstanceOf(RangeError);
		},
	);

	it("rejects unsupported roots before native acquisition, even when the driver would succeed", async () => {
		await temporaryDirectory(async (directory) => {
			let attempts = 0;
			const locks = new KernelLocks(() => Promise.resolve({ platform: "linux", filesystem: "nfs" }), {
				tryLock: () => {
					attempts += 1;
					return true;
				},
			});
			await expect(locks.acquire(join(directory, "remote.lock"))).rejects.toBeInstanceOf(UnsupportedFilesystemError);
			expect({ attempts, files: await readdir(directory) }).toStrictEqual({ attempts: 0, files: [] });
		});
	});

	it.each([
		{
			name: "acquire",
			run: (locks: Readonly<KernelLocks>, path: string): Promise<unknown> =>
				locks.withLock(path, {}, () => Promise.resolve()),
		},
		{
			name: "probe",
			run: (locks: Readonly<KernelLocks>, path: string): Promise<unknown> => locks.probe(path),
		},
		{
			name: "probeExisting",
			run: (locks: Readonly<KernelLocks>, path: string): Promise<unknown> => locks.probeExisting(path),
		},
	])("rejects a differently-deviced descriptor before native $name", async ({ run }) => {
		await temporaryDirectory(async (directory, dependencies) => {
			const io = vi.mocked(dependencies);
			const path = join(await realpath(directory), "mounted.lock");
			await writeFile(path, "");
			const info = await stat(directory);
			const { dev: descriptorDevice } = await stat(path);
			const admittedDevice = info.dev + 1;
			const directoryStat = io.lstat.mockResolvedValue(Object.assign(info, { dev: admittedDevice }));
			let attempts = 0;
			const locks = new KernelLocks(
				probeFilesystem,
				{
					tryLock: (descriptor) => {
						attempts += 1;
						return native.tryLock(descriptor);
					},
				},
				io,
			);
			try {
				const error = await storageIoFailure(run(locks, path));
				expect({ attempts, path: error.path, cause: error.cause }).toStrictEqual({
					attempts: 0,
					path,
					cause: new LockDeviceMismatchError(admittedDevice, descriptorDevice),
				});
			} finally {
				directoryStat.mockReset();
			}
		});
	});

	it.each([
		{
			operation: "acquire",
			replacementKind: "directory",
			run: (locks: Readonly<KernelLocks>, path: string): Promise<unknown> =>
				locks.withLock(path, {}, () => Promise.resolve()),
			replace: rename,
		},
		{
			operation: "probeExisting",
			replacementKind: "directory",
			run: (locks: Readonly<KernelLocks>, path: string): Promise<unknown> => locks.probeExisting(path),
			replace: rename,
		},
		{
			operation: "probe",
			replacementKind: "directory",
			run: (locks: Readonly<KernelLocks>, path: string): Promise<unknown> => locks.probe(path),
			replace: rename,
		},
		{
			operation: "acquire",
			replacementKind: "symlink",
			run: (locks: Readonly<KernelLocks>, path: string): Promise<unknown> =>
				locks.withLock(path, {}, () => Promise.resolve()),
			replace: symlink,
		},
		{
			operation: "probeExisting",
			replacementKind: "symlink",
			run: (locks: Readonly<KernelLocks>, path: string): Promise<unknown> => locks.probeExisting(path),
			replace: symlink,
		},
		{
			operation: "probe",
			replacementKind: "symlink",
			run: (locks: Readonly<KernelLocks>, path: string): Promise<unknown> => locks.probe(path),
			replace: symlink,
		},
	])(
		"rejects $replacementKind parent replacement during filesystem admission for $operation",
		async ({ run, replace }) => {
			await temporaryDirectory(async (directory) => {
				const parent = join(await realpath(directory), "parent");
				const replacement = join(directory, "replacement");
				await mkdir(parent);
				await mkdir(replacement);
				await writeFile(join(replacement, "admission.lock"), "");
				const path = join(parent, "admission.lock");
				const probed = barrier();
				const resume = barrier();
				let attempts = 0;
				const locks = new KernelLocks(
					async (candidate) => {
						const profile = await probeFilesystem(candidate);
						probed.resolve();
						await resume.promise;
						return profile;
					},
					{
						tryLock: () => {
							attempts += 1;
							return true;
						},
					},
				);
				const pending = storageIoFailure(run(locks, path));
				await probed.promise;
				try {
					await rename(parent, join(directory, "admitted"));
					await replace(replacement, parent);
				} finally {
					resume.resolve();
				}
				const error = await pending;
				expect({ attempts, path: error.path }).toStrictEqual({ attempts: 0, path });
			});
		},
	);

	it.each<{ operation: LockOperation; opening: DescriptorOpening; replacementFile: boolean }>([
		{ operation: "acquire", opening: "before", replacementFile: true },
		{ operation: "acquire", opening: "after", replacementFile: true },
		{ operation: "probe", opening: "before", replacementFile: true },
		{ operation: "probe", opening: "after", replacementFile: true },
		{ operation: "probe", opening: "before", replacementFile: false },
		{ operation: "probeExisting", opening: "before", replacementFile: true },
		{ operation: "probeExisting", opening: "after", replacementFile: true },
		{ operation: "probeExisting", opening: "before", replacementFile: false },
	])(
		"rejects parent replacement $opening descriptor opening for $operation (replacement file: $replacementFile)",
		async ({ operation, opening, replacementFile }) => {
			await temporaryDirectory(async (directory, dependencies) => {
				const io = vi.mocked(dependencies);
				const parent = join(await realpath(directory), "parent");
				const admitted = join(directory, "admitted");
				const path = join(parent, "opening.lock");
				await mkdir(parent);
				const owner = await new KernelLocks().acquire(path);
				const started = barrier();
				const resume = barrier();
				let attempts = 0;
				const locks = new KernelLocks(
					probeFilesystem,
					{
						tryLock: (descriptor) => {
							attempts += 1;
							return native.tryLock(descriptor);
						},
					},
					io,
				);
				pauseDescriptorOpening(io, opening, started.resolve, resume.promise);
				const pending = storageIoFailure(runLockOperation(operation, locks, path));
				try {
					await started.promise;
					await replaceLockParent(parent, admitted, path, replacementFile);
					resume.resolve();
					const error = await pending;
					expect({ attempts, path: error.path, cause: error.cause }).toStrictEqual({
						attempts: 0,
						path,
						cause: new Error("Lock parent changed after filesystem admission"),
					});
					await expect(new KernelLocks().probe(join(admitted, "opening.lock"))).resolves.toBe("held");
				} finally {
					resume.resolve();
					io.open.mockReset();
					await owner.close();
				}
			});
		},
	);

	it.each<LockOperation>(["acquire", "probe", "probeExisting"])(
		"rejects parent replacement after native %s even with the same lock inode",
		async (operation) => {
			await temporaryDirectory(async (directory, dependencies) => {
				const io = vi.mocked(dependencies);
				const parent = join(await realpath(directory), "parent");
				const admitted = join(directory, "admitted");
				await mkdir(parent);
				const path = join(parent, "metadata.lock");
				const handle = await open(path, "a+");
				const started = barrier();
				const resume = barrier();
				let attempts = 0;
				const restoreMetadata = await pauseFinalDescriptorMetadata(handle, started.resolve, resume.promise);
				io.open.mockResolvedValueOnce(handle);
				const locks = new KernelLocks(
					probeFilesystem,
					{
						tryLock: (descriptor) => {
							attempts += 1;
							return native.tryLock(descriptor);
						},
					},
					io,
				);
				const pending = storageIoFailure(runLockOperation(operation, locks, path));
				try {
					await started.promise;
					await rename(parent, admitted);
					await mkdir(parent);
					await rename(join(admitted, "metadata.lock"), path);
					resume.resolve();
					const error = await pending;
					expect({ attempts, path: error.path, cause: error.cause, descriptor: handle.fd }).toStrictEqual({
						attempts: 1,
						path,
						cause: new Error("Lock parent changed after filesystem admission"),
						descriptor: -1,
					});
					await expect(new KernelLocks().probe(path)).resolves.toBe("free");
				} finally {
					resume.resolve();
					io.open.mockReset();
					restoreMetadata();
					await handle.close();
				}
			});
		},
	);

	it("retains directory identity while queued and rejects replacement before creating a lock file", async () => {
		await temporaryDirectory(async (directory, dependencies) => {
			const io = vi.mocked(dependencies);
			const parent = join(await realpath(directory), "parent");
			await mkdir(parent);
			const path = join(parent, "queued.lock");
			const locks = new KernelLocks(probeFilesystem, native, io);
			const owner = await locks.acquire(path);
			const queued = barrier();
			io.delay.mockImplementationOnce((delay, signal) => {
				queued.resolve();
				return pendingLockDelay(delay, signal);
			});
			const pending = storageIoFailure(locks.withLock(path, {}, () => Promise.resolve()));
			try {
				await queued.promise;
				await rename(parent, join(directory, "admitted"));
				await mkdir(parent);
				await owner.close();
				const error = await pending;
				expect({ path: error.path, cause: error.cause, files: await readdir(parent) }).toStrictEqual({
					path,
					cause: new Error("Lock parent changed after filesystem admission"),
					files: [],
				});
			} finally {
				io.delay.mockReset();
				await owner.close();
			}
		});
	});

	it.each([
		{
			precedingAttempts: 0,
			outcome: "deadline",
			waitMs: 100,
			attempts: 0,
			error: (path: string): Error => new LockTimeoutError(path, 100),
		},
		{
			precedingAttempts: 1,
			outcome: "deadline",
			waitMs: 100,
			attempts: 1,
			error: (path: string): Error => new LockTimeoutError(path, 100),
		},
		{
			precedingAttempts: 0,
			outcome: "cancelled",
			waitMs: 100,
			attempts: 0,
			error: (path: string): Error => new LockCancelledError(path),
		},
		{
			precedingAttempts: 1,
			outcome: "cancelled",
			waitMs: 100,
			attempts: 1,
			error: (path: string): Error => new LockCancelledError(path),
		},
		{
			precedingAttempts: 0,
			outcome: "cancelled",
			waitMs: 0,
			attempts: 0,
			error: (path: string): Error => new LockCancelledError(path),
		},
		{
			precedingAttempts: 0,
			outcome: "acquired",
			waitMs: 0,
			attempts: 1,
			error: (_path: string): undefined => undefined,
		},
		{
			precedingAttempts: 0,
			outcome: "contended",
			waitMs: 0,
			attempts: 1,
			error: (path: string): Error => new LockTimeoutError(path, 0),
		},
	] as const)(
		"handles $outcome during descriptor metadata after $precedingAttempts attempts with waitMs=$waitMs",
		async (expected) => {
			await temporaryDirectory(async (directory) => {
				const path = join(await realpath(directory), "delayed-stat.lock");
				await expect(
					delayedDescriptorMetadata(path, expected.precedingAttempts, expected.outcome, expected.waitMs),
				).resolves.toStrictEqual({
					attempts: expected.attempts,
					descriptor: -1,
					error: expected.error(path),
				});
			});
		},
	);

	it.each([
		{ waitMs: 100, value: undefined, error: (path: string): Error => new LockTimeoutError(path, 100) },
		{ waitMs: 0, value: "acquired", error: (_path: string): undefined => undefined },
	])("rechecks positive deadlines after final metadata with waitMs=$waitMs", async (expected) => {
		await temporaryDirectory(async (directory, dependencies) => {
			const io = vi.mocked(dependencies);
			const path = join(await realpath(directory), "final-deadline.lock");
			const handle = await open(path, "a+");
			const started = barrier();
			const resume = barrier();
			const restoreMetadata = await pauseFinalDescriptorMetadata(handle, started.resolve, resume.promise);
			let now = 0;
			const clock = io.now.mockImplementation(() => now);
			io.open.mockResolvedValueOnce(handle);
			const locks = new KernelLocks(probeFilesystem, native, io);
			const pending = locks.acquire(path, { waitMs: expected.waitMs }).then(
				async (lock) => {
					await lock.close();
					return { value: "acquired", error: undefined };
				},
				(error: unknown) => ({ value: undefined, error: errorCause(error) }),
			);
			try {
				await started.promise;
				await expect(new KernelLocks().probe(path)).resolves.toBe("held");
				now = expected.waitMs + 1;
				resume.resolve();
				expect({ ...(await pending), descriptor: handle.fd }).toStrictEqual({
					value: expected.value,
					error: expected.error(path),
					descriptor: -1,
				});
			} finally {
				resume.resolve();
				await pending;
				clock.mockRestore();
				io.open.mockReset();
				restoreMetadata();
				await handle.close();
			}
			await locks.withLock(path, {}, () => Promise.resolve());
			await expect(new KernelLocks().probe(path)).resolves.toBe("free");
		});
	});

	it("rechecks the descriptor device before a native retry", async () => {
		await temporaryDirectory(async (directory, dependencies) => {
			const io = vi.mocked(dependencies);
			const path = join(await realpath(directory), "retry-device.lock");
			const handle = await open(path, "a+");
			const info = await handle.stat();
			const admittedDevice = info.dev;
			const descriptorDevice = info.dev + 1;
			const restoreSleep = mockNativeRetrySleep(io);
			const descriptorStat = vi.spyOn(handle, "stat").mockResolvedValue(info);
			io.open.mockResolvedValueOnce(handle);
			let attempts = 0;
			const locks = new KernelLocks(
				probeFilesystem,
				{
					tryLock: () => {
						attempts += 1;
						descriptorStat.mockResolvedValue(Object.assign(info, { dev: descriptorDevice }));
						return attempts > 1;
					},
				},
				io,
			);
			try {
				const error = await storageIoFailure(locks.acquire(path, { waitMs: 2_147_483_647 }));
				expect({ attempts, path: error.path, cause: error.cause }).toStrictEqual({
					attempts: 1,
					path,
					cause: new LockDeviceMismatchError(admittedDevice, descriptorDevice),
				});
			} finally {
				restoreSleep();
				io.open.mockReset();
				descriptorStat.mockRestore();
				await handle.close();
			}
		});
	});

	it("cancels an observed native wait without disturbing the independent owner", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "wait.lock");
			const held = await new KernelLocks().acquire(path);
			const attempted = barrier();
			const waitingLocks = new KernelLocks(probeFilesystem, {
				tryLock: (descriptor) => {
					const acquired = native.tryLock(descriptor);
					attempted.resolve();
					return acquired;
				},
			});
			const controller = new AbortController();
			const waiting = waitingLocks.acquire(path, { signal: controller.signal });
			await attempted.promise;
			controller.abort();
			await expect(waiting).rejects.toBeInstanceOf(LockCancelledError);
			await expect(waitingLocks.probe(path)).resolves.toBe("held");
			await held.close();
			await waitingLocks.withLock(path, {}, () => Promise.resolve());
		});
	});

	it("acquires a free lock and rejects an occupied canonical turn without a zero-wait timer", async () => {
		await temporaryDirectory(async (directory, dependencies) => {
			const io = vi.mocked(dependencies);
			const timer = io.delay.mockResolvedValue();
			try {
				const parent = await realpath(directory);
				const alias = join(parent, "alias");
				await symlink(parent, alias);
				const path = join(parent, "no-wait.lock");
				const locks = new KernelLocks(probeFilesystem, native, io);
				await locks.withLock(path, { waitMs: 0 }, async () => {
					await expect(locks.acquire(join(alias, "no-wait.lock"), { waitMs: 0 })).rejects.toStrictEqual(
						new LockTimeoutError(path, 0),
					);
					expect(timer.mock.calls).toStrictEqual([]);
					await expect(new KernelLocks().probe(path)).resolves.toBe("held");
				});
				await expect(
					locks.withLock(join(alias, "no-wait.lock"), { waitMs: 0 }, () => Promise.resolve("reacquired")),
				).resolves.toBe("reacquired");
				expect(timer.mock.calls).toStrictEqual([]);
			} finally {
				timer.mockReset();
			}
		});
	});

	it("bounds a contended native wait by its deadline", async () => {
		await temporaryDirectory(async (directory, dependencies) => {
			const io = vi.mocked(dependencies);
			const path = join(await realpath(directory), "deadline.lock");
			const held = await new KernelLocks().acquire(path);
			let now = 0;
			const delays: number[] = [];
			const acquired: boolean[] = [];
			const clock = io.now.mockImplementation(() => now);
			const restoreSleep = mockNativeRetrySleep(io, (delay) => {
				delays.push(delay);
				now += delay;
			});
			const locks = new KernelLocks(
				probeFilesystem,
				{
					tryLock: (descriptor) => {
						const result = native.tryLock(descriptor);
						acquired.push(result);
						return result;
					},
				},
				io,
			);
			try {
				const error = await rejection(locks.acquire(path, { waitMs: 25 }));
				expect(error).toBeInstanceOf(LockTimeoutError);
				expect({ error, now, delays, acquired }).toStrictEqual({
					error: new LockTimeoutError(path, 25),
					now: 25,
					delays: [10, 10, 5],
					acquired: [false, false, false, false],
				});
				await expect(locks.probe(path)).resolves.toBe("held");
			} finally {
				clock.mockRestore();
				restoreSleep();
				await held.close();
			}
			await expect(locks.withLock(path, { waitMs: 0 }, () => Promise.resolve("reacquired"))).resolves.toBe(
				"reacquired",
			);
		});
	});

	it.each([
		{ outcome: "acquired", attempts: 2048, sleeps: 2047, now: 20_470, error: (_path: string): undefined => undefined },
		{
			outcome: "cancelled",
			attempts: 2048,
			sleeps: 2048,
			now: 20_480,
			error: (path: string): Error => new LockCancelledError(path),
		},
		{
			outcome: "deadline",
			attempts: 2049,
			sleeps: 2048,
			now: 20_480,
			error: (path: string): Error => new LockTimeoutError(path, 20_480),
		},
		{
			outcome: "overslept",
			attempts: 2048,
			sleeps: 2048,
			now: 20_481,
			error: (path: string): Error => new LockTimeoutError(path, 20_480),
		},
	] as const)("handles many native retries until $outcome with a deterministic clock", async (expected) => {
		await temporaryDirectory(async (directory) => {
			const path = join(await realpath(directory), "many-retries.lock");
			await expect(manyNativeRetries(path, expected.outcome)).resolves.toStrictEqual({
				attempts: expected.attempts,
				sleeps: expected.sleeps,
				now: expected.now,
				error: expected.error(path),
			});
			await new KernelLocks().withLock(path, {}, () => Promise.resolve());
		});
	});

	it.each([
		["symbolic", symlink],
		["hard", link],
	] as const)("rejects a %s lock alias", async (_kind, createAlias) => {
		await temporaryDirectory(async (directory) => {
			const original = join(directory, "original");
			const alias = join(directory, "alias");
			await writeFile(original, "");
			await createAlias(original, alias);
			await expect(new KernelLocks().acquire(alias)).rejects.toBeInstanceOf(StorageIoError);
		});
	});

	it.each(["acquire", "probe", "probeExisting"] as const)(
		"retains single native failures from %s as typed causes",
		async (operation) => {
			await temporaryDirectory(async (directory) => {
				const path = join(directory, "native.lock");
				await writeFile(path, "");
				const cause = new Error("Native driver failed");
				const locks = new KernelLocks(probeFilesystem, {
					tryLock: () => {
						throw cause;
					},
				});
				const error = await storageIoFailure(locks[operation](path));
				expect(error.cause).toBe(cause);
				await expect(new KernelLocks().probe(path)).resolves.toBe("free");
			});
		},
	);

	it("drains registered writes after callback failure and preserves the failure", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "failure.lock");
			const started = barrier();
			const pendingIo = barrier();
			const cause = new Error("Callback failed");
			const locks = new KernelLocks();
			const work = locks.withLock(path, {}, (scope) => {
				void scope.track(() => pendingIo.promise);
				started.resolve();
				return Promise.reject(cause);
			});
			await started.promise;
			await expect(new KernelLocks().probe(path)).resolves.toBe("held");
			pendingIo.resolve();
			await expect(work).rejects.toBe(cause);
			await expect(locks.probe(path)).resolves.toBe("free");
		});
	});

	it.each(trackedFailureCallbacks)("preserves a single $kind tracked failure after draining", async ({ run }) => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "tracked-single.lock");
			const primary = new Error("Tracked write failed");
			const locks = new KernelLocks();
			const started = barrier();
			const tail = barrier();
			const outcome = rejection(
				locks.withLock(path, {}, (scope) => {
					void scope.track(() => tail.promise);
					started.resolve();
					return run(scope, primary);
				}),
			);
			try {
				await started.promise;
				await expect(new KernelLocks().probe(path)).resolves.toBe("held");
				tail.resolve();
				await expect(outcome).resolves.toBe(primary);
				await expect(new KernelLocks().probe(path)).resolves.toBe("free");
				await expect(locks.withLock(path, { waitMs: 0 }, () => Promise.resolve("reacquired"))).resolves.toBe(
					"reacquired",
				);
			} finally {
				tail.resolve();
			}
		});
	});

	it.each(trackedFailureCallbacks)(
		"preserves a single $kind tracked failure when release also fails",
		async ({ run }) => {
			await temporaryDirectory(async (directory) => {
				const path = join(directory, "tracked-release.lock");
				const primary = new Error("Tracked write failed");
				const release = new Error("Release failed");
				const locks = new KernelLocks();
				const restore = failLockCloseOnce(locks, release);
				const started = barrier();
				const tail = barrier();
				const outcome = rejection(
					locks.withLock(path, {}, (scope) => {
						void scope.track(() => tail.promise);
						started.resolve();
						return run(scope, primary);
					}),
				);
				try {
					await started.promise;
					await expect(new KernelLocks().probe(path)).resolves.toBe("held");
					tail.resolve();
					expectFailures(await outcome, [primary, release]);
					await expect(new KernelLocks().probe(path)).resolves.toBe("free");
					await expect(locks.withLock(path, { waitMs: 0 }, () => Promise.resolve("reacquired"))).resolves.toBe(
						"reacquired",
					);
				} finally {
					tail.resolve();
					restore();
				}
			});
		},
	);

	it.each([
		{ kind: "successful", run: (_scope: Readonly<LockScope>, _failure: Readonly<Error>) => Promise.resolve() },
		...trackedFailureCallbacks,
	])("reports distinct tracked failures once ($kind callback)", async ({ run }) => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "tracked-multiple.lock");
			const first = new Error("Tracked write failed");
			const second = new Error("Tracked write failed");
			const locks = new KernelLocks();
			const started = barrier();
			const tail = barrier();
			const outcome = rejection(
				locks.withLock(path, {}, (scope) => {
					void scope.track(() => Promise.reject(first));
					void scope.track(() => Promise.reject(second));
					void scope.track(() => Promise.reject(first));
					void scope.track(() => tail.promise);
					started.resolve();
					return run(scope, first);
				}),
			);
			try {
				await started.promise;
				await expect(new KernelLocks().probe(path)).resolves.toBe("held");
				tail.resolve();
				expectFailures(await outcome, [first, second]);
				await expect(new KernelLocks().probe(path)).resolves.toBe("free");
				await expect(locks.withLock(path, { waitMs: 0 }, () => Promise.resolve("reacquired"))).resolves.toBe(
					"reacquired",
				);
			} finally {
				tail.resolve();
			}
		});
	});

	it("keeps a caller-authored aggregate intact when tracked failures are combined", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "caller-aggregate.lock");
			const inner = new Error("Caller failure");
			const primary = new AggregateError([inner], "Caller aggregate", { cause: inner });
			const secondary = new Error("Other write failed");
			const locks = new KernelLocks();
			const outcome = rejection(
				locks.withLock(path, {}, (scope) => {
					void scope.track(() => Promise.reject(secondary));
					return scope.track(() => Promise.reject(primary));
				}),
			);
			expectFailures(await outcome, [primary, secondary]);
			expect(primary.errors).toStrictEqual([inner]);
			expect(primary.cause).toBe(inner);
			await expect(new KernelLocks().probe(path)).resolves.toBe("free");
			await expect(locks.withLock(path, { waitMs: 0 }, () => Promise.resolve("reacquired"))).resolves.toBe(
				"reacquired",
			);
		});
	});

	it("preserves callback and tracked I/O failures together with the callback as primary", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "both.lock");
			const callbackFailure = new Error("Callback failed");
			const ioFailure = new Error("Write failed");
			const locks = new KernelLocks();
			const work = locks.withLock(path, {}, (scope) => {
				void scope.track(() => Promise.reject(ioFailure));
				return Promise.reject(callbackFailure);
			});
			expectFailures(await rejection(work), [callbackFailure, ioFailure]);
			await expect(new KernelLocks().probe(path)).resolves.toBe("free");
			await expect(locks.withLock(path, { waitMs: 0 }, () => Promise.resolve("reacquired"))).resolves.toBe(
				"reacquired",
			);
		});
	});

	it("preserves a foreign callback Error before revoked tracked I/O in the aggregate", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "foreign-and-revoked.lock");
			const primary: unknown = runInNewContext('new Error("Callback failed")');
			const { proxy, revoke } = Proxy.revocable({}, {});
			revoke();
			const secondary: unknown = proxy;
			const locks = new KernelLocks();
			const { error, callback, tracked, members } = callbackAndTrackedFailure(
				await rejection(
					locks.withLock(path, {}, (scope) => {
						void scope.track(() => {
							throw secondary;
						});
						throw primary;
					}),
				),
			);
			expect({
				name: error.name,
				message: error.message,
				causeIsPrimary: error.cause === primary,
				members,
				callbackIsPrimary: callback === primary,
				tracked: {
					name: tracked.name,
					message: tracked.message,
					causeIsOriginal: tracked.cause === secondary,
				},
			}).toStrictEqual({
				name: "AggregateError",
				message: "Lock callback and tracked I/O failed",
				causeIsPrimary: true,
				members: 2,
				callbackIsPrimary: true,
				tracked: {
					name: "Error",
					message: "Non-error thrown by filesystem operation",
					causeIsOriginal: true,
				},
			});
			expect(error.cause).toBe(primary);
			expect(callback).toBe(primary);
			expect(tracked.cause).toBe(secondary);
			await expect(locks.probe(path)).resolves.toBe("free");
		});
	});

	it("reports failed tracked I/O and still releases ownership", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "io.lock");
			const cause = new Error("Write failed");
			const locks = new KernelLocks();
			const work = locks.withLock(path, {}, (scope) => {
				void scope.track(() => Promise.reject(cause));
				return Promise.resolve();
			});
			await expect(work).rejects.toBe(cause);
			await expect(locks.probe(path)).resolves.toBe("free");
		});
	});

	it("loads native locking and excludes an independently opened descriptor", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "stable.lock");
			const first = await open(path, "a+");
			const second = await open(path, "a+");
			try {
				expect([native.tryLock(first.fd), native.tryLock(second.fd)]).toStrictEqual([true, false]);
				await first.close();
				expect(native.tryLock(second.fd)).toBe(true);
			} finally {
				await first.close();
				await second.close();
			}
		});
	});

	it("sequences callbacks and preserves the lock inode across independent managers", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "stable.lock");
			const locks = new KernelLocks();
			const held = await locks.acquire(path);
			const before = await stat(path);
			await expect(new KernelLocks().probe(path)).resolves.toBe("held");
			await expect(locks.acquire(path, { waitMs: 0 })).rejects.toBeInstanceOf(LockTimeoutError);
			await held.close();
			await locks.withLock(path, {}, () => Promise.resolve());
			const after = await stat(path);
			expect({ inode: after.ino, device: after.dev }).toStrictEqual({ inode: before.ino, device: before.dev });
			await expect(locks.probe(path)).resolves.toBe("free");
		});
	});

	it("cancels waiting and removes the cancelled turn without blocking later work", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "wait.lock");
			const locks = new KernelLocks();
			const held = await locks.acquire(path);
			const controller = new AbortController();
			const waiting = locks.acquire(path, { signal: controller.signal });
			controller.abort();
			await expect(waiting).rejects.toBeInstanceOf(LockCancelledError);
			await held.close();
			await locks.withLock(path, {}, () => Promise.resolve());
		});
	});

	it("keeps ownership after cancellation until callback and registered I/O drain", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "drain.lock");
			const started = barrier();
			const callback = barrier();
			const pendingIo = barrier();
			const controller = new AbortController();
			const locks = new KernelLocks();
			const work = locks.withLock(path, { signal: controller.signal }, async (scope) => {
				void scope.track(async () => {
					await pendingIo.promise;
					await writeFile(join(directory, "written"), "committed");
				});
				started.resolve();
				await callback.promise;
			});
			await started.promise;
			controller.abort();
			await expect(new KernelLocks().probe(path)).resolves.toBe("held");
			callback.resolve();
			await expect(new KernelLocks().probe(path)).resolves.toBe("held");
			pendingIo.resolve();
			await work;
			await expect(readFile(join(directory, "written"), "utf8")).resolves.toBe("committed");
			await expect(locks.probe(path)).resolves.toBe("free");
		});
	});

	it("preserves typed native and filesystem errors as causes", async () => {
		await temporaryDirectory(async (directory) => {
			await expect(new KernelLocks().acquire(directory)).rejects.toBeInstanceOf(StorageIoError);
		});
	});
});
