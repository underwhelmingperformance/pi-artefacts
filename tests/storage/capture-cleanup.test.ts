import { strict as assert } from "node:assert";
import { Buffer } from "node:buffer";
import { fork } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { link, mkdir, readFile, readdir, readlink, rename, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import pMap from "p-map";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { Scope } from "../../src/api/types.ts";
import { captureCleanupDigest, decodeCaptureCleanupRecord } from "../../src/domain/capture-cleanup.ts";
import type { CaptureCleanupPlan } from "../../src/domain/capture-cleanup.ts";
import { CopyAttachmentConflictError, ownCopyAttachment } from "../../src/domain/copy-attachment.ts";
import { FILE_PATH_LIMITS } from "../../src/domain/file-path.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { AuthoringService } from "../../src/service/authoring-service.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { CataloguePage, readCatalogue } from "../../src/storage/artefact-catalogue.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import {
	CaptureCleanupBirthTimeUnavailableError,
	nodeCaptureCleanupBirthTime,
	requireCaptureCleanupBirthTime,
} from "../../src/storage/capture-cleanup-birth-time.ts";
import { nodeCaptureCleanupTreeIo } from "../../src/storage/capture-cleanup-tree.ts";
import type { CaptureCleanupTreeIo } from "../../src/storage/capture-cleanup-tree.ts";
import {
	CaptureCleanup,
	CaptureCleanupConflictError,
	CaptureCleanupRecordLimitError,
} from "../../src/storage/capture-cleanup.ts";
import type { CaptureCleanupOutcome } from "../../src/storage/capture-cleanup.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { errorCause, LockCancelledError } from "../../src/storage/errors.ts";
import { nodeKernelLockIo } from "../../src/storage/kernel-lock-io.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	PublicationNamespace,
	PublicationPartialOperationError,
} from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { withClosedHandle } from "../../src/storage/sealed-tree-io.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createTestProcess } from "../harness/process.ts";
import { removeAttachment, replaceAttachment } from "./attachment-evidence.ts";
import { createEvidence, draftTree } from "./binding-create-fixtures.ts";
import { draftCopyGate, draftCopyRecord, draftCopySource } from "./draft-copy-fixtures.ts";
import { pendingLockDelay } from "./kernel-lock-io-fixtures.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { attachmentInput, attachmentSource } from "./reference-attachment-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

async function seedRetiredCopy(root: StoreRoot, extraAsset?: string) {
	const { input, original } = await draftCopySource(root);
	if (extraAsset !== undefined) {
		await writeFile(join(original.binding.draft.directory, "assets", extraAsset), "extra asset");
	}
	const gate = draftCopyGate();
	const copies = new CopyAttachments(root, gate);
	const copied = await root.run((scope) => copies.attachDraft(input, scope));
	const copy = await draftCopyRecord(root, input);
	const target = copy.operation;
	const operation = { ...target, operationId: newOperationId() };
	const { capture } = root.operationPaths(target);
	return { input, original, gate, copies, copied, copy, candidate: { operation, target }, capture };
}

async function retiredCopy(root: StoreRoot, extraAsset?: string) {
	const retired = await seedRetiredCopy(root, extraAsset);
	const seal = join(retired.capture, "sealed.json");
	try {
		await requireCaptureCleanupBirthTime(nodeCaptureCleanupBirthTime, root.path);
		const byPath = await requireCaptureCleanupBirthTime(nodeCaptureCleanupBirthTime, seal);
		const handle = await nodeCaptureCleanupTreeIo.openRead(seal);
		const byDescriptor = await withClosedHandle(handle, () =>
			requireCaptureCleanupBirthTime(nodeCaptureCleanupBirthTime, seal, handle.fd),
		);
		assert.strictEqual(byPath, byDescriptor);
	} catch (error) {
		throw new Error(
			"Native capture cleanup tests require TMPDIR on a supported local filesystem with stable path and descriptor birth times",
			{ cause: error },
		);
	}
	return retired;
}

function requirePathBudget(path: string, budget: number): void {
	if (Buffer.byteLength(path) > budget) {
		throw Object.assign(new Error("Path exceeds the filesystem budget"), { code: "ENAMETOOLONG" });
	}
}

function cleanupCompletionPath(root: StoreRoot, operation: OperationKey): string {
	return join(root.paths.operations, `${operationKeyDigest(operation)}.cleanup`);
}

function unexpectedConfirmation(): never {
	throw new Error("Cleanup must not ask for confirmation");
}

type CancellationPhase = "confirmation" | "staging" | "commit";

function cancelCleanup(root: StoreRoot, phase: CancellationPhase, abort: () => void): CaptureCleanup {
	return new CaptureCleanup(root, {
		recordIo: {
			...nodeAtomicFileIo,
			open: async (path, flags, mode) => {
				const handle = await nodeAtomicFileIo.open(path, flags, mode);
				if (phase !== "staging" || (flags & constants.O_WRONLY) === 0) {
					return handle;
				}
				return {
					...handle,
					close: async () => {
						await handle.close();
						abort();
					},
				};
			},
		},
		rename: (temporary, path) => {
			nodeAtomicMetadataIo.rename(temporary, path);
			if (phase === "commit") {
				abort();
			}
		},
	});
}

function cleanupOutcome(outcome: Readonly<PromiseSettledResult<CaptureCleanupOutcome | undefined>>) {
	if (outcome.status === "rejected") {
		return { receipt: undefined, failureName: errorCause(outcome.reason).name };
	}
	return { receipt: outcome.value?.receipt, failureName: outcome.value?.failure?.name };
}

async function cleanupDeletion(root: StoreRoot, plan: CaptureCleanupPlan): Promise<"pending" | "complete" | undefined> {
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
	const record = await root.run((scope) => namespace.read(plan.operation, scope));
	if (!record) {
		return undefined;
	}
	assert.ok(record.kind === "capture-cleanup");
	return record.deletion;
}

function failUnlink(root: StoreRoot, failingName: string, failure: Readonly<Error>): CaptureCleanup {
	return new CaptureCleanup(root, {
		treeIo: {
			...nodeCaptureCleanupTreeIo,
			unlink: async (path) => {
				if (basename(path) === failingName) {
					throw errorCause(failure);
				}
				await nodeCaptureCleanupTreeIo.unlink(path);
			},
		},
	});
}

function denyCompletionWrite(reserve: string, failure: Readonly<Error>): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: (path, flags, mode) => {
			if (
				path === reserve &&
				(flags & (constants.O_WRONLY | constants.O_RDWR)) !== 0 &&
				(flags & constants.O_EXCL) === 0
			) {
				assert.strictEqual(flags & (constants.O_TRUNC | constants.O_CREAT), 0);
				return Promise.reject(failure);
			}
			return nodeAtomicFileIo.open(path, flags, mode);
		},
	};
}

async function prepareQuarantinedReplay(root: StoreRoot, plan: CaptureCleanupPlan): Promise<void> {
	const failure = new Error("Stop after partial removal");
	await expect(failUnlink(root, "index.html", failure).apply(plan, () => plan.digest)).resolves.toStrictEqual({
		receipt: { ...plan, deletion: "pending" },
		failure,
	});
}

function unavailableBirthTime(root: StoreRoot): CaptureCleanupTreeIo {
	const device: { readonly birthTime?: bigint } = {};
	return {
		...nodeCaptureCleanupTreeIo,
		birthTime: () => Promise.resolve(device.birthTime),
		stat: async (path) => {
			const stat = await nodeCaptureCleanupTreeIo.stat(path);
			return path === root.path ? Object.assign(stat, { birthtimeNs: stat.ctimeNs }) : stat;
		},
	};
}

async function capturePayloadDirectory(capture: string): Promise<string> {
	const entries = await readdir(capture);
	const names = entries.filter((name) => name !== "sealed.json");
	const [name] = names;
	assert.ok(names.length === 1 && name !== undefined);
	return join(capture, name);
}

async function captureState(capture: string) {
	const names = await readdir(capture);
	if (names.includes("files")) {
		const tree = await draftTree(join(capture, "files"));
		return { location: "live", paths: tree.map(({ path }) => path).toSorted() };
	}
	if (names.length === 1) {
		assert.deepStrictEqual(names, ["sealed.json"]);
		return { location: "absent", paths: [] };
	}
	const tree = await draftTree(await capturePayloadDirectory(capture));
	return { location: "quarantined", paths: tree.map(({ path }) => path).toSorted() };
}

async function replaceBeforeMove(source: string, original: string, relative: string): Promise<string> {
	const contents = await readFile(join(source, relative), "utf8");
	await rename(source, original);
	if (relative !== "") {
		await mkdir(source, { mode: 0o700 });
	}
	await writeFile(join(source, relative), contents, { mode: 0o600 });
	return contents;
}

async function unexpectedEntry(
	kind: "extra" | "replacement" | "symlink" | "hardlink",
	remaining: string,
	saved: string,
) {
	const contents = await readFile(remaining);
	if (kind === "extra") {
		const path = `${remaining}.extra`;
		await writeFile(path, contents, { mode: 0o600 });
		return { path, contents };
	}
	await rename(remaining, saved);
	const add = {
		replacement: () => writeFile(remaining, contents, { mode: 0o600 }),
		symlink: () => symlink(saved, remaining),
		hardlink: () => link(saved, remaining),
	};
	await add[kind]();
	return { path: remaining, contents };
}

function failNamespaceRelease(
	root: StoreRoot,
	fail: () => boolean,
	failure: Readonly<Error>,
	childFailure?: Readonly<Error>,
): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== join(root.paths.locks, "operations.lock")) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity.bind(lock) } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						try {
							return await use(scope);
						} finally {
							if (childFailure && fail()) {
								void scope.track(() => Promise.reject(errorCause(childFailure)));
							}
						}
					}, signal),
				close: async () => {
					await lock.close();
					if (fail()) {
						throw errorCause(failure);
					}
				},
			};
		},
	};
}

function cancelNamespaceScope(root: StoreRoot, path: string, signal: Readonly<AbortSignal>): KernelLockProvider {
	return {
		probe: (entry) => root.locks.probe(entry),
		acquire: async (entry, options) => {
			const lock = await root.locks.acquire(entry, options);
			if (entry !== path) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity.bind(lock) } : {}),
				run: (use) => lock.run(use, signal),
				close: lock.close.bind(lock),
			};
		},
	};
}

function pauseJournalRead(shouldPause: (path: string) => boolean) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const laterReads: string[] = [];
	let paused = false;
	let closed = false;
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			if (paused) {
				laterReads.push(path);
				return handle;
			}
			if (!shouldPause(path)) {
				return handle;
			}
			paused = true;
			return {
				...handle,
				read: async (...args) => {
					entered.resolve();
					await release.promise;
					return handle.read(...args);
				},
				close: async () => {
					await handle.close();
					closed = true;
				},
			};
		},
	};
	return { entered: entered.promise, release: release.resolve, laterReads, closed: () => closed, io };
}

function pauseLockedTargetRead(root: StoreRoot, target: OperationKey) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const laterReads: string[] = [];
	let targetReads = 0;
	let drained = false;
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const queries = publications(scope);
		const read = queries.read.bind(queries);
		queries.read = async (operation) => {
			const record = await read(operation);
			if (operationKeyDigest(operation) === operationKeyDigest(target) && ++targetReads === 2) {
				entered.resolve();
				await release.promise;
				drained = true;
			}
			return record;
		};
		return queries;
	});
	onTestFinished(() => {
		spy.mockRestore();
	});
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			if (drained) {
				laterReads.push(path);
			}
			return handle;
		},
	};
	return { entered: entered.promise, release: release.resolve, laterReads, drained: () => drained, io };
}

function controlCleanupTargetWait(root: StoreRoot, targetPath: string) {
	const checkpoint: { onWait?: () => void } = {};
	const targetLocks = new KernelLocks(undefined, undefined, {
		...nodeKernelLockIo,
		now: () => 0,
		delay: (milliseconds, signal) => {
			checkpoint.onWait?.();
			return pendingLockDelay(milliseconds, signal);
		},
	});
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: (path, options) => (path === targetPath ? targetLocks : root.locks).acquire(path, options),
	};
	return {
		locks,
		nextWait: () => {
			const waiting = Promise.withResolvers<void>();
			checkpoint.onWait = waiting.resolve;
			return waiting.promise;
		},
	};
}

function omitLockIdentity(root: StoreRoot, path: string): KernelLockProvider {
	return {
		probe: (entry) => root.locks.probe(entry),
		acquire: async (entry, options) => {
			const lock = await root.locks.acquire(entry, options);
			return entry === path ? { run: lock.run.bind(lock), close: lock.close.bind(lock) } : lock;
		},
	};
}

function redirectLock(root: StoreRoot, path: string) {
	const parked = join(root.paths.temporary, "admitted-locks");
	const substitute = join(root.paths.temporary, "substitute-locks");
	const replacement = join(substitute, basename(path));
	let swapped = false;
	const locks: KernelLockProvider = {
		probe: (requested) => root.locks.probe(requested),
		acquire: async (requested, options) => {
			if (requested === path) {
				await rename(root.paths.locks, parked);
				await symlink(substitute, root.paths.locks);
				swapped = true;
			}
			return root.locks.acquire(requested, options);
		},
	};
	return {
		locks,
		replacement,
		prepare: async () => {
			await mkdir(substitute, { mode: 0o700 });
			const names = await readdir(root.paths.locks);
			await Promise.all(names.map((name) => writeFile(join(substitute, name), "not our lock", { mode: 0o600 })));
		},
		restore: async () => {
			if (swapped) {
				await nodeAtomicFileIo.unlink(root.paths.locks);
				await rename(parked, root.paths.locks);
			}
		},
	};
}

function replaceCompletionReserve(
	phase: "open" | "close",
	reserve: string,
	parked: string,
	unrelated: string,
): AtomicFileIo {
	const replace = async () => {
		await rename(reserve, parked);
		await writeFile(reserve, unrelated, { mode: 0o600, flag: "wx" });
	};
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			if (path !== reserve || (flags & constants.O_WRONLY) === 0) {
				return nodeAtomicFileIo.open(path, flags, mode);
			}
			if (phase === "open") {
				await replace();
				return nodeAtomicFileIo.open(path, flags, mode);
			}
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				close: async () => {
					await handle.close();
					await replace();
				},
			};
		},
	};
}

function faultAfterCleanupRename(
	reserve: string,
	phase: "pending" | "complete",
	failure: Readonly<Error>,
): typeof nodeAtomicMetadataIo.rename {
	return (from, to) => {
		nodeAtomicMetadataIo.rename(from, to);
		if ((from === reserve ? "complete" : "pending") === phase) {
			throw errorCause(failure);
		}
	};
}

function failIntentRename(root: StoreRoot, record: string, head: "absent" | "unreadable" | "different") {
	const renameFailure = new Error("Controlled intent rename failure");
	const readFailure = new Error("Controlled head read failure");
	let attempted = false;
	const cleanup = new CaptureCleanup(root, {
		recordIo: {
			...nodeAtomicFileIo,
			open: async (path, flags, mode) => {
				if (attempted && path === record) {
					if (head === "unreadable") {
						throw readFailure;
					}
					if (head === "different") {
						const text = await readFile(path, "utf8");
						const prefix = '"completionStage":"';
						const index = text.indexOf(prefix) + prefix.length;
						await writeFile(path, text.slice(0, index) + (text[index] === "0" ? "1" : "0") + text.slice(index + 1));
					}
				}
				return nodeAtomicFileIo.open(path, flags, mode);
			},
		},
		rename: (from, to) => {
			attempted = true;
			if (head !== "absent") {
				nodeAtomicMetadataIo.rename(from, to);
			}
			throw renameFailure;
		},
	});
	return { cleanup, renameFailure, readFailure };
}

function failIntentRollback(
	root: StoreRoot,
	reserve: string,
	intent: "enoent" | "absent" | "present" | "unverified",
	failReserve = false,
) {
	const renameFailure = new Error("Rename failed before changing the namespace");
	const intentFailure = Object.assign(new Error("Intent unlink reported failure"), { code: "EIO" });
	const reserveFailure = Object.assign(new Error("Reserve unlink reported failure"), { code: "EACCES" });
	const parkedOperations = join(root.paths.temporary, "parked-operations");
	const unlinks: string[] = [];
	const attempted: { stage?: string } = {};
	const restoreOperations = async () => {
		if (intent === "unverified") {
			await rmdir(root.paths.operations);
			await rename(parkedOperations, root.paths.operations);
		}
	};
	const cleanup = new CaptureCleanup(root, {
		rename: (from) => {
			assert.ok(typeof from === "string");
			attempted.stage = from;
			throw renameFailure;
		},
		recordIo: {
			...nodeAtomicFileIo,
			unlink: async (path) => {
				unlinks.push(path);
				if (path === attempted.stage) {
					if (intent === "enoent" || intent === "absent") {
						await unlink(path);
					}
					if (intent === "unverified") {
						await rename(root.paths.operations, parkedOperations);
						await mkdir(root.paths.operations, { mode: 0o700 });
					}
					if (intent !== "enoent") {
						throw intentFailure;
					}
				}
				if (path === reserve && failReserve) {
					throw reserveFailure;
				}
				await unlink(path);
			},
		},
	});
	return {
		cleanup,
		stage: () => attempted.stage,
		renameFailure,
		intentFailure,
		reserveFailure,
		restoreOperations,
		unlinks,
	};
}

function failIntentAndHeadProof(root: StoreRoot, record: string) {
	const renameFailure = new Error("Rename failed before changing the namespace");
	const readFailure = new Error("Head temporarily unreadable");
	const fault: { stage?: string } = {};
	let unreadable = false;
	const cleanup = new CaptureCleanup(root, {
		recordIo: {
			...nodeAtomicFileIo,
			lstat: (path) => {
				if (path === record && unreadable) {
					unreadable = false;
					return Promise.reject(readFailure);
				}
				return nodeAtomicFileIo.lstat(path);
			},
		},
		rename: (from, to) => {
			if (fault.stage === undefined) {
				assert.ok(typeof from === "string");
				fault.stage = from;
				unreadable = true;
				throw renameFailure;
			}
			nodeAtomicMetadataIo.rename(from, to);
		},
	});
	return { cleanup, stage: () => fault.stage, renameFailure, readFailure };
}

function intentRenameErrors(record: string, renameFailure: Readonly<Error>, read?: Readonly<Error>): Error[] {
	const primary = new AtomicFileError("io", record, { cause: renameFailure });
	return read ? [primary, new AtomicFileError("io", record, { cause: read })] : [primary];
}

function reportedErrors(failure: unknown): unknown[] {
	return failure instanceof AggregateError ? failure.errors : [failure];
}

function replaceFreshCleanupSlot(reserve: string, parked: string, unrelated: string, slot: "reserve" | "intent stage") {
	const replaced: { path?: string } = {};
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			if ((flags & constants.O_EXCL) === 0 || (slot === "reserve" ? path !== reserve : path === reserve)) {
				return handle;
			}
			return {
				...handle,
				close: async () => {
					await handle.close();
					await rename(path, parked);
					await writeFile(path, unrelated, { mode: 0o600, flag: "wx" });
					replaced.path = path;
				},
			};
		},
	};
	return { io, path: () => replaced.path };
}

type ReusedCleanupStage = "fresh reserve" | "fresh intent" | "resumed intent" | "reserve preflight" | "completion";

async function reuseCleanupStage(
	root: StoreRoot,
	plan: CaptureCleanupPlan,
	phase: ReusedCleanupStage,
	unrelated: string,
) {
	const reserve = cleanupCompletionPath(root, plan.operation);
	const interrupted = phase === "resumed intent" ? await crashBeforeIntent(root, plan) : undefined;
	const substitute: { path?: string } = {};
	const cleanup = new CaptureCleanup(root, {
		recordIo: {
			...nodeAtomicFileIo,
			open: async (path, flags, mode) => {
				const handle = await nodeAtomicFileIo.open(path, flags, mode);
				const exclusive = (flags & constants.O_EXCL) !== 0;
				const writeOnly = (flags & constants.O_WRONLY) !== 0;
				const matches = {
					"fresh reserve": path === reserve && exclusive,
					"fresh intent": path !== reserve && exclusive,
					"resumed intent": path === interrupted,
					"reserve preflight": path === reserve && !exclusive && !writeOnly,
					completion: path === reserve && writeOnly,
				};
				if (!matches[phase]) {
					return handle;
				}
				return {
					...handle,
					close: async () => {
						await handle.close();
						await writeFile(path, unrelated);
						substitute.path = path;
					},
				};
			},
		},
		treeIo: {
			...nodeCaptureCleanupTreeIo,
			birthTime: async (entry) => {
				const time = await nodeCaptureCleanupTreeIo.birthTime(entry);
				// Change the reported birth without depending on the kernel actually recycling an inode.
				return time !== undefined && entry === substitute.path ? time + 1n : time;
			},
		},
	});
	return { cleanup, substitute: () => substitute.path };
}

function viewCatalogue(root: StoreRoot) {
	return root.run(async (admission) => {
		const lock = await root.locks.acquire(join(root.paths.locks, "operations.lock"));
		try {
			return await lock.run(
				(scope) =>
					readCatalogue(
						root,
						new CataloguePage(
							root.identity.storageId,
							{ sessionId: "copied-session", workspaceId: "copied-workspace" },
							{ scope: "global" },
						),
						scope,
					),
				admission.signal,
			);
		} finally {
			await lock.close();
		}
	});
}

async function crashOwner(root: StoreRoot, plan: CaptureCleanupPlan, phase: string): Promise<unknown> {
	const child = createTestProcess(() =>
		fork(new URL("capture-cleanup-owner.ts", import.meta.url), [root.path, JSON.stringify(plan), phase], {
			execArgv: [],
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		}),
	);
	const message: Promise<readonly unknown[]> = once(child, "message");
	const exited: Promise<readonly unknown[]> = once(child, "exit");
	try {
		const [ready] = await Promise.race([message, exited]);
		return ready;
	} finally {
		child.kill("SIGKILL");
		const [, signal] = await exited;
		assert.strictEqual(signal, "SIGKILL");
	}
}

async function fillOperationDirectory(root: StoreRoot): Promise<void> {
	const existing = await readdir(root.paths.operations);
	await pMap(
		Array.from({ length: 4096 - existing.length }, (_, index) => `${index.toString(16).padStart(64, "0")}.capture`),
		(name) => mkdir(join(root.paths.operations, name), { mode: 0o700 }),
		{ concurrency: 8, stopOnError: false },
	);
}

async function crashAfterIntent(root: StoreRoot, plan: CaptureCleanupPlan): Promise<void> {
	assert.deepStrictEqual(await crashOwner(root, plan, "after-intent"), { phase: "after-intent" });
}

async function pendingCleanupRecord(root: StoreRoot, operation: OperationKey) {
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
	const pending = await root.run((scope) => namespace.read(operation, scope));
	assert.ok(pending?.kind === "capture-cleanup" && pending.deletion === "pending");
	return pending;
}

async function liveCleanupWithCompletionReserve(root: StoreRoot) {
	const { candidate, capture } = await retiredCopy(root);
	const cleanup = new CaptureCleanup(root);
	const plan = await cleanup.plan(candidate);
	await crashAfterIntent(root, plan);
	const pending = await pendingCleanupRecord(root, plan.operation);
	const { completionStage: _stageIdentity, ...core } = pending;
	const complete = Buffer.from(JSON.stringify({ ...core, deletion: "complete" }));
	const { record } = root.operationPaths(plan.operation);
	const reserve = cleanupCompletionPath(root, plan.operation);
	return { capture, cleanup, plan, complete, reserve, record };
}

async function moveWithMissingAsset(from: string, to: string): Promise<void> {
	await rename(from, to);
	await unlink(join(to, "assets", "binary.bin"));
}

async function crashThenRemoveAsset(root: StoreRoot, plan: CaptureCleanupPlan, capture: string): Promise<void> {
	await crashAfterIntent(root, plan);
	await unlink(join(capture, "files", "assets", "binary.bin"));
}

function driftSealWitness(
	seal: string,
	field: "ctime" | "birth time",
	phase: "before read" | "after read",
): CaptureCleanupTreeIo {
	const witness = phase === "before read" ? 1 : 2;
	const sealHandle: { fd?: number } = {};
	let stats = 0;
	let birthTimes = 0;
	return {
		...nodeCaptureCleanupTreeIo,
		openRead: async (path) => {
			const handle = await nodeCaptureCleanupTreeIo.openRead(path);
			if (path !== seal) {
				return handle;
			}
			sealHandle.fd = handle.fd;
			const stat = handle.stat.bind(handle);
			const close = handle.close.bind(handle);
			return Object.assign(handle, {
				close: () => {
					delete sealHandle.fd;
					return close();
				},
				stat: async (options?: { readonly bigint?: boolean }) => {
					if (options?.bigint !== true) {
						return stat();
					}
					const precise = await stat({ bigint: true });
					stats += 1;
					return field === "ctime" && stats === witness
						? Object.assign(precise, { ctimeNs: precise.ctimeNs + 1n })
						: precise;
				},
			});
		},
		birthTime: async (entry) => {
			const actual = await nodeCaptureCleanupTreeIo.birthTime(entry);
			if (entry === sealHandle.fd) {
				birthTimes += 1;
				if (field === "birth time" && birthTimes === witness && actual !== undefined) {
					return actual + 1n;
				}
			}
			return actual;
		},
	};
}

async function completeCleanup(root: StoreRoot, plan: CaptureCleanupPlan): Promise<void> {
	assert.deepStrictEqual(await new CaptureCleanup(root).apply(plan, () => plan.digest), {
		receipt: { ...plan, deletion: "complete" },
	});
}

async function seedUnrelatedCleanup(root: StoreRoot) {
	const other = await seedRetiredCopy(root);
	const plan = await new CaptureCleanup(root).plan(other.candidate);
	await completeCleanup(root, plan);
}

async function leaveCleanupPending(root: StoreRoot, plan: CaptureCleanupPlan): Promise<void> {
	const { record } = root.operationPaths(plan.operation);
	const reserve = cleanupCompletionPath(root, plan.operation);
	const failure = new Error("Stop after committing intent");
	const cleanup = new CaptureCleanup(root, { rename: faultAfterCleanupRename(reserve, "pending", failure) });
	assert.deepStrictEqual(await cleanup.apply(plan, () => plan.digest), {
		receipt: { ...plan, deletion: "pending" },
		failure: new AtomicFileError("io", record, { cause: failure }),
	});
}

function denyJournalRead(journal: string, failure: Readonly<Error>): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: (path, flags, mode) =>
			path === journal ? Promise.reject(failure) : nodeAtomicFileIo.open(path, flags, mode),
	};
}

async function crashBeforeIntent(root: StoreRoot, plan: CaptureCleanupPlan): Promise<string> {
	const before = new Set(await readdir(root.paths.operations));
	assert.deepStrictEqual(await crashOwner(root, plan, "before-intent"), { phase: "before-intent" });
	const names = await readdir(root.paths.operations);
	const reserved = basename(cleanupCompletionPath(root, plan.operation));
	const added = names.filter((name) => !before.has(name) && name !== reserved);
	const [name] = added;
	assert.ok(added.length === 1 && name !== undefined);
	return join(root.paths.operations, name);
}

describe("retired COPY capture cleanup", () => {
	it("reports a conflict when a new copy reuses a completed cleanup ID", async () => {
		await withReferenceStore(async (root) => {
			const { copies, input, candidate } = await retiredCopy(root);
			const plan = await new CaptureCleanup(root).plan(candidate);
			await completeCleanup(root, plan);
			const reused = { ...input, operationId: plan.operation.operationId };
			await expect(root.run((scope) => copies.attachDraft(reused, scope))).rejects.toStrictEqual(
				new CopyAttachmentConflictError("operation"),
			);
			await completeCleanup(root, plan);
		});
	});

	it("confirms the exact retired capture without holding fences and preserves COPY replay and edits", async () => {
		await withReferenceStore(async (root) => {
			const { input, original, gate, copies, copied, copy, candidate, capture } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const before = createEvidence(root, copy.operation);
			assert.ok(before);
			const seal = await readFile(join(capture, "sealed.json"));
			const destination = join(copied.binding.draft.directory, copied.binding.draft.entryFile);
			const source = join(original.binding.draft.directory, original.binding.draft.entryFile);
			const sourceBefore = await readFile(source);
			await writeFile(destination, "new edits");
			const contents = await readdir(root.paths.operations);
			const plan = await cleanup.plan(candidate);
			expect({ ...plan, digest: /^[a-f\d]{64}$/u.test(plan.digest) }).toStrictEqual({
				...candidate,
				root: root.path,
				bytes: copy.capture?.totalBytes,
				captureDigest: copy.capture?.digest,
				digest: true,
			});
			expect({
				declined: await cleanup.apply(plan, () => false),
				operations: await readdir(root.paths.operations),
				payload: await readFile(join(capture, "files", "assets", "binary.bin")),
			}).toStrictEqual({ declined: undefined, operations: contents, payload: Buffer.from([0, 255, 128, 1]) });
			const confirmed = await cleanup.apply(plan, async (proposal) => {
				expect({
					proposal,
					target: await root.locks.probe(root.operationPaths(candidate.target).lock),
					namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
				}).toStrictEqual({ proposal: plan, target: "free", namespace: "free" });
				return proposal.digest;
			});
			gate.active = false;
			expect({
				confirmed,
				capture: await readdir(capture),
				seal: await readFile(join(capture, "sealed.json")),
				record: createEvidence(root, copy.operation),
				destination: await readFile(destination, "utf8"),
				source: await readFile(source),
				copyReplay: await root.run((scope) => copies.attachDraft(input, scope)),
				cleanupReplay: await cleanup.apply(plan, unexpectedConfirmation),
			}).toStrictEqual({
				confirmed: { receipt: { ...plan, deletion: "complete" } },
				capture: ["sealed.json"],
				seal,
				record: before,
				destination: "new edits",
				source: sourceBefore,
				copyReplay: copied,
				cleanupReplay: confirmed,
			});
		});
	});

	it("attributes only canonical cleanup journal bytes to the checked COPY birth and leaves missing provenance unassigned", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, copy, input } = await retiredCopy(root);
			const { workspaceId: sourceWorkspace } = input.request.source.birthOwner;
			const service = new AuthoringService(root);
			const context = {
				sessionId: candidate.operation.sessionId,
				workspaceId: copy.result.initialArtefact.workspaceId,
				signal: new AbortController().signal,
			};
			const usage = (scope: Scope, workspaceId = context.workspaceId) =>
				service.publishedContentUsage({ ...context, workspaceId }, { scope });
			const before = await usage("global");
			const session = await usage("session");
			const workspace = await usage("workspace");
			const otherWorkspace = await usage("workspace", sourceWorkspace);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(candidate);
			const paths = root.operationPaths(candidate.operation);
			const crashed = await crashOwner(root, plan, "before-completion");
			const pending = await readFile(paths.record);
			expect({ crashed, deletion: await cleanupDeletion(root, plan), usage: await usage("global") }).toStrictEqual({
				crashed: { phase: "before-completion" },
				deletion: "pending",
				usage: { ...before, checkedOperationJournalBytes: before.checkedOperationJournalBytes + pending.length },
			});
			await expect(cleanup.apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
				receipt: { ...plan, deletion: "complete" },
			});
			const complete = await readFile(paths.record, "utf8");
			const completeText = `${complete}\n `;
			await writeFile(paths.record, completeText);
			const bytes = Buffer.byteLength(completeText);
			expect({
				session: await usage("session"),
				workspace: await usage("workspace"),
				other: await usage("workspace", sourceWorkspace),
			}).toStrictEqual({
				session: { ...session, checkedOperationJournalBytes: session.checkedOperationJournalBytes + bytes },
				workspace: { ...workspace, checkedOperationJournalBytes: workspace.checkedOperationJournalBytes + bytes },
				other: otherWorkspace,
			});
			const copyText = createEvidence(root, copy.operation)?.["receipt"];
			assert.ok(typeof copyText === "string");
			const copyBytes = Buffer.byteLength(copyText);
			const inventory = async () => ({
				list: await service.list(context, { scope: "global" }),
				gallery: await service.readGallery(context, { scope: "global", query: "" }),
			});
			const passive = await inventory();
			const intent = decodeCaptureCleanupRecord(JSON.parse(complete), candidate.operation, root.fileLimits);
			const copyDigest = "0".repeat(64);
			const digest = captureCleanupDigest(intent, copyDigest, intent.proof);
			const conflict = new StorageRecordError(
				"catalogue operation",
				new InputValidationError("Capture cleanup target disagrees with its COPY receipt"),
			);
			await writeFile(paths.record, JSON.stringify({ ...intent, copyDigest, digest }));
			const mismatched = { usage: await Promise.allSettled([usage("global")]), inventory: await inventory() };
			await writeFile(paths.record, completeText);
			replaceAttachment(root, copy.operation, { ...copy, state: "reserved" });
			const reserved = { usage: await Promise.allSettled([usage("global")]), inventory: await inventory() };
			removeAttachment(root, copy.operation);
			expect({
				mismatched,
				reserved: reserved.usage,
				inventoryWithoutTarget: await inventory(),
				global: await usage("global"),
				workspace: await usage("workspace"),
				session: await usage("session"),
			}).toStrictEqual({
				mismatched: { usage: [{ status: "rejected", reason: conflict }], inventory: passive },
				reserved: [{ status: "rejected", reason: conflict }],
				inventoryWithoutTarget: reserved.inventory,
				global: {
					...before,
					checkedOperationJournalBytes: before.checkedOperationJournalBytes - copyBytes + bytes,
					unassignedOperationJournalBytes: bytes,
				},
				workspace: {
					...workspace,
					checkedOperationJournalBytes: workspace.checkedOperationJournalBytes - copyBytes,
				},
				session: {
					...session,
					checkedOperationJournalBytes: session.checkedOperationJournalBytes - copyBytes + bytes,
				},
			});
		});
	});

	it.each([
		["foreign root", (path: string) => join(path, "other-store")],
		["unnormalised active root", (path: string) => `${path}/.`],
	] as const)("rejects a cleanup journal naming a %s only for usage", async (_variant, storedRoot) => {
		await withReferenceStore(async (root) => {
			const { candidate, copy } = await retiredCopy(root);
			const plan = await new CaptureCleanup(root).plan(candidate);
			await completeCleanup(root, plan);
			const { record } = root.operationPaths(plan.operation);
			const context = { ...copy.result.initialArtefact, signal: new AbortController().signal };
			const service = new AuthoringService(root);
			const inventory = async () => ({
				list: await service.list(context, { scope: "global" }),
				gallery: await service.readGallery(context, { scope: "global", query: "" }),
			});
			const passive = await inventory();
			const original = decodeCaptureCleanupRecord(
				JSON.parse(await readFile(record, "utf8")),
				plan.operation,
				root.fileLimits,
			);
			const copyOfRecord = { ...original, root: storedRoot(root.path) };
			const digest = captureCleanupDigest(copyOfRecord, original.copyDigest, original.proof);
			await writeFile(record, JSON.stringify({ ...copyOfRecord, digest }));
			await expect(service.publishedContentUsage(context, { scope: "global" })).rejects.toStrictEqual(
				new StorageRecordError(
					"catalogue operation",
					new InputValidationError("Invalid cleanup root or duplicate target"),
				),
			);
			await expect(inventory()).resolves.toStrictEqual(passive);
		});
	});

	it("rejects a cleanup receipt that targets another cleanup during usage inspection", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, copy } = await retiredCopy(root);
			const plan = await new CaptureCleanup(root).plan(candidate);
			await completeCleanup(root, plan);
			const path = root.operationPaths(plan.operation).record;
			const raw = await readFile(path, "utf8");
			const original = decodeCaptureCleanupRecord(JSON.parse(raw), plan.operation, root.fileLimits);
			const operation = { ...plan.operation, operationId: newOperationId() };
			const invalid = { ...original, operation, target: plan.operation };
			const digest = captureCleanupDigest(invalid, original.copyDigest, original.proof);
			await writeFile(root.operationPaths(operation).record, JSON.stringify({ ...invalid, digest }), { mode: 0o600 });
			const context = { ...copy.result.initialArtefact, signal: new AbortController().signal };
			await expect(
				new AuthoringService(root).publishedContentUsage(context, { scope: "global" }),
			).rejects.toStrictEqual(
				new StorageRecordError("catalogue operation", new InputValidationError("Expected a COPY receipt for cleanup")),
			);
		});
	});

	it.each([
		[
			"present",
			(root: StoreRoot, operation: OperationKey) => {
				assert.ok(createEvidence(root, operation));
			},
			() => 0,
		],
		["missing", removeAttachment, (bytes: number) => bytes],
	] as const)(
		"rejects duplicate cleanup target digests only for usage when the COPY receipt is %s",
		async (_target, prepare, unassigned) => {
			await withReferenceStore(async (root) => {
				const { candidate, copy } = await retiredCopy(root);
				const cleanup = new CaptureCleanup(root);
				const plan = await cleanup.plan(candidate);
				await crashAfterIntent(root, plan);
				prepare(root, copy.operation);
				const original = await pendingCleanupRecord(root, plan.operation);
				const context = { ...copy.result.initialArtefact, signal: new AbortController().signal };
				const service = new AuthoringService(root);
				const inventory = async () => ({
					list: await service.list(context, { scope: "global" }),
					gallery: await service.readGallery(context, { scope: "global", query: "" }),
				});
				const passive = await inventory();
				const single = await service.publishedContentUsage(context, { scope: "global" });
				const singleJournal = await readFile(root.operationPaths(plan.operation).record);
				expect(single.unassignedOperationJournalBytes).toBe(unassigned(singleJournal.byteLength));
				const operation = { ...plan.operation, operationId: newOperationId() };
				const { completionStage: _stage, ...core } = original;
				const duplicate = { ...core, operation, deletion: "complete" };
				const digest = captureCleanupDigest(duplicate, original.copyDigest, original.proof);
				await writeFile(root.operationPaths(operation).record, JSON.stringify({ ...duplicate, digest }), {
					mode: 0o600,
				});
				await expect(service.publishedContentUsage(context, { scope: "global" })).rejects.toStrictEqual(
					new StorageRecordError(
						"catalogue operation",
						new InputValidationError("Invalid cleanup root or duplicate target"),
					),
				);
				await expect(inventory()).resolves.toStrictEqual(passive);
			});
		},
	);

	it("keeps publication cursors independent of a reserve created before any intent", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture, copy } = await retiredCopy(root);
			const first = publicationInput();
			const publications = new Publications(root, new PublicationProtocol());
			const published = await root.run((scope) => publications.publish(first, scope));
			await root.run((scope) => publications.publish(nextPublication(first, published), scope));
			const { sessionId, consumerId } = first.origin;
			const list = (filter: unknown) =>
				root.run((scope) => publications.operations({ sessionId, consumerId }, filter, scope));
			const page = await list({ limit: 1 });
			assert.notEqual(page.nextCursor, undefined);
			const filter = { cursor: page.nextCursor, limit: 1 };
			const remaining = await list(filter);
			const service = new AuthoringService(root);
			const context = { ...copy.result.initialArtefact, signal: new AbortController().signal };
			const usage = await service.publishedContentUsage(context, { scope: "global" });
			const plan = await new CaptureCleanup(root).plan(candidate);
			const payload = await captureState(capture);
			const names = await readdir(root.paths.operations);
			await expect(crashOwner(root, plan, "after-reserve")).resolves.toStrictEqual({ phase: "after-reserve" });
			await expect(list(filter)).resolves.toStrictEqual(remaining);
			const reserve = cleanupCompletionPath(root, plan.operation);
			const paths = root.operationPaths(plan.operation);
			const after = await readdir(root.paths.operations);
			expect({
				added: after.filter((name) => !names.includes(name)),
				reserve: await readFile(reserve),
				deletion: await cleanupDeletion(root, plan),
				usage: await service.publishedContentUsage(context, { scope: "global" }),
				payload: await captureState(capture),
				pathBytes: Buffer.byteLength(reserve),
			}).toStrictEqual({
				added: [basename(reserve)],
				reserve: Buffer.alloc(0),
				deletion: undefined,
				usage,
				payload,
				pathBytes: Buffer.byteLength(paths.capture),
			});
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			const other = { ...plan.operation, operationId: newOperationId() };
			const admit = (operation: OperationKey) =>
				root.run((scope) => namespace.admit(operation, scope, () => new CopyAttachmentConflictError("operation")));
			expect({
				admission: await Promise.allSettled([
					admit(plan.operation),
					admit(other),
					new CaptureCleanup(root).apply(plan, () => plan.digest),
				]),
				reserve: await readFile(reserve),
			}).toStrictEqual({
				admission: [
					{ status: "rejected", reason: new PublicationPartialOperationError() },
					{ status: "fulfilled", value: undefined },
					{ status: "rejected", reason: new PublicationPartialOperationError() },
				],
				reserve: Buffer.alloc(0),
			});
			await writeFile(paths.capture, "", { mode: 0o600, flag: "wx" });
			await expect(Promise.allSettled([list(filter), admit(other)])).resolves.toStrictEqual([
				{ status: "fulfilled", value: remaining },
				{ status: "fulfilled", value: undefined },
			]);
		});
	});

	it("keeps publication cursors independent of known cleanup intent and staging paths", async () => {
		await withReferenceStore(async (root) => {
			const { candidate } = await retiredCopy(root);
			const first = publicationInput();
			const gate = new PublicationProtocol();
			const publications = new Publications(root, gate);
			const published = await root.run((scope) => publications.publish(first, scope));
			await root.run((scope) => publications.publish(nextPublication(first, published), scope));
			const { sessionId, consumerId } = first.origin;
			const list = (filter: unknown) =>
				root.run((scope) => publications.operations({ sessionId, consumerId }, filter, scope));
			const page = await list({ limit: 1 });
			assert.notEqual(page.nextCursor, undefined);
			const filter = { cursor: page.nextCursor, limit: 1 };
			const remaining = await list(filter);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(candidate);
			await expect(crashOwner(root, plan, "before-intent")).resolves.toStrictEqual({ phase: "before-intent" });
			const staged = await list(filter);
			await expect(crashOwner(root, plan, "after-intent")).resolves.toStrictEqual({ phase: "after-intent" });
			const pending = await list(filter);
			await expect(cleanup.apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
				receipt: { ...plan, deletion: "complete" },
			});
			expect({ staged, pending, complete: await list(filter) }).toStrictEqual({
				staged: remaining,
				pending: remaining,
				complete: remaining,
			});
			await writeFile(join(root.paths.operations, ".atomic-unrelated.tmp"), "");
			await expect(list(filter)).resolves.toStrictEqual(remaining);
		});
	});

	it("inspects and removes a moved payload whose live descendant fills the path budget", async () => {
		await withReferenceStore(async (root) => {
			const asset = "a".repeat(FILE_PATH_LIMITS.componentBytes);
			const { candidate, capture } = await retiredCopy(root, asset);
			const pathBudget = Buffer.byteLength(join(capture, "files", "assets", asset));
			let moved = false;
			const cleanup = new CaptureCleanup(root, {
				treeIo: {
					...nodeCaptureCleanupTreeIo,
					rename: async (from, to) => {
						requirePathBudget(from, pathBudget);
						requirePathBudget(to, pathBudget);
						await rename(from, to);
						moved = true;
					},
					openRead: async (path) => {
						requirePathBudget(path, pathBudget);
						const handle = await nodeCaptureCleanupTreeIo.openRead(path);
						return handle;
					},
					unlink: async (path) => {
						requirePathBudget(path, pathBudget);
						await nodeCaptureCleanupTreeIo.unlink(path);
					},
				},
			});
			const plan = await cleanup.plan(candidate);
			const outcome = await cleanup.apply(plan, (proposal) => proposal.digest);
			expect({ moved, outcome, capture: await readdir(capture) }).toStrictEqual({
				moved: true,
				outcome: { receipt: { ...plan, deletion: "complete" } },
				capture: ["sealed.json"],
			});
		});
	});

	it("rechecks physical identity after confirmation, even for a byte-identical replacement", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(candidate);
			const path = join(capture, "files", "index.html");
			const moved = join(root.paths.temporary, "original");
			const contents = await readFile(path);
			await expect(
				cleanup.apply(plan, async (proposal) => {
					await rename(path, moved);
					await writeFile(path, contents, { mode: 0o600 });
					return proposal.digest;
				}),
			).rejects.toStrictEqual(new CaptureCleanupConflictError("plan"));
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			expect({
				operation: await root.run((scope) => namespace.read(candidate.operation, scope)),
				replacement: await readFile(path),
				original: await readFile(moved),
			}).toStrictEqual({ operation: undefined, replacement: contents, original: contents });
		});
	});

	it("refuses cleanup when an admitted store cannot report a birth time for its root", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture, copy } = await seedRetiredCopy(root);
			assert.ok(copy.capture);
			const plan = {
				...candidate,
				root: root.path,
				bytes: copy.capture.totalBytes,
				captureDigest: copy.capture.digest,
				digest: "a".repeat(64),
			};
			const before = await draftTree(capture);
			const unsupported = new CaptureCleanup(root, { treeIo: unavailableBirthTime(root) });
			const refusal = new CaptureCleanupBirthTimeUnavailableError(root.path);
			await expect(unsupported.plan(candidate)).rejects.toStrictEqual(refusal);
			await expect(unsupported.apply(plan, unexpectedConfirmation)).rejects.toStrictEqual(refusal);
			expect({ deletion: await cleanupDeletion(root, plan), capture: await draftTree(capture) }).toStrictEqual({
				deletion: undefined,
				capture: before,
			});
		});
	});

	it.each([
		["directory", "", "index.html"],
		["file", "index.html", ""],
	] as const)("verifies the moved %s identity before any deletion", async (_kind, name, relative) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const payload = join(capture, "files");
			const source = join(payload, name);
			const original = join(root.paths.temporary, "original");
			const fault: { moved?: { readonly quarantine: string; readonly contents: string }; removals: number } = {
				removals: 0,
			};
			const cleanup = new CaptureCleanup(root, {
				treeIo: {
					...nodeCaptureCleanupTreeIo,
					rename: async (from, to) => {
						assert.strictEqual(from, payload);
						const contents = await replaceBeforeMove(source, original, relative);
						await rename(from, to);
						fault.moved = { quarantine: to, contents };
					},
					unlink: async (path) => {
						fault.removals += 1;
						await nodeCaptureCleanupTreeIo.unlink(path);
					},
					rmdir: async (path) => {
						fault.removals += 1;
						await nodeCaptureCleanupTreeIo.rmdir(path);
					},
				},
			});
			const plan = await cleanup.plan(candidate);
			const result = await cleanup.apply(plan, (proposal) => proposal.digest);
			expect(result?.receipt).toStrictEqual({ ...plan, deletion: "pending" });
			assert.ok(fault.moved);
			const { quarantine, contents } = fault.moved;
			expect(fault.removals).toBe(0);
			const unexpected = join(quarantine, name);
			expect(result?.failure).toStrictEqual(new TreeVerificationError(unexpected));
			await mkdir(payload, { mode: 0o700 });
			await writeFile(join(payload, "index.html"), "new pathname", { mode: 0o600 });
			const replay = await new CaptureCleanup(root).apply(plan, unexpectedConfirmation);
			expect({
				receipt: replay?.receipt,
				failure: replay?.failure,
				replacement: await readFile(join(unexpected, relative), "utf8"),
				original: await readFile(join(original, relative), "utf8"),
				live: await readFile(join(payload, "index.html"), "utf8"),
			}).toStrictEqual({
				receipt: { ...plan, deletion: "pending" },
				failure: new TreeVerificationError(capture),
				replacement: contents,
				original: contents,
				live: "new pathname",
			});
		});
	});

	it.each(["live replay", "during move"] as const)("requires the full inventory %s", async (phase) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const plan = await new CaptureCleanup(root).plan(candidate);
			const phases = {
				"live replay": {
					prepare: () => crashThenRemoveAsset(root, plan, capture),
					rename,
					confirm: unexpectedConfirmation,
					location: "live",
				},
				"during move": {
					prepare: () => Promise.resolve(),
					rename: moveWithMissingAsset,
					confirm: () => plan.digest,
					location: "quarantined",
				},
			};
			const scenario = phases[phase];
			await scenario.prepare();
			const cleanup = new CaptureCleanup(root, { treeIo: { ...nodeCaptureCleanupTreeIo, rename: scenario.rename } });
			const outcome = await cleanup.apply(plan, scenario.confirm);
			await expect(captureState(capture)).resolves.toStrictEqual({
				location: scenario.location,
				paths: ["assets", "index.html"],
			});
			const directory = await capturePayloadDirectory(capture);
			expect({ outcome, deletion: await cleanupDeletion(root, plan) }).toStrictEqual({
				outcome: {
					receipt: { ...plan, deletion: "pending" },
					failure: new TreeVerificationError(join(directory, "assets")),
				},
				deletion: "pending",
			});
		});
	});

	it("rejects missing, reserved and published-source COPY targets without acquiring a fresh target lock", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const entered = Promise.withResolvers<void>();
			const go = Promise.withResolvers<void>();
			const copy = new CopyAttachments(root, draftCopyGate(), {
				drafts: {
					sourceIo: {
						...nodeDraftSourceIo,
						openRead: async (path) => {
							entered.resolve();
							await go.promise;
							return nodeDraftSourceIo.openRead(path);
						},
					},
				},
			});
			const committed = root.run((scope) => copy.attachDraft(input, scope));
			void Promise.allSettled([committed]);
			const cleanup = new CaptureCleanup(root);
			try {
				await entered.promise;
				const { operation: reserved } = await draftCopyRecord(root, input);
				const operation = { ...reserved, operationId: newOperationId() };
				const missing = { ...reserved, operationId: newOperationId() };
				await expect(
					Promise.allSettled([
						cleanup.plan({ operation, target: reserved }),
						cleanup.plan({ operation, target: missing }),
					]),
				).resolves.toStrictEqual([
					{ status: "rejected", reason: new CaptureCleanupConflictError("ineligible") },
					{ status: "rejected", reason: new CaptureCleanupConflictError("ineligible") },
				]);
			} finally {
				go.resolve();
				await committed;
			}
			const source = await attachmentSource(root);
			const reference = attachmentInput(source.first.version.ref);
			const versionCopy = { ...reference, request: { ...reference.request, mode: "copy" } };
			await root.run((scope) =>
				new CopyAttachments(root, { validate: () => true, consume: () => {} }).attach(versionCopy, scope),
			);
			const target = ownCopyAttachment(versionCopy, root.identity.storageId).operation;
			await expect(
				cleanup.plan({ operation: { ...target, operationId: newOperationId() }, target }),
			).rejects.toStrictEqual(new CaptureCleanupConflictError("ineligible"));
		});
	});

	it("does not adopt a completion reserve moved to the COPY capture name", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(candidate);
			await crashAfterIntent(root, plan);
			const payload = await captureState(capture);
			const legacy = root.operationPaths(plan.operation).capture;
			await rename(cleanupCompletionPath(root, plan.operation), legacy);
			expect({
				outcome: await cleanup.apply(plan, unexpectedConfirmation),
				payload: await captureState(capture),
				reserve: await readFile(legacy),
			}).toStrictEqual({
				outcome: { receipt: { ...plan, deletion: "pending" }, failure: new PublicationPartialOperationError() },
				payload,
				reserve: Buffer.alloc(0),
			});
		});
	});

	it("rejects a pending record without a bound completion reserve before deleting any payload", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const plan = await new CaptureCleanup(root).plan(candidate);
			await expect(crashOwner(root, plan, "after-intent")).resolves.toStrictEqual({ phase: "after-intent" });
			const { record: path } = root.operationPaths(plan.operation);
			const reserve = cleanupCompletionPath(root, plan.operation);
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			const record = await root.run((scope) => namespace.read(plan.operation, scope));
			assert.ok(record?.kind === "capture-cleanup");
			assert.strictEqual(record.deletion, "pending");
			const { completionStage, ...unbound } = record;
			assert.notStrictEqual(completionStage, undefined);
			const before = await draftTree(capture);
			const invalid = JSON.stringify(unbound);
			await writeFile(path, invalid);
			await expect(new CaptureCleanup(root).apply(plan, unexpectedConfirmation)).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			expect({
				payload: await draftTree(capture),
				record: await readFile(path, "utf8"),
				reserve: await readFile(reserve),
			}).toStrictEqual({ payload: before, record: invalid, reserve: Buffer.alloc(0) });
		});
	});

	it.each(["fresh", "quarantined"] as const)(
		"keeps the %s payload unchanged when its completion reserve cannot be opened for writing",
		async (phase) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				const reserve = cleanupCompletionPath(root, candidate.operation);
				const plan = await new CaptureCleanup(root).plan(candidate);
				const prepare = { fresh: () => Promise.resolve(), quarantined: () => prepareQuarantinedReplay(root, plan) };
				await prepare[phase]();
				const before = await captureState(capture);
				const failure = Object.assign(new Error("Completion reserve is not writable"), { code: "EACCES" });
				const mutations: string[] = [];
				const cleanup = new CaptureCleanup(root, {
					recordIo: denyCompletionWrite(reserve, failure),
					treeIo: {
						...nodeCaptureCleanupTreeIo,
						rename: async (from, to) => {
							mutations.push("rename");
							await nodeCaptureCleanupTreeIo.rename(from, to);
						},
						unlink: async (path) => {
							mutations.push("unlink");
							await nodeCaptureCleanupTreeIo.unlink(path);
						},
						rmdir: async (path) => {
							mutations.push("rmdir");
							await nodeCaptureCleanupTreeIo.rmdir(path);
						},
					},
				});
				const confirm = { fresh: () => plan.digest, quarantined: unexpectedConfirmation };
				const outcome = await cleanup.apply(plan, confirm[phase]);
				expect({
					outcome,
					mutations,
					payload: await captureState(capture),
					deletion: await cleanupDeletion(root, plan),
					reserve: await readFile(reserve),
				}).toStrictEqual({
					outcome: { receipt: { ...plan, deletion: "pending" }, failure },
					mutations: [],
					payload: before,
					deletion: "pending",
					reserve: Buffer.alloc(0),
				});
				await expect(new CaptureCleanup(root).apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "complete" },
				});
			});
		},
	);

	it.each(["oversized", "mismatched"] as const)(
		"rejects %s completion bytes before reclaiming the live payload",
		async (stage) => {
			await withReferenceStore(async (root) => {
				const { capture, cleanup, plan, complete, reserve } = await liveCleanupWithCompletionReserve(root);
				const bytes = {
					oversized: Buffer.concat([complete, Buffer.from([0])]),
					mismatched: Buffer.concat([Buffer.from("["), complete.subarray(1, 12)]),
				}[stage];
				await writeFile(reserve, bytes);
				const payload = await captureState(capture);
				expect({
					outcome: await cleanup.apply(plan, unexpectedConfirmation),
					payload: await captureState(capture),
					deletion: await cleanupDeletion(root, plan),
				}).toStrictEqual({
					outcome: { receipt: { ...plan, deletion: "pending" }, failure: new PublicationPartialOperationError() },
					payload,
					deletion: "pending",
				});
				await expect(readFile(reserve)).resolves.toStrictEqual(bytes);
			});
		},
	);

	it.each(["prefix", "complete"] as const)(
		"accepts a valid %s completion encoding before reclaiming the live payload",
		async (stage) => {
			await withReferenceStore(async (root) => {
				const { capture, cleanup, plan, complete, reserve, record } = await liveCleanupWithCompletionReserve(root);
				const sizes = { prefix: 12, complete: complete.byteLength };
				await writeFile(reserve, complete.subarray(0, sizes[stage]));
				expect({
					outcome: await cleanup.apply(plan, unexpectedConfirmation),
					payload: await captureState(capture),
					bytes: await readFile(record),
				}).toStrictEqual({
					outcome: { receipt: { ...plan, deletion: "complete" } },
					payload: { location: "absent", paths: [] },
					bytes: complete,
				});
				await expect(readFile(reserve)).rejects.toMatchObject({ code: "ENOENT" });
			});
		},
	);

	it("rejects a malformed cleanup record instead of treating it as committed permission", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const cleanup = failUnlink(root, "binary.bin", new Error("Stop after intent"));
			const plan = await cleanup.plan(candidate);
			await cleanup.apply(plan, (proposal) => proposal.digest);
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			const record = await root.run((scope) => namespace.read(plan.operation, scope));
			assert.ok(record?.kind === "capture-cleanup");
			const before = await draftTree(capture);
			await writeFile(
				root.operationPaths(plan.operation).record,
				JSON.stringify({ ...record, digest: "0".repeat(64) }),
			);
			await expect(cleanup.apply(plan, unexpectedConfirmation)).rejects.toBeInstanceOf(StorageRecordError);
			await expect(draftTree(capture)).resolves.toStrictEqual(before);
		});
	});

	it("fails closed on malformed, altered or unsealed evidence without installing approval", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture, copy } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const seal = join(capture, "sealed.json");
			const moved = join(root.paths.temporary, "seal");
			await rename(seal, moved);
			await expect(cleanup.plan(candidate)).rejects.toBeInstanceOf(TreeVerificationError);
			await rename(moved, seal);
			replaceAttachment(root, copy.operation, { ...copy, requestDigest: "invalid" });
			await expect(cleanup.plan(candidate)).rejects.toMatchObject({ name: "StorageRecordError" });
			replaceAttachment(root, copy.operation, copy);
			await writeFile(join(capture, "files", "index.html"), "changed bytes");
			await expect(cleanup.plan(candidate)).rejects.toBeInstanceOf(TreeVerificationError);
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			await expect(root.run((scope) => namespace.read(candidate.operation, scope))).resolves.toBeUndefined();
		});
	});

	it.each([
		["ctime", "before read"],
		["ctime", "after read"],
		["birth time", "before read"],
		["birth time", "after read"],
	] as const)("rejects a seal whose opened %s differs %s", async (field, phase) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const seal = join(capture, "sealed.json");
			const cleanup = new CaptureCleanup(root, { treeIo: driftSealWitness(seal, field, phase) });
			const before = await draftTree(capture);
			await expect(cleanup.plan(candidate)).rejects.toStrictEqual(new TreeVerificationError(seal));
			await expect(draftTree(capture)).resolves.toStrictEqual(before);
		});
	});

	it("serialises competing cleaners and permits committed COPY replay while exact unlink drains", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, input, copies, copied } = await retiredCopy(root);
			const targetPath = root.operationPaths(candidate.target).lock;
			const targetWait = controlCleanupTargetWait(root, targetPath);
			const reopened = await StoreRoot.open(root.path, { locks: targetWait.locks });
			try {
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const cleanup = new CaptureCleanup(reopened, {
					treeIo: {
						...nodeCaptureCleanupTreeIo,
						unlink: async (path) => {
							entered.resolve();
							await release.promise;
							await nodeCaptureCleanupTreeIo.unlink(path);
						},
					},
				});
				const plan = await cleanup.plan(candidate);
				const other = await cleanup.plan({
					...candidate,
					operation: { ...candidate.operation, operationId: newOperationId() },
				});
				const prompt = Promise.withResolvers<void>();
				const go = Promise.withResolvers<void>();
				const losing = cleanup.apply(other, async (proposal) => {
					prompt.resolve();
					await go.promise;
					return proposal.digest;
				});
				const losingFinished = losing.then(() => assert.fail("The contender finished without a target conflict"));
				const winning = (async () => {
					await Promise.race([prompt.promise, losingFinished]);
					return cleanup.apply(plan, (proposal) => proposal.digest);
				})();
				const outcomes = Promise.allSettled([winning, losing]);
				try {
					await Promise.race([entered.promise, winning.then(() => assert.fail("The winner did not pause at unlink"))]);
					const queued = targetWait.nextWait();
					go.resolve();
					await Promise.race([queued, losingFinished]);
					const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
					const operation = await root.run((scope) => namespace.read(candidate.operation, scope));
					assert.ok(operation?.kind === "capture-cleanup");
					expect({
						deletion: operation.deletion,
						target: await root.locks.probe(targetPath),
						fence: await root.locks.probe(join(root.paths.locks, "operations.lock")),
						replay: await root.run((scope) => copies.attachDraft(input, scope)),
					}).toStrictEqual({ deletion: "pending", target: "held", fence: "free", replay: copied });
				} finally {
					go.resolve();
					release.resolve();
					await outcomes;
				}
				await expect(outcomes).resolves.toStrictEqual([
					{ status: "fulfilled", value: { receipt: { ...plan, deletion: "complete" } } },
					{ status: "rejected", reason: new CaptureCleanupConflictError("competing-target") },
				]);
			} finally {
				await reopened.close();
			}
		});
	});

	it("rejects scope or digest substitution and cannot reuse a committed operation ID for another capture", async () => {
		await withReferenceStore(async (root) => {
			const first = await retiredCopy(root);
			const second = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(first.candidate);
			const other = await cleanup.plan({ operation: first.candidate.operation, target: second.candidate.target });
			expect(() => cleanup.plan({ ...first.candidate, operation: { ...plan.operation, consumerId: "wrong" } })).toThrow(
				InputValidationError,
			);
			await expect(cleanup.apply({ ...plan, digest: "0".repeat(64) }, unexpectedConfirmation)).rejects.toStrictEqual(
				new CaptureCleanupConflictError("plan"),
			);
			await expect(cleanup.apply(plan, () => other.digest)).rejects.toStrictEqual(
				new CaptureCleanupConflictError("plan"),
			);
			await cleanup.apply(plan, (proposal) => proposal.digest);
			await expect(cleanup.apply(other, unexpectedConfirmation)).rejects.toStrictEqual(
				new CaptureCleanupConflictError("operation"),
			);
			await expect(readdir(second.capture)).resolves.toStrictEqual(["files", "sealed.json"]);
		});
	});

	it.each([
		["confirmation", "LockCancelledError"],
		["staging", "AtomicFileError"],
		["commit", "LockCancelledError"],
	] as const)("classifies cancellation at %s by actual commitment", async (phase, failureName) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const controller = new AbortController();
			const cleanup = cancelCleanup(root, phase, () => {
				controller.abort();
			});
			const before = await draftTree(capture);
			const plan = await cleanup.plan(candidate);
			const confirm = {
				confirmation: () => {
					controller.abort();
					return plan.digest;
				},
				staging: () => plan.digest,
				commit: () => plan.digest,
			};
			const expected = {
				confirmation: { deletion: undefined, receipt: undefined },
				staging: { deletion: undefined, receipt: undefined },
				commit: { deletion: "pending", receipt: { ...plan, deletion: "pending" } },
			};
			const [outcome] = await Promise.allSettled([cleanup.apply(plan, confirm[phase], controller.signal)]);
			expect({
				...cleanupOutcome(outcome),
				deletion: await cleanupDeletion(root, plan),
				payload: await draftTree(capture),
			}).toStrictEqual({ ...expected[phase], failureName, payload: before });
		});
	});

	it.each(["uncommitted", "pending", "complete"] as const)(
		"stops after checking its %s record when cancellation interrupts the locked target read",
		async (state) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				await seedUnrelatedCleanup(root);
				const { record: own } = root.operationPaths(candidate.operation);
				const plan = await new CaptureCleanup(root).plan(candidate);
				const prepare = {
					uncommitted: () => Promise.resolve(),
					pending: leaveCleanupPending,
					complete: completeCleanup,
				};
				await prepare[state](root, plan);
				const before = await captureState(capture);
				const originalNames = await readdir(root.paths.operations);
				const controller = new AbortController();
				const namespace = join(root.paths.locks, "operations.lock");
				const { lock: targetLock } = root.operationPaths(candidate.target);
				const paused = pauseLockedTargetRead(root, candidate.target);
				const cleanup = new CaptureCleanup(root, { recordIo: paused.io });
				const applied = Promise.allSettled([cleanup.apply(plan, unexpectedConfirmation, controller.signal)]);
				try {
					await Promise.race([paused.entered, applied.then(() => assert.fail("Locked target read did not pause"))]);
					controller.abort();
					expect({
						drained: paused.drained(),
						namespace: await root.locks.probe(namespace),
						target: await root.locks.probe(targetLock),
					}).toStrictEqual({ drained: false, namespace: "held", target: "held" });
				} finally {
					paused.release();
					await applied;
				}
				const failure = new LockCancelledError(root.paths.operations);
				const expected = {
					uncommitted: { status: "rejected", reason: failure },
					pending: { status: "fulfilled", value: { receipt: { ...plan, deletion: "pending" }, failure } },
					complete: { status: "fulfilled", value: { receipt: { ...plan, deletion: "complete" }, failure } },
				};
				await expect(applied).resolves.toStrictEqual([expected[state]]);
				const laterReads = { uncommitted: [], pending: [own], complete: [own] };
				const deletion = { uncommitted: undefined, pending: "pending", complete: "complete" };
				const names = await readdir(root.paths.operations);
				expect({
					drained: paused.drained(),
					laterReads: paused.laterReads,
					namespace: await root.locks.probe(namespace),
					target: await root.locks.probe(targetLock),
					deletion: await cleanupDeletion(root, plan),
					names: names.toSorted(),
					payload: await captureState(capture),
				}).toStrictEqual({
					drained: true,
					laterReads: laterReads[state],
					namespace: "free",
					target: "free",
					deletion: deletion[state],
					names: originalNames.toSorted(),
					payload: before,
				});
			});
		},
	);

	it.each(["uncommitted", "pending"] as const)(
		"drains namespace scan cancellation with a %s operation",
		async (state) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				await seedUnrelatedCleanup(root);
				const { record: own } = root.operationPaths(candidate.operation);
				const plan = await new CaptureCleanup(root).plan(candidate);
				const receipt = { ...plan, deletion: "pending" } as const;
				const prepare = { uncommitted: () => Promise.resolve(), pending: leaveCleanupPending };
				await prepare[state](root, plan);
				const before = await draftTree(capture);
				const controller = new AbortController();
				const namespace = join(root.paths.locks, "operations.lock");
				const reopened = await StoreRoot.open(root.path, {
					locks: cancelNamespaceScope(root, namespace, controller.signal),
				});
				try {
					const paused = pauseJournalRead((path) => path !== own);
					const cleanup = new CaptureCleanup(reopened, { recordIo: paused.io });
					const applied = Promise.allSettled([cleanup.apply(plan, unexpectedConfirmation)]);
					try {
						await Promise.race([paused.entered, applied.then(() => assert.fail("Namespace read did not pause"))]);
						controller.abort();
						expect({ closed: paused.closed(), lock: await root.locks.probe(namespace) }).toStrictEqual({
							closed: false,
							lock: "held",
						});
					} finally {
						paused.release();
						await applied;
					}
					const failure = new LockCancelledError(root.paths.operations);
					const expected = {
						uncommitted: { status: "rejected", reason: failure },
						pending: { status: "fulfilled", value: { receipt, failure } },
					};
					await expect(applied).resolves.toStrictEqual([expected[state]]);
					expect({
						closed: paused.closed(),
						laterReads: paused.laterReads,
						lock: await root.locks.probe(namespace),
						payload: await draftTree(capture),
					}).toStrictEqual({
						closed: true,
						laterReads: [],
						lock: "free",
						payload: before,
					});
				} finally {
					await reopened.close();
				}
			});
		},
	);

	it.each(["target", "namespace"] as const)("rejects a %s lock without descriptor identity", async (fence) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const paths = {
				target: root.operationPaths(candidate.target).lock,
				namespace: join(root.paths.locks, "operations.lock"),
			};
			const path = paths[fence];
			const reopened = await StoreRoot.open(root.path, { locks: omitLockIdentity(root, path) });
			try {
				const before = await draftTree(capture);
				await expect(new CaptureCleanup(reopened).plan(candidate)).rejects.toStrictEqual(
					new UnsafeStoreEntryError(path),
				);
				expect({ lock: await root.locks.probe(path), payload: await draftTree(capture) }).toStrictEqual({
					lock: "free",
					payload: before,
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it.each(["target", "namespace"] as const)(
		"rejects a %s lock acquired outside the admitted lock directory",
		async (fence) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				const paths = {
					target: root.operationPaths(candidate.target).lock,
					namespace: join(root.paths.locks, "operations.lock"),
				};
				const redirected = redirectLock(root, paths[fence]);
				await redirected.prepare();
				const reopened = await StoreRoot.open(root.path, { locks: redirected.locks });
				try {
					const before = await draftTree(capture);
					const held = await root.locks.acquire(paths[fence]);
					try {
						await expect(new CaptureCleanup(reopened).plan(candidate)).rejects.toStrictEqual(
							new UnsafeStoreEntryError(root.paths.locks),
						);
						expect({
							payload: await draftTree(capture),
							substitute: await readFile(redirected.replacement, "utf8"),
						}).toStrictEqual({ payload: before, substitute: "not our lock" });
					} finally {
						await redirected.restore();
						await held.close();
					}
				} finally {
					await reopened.close();
				}
			});
		},
	);

	it("returns the pending receipt when namespace release fails after the intent rename or checked replay", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const failure = new Error("Controlled namespace release failure");
			const commit = { observed: false };
			const reopened = await StoreRoot.open(root.path, {
				locks: failNamespaceRelease(root, () => commit.observed, failure),
			});
			try {
				const cleanup = new CaptureCleanup(reopened, {
					rename: (temporary, path) => {
						nodeAtomicMetadataIo.rename(temporary, path);
						commit.observed = true;
					},
				});
				const plan = await cleanup.plan(candidate);
				const before = await draftTree(capture);
				await expect(cleanup.apply(plan, (proposal) => proposal.digest)).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "pending" },
					failure,
				});
				const replay = await cleanup.apply(plan, unexpectedConfirmation);
				expect({ replay, payload: await draftTree(capture) }).toStrictEqual({
					replay: { receipt: { ...plan, deletion: "pending" }, failure },
					payload: before,
				});
				const repaired = await new CaptureCleanup(root).apply(plan, unexpectedConfirmation);
				const complete = await cleanup.apply(plan, unexpectedConfirmation);
				expect({ repaired, complete }).toStrictEqual({
					repaired: { receipt: { ...plan, deletion: "complete" } },
					complete: { receipt: { ...plan, deletion: "complete" }, failure },
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it.each(["pending", "complete"] as const)(
		"keeps the exact %s receipt when an unrelated journal is unreadable",
		async (deletion) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				const cleanup = new CaptureCleanup(root);
				const plan = await cleanup.plan(candidate);
				const prepare = { pending: crashAfterIntent, complete: completeCleanup };
				await prepare[deletion](root, plan);
				const other = { ...plan.operation, operationId: newOperationId() };
				const { record } = root.operationPaths(other);
				await writeFile(record, "unreadable", { mode: 0o600 });
				const failure = new Error("Unrelated journal is unreadable");
				const replay = new CaptureCleanup(root, { recordIo: denyJournalRead(record, failure) });
				const before = await captureState(capture);
				await expect(replay.apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
					receipt: { ...plan, deletion },
					failure: new AtomicFileError("io", record, { cause: failure }),
				});
				await expect(replay.apply({ ...plan, digest: "0".repeat(64) }, unexpectedConfirmation)).rejects.toStrictEqual(
					new CaptureCleanupConflictError("plan"),
				);
				expect({ payload: await captureState(capture), deletion: await cleanupDeletion(root, plan) }).toStrictEqual({
					payload: before,
					deletion,
				});
			});
		},
	);

	it.each(["extra", "symlink", "hardlink", "replacement"] as const)(
		"does not touch an unexpected %s after a partial deletion",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				const failure = new Error("Controlled unlink failure after the first removal");
				const cleanup = failUnlink(root, "index.html", failure);
				const plan = await cleanup.plan(candidate);
				await expect(cleanup.apply(plan, (proposal) => proposal.digest)).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "pending" },
					failure,
				});
				const quarantine = await capturePayloadDirectory(capture);
				await expect(readdir(quarantine)).resolves.toStrictEqual(["index.html"]);
				const { path: unexpected, contents } = await unexpectedEntry(
					kind,
					join(quarantine, "index.html"),
					join(root.paths.temporary, "original"),
				);
				const resumed = await new CaptureCleanup(root).apply(plan, unexpectedConfirmation);
				assert.ok(resumed);
				expect({
					receipt: resumed.receipt,
					failed: Error.isError(resumed.failure),
					contents: await readFile(unexpected),
				}).toStrictEqual({ receipt: { ...plan, deletion: "pending" }, failed: true, contents });
			});
		},
	);

	it("does not remove a non-empty directory and resumes only after the obstruction is cleared", async () => {
		await withReferenceStore(async (root) => {
			const { candidate } = await retiredCopy(root);
			const obstruction: { path?: string } = {};
			const cleanup = new CaptureCleanup(root, {
				treeIo: {
					...nodeCaptureCleanupTreeIo,
					rmdir: async (path) => {
						obstruction.path = join(path, "unexpected");
						await writeFile(obstruction.path, "keep me", { mode: 0o600 });
						await nodeCaptureCleanupTreeIo.rmdir(path);
					},
				},
			});
			const plan = await cleanup.plan(candidate);
			const result = await cleanup.apply(plan, (proposal) => proposal.digest);
			assert.ok(result);
			const { path: unexpected } = obstruction;
			assert.ok(unexpected !== undefined);
			expect({
				receipt: result.receipt,
				error: Error.isError(result.failure),
				unexpected: await readFile(unexpected, "utf8"),
			}).toStrictEqual({
				receipt: { ...plan, deletion: "pending" },
				error: true,
				unexpected: "keep me",
			});
			await rename(unexpected, join(root.paths.temporary, "preserved"));
			await expect(new CaptureCleanup(root).apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
				receipt: { ...plan, deletion: "complete" },
			});
		});
	});

	it("leaves published versions, reference ledgers and catalogue entries unchanged", async () => {
		await withReferenceStore(async (root) => {
			const { first } = await attachmentSource(root);
			const { candidate } = await retiredCopy(root);
			const view = async () => ({
				artefacts: await draftTree(root.paths.artefacts),
				references: await draftTree(root.paths.references),
				active: await draftTree(root.paths.activeUses),
				tombstones: await draftTree(root.paths.tombstones),
				drafts: await draftTree(root.paths.drafts),
				catalogue: await viewCatalogue(root),
			});
			const references = new RetainedReferences(root);
			await root.run((scope) =>
				new ActiveUses(root).use(scope, first.version.ref, async () => {
					const snapshot = await root.run((admission) => references.run(admission, (fence) => fence.inspect()));
					const before = await view();
					const cleanup = new CaptureCleanup(root);
					const plan = await cleanup.plan(candidate);
					await expect(cleanup.apply(plan, (proposal) => proposal.digest)).resolves.toStrictEqual({
						receipt: { ...plan, deletion: "complete" },
					});
					await expect(view()).resolves.toStrictEqual(before);
					expect(snapshot.historyCoverage).toBe("unknown");
				}),
			);
		});
	});

	it("requires fresh approval after killing the owner before the intent rename", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const before = await draftTree(capture);
			const plan = await new CaptureCleanup(root).plan(candidate);
			await expect(crashOwner(root, plan, "before-intent")).resolves.toStrictEqual({ phase: "before-intent" });
			const reopened = await StoreRoot.open(root.path);
			try {
				const resume = new CaptureCleanup(reopened);
				const prompts: CaptureCleanupPlan[] = [];
				const outcome = await resume.apply(plan, (proposal) => {
					prompts.push(proposal);
					return false;
				});
				expect({
					outcome,
					prompts,
					deletion: await cleanupDeletion(root, plan),
					capture: await draftTree(capture),
				}).toStrictEqual({ outcome: undefined, prompts: [plan], deletion: undefined, capture: before });
				await expect(resume.apply(plan, (proposal) => proposal.digest)).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "complete" },
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it("preserves a partial initial write on reopen without deletion or a committed receipt", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const before = await draftTree(capture);
			const plan = await new CaptureCleanup(root).plan(candidate);
			const names = new Set(await readdir(root.paths.operations));
			await expect(crashOwner(root, plan, "partial-intent")).resolves.toStrictEqual({ phase: "partial-intent" });
			const after = await readdir(root.paths.operations);
			const stages = await Promise.all(
				after
					.filter((name) => !names.has(name))
					.map(async (name) => {
						const path = join(root.paths.operations, name);
						return { path, bytes: await readFile(path) };
					}),
			);
			expect(stages.map(({ bytes }) => bytes.length)).toContain(12);
			const reopened = await StoreRoot.open(root.path);
			try {
				const resume = new CaptureCleanup(reopened);
				const prompts: CaptureCleanupPlan[] = [];
				await expect(
					resume.apply(plan, (proposal) => {
						prompts.push(proposal);
						return false;
					}),
				).resolves.toBeUndefined();
				await expect(
					resume.apply(plan, (proposal) => {
						prompts.push(proposal);
						return proposal.digest;
					}),
				).rejects.toStrictEqual(new PublicationPartialOperationError());
				expect({
					prompts,
					deletion: await cleanupDeletion(reopened, plan),
					capture: await draftTree(capture),
				}).toStrictEqual({ prompts: [plan, plan], deletion: undefined, capture: before });
				const preserved = await Promise.all(stages.map(({ path }) => readFile(path)));
				expect(preserved).toStrictEqual(stages.map(({ bytes }) => bytes));
			} finally {
				await reopened.close();
			}
		});
	});

	it("checks the reusable staging slot rather than overwriting a non-regular entry", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(candidate);
			const stage = await crashBeforeIntent(root, plan);
			const parked = join(root.paths.temporary, "parked-stage");
			const before = await draftTree(capture);
			await rename(stage, parked);
			await symlink(parked, stage);
			await expect(cleanup.apply(plan, (proposal) => proposal.digest)).rejects.toStrictEqual(
				new UnsafeStoreEntryError(stage),
			);
			expect({
				stage: await readlink(stage),
				deletion: await cleanupDeletion(root, plan),
				capture: await draftTree(capture),
			}).toStrictEqual({ stage: parked, deletion: undefined, capture: before });
		});
	});

	it("preserves unrelated regular bytes occupying the cleanup stage before planning", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const stage = await crashBeforeIntent(root, await cleanup.plan(candidate));
			const parked = join(root.paths.temporary, "parked-stage");
			await rename(stage, parked);
			const unrelated = "unrelated regular file";
			await writeFile(stage, unrelated, { mode: 0o600, flag: "wx" });
			const before = await draftTree(capture);
			const plan = await cleanup.plan(candidate);
			await expect(cleanup.apply(plan, (proposal) => proposal.digest)).rejects.toStrictEqual(
				new PublicationPartialOperationError(),
			);
			expect({
				stage: await readFile(stage, "utf8"),
				deletion: await cleanupDeletion(root, plan),
				capture: await draftTree(capture),
			}).toStrictEqual({ stage: unrelated, deletion: undefined, capture: before });
		});
	});

	it("preserves an unrelated regular file occupying the completion reserve before approval", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const reserve = cleanupCompletionPath(root, candidate.operation);
			const unrelated = "unrelated completion slot";
			await writeFile(reserve, unrelated, { mode: 0o600, flag: "wx" });
			const before = await draftTree(capture);
			const plan = await cleanup.plan(candidate);
			await expect(cleanup.apply(plan, (proposal) => proposal.digest)).rejects.toStrictEqual(
				new PublicationPartialOperationError(),
			);
			expect({
				stage: await readFile(reserve, "utf8"),
				deletion: await cleanupDeletion(root, plan),
				capture: await draftTree(capture),
			}).toStrictEqual({ stage: unrelated, deletion: undefined, capture: before });
		});
	});

	it.each([
		["open", true, () => new PublicationPartialOperationError()],
		["close", false, (reserve: string) => new UnsafeStoreEntryError(reserve)],
	] as const)("preserves unrelated bytes replacing the completion reserve at %s", async (phase, empty, failure) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const { record } = root.operationPaths(candidate.operation);
			const reserve = cleanupCompletionPath(root, candidate.operation);
			const parked = join(root.paths.temporary, "parked-reserve");
			const unrelated = "unrelated completion bytes";
			const cleanup = new CaptureCleanup(root, {
				recordIo: replaceCompletionReserve(phase, reserve, parked, unrelated),
			});
			const plan = await cleanup.plan(candidate);
			const result = await cleanup.apply(plan, (proposal) => proposal.digest);
			const cause = failure(reserve);
			expect(result).toStrictEqual({
				receipt: { ...plan, deletion: "pending" },
				failure: new AtomicFileError("io", record, { cause }),
			});
			const deletion = await cleanupDeletion(root, plan);
			const contents = await readFile(reserve, "utf8");
			const original = await readFile(parked);
			expect({ deletion, contents, empty: original.length === 0 }).toStrictEqual({
				deletion: "pending",
				contents: unrelated,
				empty,
			});
			await rename(reserve, join(root.paths.temporary, "preserved-replacement"));
			await rename(parked, reserve);
			await expect(new CaptureCleanup(root).apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
				receipt: { ...plan, deletion: "complete" },
			});
			await expect(readdir(capture)).resolves.toStrictEqual(["sealed.json"]);
		});
	});

	it.each([
		["pending", true, "live"],
		["complete", false, "absent"],
	] as const)("returns the exact %s head when rename succeeds then throws", async (phase, reserved, payload) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const { record } = root.operationPaths(candidate.operation);
			const reserve = cleanupCompletionPath(root, candidate.operation);
			const failure = new Error("Rename reported failure after committing");
			const cleanup = new CaptureCleanup(root, {
				rename: faultAfterCleanupRename(reserve, phase, failure),
			});
			const plan = await cleanup.plan(candidate);
			await expect(cleanup.apply(plan, (proposal) => proposal.digest)).resolves.toStrictEqual({
				receipt: { ...plan, deletion: phase },
				failure: new AtomicFileError("io", record, { cause: failure }),
			});
			const names = await readdir(root.paths.operations);
			const state = await captureState(capture);
			expect({
				deletion: await cleanupDeletion(root, plan),
				reserve: names.includes(basename(reserve)),
				payload: state.location,
			}).toStrictEqual({ deletion: phase, reserve: reserved, payload });
			await expect(new CaptureCleanup(root).apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
				receipt: { ...plan, deletion: "complete" },
			});
		});
	});

	it("retains namespace child and release failures with a recovered receipt", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const { record } = root.operationPaths(candidate.operation);
			const renameFailure = new Error("Rename reported failure after committing");
			const childFailure = new Error("Tracked namespace I/O failed");
			const releaseFailure = new Error("Namespace release failed");
			let renamed = false;
			const reopened = await StoreRoot.open(root.path, {
				locks: failNamespaceRelease(root, () => renamed, releaseFailure, childFailure),
			});
			try {
				const cleanup = new CaptureCleanup(reopened, {
					rename: (from, to) => {
						nodeAtomicMetadataIo.rename(from, to);
						renamed = true;
						throw renameFailure;
					},
				});
				const plan = await cleanup.plan(candidate);
				const before = await draftTree(capture);
				const outcome = await cleanup.apply(plan, (proposal) => proposal.digest);
				expect({ receipt: outcome?.receipt, payload: await draftTree(capture) }).toStrictEqual({
					receipt: { ...plan, deletion: "pending" },
					payload: before,
				});
				assert.ok(outcome?.failure instanceof AggregateError);
				const [primary, release] = reportedErrors(outcome.failure);
				assert.ok(primary instanceof AggregateError);
				expect(primary.errors).toStrictEqual([
					new AtomicFileError("io", record, { cause: renameFailure }),
					childFailure,
				]);
				expect(release).toBe(releaseFailure);
				expect(outcome.failure.cause).toBe(primary);
			} finally {
				await reopened.close();
			}
		});
	});

	it.each([
		["absent", undefined, false, 0],
		["unreadable", "pending", true, 2],
		["different", "pending", true, 2],
	] as const)(
		"rolls back a failed intent rename only with a proven absent head (%s)",
		async (head, deletion, reserved, entriesAdded) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				const { record } = root.operationPaths(candidate.operation);
				const reserve = cleanupCompletionPath(root, candidate.operation);
				const { cleanup, renameFailure, readFailure } = failIntentRename(root, record, head);
				const expectedReadFailure = { absent: undefined, unreadable: readFailure, different: undefined };
				const plan = await cleanup.plan(candidate);
				const before = await draftTree(capture);
				const originalNames = await readdir(root.paths.operations);
				const failure: unknown = await cleanup.apply(plan, (proposal) => proposal.digest).catch(errorCause);
				expect(reportedErrors(failure)).toStrictEqual(
					intentRenameErrors(record, renameFailure, expectedReadFailure[head]),
				);
				const names = await readdir(root.paths.operations);
				expect({
					deletion: await cleanupDeletion(root, plan),
					reserve: names.includes(basename(reserve)),
					entriesAdded: names.length - originalNames.length,
					payload: await draftTree(capture),
				}).toStrictEqual({ deletion, reserve: reserved, entriesAdded, payload: before });
			});
		},
	);

	it.each(["enoent", "absent", "present", "unverified"] as const)(
		"allows freshly approved retry when the rollback intent slot is %s",
		async (state) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				const { record } = root.operationPaths(candidate.operation);
				const reserve = cleanupCompletionPath(root, candidate.operation);
				const fault = failIntentRollback(root, reserve, state);
				const plan = await fault.cleanup.plan(candidate);
				const before = await draftTree(capture);
				const failure = await fault.cleanup.apply(plan, () => plan.digest).catch(errorCause);
				await fault.restoreOperations();
				const stage = fault.stage();
				assert.ok(stage !== undefined);
				assert.ok(failure instanceof Error);
				const actualErrors = reportedErrors(failure);
				const primary = new AtomicFileError("io", record, { cause: fault.renameFailure });
				const retired = { unlinks: [stage, reserve], stage: false, reserve: false };
				const retained = { unlinks: [stage], stage: true, reserve: true };
				const expected = {
					enoent: { ...retired, errors: [primary] },
					absent: { ...retired, errors: [primary, fault.intentFailure] },
					present: { ...retained, errors: [primary, fault.intentFailure] },
					unverified: {
						...retained,
						errors: [primary, fault.intentFailure, new UnsafeStoreEntryError(root.paths.operations)],
					},
				};
				expect(failure.cause === actualErrors[0]).toBe(state !== "enoent");
				expect(actualErrors.includes(fault.intentFailure)).toBe(state !== "enoent");
				const names = await readdir(root.paths.operations);
				expect({
					errors: actualErrors,
					unlinks: fault.unlinks,
					stage: names.includes(basename(stage)),
					reserve: names.includes(basename(reserve)),
					deletion: await cleanupDeletion(root, plan),
					payload: await draftTree(capture),
				}).toStrictEqual({ ...expected[state], deletion: undefined, payload: before });
				const confirmations: CaptureCleanupPlan[] = [];
				const retry = new CaptureCleanup(root);
				const outcome = await retry.apply(plan, (shown) => {
					confirmations.push(shown);
					return shown.digest;
				});
				expect({ confirmations, outcome, payload: await captureState(capture) }).toStrictEqual({
					confirmations: [plan],
					outcome: { receipt: { ...plan, deletion: "complete" } },
					payload: { location: "absent", paths: [] },
				});
			});
		},
	);

	it.each(["enoent", "absent"] as const)(
		"reports an independent reserve unlink failure after rollback finds the intent %s",
		async (state) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				const { record } = root.operationPaths(candidate.operation);
				const reserve = cleanupCompletionPath(root, candidate.operation);
				const fault = failIntentRollback(root, reserve, state, true);
				const plan = await fault.cleanup.plan(candidate);
				const before = await draftTree(capture);
				const failure = await fault.cleanup.apply(plan, () => plan.digest).catch(errorCause);
				const stage = fault.stage();
				assert.ok(stage !== undefined);
				assert.ok(failure instanceof AggregateError);
				const primary = new AtomicFileError("io", record, { cause: fault.renameFailure });
				const errors = {
					enoent: [primary, fault.reserveFailure],
					absent: [primary, fault.intentFailure, fault.reserveFailure],
				};
				expect({
					errors: failure.errors,
					originalIntent: failure.errors.includes(fault.intentFailure),
					originalReserve: failure.errors.at(-1) === fault.reserveFailure,
					primaryCause: failure.cause === failure.errors[0],
				}).toStrictEqual({
					errors: errors[state],
					originalIntent: state === "absent",
					originalReserve: true,
					primaryCause: true,
				});
				await expect(readFile(stage)).rejects.toMatchObject({ code: "ENOENT" });
				expect({
					unlinks: fault.unlinks,
					reserve: await readFile(reserve),
					deletion: await cleanupDeletion(root, plan),
					payload: await draftTree(capture),
				}).toStrictEqual({ unlinks: [stage, reserve], reserve: Buffer.alloc(0), deletion: undefined, payload: before });
			});
		},
	);

	it("keeps uncommitted intent after failed head proof and requires fresh approval to replay it", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const { record } = root.operationPaths(candidate.operation);
			const reserve = cleanupCompletionPath(root, candidate.operation);
			const { cleanup, stage: attemptedStage, renameFailure, readFailure } = failIntentAndHeadProof(root, record);
			const plan = await cleanup.plan(candidate);
			const before = await draftTree(capture);
			const failure = await cleanup.apply(plan, () => plan.digest).catch(errorCause);
			expect(reportedErrors(failure)).toStrictEqual(intentRenameErrors(record, renameFailure, readFailure));
			const stage = attemptedStage();
			assert.ok(stage !== undefined);
			const staged = await readFile(stage);
			const confirmations: CaptureCleanupPlan[] = [];
			const declined = await cleanup.apply(plan, (shown) => {
				confirmations.push(shown);
				return false;
			});
			expect({
				confirmations,
				declined,
				deletion: await cleanupDeletion(root, plan),
				payload: await draftTree(capture),
				stage: await readFile(stage),
				reserve: await readFile(reserve),
			}).toStrictEqual({
				confirmations: [plan],
				declined: undefined,
				deletion: undefined,
				payload: before,
				stage: staged,
				reserve: Buffer.alloc(0),
			});
			const repaired = await cleanup.apply(plan, (shown) => {
				confirmations.push(shown);
				return shown.digest;
			});
			expect({ repaired, confirmations, payload: await captureState(capture) }).toStrictEqual({
				repaired: { receipt: { ...plan, deletion: "complete" } },
				confirmations: [plan, plan],
				payload: { location: "absent", paths: [] },
			});
			await expect(readFile(stage)).rejects.toMatchObject({ code: "ENOENT" });
			await expect(readFile(reserve)).rejects.toMatchObject({ code: "ENOENT" });
		});
	});

	it.each([
		["reserve", UnsafeStoreEntryError],
		["intent stage", AtomicFileError],
	] as const)("does not roll back a substitute at the fresh %s pathname", async (slot, failure) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const reserve = cleanupCompletionPath(root, candidate.operation);
			const parked = join(root.paths.temporary, "parked-slot");
			const unrelated = "unrelated bytes";
			const replaced = replaceFreshCleanupSlot(reserve, parked, unrelated, slot);
			const cleanup = new CaptureCleanup(root, { recordIo: replaced.io });
			const plan = await cleanup.plan(candidate);
			const before = await draftTree(capture);
			await expect(cleanup.apply(plan, (proposal) => proposal.digest)).rejects.toBeInstanceOf(failure);
			const path = replaced.path();
			assert.ok(path !== undefined);
			expect({
				substitute: await readFile(path, "utf8"),
				deletion: await cleanupDeletion(root, plan),
				payload: await draftTree(capture),
			}).toStrictEqual({ substitute: unrelated, deletion: undefined, payload: before });
		});
	});

	it.each([
		["fresh reserve", "uncommitted", "live"],
		["fresh intent", "uncommitted", "live"],
		["resumed intent", "uncommitted", "live"],
		["reserve preflight", "pending", "live"],
		["completion", "pending", "absent"],
	] as const)("rejects reused inode evidence when the %s descriptor is closed", async (phase, deletion, location) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const { record } = root.operationPaths(candidate.operation);
			const plan = await new CaptureCleanup(root).plan(candidate);
			const unrelated = "unrelated bytes";
			const fault = await reuseCleanupStage(root, plan, phase, unrelated);
			const [outcome] = await Promise.allSettled([fault.cleanup.apply(plan, () => plan.digest)]);
			const substitute = fault.substitute();
			assert.ok(substitute !== undefined);
			const unsafe = new UnsafeStoreEntryError(substitute);
			const failures = {
				"fresh reserve": unsafe,
				"fresh intent": new AtomicFileError("unsafe-source", substitute),
				"resumed intent": unsafe,
				"reserve preflight": unsafe,
				completion: new AtomicFileError("io", record, { cause: unsafe }),
			};
			const failure = failures[phase];
			const outcomes = {
				pending: { status: "fulfilled", value: { receipt: { ...plan, deletion: "pending" }, failure } },
				uncommitted: { status: "rejected", reason: failure },
			};
			const deletions = { pending: "pending", uncommitted: undefined };
			const payload = await captureState(capture);
			expect(outcome).toStrictEqual(outcomes[deletion]);
			expect({
				stage: await readFile(substitute, "utf8"),
				deletion: await cleanupDeletion(root, plan),
				location: payload.location,
			}).toStrictEqual({ stage: unrelated, deletion: deletions[deletion], location });
		});
	});

	it("checks the size of each cleanup record during planning and recovery", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const limited = new CaptureCleanup(root, { operationLimits: { recordBytes: 1 } });
			await expect(limited.plan(candidate)).rejects.toStrictEqual(new CaptureCleanupRecordLimitError(1));
			const plan = await new CaptureCleanup(root).plan(candidate);
			const before = await draftTree(capture);
			await crashAfterIntent(root, plan);
			await expect(limited.recover(plan.target, () => {})).rejects.toStrictEqual(
				new AtomicFileError("limit", root.operationPaths(plan.operation).record),
			);
			await expect(draftTree(capture)).resolves.toStrictEqual(before);
		});
	});

	it("recovers committed cleanup after a publication adds the 4097th directory entry", async () => {
		await withReferenceStore(async (root) => {
			const { capture, plan, reserve } = await liveCleanupWithCompletionReserve(root);
			await fillOperationDirectory(root);
			const publisher = new Publications(root, new PublicationProtocol());
			const input = publicationInput();
			const published = await root.run((scope) => publisher.publish(input, scope));
			const before = await readdir(root.paths.operations);
			const reopened = await StoreRoot.open(root.path);
			try {
				const cleanup = new CaptureCleanup(reopened);
				await expect(cleanup.recover(plan.target, () => {})).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "complete" },
				});
				const remaining = await readdir(root.paths.operations);
				expect({
					operations: remaining.toSorted(),
					capture: await readdir(capture),
					deletion: await cleanupDeletion(reopened, plan),
					publication: await root.run((scope) => publisher.publish(input, scope)),
				}).toStrictEqual({
					operations: before.filter((name) => name !== basename(reserve)).toSorted(),
					capture: ["sealed.json"],
					deletion: "complete",
					publication: published,
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it("preserves the staged intent and reserve of another cleanup", async () => {
		await withReferenceStore(async (root) => {
			const first = await retiredCopy(root);
			const second = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const firstPlan = await cleanup.plan(first.candidate);
			const stage = await crashBeforeIntent(root, firstPlan);
			const original = await readFile(stage);
			const reserve = cleanupCompletionPath(root, firstPlan.operation);
			await fillOperationDirectory(root);
			const secondPlan = await cleanup.plan(second.candidate);
			await expect(cleanup.apply(secondPlan, (proposal) => proposal.digest)).resolves.toStrictEqual({
				receipt: { ...secondPlan, deletion: "complete" },
			});
			expect({
				stage: await readFile(stage),
				reserve: await readFile(reserve),
				deletion: await cleanupDeletion(root, firstPlan),
			}).toStrictEqual({
				stage: original,
				reserve: Buffer.alloc(0),
				deletion: undefined,
			});
		});
	});

	it.each([
		["after-intent", "live", ["assets", "assets/binary.bin", "index.html"]],
		["after-move", "quarantined", ["assets", "assets/binary.bin", "index.html"]],
		["after-first-unlink", "quarantined", ["assets", "index.html"]],
		["partial-completion", "absent", []],
		["before-completion", "absent", []],
	] as const)("recovers from an owner killed at %s without confirming again", async (phase, location, paths) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const plan = await new CaptureCleanup(root).plan(candidate);
			await expect(crashOwner(root, plan, phase)).resolves.toStrictEqual({ phase });
			expect({
				...(await captureState(capture)),
				deletion: await cleanupDeletion(root, plan),
			}).toStrictEqual({ location, paths, deletion: "pending" });
			const reserve = cleanupCompletionPath(root, plan.operation);
			const bytes = await readFile(reserve);
			expect({ empty: bytes.length === 0, partial: bytes.length === 12 }).toStrictEqual({
				empty: location !== "absent",
				partial: phase === "partial-completion",
			});
			const reopened = await StoreRoot.open(root.path);
			try {
				await expect(new CaptureCleanup(reopened).apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "complete" },
				});
				await expect(readdir(capture)).resolves.toStrictEqual(["sealed.json"]);
				await expect(cleanupDeletion(reopened, plan)).resolves.toBe("complete");
				await expect(readFile(reserve)).rejects.toMatchObject({ code: "ENOENT" });
				await expect(new CaptureCleanup(reopened).apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "complete" },
				});
			} finally {
				await reopened.close();
			}
		});
	});
});
