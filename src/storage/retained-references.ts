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
import { StorageRecordError } from "../domain/storage-errors.ts";
import { parseOperationKey } from "../domain/storage-model.ts";
import { assertNoActiveUses, DEFAULT_ACTIVE_USE_LIMITS } from "./active-use-records.ts";
import { nodeAtomicFileIo } from "./atomic-file-io.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import type { LockOptions, LockScope } from "./kernel-lock.ts";
import type { ManagedDirectory } from "./managed-descendants.ts";
import { referenceOptions, runReferenceFence, withReferenceMethods } from "./reference-fence.ts";
import { ReferenceProtectionError } from "./reference-protection.ts";
import { ReferenceSnapshotFile } from "./reference-snapshot.ts";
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

export { ReferenceProtectionError } from "./reference-protection.ts";

export interface ReferenceReceipt {
	readonly revision: number;
	readonly record: DurableReference;
}

export interface RetainedReferenceInspection extends ReferenceSnapshot {
	readonly tombstones: { readonly revision: number; readonly refs: readonly VersionRef[] };
	readonly historyCoverage: "unknown";
}

export interface ReferenceFence {
	readonly retainPublished: (input: unknown, requireAuthority?: () => void) => Promise<ReferenceReceipt>;
	readonly retainPendingPublication: (input: unknown) => Promise<ReferenceReceipt>;
	readonly inspect: () => Promise<RetainedReferenceInspection>;
	readonly tombstoneUnretained: (ref: unknown) => Promise<{ readonly revision: number; readonly ref: VersionRef }>;
}

export interface RetainedReferencesOptions {
	readonly activeUseLimits?: RetainedReferenceLimits;
}

interface LedgerState {
	readonly references: ReferenceSnapshot;
	readonly tombstones: VersionTombstones;
	readonly referenceDirectory: ManagedDirectory;
	readonly tombstoneDirectory: ManagedDirectory;
}

/**
 * Acquire operation, reference fence, binding and artefact locks in that order, omitting unused locks. Supply the existing
 * store admission; never reacquire this fence or an already-owned artefact lock. Methods are sequential within
 * a callback (concurrent method calls reject), and cannot be started after the callback returns. Registered
 * methods and scope.track work drain before native release. Metadata admission is not full content verification.
 * Permanent version tombstones only; no deletion, library tombstones or history reconciliation.
 */
export class RetainedReferences {
	readonly #root: StoreRoot;
	readonly #limits: RetainedReferenceLimits;
	readonly #activeUseLimits: RetainedReferenceLimits;
	readonly #snapshot: ReferenceSnapshotFile;

	constructor(
		root: StoreRoot,
		limits: unknown = DEFAULT_RETAINED_REFERENCE_LIMITS,
		io: AtomicFileIo = nodeAtomicFileIo,
		options: RetainedReferencesOptions = {},
	) {
		this.#root = root;
		this.#limits = parseReferenceLimits(limits);
		this.#activeUseLimits = parseReferenceLimits(options.activeUseLimits ?? DEFAULT_ACTIVE_USE_LIMITS);
		this.#snapshot = new ReferenceSnapshotFile("ledger.json", this.#limits, io);
	}

	run<Value>(
		admission: LockScope,
		use: (fence: ReferenceFence, scope: LockScope) => Promise<Value>,
		options: LockOptions = {},
	): Promise<Value> {
		return admission.track(() =>
			runReferenceFence(
				this.#root,
				(scope) =>
					withReferenceMethods(
						scope,
						(invoke): ReferenceFence =>
							Object.freeze({
								retainPublished: (input: unknown, requireAuthority?: () => void) =>
									invoke(() => this.#retainPublished(input, scope, requireAuthority)),
								retainPendingPublication: (input: unknown) => invoke(() => this.#retainPending(input, scope)),
								inspect: () => invoke(() => this.#inspect(scope)),
								tombstoneUnretained: (ref: unknown) => invoke(() => this.#tombstone(ref, scope)),
							}),
						use,
					),
				referenceOptions(admission, options),
			),
		);
	}

	async #read(scope: LockScope): Promise<LedgerState> {
		const referenceDirectory = this.#root.managedDirectory("references");
		const tombstoneDirectory = this.#root.managedDirectory("tombstones");
		const read = (directory: ManagedDirectory, field: "records" | "refs"): Promise<unknown> =>
			this.#snapshot.read(
				directory,
				{ schemaVersion: 1, storageId: this.#root.identity.storageId, revision: 0, [field]: [] },
				scope,
			);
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

	async #add(
		state: LedgerState,
		value: DurableReference,
		scope: LockScope,
		requireAuthority?: () => void,
	): Promise<ReferenceReceipt> {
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
		await this.#snapshot.write(state.referenceDirectory, replacement, scope, requireAuthority);
		return { revision, record };
	}

	async #retainPublished(input: unknown, scope: LockScope, requireAuthority?: () => void): Promise<ReferenceReceipt> {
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
			requireAuthority,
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
		await assertNoActiveUses(this.#root, ref, scope, this.#activeUseLimits);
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
		await this.#snapshot.write(
			state.tombstoneDirectory,
			{ ...state.tombstones, revision, refs: [...state.tombstones.refs, ref] },
			scope,
		);
		return { revision, ref };
	}
}
