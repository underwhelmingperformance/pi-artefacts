import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { ArtefactId, OperationId } from "../api/types.ts";
import type {
	ActiveAppData,
	AppDataList,
	AppDataMutation,
	AppDataReceipt,
	AppDataRemovalOperation,
	AppDataRemovalReceipt,
} from "../domain/app-data.ts";
import { UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { AtomicFileError } from "./atomic-errors.ts";
import { errorCause, LockTimeoutError, StorageIoError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import type { ManagedDirectoryIo } from "./managed-descendants.ts";
import { PublicationConnection } from "./publication-connection.ts";
import type { StoreRoot } from "./store-root.ts";

type AppDataQueries = Pick<
	ReturnType<StoreRoot["publications"]>,
	| "appDataLastRemoval"
	| "appDataPreview"
	| "removeAppData"
	| "mutateAppData"
	| "appDataReceipt"
	| "appDataRead"
	| "appDataInspection"
	| "appDataBackupHeader"
>;

export interface AppDataStoreOptions {
	readonly directoryIo?: ManagedDirectoryIo;
	readonly now?: () => number;
	readonly newIncarnation?: () => string;
	readonly withMutationFence?: (use: (operations: LockScope) => Promise<AppDataReceipt>) => Promise<AppDataReceipt>;
	readonly queries?: (database: AppDataQueries) => Partial<AppDataQueries>;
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

	constructor(operationId: OperationId, commit: Readonly<Error>, proof: Readonly<Error>) {
		super([commit, proof], "Application data removal could not be verified", { cause: commit });
		this.operationId = operationId;
	}
}

function checkCancellation(path: string, signal?: Readonly<AbortSignal>): void {
	if (signal?.aborted === true) {
		throw new AtomicFileError("cancelled", path, { cause: signal.reason });
	}
}

/** A caller with the operations writer fence must never wait for a data writer. */
export class AppDataStore {
	readonly #root: StoreRoot;
	readonly #options: AppDataStoreOptions;

	constructor(root: StoreRoot, options: AppDataStoreOptions = {}) {
		this.#root = root;
		this.#options = options;
	}

	#queries(scope: LockScope): AppDataQueries {
		const database = this.#root.publications(scope);
		if (!this.#options.queries) {
			return database;
		}
		return {
			appDataRead: database.appDataRead.bind(database),
			appDataLastRemoval: database.appDataLastRemoval.bind(database),
			appDataPreview: database.appDataPreview.bind(database),
			appDataInspection: database.appDataInspection.bind(database),
			appDataBackupHeader: database.appDataBackupHeader.bind(database),
			appDataReceipt: database.appDataReceipt.bind(database),
			mutateAppData: database.mutateAppData.bind(database),
			removeAppData: database.removeAppData.bind(database),
			...this.#options.queries(database),
		};
	}

	inspect(artefactId: ArtefactId, recheck: () => void, signal?: Readonly<AbortSignal>) {
		return this.#summary(artefactId, (db) => db.appDataInspection(artefactId), recheck, signal);
	}

	backupHeader(artefactId: ArtefactId, recheck: () => void, signal?: Readonly<AbortSignal>) {
		return this.#summary(artefactId, (db) => db.appDataBackupHeader(artefactId), recheck, signal);
	}

	lastRemoval(artefactId: ArtefactId, authority: string, recheck: () => void, signal?: Readonly<AbortSignal>) {
		return this.#summary(artefactId, (db) => db.appDataLastRemoval(artefactId, authority), recheck, signal);
	}

	#summary<Value>(
		artefactId: ArtefactId,
		query: (db: AppDataQueries) => Promise<Value>,
		recheck: () => void,
		signal?: Readonly<AbortSignal>,
	) {
		return this.#run(
			artefactId,
			async (scope) => {
				recheck();
				const result = await query(this.#queries(scope));
				scope.signal?.throwIfAborted();
				recheck();
				return result;
			},
			signal,
		);
	}

	read<Value>(
		artefactId: ArtefactId,
		recheck: () => void,
		select: (state: ActiveAppData | undefined) => Value,
		signal: Readonly<AbortSignal> | undefined,
		request: string | AppDataList,
	): Promise<Value> {
		return this.#run(
			artefactId,
			async (scope) => {
				recheck();
				const state = await this.#queries(scope).appDataRead(artefactId, request);
				scope.signal?.throwIfAborted();
				recheck();
				return select(state);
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
			async (scope) => {
				recheck();
				const result = await this.#queries(scope).appDataPreview(artefactId, operation, mode === "receipt-only");
				scope.signal?.throwIfAborted();
				recheck();
				return result;
			},
			signal,
			(preview, releaseFailure) => (preview.status === "replayed" ? { ...preview, releaseFailure } : undefined),
		);
	}

	removeUnderOperationsFence(
		artefactId: ArtefactId,
		operation: AppDataRemovalOperation,
		approvedDigest: string,
		operationsFence: LockScope,
		recheck: () => void,
		observer: AppDataRemovalObserver,
	): Promise<void> {
		return this.#locked(artefactId, operationsFence, observer, async (scope) => {
			recheck();
			const change = { artefactId, operation, approvedDigest, removedAt: (this.#options.now ?? Date.now)() };
			const result = await this.#commit<AppDataRemovalResult>(
				scope,
				(db, approve) => db.removeAppData(change, approve),
				recheck,
				async (failure) => {
					const [proof] = await Promise.allSettled([
						this.#queries(scope).appDataPreview(artefactId, operation, true, approvedDigest),
					]);
					if (proof.status === "rejected") {
						throw new AppDataRemovalUncertainError(operation.operationId, failure, errorCause(proof.reason));
					}
					if (proof.value.status !== "replayed") {
						throw errorCause(failure);
					}
					return { status: "removed", receipt: proof.value.receipt };
				},
			);
			observer.committed(result);
		});
	}

	async visitUsageCandidates(scope: LockScope, visit: (id: ArtefactId) => void): Promise<void> {
		if (!(await PublicationConnection.exists(this.#root.managedDirectory("database")))) {
			return;
		}
		const database = this.#root.publications(scope);
		const page = async (after: string): Promise<void> => {
			scope.signal?.throwIfAborted();
			const ids = await database.appDataCandidates(after);
			for (const id of ids) {
				visit(id);
			}
			const last = ids.at(-1);
			if (last !== undefined) {
				await page(last);
			}
		};
		await page("");
	}

	readUsageBytes(artefactId: ArtefactId, admission: LockScope): Promise<number> {
		return this.#root.track(admission, () =>
			this.#locked(artefactId, admission, "usage", async (scope) => {
				const bytes = await this.#root.publications(scope).appDataUsage(artefactId);
				checkCancellation(artefactId, scope.signal);
				return bytes;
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
		const write = (scope: LockScope) => {
			recheck();
			const change = {
				artefactId,
				authorityScope,
				mutation,
				newIncarnation: mutation.incarnation ?? (this.#options.newIncarnation ?? randomUUID)(),
			};
			return this.#commit(
				scope,
				(db, approve) => db.mutateAppData(change, approve),
				recheck,
				async (failure) => {
					const [proof] = await Promise.allSettled([this.#queries(scope).appDataReceipt(change)]);
					if (proof.status === "rejected") {
						throw new AggregateError(
							[failure, errorCause(proof.reason)],
							"Application data commit and recovery failed",
							{ cause: failure },
						);
					}
					if (!proof.value) {
						throw errorCause(failure);
					}
					return proof.value;
				},
			);
		};
		const { withMutationFence } = this.#options;
		if (withMutationFence) {
			return withMutationFence((operations) => this.#locked(artefactId, operations, "mutation", write));
		}
		return this.#run(artefactId, write, signal);
	}

	async #commit<Result>(
		scope: LockScope,
		write: (db: AppDataQueries, approve: () => void) => Promise<Result>,
		recheck: () => void,
		recover: (failure: Readonly<Error>) => Promise<Result>,
	): Promise<Result> {
		let approved = false;
		const approve = () => {
			recheck();
			scope.signal?.throwIfAborted();
			approved = true;
		};
		const outcome = await this.#root.track<PromiseSettledResult<Result>>(
			scope,
			async (child) => {
				const value = await write(this.#queries(child), approve);
				return { status: "fulfilled", value };
			},
			(reason) => ({ status: "rejected", reason }),
		);
		if (outcome.status === "fulfilled") {
			return outcome.value;
		}
		const failure = errorCause(outcome.reason);
		if (!approved) {
			throw errorCause(failure);
		}
		return recover(failure);
	}

	#run<Value>(
		artefactId: ArtefactId,
		use: (scope: LockScope) => Promise<Value>,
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
		mode: "standard" | "usage" | "mutation" | Pick<AppDataRemovalObserver, "releaseFailed">,
		use: (scope: LockScope) => Promise<Value>,
		recoverReleaseFailure?: (value: Value, failure: Readonly<Error>) => Value | undefined,
	): Promise<Value> {
		const existingOnly = mode === "usage";
		const removal = typeof mode === "object" ? mode : undefined;
		const { directoryIo } = this.#options;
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
		const lock = await this.#root.locks
			.acquire(path, {
				...(admission.signal ? { signal: admission.signal } : {}),
				...(existingOnly ? { existingOnly } : {}),
				...(removal !== undefined || mode === "mutation" ? { waitMs: 0 } : {}),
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
					return use(scope);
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
				throw errorCause(failure);
			}
		}
		if (work.status === "rejected") {
			throw errorCause(work.reason);
		}
		return work.value;
	}
}
