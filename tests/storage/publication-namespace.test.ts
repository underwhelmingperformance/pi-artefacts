import assert from "node:assert/strict";
import { mkdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import type { BindingSnapshot } from "../../src/api/types.ts";
import { ownBindingCreate } from "../../src/domain/binding-create.ts";
import { decodePublicationRecord, ownPublication } from "../../src/domain/publication.ts";
import { UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { ManagedLockEvidenceUnavailableError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { nodeManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createInput, CreateProtocol } from "./binding-create-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function withoutOwnedIdentity(locks: KernelLockProvider, path: string): KernelLockProvider {
	return {
		probe: (entry) => locks.probe(entry),
		acquire: async (entry, options) => {
			const lock = await locks.acquire(entry, options);
			return entry === path ? { run: lock.run.bind(lock), close: lock.close.bind(lock) } : lock;
		},
	};
}

function interceptAcquisition(
	locks: KernelLockProvider,
	path: string,
	intercept: () => Promise<void>,
): KernelLockProvider {
	return {
		probe: (entry) => locks.probe(entry),
		acquire: async (entry, options) => {
			const lock = await locks.acquire(entry, options);
			if (entry === path) {
				try {
					await intercept();
				} catch (error) {
					await lock.close();
					throw error;
				}
			}
			return lock;
		},
	};
}

function pauseLockAcquisition(locks: KernelLockProvider, path: string) {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const provider: KernelLockProvider = {
		probe: (entry) => locks.probe(entry),
		acquire: async (entry, options) => {
			if (entry === path) {
				entered.resolve();
				await resume.promise;
			}
			return locks.acquire(entry, options);
		},
	};
	return { provider, entered: entered.promise, resume: resume.resolve };
}

function createBinding(root: StoreRoot, input = createInput()) {
	return root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(input, scope));
}

async function attemptPresentation(
	root: StoreRoot,
	binding: BindingSnapshot,
	releasedPath: string,
	io?: AtomicFileIo,
	signal?: Readonly<AbortSignal>,
) {
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS, io);
	const presentations: unknown[] = [];
	const [outcome] = await Promise.allSettled([
		root.run(
			(scope) =>
				namespace.withCommittedBindingAdvances(binding, scope, (advances) => {
					presentations.push(advances);
				}),
			signal,
		),
	]);
	return { outcome, presentations, released: await root.locks.probe(releasedPath) };
}

function pauseRecordIo(phase: string) {
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const closing = Promise.withResolvers<void>();
	const finishClose = Promise.withResolvers<void>();
	const actions: string[] = [];
	const pause = async (at: string) => {
		if (at === phase) {
			paused.resolve();
			await resume.promise;
		}
	};
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		lstat: async (entry) => {
			actions.push("lstat");
			const info = await nodeAtomicFileIo.lstat(entry);
			await pause("lstat");
			return info;
		},
		open: async (entry, flags, mode) => {
			actions.push("open");
			const handle = await nodeAtomicFileIo.open(entry, flags, mode);
			await pause("open");
			return {
				...handle,
				stat: async () => {
					actions.push("stat");
					const info = await handle.stat();
					await pause("stat");
					return info;
				},
				read: async (buffer, offset, length, position) => {
					const result = await handle.read(buffer, offset, length, position);
					actions.push(result.bytesRead === 0 ? "eof" : `read:${position}`);
					await pause("read");
					return result;
				},
				close: async () => {
					actions.push("close");
					closing.resolve();
					await pause("close");
					await finishClose.promise;
					await handle.close();
					actions.push("closed");
				},
			};
		},
	};
	return { paused, resume, closing, finishClose, actions, io };
}

function pauseDirectoryMetadata(turn: number) {
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const reads: string[] = [];
	let drained = false;
	const io = {
		...nodeManagedDirectoryIo,
		lstat: async (path: string) => {
			reads.push(path);
			const atBarrier = reads.length === turn;
			const result = await nodeManagedDirectoryIo.lstat(path);
			if (atBarrier) {
				paused.resolve();
				await resume.promise;
				drained = true;
			}
			return result;
		},
	};
	return { io, reads, paused, resume, drained: () => drained };
}

describe("publication namespace readName", () => {
	it.each([
		{ phase: "first metadata read", turn: 1 },
		{ phase: "operations parent verification", turn: 3 },
		{ phase: "operations directory probe", turn: 4 },
	])("drains $phase without starting the next read after cancellation", async ({ turn }) => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			await createBinding(root, input);
			const { operation } = ownBindingCreate(input, root.identity.storageId);
			const paths = root.operationPaths(operation);
			const { io, reads, paused, resume, drained } = pauseDirectoryMetadata(turn);
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS, undefined, io);
			const controller = new AbortController();
			const cancellation = new Error("Cancelled during operations directory admission");
			const lock = await root.locks.acquire(paths.lock);
			const pending = Promise.allSettled([
				lock.run(() => namespace.readName(basename(paths.record), operation, controller.signal)),
			]);
			try {
				await expect(Promise.race([paused.promise.then(() => "paused"), pending])).resolves.toBe("paused");
				controller.abort(cancellation);
				expect(drained()).toBe(false);
			} finally {
				resume.resolve();
				await pending;
				await lock.close();
			}
			expect({ outcome: await pending, reads, drained: drained() }).toStrictEqual({
				outcome: [{ status: "rejected", reason: cancellation }],
				reads: [root.path, root.path, root.path, root.paths.operations].slice(0, turn),
				drained: true,
			});
		});
	});
});

describe("publication namespace binding advance presentation", () => {
	it("does not list operations when cancellation follows acquiring the writer fence", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			const path = join(root.paths.locks, "operations.lock");
			const controller = new AbortController();
			const cancellation = new Error("Cancelled before listing operations");
			const locks = interceptAcquisition(root.locks, path, async () => {
				// The original directory no longer verifies, so even attempting to list it would fail.
				await rename(root.paths.operations, `${root.paths.operations}.prior`);
				await mkdir(root.paths.operations, { mode: 0o700 });
				controller.abort(cancellation);
			});
			const observer = await StoreRoot.open(root.path, { locks });
			try {
				await expect(attemptPresentation(observer, binding, path, undefined, controller.signal)).resolves.toStrictEqual(
					{
						outcome: { status: "rejected", reason: cancellation },
						presentations: [],
						released: "free",
					},
				);
			} finally {
				await observer.close();
			}
		});
	});

	it.each([
		{ phase: "lstat", expected: ["lstat"], closeFence: "no handle" },
		{ phase: "open", expected: ["lstat", "open", "close", "closed"], closeFence: "held" },
		{ phase: "stat", expected: ["lstat", "open", "stat", "close", "closed"], closeFence: "held" },
		{ phase: "read", expected: ["lstat", "open", "stat", "read:0", "close", "closed"], closeFence: "held" },
		{ phase: "close", expected: ["lstat", "open", "stat", "read:0", "eof", "close", "closed"], closeFence: "held" },
	])(
		"drains operation record $phase without starting further I/O except close",
		async ({ phase, expected, closeFence }) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const { binding } = await createBinding(root, input);
				const { operation } = ownBindingCreate(input, root.identity.storageId);
				const { record } = root.operationPaths(operation);
				const path = join(root.paths.locks, "operations.lock");
				const controller = new AbortController();
				const cancellation = new Error(`Cancelled during operation record ${phase}`);
				const { paused, resume, closing, finishClose, actions, io } = pauseRecordIo(phase);
				const pending = attemptPresentation(root, binding, path, io, controller.signal);
				try {
					await expect(Promise.race([paused.promise.then(() => "paused"), pending])).resolves.toBe("paused");
					controller.abort(cancellation);
					await expect(root.locks.probe(path)).resolves.toBe("held");
					resume.resolve();
					await expect(
						Promise.race([closing.promise.then(() => root.locks.probe(path)), pending.then(() => "no handle")]),
					).resolves.toBe(closeFence);
				} finally {
					resume.resolve();
					finishClose.resolve();
					await pending;
				}
				expect({ result: await pending, actions }).toStrictEqual({
					result: {
						outcome: { status: "rejected", reason: new AtomicFileError("cancelled", record, { cause: cancellation }) },
						presentations: [],
						released: "free",
					},
					actions: expected,
				});
			});
		},
	);

	it("does not scan when the acquired operations lock supplies no owned descriptor identity", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			const path = join(root.paths.locks, "operations.lock");
			const observer = await StoreRoot.open(root.path, { locks: withoutOwnedIdentity(root.locks, path) });
			const io: AtomicFileIo = {
				...nodeAtomicFileIo,
				open: () => Promise.reject(new Error("Read attempted without owned lock evidence")),
			};
			try {
				const result = await attemptPresentation(observer, binding, path, io);
				expect(result).toStrictEqual({
					outcome: { status: "rejected", reason: new ManagedLockEvidenceUnavailableError(path) },
					presentations: [],
					released: "free",
				});
				expect(result.outcome).toHaveProperty("reason.path", path);
			} finally {
				await observer.close();
			}
		});
	});

	it("rejects replacement of a newly acquired descriptor before presentation", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			// On first acquisition no prior pathname identity can attest the held descriptor.
			const path = join(root.paths.locks, "operations.lock");
			const prior = `${path}.prior`;
			await rename(path, `${path}.seed`);
			const locks = interceptAcquisition(root.locks, path, async () => {
				await rename(path, prior);
				await writeFile(path, "", { flag: "wx", mode: 0o600 });
			});
			const observer = await StoreRoot.open(root.path, { locks });
			try {
				await expect(attemptPresentation(observer, binding, prior)).resolves.toStrictEqual({
					outcome: { status: "rejected", reason: new UnsafeStoreEntryError(path) },
					presentations: [],
					released: "free",
				});
			} finally {
				await observer.close();
			}
		});
	});

	it("rejects replacement of an existing operations lock before native open", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			const path = join(root.paths.locks, "operations.lock");
			const prior = `${path}.prior`;
			const { provider, entered, resume } = pauseLockAcquisition(root.locks, path);
			const observer = await StoreRoot.open(root.path, { locks: provider });
			try {
				const original = await new KernelLocks().acquire(path);
				const pending = attemptPresentation(observer, binding, path);
				try {
					await Promise.race([entered, pending]);
					await rename(path, prior);
					await writeFile(path, "", { flag: "wx", mode: 0o600 });
					resume();
					await expect(pending).resolves.toStrictEqual({
						outcome: { status: "rejected", reason: new UnsafeStoreEntryError(path) },
						presentations: [],
						released: "free",
					});
					await expect(root.locks.probe(prior)).resolves.toBe("held");
				} finally {
					resume();
					await original.close();
					await Promise.allSettled([pending]);
				}
			} finally {
				await observer.close();
			}
		});
	});

	it("does not scan a replacement operations directory installed while lock acquisition awaits", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			const path = join(root.paths.locks, "operations.lock");
			const directory = root.paths.operations;
			const { provider, entered, resume } = pauseLockAcquisition(root.locks, path);
			const observer = await StoreRoot.open(root.path, { locks: provider });
			const pending = attemptPresentation(observer, binding, path);
			try {
				await Promise.race([entered, pending]);
				await rename(directory, `${directory}.prior`);
				await mkdir(directory, { mode: 0o700 });
				await writeFile(join(directory, `${"a".repeat(64)}.json`), "invalid replacement record", { mode: 0o600 });
				resume();
				await expect(pending).resolves.toStrictEqual({
					outcome: { status: "rejected", reason: new UnsafeStoreEntryError(directory) },
					presentations: [],
					released: "free",
				});
			} finally {
				resume();
				await Promise.allSettled([pending]);
				await observer.close();
			}
		});
	});

	it("does not admit a replacement locks directory even with the same held operations lock file", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			const directory = root.paths.locks;
			const prior = `${directory}.prior`;
			const path = join(directory, "operations.lock");
			const locks = interceptAcquisition(root.locks, path, async () => {
				await rename(directory, prior);
				await mkdir(directory, { mode: 0o700 });
				await rename(join(prior, basename(path)), path);
			});
			const observer = await StoreRoot.open(root.path, { locks });
			try {
				await expect(attemptPresentation(observer, binding, path)).resolves.toStrictEqual({
					outcome: { status: "rejected", reason: new UnsafeStoreEntryError(directory) },
					presentations: [],
					released: "free",
				});
			} finally {
				await observer.close();
			}
		});
	});
});

function pauseProjectionFenceClose(root: StoreRoot, operations: string, target: string, closingTurn: number) {
	const closing = Promise.withResolvers<void>();
	const finishClose = Promise.withResolvers<void>();
	const attempts: string[] = [];
	let turns = 0;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === operations || path === target) {
				attempts.push(path);
			}
			const lock = await root.locks.acquire(path, options);
			if (path !== operations || ++turns !== closingTurn) {
				return lock;
			}
			return {
				run: lock.run.bind(lock),
				close: async () => {
					closing.resolve();
					await finishClose.promise;
					await lock.close();
				},
			};
		},
	};
	return { closing, finishClose, attempts, locks };
}

describe("publication proof admission", () => {
	it.each([
		{ fence: "canonical record", closingTurn: 1, nextLock: (operations: string) => operations },
		{ fence: "publication namespace", closingTurn: 2, nextLock: (_operations: string, operation: string) => operation },
	])("does not admit the next fence after cancellation during $fence close", async ({ closingTurn, nextLock }) => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const protocol = new PublicationProtocol();
			await root.run((scope) => new Publications(root, protocol).publish(input, scope));
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const operations = join(root.paths.locks, "operations.lock");
			const target = nextLock(operations, root.operationPaths(operation).lock);
			const { closing, finishClose, attempts, locks } = pauseProjectionFenceClose(
				root,
				operations,
				target,
				closingTurn,
			);
			const observer = await StoreRoot.open(root.path, { locks });
			const reads = new BindingOperationReads(observer, new Publications(observer, protocol));
			const controller = new AbortController();
			const cancellation = new Error("Inspection lost its authority while draining a projection fence");
			const result = Promise.allSettled([
				observer.run((scope) => reads.read({ kind: "publish", operation }, scope, { signal: controller.signal })),
			]);
			const prior = `${target}.prior`;
			try {
				await expect(Promise.race([closing.promise.then(() => "closing"), result])).resolves.toBe("closing");
				await expect(root.locks.probe(operations)).resolves.toBe("held");
				// Pathname admission would now reject before even consulting the native provider.
				await rename(target, prior);
				try {
					await mkdir(target, { mode: 0o700 });
					try {
						controller.abort(cancellation);
						finishClose.resolve();
						const [failure] = await result;
						expect(failure).toStrictEqual({ status: "rejected", reason: cancellation });
						assert.ok(failure.status === "rejected");
						expect(failure.reason).toBe(cancellation);
					} finally {
						await rmdir(target);
					}
				} finally {
					await rename(prior, target);
				}
				expect(attempts).toStrictEqual(Array.from({ length: closingTurn }, () => operations));
				await expect(root.locks.probe(operations)).resolves.toBe("free");
			} finally {
				finishClose.resolve();
				await result;
				await observer.close();
			}
		});
	});
});

describe("publication namespace record I/O", () => {
	it("reads canonical records through its own I/O without sharing controls with other or default instances", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope));
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const paths = root.operationPaths(operation);
			const raw: unknown = JSON.parse(await readFile(paths.record, "utf8"));
			const expected = decodePublicationRecord(raw, operation, root.modelLimits);
			const failure = new Error("Instance-owned canonical read failure");
			let controlledOpen = nodeAtomicFileIo.open;
			const opened: string[] = [];
			const otherOpened: string[] = [];
			const io: AtomicFileIo = {
				...nodeAtomicFileIo,
				open: (path, flags, mode) => {
					opened.push(path);
					return controlledOpen(path, flags, mode);
				},
			};
			const otherIo: AtomicFileIo = {
				...nodeAtomicFileIo,
				open: (path, flags, mode) => {
					otherOpened.push(path);
					return nodeAtomicFileIo.open(path, flags, mode);
				},
			};
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS, io);
			const other = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS, otherIo);
			const defaults = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			const lock = await root.locks.acquire(paths.lock);
			try {
				await lock.run(async () => {
					expect({ record: await namespace.read(operation), opened }).toStrictEqual({
						record: expected,
						opened: [paths.record],
					});
					controlledOpen = () => Promise.reject(failure);
					expect({
						other: await other.read(operation),
						defaults: await defaults.read(operation),
						opened,
						otherOpened,
					}).toStrictEqual({
						other: expected,
						defaults: expected,
						opened: [paths.record],
						otherOpened: [paths.record],
					});
					const [failed] = await Promise.allSettled([namespace.read(operation)]);
					expect(failed).toStrictEqual({
						status: "rejected",
						reason: new AtomicFileError("io", paths.record, { cause: failure }),
					});
					assert.ok(failed.status === "rejected");
					assert.ok(failed.reason instanceof AtomicFileError);
					expect(failed.reason.cause).toBe(failure);
					controlledOpen = nodeAtomicFileIo.open;
					expect({ record: await namespace.read(operation), opened, otherOpened }).toStrictEqual({
						record: expected,
						opened: [paths.record, paths.record, paths.record],
						otherOpened: [paths.record],
					});
				});
			} finally {
				await lock.close();
			}
		});
	});
});
