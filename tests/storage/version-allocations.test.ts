import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";
import { once } from "node:events";
import {
	chmod,
	link,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pMap from "p-map";
import { describe, expect, it, vi } from "vitest";

import { parseVersionRef } from "../../src/api/identifiers.ts";
import { fixedDataFields } from "../../src/domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { decodeAllocationClaim } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { errorCause, LeaseClosedError, LockCancelledError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import {
	VERSION_ALLOCATION_LIMITS,
	VersionAllocationExhaustedError,
	VersionAllocations,
} from "../../src/storage/version-allocations.ts";
import { allocation, operation, publishedManifest } from "../domain/storage-model-fixtures.ts";
import { createTestProcess } from "../harness/process.ts";

vi.mock(import("node:fs/promises"), { spy: true });

async function temporaryStore(test: (root: StoreRoot) => Promise<void>): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "artefacts-allocations-"));
	const root = await StoreRoot.open(directory);
	try {
		await test(root);
	} finally {
		await root.close();
		await rm(directory, { recursive: true, force: true });
	}
}

async function withDeviceMismatch(path: string, test: () => Promise<void>): Promise<void> {
	const actual = await vi.importActual<{ readonly lstat: typeof lstat }>("node:fs/promises");
	vi.mocked(lstat).mockImplementation(async (...arguments_) => {
		const info = await actual.lstat(...arguments_);
		return String(arguments_[0]) === path ? Object.assign(info, { dev: Number(info.dev) + 1 }) : info;
	});
	try {
		await test();
	} finally {
		vi.mocked(lstat).mockReset();
	}
}

function key(root: StoreRoot, consumerId = "consumer"): OperationKey {
	return { ...operation, storageId: root.identity.storageId, consumerId };
}

const { artefactId } = allocation.ref;

async function message(child: Readonly<EventEmitter>): Promise<unknown> {
	const values: readonly unknown[] = await once(child, "message");
	const [value] = values;
	return value;
}

function checkedReply(reply: unknown, root: StoreRoot) {
	const record = fixedDataFields(reply, [["status", "claim"]]);
	const claim = record.get("claim");
	const fields = fixedDataFields(claim, [["schemaVersion", "ref", "operation"]]);
	const parsed = parseVersionRef(fields.get("ref"));
	if (!parsed.ok || record.get("status") !== "allocated") {
		throw new Error("Invalid child allocation");
	}
	return decodeAllocationClaim(claim, root.identity.storageId, parsed.value);
}

function interruptedIo(phase: string, cause: Readonly<Error>): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		rename: async (source, destination) => {
			if (phase === "after") {
				await nodeAtomicFileIo.rename(source, destination);
			}
			throw errorCause(cause);
		},
	};
}

function gatedClaimReads(release: Promise<void>, entered: () => void, firstRead: () => void): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				close: async () => {
					entered();
					await release;
					await handle.close();
					firstRead();
				},
			};
		},
	};
}

async function seedStaging(directory: string, count: number): Promise<readonly string[]> {
	const names = Array.from({ length: count }, (_, index) => {
		const suffix = index.toString(16).padStart(12, "0");
		return `.atomic-11111111-1111-4111-8111-${suffix}.tmp`;
	});
	await pMap(
		names,
		async (name) => {
			await writeFile(join(directory, name), "", { mode: 0o600 });
		},
		{ concurrency: 8, stopOnError: false },
	);
	return names;
}

function claimValue(root: StoreRoot, version = 2, consumerId = "other") {
	return { schemaVersion: 1, ref: { artefactId, version }, operation: key(root, consumerId) };
}

const corruptRecords = [
	{ kind: "unknown", name: "unknown", text: (root: StoreRoot) => JSON.stringify(claimValue(root)) },
	{ kind: "leading-zero", name: "02.json", text: (root: StoreRoot) => JSON.stringify(claimValue(root)) },
	{ kind: "wrong-ref", name: "2.json", text: (root: StoreRoot) => JSON.stringify(claimValue(root, 3)) },
	{
		kind: "wrong-store",
		name: "2.json",
		text: (root: StoreRoot) =>
			JSON.stringify({
				...claimValue(root),
				operation,
			}),
	},
	{
		kind: "schema",
		name: "2.json",
		text: (root: StoreRoot) =>
			JSON.stringify({
				...claimValue(root),
				schemaVersion: 2,
			}),
	},
	{ kind: "json", name: "2.json", text: () => "{" },
	{
		kind: "duplicate-operation",
		name: "2.json",
		text: (root: StoreRoot) => JSON.stringify(claimValue(root, 2, "seed")),
	},
];

function primaryError(error: unknown): unknown {
	return error instanceof AggregateError ? primaryError(error.errors[0]) : error;
}

async function attempt(root: StoreRoot, consumerId = "consumer"): Promise<unknown> {
	try {
		return await root.run((scope) => new VersionAllocations(root).allocate(artefactId, key(root, consumerId), scope));
	} catch (error) {
		return primaryError(error);
	}
}

async function seedClaim(root: StoreRoot, version: number, consumerId = "seed"): Promise<void> {
	const paths = root.artefactPaths(artefactId);
	await mkdir(paths.directory, { recursive: true, mode: 0o700 });
	await mkdir(paths.allocations, { recursive: true, mode: 0o700 });
	await writeFile(
		root.allocationPath({ artefactId, version }),
		JSON.stringify({
			schemaVersion: 1,
			ref: { artefactId, version },
			operation: key(root, consumerId),
		}),
		{ mode: 0o600 },
	);
}

function owner(root: StoreRoot, consumerId: string, interruption = ""): ChildProcess {
	return createTestProcess(() =>
		fork(new URL("version-allocation-owner.ts", import.meta.url), [root.path, consumerId, interruption], {
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		}),
	);
}

async function stop(
	child: Readonly<EventEmitter & Pick<ChildProcess, "exitCode" | "signalCode" | "kill">>,
): Promise<void> {
	if (child.exitCode === null && child.signalCode === null) {
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		await exited;
	}
}

function budgetedClaimIo() {
	let outstanding = 0;
	let peak = 0;
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			if (outstanding === 4) {
				throw Object.assign(new Error("Claim handle budget exhausted"), { code: "EMFILE" });
			}
			outstanding += 1;
			peak = Math.max(peak, outstanding);
			try {
				const handle = await nodeAtomicFileIo.open(path, flags, mode);
				return {
					...handle,
					close: async () => {
						try {
							await handle.close();
						} finally {
							outstanding -= 1;
						}
					},
				};
			} catch (error) {
				outstanding -= 1;
				throw error;
			}
		},
	};
	return { io, counts: () => ({ outstanding, peak }) };
}

function failingReleaseProvider(
	locks: Readonly<KernelLocks>,
	lockPath: string,
	releaseFailure: Readonly<Error>,
): KernelLockProvider {
	return {
		probe: (path) => locks.probe(path),
		acquire: async (path, options) => {
			const lock = await locks.acquire(path, options);
			return {
				run: lock.run.bind(lock),
				close: async () => {
					await lock.close();
					if (path === lockPath) {
						throw errorCause(releaseFailure);
					}
				},
			};
		},
	};
}

function aggregateErrors(value: unknown): readonly unknown[] {
	if (!(value instanceof AggregateError)) {
		throw new TypeError("Expected aggregate failure");
	}
	return value.errors;
}

describe("permanent version allocations", () => {
	it("recovers hundreds of valid claims within a finite outstanding handle budget", async () => {
		await temporaryStore(async (root) => {
			const count = 300;
			await pMap(
				Array.from({ length: count }, (_, index) => index),
				(index) => seedClaim(root, index + 1, `consumer-${index}`),
				{ concurrency: 8, stopOnError: false },
			);
			const budget = budgetedClaimIo();
			const allocator = new VersionAllocations(root, budget.io);
			await expect(
				root.run((scope) => allocator.allocate(artefactId, key(root, "consumer-299"), scope)),
			).resolves.toStrictEqual(claimValue(root, count, "consumer-299"));
			expect(budget.counts()).toStrictEqual({ outstanding: 0, peak: 1 });
		});
	});

	it("preserves callback and release errors in order after releasing the real lock", async () => {
		await temporaryStore(async (root) => {
			const locks = new KernelLocks();
			const callbackFailure = new TypeError("callback sentinel");
			const releaseFailure = new Error("release sentinel");
			const lockPath = root.artefactPaths(artefactId).lock;
			const wrapped = await StoreRoot.open(root.path, {
				locks: failingReleaseProvider(locks, lockPath, releaseFailure),
			});
			try {
				const failure = await wrapped
					.run(async (scope) => {
						await new VersionAllocations(wrapped)
							.run(artefactId, key(wrapped), scope, async () => {
								await Promise.resolve();
								throw callbackFailure;
							})
							.catch(() => {});
					})
					.catch((error: unknown) => error);
				expect(failure).toStrictEqual(
					new AggregateError([callbackFailure, releaseFailure], "Version allocation and lock release failed", {
						cause: callbackFailure,
					}),
				);
				expect(aggregateErrors(failure)[0]).toBe(callbackFailure);
				expect(aggregateErrors(failure)[1]).toBe(releaseFailure);
				await expect(locks.probe(lockPath)).resolves.toBe("free");
			} finally {
				await wrapped.close();
			}
		});
	});

	it("persists a complete claim before returning and recovers detached results", async () => {
		await temporaryStore(async (root) => {
			const allocator = new VersionAllocations(root);
			const expected = { schemaVersion: 1, ref: { artefactId, version: 1 }, operation: key(root) };
			const first = await root.run((scope) => allocator.allocate(artefactId, key(root), scope));
			expect(first).toStrictEqual(expected);
			const stored = await readFile(root.allocationPath(first.ref), "utf8");
			expect(JSON.parse(stored)).toStrictEqual(expected);
			Object.assign(first.ref, { version: 77 });
			Object.assign(first.operation, { consumerId: "changed" });
			await expect(root.run((scope) => allocator.allocate(artefactId, key(root), scope))).resolves.toStrictEqual(
				expected,
			);
		});
	});

	it("serialises identical and distinct operations across independent providers", async () => {
		await temporaryStore(async (root) => {
			const other = await StoreRoot.open(root.path);
			try {
				const stores = [root, other];
				const results = await Promise.all(
					stores.map((store) =>
						store.run((scope) => new VersionAllocations(store).allocate(artefactId, key(root), scope)),
					),
				);
				expect(results).toStrictEqual(
					Array.from({ length: 2 }, () => ({
						schemaVersion: 1,
						ref: { artefactId, version: 1 },
						operation: key(root),
					})),
				);
				const distinct = await Promise.all(
					stores.map((store, index) =>
						store.run((scope) => new VersionAllocations(store).allocate(artefactId, key(root, String(index)), scope)),
					),
				);
				expect(distinct.map((claim) => claim.ref.version).toSorted((left, right) => left - right)).toStrictEqual([
					2, 3,
				]);
			} finally {
				await other.close();
			}
		});
	});

	it.each([
		{ kind: "same", consumers: ["process", "process"], versions: [1, 1] },
		{ kind: "different", consumers: ["left", "right"], versions: [1, 2] },
	])("allocates $kind operations in real competing processes", async ({ consumers, versions }) => {
		await temporaryStore(async (root) => {
			const children = consumers.map((consumer) => owner(root, consumer));
			try {
				const ready = await Promise.all(children.map((child) => message(child)));
				expect(ready).toStrictEqual([{ status: "ready" }, { status: "ready" }]);
				const replies = children.map((child) => message(child));
				children.forEach((child) => {
					child.send("allocate");
				});
				const results = await Promise.all(replies);
				const claims = results.map((reply) => checkedReply(reply, root));
				expect({
					refs: claims.map((claim) => claim.ref).toSorted((left, right) => left.version - right.version),
					operations: claims.map((claim) => claim.operation),
				}).toStrictEqual({
					refs: versions.map((version) => ({ artefactId, version })),
					operations: consumers.map((consumer) => key(root, consumer)),
				});
			} finally {
				await Promise.all(children.map((child) => stop(child)));
			}
		});
	});

	it.each([
		{ phase: "before", next: 1, recovered: 2 },
		{ phase: "after", next: 2, recovered: 1 },
	])(
		"recovers after real process death $phase claim installation",
		async ({ phase, next: nextVersion, recovered: recoveredVersion }) => {
			await temporaryStore(async (root) => {
				const child = owner(root, "crashed", phase);
				try {
					await message(child);
					const interrupted = message(child);
					child.send("allocate");
					await expect(interrupted).resolves.toStrictEqual({ status: "interrupted" });
				} finally {
					await stop(child);
				}
				const restarted = await StoreRoot.open(root.path);
				try {
					const allocator = new VersionAllocations(restarted);
					const next = await restarted.run((scope) => allocator.allocate(artefactId, key(root, "next"), scope));
					expect(next).toStrictEqual({
						schemaVersion: 1,
						ref: { artefactId, version: nextVersion },
						operation: key(root, "next"),
					});
					const recovered = await restarted.run((scope) => allocator.allocate(artefactId, key(root, "crashed"), scope));
					expect(recovered).toStrictEqual({
						schemaVersion: 1,
						ref: { artefactId, version: recoveredVersion },
						operation: key(root, "crashed"),
					});
				} finally {
					await restarted.close();
				}
			});
		},
	);

	it.each(["before", "after"])("recovers from injected %s-install errors", async (phase) => {
		await temporaryStore(async (root) => {
			const cause = new Error("interrupted rename");
			const allocator = new VersionAllocations(root, interruptedIo(phase, cause));
			const failed = root.run((scope) => allocator.allocate(artefactId, key(root), scope));
			const failure = await failed.catch((error: unknown) => primaryError(error));
			expect(failure).toBeInstanceOf(AtomicFileError);
			expect(failure).toHaveProperty("cause", cause);
			await expect(attempt(root)).resolves.toStrictEqual({
				schemaVersion: 1,
				ref: { artefactId, version: 1 },
				operation: key(root),
			});
		});
	});

	it("retains failed-publication claims after staging removal, restart and more than twenty gaps", async () => {
		await temporaryStore(async (root) => {
			const staging = join(root.paths.temporary, "staging");
			await mkdir(staging, { mode: 0o700 });
			const allocator = new VersionAllocations(root);
			const publicationFailure = new Error("publication did not happen");
			const failed = root.run((scope) =>
				allocator.run(artefactId, key(root), scope, async () => {
					await rm(staging, { recursive: true });
					throw publicationFailure;
				}),
			);
			await expect(failed).rejects.toBe(publicationFailure);
			const retainedPath = root.allocationPath({ artefactId, version: 1 });
			const retainedBytes = await readFile(retainedPath);
			await expect(lstat(staging)).rejects.toHaveProperty("code", "ENOENT");
			await root.close();
			const restarted = await StoreRoot.open(root.path);
			try {
				await expect(attempt(restarted)).resolves.toStrictEqual({
					schemaVersion: 1,
					ref: { artefactId, version: 1 },
					operation: key(root),
				});
				const gaps = await pMap(
					Array.from({ length: 21 }, (_, index) => index),
					(index) =>
						restarted.run((scope) =>
							new VersionAllocations(restarted).allocate(artefactId, key(root, String(index)), scope),
						),
					{ concurrency: 1 },
				);
				expect(gaps).toStrictEqual(
					Array.from({ length: 21 }, (_, index) => ({
						schemaVersion: 1,
						ref: { artefactId, version: index + 2 },
						operation: key(root, String(index)),
					})),
				);
				await expect(
					pMap(gaps, (claim) => readFile(restarted.allocationPath(claim.ref), "utf8"), { concurrency: 1 }),
				).resolves.toStrictEqual(gaps.map((claim) => JSON.stringify(claim)));
				await expect(readFile(retainedPath)).resolves.toStrictEqual(retainedBytes);
				await expect(attempt(restarted)).resolves.toStrictEqual({
					schemaVersion: 1,
					ref: { artefactId, version: 1 },
					operation: key(root),
				});
			} finally {
				await restarted.close();
			}
		});
	});

	it("allocates above manifest and claim gaps and recovers manifest evidence", async () => {
		await temporaryStore(async (root) => {
			await seedClaim(root, 40);
			const manifest = publishedManifest();
			const ref = { artefactId, version: 17 };
			manifest.head = ref;
			manifest.versions[0].ref = ref;
			manifest.publications[0].ref = ref;
			manifest.publications[0].binding.selectedVersion = ref;
			manifest.publications[0].operation = key(root, "published");
			manifest.storageId = root.identity.storageId;
			await writeFile(root.artefactPaths(artefactId).manifest, JSON.stringify(manifest), { mode: 0o600 });
			await expect(attempt(root, "new")).resolves.toStrictEqual({
				schemaVersion: 1,
				ref: { artefactId, version: 41 },
				operation: key(root, "new"),
			});
			await expect(attempt(root, "published")).resolves.toStrictEqual({
				schemaVersion: 1,
				ref,
				operation: key(root, "published"),
			});
		});
	});

	it("refuses safe-integer exhaustion while recovering an existing maximum claim", async () => {
		await temporaryStore(async (root) => {
			await seedClaim(root, Number.MAX_SAFE_INTEGER);
			await expect(attempt(root)).resolves.toBeInstanceOf(VersionAllocationExhaustedError);
			await expect(attempt(root, "seed")).resolves.toStrictEqual({
				schemaVersion: 1,
				ref: { artefactId, version: Number.MAX_SAFE_INTEGER },
				operation: key(root, "seed"),
			});
		});
	});

	it.each([
		{ part: "directory", pathOf: (root: StoreRoot) => root.artefactPaths(artefactId).directory },
		{ part: "allocations", pathOf: (root: StoreRoot) => root.artefactPaths(artefactId).allocations },
		{ part: "versions", pathOf: (root: StoreRoot) => root.artefactPaths(artefactId).versions },
	])("refuses unsafe $part descendants", async ({ pathOf }) => {
		await temporaryStore(async (root) => {
			await attempt(root);
			const path = pathOf(root);
			await chmod(path, 0o755);
			await expect(attempt(root, "next")).resolves.toBeInstanceOf(UnsafeStoreEntryError);
			await chmod(path, 0o700);
			await rename(path, `${path}-saved`);
			await symlink(`${path}-saved`, path);
			await expect(attempt(root, "next")).resolves.toBeInstanceOf(UnsafeStoreEntryError);
			await rm(path);
			await writeFile(path, "not a directory", { mode: 0o600 });
			await expect(attempt(root, "next")).resolves.toBeInstanceOf(UnsafeStoreEntryError);
		});
	});

	it.each(corruptRecords)(
		"refuses $kind records without deleting claims or unknown contents",
		async ({ name, text }) => {
			await temporaryStore(async (root) => {
				await seedClaim(root, 1);
				const paths = root.artefactPaths(artefactId);
				const originalPath = root.allocationPath({ artefactId, version: 1 });
				const original = await readFile(originalPath, "utf8");
				const path = join(paths.allocations, name);
				const content = text(root);
				await writeFile(path, content, { mode: 0o600 });
				await expect(attempt(root)).resolves.toBeInstanceOf(StorageRecordError);
				await expect(readFile(originalPath, "utf8")).resolves.toStrictEqual(original);
				await expect(readFile(path, "utf8")).resolves.toStrictEqual(content);
			});
		},
	);

	it("refuses corrupt manifests", async () => {
		await temporaryStore(async (root) => {
			await seedClaim(root, 1);
			await writeFile(root.artefactPaths(artefactId).manifest, "{}", { mode: 0o600 });
			await expect(attempt(root)).resolves.toBeInstanceOf(StorageRecordError);
		});
	});

	it("refuses symlink, public and oversized claim files", async () => {
		await temporaryStore(async (root) => {
			await seedClaim(root, 1);
			const path = root.allocationPath({ artefactId, version: 1 });
			await chmod(path, 0o644);
			await expect(attempt(root)).resolves.toBeInstanceOf(UnsafeStoreEntryError);
			await chmod(path, 0o600);
			const saved = join(root.paths.temporary, "saved-claim");
			await rename(path, saved);
			await symlink(saved, path);
			await expect(attempt(root)).resolves.toBeInstanceOf(UnsafeStoreEntryError);
			await rm(path);
			await rm(saved);
			await writeFile(path, "x".repeat(VERSION_ALLOCATION_LIMITS.claimBytes + 1), { mode: 0o600 });
			await expect(attempt(root)).resolves.toBeInstanceOf(AtomicFileError);
		});
	});

	it("bounds directory listing without adopting or deleting unknown entries", async () => {
		await temporaryStore(async (root) => {
			const paths = root.artefactPaths(artefactId);
			await mkdir(paths.directory, { mode: 0o700 });
			const expected = Array.from({ length: VERSION_ALLOCATION_LIMITS.entries + 1 }, (_, index) => String(index));
			await pMap(expected, (name) => writeFile(join(paths.directory, name), "", { mode: 0o600 }), {
				concurrency: 8,
				stopOnError: false,
			});
			await expect(attempt(root)).resolves.toBeInstanceOf(ManagedEntryLimitError);
			const names = await readdir(paths.directory);
			expect(names.toSorted()).toStrictEqual(expected.toSorted());
		});
	});

	it("keeps the artefact lock and lifetime lease through detached tracked work and shutdown", async () => {
		await temporaryStore(async (root) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const before = await lstat(root.paths.locks);
			const allocator = new VersionAllocations(root);
			const pending = root.run(async (admission) => {
				await Promise.resolve();
				void allocator.run(artefactId, key(root), admission, (claim, paths, scope) => {
					void scope.track(async () => {
						entered.resolve();
						await release.promise;
					});
					return Promise.resolve({ claim, paths });
				});
			});
			await entered.promise;
			const closing = root.close();
			const contender = await StoreRoot.open(root.path);
			try {
				await expect(contender.locks.probe(root.artefactPaths(artefactId).lock)).resolves.toBe("held");
				const cancellation = new AbortController();
				cancellation.abort();
				const cancelled = contender.run((scope) =>
					new VersionAllocations(contender).allocate(artefactId, key(root, "cancelled"), scope, {
						signal: cancellation.signal,
					}),
				);
				const failure = await cancelled.catch((error: unknown) => primaryError(error));
				expect(failure).toBeInstanceOf(LockCancelledError);
				release.resolve();
				await Promise.all([pending, closing]);
				await expect(root.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
				await expect(contender.locks.probe(root.artefactPaths(artefactId).lock)).resolves.toBe("free");
				const after = await lstat(root.paths.locks);
				expect({ device: after.dev, inode: after.ino }).toStrictEqual({ device: before.dev, inode: before.ino });
			} finally {
				release.resolve();
				await contender.close();
			}
		});
	});

	it("reserves bounded listing capacity before installing a further claim", async () => {
		await temporaryStore(async (root) => {
			await seedClaim(root, 1);
			const paths = root.artefactPaths(artefactId);
			await seedStaging(paths.allocations, VERSION_ALLOCATION_LIMITS.entries - 1);
			await expect(attempt(root, "next")).resolves.toBeInstanceOf(ManagedEntryLimitError);
			await expect(attempt(root, "seed")).resolves.toStrictEqual(claimValue(root, 1, "seed"));
			const names = await readdir(paths.allocations);
			expect(names).toHaveLength(VERSION_ALLOCATION_LIMITS.entries);
		});
	});

	it.each([{ existing: [] }, { existing: ["versions"] }])(
		"reserves namespace capacity with existing children $existing",
		async ({ existing }) => {
			await temporaryStore(async (root) => {
				const paths = root.artefactPaths(artefactId);
				await mkdir(paths.directory, { mode: 0o700 });
				await Promise.all(existing.map((name) => mkdir(join(paths.directory, name), { mode: 0o700 })));
				const staging = await seedStaging(paths.directory, VERSION_ALLOCATION_LIMITS.entries - 1);
				await expect(attempt(root)).resolves.toBeInstanceOf(ManagedEntryLimitError);
				const remaining = await readdir(paths.directory);
				expect(remaining.toSorted()).toStrictEqual([...staging, ...existing].toSorted());
			});
		},
	);

	it.each([{ existing: [] }, { existing: ["versions"] }])(
		"keeps exact-boundary namespaces replayable with existing children $existing",
		async ({ existing }) => {
			await temporaryStore(async (root) => {
				const paths = root.artefactPaths(artefactId);
				await mkdir(paths.directory, { mode: 0o700 });
				await Promise.all(existing.map((name) => mkdir(join(paths.directory, name), { mode: 0o700 })));
				const staging = await seedStaging(paths.directory, VERSION_ALLOCATION_LIMITS.entries - 2);
				const expected = claimValue(root, 1, "consumer");
				await expect(attempt(root)).resolves.toStrictEqual(expected);
				await expect(attempt(root)).resolves.toStrictEqual(expected);
				const names = await readdir(paths.directory);
				expect(names.toSorted()).toStrictEqual([...staging, "allocations", "versions"].toSorted());
			});
		},
	);

	it("detects a changed descendant device", async () => {
		await temporaryStore(async (root) => {
			await attempt(root);
			const path = root.artefactPaths(artefactId).allocations;
			await withDeviceMismatch(path, async () => {
				await expect(attempt(root, "next")).resolves.toBeInstanceOf(UnsafeStoreEntryError);
			});
		});
	});

	it("detects descendant replacement during claim installation", async () => {
		await temporaryStore(async (root) => {
			const paths = root.artefactPaths(artefactId);
			const allocator = new VersionAllocations(root, {
				...nodeAtomicFileIo,
				rename: async (source, destination) => {
					await nodeAtomicFileIo.rename(source, destination);
					await rename(paths.allocations, join(root.paths.temporary, "saved-allocations"));
					await mkdir(paths.allocations, { mode: 0o700 });
				},
			});
			const pending = root.run((scope) => allocator.allocate(artefactId, key(root), scope));
			const failure = await pending.catch((error: unknown) => primaryError(error));
			expect(failure).toBeInstanceOf(UnsafeStoreEntryError);
		});
	});

	it("continues an already admitted outer operation after shutdown begins without re-admission", async () => {
		await temporaryStore(async (root) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const pending = root.run(async (admission) => {
				entered.resolve();
				await release.promise;
				return new VersionAllocations(root).allocate(artefactId, key(root), admission);
			});
			await entered.promise;
			const closing = root.close();
			release.resolve();
			await expect(pending).resolves.toStrictEqual(claimValue(root, 1, "consumer"));
			await closing;
		});
	});

	it("drains a claim install after cancellation before releasing its lock or lifetime lease", async () => {
		await temporaryStore(async (root) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const signal = new AbortController();
			const allocator = new VersionAllocations(root, {
				...nodeAtomicFileIo,
				rename: async (source, destination) => {
					entered.resolve();
					await release.promise;
					await nodeAtomicFileIo.rename(source, destination);
				},
			});
			const pending = root.run((scope) => allocator.allocate(artefactId, key(root), scope), signal.signal);
			await entered.promise;
			const lockPath = root.artefactPaths(artefactId).lock;
			const before = await lstat(lockPath);
			signal.abort();
			const closing = root.close();
			const observer = await StoreRoot.open(root.path);
			try {
				const leasePath = join(root.paths.leases, `runtime-${root.leaseId}.lock`);
				await expect(
					Promise.all([observer.locks.probe(lockPath), observer.locks.probe(leasePath)]),
				).resolves.toStrictEqual(["held", "held"]);
				release.resolve();
				await expect(pending).resolves.toStrictEqual(claimValue(root, 1, "consumer"));
				await closing;
				await expect(observer.locks.probe(lockPath)).resolves.toBe("free");
				await expect(attempt(observer, "next")).resolves.toStrictEqual(claimValue(root, 2, "next"));
				const after = await lstat(lockPath);
				expect({ device: after.dev, inode: after.ino }).toStrictEqual({ device: before.dev, inode: before.ino });
			} finally {
				release.resolve();
				await observer.close();
			}
		});
	});

	it("drains an admitted record read before releasing a failed allocation's lock", async () => {
		await temporaryStore(async (root) => {
			await seedClaim(root, 1, "one");
			await seedClaim(root, 2, "two");
			await Promise.all(
				[1, 2].map((version) => writeFile(root.allocationPath({ artefactId, version }), "{", { mode: 0o600 })),
			);
			const entered = Promise.withResolvers<void>();
			const firstRead = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const io = gatedClaimReads(
				release.promise,
				() => {
					entered.resolve();
				},
				() => {
					firstRead.resolve();
				},
			);
			const allocator = new VersionAllocations(root, io);
			const pending = root.run((scope) => allocator.allocate(artefactId, key(root), scope));
			const failure = pending.catch((error: unknown) => primaryError(error));
			await entered.promise;
			const contender = await StoreRoot.open(root.path);
			try {
				await expect(contender.locks.probe(root.artefactPaths(artefactId).lock)).resolves.toBe("held");
				release.resolve();
				await expect(failure).resolves.toBeInstanceOf(StorageRecordError);
				await firstRead.promise;
				await expect(contender.locks.probe(root.artefactPaths(artefactId).lock)).resolves.toBe("free");
			} finally {
				release.resolve();
				await contender.close();
			}
		});
	});

	it("checks descendants again after callback-tracked work drains", async () => {
		await temporaryStore(async (root) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const allocator = new VersionAllocations(root);
			const pending = root.run((admission) =>
				allocator.run(artefactId, key(root), admission, (_, paths, scope) => {
					void scope.track(async () => {
						entered.resolve();
						await release.promise;
						await chmod(paths.versions, 0o755);
					});
					return Promise.resolve();
				}),
			);
			const failure = pending.catch((error: unknown) => primaryError(error));
			await entered.promise;
			release.resolve();
			await expect(failure).resolves.toBeInstanceOf(UnsafeStoreEntryError);
		});
	});

	it("refuses conflicting manifest evidence without replacing permanent claims", async () => {
		await temporaryStore(async (root) => {
			await seedClaim(root, 1);
			const manifest = publishedManifest();
			manifest.storageId = root.identity.storageId;
			manifest.publications[0].operation = key(root, "other");
			await writeFile(root.artefactPaths(artefactId).manifest, JSON.stringify(manifest), { mode: 0o600 });
			await expect(attempt(root)).resolves.toBeInstanceOf(StorageRecordError);
			await expect(readFile(root.allocationPath({ artefactId, version: 1 }), "utf8")).resolves.toBe(
				JSON.stringify(claimValue(root, 1, "seed")),
			);
		});
	});

	it("refuses hard-linked claims", async () => {
		await temporaryStore(async (root) => {
			await seedClaim(root, 1);
			await link(root.allocationPath({ artefactId, version: 1 }), join(root.paths.temporary, "linked-claim"));
			await expect(attempt(root)).resolves.toBeInstanceOf(UnsafeStoreEntryError);
		});
	});
});
