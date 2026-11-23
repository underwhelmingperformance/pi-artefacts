import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { ArtefactId } from "../api/types.ts";
import {
	APP_DATA_LIMITS,
	appDataIncarnation,
	AppDataQuotaError,
	decodeAppDataState,
	prepareAppDataMutation,
} from "../domain/app-data.ts";
import type { AppDataMutation, AppDataReceipt, AppDataState } from "../domain/app-data.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { AtomicFileError, hasFileErrorCode, isAtomicFileFailure } from "./atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileIdentityStat, AtomicFileIo } from "./atomic-file-io.ts";
import { finaliseAtomicText, readAtomicText } from "./atomic-file.ts";
import { CheckedJsonRecordReader } from "./checked-json-record.ts";
import { errorCause, LockCancelledError, StorageIoError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import type { ManagedDirectory, ManagedDirectoryIo } from "./managed-descendants.ts";
import { TreeVerificationError } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";

export interface AppDataStoreOptions {
	readonly stateBytes?: number;
	readonly reader?: Pick<CheckedJsonRecordReader, "read">;
	readonly directoryIo?: ManagedDirectoryIo;
	readonly io?: AtomicFileIo;
	readonly lstat?: (path: string) => Readonly<AtomicFileIdentityStat>;
	readonly rename?: (temporary: string, path: string) => void;
	readonly newIncarnation?: () => string;
}

interface AppDataFileIdentity {
	readonly device: bigint;
	readonly inode: bigint;
}

interface AppDataSnapshot {
	readonly state: AppDataState;
	readonly identity: AppDataFileIdentity;
}

function sameIdentity(left: AppDataFileIdentity | undefined, right: AppDataFileIdentity | undefined): boolean {
	return left?.device === right?.device && left?.inode === right?.inode;
}

function privateFileIdentity(path: string, info: Readonly<AtomicFileIdentityStat>): AppDataFileIdentity {
	if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || (info.mode & 0o077n) !== 0n) {
		throw new UnsafeStoreEntryError(path);
	}
	return { device: info.dev, inode: info.ino };
}

interface AppDataNamespace {
	readonly directory: ManagedDirectory;
	readonly name: string;
}

function checkCancellation(path: string, signal?: Readonly<AbortSignal>): void {
	if (signal?.aborted === true) {
		throw new AtomicFileError("cancelled", path, { cause: signal.reason });
	}
}

/** Take the root lifetime admission before the artefact data fence. Do not nest a publication or reference fence. */
export class AppDataStore {
	readonly #root: StoreRoot;
	readonly #options: AppDataStoreOptions;
	readonly #stateBytes: number;
	readonly #reader: Pick<CheckedJsonRecordReader, "read">;
	readonly #stat: NonNullable<AppDataStoreOptions["lstat"]>;

	constructor(root: StoreRoot, options: AppDataStoreOptions = {}) {
		this.#root = root;
		this.#options = options;
		this.#stat = options.lstat ?? ((path) => nodeAtomicMetadataIo.lstat(path, { bigint: true }));
		this.#stateBytes = options.stateBytes ?? APP_DATA_LIMITS.stateBytes;
		if (
			!Number.isSafeInteger(this.#stateBytes) ||
			this.#stateBytes < 1 ||
			this.#stateBytes > APP_DATA_LIMITS.stateBytes
		) {
			throw new InputValidationError("Invalid application data state byte limit");
		}
		this.#reader =
			options.reader ??
			new CheckedJsonRecordReader({
				maximumBytes: this.#stateBytes,
				failure: (_kind, path, cause) =>
					new StorageRecordError(
						path,
						cause ?? new InputValidationError("Missing or oversized application data state"),
					),
			});
	}

	read<Value>(
		artefactId: ArtefactId,
		recheck: () => void,
		select: (state: AppDataState | undefined) => Value,
		signal?: Readonly<AbortSignal>,
	): Promise<Value> {
		return this.#run(
			artefactId,
			async (namespace, scope) => {
				recheck();
				const snapshot = await this.#read(namespace, artefactId, recheck, scope);
				checkCancellation(namespace.directory.path, scope.signal);
				recheck();
				return select(snapshot?.state);
			},
			signal,
		);
	}

	mutate(
		artefactId: ArtefactId,
		authorityScope: string,
		mutation: AppDataMutation,
		recheck: () => void,
		signal?: Readonly<AbortSignal>,
	): Promise<AppDataReceipt> {
		return this.#run(
			artefactId,
			async (namespace, scope) => {
				const { directory } = namespace;
				recheck();
				const snapshot = await this.#read(namespace, artefactId, recheck, scope);
				const stored = snapshot?.state;
				checkCancellation(directory.path, scope.signal);
				recheck();
				const state = stored ?? {
					schemaVersion: 1,
					storageId: this.#root.identity.storageId,
					artefactId,
					incarnation: appDataIncarnation((this.#options.newIncarnation ?? randomUUID)()),
					documents: [],
					receipts: [],
				};
				const { receipt, next } = prepareAppDataMutation(state, stored?.incarnation, authorityScope, mutation);
				if (!next) {
					return receipt;
				}
				const text = JSON.stringify(next);
				if (Buffer.byteLength(text, "utf8") > this.#stateBytes) {
					throw new AppDataQuotaError("state-bytes", this.#stateBytes);
				}
				await this.#commit(namespace, snapshot?.identity, text, recheck, scope);
				return receipt;
			},
			signal,
		);
	}

	async #commit(
		namespace: AppDataNamespace,
		previous: AppDataFileIdentity | undefined,
		text: string,
		recheck: () => void,
		scope: LockScope,
	): Promise<void> {
		const { directory, name } = namespace;
		const { io = nodeAtomicFileIo, rename = nodeAtomicMetadataIo.rename } = this.#options;
		const stageName = `.${name}.stage`;
		const stagePath = join(directory.path, stageName);
		const canonicalPath = join(directory.path, name);
		const beforeIo = () => {
			checkCancellation(canonicalPath, scope.signal);
			recheck();
		};
		// Only the artefact's owned fence admits retirement. The slot is scratch, never recovery authority.
		const verifyPrior = await directory.file(stageName, beforeIo);
		beforeIo();
		if (verifyPrior) {
			const prior = this.#fileIdentity(stagePath);
			if (!prior) {
				throw new UnsafeStoreEntryError(stagePath);
			}
			await verifyPrior();
			beforeIo();
			this.#requireIdentity(stagePath, prior);
			await Promise.try(() => io.unlink(stagePath)).catch((error: unknown) => {
				throw new StorageIoError(stagePath, errorCause(error));
			});
			beforeIo();
		}
		const commit: { staged?: AppDataFileIdentity; renameFailure?: Error } = {};
		let recovery: { readonly staged: AppDataFileIdentity; readonly primary: Error } | undefined = undefined;
		try {
			await finaliseAtomicText(
				directory.path,
				name,
				text,
				(temporary, path) => {
					beforeIo();
					const { staged } = commit;
					if (!staged) {
						throw new UnsafeStoreEntryError(temporary);
					}
					this.#requireIdentity(temporary, staged);
					this.#requireIdentity(path, previous);
					beforeIo();
					try {
						rename(temporary, path);
					} catch (error) {
						const failure = errorCause(error);
						commit.renameFailure = failure;
						throw failure;
					}
				},
				{
					verifyStagedText: true,
					...(scope.signal ? { signal: scope.signal } : {}),
					stagingName: stageName,
					checkStaged: async (handle) => {
						const identity = privateFileIdentity(stagePath, await handle.statBigInt());
						// Cleanup needs the descriptor identity even when directory admission fails.
						commit.staged = identity;
						beforeIo();
						await directory.verify();
						beforeIo();
						this.#requireIdentity(stagePath, identity);
					},
					cleanupStaged: async (path) => {
						const current = this.#fileIdentity(path);
						if (current && !sameIdentity(current, commit.staged)) {
							throw new UnsafeStoreEntryError(path);
						}
						await io.unlink(path);
					},
				},
				io,
			);
			return;
		} catch (error) {
			const { renameFailure, staged } = commit;
			if (!renameFailure || !staged || !isAtomicFileFailure(error, renameFailure)) {
				throw error;
			}
			recovery = { staged, primary: errorCause(error) };
		}
		const { primary, staged } = recovery;
		const [proof] = await Promise.allSettled([this.#provesInstallation(namespace, text, staged, io)]);
		if (proof.status === "rejected") {
			throw new AggregateError(
				[primary, errorCause(proof.reason)],
				"Application data rename and installation proof failed",
				{ cause: primary },
			);
		}
		if (!proof.value) {
			throw primary;
		}
	}

	async #provesInstallation(
		{ directory, name }: AppDataNamespace,
		text: string,
		staged: AppDataFileIdentity,
		io: AtomicFileIo,
	): Promise<boolean> {
		const path = join(directory.path, name);
		try {
			if (!sameIdentity(this.#fileIdentity(path), staged)) {
				return false;
			}
			// Exact installed bytes also prove the receipt, even if cancellation followed rename.
			const installed = await readAtomicText(directory.path, name, this.#stateBytes, {}, io);
			return installed.status === "found" && installed.text === text && sameIdentity(this.#fileIdentity(path), staged);
		} catch (error) {
			if (
				error instanceof UnsafeStoreEntryError ||
				(error instanceof AtomicFileError &&
					!(error.cause instanceof AggregateError) &&
					(error.kind === "unsafe-source" || error.kind === "limit" || error.kind === "invalid-utf8"))
			) {
				return false;
			}
			throw error;
		}
	}

	#requireIdentity(path: string, expected: AppDataFileIdentity | undefined): void {
		if (!sameIdentity(this.#fileIdentity(path), expected)) {
			throw new UnsafeStoreEntryError(path);
		}
	}

	#fileIdentity(path: string): AppDataFileIdentity | undefined {
		try {
			return privateFileIdentity(path, this.#stat(path));
		} catch (error) {
			if (hasFileErrorCode(error, "ENOENT")) {
				return undefined;
			}
			if (error instanceof UnsafeStoreEntryError) {
				throw error;
			}
			throw new StorageIoError(path, errorCause(error));
		}
	}

	async #read(
		namespace: AppDataNamespace,
		artefactId: ArtefactId,
		recheck: () => void,
		scope: LockScope,
	): Promise<AppDataSnapshot | undefined> {
		const { directory, name } = namespace;
		const path = join(directory.path, name);
		const beforeIo = () => {
			checkCancellation(path, scope.signal);
			recheck();
		};
		const verify = await directory.file(name, beforeIo);
		beforeIo();
		if (!verify) {
			// A negative leaf probe is absence only inside the originally admitted directory.
			await directory.verify();
			beforeIo();
			return undefined;
		}
		const identity = this.#fileIdentity(path);
		if (!identity) {
			throw new UnsafeStoreEntryError(path);
		}
		beforeIo();
		let admissionFailure: Error | undefined = undefined;
		const requireAdmission = () => {
			try {
				recheck();
			} catch (error) {
				admissionFailure = errorCause(error);
				throw admissionFailure;
			}
		};
		const record = await Promise.try(() =>
			this.#reader.read(directory, name, { signal: scope.signal, requireAdmission }),
		).catch((error: unknown) => {
			if (
				(error !== undefined && error === admissionFailure) ||
				error instanceof StorageIoError ||
				error instanceof StorageRecordError ||
				error instanceof UnsafeStoreEntryError ||
				error instanceof LockCancelledError ||
				error instanceof TreeVerificationError ||
				error instanceof AtomicFileError ||
				error instanceof AggregateError
			) {
				throw error;
			}
			throw new StorageIoError(path, errorCause(error));
		});
		// Tie the reader's checked snapshot to the file admitted above.
		await verify();
		try {
			return { state: decodeAppDataState(record.value, this.#root.identity.storageId, artefactId), identity };
		} catch (error) {
			throw new StorageRecordError(path, errorCause(error));
		}
	}

	#run<Value>(
		artefactId: ArtefactId,
		use: (namespace: AppDataNamespace, scope: LockScope) => Promise<Value>,
		signal?: Readonly<AbortSignal>,
	): Promise<Value> {
		return this.#root.run(async (admission) => {
			const { directoryIo } = this.#options;
			const directory = this.#root.managedDirectory("appData", directoryIo);
			const locks = this.#root.managedDirectory("locks", directoryIo);
			const name = `app-data-${artefactId}.lock`;
			const path = join(locks.path, name);
			const verify = await locks.file(name);
			const lock = await this.#root.locks.acquire(path, admission.signal ? { signal: admission.signal } : {});
			const [work] = await Promise.allSettled([
				Promise.try(() =>
					lock.run(async (scope) => {
						await verify?.();
						checkCancellation(path, scope.signal);
						this.#root.verifyHeldManagedLock(path, lock);
						return use({ directory, name: `${artefactId}.json` }, scope);
					}, admission.signal),
				),
			]);
			const [release] = await Promise.allSettled([Promise.try(() => lock.close())]);
			if (work.status === "rejected") {
				const primary = errorCause(work.reason);
				if (release.status === "rejected") {
					throw new AggregateError(
						[primary, errorCause(release.reason)],
						"Application data work and fence release failed",
						{ cause: primary },
					);
				}
				throw primary;
			}
			if (release.status === "rejected") {
				throw errorCause(release.reason);
			}
			return work.value;
		}, signal);
	}
}
