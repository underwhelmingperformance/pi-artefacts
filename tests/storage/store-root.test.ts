import { fork } from "node:child_process";
import { once } from "node:events";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rename,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";

import { describe, expect, it, vi } from "vitest";

import { InvalidStorePathError, StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { readAtomicText } from "../../src/storage/atomic-file.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import {
	ForeignRuntimeAdmissionError,
	LeaseClosedError,
	StorageIoError,
	UnsupportedFilesystemError,
} from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLock, KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { PublicationConnection } from "../../src/storage/publication-connection.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { withClosedHandle } from "../../src/storage/sealed-tree-io.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import type { StoreRootDirectoryIo } from "../../src/storage/store-root.ts";
import { allocation, operation } from "../domain/storage-model-fixtures.ts";
import { createTestProcess } from "../harness/process.ts";
import { createInput, createProposal, CreateProtocol } from "./binding-create-fixtures.ts";
import { storageIoFailure } from "./kernel-lock-fixtures.ts";

class ControlledStoreRootDirectoryIo implements StoreRootDirectoryIo {
	#failure: { readonly method: keyof StoreRootDirectoryIo; readonly path: string; readonly cause: Error } | undefined;
	#deviceMismatchPath: string | undefined;

	fail(method: keyof StoreRootDirectoryIo, path: string, cause: Readonly<Error>): void {
		this.#failure = { method, path, cause };
	}

	mismatchDevice(path: string): void {
		this.#deviceMismatchPath = path;
	}

	readonly lstat: StoreRootDirectoryIo["lstat"] = async (path) => {
		this.#checkFailure("lstat", path);
		const info = await lstat(path, { bigint: true });
		if (path !== this.#deviceMismatchPath) {
			return info;
		}
		return {
			dev: info.dev + 1n,
			ino: info.ino,
			mode: info.mode,
			nlink: info.nlink,
			isDirectory: () => info.isDirectory(),
			isFile: () => info.isFile(),
			isSymbolicLink: () => info.isSymbolicLink(),
		};
	};

	readonly mkdir: StoreRootDirectoryIo["mkdir"] = async (path, options) => {
		this.#checkFailure("mkdir", path);
		await mkdir(path, options);
	};

	readonly realpath: StoreRootDirectoryIo["realpath"] = async (path) => {
		this.#checkFailure("realpath", path);
		const canonical = await realpath(path);
		return canonical;
	};

	readonly readdir: StoreRootDirectoryIo["readdir"] = async (path) => {
		this.#checkFailure("readdir", path);
		const names = await readdir(path);
		return names;
	};

	#checkFailure(method: keyof StoreRootDirectoryIo, path: string): void {
		if (method === this.#failure?.method && path === this.#failure.path) {
			throw this.#failure.cause;
		}
	}
}

function interruptFirstWorker(method: "reserveCreate" | "read") {
	const opened: string[] = [];
	const workers = [
		() =>
			new Worker(new URL("interrupted-publication-worker.ts", import.meta.url), {
				env: {},
				execArgv: [],
				workerData: method,
			}),
	];
	const openPublications: typeof PublicationConnection.open = (database, identity, limits, locks, mode) => {
		opened.push(database.path);
		return PublicationConnection.open(database, identity, limits, locks, mode, workers.shift());
	};
	return { opened, openPublications };
}

async function temporaryDirectory(test: (directory: string) => Promise<void>): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "artefacts-store-"));
	try {
		await test(directory);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

async function aggregateFailure(pending: Promise<unknown>): Promise<AggregateError> {
	try {
		await pending;
	} catch (error) {
		if (error instanceof AggregateError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected an aggregate failure");
}

function expectBootstrapFailure(actual: unknown, expected: Readonly<AtomicFileError | UnsafeStoreEntryError>): void {
	if (!(actual instanceof AtomicFileError || actual instanceof UnsafeStoreEntryError)) {
		throw new Error("Expected the typed bootstrap failure", { cause: actual });
	}
	expect({ type: actual.constructor, path: actual.path }).toStrictEqual({
		type: expected.constructor,
		path: expected.path,
	});
	expect(actual.cause).toBe(expected.cause);
}

async function expectReleased(locks: KernelLocks, path: string): Promise<void> {
	await expect(new KernelLocks().probe(path)).resolves.toBe("free");
	const before = await stat(path);
	const reacquired = await locks.acquire(path, { waitMs: 0 });
	await reacquired.close();
	const after = await stat(path);
	expect(after.ino).toBe(before.ino);
}

async function bootstrapFailureIo(
	stage: "read" | "install" | "directories",
	directory: string,
	cause: Readonly<Error>,
): Promise<{ readonly io: AtomicFileIo; readonly expected: AtomicFileError | UnsafeStoreEntryError }> {
	const identityPath = join(directory, "identity.json");
	if (stage === "read") {
		await writeFile(identityPath, JSON.stringify({ schemaVersion: 1, storageId: operation.storageId }));
		return {
			io: { ...nodeAtomicFileIo, open: () => Promise.reject(cause) },
			expected: new AtomicFileError("io", identityPath, { cause }),
		};
	}
	if (stage === "install") {
		return {
			io: { ...nodeAtomicFileIo, rename: () => Promise.reject(cause) },
			expected: new AtomicFileError("io", identityPath, { cause }),
		};
	}
	return {
		io: {
			...nodeAtomicFileIo,
			rename: async (source, destination) => {
				await nodeAtomicFileIo.rename(source, destination);
				await mkdir(join(directory, "caches"), { mode: 0o755 });
				await chmod(join(directory, "caches"), 0o755);
			},
		},
		expected: new UnsafeStoreEntryError(join(directory, "caches")),
	};
}

function postLeaseFailureProvider(
	locks: KernelLocks,
	directory: string,
	acquired: (path: string) => void | Promise<void>,
	close: (lock: KernelLock) => Promise<void>,
): KernelLockProvider {
	return {
		probe: (path) => locks.probe(path),
		acquire: async (path, options) => {
			const lock = await locks.acquire(path, options);
			if (dirname(path) !== join(directory, "leases")) {
				return lock;
			}
			await acquired(path);
			return {
				run: (callback, signal) => lock.run(callback, signal),
				close: () => close(lock),
			};
		},
	};
}

function expectValidationFailure(actual: unknown, primary: Readonly<UnsafeStoreEntryError>): void {
	if (!(actual instanceof UnsafeStoreEntryError)) {
		throw new Error("Expected the actual unsafe entry error", { cause: actual });
	}
	expect({ path: actual.path, cause: actual.cause }).toStrictEqual({ path: primary.path, cause: undefined });
}

describe("admitted store roots", () => {
	it.each(["lstat", "mkdir", "realpath", "readdir"] as const)(
		"preserves directory %s failure causes during open",
		async (method) => {
			await temporaryDirectory(async (configured) => {
				const directory = await realpath(configured);
				const cause = new Error(`${method} failed`);
				const directoryIo = new ControlledStoreRootDirectoryIo();
				directoryIo.fail(method, directory, cause);
				const error = await storageIoFailure(StoreRoot.open(directory, { directoryIo }));
				expect(error).toStrictEqual(new StorageIoError(directory, cause));
				expect(error.cause).toBe(cause);
			});
		},
	);

	it.each([
		{ entry: "root", name: "." },
		{ entry: "managed", name: "caches" },
	])("retains instance-local metadata for $entry verification without affecting another open", async ({ name }) => {
		await temporaryDirectory(async (configured) => {
			const directory = await realpath(configured);
			const target = join(directory, name);
			const primary = new UnsafeStoreEntryError(target);
			const directoryIo = new ControlledStoreRootDirectoryIo();
			const controlled = await StoreRoot.open(directory, { directoryIo });
			const independent = await StoreRoot.open(directory);
			try {
				await expect(controlled.run(() => Promise.resolve({ admitted: true }))).resolves.toStrictEqual({
					admitted: true,
				});
				directoryIo.fail("lstat", target, primary);
				const callback = vi.fn<() => Promise<{ admitted: boolean }>>(() => Promise.resolve({ admitted: true }));
				const rejected = controlled.run(callback);
				const unaffected = independent.run(() => Promise.resolve({ admitted: true }));
				await expect(Promise.allSettled([rejected, unaffected])).resolves.toStrictEqual([
					{ status: "rejected", reason: primary },
					{ status: "fulfilled", value: { admitted: true } },
				]);
				await expect(rejected).rejects.toBe(primary);
				expect(callback).not.toHaveBeenCalled();
			} finally {
				await Promise.all([controlled.close(), independent.close()]);
			}
		});
	});

	it("does not probe app-data metadata on shared store admission", async () => {
		await temporaryDirectory(async (directory) => {
			const directoryIo = new ControlledStoreRootDirectoryIo();
			const root = await StoreRoot.open(directory, { directoryIo });
			try {
				directoryIo.fail("lstat", root.paths.appData, new Error("App-data stat during shared work"));
				await expect(root.run(() => Promise.resolve("ordinary work"))).resolves.toBe("ordinary work");
			} finally {
				await root.close();
			}
		});
	});

	it.each(["read", "install", "directories"] as const)(
		"preserves the actual bootstrap %s error and release error after releasing the real lock",
		async (stage) => {
			await temporaryDirectory(async (configured) => {
				const directory = await realpath(configured);
				const locks = new KernelLocks();
				const bootstrapPath = join(directory, "bootstrap.lock");
				const cause = new Error("identity I/O failed");
				const releaseError = new Error("bootstrap release failed");
				const { io, expected } = await bootstrapFailureIo(stage, directory, cause);
				const primaries: unknown[] = [];
				let closes = 0;
				const close = async (lock: KernelLock): Promise<void> => {
					await lock.close();
					closes += 1;
					throw releaseError;
				};
				const provider: KernelLockProvider = {
					probe: (path) => locks.probe(path),
					acquire: async (path, options) => {
						const lock = await locks.acquire(path, options);
						return {
							run: (callback, signal) =>
								lock.run(callback, signal).catch((error: unknown) => {
									primaries.push(error);
									throw error;
								}),
							close: () => close(lock),
						};
					},
				};
				const error = await aggregateFailure(StoreRoot.open(directory, { locks: provider, identityIo: io }));
				expect(error).toStrictEqual(
					new AggregateError([expected, releaseError], "Store bootstrap and lock release failed", {
						cause: expected,
					}),
				);
				expect(error.errors[0]).toBe(primaries[0]);
				expectBootstrapFailure(primaries[0], expected);
				expect(error.errors[1]).toBe(releaseError);
				expect(error.cause).toBe(primaries[0]);
				expect(closes).toBe(1);
				await expectReleased(locks, bootstrapPath);
			});
		},
	);

	it("preserves post-lease validation and release failures after a real permissions failure", async () => {
		await temporaryDirectory(async (configured) => {
			const directory = await realpath(configured);
			const locks = new KernelLocks();
			const primary = new UnsafeStoreEntryError(join(directory, "caches"));
			const releaseError = new Error("runtime lease release failed");
			let leasePath = "";
			let closes = 0;
			const close = async (lock: KernelLock): Promise<void> => {
				await lock.close();
				closes += 1;
				throw releaseError;
			};
			const provider = postLeaseFailureProvider(
				locks,
				directory,
				async (path) => {
					leasePath = path;
					await chmod(primary.path, 0o755);
				},
				close,
			);
			const error = await aggregateFailure(StoreRoot.open(directory, { locks: provider }));
			expect(error).toStrictEqual(
				new AggregateError([primary, releaseError], "Store validation and runtime lease release failed", {
					cause: primary,
				}),
			);
			expect(error.errors[1]).toBe(releaseError);
			expect(error.cause).toBe(error.errors[0]);
			expectValidationFailure(error.errors[0], primary);
			expect(closes).toBe(1);
			await expectReleased(locks, leasePath);
			await chmod(primary.path, 0o700);
			const recovered = await StoreRoot.open(directory);
			await recovered.close();
		});
	});

	it("preserves the exact injected post-lease validation error and release failure", async () => {
		await temporaryDirectory(async (configured) => {
			const directory = await realpath(configured);
			const locks = new KernelLocks();
			const primary = new UnsafeStoreEntryError(join(directory, "caches"));
			const releaseError = new Error("runtime lease release failed");
			const directoryIo = new ControlledStoreRootDirectoryIo();
			let leasePath = "";
			let closes = 0;
			const close = async (lock: KernelLock): Promise<void> => {
				await lock.close();
				closes += 1;
				throw releaseError;
			};
			const provider = postLeaseFailureProvider(
				locks,
				directory,
				(path) => {
					leasePath = path;
					directoryIo.fail("lstat", primary.path, primary);
				},
				close,
			);
			const error = await aggregateFailure(StoreRoot.open(directory, { locks: provider, directoryIo }));
			expect(error).toStrictEqual(
				new AggregateError([primary, releaseError], "Store validation and runtime lease release failed", {
					cause: primary,
				}),
			);
			expect(error.errors[1]).toBe(releaseError);
			expect(error.cause).toBe(error.errors[0]);
			expectValidationFailure(error.errors[0], primary);
			expect(error.errors[0]).toBe(primary);
			expect(closes).toBe(1);
			await expectReleased(locks, leasePath);
			await chmod(primary.path, 0o700);
			const recovered = await StoreRoot.open(directory);
			await recovered.close();
		});
	});

	it("reports bootstrap release failure alone after successful initialisation", async () => {
		await temporaryDirectory(async (configured) => {
			const directory = await realpath(configured);
			const locks = new KernelLocks();
			const releaseError = new Error("bootstrap release failed");
			const provider: KernelLockProvider = {
				probe: (path) => locks.probe(path),
				acquire: async (path, options) => {
					const lock = await locks.acquire(path, options);
					return {
						run: (callback, signal) => lock.run(callback, signal),
						close: async () => {
							await lock.close();
							throw releaseError;
						},
					};
				},
			};
			await expect(Promise.allSettled([StoreRoot.open(directory, { locks: provider })])).resolves.toStrictEqual([
				{ status: "rejected", reason: releaseError },
			]);
			await expectReleased(locks, join(directory, "bootstrap.lock"));
			const installed: unknown = JSON.parse(await readFile(join(directory, "identity.json"), "utf8"));
			const recovered = await StoreRoot.open(directory);
			try {
				expect(recovered.identity).toStrictEqual(installed);
			} finally {
				await recovered.close();
			}
		});
	});

	it("reports callback and runtime release failures to their respective callers after real release", async () => {
		await temporaryDirectory(async (configured) => {
			const directory = await realpath(configured);
			const locks = new KernelLocks();
			const primary = new Error("callback failed");
			const releaseError = new Error("runtime release failed");
			const provider = postLeaseFailureProvider(
				locks,
				directory,
				() => Promise.resolve(),
				async (lock) => {
					await lock.close();
					throw releaseError;
				},
			);
			const root = await StoreRoot.open(directory, { locks: provider });
			const work = root.run(() => Promise.reject(primary));
			const closing = root.close();
			await expect(Promise.allSettled([work, closing])).resolves.toStrictEqual([
				{ status: "rejected", reason: primary },
				{ status: "rejected", reason: releaseError },
			]);
			await expect(work).rejects.toBe(primary);
			await expect(closing).rejects.toBe(releaseError);
			await expectReleased(locks, join(root.paths.leases, `runtime-${root.leaseId}.lock`));
		});
	});

	it("retains the bootstrap lock while the first identity is being initialised", async () => {
		await temporaryDirectory(async (directory) => {
			const locks = new KernelLocks();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const waiting = Promise.withResolvers<void>();
			const firstProvider: KernelLockProvider = {
				probe: (path) => locks.probe(path),
				acquire: async (path, options) => {
					const lock = await locks.acquire(path, options);
					entered.resolve();
					await release.promise;
					return lock;
				},
			};
			const contender = new KernelLocks();
			const secondProvider: KernelLockProvider = {
				probe: (path) => contender.probe(path),
				acquire: (path, options) => {
					waiting.resolve();
					return contender.acquire(path, options);
				},
			};
			const firstOpen = StoreRoot.open(directory, { locks: firstProvider });
			await entered.promise;
			const secondOpen = StoreRoot.open(directory, { locks: secondProvider });
			await waiting.promise;
			await expect(lstat(join(directory, "identity.json"))).rejects.toMatchObject({ code: "ENOENT" });
			release.resolve();
			const [first, second] = await Promise.all([firstOpen, secondOpen]);
			try {
				expect(first.identity).toStrictEqual(second.identity);
			} finally {
				await Promise.all([first.close(), second.close()]);
			}
		});
	});

	it("canonicalises configured aliases while keeping distinct roots independent", async () => {
		await temporaryDirectory(async (directory) => {
			const target = join(directory, "target");
			const alias = join(directory, "alias");
			await mkdir(target, { mode: 0o700 });
			await symlink(target, alias);
			const [first, second, other] = await Promise.all([
				StoreRoot.open(target),
				StoreRoot.open(alias),
				StoreRoot.open(join(directory, "other")),
			]);
			try {
				expect({ path: second.path, identity: second.identity }).toStrictEqual({
					path: first.path,
					identity: first.identity,
				});
				expect(first.identity.storageId).not.toBe(other.identity.storageId);
			} finally {
				await Promise.all([first.close(), second.close(), other.close()]);
			}
		});
	});

	it("preserves filesystem probe errors as typed I/O causes", async () => {
		await temporaryDirectory(async (directory) => {
			const cause = new Error("probe failure");
			const error = await storageIoFailure(StoreRoot.open(directory, { probe: () => Promise.reject(cause) }));
			expect(error).toBeInstanceOf(StorageIoError);
			expect(error.cause).toBe(cause);
		});
	});

	it("rejects an ordinary file as the configured root", async () => {
		await temporaryDirectory(async (directory) => {
			const path = join(directory, "file");
			await writeFile(path, "keep");
			await expect(StoreRoot.open(path)).rejects.toBeInstanceOf(UnsafeStoreEntryError);
			await expect(readFile(path, "utf8")).resolves.toBe("keep");
		});
	});

	it("rejects public root permissions without changing them", async () => {
		await temporaryDirectory(async (directory) => {
			await chmod(directory, 0o755);
			await expect(StoreRoot.open(directory)).rejects.toBeInstanceOf(UnsafeStoreEntryError);
			const info = await stat(directory);
			expect(info.mode & 0o777).toBe(0o755);
		});
	});

	it("creates a canonical private namespace and retains identity and bootstrap inode across concurrent opens and restart", async () => {
		await temporaryDirectory(async (parent) => {
			const directory = join(parent, "new", "store");
			const [first, second] = await Promise.all([StoreRoot.open(directory), StoreRoot.open(directory)]);
			try {
				expect(first.path).toBe(await realpath(directory));
				expect(first.identity).toStrictEqual(second.identity);
				const snapshot = first.identity;
				Object.assign(snapshot, { storageId: "mutated" });
				expect(first.identity).toStrictEqual(second.identity);
				const permissions = await stat(first.paths.locks);
				expect(permissions.mode & 0o777).toBe(0o700);
				const bootstrap = await stat(join(first.path, "bootstrap.lock"));
				await first.close();
				const restarted = await StoreRoot.open(directory);
				try {
					expect(restarted.identity).toStrictEqual(second.identity);
					const restartedBootstrap = await stat(join(first.path, "bootstrap.lock"));
					expect(restartedBootstrap.ino).toBe(bootstrap.ino);
				} finally {
					await restarted.close();
				}
			} finally {
				await first.close();
				await second.close();
			}
		});
	});

	it("shares permanent identity between independent processes", async () => {
		await temporaryDirectory(async (directory) => {
			const children = [0, 1].map(() =>
				createTestProcess(() => fork(new URL("store-root-owner.ts", import.meta.url), [directory], { execArgv: [] })),
			);
			const exits = children.map((child) => once(child, "exit"));
			try {
				const messages = await Promise.all(children.map((child) => once(child, "message")));
				expect(messages[0]).toStrictEqual(messages[1]);
				const root = await StoreRoot.open(directory);
				try {
					expect(messages[0]).toStrictEqual([root.identity, undefined]);
				} finally {
					await root.close();
				}
			} finally {
				children.forEach((child) => {
					child.send("close");
				});
				await Promise.all(exits);
			}
		});
	});

	it.each(["relative", "", "/tmp/invalid\u0000root"])("rejects invalid explicit root %j", async (directory) => {
		await expect(StoreRoot.open(directory)).rejects.toBeInstanceOf(InvalidStorePathError);
	});

	it("rejects unsupported filesystems before creating the requested root", async () => {
		await temporaryDirectory(async (directory) => {
			const target = join(directory, "new");
			await expect(
				StoreRoot.open(target, { probe: () => Promise.resolve({ platform: "linux", filesystem: "nfs" }) }),
			).rejects.toBeInstanceOf(UnsupportedFilesystemError);
			await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
		});
	});

	it.each([
		"locks",
		"database",
		"artefacts",
		"operations",
		"leases",
		"libraries",
		"drafts",
		"temporary",
		"trash",
		"exports",
		"caches",
	])("rejects managed namespace symlinks: %s", async (name) => {
		await temporaryDirectory(async (directory) => {
			await temporaryDirectory(async (outside) => {
				const root = await StoreRoot.open(directory);
				await root.close();
				await rm(join(root.path, name), { recursive: true });
				await symlink(outside, join(root.path, name));
				await expect(StoreRoot.open(directory)).rejects.toBeInstanceOf(UnsafeStoreEntryError);
			});
		});
	});

	it.each(["{", JSON.stringify({ schemaVersion: 2, storageId: "bad" }), "null"])(
		"fails closed without replacing corrupt identity %s",
		async (text) => {
			await temporaryDirectory(async (directory) => {
				await writeFile(join(directory, "identity.json"), text);
				await expect(StoreRoot.open(directory)).rejects.toBeInstanceOf(StorageRecordError);
				await expect(readFile(join(directory, "identity.json"), "utf8")).resolves.toBe(text);
			});
		},
	);

	it("rejects unrelated contents and managed data without an identity without deleting either", async () => {
		await temporaryDirectory(async (directory) => {
			await writeFile(join(directory, "unrelated.txt"), "keep");
			await expect(StoreRoot.open(directory)).rejects.toBeInstanceOf(UnsafeStoreEntryError);
			await expect(readFile(join(directory, "unrelated.txt"), "utf8")).resolves.toBe("keep");
			await expect(lstat(join(directory, "identity.json"))).rejects.toMatchObject({ code: "ENOENT" });
		});
	});

	it.each(["artefacts", "app-data", "database"])(
		"does not re-identify a store whose identity is missing with %s",
		async (name) => {
			await temporaryDirectory(async (directory) => {
				const managed = join(await realpath(directory), name);
				const evidence = join(managed, "evidence");
				await mkdir(managed, { mode: 0o700 });
				await writeFile(evidence, "keep");
				await expect(StoreRoot.open(directory)).rejects.toStrictEqual(new UnsafeStoreEntryError(managed));
				await expect(readFile(evidence, "utf8")).resolves.toBe("keep");
			});
		},
	);

	it.each(Array.from({ length: 13 }, (_value, index) => index))(
		"recovers partial directory initialisation after %i managed directories with its installed identity",
		async (count) => {
			await temporaryDirectory(async (directory) => {
				const identity = { schemaVersion: 1, storageId: "11111111-1111-4111-8111-111111111111" };
				await writeFile(join(directory, "identity.json"), JSON.stringify(identity));
				const names = [
					"database",
					"artefacts",
					"app-data",
					"drafts",
					"libraries",
					"operations",
					"exports",
					"caches",
					"temporary",
					"trash",
					"locks",
					"leases",
				];
				await Promise.all(names.slice(0, count).map((name) => mkdir(join(directory, name), { mode: 0o700 })));
				const root = await StoreRoot.open(directory);
				try {
					expect(root.identity).toStrictEqual(identity);
				} finally {
					await root.close();
				}
			});
		},
	);

	it("retries a failed identity installation without replacing its bootstrap lock inode", async () => {
		await temporaryDirectory(async (directory) => {
			const cause = new Error("rename failed");
			await expect(
				StoreRoot.open(directory, { identityIo: { ...nodeAtomicFileIo, rename: () => Promise.reject(cause) } }),
			).rejects.toBeInstanceOf(AtomicFileError);
			const before = await stat(join(directory, "bootstrap.lock"));
			await expect(lstat(join(directory, "identity.json"))).rejects.toMatchObject({ code: "ENOENT" });
			const root = await StoreRoot.open(directory);
			await root.close();
			const after = await stat(join(directory, "bootstrap.lock"));
			expect(after.ino).toBe(before.ino);
		});
	});

	it("recovers the installed identity after failure between identity rename and directory setup", async () => {
		await temporaryDirectory(async (directory) => {
			const cause = new Error("lost rename response");
			await expect(
				StoreRoot.open(directory, {
					identityIo: {
						...nodeAtomicFileIo,
						rename: async (source, destination) => {
							await nodeAtomicFileIo.rename(source, destination);
							throw cause;
						},
					},
				}),
			).rejects.toBeInstanceOf(AtomicFileError);
			const text = await readFile(join(directory, "identity.json"), "utf8");
			const installed: unknown = JSON.parse(text);
			const root = await StoreRoot.open(directory);
			try {
				expect(root.identity).toStrictEqual(installed);
			} finally {
				await root.close();
			}
		});
	});

	it("leaves uncommitted identity staging bytes untouched when recovering before rename", async () => {
		await temporaryDirectory(async (directory) => {
			const temporary = join(directory, ".atomic-11111111-1111-4111-8111-111111111111.tmp");
			await writeFile(temporary, "partial staging bytes");
			const root = await StoreRoot.open(directory);
			await root.close();
			await expect(readFile(temporary, "utf8")).resolves.toBe("partial staging bytes");
		});
	});

	it("refuses symlink/nonregular identity and bootstrap lock records", async () => {
		await temporaryDirectory(async (directory) => {
			await mkdir(join(directory, "identity.json"));
			await expect(StoreRoot.open(directory)).rejects.toBeInstanceOf(UnsafeStoreEntryError);
			await rm(join(directory, "identity.json"), { recursive: true });
			await writeFile(join(directory, "bootstrap.lock"), "unchanged");
			await symlink(join(directory, "bootstrap.lock"), join(directory, "identity.json"));
			await expect(StoreRoot.open(directory)).rejects.toBeInstanceOf(UnsafeStoreEntryError);
			await expect(readFile(join(directory, "bootstrap.lock"), "utf8")).resolves.toBe("unchanged");
		});
	});

	it("derives validated artefact/version/operation/lock paths and checks embedded storage scope", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			try {
				const key = { ...operation, storageId: root.identity.storageId };
				expect(root.artefactPaths(allocation.ref.artefactId)).toStrictEqual({
					directory: join(root.paths.artefacts, allocation.ref.artefactId),
					versions: join(root.paths.artefacts, allocation.ref.artefactId, "versions"),
					lock: join(root.paths.locks, `artefact-${allocation.ref.artefactId}.lock`),
				});
				expect(root.operationPaths(key)).toStrictEqual(root.operationPaths({ ...key }));
				expect(root.operationPaths(key)).not.toStrictEqual(root.operationPaths({ ...key, sessionId: "other" }));
			} finally {
				await root.close();
			}
		});
	});

	it("rejects mismatched operation scope and unsafe identifiers before deriving paths", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			try {
				const key = { ...operation, storageId: root.identity.storageId };
				expect(() => root.operationPaths({ ...key, storageId: "22222222-2222-4222-8222-222222222222" })).toThrow(
					StorageRecordError,
				);
				expect(() => root.artefactPaths("../escape")).toThrow(StorageRecordError);
				expect(() => root.versionPath({ ...allocation.ref, version: 0 })).toThrow(StorageRecordError);
				expect(root.versionPath(allocation.ref)).toBe(
					join(root.paths.artefacts, allocation.ref.artefactId, "versions", "1"),
				);
			} finally {
				await root.close();
			}
		});
	});

	it("shares one lazily opened publication database across concurrent and later admissions", async () => {
		await temporaryDirectory(async (directory) => {
			const opened: string[] = [];
			const root = await StoreRoot.open(directory, {
				openPublications: (...args) => {
					opened.push(args[0].path);
					return PublicationConnection.open(...args);
				},
			});
			try {
				const info = await stat(root.paths.database);
				expect({ mode: info.mode & 0o777, files: await readdir(root.paths.database) }).toStrictEqual({
					mode: 0o700,
					files: [],
				});
				const read = () =>
					root.run((scope) => root.publications(scope).versions({ artefactId: allocation.ref.artefactId }));
				const [first, second] = await Promise.all([read(), read()]);
				const later = await read();
				expect({ opened, first, second, later }).toStrictEqual({
					opened: [root.paths.database],
					first: { items: [] },
					second: { items: [] },
					later: { items: [] },
				});
			} finally {
				await root.close();
			}
		});
	});

	it("reports an interrupted write and shares a replacement worker for later requests", async () => {
		await temporaryDirectory(async (directory) => {
			const { opened, openPublications } = interruptFirstWorker("reserveCreate");
			const root = await StoreRoot.open(directory, { openPublications });
			try {
				const proposal = createProposal(undefined, root.identity.storageId);
				const reserve = () => root.run((scope) => root.publications(scope).reserveCreate(proposal));
				const read = () => root.run((scope) => root.publications(scope).read(proposal.operation));
				await expect(reserve()).rejects.toThrow("Publication worker exited with status 1");
				const results = await Promise.all([read(), read()]);
				expect({ opened, results }).toStrictEqual({
					opened: [root.paths.database, root.paths.database],
					results: [undefined, undefined],
				});
				await expect(reserve()).resolves.toStrictEqual(proposal);
			} finally {
				await root.close();
			}
		});
	});

	it("recovers the committed receipt when the worker exits during the first lookup", async () => {
		await temporaryDirectory(async (directory) => {
			const input = createInput();
			const original = await StoreRoot.open(directory);
			const result = await withClosedHandle(original, () =>
				original.run((scope) => new BindingCreates(original, new CreateProtocol()).create(input, scope)),
			);
			const { opened, openPublications } = interruptFirstWorker("read");
			const root = await StoreRoot.open(directory, { openPublications });
			try {
				const gate = new CreateProtocol();
				const replay = await root.run((scope) => new BindingCreates(root, gate).create(input, scope));
				expect({ opened, replay, consumed: gate.consumed }).toStrictEqual({
					opened: [root.paths.database, root.paths.database],
					replay: result,
					consumed: [{ origin: input.origin, result }],
				});
			} finally {
				await root.close();
			}
		});
	});

	it("rejects a replacement database file after the worker exits", async () => {
		await temporaryDirectory(async (directory) => {
			const { openPublications } = interruptFirstWorker("read");
			const root = await StoreRoot.open(directory, { openPublications });
			try {
				const proposal = createProposal(undefined, root.identity.storageId);
				const read = () => root.run((scope) => root.publications(scope).read(proposal.operation));
				await expect(read()).rejects.toThrow("Publication worker exited with status 1");
				const file = join(root.paths.database, "artefacts.sqlite");
				const moved = join(root.paths.database, "moved.sqlite");
				await rename(file, moved);
				await writeFile(file, "", { mode: 0o600 });
				await expect(read()).rejects.toStrictEqual(new UnsafeStoreEntryError(file));
				await rename(moved, file);
				await expect(read()).resolves.toBeUndefined();
			} finally {
				await root.close();
			}
		});
	});

	it("closes a replacement worker if a restore swaps the database during startup", async () => {
		await temporaryDirectory(async (directory) => {
			const { openPublications } = interruptFirstWorker("read");
			const file = join(directory, "database", "artefacts.sqlite");
			const backup = join(directory, "database", "earlier.sqlite");
			const moved = join(directory, "database", "moved.sqlite");
			const replacements: PublicationConnection[] = [];
			const open = vi
				.fn<typeof openPublications>(openPublications)
				.mockImplementationOnce(openPublications)
				.mockImplementationOnce(async (...args) => {
					await rename(file, moved);
					await rename(backup, file);
					const database = await openPublications(...args);
					replacements.push(database);
					return database;
				});
			const root = await StoreRoot.open(directory, { openPublications: open });
			try {
				const proposal = createProposal(undefined, root.identity.storageId);
				const read = () => root.run((scope) => root.publications(scope).read(proposal.operation));
				await root.run((scope) => root.publications(scope).receipts(1));
				await copyFile(file, backup);
				await root.run((scope) => root.publications(scope).reserveCreate(proposal));
				await expect(read()).rejects.toThrow("Publication worker exited with status 1");
				await expect(read()).rejects.toStrictEqual(
					new UnsafeStoreEntryError(join(root.paths.database, "artefacts.sqlite")),
				);
				await expect(
					Promise.allSettled(replacements.map((database) => database.read(proposal.operation))),
				).resolves.toStrictEqual([{ status: "rejected", reason: new Error("The publication database has closed") }]);
				await rename(moved, file);
				await expect(read()).resolves.toStrictEqual(proposal);
			} finally {
				await root.close();
			}
		});
	});

	it.each([
		{ missing: "ready marker", damage: (marker: string) => rm(marker), error: UnsafeStoreEntryError },
		{ missing: "schema", damage: (_marker: string, file: string) => writeFile(file, ""), error: StorageRecordError },
		{
			missing: "ready marker and schema",
			damage: (marker: string, file: string) => Promise.all([rm(marker), writeFile(file, "")]),
			error: UnsafeStoreEntryError,
		},
	])("refuses to recreate the $missing after the worker exits", async ({ damage, error }) => {
		await temporaryDirectory(async (directory) => {
			const { openPublications } = interruptFirstWorker("read");
			const root = await StoreRoot.open(directory, { openPublications });
			try {
				const proposal = createProposal(undefined, root.identity.storageId);
				const read = () => root.run((scope) => root.publications(scope).read(proposal.operation));
				await root.run((scope) => root.publications(scope).reserveCreate(proposal));
				await expect(read()).rejects.toThrow("Publication worker exited with status 1");
				const file = join(root.paths.database, "artefacts.sqlite");
				const marker = join(root.path, "database.ready");
				const original = await readFile(file);
				const contents = () => Promise.all([readFile(file), readAtomicText(root.path, "database.ready", 0)]);
				await damage(marker, file);
				const before = await contents();
				await expect(read()).rejects.toBeInstanceOf(error);
				await expect(contents()).resolves.toStrictEqual(before);
				await writeFile(file, original);
				await writeFile(marker, "", { mode: 0o600 });
				await expect(read()).resolves.toStrictEqual(proposal);
			} finally {
				await root.close();
			}
		});
	});

	it("retries publication startup after refusing an unsafe database", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			try {
				const file = join(root.paths.database, "artefacts.sqlite");
				await symlink(join(root.path, "identity.json"), file);
				const read = () =>
					root.run((scope) => root.publications(scope).versions({ artefactId: allocation.ref.artefactId }));
				await expect(read()).rejects.toStrictEqual(new UnsafeStoreEntryError(file));
				await rm(file);
				await expect(read()).resolves.toStrictEqual({ items: [] });
			} finally {
				await root.close();
			}
		});
	});

	it("recovers when the first database open failed before the schema transaction committed", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			try {
				await writeFile(join(root.paths.database, "artefacts.sqlite"), "", { mode: 0o600 });
				await expect(root.run((scope) => root.publications(scope).receipts(1))).resolves.toStrictEqual({ items: [] });
			} finally {
				await root.close();
			}
		});
	});

	it("preserves receipts if the database marker disappears", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			const input = createInput();
			const create = (store: StoreRoot) =>
				store.run((scope) => new BindingCreates(store, new CreateProtocol()).create(input, scope));
			const original = await withClosedHandle(root, () => create(root));
			await rm(join(directory, "database.ready"));
			const reopened = await StoreRoot.open(directory);
			try {
				await expect(create(reopened)).resolves.toStrictEqual(original);
			} finally {
				await reopened.close();
			}
		});
	});

	it("requires a live admission from the same store before starting the database", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			const other = await StoreRoot.open(directory);
			try {
				const expired = await root.run((scope) => Promise.resolve(scope));
				await expect(root.publications(expired).head(allocation.ref.artefactId)).rejects.toBeInstanceOf(
					LeaseClosedError,
				);
				await expect(
					other.run((scope) => root.publications(scope).head(allocation.ref.artefactId)),
				).rejects.toBeInstanceOf(ForeignRuntimeAdmissionError);
				await expect(readdir(root.paths.database)).resolves.toStrictEqual([]);
			} finally {
				await Promise.all([root.close(), other.close()]);
			}
		});
	});

	it.each([
		{ kind: "missing file", damage: (path: string) => rm(path), error: UnsafeStoreEntryError },
		{
			kind: "missing directory",
			damage: (path: string) => rm(dirname(path), { recursive: true }),
			error: UnsafeStoreEntryError,
		},
		{ kind: "truncated file", damage: (path: string) => writeFile(path, ""), error: StorageRecordError },
	])(
		"refuses to initialise a replacement publication database after reopening with a $kind",
		async ({ damage, error }) => {
			await temporaryDirectory(async (directory) => {
				const root = await StoreRoot.open(directory);
				const file = join(root.paths.database, "artefacts.sqlite");
				try {
					await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(createInput(), scope));
				} finally {
					await root.close();
				}
				await damage(file);
				const contents = () => readAtomicText(root.paths.database, "artefacts.sqlite", 0);
				const before = await contents();
				const reopened = await StoreRoot.open(directory);
				try {
					await expect(reopened.run((scope) => reopened.publications(scope).receipts(1))).rejects.toBeInstanceOf(error);
					await expect(contents()).resolves.toStrictEqual(before);
				} finally {
					await reopened.close();
				}
			});
		},
	);

	it("rejects a replacement database file between admissions", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			try {
				const read = () =>
					root.run((scope) => root.publications(scope).versions({ artefactId: allocation.ref.artefactId }));
				await expect(read()).resolves.toStrictEqual({ items: [] });
				const file = join(root.paths.database, "artefacts.sqlite");
				await rename(file, join(root.paths.database, "moved.sqlite"));
				await writeFile(file, "", { mode: 0o600 });
				await expect(read()).rejects.toStrictEqual(new UnsafeStoreEntryError(file));
			} finally {
				await root.close();
			}
		});
	});

	it("rejects a saved publication query after its admission expires while another is active", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			try {
				const expired = await root.run(async (scope) => {
					const queries = root.publications(scope);
					const read = () => queries.versions({ artefactId: allocation.ref.artefactId });
					return { read, page: await read() };
				});
				expect(expired.page).toStrictEqual({ items: [] });
				await root.run(async (scope) => {
					await expect(expired.read()).rejects.toBeInstanceOf(LeaseClosedError);
					await expect(
						root.publications(scope).versions({ artefactId: allocation.ref.artefactId }),
					).resolves.toStrictEqual({ items: [] });
				});
			} finally {
				await root.close();
			}
		});
	});

	it("admits database queries in detached work until the child scope closes", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			try {
				const child = await root.run((scope) =>
					Promise.resolve({
						pending: root.track(scope, async (admission) => {
							const queries = root.publications(admission);
							const read = () => queries.versions({ artefactId: allocation.ref.artefactId });
							return { read, page: await read() };
						}),
					}),
				);
				const { page, read } = await child.pending;
				expect(page).toStrictEqual({ items: [] });
				await expect(read()).rejects.toBeInstanceOf(LeaseClosedError);
			} finally {
				await root.close();
			}
		});
	});

	it("drains detached database startup and queries and closes the worker before releasing its lease", async () => {
		await temporaryDirectory(async (directory) => {
			const started = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const admitted = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const connections: PublicationConnection[] = [];
			const beforeRelease: PromiseSettledResult<unknown>[] = [];
			const locks = postLeaseFailureProvider(
				new KernelLocks(),
				await realpath(directory),
				() => Promise.resolve(),
				async (lock) => {
					beforeRelease.push(
						...(await Promise.allSettled(connections.map((database) => database.head(allocation.ref.artefactId)))),
					);
					await lock.close();
				},
			);
			const root = await StoreRoot.open(directory, {
				locks,
				openPublications: async (...args) => {
					started.resolve();
					await resume.promise;
					const connection = await PublicationConnection.open(...args);
					connections.push(connection);
					return connection;
				},
			});
			const work = root.run((scope) => {
				void root.publications(scope).head(allocation.ref.artefactId);
				return Promise.resolve("admitted");
			});
			const overlapping = root.run(async (scope) => {
				admitted.resolve();
				await finish.promise;
				return root.publications(scope).versions({ artefactId: allocation.ref.artefactId });
			});
			try {
				await Promise.all([Promise.race([started.promise, work]), Promise.race([admitted.promise, overlapping])]);
				const closing = root.close();
				await expect(root.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
				const duringStartup = await probeRuntimeLease(root.paths.leases, root.leaseId);
				resume.resolve();
				await expect(work).resolves.toBe("admitted");
				const duringUse = await probeRuntimeLease(root.paths.leases, root.leaseId);
				finish.resolve();
				await expect(overlapping).resolves.toStrictEqual({ items: [] });
				await closing;
				const afterClose = await probeRuntimeLease(root.paths.leases, root.leaseId);
				expect({ duringStartup, duringUse, beforeRelease, afterClose }).toStrictEqual({
					duringStartup: "held",
					duringUse: "held",
					beforeRelease: [{ status: "rejected", reason: new Error("The publication database has closed") }],
					afterClose: "free",
				});
			} finally {
				resume.resolve();
				finish.resolve();
				await Promise.allSettled([work, overlapping, root.close()]);
			}
		});
	});

	it("keeps its lease until admitted callbacks and detached registered I/O drain", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			const started = Promise.withResolvers<void>();
			const write = Promise.withResolvers<void>();
			const work = root.run((scope) => {
				void scope.track(() => write.promise);
				started.resolve();
				return Promise.resolve({ committed: true });
			});
			await started.promise;
			const closing = root.close();
			await expect(root.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
			await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
			write.resolve();
			await expect(work).resolves.toStrictEqual({ committed: true });
			await closing;
			await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
		});
	});

	it.each(["libraries", "identity.json"])("rejects a managed child on a different device: %s", async (name) => {
		await temporaryDirectory(async (directory) => {
			const initial = await StoreRoot.open(directory);
			await initial.close();
			const target = join(initial.path, name);
			const directoryIo = new ControlledStoreRootDirectoryIo();
			directoryIo.mismatchDevice(target);
			await expect(StoreRoot.open(directory, { directoryIo })).rejects.toStrictEqual(new UnsafeStoreEntryError(target));
		});
	});

	it("drains tracked writes after callback rejection and preserves both typed errors", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			const started = Promise.withResolvers<void>();
			const write = Promise.withResolvers<void>();
			const callbackError = new Error("callback failed");
			const writeError = new Error("write failed");
			const work = root.run((scope) => {
				void scope.track(() => write.promise);
				started.resolve();
				return Promise.reject(callbackError);
			});
			const observed = Promise.allSettled([work]);
			await started.promise;
			const closing = root.close();
			await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
			write.reject(writeError);
			await expect(observed).resolves.toStrictEqual([
				{
					status: "rejected",
					reason: new AggregateError([callbackError, writeError], "Lock callback and tracked I/O failed", {
						cause: callbackError,
					}),
				},
			]);
			await closing;
			await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
		});
	});

	it("admits concurrent lifetime callbacks without treating the lease as a mutation mutex", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const release = Promise.withResolvers<void>();
			const work = entered.map((barrier) =>
				root.run(async () => {
					barrier.resolve();
					await release.promise;
					return "finished";
				}),
			);
			await Promise.all(entered.map((barrier) => barrier.promise));
			const closing = root.close();
			await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
			release.resolve();
			await expect(Promise.all(work)).resolves.toStrictEqual(["finished", "finished"]);
			await closing;
		});
	});

	it("rejects replaced managed directories before running ordinary work", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory);
			try {
				await rename(root.paths.operations, join(directory, "moved"));
				await mkdir(root.paths.operations, { mode: 0o700 });
				await expect(root.run(() => Promise.resolve("not admitted"))).rejects.toBeInstanceOf(UnsafeStoreEntryError);
			} finally {
				await root.close();
			}
		});
	});

	it("rejects oversized and invalid UTF-8 identity bytes without replacing them", async () => {
		await temporaryDirectory(async (directory) => {
			const bytes = new Uint8Array(4097);
			await writeFile(join(directory, "identity.json"), bytes);
			await expect(StoreRoot.open(directory)).rejects.toBeInstanceOf(AtomicFileError);
			await expect(readFile(join(directory, "identity.json"))).resolves.toStrictEqual(Buffer.from(bytes));
			await writeFile(join(directory, "identity.json"), new Uint8Array([255]));
			await expect(StoreRoot.open(directory)).rejects.toBeInstanceOf(AtomicFileError);
		});
	});

	it("refuses bootstrap-lock symlinks without altering the target", async () => {
		await temporaryDirectory(async (directory) => {
			const target = join(directory, "identity.json");
			await writeFile(target, "keep");
			await symlink(target, join(directory, "bootstrap.lock"));
			await expect(StoreRoot.open(directory)).rejects.toBeInstanceOf(UnsafeStoreEntryError);
			await expect(readFile(target, "utf8")).resolves.toBe("keep");
		});
	});

	it("consumes the native provider without replacing the permanent bootstrap inode", async () => {
		await temporaryDirectory(async (directory) => {
			const root = await StoreRoot.open(directory, { locks: new KernelLocks() });
			await root.close();
			const bootstrap = await stat(join(directory, "bootstrap.lock"));
			expect(bootstrap.nlink).toBe(1);
		});
	});
});
