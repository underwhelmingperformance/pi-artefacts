import { basename } from "node:path";

import { parseIdentifier } from "../api/identifiers.ts";
import type { ArtefactId } from "../api/types.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import {
	decodeAllocationClaim,
	decodeArtefactManifest,
	operationKeyDigest,
	parseOperationKey,
} from "../domain/storage-model.ts";
import type { AllocationClaim, ArtefactManifest, OperationKey } from "../domain/storage-model.ts";
import { nodeAtomicFileIo } from "./atomic-file-io.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { readAtomicText, replaceAtomicText } from "./atomic-file.ts";
import { errorCause } from "./errors.ts";
import type { LockOptions, LockScope } from "./kernel-lock.ts";
import { ManagedDirectory, ManagedEntryLimitError } from "./managed-descendants.ts";
import type { ArtefactPaths, StoreRoot } from "./store-root.ts";

// Permanent claims are not published versions. Reaching this inspection budget fails closed, never prunes claims.
export const VERSION_ALLOCATION_LIMITS = Object.freeze({ entries: 4096, claimBytes: 8192, manifestBytes: 16_777_216 });

export class VersionAllocationExhaustedError extends Error {
	override readonly name = "VersionAllocationExhaustedError";
	constructor() {
		super("No safe version number remains for this artefact");
	}
}

async function drainAll<Value>(pending: readonly Promise<Value>[]): Promise<readonly Value[]> {
	const results = await Promise.allSettled(pending);
	return results.map((result) => {
		if (result.status === "rejected") {
			throw errorCause(result.reason);
		}
		return result.value;
	});
}

function invalid(record: string): never {
	throw new StorageRecordError(record, new InputValidationError("Conflicting or invalid allocation namespace"));
}

function versionNumber(name: string): number {
	if (!/^[1-9]\d{0,15}$/u.test(name)) {
		return invalid("version number");
	}
	const value = Number(name);
	if (!Number.isSafeInteger(value) || String(value) !== name) {
		return invalid("version number");
	}
	return value;
}

function atomicStaging(name: string): boolean {
	return /^\.atomic-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.tmp$/u.test(name);
}

async function requireFile(directory: ManagedDirectory, name: string): Promise<() => Promise<void>> {
	const verify = await directory.file(name);
	if (!verify) {
		throw new UnsafeStoreEntryError(directory.path);
	}
	return verify;
}

async function readRecord(
	directory: ManagedDirectory,
	name: string,
	maximum: number,
	scope: LockScope,
	io: AtomicFileIo,
): Promise<unknown> {
	const verify = await requireFile(directory, name);
	const read = await readAtomicText(directory.path, name, maximum, scope.signal ? { signal: scope.signal } : {}, io);
	await verify();
	if (read.status !== "found") {
		return invalid(name);
	}
	try {
		const value: unknown = JSON.parse(read.text);
		return value;
	} catch (error) {
		throw new StorageRecordError(name, errorCause(error));
	}
}

interface Namespace {
	readonly directory: ManagedDirectory;
	readonly versions: ManagedDirectory;
	readonly allocations: ManagedDirectory;
	readonly manifest: ArtefactManifest | undefined;
}

async function admitNamespace(root: StoreRoot, id: ArtefactId, scope: LockScope, io: AtomicFileIo): Promise<Namespace> {
	const paths = root.artefactPaths(id);
	const ancestor = await ManagedDirectory.admit(root.path);
	const artefacts = await ancestor.child(basename(root.paths.artefacts));
	const directory = await artefacts.child(basename(paths.directory), true);
	const names = await directory.names(VERSION_ALLOCATION_LIMITS.entries);
	await drainAll(
		names.map(async (name) => {
			if (name === "allocations" || name === "versions") {
				return;
			}
			if (name === "manifest.json" || atomicStaging(name)) {
				await requireFile(directory, name);
				return;
			}
			throw new UnsafeStoreEntryError(paths.directory);
		}),
	);
	const missing = ["versions", "allocations"].filter((name) => !names.includes(name)).length;
	if (names.length + missing > VERSION_ALLOCATION_LIMITS.entries) {
		throw new ManagedEntryLimitError(paths.directory);
	}
	const [versions, allocations] = await drainAll([
		directory.child(basename(paths.versions), true),
		directory.child(basename(paths.allocations), true),
	]);
	if (!versions || !allocations) {
		throw new UnsafeStoreEntryError(paths.directory);
	}
	const manifest = names.includes("manifest.json")
		? decodeArtefactManifest(
				await readRecord(directory, "manifest.json", VERSION_ALLOCATION_LIMITS.manifestBytes, scope, io),
				root.identity.storageId,
				id,
				root.modelLimits,
			)
		: undefined;
	return { directory, versions, allocations, manifest };
}

interface AllocationClaimReadOptions {
	readonly publications?: ArtefactManifest["publications"];
	readonly io?: AtomicFileIo;
	readonly chargeEntry?: () => void;
}

/** Caller excludes new allocations: allocation holds the artefact lock; canonical inventory holds the operations fence. */
export async function readAllocationClaims(
	root: StoreRoot,
	id: ArtefactId,
	allocations: ManagedDirectory,
	scope: LockScope,
	{ publications = [], io = nodeAtomicFileIo, chargeEntry }: AllocationClaimReadOptions = {},
): Promise<ReadonlyMap<number, AllocationClaim>> {
	const claims = new Map<number, AllocationClaim>();
	await allocations.inspectEntries(VERSION_ALLOCATION_LIMITS.entries, async (name) => {
		chargeEntry?.();
		if (atomicStaging(name)) {
			await requireFile(allocations, name);
			return;
		}
		if (!name.endsWith(".json")) {
			invalid("allocation entry");
		}
		const ref = { artefactId: id, version: versionNumber(name.slice(0, -5)) };
		claims.set(
			ref.version,
			decodeAllocationClaim(
				await readRecord(allocations, name, VERSION_ALLOCATION_LIMITS.claimBytes, scope, io),
				root.identity.storageId,
				ref,
			),
		);
	});
	checkEvidence(claims, publications);
	return claims;
}

function checkEvidence(
	claims: ReadonlyMap<number, AllocationClaim>,
	publications: ArtefactManifest["publications"],
): void {
	const operations = new Map<string, number>();
	const versions = new Map<number, string>();
	for (const entry of [...claims.values(), ...publications]) {
		const digest = operationKeyDigest(entry.operation);
		if (
			(operations.has(digest) && operations.get(digest) !== entry.ref.version) ||
			(versions.has(entry.ref.version) && versions.get(entry.ref.version) !== digest)
		) {
			invalid("allocation evidence");
		}
		operations.set(digest, entry.ref.version);
		versions.set(entry.ref.version, digest);
	}
}

async function selectClaim(
	root: StoreRoot,
	id: ArtefactId,
	operation: OperationKey,
	namespace: Namespace,
	scope: LockScope,
	io: AtomicFileIo,
): Promise<{ readonly claim: AllocationClaim; readonly owned: boolean }> {
	const claims = await readAllocationClaims(root, id, namespace.allocations, scope, {
		publications: namespace.manifest?.publications ?? [],
		io,
	});
	const numbers = new Set([
		...claims.keys(),
		...(namespace.manifest?.versions ?? []).map((entry) => entry.ref.version),
	]);
	const versionNames = await namespace.versions.names(VERSION_ALLOCATION_LIMITS.entries);
	await drainAll(
		versionNames.map(async (name) => {
			if (!numbers.has(versionNumber(name))) {
				invalid("unclaimed version directory");
			}
			await namespace.versions.child(name);
		}),
	);
	const digest = operationKeyDigest(operation);
	const existing = claims.values().find((claim) => operationKeyDigest(claim.operation) === digest);
	if (existing) {
		return { claim: existing, owned: true };
	}
	const published = namespace.manifest?.publications.find((entry) => operationKeyDigest(entry.operation) === digest);
	const maximum = Math.max(0, ...numbers);
	if (!published && maximum === Number.MAX_SAFE_INTEGER) {
		throw new VersionAllocationExhaustedError();
	}
	const names = await namespace.allocations.names(VERSION_ALLOCATION_LIMITS.entries);
	if (names.length === VERSION_ALLOCATION_LIMITS.entries) {
		throw new ManagedEntryLimitError(namespace.allocations.path);
	}
	const ref = { artefactId: id, version: published?.ref.version ?? maximum + 1 };
	return {
		claim: decodeAllocationClaim({ schemaVersion: 1, ref, operation }, root.identity.storageId, ref),
		owned: false,
	};
}

/**
 * Caller supplies this store's active StoreRoot.run scope after acquiring any required operation, global fence
 * and binding locks, in that order, and retains them through settlement. Never call with this artefact's lock
 * already acquired.
 * This layer acquires only the artefact lock, registers the entire operation with the existing admission,
 * and does not re-enter lifetime admission.
 * run() retains that lock and descendant admission through the callback and its tracked I/O; install/publication
 * code belongs inside that callback, after the permanent checked claim has been atomically installed.
 */
export class VersionAllocations {
	readonly #root: StoreRoot;
	readonly #io: AtomicFileIo;

	constructor(root: StoreRoot, io: AtomicFileIo = nodeAtomicFileIo) {
		this.#root = root;
		this.#io = io;
	}

	allocate(
		value: unknown,
		operation: unknown,
		admission: LockScope,
		options: LockOptions = {},
	): Promise<AllocationClaim> {
		return this.run(value, operation, admission, (claim) => Promise.resolve(claim), options);
	}

	run<Value>(
		value: unknown,
		operation: unknown,
		admission: LockScope,
		useAllocation: (claim: AllocationClaim, paths: ArtefactPaths, scope: LockScope) => Promise<Value>,
		options: LockOptions = {},
	): Promise<Value> {
		return this.#run(value, operation, admission, useAllocation, options);
	}

	prepareReservation<Value>(
		value: ArtefactId,
		operation: OperationKey,
		admission: LockScope,
		prepare: (claim: AllocationClaim) => Value,
	): Promise<Value> {
		return this.#run(value, operation, admission, prepare, { prepareBeforeClaim: true });
	}

	#run<Value>(
		value: unknown,
		operation: unknown,
		admission: LockScope,
		useAllocation: (claim: AllocationClaim, paths: ArtefactPaths, scope: LockScope) => Value | Promise<Value>,
		options: LockOptions & { readonly prepareBeforeClaim?: true },
	): Promise<Value> {
		return admission.track(async () => {
			const parsed = parseIdentifier("artefact", value);
			if (!parsed.ok) {
				return invalid("artefact allocation");
			}
			const key = parseOperationKey(operation);
			this.#root.operationPaths(key);
			const paths = this.#root.artefactPaths(parsed.value);
			const signal =
				options.signal && admission.signal
					? AbortSignal.any([options.signal, admission.signal])
					: (options.signal ?? admission.signal);
			const ancestor = await ManagedDirectory.admit(this.#root.path);
			const lockDirectory = await ancestor.child(basename(this.#root.paths.locks));
			const priorLock = await lockDirectory.file(basename(paths.lock));
			const lock = await this.#root.locks.acquire(paths.lock, signal ? { ...options, signal } : options);
			const [allocationResult] = await Promise.allSettled([
				(async () => {
					await priorLock?.();
					const result = await lock.run(async (scope) => {
						const verifyLock = await requireFile(lockDirectory, basename(paths.lock));
						const namespace = await admitNamespace(this.#root, parsed.value, scope, this.#io);
						const { claim, owned } = await selectClaim(this.#root, parsed.value, key, namespace, scope, this.#io);
						const prepared = options.prepareBeforeClaim
							? { value: await useAllocation(claim, paths, scope) }
							: undefined;
						if (!owned) {
							await namespace.allocations.verify();
							await replaceAtomicText(
								namespace.allocations.path,
								basename(this.#root.allocationPath(claim.ref)),
								JSON.stringify(claim),
								scope.signal ? { signal: scope.signal } : {},
								this.#io,
							);
							await namespace.allocations.verify();
						}
						const callbackValue = prepared === undefined ? await useAllocation(claim, paths, scope) : prepared.value;
						return { callbackValue, namespace, verifyLock };
					}, signal);
					await drainAll([
						result.verifyLock(),
						result.namespace.directory.verify(),
						result.namespace.allocations.verify(),
						result.namespace.versions.verify(),
					]);
					return result.callbackValue;
				})(),
			]);
			const [released] = await Promise.allSettled([Promise.try(() => lock.close())]);
			if (released.status === "rejected") {
				if (allocationResult.status === "rejected") {
					const primary = errorCause(allocationResult.reason);
					throw new AggregateError(
						[primary, errorCause(released.reason)],
						"Version allocation and lock release failed",
						{ cause: primary },
					);
				}
				throw errorCause(released.reason);
			}
			if (allocationResult.status === "rejected") {
				throw errorCause(allocationResult.reason);
			}
			return allocationResult.value;
		});
	}
}
