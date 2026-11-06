import { Buffer } from "node:buffer";
import { join } from "node:path";

import type { VersionRef } from "../api/types.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { parseLibraryBundleId } from "../domain/library-bundle.ts";
import {
	decodeReferenceSnapshot,
	decodeVersionTombstones,
	DEFAULT_RETAINED_REFERENCE_LIMITS,
	parseReferenceLimits,
	parseReferenceOwner,
	ReferenceConflictError,
	ReferenceLimitError,
	referenceRef,
	referenceText,
	sameReference,
} from "../domain/retained-reference.ts";
import type {
	DurableReference,
	ReferenceSnapshot,
	RetainedReferenceLimits,
	VersionTombstones,
} from "../domain/retained-reference.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { parseOperationKey } from "../domain/storage-model.ts";
import { nodeAtomicFileIo } from "./atomic-file-io.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { replaceAtomicText } from "./atomic-file.ts";
import { CheckedJsonRecordReader } from "./checked-json-record.ts";
import { errorCause, LeaseClosedError } from "./errors.ts";
import type { LockOptions, LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import {
	checkedPublishedReference,
	checkPermanentReferenceClaim,
	checkUnlistedReferenceMetadata,
	readPermanentReferenceClaim,
	readReferenceManifest,
} from "./retained-reference-metadata.ts";
import type { StoreRoot } from "./store-root.ts";

export { ReferenceConflictError, ReferenceLimitError } from "../domain/retained-reference.ts";
export type { DurableReference, ReferenceOwner, RetainedReferenceLimits } from "../domain/retained-reference.ts";

export class ReferenceProtectionError extends Error {
	override readonly name = "ReferenceProtectionError";
	readonly kind: "retained" | "published" | "tombstoned";
	readonly ref: VersionRef;
	constructor(kind: ReferenceProtectionError["kind"], ref: VersionRef) {
		super("Version retention and tombstone evidence exclude this action");
		this.kind = kind;
		this.ref = { ...ref };
	}
}

export interface ReferenceReceipt {
	readonly revision: number;
	readonly record: DurableReference;
}

export interface RetainedReferenceInspection extends ReferenceSnapshot {
	readonly tombstones: { readonly revision: number; readonly refs: readonly VersionRef[] };
	readonly historyCoverage: "unknown";
}

export interface ReferenceFence {
	readonly retainPublished: (input: unknown) => Promise<ReferenceReceipt>;
	readonly retainPendingPublication: (input: unknown) => Promise<ReferenceReceipt>;
	readonly inspect: () => Promise<RetainedReferenceInspection>;
	readonly tombstoneUnretained: (ref: unknown) => Promise<{ readonly revision: number; readonly ref: VersionRef }>;
}

function referenceFailure(primaryFailure: unknown, secondaryFailure: unknown, message: string): AggregateError {
	const primary = errorCause(primaryFailure);
	return new AggregateError([primary, errorCause(secondaryFailure)], message, { cause: primary });
}

async function verifyAfter<Value>(pending: Promise<Value>, verify: () => Promise<void>): Promise<Value> {
	const [result] = await Promise.allSettled([pending]);
	try {
		await verify();
	} catch (error) {
		if (result.status === "rejected") {
			throw referenceFailure(result.reason, error, "Reference work and identity verification failed");
		}
		throw errorCause(error);
	}
	if (result.status === "rejected") {
		throw errorCause(result.reason);
	}
	return result.value;
}

interface LedgerState {
	readonly references: ReferenceSnapshot;
	readonly tombstones: VersionTombstones;
	readonly referenceDirectory: ManagedDirectory;
	readonly tombstoneDirectory: ManagedDirectory;
}

function atomicLeftover(name: string): boolean {
	return /^\.atomic-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.tmp$/u.test(name);
}

/**
 * Acquire operation, reference fence, binding and artefact locks in that order, omitting unused locks. Supply the existing
 * store admission; never reacquire this fence or an already-owned artefact lock. Methods are sequential within
 * a callback (concurrent method calls reject), and cannot be started after the callback returns. Registered
 * methods and scope.track work drain before native release. Metadata admission is not full content verification.
 * Permanent version tombstones only; no deletion, library tombstones, history reconciliation or active-use pins.
 */
export class RetainedReferences {
	readonly #root: StoreRoot;
	readonly #limits: RetainedReferenceLimits;
	readonly #io: AtomicFileIo;
	readonly #reader: CheckedJsonRecordReader;

	constructor(
		root: StoreRoot,
		limits: unknown = DEFAULT_RETAINED_REFERENCE_LIMITS,
		io: AtomicFileIo = nodeAtomicFileIo,
	) {
		this.#root = root;
		this.#limits = parseReferenceLimits(limits);
		this.#io = io;
		this.#reader = new CheckedJsonRecordReader({
			maximumBytes: this.#limits.snapshotBytes,
			failure: (_kind, path, cause) =>
				new StorageRecordError(path, cause ?? new InputValidationError("Missing or oversized ledger snapshot")),
		});
	}

	run<Value>(
		admission: LockScope,
		use: (fence: ReferenceFence, scope: LockScope) => Promise<Value>,
		options: LockOptions = {},
	): Promise<Value> {
		return admission.track(async () => {
			const signal =
				options.signal && admission.signal
					? AbortSignal.any([options.signal, admission.signal])
					: (options.signal ?? admission.signal);
			const root = await ManagedDirectory.admit(this.#root.path);
			const locks = await root.child("locks");
			const prior = await locks.file("references.lock");
			const lock = await this.#root.locks.acquire(
				join(locks.path, "references.lock"),
				signal ? { ...options, signal } : options,
			);
			const [result] = await Promise.allSettled([
				Promise.try(async () => {
					await prior?.();
					const verifyLock = await locks.file("references.lock");
					if (!verifyLock) {
						throw new UnsafeStoreEntryError(locks.path);
					}
					return verifyAfter(
						lock.run(async (scope) => {
							let open = true;
							let busy = false;
							const invoke = <Result>(operation: () => Promise<Result>): Promise<Result> => {
								if (!open) {
									return Promise.reject(new LeaseClosedError());
								}
								return scope.track(async () => {
									if (busy) {
										throw new InputValidationError("Reference fence methods must be awaited sequentially");
									}
									busy = true;
									try {
										return await operation();
									} finally {
										busy = false;
									}
								});
							};
							const fence: ReferenceFence = Object.freeze({
								retainPublished: (input: unknown) => invoke(() => this.#retainPublished(input, scope)),
								retainPendingPublication: (input: unknown) => invoke(() => this.#retainPending(input, scope)),
								inspect: () => invoke(() => this.#inspect(scope)),
								tombstoneUnretained: (ref: unknown) => invoke(() => this.#tombstone(ref, scope)),
							});
							try {
								return await use(fence, scope);
							} finally {
								open = false;
							}
						}, signal),
						verifyLock,
					);
				}),
			]);
			try {
				await lock.close();
			} catch (error) {
				if (result.status === "rejected") {
					throw referenceFailure(result.reason, error, "Reference fence and release failed");
				}
				throw errorCause(error);
			}
			if (result.status === "rejected") {
				throw errorCause(result.reason);
			}
			return result.value;
		});
	}

	async #namespace(directory: ManagedDirectory): Promise<readonly string[]> {
		const names = await directory.names(this.#limits.namespaceEntries);
		const results = await Promise.allSettled(
			names.map(async (name) => {
				if ((name !== "ledger.json" && !atomicLeftover(name)) || !(await directory.file(name))) {
					throw new UnsafeStoreEntryError(directory.path);
				}
			}),
		);
		const failures = results.flatMap((result) => (result.status === "rejected" ? [errorCause(result.reason)] : []));
		if (failures.length > 1) {
			throw new AggregateError(failures, "Reference namespace inspection failed", { cause: failures[0] });
		}
		if (failures[0]) {
			throw failures[0];
		}
		if (names.length > 0 && !names.includes("ledger.json")) {
			throw new StorageRecordError(directory.path, new InputValidationError("Partial ledger namespace"));
		}
		return names;
	}

	async #read(scope: LockScope): Promise<LedgerState> {
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		const referenceDirectory = await ancestor.child("references");
		const tombstoneDirectory = await ancestor.child("tombstones");
		const read = async (directory: ManagedDirectory, field: "records" | "refs"): Promise<unknown> => {
			const names = await this.#namespace(directory);
			if (!names.includes("ledger.json")) {
				return { schemaVersion: 1, storageId: this.#root.identity.storageId, revision: 0, [field]: [] };
			}
			const record = await this.#reader.read(directory, "ledger.json", scope);
			await record.verify();
			return record.value;
		};
		const references = decodeReferenceSnapshot(
			await read(referenceDirectory, "records"),
			this.#root.identity.storageId,
			this.#limits.records,
		);
		const tombstones = decodeVersionTombstones(
			await read(tombstoneDirectory, "refs"),
			this.#root.identity.storageId,
			this.#limits.records,
		);
		if (references.records.some((record) => tombstones.refs.some((ref) => sameReference(ref, record.target.ref)))) {
			throw new StorageRecordError(
				"retained references",
				new InputValidationError("Retention and tombstone snapshots disagree"),
			);
		}
		return { references, tombstones, referenceDirectory, tombstoneDirectory };
	}

	async #write(
		directory: ManagedDirectory,
		snapshot: ReferenceSnapshot | VersionTombstones,
		scope: LockScope,
	): Promise<void> {
		const text = JSON.stringify(snapshot);
		if (Buffer.byteLength(text, "utf8") > this.#limits.snapshotBytes) {
			throw new ReferenceLimitError("snapshotBytes", this.#limits.snapshotBytes);
		}
		const names = await this.#namespace(directory);
		// Atomic replacement creates one sibling file, including when replacing an existing snapshot.
		if (names.length + 1 > this.#limits.namespaceEntries) {
			throw new ReferenceLimitError("namespaceEntries", this.#limits.namespaceEntries);
		}
		await directory.verify();
		await replaceAtomicText(
			directory.path,
			"ledger.json",
			text,
			scope.signal ? { signal: scope.signal } : {},
			this.#io,
		);
		// Rename commits the mutation. Do not check cancellation after it.
		await directory.verify();
	}

	#next(revision: number, count: number): number {
		if (revision === Number.MAX_SAFE_INTEGER) {
			throw new ReferenceLimitError("revision", Number.MAX_SAFE_INTEGER);
		}
		if (count >= this.#limits.records) {
			throw new ReferenceLimitError("records", this.#limits.records);
		}
		return revision + 1;
	}

	#checkTombstone(state: LedgerState, ref: VersionRef): void {
		if (state.tombstones.refs.some((entry) => sameReference(entry, ref))) {
			throw new ReferenceProtectionError("tombstoned", ref);
		}
	}

	async #add(state: LedgerState, value: DurableReference, scope: LockScope): Promise<ReferenceReceipt> {
		const [record] = decodeReferenceSnapshot(
			{ schemaVersion: 1, storageId: this.#root.identity.storageId, revision: 0, records: [value] },
			this.#root.identity.storageId,
			this.#limits.records,
		).records;
		if (!record) {
			throw new InputValidationError("Missing retained reference");
		}
		const existing = state.references.records.find((entry) => entry.id === record.id);
		if (existing) {
			if (JSON.stringify(existing) !== JSON.stringify(record)) {
				throw new ReferenceConflictError(record.id);
			}
			return { revision: state.references.revision, record: existing };
		}
		const revision = this.#next(state.references.revision, state.references.records.length);
		const replacement = { ...state.references, revision, records: [...state.references.records, record] };
		await this.#write(state.referenceDirectory, replacement, scope);
		return { revision, record };
	}

	async #retainPublished(input: unknown, scope: LockScope): Promise<ReferenceReceipt> {
		const request = validateInput(() => {
			const fields = fixedDataFields(input, [["id", "owner", "ref"]]);
			return {
				id: referenceText(fields.get("id")),
				owner: parseReferenceOwner(fields.get("owner"), this.#root.identity.storageId),
				ref: referenceRef(fields.get("ref")),
			};
		});
		const state = await this.#read(scope);
		this.#checkTombstone(state, request.ref);
		const version = await checkedPublishedReference(this.#root, request.ref, scope);
		return this.#add(
			state,
			{
				id: request.id,
				owner: request.owner,
				target: { kind: "published", ref: request.ref, libraryBundleId: version.libraryBundleId },
			},
			scope,
		);
	}

	async #retainPending(input: unknown, scope: LockScope): Promise<ReferenceReceipt> {
		const request = validateInput(() => {
			const fields = fixedDataFields(input, [["id", "operation", "ref", "inventoryDigest", "libraryBundleId"]]);
			return {
				id: referenceText(fields.get("id")),
				operation: parseOperationKey(fields.get("operation")),
				ref: referenceRef(fields.get("ref")),
				inventoryDigest: parseLibraryBundleId(fields.get("inventoryDigest")),
				libraryBundleId: parseLibraryBundleId(fields.get("libraryBundleId")),
			};
		});
		this.#root.operationPaths(request.operation);
		const state = await this.#read(scope);
		this.#checkTombstone(state, request.ref);
		await checkPermanentReferenceClaim(
			this.#root,
			{ schemaVersion: 1, ref: request.ref, operation: request.operation },
			scope,
		);
		return this.#add(
			state,
			{
				id: request.id,
				owner: { kind: "operation", operation: request.operation },
				target: {
					kind: "pending-publication",
					ref: request.ref,
					inventoryDigest: request.inventoryDigest,
					libraryBundleId: request.libraryBundleId,
				},
			},
			scope,
		);
	}

	async #inspect(scope: LockScope): Promise<RetainedReferenceInspection> {
		const { references, tombstones } = await this.#read(scope);
		return {
			...references,
			tombstones: { revision: tombstones.revision, refs: tombstones.refs },
			historyCoverage: "unknown",
		};
	}

	async #tombstone(input: unknown, scope: LockScope): Promise<{ readonly revision: number; readonly ref: VersionRef }> {
		const ref = validateInput(() => referenceRef(input));
		const state = await this.#read(scope);
		if (state.tombstones.refs.some((entry) => sameReference(entry, ref))) {
			return { revision: state.tombstones.revision, ref };
		}
		const claim = await readPermanentReferenceClaim(this.#root, ref, scope);
		const manifest = await readReferenceManifest(this.#root, ref, scope);
		if (manifest?.versions.some((entry) => sameReference(entry.ref, ref)) === true) {
			throw new ReferenceProtectionError("published", ref);
		}
		if (state.references.records.some((entry) => sameReference(entry.target.ref, ref))) {
			throw new ReferenceProtectionError("retained", ref);
		}
		await checkUnlistedReferenceMetadata(this.#root, claim, scope);
		const revision = this.#next(state.tombstones.revision, state.tombstones.refs.length);
		await this.#write(
			state.tombstoneDirectory,
			{ ...state.tombstones, revision, refs: [...state.tombstones.refs, ref] },
			scope,
		);
		return { revision, ref };
	}
}
