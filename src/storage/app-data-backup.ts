import type { BigIntStats } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { OperationId } from "../api/types.ts";
import { AppDataBackupReader, appDataBackupName, encodeAppDataBackup } from "../domain/app-data-backup.ts";
import type { AppDataBackupHeader, AppDataBackupRecord } from "../domain/app-data-backup.ts";
import type { AppDataSelection } from "../domain/app-data-selection.ts";
import { APP_DATA_LIMITS, AppDataConflictError, appDataPage, parseAppDataList } from "../domain/app-data.ts";
import type { ActiveAppData, AppDataList, AppDataPage } from "../domain/app-data.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import type { AppDataBackupRename } from "./app-data-backup-rename.ts";
import { AtomicFileError, hasFileErrorCode } from "./atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileIdentityStat, AtomicFileIo } from "./atomic-file-io.ts";
import { finaliseAtomicText, readAtomicBytes } from "./atomic-file.ts";
import type { AtomicFileData } from "./atomic-file.ts";
import { errorCause, StorageIoError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import type { ManagedDirectory, ManagedDirectoryIo } from "./managed-descendants.ts";
import type { StoreRoot } from "./store-root.ts";

export async function* backupDocuments(
	header: AppDataBackupHeader,
	read: (request: AppDataList) => Promise<ActiveAppData | undefined>,
) {
	let request: AppDataList | undefined = parseAppDataList({ limit: APP_DATA_LIMITS.pageItems });
	async function next(): Promise<IteratorResult<AppDataPage>> {
		if (!request) {
			return { done: true, value: undefined };
		}
		const state = await read(request);
		if (
			!state ||
			state.storageId !== header.storageId ||
			state.artefactId !== header.selection.ref.artefactId ||
			state.incarnation !== header.incarnation ||
			state.revision !== header.revision
		) {
			throw new AppDataConflictError("state");
		}
		const page = appDataPage(state, request);
		request =
			page.nextCursor === undefined
				? undefined
				: parseAppDataList({ limit: APP_DATA_LIMITS.pageItems, cursor: page.nextCursor });
		return { done: false, value: page };
	}

	const pages = { [Symbol.asyncIterator]: () => ({ next }) };
	for await (const page of pages) {
		yield* page.items;
	}
}

export interface AppDataBackupReceipt extends AtomicFileData {
	readonly operationId: OperationId;
	readonly incarnation: string;
	readonly revision: number;
	readonly documentCount: number;
}

export interface AppDataBackupIo {
	readonly rename: AppDataBackupRename;
	readonly io?: AtomicFileIo;
	readonly directoryIo?: ManagedDirectoryIo;
	readonly lstat?: (path: string) => Readonly<AtomicFileIdentityStat & Pick<BigIntStats, "isDirectory">>;
}

interface FileIdentity {
	readonly device: bigint;
	readonly inode: bigint;
}

interface StoredBackup {
	readonly record: AppDataBackupHeader;
	readonly data: AtomicFileData;
	readonly identity: FileIdentity;
}

function privateFileIdentity(path: string, info: Readonly<AtomicFileIdentityStat>): FileIdentity {
	if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || (info.mode & 0o7777n) !== 0o600n) {
		throw new UnsafeStoreEntryError(path);
	}
	return { device: info.dev, inode: info.ino };
}

function receipt(record: AppDataBackupHeader, data: AtomicFileData): AppDataBackupReceipt {
	const { path, bytes, sha256 } = data;
	return {
		path,
		bytes,
		sha256,
		operationId: record.operationId,
		incarnation: record.incarnation,
		revision: record.revision,
		documentCount: record.documentCount,
	};
}

/** Lock-free destination I/O. The caller owns the canonical operations fence throughout. */
export class AppDataBackups {
	readonly #root: StoreRoot;
	readonly #dependencies: AppDataBackupIo;
	readonly #io: AtomicFileIo;
	readonly #stat: NonNullable<AppDataBackupIo["lstat"]>;

	constructor(root: StoreRoot, dependencies: AppDataBackupIo) {
		this.#root = root;
		this.#dependencies = dependencies;
		this.#io = dependencies.io ?? nodeAtomicFileIo;
		this.#stat = dependencies.lstat ?? ((path) => nodeAtomicMetadataIo.lstat(path, { bigint: true }));
	}

	async replay(
		selection: AppDataSelection,
		operationId: OperationId,
		scope: LockScope,
		requireSelection: () => void,
	): Promise<AppDataBackupReceipt | undefined> {
		const beforeIo = () => {
			scope.signal?.throwIfAborted();
			requireSelection();
		};
		const directory = await this.#directory(false, beforeIo);
		if (directory === undefined) {
			return undefined;
		}
		const name = appDataBackupName(this.#root.identity.storageId, operationId);
		const stored = await this.#read(directory, name, beforeIo, scope.signal);
		if (stored === undefined) {
			return undefined;
		}
		if (stored.record.operationId !== operationId || !isDeepStrictEqual(stored.record.selection, selection)) {
			throw new AppDataConflictError("operation");
		}
		return receipt(stored.record, stored.data);
	}

	async publish(
		snapshot: AppDataBackupRecord,
		scope: LockScope,
		requireSelection: () => void,
	): Promise<AppDataBackupReceipt> {
		const beforeIo = () => {
			scope.signal?.throwIfAborted();
			requireSelection();
		};
		const name = appDataBackupName(snapshot.storageId, snapshot.operationId);
		const directory = await this.#directory(true, beforeIo);
		const admittedDirectory = this.#directoryIdentity(directory.path);
		const requireDirectory = () => {
			if (!isDeepStrictEqual(admittedDirectory, this.#directoryIdentity(directory.path))) {
				throw new UnsafeStoreEntryError(directory.path);
			}
		};
		const destination = join(directory.path, name);
		beforeIo();
		const commit: { staged?: FileIdentity; attempted?: AtomicFileData } = {};
		try {
			const data = await finaliseAtomicText(
				directory.path,
				name,
				encodeAppDataBackup(snapshot),
				(stage, path, stagedData) => {
					requireDirectory();
					this.#requireFile(stage, commit.staged);
					beforeIo();
					commit.attempted = stagedData;
					this.#dependencies.rename(stage, path);
				},
				{
					...(scope.signal === undefined ? {} : { signal: scope.signal }),
					verifyStagedText: async (handle) => {
						const opened = privateFileIdentity(directory.path, await handle.statBigInt());
						this.#requireFile(directory.path, commit.staged, opened);
					},
					checkStaged: async (handle) => {
						const info = await handle.statBigInt();
						const identity = privateFileIdentity(directory.path, info);
						if (identity.device !== admittedDirectory.device) {
							throw new UnsafeStoreEntryError(directory.path);
						}
						commit.staged = identity;
						beforeIo();
						await directory.verify();
						beforeIo();
					},
					cleanupStaged: async (path) => {
						requireDirectory();
						const current = this.#fileIdentity(path);
						if (current !== undefined) {
							this.#requireFile(path, commit.staged, current);
							await this.#io.unlink(path);
						}
					},
				},
				this.#io,
			);
			return receipt(snapshot, data);
		} catch (error) {
			const { staged, attempted } = commit;
			if (error instanceof AtomicFileError && error.cause instanceof AppDataConflictError) {
				throw error.cause;
			}
			if (!attempted || staged === undefined) {
				throw error;
			}
			const primary = errorCause(error);
			// After attempting installation, prove the staged inode and exact checked bytes even if cancelled.
			const [proof] = await Promise.allSettled([
				Promise.try(async () => {
					await directory.verify();
					const stored = isDeepStrictEqual(this.#fileIdentity(destination), staged)
						? await this.#read(directory, name, () => {})
						: undefined;
					return stored?.data.sha256 === attempted.sha256 &&
						stored.data.bytes === attempted.bytes &&
						isDeepStrictEqual(stored.identity, staged)
						? receipt(stored.record, stored.data)
						: undefined;
				}),
			]);
			if (proof.status === "rejected") {
				throw new AggregateError([primary, errorCause(proof.reason)], "Backup installation and proof failed", {
					cause: error,
				});
			}
			if (proof.value !== undefined) {
				return proof.value;
			}
			throw primary;
		}
	}

	async #read(
		directory: ManagedDirectory,
		name: string,
		beforeIo: () => void,
		signal?: Readonly<AbortSignal>,
	): Promise<StoredBackup | undefined> {
		const path = join(directory.path, name);
		const verify = await directory.file(name, beforeIo);
		if (!verify) {
			await directory.verify();
			beforeIo();
			return undefined;
		}
		beforeIo();
		const identity = this.#fileIdentity(path);
		if (identity === undefined) {
			throw new UnsafeStoreEntryError(path);
		}
		const decoder = new AppDataBackupReader(this.#root.identity.storageId);
		const data = await readAtomicBytes(
			directory.path,
			name,
			(bytes) => {
				beforeIo();
				try {
					decoder.push(bytes);
				} catch (error) {
					throw new StorageRecordError(path, errorCause(error));
				}
			},
			{
				...(signal === undefined ? {} : { signal }),
				checkOpened: async (handle) => {
					beforeIo();
					const opened = privateFileIdentity(path, await handle.statBigInt());
					this.#requireFile(path, identity, opened);
					await verify({ device: String(opened.device), inode: String(opened.inode) });
					beforeIo();
				},
			},
			this.#io,
		).catch((error: unknown) => {
			if (error instanceof AtomicFileError && error.cause instanceof StorageRecordError) {
				throw error.cause;
			}
			throw error;
		});
		await verify();
		beforeIo();
		this.#requireFile(path, identity);
		if (data.status !== "found") {
			throw new UnsafeStoreEntryError(path);
		}
		try {
			const record = decoder.finish();
			if (appDataBackupName(record.storageId, record.operationId) !== name) {
				throw new InputValidationError("Backup filename disagrees with the record");
			}
			return { record, data, identity };
		} catch (error) {
			throw new StorageRecordError(path, errorCause(error));
		}
	}

	async #directory(create: true, beforeIo: () => void): Promise<ManagedDirectory>;
	async #directory(create: false, beforeIo: () => void): Promise<ManagedDirectory | undefined>;
	async #directory(create: boolean, beforeIo: () => void): Promise<ManagedDirectory | undefined> {
		const parent = this.#root.managedDirectory("appData", this.#dependencies.directoryIo);
		const path = join(parent.path, "backups");
		try {
			const directory = await parent.child("backups", create, beforeIo);
			beforeIo();
			this.#directoryIdentity(directory.path);
			return directory;
		} catch (error) {
			if (
				!create &&
				error instanceof StorageIoError &&
				error.path === path &&
				hasFileErrorCode(error.cause, "ENOENT")
			) {
				await parent.verify();
				beforeIo();
				return undefined;
			}
			throw error;
		}
	}

	#directoryIdentity(path: string): FileIdentity {
		const info = this.#stat(path);
		if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o7777n) !== 0o700n) {
			throw new UnsafeStoreEntryError(path);
		}
		return { device: info.dev, inode: info.ino };
	}

	#requireFile(path: string, expected: FileIdentity | undefined, actual = this.#fileIdentity(path)): void {
		if (expected === undefined || !isDeepStrictEqual(actual, expected)) {
			throw new UnsafeStoreEntryError(path);
		}
	}

	#fileIdentity(path: string): FileIdentity | undefined {
		try {
			return privateFileIdentity(path, this.#stat(path));
		} catch (error) {
			if (hasFileErrorCode(error, "ENOENT")) {
				return undefined;
			}
			throw error;
		}
	}
}
