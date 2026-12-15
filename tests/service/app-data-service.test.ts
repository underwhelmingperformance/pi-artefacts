import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { IdentifierTypes, VersionRef } from "../../src/api/types.ts";
import { APP_DATA_LIMITS, AppDataConflictError } from "../../src/domain/app-data.ts";
import type { AppDataRemovalOperation } from "../../src/domain/app-data.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { AppDataAuthorityError, AppDataService } from "../../src/service/app-data-service.ts";
import type { AppDataAccess, AppDataAdmissionPort } from "../../src/service/app-data-service.ts";
import { nodeAppDataBackupRename } from "../../src/storage/app-data-backup-rename.ts";
import { AppDataBackups } from "../../src/storage/app-data-backup.ts";
import {
	AppDataRemovalBusyError,
	AppDataRemovalUncertainError,
	AppDataStore,
} from "../../src/storage/app-data-store.ts";
import type { AppDataRemovalResult, AppDataStoreOptions } from "../../src/storage/app-data-store.ts";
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
import { StoreRoot } from "../../src/storage/store-root.ts";
import { allocation } from "../domain/storage-model-fixtures.ts";
import { appDataEvidence } from "../storage/app-data-evidence.ts";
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

function pauseMutation() {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const options: AppDataStoreOptions = {
		queries: (database) => ({
			mutateAppData: async (change, approve) => {
				entered.resolve();
				await resume.promise;
				return database.mutateAppData(change, approve);
			},
		}),
	};
	return { entered: entered.promise, resume: resume.resolve, options };
}

describe("local tracker app data service", () => {
	it("writes and replays a JSON backup larger than 16 MiB", async () => {
		await withReferenceStore(async (root) => {
			const backups = new AppDataBackups(root, { rename: nodeAppDataBackupRename });
			const documents = Array.from({ length: 2048 }, (_, index) => ({
				key: `A${String(index).padStart(4, "0")}`,
				revision: index + 1,
				value: "😀".repeat(APP_DATA_LIMITS.stringBytes / 4),
			}));
			const snapshot = {
				schemaVersion: 1 as const,
				storageId: root.identity.storageId,
				selection: {
					bindingId: fixtureId("binding", 1),
					expectedBindingGeneration: fixtureId("generation", 1),
					ref: allocation.ref,
				},
				operationId: newOperationId(),
				incarnation: "00000000-0000-4000-8000-000000000001",
				revision: documents.length,
				documentCount: documents.length,
				documents,
			};
			const receipt = await root.run((scope) => backups.publish(snapshot, scope, () => {}));
			expect(receipt.bytes).toBeGreaterThan(16 * 1024 * 1024);
			const contents = await readFile(receipt.path, "utf8");
			const contentSha256 = createHash("sha256")
				.update(contents.slice(0, contents.lastIndexOf("\n") + 1))
				.digest("hex");
			expect(JSON.parse(contents)).toStrictEqual({ ...snapshot, contentSha256 });
			const replay = () =>
				root.run((scope) => backups.replay(snapshot.selection, snapshot.operationId, scope, () => {}));
			await expect(replay()).resolves.toStrictEqual(receipt);
			await writeFile(receipt.path, contents.replace("😀", "😁"));
			await expect(replay()).rejects.toThrow(StorageRecordError);
			await writeFile(receipt.path, contents.slice(0, -1));
			await expect(replay()).rejects.toThrow(StorageRecordError);
		});
	});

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
			failure: cancellation,
		},
		{
			kind: "revoked",
			interrupt: (admission: Readonly<ReturnType<typeof trackerAdmission>>) => {
				admission.revoke();
			},
			failure: new AppDataAuthorityError(),
		},
	])("does not commit a pending write when $kind", async ({ interrupt, failure }) => {
		await withReferenceStore(async (root) => {
			const admission = trackerAdmission();
			const controller = new AbortController();
			const stage = pauseMutation();
			const service = tracker(root, admission, stage.options);
			const input = create("task", true);
			const pending = service.create(input, controller.signal);
			try {
				await Promise.race([stage.entered, pending]);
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
					queries: () => assert.fail("Query attempted without owned lock evidence"),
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

	it.each([
		{ mode: "failure", afterCommit: () => {} },
		{
			mode: "cancellation and failure",
			afterCommit: (cancel: () => void) => {
				cancel();
			},
		},
	])("returns the persisted receipt after post-install $mode", async ({ afterCommit }) => {
		await withReferenceStore(async (root) => {
			const controller = new AbortController();
			const failure = new Error("Lost the commit response");
			const initial = await tracker(root).create(create("task", "initial"));
			const { incarnation } = initial;
			const input = { ...create("task", "installed", incarnation), revision: initial.revision };
			const service = tracker(root, trackerAdmission(), {
				queries: (database) => ({
					mutateAppData: async (change, approve) => {
						await database.mutateAppData(change, approve);
						afterCommit(() => {
							controller.abort(failure);
						});
						throw failure;
					},
				}),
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

	it("returns and recovers the receipt when cancellation follows commit", async () => {
		await withReferenceStore(async (root) => {
			const controller = new AbortController();
			const service = tracker(root, trackerAdmission(), {
				queries: (database) => ({
					mutateAppData: async (change, approve) => {
						const result = await database.mutateAppData(change, approve);
						controller.abort(new Error("Committed"));
						return result;
					},
				}),
			});
			const input = create("task", true);
			const receipt = await service.create(input, controller.signal);
			expect(receipt).toStrictEqual({ action: "create", key: "task", incarnation: receipt.incarnation, revision: 1 });
			await expect(tracker(root).create(input)).resolves.toStrictEqual(receipt);
		});
	});

	it("drains pending work at root close and rejects new admission", async () => {
		await withReferenceStore(async (root) => {
			const stage = pauseMutation();
			const service = tracker(root, trackerAdmission(), stage.options);
			const pending = service.create(create("task", true));
			await Promise.race([stage.entered, pending]);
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
			const stage = pauseMutation();
			const other = await StoreRoot.open(root.path);
			try {
				const first = tracker(root, trackerAdmission(), stage.options);
				const second = tracker(other);
				const winner = first.update({ ...create("task", "first", incarnation), revision: 1 });
				try {
					await Promise.race([stage.entered, winner]);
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
			const evidence = appDataEvidence(root, artefactId);
			const retired = evidence.read();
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
				const bytes = evidence.read();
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
				expect(evidence.read()).toStrictEqual(bytes);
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
			const evidence = appDataEvidence(root, artefactId);
			evidence.replaceValue("x".repeat(APP_DATA_LIMITS.stringBytes + 1));
			const damaged = evidence.read();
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
			expect(evidence.read()).toBe(damaged);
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
			const evidence = appDataEvidence(root, artefactId);
			evidence.replaceValue("other-value");
			const changed = evidence.read();
			await expect(service.get({ key: "task" })).resolves.toStrictEqual({
				incarnation,
				document: { key: "task", revision, value: "other-value" },
			});
			await expect(applyConfirmedRemoval(root, store, removal, digest)).rejects.toStrictEqual(
				new AppDataConflictError("state"),
			);
			expect(evidence.read()).toBe(changed);
		});
	});

	it("keeps removal busy when closing the contended descriptor also fails", async () => {
		await withReferenceStore(async (root) => {
			const { artefactId } = allocation.ref;
			const path = appDataLockPath(root);
			const evidence = appDataEvidence(root, artefactId);
			const closeFailure = new Error("Contended descriptor close failed after closing");
			const { locks, closeAttempts } = failContendedAppDataClose(root, closeFailure);
			await tracker(root).create(create("task", "private value"));
			const state = evidence.read();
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
							current: evidence.read(),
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

	it("preserves the commit and failed proof causes for an uncertain removal and recovers only its exact receipt", async () => {
		await withReferenceStore(async (root) => {
			const { artefactId } = allocation.ref;
			const evidence = appDataEvidence(root, artefactId);
			const service = tracker(root);
			const { incarnation } = await service.create(create("task", "private value"));
			const commitError = new Error("Lost commit response");
			const proofError = new Error("Could not check the receipt");

			const store = new AppDataStore(root, {
				queries: (db) => ({
					removeAppData: async (change, approve) => {
						await db.removeAppData(change, approve);

						throw commitError;
					},
					appDataPreview: () => Promise.reject(proofError),
				}),
			});
			const removal = { operationId: newOperationId(), authority: "c".repeat(64) };
			const { digest } = await requireRemovalPreview(new AppDataStore(root), removal);
			const [outcome] = await Promise.allSettled([applyConfirmedRemoval(root, store, removal, digest)]);
			expect(outcome).toStrictEqual({
				status: "rejected",
				reason: new AppDataRemovalUncertainError(removal.operationId, commitError, proofError),
			});
			const uncertain = rejection(outcome);
			const [actualCommit, actualProof] = aggregateFailures(uncertain);
			expect([
				uncertain instanceof AppDataRemovalUncertainError,
				actualCommit === commitError,
				actualProof === proofError,
			]).toStrictEqual([true, true, true]);
			const removed = evidence.read();
			const normal = new AppDataStore(root);
			await expect(applyConfirmedRemoval(root, normal, removal, "e".repeat(64))).rejects.toStrictEqual(
				new AppDataConflictError("state"),
			);
			await expect(applyConfirmedRemoval(root, normal, removal, digest)).resolves.toStrictEqual({
				status: "replayed",
				receipt: { operationId: removal.operationId, incarnation, revision: 1, documentCount: 1 },
			});
			expect({ active: await service.get({ key: "task" }), bytes: evidence.read() }).toStrictEqual({
				active: {},
				bytes: removed,
			});
		});
	});

	it("preserves corrupted authoritative state and rejects reads and writes", async () => {
		await withReferenceStore(async (root) => {
			const service = tracker(root);
			const { incarnation } = await service.create(create("task", true));
			const evidence = appDataEvidence(root, allocation.ref.artefactId);
			evidence.damage();
			const corrupt = evidence.read();
			await expect(service.get({ key: "task" })).rejects.toBeInstanceOf(StorageRecordError);
			await expect(service.create(create("other-task", true, incarnation))).rejects.toBeInstanceOf(StorageRecordError);
			expect(evidence.read()).toBe(corrupt);
		});
	});
});
