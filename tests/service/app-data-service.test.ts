import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { IdentifierTypes, VersionRef } from "../../src/api/types.ts";
import { APP_DATA_LIMITS, AppDataConflictError, AppDataQuotaError } from "../../src/domain/app-data.ts";
import type { AppDataRemovalOperation } from "../../src/domain/app-data.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { AppDataAuthorityError, AppDataService } from "../../src/service/app-data-service.ts";
import type { AppDataAccess, AppDataAdmissionPort } from "../../src/service/app-data-service.ts";
import {
	AppDataRemovalBusyError,
	AppDataRemovalUncertainError,
	AppDataStore,
} from "../../src/storage/app-data-store.ts";
import type { AppDataRemovalResult, AppDataStoreOptions } from "../../src/storage/app-data-store.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { CheckedJsonRecordReader } from "../../src/storage/checked-json-record.ts";
import {
	errorCause,
	LeaseClosedError,
	LockCancelledError,
	LockTimeoutError,
	ManagedLockEvidenceUnavailableError,
	StorageIoError,
} from "../../src/storage/errors.ts";
import { nodeKernelLockIo } from "../../src/storage/kernel-lock-io.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLock, KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { nodeManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import { byteDigest } from "../../src/storage/sealed-tree-io.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { allocation } from "../domain/storage-model-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "../storage/retained-reference-fixtures.ts";

function fixtureId<Kind extends keyof IdentifierTypes>(kind: Kind, suffix: number): IdentifierTypes[Kind] {
	const parsed = parseIdentifier(kind, `${kind}_00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`);
	if (!parsed.ok) {
		throw new Error("Invalid fixture identifier");
	}
	return parsed.value;
}

function trackerAdmission(ref: VersionRef = allocation.ref, grant = "tracker-host", generation = 1, binding = 1) {
	let allowed = true;
	let writable = true;
	const permits = (access: AppDataAccess): boolean => allowed && (access === "read" || writable);
	const port: AppDataAdmissionPort = {
		admit: (access) =>
			Promise.resolve(
				permits(access)
					? {
							ref,
							bindingId: fixtureId("binding", binding),
							bindingGeneration: fixtureId("generation", generation),
							authority: grant,
							recheck: () => permits(access),
						}
					: undefined,
			),
	};
	return {
		port,
		revoke: () => {
			allowed = false;
		},
		readOnly: () => {
			writable = false;
		},
	};
}

function tracker(root: StoreRoot, admission = trackerAdmission(), options: AppDataStoreOptions = {}): AppDataService {
	return new AppDataService(new AppDataStore(root, options), admission.port);
}

function create(key: string, value: unknown, incarnation?: string) {
	return { key, value, operationId: newOperationId(), ...(incarnation === undefined ? {} : { incarnation }) };
}

function requireCursor(value?: string): string {
	if (value === undefined) {
		throw new Error("Expected a continuation cursor");
	}
	return value;
}

function applyConfirmedRemoval(
	root: StoreRoot,
	store: AppDataStore,
	operation: AppDataRemovalOperation,
	digest: string,
) {
	const { artefactId } = allocation.ref;
	return root.run(async (admission) => {
		const lock = await root.locks.acquire(join(root.paths.locks, "operations.lock"));
		try {
			const committed: { result?: AppDataRemovalResult } = {};
			const releaseFailures: Readonly<Error>[] = [];
			await lock.run(
				(scope) =>
					store.removeUnderOperationsFence(artefactId, operation, digest, scope, () => {}, {
						committed: (result) => {
							committed.result = result;
						},
						releaseFailed: (error) => {
							releaseFailures.push(error);
						},
					}),
				admission.signal,
			);
			expect(releaseFailures).toStrictEqual([]);
			return committed.result;
		} finally {
			await lock.close();
		}
	});
}

async function requireRemovalPreview(store: AppDataStore, operation: AppDataRemovalOperation) {
	const preview = await store.previewRemoval(allocation.ref.artefactId, operation, () => {});
	if (preview.status !== "unconfirmed") {
		throw new Error("Expected a new removal preview");
	}
	return preview;
}

const retiredEpoch = {
	incarnation: "00000000-0000-4000-8000-000000000001",
	receipts: [{ operation: "a".repeat(64), digest: "b".repeat(64), action: "create", key: "task" }],
	removal: { operationId: fixtureId("operation", 1), authority: "c".repeat(64), stateDigest: "d".repeat(64) },
};
const activeEpoch = {
	incarnation: "00000000-0000-4000-8000-000000000002",
	documents: [{ key: "task", revision: 1, value: "live" }],
	receipts: [{ operation: "e".repeat(64), digest: "f".repeat(64), action: "create", key: "task" }],
};
const otherRetiredEpoch = {
	incarnation: activeEpoch.incarnation,
	receipts: activeEpoch.receipts,
	removal: { ...retiredEpoch.removal, operationId: fixtureId("operation", 2) },
};
const invalidRetirementHistories = [
	{ kind: "no retired epoch", retired: [] },
	{ kind: "duplicate removal ID", retired: [retiredEpoch, { ...otherRetiredEpoch, removal: retiredEpoch.removal }] },
	{
		kind: "duplicate retired incarnation",
		retired: [retiredEpoch, { ...otherRetiredEpoch, incarnation: retiredEpoch.incarnation }],
	},
	{
		kind: "duplicate active incarnation",
		retired: [retiredEpoch],
		active: { ...activeEpoch, incarnation: retiredEpoch.incarnation },
	},
	{
		kind: "duplicate mutation in two retirements",
		retired: [retiredEpoch, { ...otherRetiredEpoch, receipts: retiredEpoch.receipts }],
	},
	{
		kind: "duplicate mutation in active and retired epochs",
		retired: [retiredEpoch],
		active: { ...activeEpoch, receipts: retiredEpoch.receipts },
	},
	{ kind: "empty receipt history", retired: [{ ...retiredEpoch, receipts: [] }] },
	{
		kind: "update without create",
		retired: [{ ...retiredEpoch, receipts: [{ ...retiredEpoch.receipts[0], action: "update" }] }],
	},
	{
		kind: "malformed removal ID",
		retired: [{ ...retiredEpoch, removal: { ...retiredEpoch.removal, operationId: "bad" } }],
	},
	{
		kind: "malformed removal authority",
		retired: [{ ...retiredEpoch, removal: { ...retiredEpoch.removal, authority: "bad" } }],
	},
	{
		kind: "malformed approved digest",
		retired: [{ ...retiredEpoch, removal: { ...retiredEpoch.removal, stateDigest: "bad" } }],
	},
	{ kind: "live values in retirement", retired: [{ ...retiredEpoch, documents: activeEpoch.documents }] },
];

function pauseStaging() {
	const staged = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const io = {
		...nodeAtomicFileIo,
		open: async (path: string, flags: number, mode?: number) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				close: async () => {
					await handle.close();
					staged.resolve();
					await release.promise;
				},
			};
		},
	};
	return { io, staged: staged.promise, resume: release.resolve };
}

function pauseAppDataDestinationProbe(path: string) {
	const probing = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const writes: string[] = [];
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (entry, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(entry, flags, mode);
			return {
				...handle,
				write: (...args) => {
					writes.push(entry);
					return handle.write(...args);
				},
			};
		},
		lstat: async (entry) => {
			if (entry === path) {
				probing.resolve();
				await resume.promise;
			}
			return nodeAtomicFileIo.lstat(entry);
		},
	};
	return { io, probing: probing.promise, resume: resume.resolve, writes };
}

function appDataLockPath(root: StoreRoot): string {
	return join(root.paths.locks, `app-data-${allocation.ref.artefactId}.lock`);
}

function pauseAppDataMetadata(path: string, turn: number) {
	const probing = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const actions: string[] = [];
	let visits = 0;
	let paused = false;
	const directoryIo = {
		...nodeManagedDirectoryIo,
		lstat: async (entry: string) => {
			if (paused) {
				actions.push(entry);
			}
			const info = await nodeManagedDirectoryIo.lstat(entry);
			if (entry === path && ++visits === turn) {
				paused = true;
				probing.resolve();
				await resume.promise;
				actions.push("metadata drained");
			}
			return info;
		},
	};
	return { directoryIo, actions, probing: probing.promise, resume: resume.resolve };
}

const MAX_UINT64 = "18446744073709551615";

function usageIdentityFixture(path: string, deviceOffset: number, inodeOffset: number): AppDataStoreOptions {
	const inode = BigInt(MAX_UINT64);
	return {
		reader: new CheckedJsonRecordReader(
			{ maximumBytes: APP_DATA_LIMITS.stateBytes, failure: () => new TreeVerificationError(path) },
			{
				openRead: async (entry) => {
					const handle = await open(entry, "r");
					const stat = handle.stat.bind(handle);
					return Object.assign(handle, {
						stat: async (options?: { readonly bigint?: boolean }) => {
							if (options?.bigint !== true) {
								return stat();
							}
							const info = await stat({ bigint: true });
							return Object.assign(info, { dev: info.dev + BigInt(deviceOffset), ino: inode + BigInt(inodeOffset) });
						},
					});
				},
			},
		),
		directoryIo: {
			...nodeManagedDirectoryIo,
			lstat: async (entry) => {
				const info = await nodeManagedDirectoryIo.lstat(entry);
				return entry === path ? Object.assign(info, { ino: inode }) : info;
			},
		},
		lstat: (entry) => {
			const info = nodeAtomicMetadataIo.lstat(entry, { bigint: true });
			return entry === path ? Object.assign(info, { ino: inode }) : info;
		},
	};
}

function pauseCheckedStateRead(path: string, handoff: string) {
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const actions: string[] = [];
	const step = async (name: string) => {
		const first = !actions.includes(name);
		actions.push(name);
		if (first && name === handoff) {
			paused.resolve();
			await resume.promise;
		}
	};
	const reader = new CheckedJsonRecordReader(
		{ maximumBytes: APP_DATA_LIMITS.stateBytes, failure: () => new TreeVerificationError(path) },
		{
			openRead: async (entry) => {
				const handle = await open(entry, "r");
				await step("open");
				const close = handle.close.bind(handle);
				const read = handle.read.bind(handle);
				return Object.assign(handle, {
					close: async () => {
						await step("close");
						await close();
					},
					read: async (buffer: Readonly<Uint8Array>, offset: number, length: number, position: number) => {
						const result = await read(buffer, offset, position === 0 ? 1 : length, position);
						await step("read");
						return result;
					},
				});
			},
		},
		{
			lstat: async (entry) => {
				const result = await lstat(entry);
				await step("pathname stat");
				return result;
			},
			stat: async (handle) => {
				const result = await handle.stat();
				await step("descriptor stat");
				return result;
			},
		},
	);
	return { reader, actions, paused: paused.promise, resume: resume.resolve };
}

function loseDirectoryOnMissingState(directory: string, path: string, loss: Readonly<Error>) {
	let probed = false;
	return {
		...nodeManagedDirectoryIo,
		lstat: (entry: string) => {
			if (entry === path) {
				probed = true;
			}
			return probed && entry === directory ? Promise.reject(loss) : nodeManagedDirectoryIo.lstat(entry);
		},
	};
}

function interceptAppDataAcquisition(
	root: StoreRoot,
	intercept: (lock: KernelLock) => Promise<KernelLock>,
): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== appDataLockPath(root)) {
				return lock;
			}
			try {
				return await intercept(lock);
			} catch (error) {
				await lock.close();
				throw error;
			}
		},
	};
}

function pauseFenceRelease(released: () => void, resume: Promise<void>): (lock: KernelLock) => Promise<KernelLock> {
	return (lock) =>
		Promise.resolve({
			...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
			run: (use, signal) => lock.run(use, signal),
			close: async () => {
				await lock.close();
				released();
				await resume;
			},
		});
}

function failContendedAppDataClose(root: StoreRoot, closeFailure: Readonly<Error>) {
	const path = appDataLockPath(root);
	const closeAttempts: string[] = [];
	const contender = new KernelLocks(undefined, undefined, {
		...nodeKernelLockIo,
		open: async (lockPath, flags, mode) => {
			const handle = await nodeKernelLockIo.open(lockPath, flags, mode);
			return {
				fd: handle.fd,
				stat: handle.stat.bind(handle),
				close: async () => {
					closeAttempts.push(lockPath);
					await handle.close();
					throw errorCause(closeFailure);
				},
			};
		},
	});
	const locks: KernelLockProvider = {
		probe: (lockPath) => root.locks.probe(lockPath),
		acquire: (lockPath, options) => {
			if (lockPath === path) {
				assert.equal(options?.waitMs, 0);
				return contender.acquire(lockPath, options);
			}
			return root.locks.acquire(lockPath, options);
		},
	};
	return { locks, closeAttempts };
}

function beforeAppDataLockOpen(root: StoreRoot, beforeOpen: () => Promise<void>): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === appDataLockPath(root)) {
				await beforeOpen();
			}
			return root.locks.acquire(path, options);
		},
	};
}

function misreportStagedWrite(kind: "short" | "substituted"): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				write: async (buffer, offset, length, position) => {
					if (kind === "short") {
						await handle.write(buffer, offset, length - 1, position);
						return { bytesWritten: length };
					}
					const text = Buffer.from(buffer).toString("utf8");
					return handle.write(
						Buffer.from(text.replace('"value":"wanted"', '"value":"forged"')),
						offset,
						length,
						position,
					);
				},
			};
		},
	};
}

function failProofClose(path: string, failure: Readonly<Error>): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (entry, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(entry, flags, mode);
			if (entry !== path) {
				return handle;
			}
			let closed = false;
			return {
				...handle,
				close: async () => {
					if (!closed) {
						await handle.close();
						closed = true;
						throw errorCause(failure);
					}
				},
			};
		},
	};
}

function rejection(outcome: Readonly<PromiseSettledResult<unknown>>): unknown {
	if (outcome.status !== "rejected") {
		throw new Error("Expected rejection");
	}
	return outcome.reason;
}

function aggregateFailures(error: unknown): readonly unknown[] {
	if (!(error instanceof AggregateError)) {
		throw new Error("Expected aggregate failure");
	}
	return error.errors;
}

function interruptedStageWriter(
	root: StoreRoot,
	failure: Readonly<Error>,
	cleanup: Readonly<Error>,
	recordStage: (stage: string) => void,
): AppDataService {
	let atRename = false;
	return tracker(root, trackerAdmission(), {
		io: {
			...nodeAtomicFileIo,
			unlink: async (path) => {
				if (atRename) {
					throw errorCause(cleanup);
				}
				await expect(root.locks.probe(appDataLockPath(root))).resolves.toBe("held");
				await nodeAtomicFileIo.unlink(path);
			},
		},
		rename: (temporary) => {
			recordStage(temporary);
			atRename = true;
			throw errorCause(failure);
		},
	});
}

function requireStage(stage: string | undefined): string {
	if (stage === undefined) {
		throw new Error("Expected an interrupted stage");
	}
	return stage;
}

const unsafeStages = ["directory", "symlink", "non-private file", "replaced private file"] as const;

async function unsafeStage(root: StoreRoot, kind: (typeof unsafeStages)[number]) {
	const stage = join(root.paths.appData, `.${allocation.ref.artefactId}.json.stage`);
	const other = join(root.paths.temporary, "other");
	const bytes = "not committed";
	let stats = 0;
	const service = tracker(root, trackerAdmission(), {
		lstat: (entry) => {
			const stat = nodeAtomicMetadataIo.lstat(entry, { bigint: true });
			if (kind === "replaced private file" && entry === stage && ++stats === 1) {
				nodeAtomicMetadataIo.rename(other, stage);
			}
			return stat;
		},
	});
	await writeFile(other, bytes, { flag: "wx", mode: 0o600 });
	if (kind === "directory") {
		await mkdir(stage, { mode: 0o700 });
	} else if (kind === "symlink") {
		await symlink(other, stage);
	} else {
		await writeFile(stage, "old stage", { flag: "wx", mode: 0o600 });
		if (kind === "non-private file") {
			await chmod(stage, 0o644);
		}
	}
	return {
		stage,
		service,
		expectedBytes: {
			directory: undefined,
			symlink: bytes,
			"non-private file": "old stage",
			"replaced private file": bytes,
		}[kind],
		storedBytes: async () => {
			const info = await lstat(stage);
			return info.isDirectory() ? undefined : readFile(stage, "utf8");
		},
	};
}

const checkedReadPhases = [
	"lstat",
	"open",
	"descriptor stat",
	"read",
	"close",
	"read and close",
	"cancel and close",
] as const;

function failingCheckedRead(path: string, phase: (typeof checkedReadPhases)[number]) {
	const failure = Object.assign(new Error("Native read I/O failed"), { code: "EACCES" });
	const closeFailure = new Error("Native close failed");
	const controller = new AbortController();
	const reader = new CheckedJsonRecordReader(
		{
			maximumBytes: APP_DATA_LIMITS.stateBytes,
			failure: (_kind, recordPath) => new TreeVerificationError(recordPath),
		},
		{
			openRead: async (entry) => {
				if (phase === "open") {
					throw failure;
				}
				const handle = await open(entry, "r");
				const read = handle.read.bind(handle);
				const close = handle.close.bind(handle);
				return Object.assign(handle, {
					read: (buffer: Readonly<Uint8Array>, offset: number, length: number, position: number) => {
						if (phase === "cancel and close") {
							controller.abort(failure);
						}
						return phase === "read" || phase === "read and close"
							? Promise.reject(failure)
							: read(buffer, offset, length, position);
					},
					close: async () => {
						await close();
						if (phase.endsWith("close")) {
							throw closeFailure;
						}
					},
				});
			},
		},
		{
			lstat: (entry) => (phase === "lstat" ? Promise.reject(failure) : lstat(entry)),
			stat: (handle) => (phase === "descriptor stat" ? Promise.reject(failure) : handle.stat()),
		},
	);
	const primary = phase === "cancel and close" ? new LockCancelledError(path) : failure;
	const expected =
		phase === "read and close" || phase === "cancel and close"
			? new AggregateError([primary, closeFailure], "Sealed tree operations failed", { cause: primary })
			: new StorageIoError(path, phase === "close" ? closeFailure : failure);
	return {
		reader,
		signal: controller.signal,
		expected,
		assertOriginalCause: (actual: Readonly<Error>) => {
			const cause = phase === "cancel and close" ? aggregateFailures(actual)[0] : expected.cause;
			expect(actual.cause).toBe(cause);
		},
	};
}

describe("local tracker app data service", () => {
	it("inspects one exact admission and distinguishes missing, populated and empty databases without returning contents", async () => {
		await withReferenceStore(async (root) => {
			const admission = trackerAdmission();
			const service = tracker(root, admission);
			const selected = {
				bindingId: fixtureId("binding", 1),
				expectedBindingGeneration: fixtureId("generation", 1),
				ref: allocation.ref,
			};
			await expect(service.inspect({ bindingId: selected.bindingId, ref: selected.ref })).rejects.toBeInstanceOf(
				InputValidationError,
			);
			await expect(service.inspect(selected)).resolves.toStrictEqual({ status: "missing" });
			const { incarnation } = await service.create(create("task", "private document"));
			await expect(service.inspect(selected)).resolves.toStrictEqual({
				status: "present",
				incarnation,
				revision: 1,
				documentCount: 1,
			});
			await service.delete({ key: "task", incarnation, revision: 1, operationId: newOperationId() });
			admission.readOnly();
			await expect(service.inspect(selected)).resolves.toStrictEqual({
				status: "present",
				incarnation,
				revision: 2,
				documentCount: 0,
			});
			await Promise.all(
				[
					{ ...selected, bindingId: fixtureId("binding", 2) },
					{ ...selected, expectedBindingGeneration: fixtureId("generation", 2) },
					{ ...selected, ref: { ...allocation.ref, version: allocation.ref.version + 1 } },
					{ ...selected, ref: { ...allocation.ref, artefactId: fixtureId("artefact", 2) } },
				].map((wrong) => expect(service.inspect(wrong)).rejects.toBeInstanceOf(AppDataAuthorityError)),
			);
			admission.revoke();
			await expect(service.inspect(selected)).rejects.toBeInstanceOf(AppDataAuthorityError);
		});
	});

	it("persists across root close and reopen without publishing, and replays the original scoped receipt", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root, "<h1>Tracker</h1>");
			const publication = () => root.run((scope) => root.publications(scope).publishedReference(version.ref));
			const published = await publication();
			const admission = trackerAdmission(version.ref);
			const firstRoot = await StoreRoot.open(root.path);
			const value = { title: "First task", done: false };
			const input = create("task", value);
			const first = tracker(firstRoot, admission);
			const receipt = await (async () => {
				try {
					const pending = first.create(input);
					value.title = "Caller changed this";
					return await pending;
				} finally {
					await firstRoot.close();
				}
			})();
			const { incarnation } = receipt;
			const original = { action: "create", key: "task", incarnation, revision: 1 };
			expect(receipt).toStrictEqual(original);

			const reopened = await StoreRoot.open(root.path);
			try {
				const service = tracker(reopened, admission);
				const entry = await service.get({ key: "task" });
				const updated = await service.update({
					...create("task", { title: "First task", done: true }, incarnation),
					revision: 1,
				});
				expect({ entry, updated }).toStrictEqual({
					entry: { incarnation, document: { key: "task", value: { title: "First task", done: false }, revision: 1 } },
					updated: { action: "update", key: "task", incarnation, revision: 2 },
				});
				await expect(service.create({ ...input, value: { done: false, title: "First task" } })).resolves.toStrictEqual(
					original,
				);
				await expect(service.create(input)).rejects.toStrictEqual(new AppDataConflictError("operation"));
				await expect(publication()).resolves.toStrictEqual(published);
			} finally {
				await reopened.close();
			}
		});
	});

	it("checks CAS and never reuses the deleted document's revision", async () => {
		await withReferenceStore(async (root) => {
			const service = tracker(root);
			const { incarnation } = await service.create(create("task", { done: false }));
			const remove = { key: "task", incarnation, revision: 1, operationId: newOperationId() };
			const deleted = { action: "delete", key: "task", incarnation, revision: 2 };
			await expect(service.delete(remove)).resolves.toStrictEqual(deleted);
			const missing = await service.get({ key: "task" });
			const next = await service.create(create("task", false, incarnation));
			expect({ missing, next }).toStrictEqual({
				missing: { incarnation },
				next: { action: "create", key: "task", incarnation, revision: 3 },
			});
			await expect(service.delete(remove)).resolves.toStrictEqual(deleted);
			const stale = await Promise.allSettled([
				service.delete({ ...remove, operationId: newOperationId() }),
				service.update({ ...create("task", true, incarnation), revision: 1 }),
			]);
			expect(stale).toStrictEqual([
				{ status: "rejected", reason: new AppDataConflictError("record") },
				{ status: "rejected", reason: new AppDataConflictError("record") },
			]);
			await expect(service.get({ key: "task" })).resolves.toStrictEqual({
				incarnation,
				document: { key: "task", value: false, revision: 3 },
			});
		});
	});

	it("paginates in key order and rejects old-revision and cross-artefact cursors", async () => {
		await withReferenceStore(async (root) => {
			const service = tracker(root, trackerAdmission(), {
				newIncarnation: () => "00000000-0000-4000-8000-000000000001",
			});
			const initial = create("z", 1);
			const { incarnation } = await service.create(initial);
			await service.create(create("a", 2, incarnation));
			const page = await service.list({ limit: 1 });
			const nextCursor = requireCursor(page.nextCursor);
			expect(page).toStrictEqual({
				incarnation,
				revision: 2,
				items: [{ key: "a", value: 2, revision: 2 }],
				nextCursor,
			});
			await expect(service.list({ limit: 1, cursor: nextCursor })).resolves.toStrictEqual({
				incarnation,
				revision: 2,
				items: [{ key: "z", value: 1, revision: 1 }],
			});
			const other = tracker(root, trackerAdmission({ artefactId: fixtureId("artefact", 9), version: 1 }), {
				newIncarnation: () => "00000000-0000-4000-8000-000000000002",
			});
			const empty = await other.get({ key: "z" });
			const isolated = await other.create({ ...initial, value: 3 });
			expect({ empty, isolated }).toStrictEqual({
				empty: {},
				isolated: { action: "create", key: "z", revision: 1, incarnation: isolated.incarnation },
			});
			const staleIncarnation = nextCursor.replace(incarnation, isolated.incarnation);
			const incorrectScope = await Promise.allSettled([
				other.list({ limit: 1, cursor: nextCursor }),
				service.list({ limit: 1, cursor: staleIncarnation }),
			]);
			expect(incorrectScope).toStrictEqual([
				{ status: "rejected", reason: new AppDataConflictError("cursor") },
				{ status: "rejected", reason: new AppDataConflictError("cursor") },
			]);
			await service.create(create("b", 4, incarnation));
			await expect(service.list({ limit: 1, cursor: nextCursor })).rejects.toStrictEqual(
				new AppDataConflictError("cursor"),
			);
		});
	});

	it("lists literal key prefixes in code-unit order and scopes their cursors to the exact query and database", async () => {
		await withReferenceStore(async (root) => {
			const incarnation = "00000000-0000-4000-8000-000000000001";
			const otherIncarnation = "00000000-0000-4000-8000-000000000002";
			const service = tracker(root, trackerAdmission(), { newIncarnation: () => incarnation });
			const other = tracker(root, trackerAdmission({ artefactId: fixtureId("artefact", 9), version: 1 }), {
				newIncarnation: () => incarnation,
			});
			const keyPrefix = `A_${"b".repeat(61)}`;
			const upperKey = `${keyPrefix}Z`;
			const lowerKey = `${keyPrefix}a`;
			const seed = async (target: AppDataService) => {
				await target.create(create(lowerKey, 0));
				await target.create(create(keyPrefix.toLowerCase(), 1, incarnation));
				await target.create(create("A-", 2, incarnation));
				await target.create(create(upperKey, 3, incarnation));
			};
			await seed(service);
			await seed(other);
			const upper = { key: upperKey, value: 3, revision: 4 };
			const lower = { key: lowerKey, value: 0, revision: 1 };
			const first = await service.list({ limit: 1, keyPrefix });
			const cursor = requireCursor(first.nextCursor);
			const second = await service.list({ limit: 2, keyPrefix, cursor });
			const exact = await service.list({ limit: 1, keyPrefix: upperKey });
			const missing = await service.list({ limit: 1, keyPrefix: "Missing" });
			expect({ first, second, exact, missing }).toStrictEqual({
				first: { incarnation, revision: 4, items: [upper], nextCursor: cursor },
				second: { incarnation, revision: 4, items: [lower] },
				exact: { incarnation, revision: 4, items: [upper] },
				missing: { incarnation, revision: 4, items: [] },
			});
			expect(Buffer.byteLength(cursor, "utf8")).toBeLessThanOrEqual(APP_DATA_LIMITS.cursorBytes);
			const unfilteredPage = await service.list({ limit: 2 });
			const unfiltered = requireCursor(unfilteredPage.nextCursor);
			await [
				() => service.list({ limit: 1, keyPrefix: "A_", cursor }),
				() => service.list({ limit: 1, cursor }),
				() => service.list({ limit: 1, keyPrefix, cursor: unfiltered }),
				() => other.list({ limit: 1, keyPrefix, cursor }),
				() => service.list({ limit: 1, keyPrefix, cursor: cursor.replace(incarnation, otherIncarnation) }),
			].reduce(async (previous, list) => {
				await previous;
				await expect(list()).rejects.toStrictEqual(new AppDataConflictError("cursor"));
			}, Promise.resolve());
			await expect(
				service.list({ limit: 1, keyPrefix, cursor: cursor.padStart(APP_DATA_LIMITS.cursorBytes + 1, " ") }),
			).rejects.toBeInstanceOf(InputValidationError);
			await service.create(create("Elsewhere", true, incarnation));
			await expect(service.list({ limit: 1, keyPrefix, cursor })).rejects.toStrictEqual(
				new AppDataConflictError("cursor"),
			);
		});
	});

	const cancellation = new Error("Fixture cancellation");

	it.each([
		{
			method: "get",
			invoke: (service: AppDataService, signal: Readonly<AbortSignal>) => service.get({ key: "task" }, signal),
		},
		{
			method: "create",
			invoke: (service: AppDataService, signal: Readonly<AbortSignal>) => service.create(create("task", true), signal),
		},
	])("preserves kernel lock cancellation for $method before acquiring the data fence", async ({ invoke }) => {
		await withReferenceStore(async (root) => {
			const { directoryIo, probing, resume } = pauseAppDataMetadata(root.paths.locks, 1);
			const controller = new AbortController();
			const service = tracker(root, trackerAdmission(), { directoryIo });
			const outcome = Promise.allSettled([invoke(service, controller.signal)]);
			try {
				await expect(Promise.race([probing.then(() => "probing"), outcome])).resolves.toBe("probing");
				controller.abort(cancellation);
			} finally {
				resume();
				await outcome;
			}
			await expect(outcome).resolves.toStrictEqual([
				{ status: "rejected", reason: new LockCancelledError(appDataLockPath(root)) },
			]);
			await expect(readdir(root.paths.locks)).resolves.not.toContain(basename(appDataLockPath(root)));
			await expect(readdir(root.paths.appData)).resolves.toStrictEqual([]);
		});
	});

	describe.each([
		{ phase: "initial directory verification", target: (root: StoreRoot) => root.paths.appData, turn: 1, reads: 0 },
		{ phase: "initial file probe", target: (_root: StoreRoot, path: string) => path, turn: 1, reads: 0 },
		{ phase: "original file verifier", target: (root: StoreRoot) => root.paths.appData, turn: 2, reads: 1 },
	])("during the $phase", ({ target, turn, reads }) => {
		it.each([
			{
				kind: "cancelled",
				interrupt: (_admission: Readonly<ReturnType<typeof trackerAdmission>>, cancel: () => void) => {
					cancel();
				},
				failure: (path: string) => new AtomicFileError("cancelled", path, { cause: cancellation }),
			},
			{
				kind: "revoked",
				interrupt: (admission: Readonly<ReturnType<typeof trackerAdmission>>) => {
					admission.revoke();
				},
				failure: () => new AppDataAuthorityError(),
			},
		])("drains app-data metadata without further reads when $kind", async ({ interrupt, failure }) => {
			await withReferenceStore(async (root) => {
				await tracker(root).create(create("task", "private document"));
				const path = join(root.paths.appData, `${allocation.ref.artefactId}.json`);
				const { directoryIo, actions, probing, resume } = pauseAppDataMetadata(target(root, path), turn);
				const controller = new AbortController();
				const admission = trackerAdmission();
				let checkedReads = 0;
				const service = tracker(root, admission, {
					directoryIo,
					reader: {
						read: async () => {
							checkedReads += 1;
							const buffer = await readFile(path);
							const value: unknown = JSON.parse(buffer.toString("utf8"));
							return { value, bytes: buffer.byteLength, digest: byteDigest(buffer), verify: () => Promise.resolve() };
						},
					},
				});
				const outcome = Promise.allSettled([service.get({ key: "task" }, controller.signal)]).then((result) => {
					actions.push("settled");
					return result;
				});
				try {
					await expect(Promise.race([probing.then(() => "probing"), outcome])).resolves.toBe("probing");
					interrupt(admission, () => {
						controller.abort(cancellation);
					});
					await expect(root.locks.probe(appDataLockPath(root))).resolves.toBe("held");
				} finally {
					resume();
					await outcome;
				}
				expect({
					result: await outcome,
					actions,
					checkedReads,
					fence: await root.locks.probe(appDataLockPath(root)),
				}).toStrictEqual({
					result: [{ status: "rejected", reason: failure(path) }],
					actions: ["metadata drained", "settled"],
					checkedReads: reads,
					fence: "free",
				});
			});
		});
	});

	it.each([
		{ handoff: "pathname stat", expected: ["pathname stat"] },
		{ handoff: "open", expected: ["pathname stat", "open", "close"] },
		{ handoff: "descriptor stat", expected: ["pathname stat", "open", "descriptor stat", "close"] },
		{ handoff: "read", expected: ["pathname stat", "open", "descriptor stat", "read", "close"] },
		{
			handoff: "close",
			expected: ["pathname stat", "open", "descriptor stat", "read", "read", "read", "descriptor stat", "close"],
		},
	])("stops checked state I/O after authority is revoked during $handoff", async ({ handoff, expected }) => {
		await withReferenceStore(async (root) => {
			await tracker(root).create(create("task", "private document"));
			const path = join(root.paths.appData, `${allocation.ref.artefactId}.json`);
			const { reader, actions, paused, resume } = pauseCheckedStateRead(path, handoff);
			const admission = trackerAdmission();
			const outcome = Promise.allSettled([tracker(root, admission, { reader }).get({ key: "task" })]);
			try {
				await expect(Promise.race([paused.then(() => "paused"), outcome])).resolves.toBe("paused");
				admission.revoke();
				await expect(root.locks.probe(appDataLockPath(root))).resolves.toBe("held");
			} finally {
				resume();
				await outcome;
			}
			expect({ result: await outcome, actions, fence: await root.locks.probe(appDataLockPath(root)) }).toStrictEqual({
				result: [{ status: "rejected", reason: new AppDataAuthorityError() }],
				actions: expected,
				fence: "free",
			});
		});
	});

	it("reports lost directory admission rather than missing state after a negative state probe", async () => {
		await withReferenceStore(async (root) => {
			const path = join(root.paths.appData, `${allocation.ref.artefactId}.json`);
			const loss = Object.assign(new Error("Pinned directory is no longer available"), { code: "ENOENT" });
			const directoryIo = loseDirectoryOnMissingState(root.paths.appData, path, loss);
			const service = tracker(root, trackerAdmission(), { directoryIo });
			await expect(service.get({ key: "task" })).rejects.toStrictEqual(new StorageIoError(root.paths.appData, loss));
			await expect(root.locks.probe(appDataLockPath(root))).resolves.toBe("free");
		});
	});

	it.each([
		{
			method: "inspect",
			read: (service: AppDataService, signal: Readonly<AbortSignal>) =>
				service.inspect(
					{
						bindingId: fixtureId("binding", 1),
						expectedBindingGeneration: fixtureId("generation", 1),
						ref: allocation.ref,
					},
					signal,
				),
		},
		{
			method: "get",
			read: (service: AppDataService, signal: Readonly<AbortSignal>) => service.get({ key: "task" }, signal),
		},
		{
			method: "list",
			read: (service: AppDataService, signal: Readonly<AbortSignal>) => service.list({ limit: 1 }, signal),
		},
	])("rejects $method when the caller cancels after the data fence releases", async ({ read }) => {
		await withReferenceStore(async (root) => {
			await tracker(root).create(create("task", "private document"));
			const released = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const locks = interceptAppDataAcquisition(root, pauseFenceRelease(released.resolve, resume.promise));
			const restarted = await StoreRoot.open(root.path, { locks });
			try {
				const controller = new AbortController();
				const pending = read(tracker(restarted), controller.signal);
				const outcome = Promise.allSettled([pending]);
				try {
					await expect(Promise.race([released.promise.then(() => "released"), outcome])).resolves.toBe("released");
					controller.abort(cancellation);
				} finally {
					resume.resolve();
					await outcome;
				}
				await expect(pending).rejects.toBe(cancellation);
			} finally {
				await restarted.close();
			}
		});
	});

	it.each([
		{
			kind: "cancelled",
			interrupt: (_admission: Readonly<ReturnType<typeof trackerAdmission>>, cancel: () => void) => {
				cancel();
			},
			failure: { name: "AtomicFileError", kind: "cancelled", cause: cancellation },
		},
		{
			kind: "revoked",
			interrupt: (admission: Readonly<ReturnType<typeof trackerAdmission>>) => {
				admission.revoke();
			},
			failure: new AppDataAuthorityError(),
		},
	])("does not commit a staged write when $kind", async ({ interrupt, failure }) => {
		await withReferenceStore(async (root) => {
			const admission = trackerAdmission();
			const controller = new AbortController();
			const stage = pauseStaging();
			const service = tracker(root, admission, { io: stage.io });
			const input = create("task", true);
			const pending = service.create(input, controller.signal);
			try {
				await Promise.race([stage.staged, pending]);
				interrupt(admission, () => {
					controller.abort(cancellation);
				});
			} finally {
				stage.resume();
			}
			await expect(pending).rejects.toMatchObject(failure);
			const reopened = tracker(root);
			await expect(reopened.get({ key: "task" })).resolves.toStrictEqual({});
			await expect(reopened.create({ ...input, value: false })).resolves.toMatchObject({
				action: "create",
				revision: 1,
			});
		});
	});

	it.each([
		{
			use: "read",
			invoke: (service: AppDataService, input: Readonly<ReturnType<typeof create>>) => service.get({ key: input.key }),
		},
		{
			use: "write",
			invoke: (service: AppDataService, _input: Readonly<ReturnType<typeof create>>, incarnation: string) =>
				service.create(create("other", true, incarnation)),
		},
		{
			use: "replay",
			invoke: (service: AppDataService, input: Readonly<ReturnType<typeof create>>) => service.create(input),
		},
	])("requires the held app-data lock descriptor for $use", async ({ invoke }) => {
		await withReferenceStore(async (root) => {
			const input = create("task", "original");
			const { incarnation } = await tracker(root).create(input);
			const path = appDataLockPath(root);
			const locks = interceptAppDataAcquisition(root, (lock) =>
				Promise.resolve({ run: lock.run.bind(lock), close: lock.close.bind(lock) }),
			);
			const observer = await StoreRoot.open(root.path, { locks });
			try {
				const service = tracker(observer, trackerAdmission(), {
					reader: { read: () => Promise.reject(new Error("Read attempted without owned lock evidence")) },
				});
				await expect(invoke(service, input, incarnation)).rejects.toStrictEqual(
					new ManagedLockEvidenceUnavailableError(path),
				);
				await expect(root.locks.probe(path)).resolves.toBe("free");
			} finally {
				await observer.close();
			}
		});
	});

	it("rejects a replacement for a newly acquired app-data lock before reading state", async () => {
		await withReferenceStore(async (root) => {
			const path = appDataLockPath(root);
			const prior = `${path}.prior`;
			const locks = interceptAppDataAcquisition(root, async (lock) => {
				await rename(path, prior);
				await writeFile(path, "", { flag: "wx", mode: 0o600 });
				return lock;
			});
			const observer = await StoreRoot.open(root.path, { locks });
			try {
				await expect(tracker(observer).get({ key: "task" })).rejects.toStrictEqual(new UnsafeStoreEntryError(path));
				await expect(root.locks.probe(prior)).resolves.toBe("free");
			} finally {
				await observer.close();
			}
		});
	});

	it("rejects replacement of an existing app-data lock before native open", async () => {
		await withReferenceStore(async (root) => {
			const path = appDataLockPath(root);
			const prior = `${path}.prior`;
			const locks = beforeAppDataLockOpen(root, async () => {
				await rename(path, prior);
				await writeFile(path, "", { flag: "wx", mode: 0o600 });
			});
			const observer = await StoreRoot.open(root.path, { locks });
			try {
				const original = await new KernelLocks().acquire(path);
				try {
					await expect(tracker(observer).get({ key: "task" })).rejects.toStrictEqual(new UnsafeStoreEntryError(path));
					await expect(root.locks.probe(prior)).resolves.toBe("held");
					await expect(root.locks.probe(path)).resolves.toBe("free");
				} finally {
					await original.close();
				}
			} finally {
				await observer.close();
			}
		});
	});

	it("accepts cooperative first creation of the app-data lock before native open", async () => {
		await withReferenceStore(async (root) => {
			const input = create("task", "created by the first writer");
			const locks = beforeAppDataLockOpen(root, async () => {
				await tracker(root).create(input);
			});
			const observer = await StoreRoot.open(root.path, { locks });
			try {
				const entry = await tracker(observer).get({ key: input.key });
				const first = await tracker(root).create(input);
				expect(entry).toStrictEqual({
					incarnation: first.incarnation,
					document: { key: input.key, value: input.value, revision: 1 },
				});
			} finally {
				await observer.close();
			}
		});
	});

	it("does not adopt a replacement app-data directory before entry or block ordinary store work", async () => {
		await withReferenceStore(async (root) => {
			const directory = root.paths.appData;
			await rename(directory, `${directory}.prior`);
			await mkdir(directory, { mode: 0o700 });
			await expect(root.run(() => Promise.resolve("ordinary work"))).resolves.toBe("ordinary work");
			const service = tracker(root);
			await expect(service.get({ key: "task" })).rejects.toStrictEqual(new UnsafeStoreEntryError(directory));
			await expect(service.create(create("task", true))).rejects.toStrictEqual(new UnsafeStoreEntryError(directory));
			await expect(readdir(directory)).resolves.toStrictEqual([]);
		});
	});

	it("does not adopt an app-data symlink or a subsequent repair in the same store lifetime", async () => {
		await withReferenceStore(async (root) => {
			const directory = root.paths.appData;
			const original = join(root.paths.temporary, "original-app-data");
			await rename(directory, original);
			await symlink(original, directory);
			const reopened = await StoreRoot.open(root.path);
			try {
				await expect(reopened.run(() => Promise.resolve("ordinary work"))).resolves.toBe("ordinary work");
				const service = tracker(reopened);
				await expect(service.get({ key: "task" })).rejects.toStrictEqual(new UnsafeStoreEntryError(directory));
				await rename(directory, join(root.paths.temporary, "app-data-link"));
				await rename(original, directory);
				await expect(service.create(create("task", true))).rejects.toStrictEqual(new UnsafeStoreEntryError(directory));
				await expect(readdir(directory)).resolves.toStrictEqual([]);
			} finally {
				await reopened.close();
			}
		});
	});

	it("does not adopt a replacement app-data directory at lock admission", async () => {
		await withReferenceStore(async (root) => {
			const directory = root.paths.appData;
			const locks = interceptAppDataAcquisition(root, async (lock) => {
				await rename(directory, `${directory}.prior`);
				await mkdir(directory, { mode: 0o700 });
				return lock;
			});
			const observer = await StoreRoot.open(root.path, { locks });
			try {
				await expect(tracker(observer).create(create("task", true))).rejects.toStrictEqual(
					new UnsafeStoreEntryError(directory),
				);
				await expect(readdir(directory)).resolves.toStrictEqual([]);
			} finally {
				await observer.close();
			}
		});
	});

	it.each([
		{ mode: "failure", afterRename: () => {} },
		{
			mode: "cancellation and failure",
			afterRename: (cancel: () => void) => {
				cancel();
			},
		},
	])("returns the persisted receipt after post-install $mode", async ({ afterRename }) => {
		await withReferenceStore(async (root) => {
			const controller = new AbortController();
			const failure = new Error("Rename reported failure after installation");
			const initial = await tracker(root).create(create("task", "initial"));
			const { incarnation } = initial;
			const input = { ...create("task", "installed", incarnation), revision: initial.revision };
			const service = tracker(root, trackerAdmission(), {
				rename: (temporary, path) => {
					nodeAtomicMetadataIo.rename(temporary, path);
					afterRename(() => {
						controller.abort(failure);
					});
					throw failure;
				},
			});
			const expected = { action: "update", key: "task", incarnation, revision: 2 };
			await expect(service.update(input, controller.signal)).resolves.toStrictEqual(expected);
			await expect(tracker(root).update(input)).resolves.toStrictEqual(expected);
			await expect(tracker(root).get({ key: "task" })).resolves.toStrictEqual({
				incarnation,
				document: { key: "task", revision: 2, value: "installed" },
			});
		});
	});

	it.each([
		{ kind: "pre-install", install: () => {} },
		{
			kind: "wrong-state",
			install: (replacement: string, path: string) => {
				nodeAtomicMetadataIo.rename(replacement, path);
			},
		},
	])(
		"retains the native rename failure when recovery cannot prove the expected install ($kind)",
		async ({ install }) => {
			await withReferenceStore(async (root) => {
				const path = join(root.paths.appData, `${allocation.ref.artefactId}.json`);
				const replacement = join(root.paths.temporary, "replacement");
				await writeFile(replacement, "replacement", { flag: "wx", mode: 0o600 });
				const failure = new Error("Native rename failure");
				const service = tracker(root, trackerAdmission(), {
					rename: (_temporary, destination) => {
						install(replacement, destination);
						throw failure;
					},
				});
				const [outcome] = await Promise.allSettled([service.create(create("task", true))]);
				expect(outcome).toStrictEqual({
					status: "rejected",
					reason: new AtomicFileError("io", path, { cause: failure }),
				});
				expect(outcome).toHaveProperty("reason.cause", failure);
			});
		},
	);

	it("reports both the rename and recovery-proof close failures without claiming a receipt", async () => {
		await withReferenceStore(async (root) => {
			const path = join(root.paths.appData, `${allocation.ref.artefactId}.json`);
			const renameFailure = new Error("Rename reported failure after installation");
			const closeFailure = new Error("Installation proof close failed");
			const input = create("task", true);
			const service = tracker(root, trackerAdmission(), {
				io: failProofClose(path, closeFailure),
				rename: (temporary, destination) => {
					nodeAtomicMetadataIo.rename(temporary, destination);
					throw renameFailure;
				},
			});
			const [outcome] = await Promise.allSettled([service.create(input)]);
			const renameError = new AtomicFileError("io", path, { cause: renameFailure });
			expect(outcome).toStrictEqual({
				status: "rejected",
				reason: new AggregateError(
					[renameError, new AtomicFileError("io", path, { cause: closeFailure })],
					"Application data rename and installation proof failed",
					{ cause: renameError },
				),
			});
			const [renameErrorActual, proofErrorActual] = aggregateFailures(rejection(outcome));
			expect(errorCause(renameErrorActual).cause).toBe(renameFailure);
			expect(errorCause(proofErrorActual).cause).toBe(closeFailure);
			const normal = tracker(root);
			const { incarnation } = await normal.create(input);
			await expect(normal.get({ key: "task" })).resolves.toStrictEqual({
				incarnation,
				document: { key: "task", value: true, revision: 1 },
			});
		});
	});

	it("preserves a separate atomic cleanup failure even when rename installed the intended state", async () => {
		await withReferenceStore(async (root) => {
			const path = join(root.paths.appData, `${allocation.ref.artefactId}.json`);
			const renameFailure = new Error("Rename reported failure after installation");
			const cleanupFailure = new Error("Native cleanup failed independently");
			const input = create("task", true);
			const service = tracker(root, trackerAdmission(), {
				io: { ...nodeAtomicFileIo, unlink: () => Promise.reject(cleanupFailure) },
				rename: (temporary, destination) => {
					nodeAtomicMetadataIo.rename(temporary, destination);
					throw renameFailure;
				},
			});
			const atomicRenameFailure = new AtomicFileError("io", path, { cause: renameFailure });
			await expect(service.create(input)).rejects.toStrictEqual(
				new AtomicFileError("io", path, {
					cause: new AggregateError([atomicRenameFailure, cleanupFailure], "Atomic file cleanup failed"),
				}),
			);
			const persisted = tracker(root);
			const { incarnation } = await persisted.create(input);
			await expect(persisted.get({ key: "task" })).resolves.toStrictEqual({
				incarnation,
				document: { key: "task", value: true, revision: 1 },
			});
		});
	});

	it("retires a crash-left private stage under the artefact fence without treating it as committed", async () => {
		await withReferenceStore(async (root) => {
			const name = `${allocation.ref.artefactId}.json`;
			const path = join(root.paths.appData, name);
			const persisted = tracker(root);
			const { incarnation, revision } = await persisted.create(create("task", "initial"));
			const original = await readFile(path);
			const interrupted = { ...create("task", "uncommitted", incarnation), revision };
			const failure = new Error("Interrupted before rename");
			const cleanup = new Error("Interrupted before stage cleanup");
			const stages: string[] = [];
			const recordStage = (stage: string) => {
				stages.push(stage);
			};
			const crashing = interruptedStageWriter(root, failure, cleanup, recordStage);
			const atomicFailure = new AtomicFileError("io", path, { cause: failure });
			const crash = new AtomicFileError("io", path, {
				cause: new AggregateError([atomicFailure, cleanup], "Atomic file cleanup failed"),
			});
			await expect(crashing.update(interrupted)).rejects.toStrictEqual(crash);
			const stage = requireStage(stages[0]);
			const info = await lstat(stage);
			const text = await readFile(stage, "utf8");
			expect({ holdsUncommittedBytes: text.includes('"value":"uncommitted"'), mode: info.mode & 0o777 }).toStrictEqual({
				holdsUncommittedBytes: true,
				mode: 0o600,
			});
			await expect(persisted.get({ key: "task" })).resolves.toStrictEqual({
				incarnation,
				document: { key: "task", value: "initial", revision },
			});

			// Fail cleanup after each interrupted write but allow retirement before the next one.
			const retries = await ["retry 1", "retry 2"].reduce(async (pending, value) => {
				const results = await pending;
				const retry = interruptedStageWriter(root, failure, cleanup, recordStage);
				const [outcome] = await Promise.allSettled([retry.update({ ...interrupted, value })]);
				const names = await readdir(root.paths.appData);
				return [...results, { outcome, names: names.toSorted(), canonical: await readFile(path) }];
			}, Promise.resolve<readonly { outcome: PromiseSettledResult<unknown>; names: readonly string[]; canonical: Buffer }[]>([]));
			const failedRetry = {
				outcome: { status: "rejected", reason: crash },
				names: [basename(stage), name].toSorted(),
				canonical: original,
			};
			expect(retries).toStrictEqual([failedRetry, failedRetry]);
			const final = { ...interrupted, value: "committed" };
			const expected = { action: "update", key: "task", incarnation, revision: 2 };
			expect({
				stages,
				final: await persisted.update(final),
				replay: await persisted.update(final),
				data: await persisted.get({ key: "task" }),
				names: await readdir(root.paths.appData),
			}).toStrictEqual({
				stages: [stage, stage, stage],
				final: expected,
				replay: expected,
				data: { incarnation, document: { key: "task", value: "committed", revision: 2 } },
				names: [name],
			});
		});
	});

	it.each(unsafeStages)("does not retire an unsafe stage (%s) or install new canonical state", async (kind) => {
		await withReferenceStore(async (root) => {
			const { stage, service, expectedBytes, storedBytes } = await unsafeStage(root, kind);
			await expect(service.create(create("task", true))).rejects.toStrictEqual(new UnsafeStoreEntryError(stage));
			expect({ names: await readdir(root.paths.appData), bytes: await storedBytes() }).toStrictEqual({
				names: [basename(stage)],
				bytes: expectedBytes,
			});
		});
	});

	it("does not admit a new stage opened in a competing app-data directory", async () => {
		await withReferenceStore(async (root) => {
			const directory = root.paths.appData;
			const original = `${directory}.prior`;
			const path = join(directory, `${allocation.ref.artefactId}.json`);
			const { io, probing, resume, writes } = pauseAppDataDestinationProbe(path);
			const service = tracker(root, trackerAdmission(), { io });
			const pending = service.create(create("task", true));
			const outcome = Promise.allSettled([pending]);
			try {
				await expect(Promise.race([probing.then(() => "probing"), pending])).resolves.toBe("probing");
				await expect(root.locks.probe(appDataLockPath(root))).resolves.toBe("held");
				await rename(directory, original);
				await mkdir(directory, { mode: 0o700 });
			} finally {
				resume();
				await outcome;
			}
			expect({
				outcome: await outcome,
				original: await readdir(original),
				competing: await readdir(directory),
				writes,
			}).toStrictEqual({
				outcome: [
					{
						status: "rejected",
						reason: new AtomicFileError("io", path, { cause: new UnsafeStoreEntryError(directory) }),
					},
				],
				original: [],
				competing: [],
				writes: [],
			});
		});
	});

	it("does not install or clean up a replacement stage containing the expected bytes", async () => {
		await withReferenceStore(async (root) => {
			const path = join(root.paths.appData, `${allocation.ref.artefactId}.json`);
			const stage = pauseStaging();
			const service = tracker(root, trackerAdmission(), { io: stage.io });
			const pending = service.create(create("task", true));
			const outcome = Promise.allSettled([pending]);
			const moved = join(root.paths.temporary, "original stage");
			let stageName = "";
			let stageBytes: Buffer = Buffer.alloc(0);
			try {
				await Promise.race([stage.staged, pending]);
				const [name] = await readdir(root.paths.appData);
				stageName = requireStage(name);
				const temporary = join(root.paths.appData, stageName);
				await rename(temporary, moved);
				stageBytes = await readFile(moved);
				await writeFile(temporary, stageBytes, { flag: "wx", mode: 0o600 });
			} finally {
				stage.resume();
				await outcome;
			}
			const temporary = join(root.paths.appData, stageName);
			const unsafe = new UnsafeStoreEntryError(temporary);
			const primary = new AtomicFileError("io", path, { cause: unsafe });
			await expect(outcome).resolves.toStrictEqual([
				{
					status: "rejected",
					reason: new AtomicFileError("io", path, {
						cause: new AggregateError([primary, unsafe], "Atomic file cleanup failed"),
					}),
				},
			]);
			expect({ names: await readdir(root.paths.appData), bytes: await readFile(temporary) }).toStrictEqual({
				names: [stageName],
				bytes: stageBytes,
			});
		});
	});

	it("does not replace a canonical file that appeared during staging", async () => {
		await withReferenceStore(async (root) => {
			const name = `${allocation.ref.artefactId}.json`;
			const path = join(root.paths.appData, name);
			const stage = pauseStaging();
			const service = tracker(root, trackerAdmission(), { io: stage.io });
			const pending = service.create(create("task", true));
			const outcome = Promise.allSettled([pending]);
			try {
				await Promise.race([stage.staged, pending]);
				await writeFile(path, "unrecognised", { flag: "wx", mode: 0o600 });
			} finally {
				stage.resume();
				await outcome;
			}
			await expect(outcome).resolves.toStrictEqual([
				{ status: "rejected", reason: new AtomicFileError("io", path, { cause: new UnsafeStoreEntryError(path) }) },
			]);
			expect({ canonical: await readFile(path, "utf8"), names: await readdir(root.paths.appData) }).toStrictEqual({
				canonical: "unrecognised",
				names: [name],
			});
		});
	});

	it.each(["short", "substituted"] as const)("rejects a staged %s write that reported success", async (kind) => {
		await withReferenceStore(async (root) => {
			const name = `${allocation.ref.artefactId}.json`;
			const path = join(root.paths.appData, name);
			const persisted = tracker(root);
			const { incarnation, revision } = await persisted.create(create("task", "initial"));
			const original = await readFile(path);
			const input = { ...create("task", "wanted", incarnation), revision };
			const service = tracker(root, trackerAdmission(), { io: misreportStagedWrite(kind) });
			await expect(service.update(input)).rejects.toStrictEqual(new AtomicFileError("io", path));
			await expect(readdir(root.paths.appData)).resolves.toStrictEqual([name]);
			await expect(readFile(path)).resolves.toStrictEqual(original);
			await expect(persisted.update(input)).resolves.toStrictEqual({
				action: "update",
				key: "task",
				incarnation,
				revision: 2,
			});
		});
	});

	it("returns and recovers the receipt when cancellation follows real rename", async () => {
		await withReferenceStore(async (root) => {
			const controller = new AbortController();
			const service = tracker(root, trackerAdmission(), {
				rename: (temporary, path) => {
					nodeAtomicMetadataIo.rename(temporary, path);
					controller.abort(new Error("Committed"));
				},
			});
			const input = create("task", true);
			const receipt = await service.create(input, controller.signal);
			expect(receipt).toStrictEqual({ action: "create", key: "task", incarnation: receipt.incarnation, revision: 1 });
			await expect(tracker(root).create(input)).resolves.toStrictEqual(receipt);
		});
	});

	it("drains staged work at root close and rejects new admission", async () => {
		await withReferenceStore(async (root) => {
			const stage = pauseStaging();
			const service = tracker(root, trackerAdmission(), { io: stage.io });
			const pending = service.create(create("task", true));
			await Promise.race([stage.staged, pending]);
			const status = { drained: false };
			const close = root.close().then(() => Object.assign(status, { drained: true }));
			try {
				await expect(service.get({ key: "task" })).rejects.toBeInstanceOf(LeaseClosedError);
				expect(status.drained).toBe(false);
			} finally {
				stage.resume();
				await close;
			}
			await expect(pending).resolves.toMatchObject({ action: "create", revision: 1 });
		});
	});

	it("charges receipts to total quota without losing the previous document or its receipts", async () => {
		await withReferenceStore(async (root) => {
			const service = tracker(root, trackerAdmission(), { stateBytes: 700 });
			const input = create("task", "first");
			const original = await service.create(input);
			const { incarnation } = original;
			await expect(service.update({ ...create("task", "next", incarnation), revision: 1 })).resolves.toStrictEqual({
				action: "update",
				key: "task",
				incarnation,
				revision: 2,
			});
			await expect(
				service.delete({ key: "task", incarnation, revision: 2, operationId: newOperationId() }),
			).rejects.toStrictEqual(new AppDataQuotaError("state-bytes", 700));
			await expect(service.create(input)).resolves.toStrictEqual(original);
			await expect(service.get({ key: "task" })).resolves.toStrictEqual({
				incarnation,
				document: { key: "task", value: "next", revision: 2 },
			});
		});
	});

	it("limits live records separately from the encoded state quota", async () => {
		await withReferenceStore(async (root) => {
			const service = tracker(root);
			const { incarnation } = await service.create(create("task-0", false));
			const remaining = Array.from({ length: APP_DATA_LIMITS.records - 1 }, (_unused, index) => `task-${index + 1}`);
			await remaining.reduce(async (pending, key) => {
				await pending;
				await service.create(create(key, false, incarnation));
			}, Promise.resolve());
			const overflow = create("overflow", false, incarnation);
			await expect(service.create(overflow)).rejects.toStrictEqual(
				new AppDataQuotaError("records", APP_DATA_LIMITS.records),
			);
			await service.delete({ key: "task-0", incarnation, revision: 1, operationId: newOperationId() });
			await expect(service.create(overflow)).resolves.toStrictEqual({
				action: "create",
				key: "overflow",
				incarnation,
				revision: APP_DATA_LIMITS.records + 2,
			});
		});
	});

	it("validates exact request fields and distinguishes read and write admission", async () => {
		await withReferenceStore(async (root) => {
			const admission = trackerAdmission();
			const service = tracker(root, admission);
			await expect(service.list({ limit: 17 })).rejects.toBeInstanceOf(InputValidationError);
			await expect(service.list({ limit: 17, keyPrefix: "Entry" })).rejects.toBeInstanceOf(InputValidationError);
			await expect(service.get({ key: "task", ref: allocation.ref })).rejects.toBeInstanceOf(InputValidationError);
			admission.readOnly();
			await expect(service.create(create("task", true))).rejects.toBeInstanceOf(AppDataAuthorityError);
			await expect(service.get({ key: "task" })).resolves.toStrictEqual({});
		});
	});

	it.each([
		{ name: "UTF-8 strings", value: "é".repeat(APP_DATA_LIMITS.stringBytes / 2 + 1), limit: "canonicalStringBytes" },
		{ name: "nodes", value: Array.from({ length: APP_DATA_LIMITS.nodes }, () => true), limit: "canonicalNodes" },
		{
			name: "depth",
			value: Array.from({ length: APP_DATA_LIMITS.depth }).reduce<unknown>((value) => [value], true),
			limit: "canonicalDepth",
		},
		{ name: "encoded bytes", value: "\u0001".repeat(APP_DATA_LIMITS.stringBytes), limit: "canonicalBytes" },
	])("bounds document $name", async ({ value, limit }) => {
		await withReferenceStore(async (root) => {
			const service = tracker(root);
			await expect(service.create(create("task", value))).rejects.toMatchObject({
				name: new InputLimitError("canonicalBytes", 1, 2).name,
				limit,
			});
		});
	});

	it("retains JSON null but rejects non-JSON fields without invoking accessors", async () => {
		await withReferenceStore(async (root) => {
			const invalid = {
				get property(): never {
					throw new Error("Unexpected getter invocation");
				},
			};
			const service = tracker(root);
			await expect(service.create(create("task", invalid))).rejects.toStrictEqual(
				new InputValidationError("Expected enumerable string-keyed data fields."),
			);
			await expect(service.create(create("task", { invalid: undefined }))).rejects.toBeInstanceOf(InputValidationError);
			const value: unknown = JSON.parse("null");
			const { incarnation } = await service.create(create("task", value));
			await expect(service.get({ key: "task" })).resolves.toStrictEqual({
				incarnation,
				document: { key: "task", revision: 1, value },
			});
		});
	});

	it.each([
		{ name: "unfiltered", filter: {} },
		{ name: "key prefix", filter: { keyPrefix: "Entry_" } },
	])(
		"continues at the last delivered key when the encoded page reaches its byte budget ($name)",
		async ({ filter }) => {
			await withReferenceStore(async (root) => {
				const service = tracker(root);
				const value = "x".repeat(APP_DATA_LIMITS.stringBytes);
				const keys = ["Entry_a", "Entry_b", "Entry_c", "Entry_d"] as const;
				const { incarnation } = await service.create(create(keys[0], value));
				await keys.slice(1).reduce(async (pending, key) => {
					await pending;
					await service.create(create(key, value, incarnation));
				}, Promise.resolve());
				const query = { limit: APP_DATA_LIMITS.pageItems, ...filter };
				const first = await service.list(query);
				const cursor = requireCursor(first.nextCursor);
				const second = await service.list({ ...query, cursor });
				const documents = keys.map((key, index) => ({ key, revision: index + 1, value }));
				expect(first).toStrictEqual({ incarnation, revision: 4, items: documents.slice(0, 3), nextCursor: cursor });
				expect(second).toStrictEqual({ incarnation, revision: 4, items: documents.slice(3) });
				expect(Buffer.byteLength(JSON.stringify(first), "utf8")).toBeLessThanOrEqual(APP_DATA_LIMITS.pageBytes);
			});
		},
	);

	it.each(["", "a".repeat(65), "_Entry", "Entry*", "Entry%", " Entry", "Entry\n", "Éntry", undefined, 1])(
		"rejects invalid application data list key prefix %j",
		async (keyPrefix) => {
			await withReferenceStore(async (root) => {
				await expect(tracker(root).list({ limit: 1, keyPrefix })).rejects.toBeInstanceOf(InputValidationError);
			});
		},
	);

	it.each([
		{ name: "authority", admission: () => trackerAdmission(allocation.ref, "other-grant") },
		{ name: "binding", admission: () => trackerAdmission(allocation.ref, "tracker-host", 1, 2) },
		{ name: "binding generation", admission: () => trackerAdmission(allocation.ref, "tracker-host", 2) },
		{ name: "version", admission: () => trackerAdmission({ ...allocation.ref, version: allocation.ref.version + 1 }) },
	])("shares lineage data but not operation identity across $name", async ({ admission }) => {
		await withReferenceStore(async (root) => {
			const input = create("task", true);
			const { incarnation } = await tracker(root).create(input);
			const other = tracker(root, admission());
			await expect(other.create(input)).rejects.toStrictEqual(new AppDataConflictError("incarnation"));
			await expect(other.get({ key: "task" })).resolves.toStrictEqual({
				incarnation,
				document: { key: "task", revision: 1, value: true },
			});
		});
	});

	it("serialises competing CAS writes across independently opened store roots", async () => {
		await withReferenceStore(async (root) => {
			const { incarnation } = await tracker(root).create(create("task", "initial"));
			const stage = pauseStaging();
			const other = await StoreRoot.open(root.path);
			try {
				const first = tracker(root, trackerAdmission(), { io: stage.io });
				const second = tracker(other);
				const winner = first.update({ ...create("task", "first", incarnation), revision: 1 });
				try {
					await Promise.race([stage.staged, winner]);
					const lock = join(root.paths.locks, `app-data-${allocation.ref.artefactId}.lock`);
					await expect(other.locks.probe(lock)).resolves.toBe("held");
					const competing = second.update({ ...create("task", "second", incarnation), revision: 1 });
					const outcome = Promise.allSettled([winner, competing]);
					stage.resume();
					await expect(outcome).resolves.toStrictEqual([
						{ status: "fulfilled", value: { action: "update", key: "task", incarnation, revision: 2 } },
						{ status: "rejected", reason: new AppDataConflictError("record") },
					]);
				} finally {
					stage.resume();
				}
			} finally {
				await other.close();
			}
		});
	});

	it.each(checkedReadPhases)("types checked app-data %s failures without losing original evidence", async (phase) => {
		await withReferenceStore(async (root) => {
			const path = join(root.paths.appData, `${allocation.ref.artefactId}.json`);
			await tracker(root).create(create("task", true));
			const { reader, signal, expected, assertOriginalCause } = failingCheckedRead(path, phase);
			const service = tracker(root, trackerAdmission(), { reader });
			const [outcome] = await Promise.allSettled([service.get({ key: "task" }, signal)]);
			expect(outcome).toStrictEqual({ status: "rejected", reason: expected });
			assertOriginalCause(errorCause(rejection(outcome)));
		});
	});

	it("rejects a state replacement before the checked read rather than using it as the CAS basis", async () => {
		await withReferenceStore(async (root) => {
			const path = join(root.paths.appData, `${allocation.ref.artefactId}.json`);
			const { incarnation, revision } = await tracker(root).create(create("task", "original"));
			const original = await readFile(path, "utf8");
			const replacement = original.replace('"value":"original"', '"value":"replacement"');
			const reader = new CheckedJsonRecordReader({
				maximumBytes: APP_DATA_LIMITS.stateBytes,
				failure: (_kind, recordPath) => new TreeVerificationError(recordPath),
			});
			const entered = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const service = tracker(root, trackerAdmission(), {
				reader: {
					read: async (...args) => {
						entered.resolve();
						await resume.promise;
						return reader.read(...args);
					},
				},
			});
			const pending = service.update({ ...create("task", "CAS update", incarnation), revision });
			const settled = Promise.allSettled([pending]);
			try {
				await Promise.race([entered.promise, pending]);
				await rename(path, `${path}.prior`);
				await writeFile(path, replacement, { flag: "wx", mode: 0o600 });
				resume.resolve();
				await expect(settled).resolves.toStrictEqual([{ status: "rejected", reason: new UnsafeStoreEntryError(path) }]);
				await expect(readFile(path, "utf8")).resolves.toBe(replacement);
			} finally {
				resume.resolve();
				await settled;
			}
		});
	});

	it.each([
		{ identity: "different device", deviceOffset: 1, inodeOffset: 0 },
		{ identity: "adjacent uint64 inode", deviceOffset: 0, inodeOffset: -1 },
	])("rejects usage bytes when descriptor identity differs: $identity", async ({ deviceOffset, inodeOffset }) => {
		await withReferenceStore(async (root) => {
			const { artefactId } = allocation.ref;
			await tracker(root).create(create("task", "valid state"));
			const path = join(root.paths.appData, `${artefactId}.json`);
			const store = new AppDataStore(root, usageIdentityFixture(path, deviceOffset, inodeOffset));
			await expect(root.run((scope) => store.readUsageBytes(artefactId, scope))).rejects.toStrictEqual(
				new UnsafeStoreEntryError(path),
			);
		});
	});

	it("counts usage bytes when the full uint64 inode matches", async () => {
		await withReferenceStore(async (root) => {
			const { artefactId } = allocation.ref;
			await tracker(root).create(create("task", "valid state"));
			const path = join(root.paths.appData, `${artefactId}.json`);
			const state = await readFile(path);
			const store = new AppDataStore(root, usageIdentityFixture(path, 0, 0));
			await expect(root.run((scope) => store.readUsageBytes(artefactId, scope))).resolves.toBe(state.byteLength);
		});
	});

	it("replays retired writes without touching a new incarnation or making old CAS tokens current", async () => {
		await withReferenceStore(async (root) => {
			const { artefactId } = allocation.ref;
			const service = tracker(root);
			const store = new AppDataStore(root);
			const removal = { operationId: newOperationId(), authority: "c".repeat(64) };
			await expect(store.previewRemoval(artefactId, removal, () => {})).resolves.toStrictEqual({ status: "missing" });
			const initial = create("task", "retired values");
			const first = await service.create(initial);
			const second = await service.create(create("task2", false, first.incarnation));
			const page = await service.list({ limit: 1 });
			const cursor = requireCursor(page.nextCursor);
			const { digest } = await requireRemovalPreview(store, removal);
			const receipt = {
				operationId: removal.operationId,
				incarnation: first.incarnation,
				revision: second.revision,
				documentCount: 2,
			};
			await expect(applyConfirmedRemoval(root, store, removal, digest)).resolves.toStrictEqual({
				status: "removed",
				receipt,
			});
			const path = join(root.paths.appData, `${artefactId}.json`);
			const retired = await readFile(path, "utf8");
			const collided = tracker(root, trackerAdmission(), { newIncarnation: () => first.incarnation });
			const collision = create("collision", false);
			await expect(
				Promise.allSettled([
					service.get({ key: "task" }),
					service.list({ limit: 1 }),
					collided.create(collision),
					root.run((scope) => store.readUsageBytes(artefactId, scope)),
				]),
			).resolves.toStrictEqual([
				{ status: "fulfilled", value: {} },
				{ status: "fulfilled", value: { revision: 0, items: [] } },
				{ status: "rejected", reason: new AppDataConflictError("incarnation") },
				{ status: "fulfilled", value: Buffer.byteLength(retired) },
			]);
			const newIncarnation = "12345678-1234-4012-8212-123456789012";
			const reopened = await StoreRoot.open(root.path);
			try {
				const recreated = tracker(reopened, trackerAdmission(), { newIncarnation: () => newIncarnation });
				const next = create("task", "new values");
				await expect(recreated.create(next)).resolves.toStrictEqual({
					action: "create",
					key: "task",
					incarnation: newIncarnation,
					revision: 1,
				});
				const bytes = await readFile(path);
				const denied = trackerAdmission();
				denied.revoke();
				const obsolete = { ...create("task", "obsolete", first.incarnation), revision: 1 };
				const wrongAuthority = { ...removal, authority: "d".repeat(64) };
				const wrongDigest = "e".repeat(64);
				await expect(
					Promise.allSettled([
						recreated.create(initial),
						recreated.create({ ...initial, value: "different original payload" }),
						recreated.update(obsolete),
						recreated.list({ limit: 1, cursor }),
						tracker(reopened, denied).create(initial),
						store.previewRemoval(artefactId, removal, () => {}),
						store.previewRemoval(artefactId, wrongAuthority, () => {}),
					]),
				).resolves.toStrictEqual([
					{ status: "fulfilled", value: first },
					{ status: "rejected", reason: new AppDataConflictError("operation") },
					{ status: "rejected", reason: new AppDataConflictError("incarnation") },
					{ status: "rejected", reason: new AppDataConflictError("cursor") },
					{ status: "rejected", reason: new AppDataAuthorityError() },
					{ status: "fulfilled", value: { status: "replayed", receipt } },
					{ status: "rejected", reason: new AppDataConflictError("operation") },
				]);
				expect([
					...(await Promise.allSettled([applyConfirmedRemoval(root, store, removal, digest)])),
					...(await Promise.allSettled([applyConfirmedRemoval(root, store, removal, wrongDigest)])),
					...(await Promise.allSettled([applyConfirmedRemoval(root, store, wrongAuthority, wrongDigest)])),
				]).toStrictEqual([
					{ status: "fulfilled", value: { status: "replayed", receipt } },
					{ status: "rejected", reason: new AppDataConflictError("state") },
					{ status: "rejected", reason: new AppDataConflictError("operation") },
				]);
				await expect(readFile(path)).resolves.toStrictEqual(bytes);
			} finally {
				await reopened.close();
			}
		});
	});

	it("replays removal metadata independently of the recreated live documents", async () => {
		await withReferenceStore(async (root) => {
			const { artefactId } = allocation.ref;
			const service = tracker(root);
			const store = new AppDataStore(root);
			await service.create(create("task", "retired value"));
			const removal = { operationId: newOperationId(), authority: "c".repeat(64) };
			const { digest, receipt } = await requireRemovalPreview(store, removal);
			await applyConfirmedRemoval(root, store, removal, digest);
			await service.create(create("task", "recreated value"));
			const path = join(root.paths.appData, `${artefactId}.json`);
			const recreated = await readFile(path, "utf8");
			const damaged = recreated.replace("recreated value", "x".repeat(APP_DATA_LIMITS.stringBytes + 1));
			await writeFile(path, damaged);
			const newOperation = { ...removal, operationId: newOperationId() };
			await expect(
				store.previewRemoval(artefactId, removal, () => {}, undefined, "receipt-only"),
			).resolves.toStrictEqual({
				status: "replayed",
				receipt,
			});
			await expect(
				store.previewRemoval(artefactId, newOperation, () => {}, undefined, "receipt-only"),
			).resolves.toStrictEqual({
				status: "missing",
			});
			await expect(store.previewRemoval(artefactId, newOperation, () => {})).rejects.toBeInstanceOf(StorageRecordError);
			await expect(readFile(path, "utf8")).resolves.toBe(damaged);
		});
	});

	it("rejects an approved removal when checked state bytes change without a revision change", async () => {
		await withReferenceStore(async (root) => {
			const { artefactId } = allocation.ref;
			const service = tracker(root);
			const { incarnation, revision } = await service.create(create("task", "first-value"));
			const store = new AppDataStore(root);
			const removal = { operationId: newOperationId(), authority: "c".repeat(64) };
			const { digest } = await requireRemovalPreview(store, removal);
			const path = join(root.paths.appData, `${artefactId}.json`);
			const before = await readFile(path, "utf8");
			const changed = before.replace('"first-value"', '"other-value"');
			await writeFile(path, changed);
			await expect(service.get({ key: "task" })).resolves.toStrictEqual({
				incarnation,
				document: { key: "task", revision, value: "other-value" },
			});
			await expect(applyConfirmedRemoval(root, store, removal, digest)).rejects.toStrictEqual(
				new AppDataConflictError("state"),
			);
			await expect(readFile(path, "utf8")).resolves.toBe(changed);
		});
	});

	it("retires quota-full v1 data without changing historical operation receipts or enlarging the mutation budget", async () => {
		await withReferenceStore(async (root) => {
			const { artefactId } = allocation.ref;
			const service = tracker(root);
			const input = create("task", "deleted first");
			const created = await service.create(input);
			const { incarnation, revision, key } = created;
			const deletion = { key, incarnation, revision, operationId: newOperationId() };
			const deleted = await service.delete(deletion);
			const path = join(root.paths.appData, `${artefactId}.json`);
			const before = await readFile(path);
			const stateBytes = before.byteLength;
			const store = new AppDataStore(root, { stateBytes });
			const removal = { operationId: newOperationId(), authority: "c".repeat(64) };
			const { digest, receipt } = await requireRemovalPreview(store, removal);
			expect(receipt).toStrictEqual({ operationId: removal.operationId, incarnation, revision: 2, documentCount: 0 });
			await expect(applyConfirmedRemoval(root, store, removal, digest)).resolves.toStrictEqual({
				status: "removed",
				receipt,
			});
			const retired = await readFile(path);
			const reopened = await StoreRoot.open(root.path);
			try {
				const constrained = tracker(reopened, trackerAdmission(), { stateBytes });
				const retry = new AppDataStore(reopened, { stateBytes });
				const replacement = create(key, false);
				await expect(
					Promise.allSettled([
						constrained.create(input),
						constrained.delete(deletion),
						constrained.create({ ...input, value: "different" }),
						constrained.create(replacement),
						retry.previewRemoval(artefactId, removal, () => {}),
					]),
				).resolves.toStrictEqual([
					{ status: "fulfilled", value: created },
					{ status: "fulfilled", value: deleted },
					{ status: "rejected", reason: new AppDataConflictError("operation") },
					{ status: "rejected", reason: new AppDataQuotaError("state-bytes", stateBytes) },
					{ status: "fulfilled", value: { status: "replayed", receipt } },
				]);
				await expect(readFile(path)).resolves.toStrictEqual(retired);
			} finally {
				await reopened.close();
			}
		});
	});

	it("reserves the next removal of recreated data without discarding earlier receipts", async () => {
		await withReferenceStore(async (root) => {
			const { artefactId } = allocation.ref;
			const stateBytes = 1310;
			const store = new AppDataStore(root, { stateBytes });
			const service = tracker(root, trackerAdmission(), { stateBytes });
			const initial = create("old", false);
			const original = await service.create(initial);
			const firstRemoval = { operationId: newOperationId(), authority: "c".repeat(64) };
			const first = await requireRemovalPreview(store, firstRemoval);
			await expect(applyConfirmedRemoval(root, store, firstRemoval, first.digest)).resolves.toStrictEqual({
				status: "removed",
				receipt: first.receipt,
			});

			const current = create("new", false);
			const recreated = await service.create(current);
			const { key, incarnation, revision } = recreated;
			const update = { ...create(key, true, incarnation), revision };
			const updated = await service.update(update);
			const path = join(root.paths.appData, `${artefactId}.json`);
			const before = await readFile(path);
			await expect(
				service.delete({ key, incarnation, revision: updated.revision, operationId: newOperationId() }),
			).rejects.toStrictEqual(new AppDataQuotaError("state-bytes", stateBytes));
			await expect(readFile(path)).resolves.toStrictEqual(before);

			const secondRemoval = { ...firstRemoval, operationId: newOperationId() };
			const second = await requireRemovalPreview(store, secondRemoval);
			await expect(applyConfirmedRemoval(root, store, secondRemoval, second.digest)).resolves.toStrictEqual({
				status: "removed",
				receipt: { operationId: secondRemoval.operationId, incarnation, revision: updated.revision, documentCount: 1 },
			});
			const retired = await readFile(path);
			const receipts = [first.receipt, second.receipt];
			const removals = await Promise.all(
				receipts.map(({ operationId }) => store.previewRemoval(artefactId, { ...firstRemoval, operationId }, () => {})),
			);
			expect({
				bytes: retired.byteLength,
				document: await service.get({ key }),
				writes: [await service.create(initial), await service.create(current), await service.update(update)],
				removals,
				state: await readFile(path),
			}).toStrictEqual({
				bytes: stateBytes,
				document: {},
				writes: [original, recreated, updated],
				removals: receipts.map((receipt) => ({ status: "replayed", receipt })),
				state: retired,
			});
		});
	});

	it("keeps removal busy when closing the contended descriptor also fails", async () => {
		await withReferenceStore(async (root) => {
			const { artefactId } = allocation.ref;
			const path = appDataLockPath(root);
			const statePath = join(root.paths.appData, `${artefactId}.json`);
			const closeFailure = new Error("Contended descriptor close failed after closing");
			const { locks, closeAttempts } = failContendedAppDataClose(root, closeFailure);
			await tracker(root).create(create("task", "private value"));
			const state = await readFile(statePath);
			const operation = { operationId: newOperationId(), authority: "c".repeat(64) };
			const { digest } = await requireRemovalPreview(new AppDataStore(root), operation);
			const writer = await root.locks.acquire(path);
			try {
				const observer = await StoreRoot.open(root.path, { locks });
				try {
					const store = new AppDataStore(observer);
					const committed: AppDataRemovalResult[] = [];
					const releaseFailures: Readonly<Error>[] = [];
					const operations = await observer.locks.acquire(join(root.paths.locks, "operations.lock"));
					try {
						const [outcome] = await Promise.allSettled([
							operations.run((scope) =>
								store.removeUnderOperationsFence(artefactId, operation, digest, scope, () => {}, {
									committed: (result) => {
										committed.push(result);
									},
									releaseFailed: (failure) => {
										releaseFailures.push(failure);
									},
								}),
							),
						]);
						expect({
							outcome,
							committed,
							releaseFailures,
							closeAttempts,
							current: await readFile(statePath),
						}).toStrictEqual({
							outcome: { status: "rejected", reason: new AppDataRemovalBusyError(new LockTimeoutError(path, 0)) },
							committed: [],
							releaseFailures: [new StorageIoError(path, closeFailure)],
							closeAttempts: [path],
							current: state,
						});
						expect(rejection(outcome)).toBeInstanceOf(AppDataRemovalBusyError);
					} finally {
						await operations.close();
					}
				} finally {
					await observer.close();
				}
			} finally {
				await writer.close();
			}
		});
	});

	it("preserves the rename and failed proof causes for an uncertain removal and recovers only its exact receipt", async () => {
		await withReferenceStore(async (root) => {
			const { artefactId } = allocation.ref;
			const path = join(root.paths.appData, `${artefactId}.json`);
			const service = tracker(root);
			const { incarnation } = await service.create(create("task", "private value"));
			const renameFailure = new Error("Rename reported failure after installation");
			const proofFailure = new Error("Installation proof close failed");
			const cleanupFailure = new Error("Stage cleanup failed");
			const store = new AppDataStore(root, {
				io: { ...failProofClose(path, proofFailure), unlink: () => Promise.reject(cleanupFailure) },
				rename: (temporary, destination) => {
					nodeAtomicMetadataIo.rename(temporary, destination);
					throw renameFailure;
				},
			});
			const removal = { operationId: newOperationId(), authority: "c".repeat(64) };
			const { digest } = await requireRemovalPreview(store, removal);
			const [outcome] = await Promise.allSettled([applyConfirmedRemoval(root, store, removal, digest)]);
			const renameError = new AtomicFileError("io", path, { cause: renameFailure });
			const commitError = new AtomicFileError("io", path, {
				cause: new AggregateError([renameError, cleanupFailure], "Atomic file cleanup failed"),
			});
			const proofError = new AtomicFileError("io", path, { cause: proofFailure });
			expect(outcome).toStrictEqual({
				status: "rejected",
				reason: new AppDataRemovalUncertainError(removal.operationId, commitError, proofError),
			});
			const uncertain = rejection(outcome);
			const [actualCommit, actualProof] = aggregateFailures(uncertain);
			const [actualRename, actualCleanup] = aggregateFailures(errorCause(actualCommit).cause);
			expect({
				typed: uncertain instanceof AppDataRemovalUncertainError,
				rename: errorCause(actualRename).cause === renameFailure,
				cleanup: actualCleanup === cleanupFailure,
				proof: errorCause(actualProof).cause === proofFailure,
			}).toStrictEqual({ typed: true, rename: true, cleanup: true, proof: true });
			const installed = await readFile(path);
			const normal = new AppDataStore(root);
			await expect(applyConfirmedRemoval(root, normal, removal, "e".repeat(64))).rejects.toStrictEqual(
				new AppDataConflictError("state"),
			);
			await expect(applyConfirmedRemoval(root, normal, removal, digest)).resolves.toStrictEqual({
				status: "replayed",
				receipt: { operationId: removal.operationId, incarnation, revision: 1, documentCount: 1 },
			});
			expect({ active: await service.get({ key: "task" }), bytes: await readFile(path) }).toStrictEqual({
				active: {},
				bytes: installed,
			});
		});
	});

	it.each(invalidRetirementHistories)(
		"rejects and preserves v2 state with $kind",
		async ({ kind: _kind, ...history }) => {
			await withReferenceStore(async (root) => {
				const { artefactId } = allocation.ref;
				const service = tracker(root);
				const store = new AppDataStore(root);
				const path = join(root.paths.appData, `${artefactId}.json`);
				const owner = { schemaVersion: 2, artefactId, storageId: root.identity.storageId };
				const { operationId, authority, stateDigest } = retiredEpoch.removal;
				const removal = { operationId, authority };
				await writeFile(path, JSON.stringify({ ...owner, retired: [retiredEpoch], active: activeEpoch }), {
					mode: 0o600,
				});
				await expect(store.previewRemoval(artefactId, removal, () => {})).resolves.toStrictEqual({
					status: "replayed",
					receipt: { operationId, incarnation: retiredEpoch.incarnation, revision: 1, documentCount: 1 },
				});
				const original = Buffer.from(`${JSON.stringify({ ...owner, ...history }, undefined, 2)}\n`);
				await writeFile(path, original);
				const [confirmed] = await Promise.allSettled([applyConfirmedRemoval(root, store, removal, stateDigest)]);
				const others = await Promise.allSettled([
					store.previewRemoval(artefactId, removal, () => {}),
					service.create(create("other-task", true, activeEpoch.incarnation)),
				]);
				for (const outcome of [confirmed, ...others]) {
					const failure = rejection(outcome);
					expect(failure).toBeInstanceOf(StorageRecordError);
					expect(errorCause(failure).cause).toBeInstanceOf(InputValidationError);
				}
				await expect(readFile(path)).resolves.toStrictEqual(original);
				await expect(readdir(root.paths.appData)).resolves.toStrictEqual([basename(path)]);
			});
		},
	);

	it("preserves corrupted authoritative state and rejects reads and writes", async () => {
		await withReferenceStore(async (root) => {
			const service = tracker(root);
			const { incarnation } = await service.create(create("task", true));
			const path = join(root.paths.appData, `${allocation.ref.artefactId}.json`);
			const corrupt = '{"schemaVersion":1,"records":[]}';
			await writeFile(path, corrupt);
			await expect(service.get({ key: "task" })).rejects.toBeInstanceOf(StorageRecordError);
			await expect(service.create(create("other-task", true, incarnation))).rejects.toBeInstanceOf(StorageRecordError);
			await expect(readFile(path, "utf8")).resolves.toBe(corrupt);
		});
	});
});
