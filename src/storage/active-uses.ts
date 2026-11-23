import { randomUUID } from "node:crypto";

import type { VersionRef } from "../api/types.ts";
import type { ActiveUseRecord, ActiveUseSnapshot } from "../domain/active-use.ts";
import { validateInput } from "../domain/input-errors.ts";
import {
	DEFAULT_RETAINED_REFERENCE_LIMITS,
	parseReferenceLimits,
	ReferenceConflictError,
	ReferenceLimitError,
	referenceRef,
	sameReference,
} from "../domain/retained-reference.ts";
import type { RetainedReferenceLimits } from "../domain/retained-reference.ts";
import { sameRuntimeLeaseFile } from "../domain/runtime-lease.ts";
import type { RuntimeLeaseFileIdentity } from "../domain/runtime-lease.ts";
import { ActiveUseRecords, assertNotTombstoned, DEFAULT_ACTIVE_USE_LIMITS } from "./active-use-records.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { errorCause, ExistingLockIdentityMismatchError } from "./errors.ts";
import { KernelLocks, runIoScope } from "./kernel-lock.ts";
import type { ExistingLockProbe, LockOptions, LockScope } from "./kernel-lock.ts";
import { referenceFailure, referenceOptions, runReferenceFence, withReferenceMethods } from "./reference-fence.ts";
import { ReferenceProtectionError } from "./reference-protection.ts";
import { checkedPublishedReferenceEvidence } from "./retained-reference-metadata.ts";
import {
	probeExistingRuntimeLease,
	readExistingRuntimeLeaseIdentity,
	verifyRuntimeLeaseIdentity,
} from "./runtime-lease.ts";
import { mapDrained } from "./sealed-tree-io.ts";
import type { StoreRoot } from "./store-root.ts";

export { DEFAULT_ACTIVE_USE_LIMITS } from "./active-use-records.ts";
export type { ActiveUseRecord, ActiveUseSnapshot } from "../domain/active-use.ts";

const pinBrand: unique symbol = Symbol("active-use");
export interface ActiveUsePin {
	readonly id: string;
	readonly [pinBrand]: true;
}

interface PinState {
	readonly root: StoreRoot;
	readonly ref: VersionRef;
	record?: ActiveUseRecord;
}
const pins = new WeakMap<ActiveUsePin, PinState>();

export interface ActiveUseReceipt {
	readonly revision: number;
	readonly record: ActiveUseRecord;
}

interface ActiveUseAdmission {
	readonly receipt: ActiveUseReceipt;
	readonly previousRef: VersionRef | undefined;
}

export interface ActiveUseFence {
	readonly acquire: (pin: ActiveUsePin) => Promise<ActiveUseReceipt>;
	readonly release: (pin: ActiveUsePin) => Promise<{ readonly revision: number }>;
	readonly inspect: () => Promise<ActiveUseSnapshot>;
	readonly assertUnpinned: (ref: unknown) => Promise<void>;
	readonly reap: () => Promise<{ readonly revision: number; readonly removed: readonly ActiveUseRecord[] }>;
}

export interface ActiveUseOptions {
	readonly limits?: RetainedReferenceLimits;
	readonly tombstoneLimits?: RetainedReferenceLimits;
	readonly io?: AtomicFileIo;
	readonly probe?: ExistingLockProbe;
}

/**
 * Use the existing lifetime admission. The complete acquire/use/release lifecycle registers once, and each native
 * reference-fence phase joins before proceeding. Bulk I/O runs outside that fence; its promise or child scope must
 * cover all I/O. Low-level fenced callers must retain their lifetime admission until their own pins are released.
 * Deletion guards are valid only inside that same native acquisition, not as receipts for later deletion.
 */
export class ActiveUses {
	readonly #root: StoreRoot;
	readonly #limits: RetainedReferenceLimits;
	readonly #tombstoneLimits: RetainedReferenceLimits;
	readonly #records: ActiveUseRecords;
	readonly #probe: ExistingLockProbe;

	constructor(root: StoreRoot, options: ActiveUseOptions = {}) {
		this.#root = root;
		this.#limits = parseReferenceLimits(options.limits ?? DEFAULT_ACTIVE_USE_LIMITS);
		this.#tombstoneLimits = parseReferenceLimits(options.tombstoneLimits ?? DEFAULT_RETAINED_REFERENCE_LIMITS);
		this.#records = new ActiveUseRecords(root, this.#limits, options.io);
		this.#probe = options.probe ?? new KernelLocks();
	}

	prepare(input: unknown): ActiveUsePin {
		const ref = validateInput(() => referenceRef(input));
		const pin: ActiveUsePin = Object.freeze({ id: randomUUID(), [pinBrand]: true as const });
		pins.set(pin, { root: this.#root, ref });
		return pin;
	}

	use<Value>(
		admission: LockScope,
		ref: unknown,
		use: (record: ActiveUseRecord, scope: LockScope, previousRef: VersionRef | undefined) => Promise<Value>,
		options: LockOptions & { readonly includePreviousRef?: boolean } = {},
	): Promise<Value> {
		return this.#root.track(admission, async () => {
			const pin = this.prepare(ref);
			const { includePreviousRef, ...lockOptions } = options;
			const phaseOptions = referenceOptions(admission, lockOptions);
			const [result] = await Promise.allSettled([
				Promise.try(async () => {
					const { receipt, previousRef } = await runReferenceFence(
						this.#root,
						(scope) => scope.track(() => this.#acquire(pin, scope, includePreviousRef)),
						phaseOptions,
					);
					return runIoScope((scope) => use(receipt.record, scope, previousRef), phaseOptions.signal);
				}),
			]);
			try {
				// Cleanup remains admitted even after cancellation or parent callback return.
				if (this.#pin(pin).record) {
					await this.#phase((fence) => fence.release(pin));
				}
			} catch (error) {
				if (result.status === "rejected") {
					throw referenceFailure(result.reason, error, "Active use and pin release failed");
				}
				throw errorCause(error);
			}
			if (result.status === "rejected") {
				throw errorCause(result.reason);
			}
			return result.value;
		});
	}

	fenced<Value>(
		admission: LockScope,
		use: (fence: ActiveUseFence, scope: LockScope) => Promise<Value>,
		options: LockOptions = {},
	): Promise<Value> {
		return this.#root.track(admission, () => this.#phase(use, referenceOptions(admission, options)));
	}

	#phase<Value>(
		use: (fence: ActiveUseFence, scope: LockScope) => Promise<Value>,
		options: LockOptions = {},
	): Promise<Value> {
		return runReferenceFence(
			this.#root,
			(scope) =>
				withReferenceMethods(
					scope,
					(invoke): ActiveUseFence =>
						Object.freeze({
							acquire: (pin: ActiveUsePin) =>
								invoke(async () => {
									const { receipt } = await this.#acquire(pin, scope);
									return receipt;
								}),
							release: (pin: ActiveUsePin) => invoke(() => this.#release(pin, scope)),
							inspect: () => invoke(() => this.#records.read(scope)),
							assertUnpinned: (ref: unknown) => invoke(() => this.#assertUnpinned(ref, scope)),
							reap: () => invoke(() => this.#reap(scope)),
						}),
					use,
				),
			options,
		);
	}

	#pin(pin: ActiveUsePin): PinState {
		const state = pins.get(pin);
		if (!state || state.root !== this.#root) {
			throw new TypeError("Pin does not belong to this runtime and store");
		}
		return state;
	}

	#next(revision: number): number {
		if (revision === Number.MAX_SAFE_INTEGER) {
			throw new ReferenceLimitError("revision", Number.MAX_SAFE_INTEGER);
		}
		return revision + 1;
	}

	async #acquire(pin: ActiveUsePin, scope: LockScope, includePreviousRef = false): Promise<ActiveUseAdmission> {
		const own = this.#pin(pin);
		const ownerFile = this.#root.leaseFileIdentity;
		await verifyRuntimeLeaseIdentity(this.#root.paths.leases, this.#root.leaseId, ownerFile);
		const snapshot = await this.#records.read(scope);
		await assertNotTombstoned(this.#root, own.ref, scope, this.#tombstoneLimits);
		const { version, manifest } = await checkedPublishedReferenceEvidence(this.#root, own.ref, scope);
		let previousRef: VersionRef | undefined = undefined;
		if (includePreviousRef) {
			for (const { ref } of manifest.versions) {
				if (ref.version < version.ref.version && (previousRef === undefined || ref.version > previousRef.version)) {
					previousRef = ref;
				}
			}
		}
		const record: ActiveUseRecord = {
			id: pin.id,
			storageId: this.#root.identity.storageId,
			ownerNonce: this.#root.leaseId,
			ownerFile,
			ref: { ...own.ref },
			libraryBundleId: version.libraryBundleId,
		};
		if (own.record && JSON.stringify(own.record) !== JSON.stringify(record)) {
			throw new ReferenceConflictError(pin.id);
		}
		const existing = snapshot.records.find((entry) => entry.id === pin.id);
		if (existing) {
			if (JSON.stringify(existing) !== JSON.stringify(record)) {
				throw new ReferenceConflictError(pin.id);
			}
			own.record = record;
			return { receipt: { revision: snapshot.revision, record: existing }, previousRef };
		}
		if (snapshot.records.length >= this.#limits.records) {
			throw new ReferenceLimitError("records", this.#limits.records);
		}
		const revision = this.#next(snapshot.revision);
		own.record = record;
		await this.#records.write({ ...snapshot, revision, records: [...snapshot.records, record] }, scope);
		return { receipt: { revision, record: structuredClone(record) }, previousRef };
	}

	async #release(pin: ActiveUsePin, scope: LockScope): Promise<{ readonly revision: number }> {
		const own = this.#pin(pin);
		const snapshot = await this.#records.read(scope);
		const existing = snapshot.records.find((entry) => entry.id === pin.id);
		if (!existing) {
			return { revision: snapshot.revision };
		}
		if (!own.record || JSON.stringify(existing) !== JSON.stringify(own.record)) {
			throw new ReferenceConflictError(pin.id);
		}
		const revision = this.#next(snapshot.revision);
		await this.#records.write(
			{ ...snapshot, revision, records: snapshot.records.filter((entry) => entry.id !== pin.id) },
			scope,
		);
		return { revision };
	}

	async #assertUnpinned(input: unknown, scope: LockScope): Promise<void> {
		const ref = validateInput(() => referenceRef(input));
		const snapshot = await this.#records.read(scope);
		if (snapshot.records.some((record) => sameReference(record.ref, ref))) {
			throw new ReferenceProtectionError("active-use", ref);
		}
	}

	async #freeOwner(nonce: string, expected: RuntimeLeaseFileIdentity | undefined): Promise<readonly string[]> {
		if (!expected) {
			return [];
		}
		const before = await readExistingRuntimeLeaseIdentity(this.#root.paths.leases, nonce);
		if (!before || !sameRuntimeLeaseFile(before, expected)) {
			return [];
		}
		const state = await probeExistingRuntimeLease(this.#root.paths.leases, nonce, this.#probe, expected).catch(
			(error: unknown) => {
				if (error instanceof ExistingLockIdentityMismatchError) {
					return;
				}
				throw errorCause(error);
			},
		);
		if (state !== "free") {
			return [];
		}
		const after = await readExistingRuntimeLeaseIdentity(this.#root.paths.leases, nonce);
		return after && sameRuntimeLeaseFile(after, expected) ? [nonce] : [];
	}

	async #reap(scope: LockScope): Promise<{ readonly revision: number; readonly removed: readonly ActiveUseRecord[] }> {
		const snapshot = await this.#records.read(scope);
		// Strict acquisition is point-in-time evidence. The fence excludes concurrent pin admission and deletion,
		// and runtime nonces are never reused; no result is cached across fence acquisitions.
		const owners = new Map<string, RuntimeLeaseFileIdentity | undefined>();
		for (const record of snapshot.records) {
			const prior = owners.get(record.ownerNonce);
			if (!owners.has(record.ownerNonce)) {
				owners.set(record.ownerNonce, record.ownerFile);
			} else if (!prior || !sameRuntimeLeaseFile(prior, record.ownerFile)) {
				owners.set(record.ownerNonce, undefined);
			}
		}
		const results = await mapDrained([...owners], ([nonce, expected]) => this.#freeOwner(nonce, expected));
		const free = new Set(results.flat());
		const removed = snapshot.records.filter((record) => free.has(record.ownerNonce));
		if (removed.length === 0) {
			return { revision: snapshot.revision, removed };
		}
		const revision = this.#next(snapshot.revision);
		await this.#records.write(
			{ ...snapshot, revision, records: snapshot.records.filter((record) => !free.has(record.ownerNonce)) },
			scope,
		);
		return { revision, removed };
	}
}
