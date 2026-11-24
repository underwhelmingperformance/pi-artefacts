import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { parseIdentifier } from "../api/identifiers.ts";
import type { ArtefactId, OperationId } from "../api/types.ts";
import {
	activeAppData,
	APP_DATA_FIRST_RETIREMENT_OVERHEAD_BYTES,
	APP_DATA_LIMITS,
	AppDataConflictError,
	appDataNextRetirementFits,
	AppDataQuotaError,
	appDataStateByteLimit,
	appDataStateDecoder,
	prepareAppDataMutation,
	prepareAppDataRemoval,
	replayAppDataRemoval,
} from "../domain/app-data.ts";
import type {
	ActiveAppData,
	AppDataMutation,
	AppDataReceipt,
	AppDataRemovalOperation,
	AppDataRemovalReceipt,
	AppDataState,
	AppDataStateDecoder,
} from "../domain/app-data.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { AtomicFileError, hasFileErrorCode, isAtomicFileFailure } from "./atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileIdentityStat, AtomicFileIo } from "./atomic-file-io.ts";
import { finaliseAtomicText, readAtomicText } from "./atomic-file.ts";
import { CheckedJsonRecordReader } from "./checked-json-record.ts";
import { errorCause, LockCancelledError, LockTimeoutError, StorageIoError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { ManagedEntryLimitError } from "./managed-descendants.ts";
import type { ManagedDirectory, ManagedDirectoryIo } from "./managed-descendants.ts";
import { TreeVerificationError } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";

const MAX_USAGE_APP_DATA_ENTRIES = 4096;
const MAX_USAGE_APP_DATA_STATES = 128;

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

interface AppDataSnapshot extends AppDataStateDecoder {
	readonly identity: AppDataFileIdentity;
	readonly bytes: number;
	readonly digest: string;
}

export type AppDataRemovalPreview =
	| { readonly status: "missing" }
	| { readonly status: "replayed"; readonly receipt: AppDataRemovalReceipt; readonly releaseFailure?: Readonly<Error> }
	| { readonly status: "unconfirmed"; readonly receipt: AppDataRemovalReceipt; readonly digest: string };

export interface AppDataRemovalResult {
	readonly status: "removed" | "replayed";
	readonly receipt: AppDataRemovalReceipt;
}

interface AppDataRemovalObserver {
	readonly committed: (result: AppDataRemovalResult) => void;
	readonly releaseFailed: (error: Readonly<Error>) => void;
}

export class AppDataRemovalBusyError extends Error {
	override readonly name = "AppDataRemovalBusyError";

	constructor(cause: Readonly<LockTimeoutError>) {
		super("Application data removal fence is busy", { cause });
	}
}

export class AppDataRemovalUncertainError extends AggregateError {
	override readonly name = "AppDataRemovalUncertainError";
	readonly operationId: OperationId;

	constructor(operationId: OperationId, rename: Readonly<Error>, proof: Readonly<Error>) {
		super([rename, proof], "Application data removal could not be verified", { cause: rename });
		this.operationId = operationId;
	}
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

/** Take root admission before the data fence. Only removal enters with the canonical operations writer fence held. */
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
				maximumBytes: this.#stateBytes + APP_DATA_FIRST_RETIREMENT_OVERHEAD_BYTES,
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
		select: (state: ActiveAppData | undefined) => Value,
		signal?: Readonly<AbortSignal>,
	): Promise<Value> {
		return this.#run(
			artefactId,
			async (namespace, scope) => {
				recheck();
				const snapshot = await this.#read(namespace, artefactId, recheck, scope);
				checkCancellation(namespace.directory.path, scope.signal);
				recheck();
				return select(activeAppData(snapshot?.decode()));
			},
			signal,
		);
	}

	previewRemoval(
		artefactId: ArtefactId,
		operation: AppDataRemovalOperation,
		recheck: () => void,
		signal?: Readonly<AbortSignal>,
		mode: "preview" | "receipt-only" = "preview",
	): Promise<AppDataRemovalPreview> {
		return this.#run(
			artefactId,
			async (namespace, scope): Promise<AppDataRemovalPreview> => {
				const snapshot = await this.#read(namespace, artefactId, recheck, scope, "removal");
				checkCancellation(namespace.directory.path, scope.signal);
				recheck();
				const replay = replayAppDataRemoval(snapshot?.evidence, operation);
				if (replay !== undefined) {
					return { status: "replayed", receipt: replay };
				}
				if (mode === "receipt-only" || snapshot === undefined) {
					return { status: "missing" };
				}
				const state = snapshot.decode();
				const active = activeAppData(state);
				if (active === undefined) {
					return { status: "missing" };
				}
				this.#stateText(prepareAppDataRemoval(state, active, operation, snapshot.digest));
				return {
					status: "unconfirmed",
					digest: snapshot.digest,
					receipt: {
						operationId: operation.operationId,
						incarnation: active.incarnation,
						revision: active.receipts.length,
						documentCount: active.documents.length,
					},
				};
			},
			signal,
			(preview, releaseFailure) => (preview.status === "replayed" ? { ...preview, releaseFailure } : undefined),
		);
	}

	/** The caller keeps root admission and owns the operations writer fence through this invocation. */
	removeUnderOperationsFence(
		artefactId: ArtefactId,
		operation: AppDataRemovalOperation,
		approvedDigest: string,
		operationsFence: LockScope,
		recheck: () => void,
		observer: AppDataRemovalObserver,
	): Promise<void> {
		return this.#locked(artefactId, operationsFence, observer, async (namespace, scope) => {
			const snapshot = await this.#read(namespace, artefactId, recheck, scope, "removal");
			checkCancellation(namespace.directory.path, scope.signal);
			recheck();
			const replay = replayAppDataRemoval(snapshot?.evidence, operation, approvedDigest);
			if (replay !== undefined) {
				observer.committed({ status: "replayed", receipt: replay });
				return;
			}
			if (snapshot === undefined) {
				throw new AppDataConflictError("state");
			}
			const state = snapshot.decode();
			const active = activeAppData(state);
			if (active === undefined || snapshot.digest !== approvedDigest) {
				throw new AppDataConflictError("state");
			}
			const next = prepareAppDataRemoval(state, active, operation, approvedDigest);
			const { operationId } = operation;
			const receipt: AppDataRemovalReceipt = {
				operationId,
				incarnation: active.incarnation,
				revision: active.receipts.length,
				documentCount: active.documents.length,
			};
			await this.#commit(namespace, snapshot.identity, this.#stateText(next), recheck, scope, {
				operationId,
				onInstalled: () => {
					observer.committed({ status: "removed", receipt });
				},
			});
		});
	}

	async usageCandidates(scope: LockScope): Promise<readonly ArtefactId[]> {
		const directory = this.#root.managedDirectory("appData", this.#options.directoryIo);
		const ids: ArtefactId[] = [];
		await directory.inspectEntries(
			MAX_USAGE_APP_DATA_ENTRIES,
			(name) => {
				if (!name.endsWith(".json")) {
					return;
				}
				const id = parseIdentifier("artefact", name.slice(0, -".json".length));
				if (!id.ok) {
					return;
				}
				if (ids.length === MAX_USAGE_APP_DATA_STATES) {
					throw new ManagedEntryLimitError(directory.path);
				}
				ids.push(id.value);
			},
			scope.signal,
		);
		return ids;
	}

	readUsageBytes(artefactId: ArtefactId, admission: LockScope): Promise<number> {
		return this.#root.track(admission, () =>
			this.#locked(artefactId, admission, "usage", async (namespace, scope) => {
				const { directory, name } = namespace;
				const path = join(directory.path, name);
				const snapshot = await this.#read(namespace, artefactId, () => {}, scope, "usage");
				checkCancellation(path, scope.signal);
				if (!snapshot) {
					throw new StorageRecordError(path, new InputValidationError("Application data state disappeared"));
				}
				snapshot.decode();
				return snapshot.bytes;
			}),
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
				checkCancellation(directory.path, scope.signal);
				recheck();
				const { receipt, next } = prepareAppDataMutation(
					snapshot?.decode(),
					{ storageId: this.#root.identity.storageId, artefactId },
					this.#options.newIncarnation ?? randomUUID,
					authorityScope,
					mutation,
				);
				if (next !== undefined) {
					const text = this.#stateText(next);
					if (!appDataNextRetirementFits(next, this.#stateBytes)) {
						throw new AppDataQuotaError("state-bytes", this.#stateBytes);
					}
					await this.#commit(namespace, snapshot?.identity, text, recheck, scope);
				}
				return receipt;
			},
			signal,
		);
	}

	#stateText(state: AppDataState): string {
		const text = JSON.stringify(state);
		const maximum = appDataStateByteLimit(state, this.#stateBytes);
		if (Buffer.byteLength(text, "utf8") > maximum) {
			throw new AppDataQuotaError("state-bytes", maximum);
		}
		return text;
	}

	async #commit(
		namespace: AppDataNamespace,
		previous: AppDataFileIdentity | undefined,
		text: string,
		recheck: () => void,
		scope: LockScope,
		removal?: { readonly operationId: OperationId; readonly onInstalled: () => void },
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
		} catch (error) {
			const { renameFailure, staged } = commit;
			if (!renameFailure || !staged) {
				throw error;
			}
			const primary = errorCause(error);
			const renameOnly = isAtomicFileFailure(primary, renameFailure);
			if (removal !== undefined) {
				const [proof] = await Promise.allSettled([
					this.#checkRemovalRenameOutcome(namespace, previous, text, staged, io),
				]);
				if (proof.status === "rejected") {
					throw new AppDataRemovalUncertainError(removal.operationId, primary, errorCause(proof.reason));
				}
				if (proof.value === "not-installed") {
					throw primary;
				}
				removal.onInstalled();
				if (!renameOnly) {
					throw primary;
				}
				return;
			}
			if (!renameOnly) {
				throw primary;
			}
			return this.#recoverMutationRename(namespace, text, staged, io, primary);
		}
		removal?.onInstalled();
	}

	async #checkRemovalRenameOutcome(
		{ directory, name }: AppDataNamespace,
		previous: AppDataFileIdentity | undefined,
		text: string,
		staged: AppDataFileIdentity,
		io: AtomicFileIo,
	): Promise<"installed" | "not-installed"> {
		const path = join(directory.path, name);
		await directory.verify();
		const current = this.#fileIdentity(path);
		if (sameIdentity(current, previous)) {
			// Cooperating writers cannot replace the checked source while the data fence is held.
			return "not-installed";
		}
		if (!sameIdentity(current, staged)) {
			throw new UnsafeStoreEntryError(path);
		}
		const installed = await readAtomicText(
			directory.path,
			name,
			Buffer.byteLength(text, "utf8"),
			{
				checkOpened: async (handle) => {
					if (!sameIdentity(privateFileIdentity(path, await handle.statBigInt()), staged)) {
						throw new UnsafeStoreEntryError(path);
					}
				},
			},
			io,
		);
		await directory.verify();
		this.#requireIdentity(path, staged);
		if (installed.status !== "found" || installed.text !== text) {
			throw new StorageRecordError(
				path,
				new InputValidationError("Installed application data differs from the staged removal"),
			);
		}
		return "installed";
	}

	async #recoverMutationRename(
		namespace: AppDataNamespace,
		text: string,
		staged: AppDataFileIdentity,
		io: AtomicFileIo,
		primary: Readonly<Error>,
	): Promise<void> {
		const [proof] = await Promise.allSettled([this.#provesInstallation(namespace, text, staged, io)]);
		if (proof.status === "rejected") {
			throw new AggregateError(
				[primary, errorCause(proof.reason)],
				"Application data rename and installation proof failed",
				{ cause: primary },
			);
		}
		if (!proof.value) {
			throw errorCause(primary);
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
		purpose?: "usage" | "removal",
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
			this.#reader.read(directory, name, {
				signal: scope.signal,
				requireAdmission,
				...(purpose === undefined ? {} : { includeFileIdentity: true }),
			}),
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
		await verify({ device: String(identity.device), inode: String(identity.inode) });
		if (purpose !== undefined && !sameIdentity(identity, record.fileIdentity)) {
			throw new UnsafeStoreEntryError(path);
		}
		try {
			const { evidence, decode } = appDataStateDecoder(record.value, this.#root.identity.storageId, artefactId);
			if (record.bytes > appDataStateByteLimit(evidence, this.#stateBytes)) {
				throw new InputValidationError("Oversized application data state");
			}
			return {
				evidence,
				identity,
				bytes: record.bytes,
				digest: record.digest,
				decode: () => {
					try {
						return decode();
					} catch (error) {
						throw new StorageRecordError(path, errorCause(error));
					}
				},
			};
		} catch (error) {
			throw new StorageRecordError(path, errorCause(error));
		}
	}

	#run<Value>(
		artefactId: ArtefactId,
		use: (namespace: AppDataNamespace, scope: LockScope) => Promise<Value>,
		signal?: Readonly<AbortSignal>,
		recoverReleaseFailure?: (value: Value, failure: Readonly<Error>) => Value | undefined,
	): Promise<Value> {
		return this.#root.run(
			(admission) => this.#locked(artefactId, admission, "standard", use, recoverReleaseFailure),
			signal,
		);
	}

	async #locked<Value>(
		artefactId: ArtefactId,
		admission: LockScope,
		mode: "standard" | "usage" | Pick<AppDataRemovalObserver, "releaseFailed">,
		use: (namespace: AppDataNamespace, scope: LockScope) => Promise<Value>,
		recoverReleaseFailure?: (value: Value, failure: Readonly<Error>) => Value | undefined,
	): Promise<Value> {
		const existingOnly = mode === "usage";
		const removal = typeof mode === "object" ? mode : undefined;
		const { directoryIo } = this.#options;
		const directory = this.#root.managedDirectory("appData", directoryIo);
		const locks = this.#root.managedDirectory("locks", directoryIo);
		const name = `app-data-${artefactId}.lock`;
		const path = join(locks.path, name);
		// Ordinary calls leave pre-acquisition cancellation to the kernel lock.
		const beforeIo = existingOnly
			? () => {
					checkCancellation(path, admission.signal);
				}
			: undefined;
		const verify = await locks.file(name, beforeIo);
		beforeIo?.();
		if (existingOnly && !verify) {
			throw new UnsafeStoreEntryError(path);
		}
		// Removal already holds the publication writer fence; never wait for a data writer under it.
		const lock = await this.#root.locks
			.acquire(path, {
				...(admission.signal ? { signal: admission.signal } : {}),
				...(existingOnly ? { existingOnly } : {}),
				...(removal === undefined ? {} : { waitMs: 0 }),
			})
			.catch((error: unknown) => {
				if (removal === undefined) {
					throw error;
				}
				if (error instanceof LockTimeoutError && error.waitMs === 0) {
					throw new AppDataRemovalBusyError(error);
				}
				// Kernel acquisition pairs its primary error with a failed close of the same descriptor.
				if (error instanceof AggregateError && error.errors.length === 2) {
					const failures: readonly unknown[] = error.errors;
					const [primary, cleanup] = failures;
					if (
						primary instanceof LockTimeoutError &&
						primary.waitMs === 0 &&
						primary.path === path &&
						error.cause === primary &&
						cleanup instanceof StorageIoError &&
						cleanup.path === path
					) {
						removal.releaseFailed(cleanup);
						throw new AppDataRemovalBusyError(primary);
					}
				}
				throw error;
			});
		const [work] = await Promise.allSettled([
			Promise.try(() =>
				lock.run(async (scope) => {
					await verify?.(lock.ownedFileIdentity?.());
					checkCancellation(path, scope.signal);
					this.#root.verifyHeldManagedLock(path, lock);
					return use({ directory, name: `${artefactId}.json` }, scope);
				}, admission.signal),
			),
		]);
		const [release] = await Promise.allSettled([Promise.try(() => lock.close())]);
		if (release.status === "rejected") {
			const failure = errorCause(release.reason);
			if (removal !== undefined) {
				removal.releaseFailed(failure);
			} else if (work.status === "rejected") {
				const primary = errorCause(work.reason);
				throw new AggregateError([primary, failure], "Application data work and fence release failed", {
					cause: primary,
				});
			} else {
				const recovered = recoverReleaseFailure?.(work.value, failure);
				if (recovered !== undefined) {
					return recovered;
				}
				throw failure;
			}
		}
		if (work.status === "rejected") {
			throw errorCause(work.reason);
		}
		return work.value;
	}
}
