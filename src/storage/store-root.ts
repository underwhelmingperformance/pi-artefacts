import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";

import { acquireRelease, promise, runPromise, tryPromise } from "effect/Effect";
import { void as unit } from "effect/Exit";
import { close, makeUnsafe, provide } from "effect/Scope";

import { parseIdentifier, parseVersionRef } from "../api/identifiers.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import type { FileInputLimits } from "../domain/owned-files.ts";
import { sameRuntimeLeaseFile } from "../domain/runtime-lease.ts";
import type { RuntimeLeaseFileIdentity } from "../domain/runtime-lease.ts";
import { InvalidStorePathError, StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import {
	decodeStorageIdentity,
	DEFAULT_STORAGE_MODEL_LIMITS,
	operationKeyDigest,
	parseOperationKey,
	parseStorageModelLimits,
} from "../domain/storage-model.ts";
import type { StorageIdentity, StorageModelLimits } from "../domain/storage-model.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { readAtomicText, replaceAtomicText } from "./atomic-file.ts";
import {
	errorCause,
	LeaseClosedError,
	ManagedLockEvidenceUnavailableError,
	StorageIoError,
	UnsupportedFilesystemError,
} from "./errors.ts";
import { admitLocalFilesystem, probeFilesystem } from "./filesystem.ts";
import type { FilesystemProbe } from "./filesystem.ts";
import { KernelLocks } from "./kernel-lock.ts";
import type { KernelLock, KernelLockProvider, LockOptions, LockScope, PostDrainRecovery } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import type { ManagedDirectoryIo } from "./managed-descendants.ts";
import { PublicationConnection } from "./publication-connection.ts";
import { RuntimeLease } from "./runtime-lease.ts";

export interface StoreRootDirectoryIo {
	readonly lstat: (
		path: string,
	) => Promise<Pick<BigIntStats, "dev" | "ino" | "mode" | "nlink" | "isDirectory" | "isFile" | "isSymbolicLink">>;
	readonly mkdir: (path: string, options: { readonly mode: number; readonly recursive?: boolean }) => Promise<void>;
	readonly realpath: (path: string) => Promise<string>;
	readonly readdir: (path: string) => Promise<readonly string[]>;
}

const nodeStoreRootDirectoryIo: StoreRootDirectoryIo = {
	lstat: (path) => lstat(path, { bigint: true }),
	mkdir: async (path, options) => {
		await mkdir(path, options);
	},
	realpath: (path) => realpath(path),
	readdir: (path) => readdir(path),
};

export interface StoreRootOptions extends LockOptions {
	readonly locks?: KernelLockProvider;
	readonly probe?: FilesystemProbe;
	readonly identityIo?: AtomicFileIo;
	readonly directoryIo?: StoreRootDirectoryIo;
	readonly modelLimits?: StorageModelLimits;
	readonly openPublications?: typeof PublicationConnection.open;
}

export interface StorePaths {
	readonly artefacts: string;
	readonly appData: string;
	readonly database: string;
	readonly drafts: string;
	readonly reviews: string;
	readonly libraries: string;
	readonly operations: string;
	readonly references: string;
	readonly activeUses: string;
	readonly tombstones: string;
	readonly exports: string;
	readonly caches: string;
	readonly temporary: string;
	readonly trash: string;
	readonly locks: string;
	readonly leases: string;
}

export interface ArtefactPaths {
	readonly directory: string;
	readonly manifest: string;
	readonly versions: string;
	readonly allocations: string;
	readonly lock: string;
}

export interface OperationPaths {
	readonly record: string;
	readonly capture: string;
	readonly lock: string;
}

interface DirectoryIdentity {
	readonly path: string;
	readonly device: bigint;
	readonly inode: bigint;
	readonly private: boolean;
}

type AppDataDirectoryAdmission = { readonly directory: DirectoryIdentity } | { readonly failure: Readonly<Error> };

function storePaths(root: string): StorePaths {
	return {
		artefacts: join(root, "artefacts"),
		appData: join(root, "app-data"),
		database: join(root, "database"),
		drafts: join(root, "drafts"),
		reviews: join(root, "reviews"),
		libraries: join(root, "libraries"),
		operations: join(root, "operations"),
		references: join(root, "references"),
		activeUses: join(root, "active-uses"),
		tombstones: join(root, "tombstones"),
		exports: join(root, "exports"),
		caches: join(root, "caches"),
		temporary: join(root, "temporary"),
		trash: join(root, "trash"),
		locks: join(root, "locks"),
		leases: join(root, "leases"),
	};
}

function absolutePath(value: unknown): string {
	if (typeof value !== "string" || !value || !value.isWellFormed() || value.includes("\0") || !isAbsolute(value)) {
		throw new InvalidStorePathError();
	}
	return resolve(value);
}

function checkedDirectoryIdentity(
	path: string,
	info: Pick<BigIntStats, "dev" | "ino" | "mode" | "isDirectory" | "isSymbolicLink">,
	expectedDevice: bigint | undefined,
	requirePrivate: boolean,
): DirectoryIdentity {
	if (
		!info.isDirectory() ||
		info.isSymbolicLink() ||
		(expectedDevice !== undefined && info.dev !== expectedDevice) ||
		(requirePrivate && (info.mode & 0o077n) !== 0n)
	) {
		throw new UnsafeStoreEntryError(path);
	}
	return { path, device: info.dev, inode: info.ino, private: requirePrivate };
}

function readManagedMetadata<Info>(path: string, stat: (path: string) => Info): Info {
	try {
		return stat(path);
	} catch (error) {
		throw new StorageIoError(path, errorCause(error));
	}
}

function verifyDirectoryIdentityAtUse(
	admitted: Readonly<DirectoryIdentity>,
	stat: (path: string) => Readonly<Pick<BigIntStats, "dev" | "ino" | "mode" | "isDirectory" | "isSymbolicLink">>,
): void {
	const info = readManagedMetadata(admitted.path, stat);
	const current = checkedDirectoryIdentity(admitted.path, info, admitted.device, admitted.private);
	if (current.inode !== admitted.inode) {
		throw new UnsafeStoreEntryError(admitted.path);
	}
}

async function directoryIdentity(
	path: string,
	io: StoreRootDirectoryIo,
	expectedDevice?: bigint,
	requirePrivate = false,
): Promise<DirectoryIdentity> {
	try {
		return checkedDirectoryIdentity(path, await io.lstat(path), expectedDevice, requirePrivate);
	} catch (error) {
		if (error instanceof UnsafeStoreEntryError) {
			throw error;
		}
		throw new StorageIoError(path, errorCause(error));
	}
}

async function verifyDirectory(admitted: DirectoryIdentity, io: StoreRootDirectoryIo): Promise<void> {
	const current = await directoryIdentity(admitted.path, io, admitted.device, admitted.private);
	if (current.inode !== admitted.inode) {
		throw new UnsafeStoreEntryError(admitted.path);
	}
}

async function verifyDirectories(directories: readonly DirectoryIdentity[], io: StoreRootDirectoryIo): Promise<void> {
	const results = await Promise.allSettled(directories.map((directory) => verifyDirectory(directory, io)));
	for (const result of results) {
		if (result.status === "rejected") {
			throw errorCause(result.reason);
		}
	}
}

async function privateDirectory(path: string, device: bigint, io: StoreRootDirectoryIo): Promise<DirectoryIdentity> {
	try {
		await io.mkdir(path, { mode: 0o700 });
	} catch (error) {
		if (!hasFileErrorCode(error, "EEXIST")) {
			throw new StorageIoError(path, errorCause(error));
		}
	}
	return directoryIdentity(path, io, device, true);
}

async function regularEntry(path: string, device: bigint, io: StoreRootDirectoryIo): Promise<void> {
	try {
		const info = await io.lstat(path);
		if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.dev !== device) {
			throw new UnsafeStoreEntryError(path);
		}
	} catch (error) {
		if (hasFileErrorCode(error, "ENOENT")) {
			return;
		}
		if (error instanceof UnsafeStoreEntryError) {
			throw error;
		}
		throw new StorageIoError(path, errorCause(error));
	}
}

async function existingAncestor(path: string, io: StoreRootDirectoryIo): Promise<string> {
	// Inspect independent candidates together; no managed writes precede filesystem admission.
	const { root } = parse(path);
	const components = path.slice(root.length).split("/").filter(Boolean);
	const candidates = [root, ...components.map((_component, index) => join(root, ...components.slice(0, index + 1)))];
	const existing = await Promise.all(
		candidates.map(async (candidate) => {
			try {
				return { status: "found", path: await io.realpath(candidate) };
			} catch (error) {
				if (hasFileErrorCode(error, "ENOENT")) {
					return { status: "missing" };
				}
				throw new StorageIoError(candidate, errorCause(error));
			}
		}),
	);
	const ancestor = existing.findLast((candidate) => candidate.status === "found");
	if (ancestor?.path === undefined) {
		throw new InvalidStorePathError();
	}
	return ancestor.path;
}

async function admitRoot(path: string, probe: FilesystemProbe, io: StoreRootDirectoryIo): Promise<DirectoryIdentity> {
	try {
		const ancestor = await existingAncestor(path, io);
		const admittedAncestor = await directoryIdentity(ancestor, io);
		await admitLocalFilesystem(ancestor, probe);
		await verifyDirectory(admittedAncestor, io);
		await io.mkdir(path, { recursive: true, mode: 0o700 });
		const canonical = await io.realpath(path);
		const admitted = await directoryIdentity(canonical, io, admittedAncestor.device, true);
		await admitLocalFilesystem(canonical, probe);
		await verifyDirectory(admitted, io);
		return admitted;
	} catch (error) {
		if (
			error instanceof StorageIoError ||
			error instanceof UnsupportedFilesystemError ||
			error instanceof UnsafeStoreEntryError ||
			error instanceof InvalidStorePathError
		) {
			throw error;
		}
		throw new StorageIoError(path, errorCause(error));
	}
}

async function readStorageIdentity(
	root: DirectoryIdentity,
	options: StoreRootOptions,
	io: StoreRootDirectoryIo,
): Promise<StorageIdentity | undefined> {
	await regularEntry(join(root.path, "identity.json"), root.device, io);
	const stored = await readAtomicText(root.path, "identity.json", 4096, options, options.identityIo);
	if (stored.status === "found") {
		try {
			const value: unknown = JSON.parse(stored.text);
			return decodeStorageIdentity(value);
		} catch (error) {
			if (error instanceof StorageRecordError) {
				throw error;
			}
			throw new StorageRecordError("storage identity", errorCause(error));
		}
	}
	return undefined;
}

async function directoryNames(path: string, io: StoreRootDirectoryIo): Promise<readonly string[]> {
	try {
		return await io.readdir(path);
	} catch (error) {
		throw new StorageIoError(path, errorCause(error));
	}
}

async function validateNamespace(
	root: DirectoryIdentity,
	paths: StorePaths,
	hasIdentity: boolean,
	io: StoreRootDirectoryIo,
): Promise<void> {
	const names = await directoryNames(root.path, io);
	const { appData, ...sharedPaths } = paths;
	const directories = new Set(Object.values(sharedPaths));
	await Promise.all(
		names.map(async (name) => {
			const path = join(root.path, name);
			if (path === appData && hasIdentity) {
				return;
			}
			if (directories.has(path)) {
				await directoryIdentity(path, io, root.device, true);
				if (!hasIdentity) {
					throw new UnsafeStoreEntryError(path);
				}
				return;
			}
			if (
				name === "identity.json" ||
				name === "bootstrap.lock" ||
				/^\.atomic-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.tmp$/u.test(name)
			) {
				// Atomic staging is not authoritative metadata. Preserve it, never adopt or delete its bytes.
				await regularEntry(path, root.device, io);
				return;
			}
			throw new UnsafeStoreEntryError(path);
		}),
	);
}

async function initialiseDirectories(
	paths: Omit<StorePaths, "appData">,
	device: bigint,
	io: StoreRootDirectoryIo,
): Promise<readonly DirectoryIdentity[]> {
	const results = await Promise.allSettled(
		Object.values({ ...paths }).map((path) => privateDirectory(path, device, io)),
	);
	const directories: DirectoryIdentity[] = [];
	const failures: Error[] = [];
	for (const result of results) {
		if (result.status === "fulfilled") {
			directories.push(result.value);
		} else {
			failures.push(errorCause(result.reason));
		}
	}
	const [failure] = failures;
	if (failures.length === 1 && failure !== undefined) {
		throw failure;
	}
	if (failures.length > 1) {
		throw new AggregateError(failures, "Managed directory initialisation failed");
	}
	return directories;
}

function storeReleaseFailure(primaryFailure: unknown, releaseFailure: unknown, message: string): AggregateError {
	const primary = errorCause(primaryFailure);
	return new AggregateError([primary, errorCause(releaseFailure)], message, { cause: primary });
}

async function initialise(
	root: DirectoryIdentity,
	paths: StorePaths,
	locks: KernelLockProvider,
	options: StoreRootOptions,
	io: StoreRootDirectoryIo,
): Promise<{
	readonly identity: StorageIdentity;
	readonly directories: readonly DirectoryIdentity[];
	readonly appData: AppDataDirectoryAdmission;
}> {
	const bootstrapPath = join(root.path, "bootstrap.lock");
	await regularEntry(bootstrapPath, root.device, io);
	const bootstrap = await locks.acquire(bootstrapPath, options);
	const [result] = await Promise.allSettled([
		Promise.try(() =>
			bootstrap.run(async () => {
				await verifyDirectory(root, io);
				const stored = await readStorageIdentity(root, options, io);
				await validateNamespace(root, paths, stored !== undefined, io);
				const identity = stored ?? decodeStorageIdentity({ schemaVersion: 1, storageId: randomUUID() });
				if (stored === undefined) {
					await replaceAtomicText(root.path, "identity.json", JSON.stringify(identity), options, options.identityIo);
				}
				const { appData: appDataPath, ...sharedPaths } = paths;
				const directories = await initialiseDirectories(sharedPaths, root.device, io);
				// Pin admission (including a failure) for this lifetime without making it shared store validity.
				const appData = await privateDirectory(appDataPath, root.device, io).then(
					(directory) => ({ directory }),
					(error: unknown) => ({ failure: errorCause(error) }),
				);
				await verifyDirectory(root, io);
				return { identity, directories, appData };
			}, options.signal),
		),
	]);
	try {
		await bootstrap.close();
	} catch (error) {
		if (result.status === "rejected") {
			throw storeReleaseFailure(result.reason, error, "Store bootstrap and lock release failed");
		}
		throw error;
	}
	if (result.status === "rejected") {
		throw errorCause(result.reason);
	}
	return result.value;
}

/**
 * Operator paths are absolute; configured aliases are canonicalised, managed children are not.
 * Bootstrap precedes runtime admission. run() admits/drains lifetime work, not mutual exclusion:
 * callers stabilise artefact descendants and acquire mutation locks inside that callback.
 */
export class StoreRoot {
	readonly path: string;
	readonly paths: StorePaths;
	readonly locks: KernelLockProvider;
	readonly modelLimits: StorageModelLimits;
	readonly #identity: StorageIdentity;
	readonly #lease: RuntimeLease;
	readonly #directories: readonly DirectoryIdentity[];
	readonly #appData: AppDataDirectoryAdmission;
	readonly #directoryIo: StoreRootDirectoryIo;
	readonly #openPublications: typeof PublicationConnection.open;
	readonly #resources = makeUnsafe();
	readonly #active = new Set<Promise<unknown>>();
	#publications: Promise<PublicationConnection> | undefined;
	#closing: Promise<void> | undefined;

	private constructor(
		root: DirectoryIdentity,
		identity: StorageIdentity,
		paths: StorePaths,
		locks: KernelLockProvider,
		lease: RuntimeLease,
		directories: readonly DirectoryIdentity[],
		appData: AppDataDirectoryAdmission,
		modelLimits: StorageModelLimits,
		directoryIo: StoreRootDirectoryIo,
		openPublications: typeof PublicationConnection.open,
	) {
		this.modelLimits = Object.freeze(modelLimits);
		this.path = root.path;
		this.paths = Object.freeze(paths);
		this.locks = locks;
		this.#identity = identity;
		this.#lease = lease;
		this.#directories = [root, ...directories];
		this.#appData = appData;
		this.#directoryIo = directoryIo;
		this.#openPublications = openPublications;
	}

	static async open(path: unknown, options: StoreRootOptions = {}): Promise<StoreRoot> {
		const modelLimits = parseStorageModelLimits(options.modelLimits ?? DEFAULT_STORAGE_MODEL_LIMITS);
		const absolute = absolutePath(path);
		const probe = options.probe ?? probeFilesystem;
		const locks = options.locks ?? new KernelLocks(probe);
		const directoryIo = options.directoryIo ?? nodeStoreRootDirectoryIo;
		const root = await admitRoot(absolute, probe, directoryIo);
		const paths = storePaths(root.path);
		await validateNamespace(root, paths, true, directoryIo);
		const { identity, directories, appData } = await initialise(root, paths, locks, options, directoryIo);
		await verifyDirectories([root, ...directories], directoryIo);
		const lease = await RuntimeLease.open(paths.leases, locks, options);
		try {
			await verifyDirectories([root, ...directories], directoryIo);
			return new StoreRoot(
				root,
				identity,
				paths,
				locks,
				lease,
				directories,
				appData,
				modelLimits,
				directoryIo,
				options.openPublications ?? ((...args) => PublicationConnection.open(...args)),
			);
		} catch (error) {
			try {
				await lease.close();
			} catch (releaseError) {
				throw storeReleaseFailure(error, releaseError, "Store validation and runtime lease release failed");
			}
			throw error;
		}
	}

	get fileLimits(): FileInputLimits {
		return { files: this.modelLimits.files, versionBytes: this.modelLimits.versionBytes };
	}

	get identity(): StorageIdentity {
		return { ...this.#identity };
	}

	get leaseId(): string {
		return this.#lease.id;
	}

	get leaseFileIdentity(): RuntimeLeaseFileIdentity {
		return this.#lease.ownedFileIdentity();
	}

	/** At a synchronous use boundary, verify against the held descriptor and the original fixed directories. */
	verifyHeldManagedLock(path: string, lock: KernelLock, stat = nodeAtomicMetadataIo.lstat): void {
		const [root] = this.#directories;
		const locks = this.#directories.find((entry) => entry.path === this.paths.locks);
		if (!root || !locks || dirname(path) !== locks.path) {
			throw new UnsafeStoreEntryError(path);
		}
		const owned = lock.ownedFileIdentity?.();
		if (!owned) {
			throw new ManagedLockEvidenceUnavailableError(path);
		}
		const statIdentity = (entry: string) => stat(entry, { bigint: true });
		verifyDirectoryIdentityAtUse(root, statIdentity);
		verifyDirectoryIdentityAtUse(locks, statIdentity);
		const info = readManagedMetadata(path, statIdentity);
		if (
			!info.isFile() ||
			info.isSymbolicLink() ||
			info.nlink !== 1n ||
			(info.mode & 0o077n) !== 0n ||
			info.dev !== locks.device ||
			!sameRuntimeLeaseFile(owned, { device: String(info.dev), inode: String(info.ino) })
		) {
			throw new UnsafeStoreEntryError(path);
		}
	}

	verifyReviewDirectoryAtUse(stat: Parameters<typeof verifyDirectoryIdentityAtUse>[1]): void {
		const [root] = this.#directories;
		const reviews = this.#directories.find((entry) => entry.path === this.paths.reviews);
		if (!root || !reviews) {
			throw new UnsafeStoreEntryError(this.paths.reviews);
		}
		verifyDirectoryIdentityAtUse(root, stat);
		verifyDirectoryIdentityAtUse(reviews, stat);
	}

	managedDirectory(name: keyof StorePaths, io?: ManagedDirectoryIo): ManagedDirectory {
		const [root] = this.#directories;
		const path = this.paths[name];
		if (name === "appData" && "failure" in this.#appData) {
			throw errorCause(this.#appData.failure);
		}
		const admitted =
			name === "appData" && "directory" in this.#appData
				? this.#appData.directory
				: this.#directories.find((entry) => entry.path === path);
		if (!root || !admitted) {
			throw new UnsafeStoreEntryError(path);
		}
		return ManagedDirectory.fromStoreAdmission(root, admitted, io);
	}

	track<Value>(
		scope: LockScope,
		operation: (scope: LockScope) => Promise<Value>,
		recover?: PostDrainRecovery<NoInfer<Value>>,
	): Promise<Value> {
		return this.#lease.track(scope, operation, recover);
	}

	publications(scope: LockScope): ReturnType<typeof PublicationConnection.scoped> {
		return PublicationConnection.scoped(
			scope.signal,
			this.fileLimits,
			(operation) => this.track(scope, operation),
			() => {
				this.#publications ??= this.#acquirePublications();
				return this.#publications;
			},
		);
	}

	async #acquirePublications(): Promise<PublicationConnection> {
		const resource = acquireRelease(
			tryPromise({
				try: () =>
					this.#openPublications(this.managedDirectory("database"), this.identity, this.modelLimits, this.locks),
				catch: errorCause,
			}),
			(database) => promise(() => database.close()),
		);
		try {
			return await runPromise(provide(resource, this.#resources));
		} catch (error) {
			this.#publications = undefined;
			throw error;
		}
	}

	async run<Value>(operation: (scope: LockScope) => Promise<Value>, signal?: Readonly<AbortSignal>): Promise<Value> {
		if (this.#closing) {
			throw new LeaseClosedError();
		}
		const work = this.#lease.run(async (scope) => {
			await verifyDirectories(this.#directories, this.#directoryIo);
			return operation(scope);
		}, signal);
		this.#active.add(work);
		try {
			return await work;
		} finally {
			this.#active.delete(work);
		}
	}

	close(): Promise<void> {
		this.#closing ??= this.#drain();
		return this.#closing;
	}

	async #drain(): Promise<void> {
		await Promise.allSettled(this.#active);
		const [resources] = await Promise.allSettled([runPromise(close(this.#resources, unit))]);
		try {
			await this.#lease.close();
		} catch (error) {
			if (resources.status === "rejected") {
				throw storeReleaseFailure(resources.reason, error, "Publication database and runtime lease release failed");
			}
			throw error;
		}
		if (resources.status === "rejected") {
			throw errorCause(resources.reason);
		}
	}

	artefactPaths(value: unknown): ArtefactPaths {
		const parsed = parseIdentifier("artefact", value);
		if (!parsed.ok) {
			throw new StorageRecordError("artefact path", new InputValidationError("Invalid artefact identifier"));
		}
		const directory = join(this.paths.artefacts, parsed.value);
		return {
			directory,
			manifest: join(directory, "manifest.json"),
			versions: join(directory, "versions"),
			allocations: join(directory, "allocations"),
			lock: join(this.paths.locks, `artefact-${parsed.value}.lock`),
		};
	}

	versionPath(value: unknown): string {
		const parsed = parseVersionRef(value);
		if (!parsed.ok) {
			throw new StorageRecordError("version path", new InputValidationError("Invalid version reference"));
		}
		return join(this.artefactPaths(parsed.value.artefactId).versions, String(parsed.value.version));
	}

	allocationPath(value: unknown): string {
		const parsed = parseVersionRef(value);
		if (!parsed.ok) {
			throw new StorageRecordError("allocation path", new InputValidationError("Invalid version reference"));
		}
		return join(this.artefactPaths(parsed.value.artefactId).allocations, `${parsed.value.version}.json`);
	}

	operationPaths(value: unknown): OperationPaths {
		const key = parseOperationKey(value);
		if (key.storageId !== this.#identity.storageId) {
			throw new StorageRecordError("operation path", new InputValidationError("Operation belongs to another store"));
		}
		const digest = operationKeyDigest(key);
		return {
			record: join(this.paths.operations, `${digest}.json`),
			capture: join(this.paths.operations, `${digest}.capture`),
			lock: join(this.paths.locks, `operation-${digest}.lock`),
		};
	}
}
