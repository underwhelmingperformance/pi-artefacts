import { randomUUID } from "node:crypto";

import type { VersionRef } from "../api/types.ts";
import type { ActiveUseRecord, ActiveUsePage } from "../domain/active-use.ts";
import { InputValidationError, validateInput } from "../domain/input-errors.ts";
import { ReferenceConflictError, referenceRef } from "../domain/retained-reference.ts";
import { sameRuntimeLeaseFile } from "../domain/runtime-lease.ts";
import type { RuntimeLeaseFileIdentity } from "../domain/runtime-lease.ts";
import { errorCause, ExistingLockIdentityMismatchError } from "./errors.ts";
import { runIoScope } from "./kernel-lock.ts";
import type { ExistingLockProbe, LockOptions, LockScope } from "./kernel-lock.ts";
import { referenceFailure, referenceOptions, runReferenceFence, withReferenceMethods } from "./reference-fence.ts";
import { assertUnpinned, assertNotTombstoned } from "./reference-protection.ts";
import { checkedSelectedPublishedReferenceEvidence } from "./retained-reference-metadata.ts";
import {
	probeExistingRuntimeLease,
	readExistingRuntimeLeaseIdentity,
	verifyRuntimeLeaseIdentity,
} from "./runtime-lease.ts";
import { mapDrained } from "./sealed-tree-io.ts";
import { REFERENCE_PAGE_SIZE } from "./sqlite-references.ts";
import type { PinRemoval } from "./sqlite-references.ts";
import type { StoreRoot } from "./store-root.ts";

export type { ActiveUseRecord, ActiveUsePage } from "../domain/active-use.ts";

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

const decisionBrand: unique symbol = Symbol("pin-decision");

export interface PinDecision<Request> {
	readonly [decisionBrand]: true;
	readonly request: Request;
}

const decisions = new WeakSet<PinDecision<unknown>>();

function authorise<Request>(request: Request): PinDecision<Request> {
	const decision = Object.freeze({ [decisionBrand]: true as const, request });
	decisions.add(decision);
	return decision;
}

export function consumePinDecision<Request>(decision: PinDecision<Request>): Request {
	if (!decisions.delete(decision)) {
		throw new InputValidationError("Expected an authorised pin mutation.");
	}
	return decision.request;
}

export interface ActiveUseReceipt {
	readonly revision: number;
	readonly record: ActiveUseRecord;
}

interface ActiveUseAdmission {
	readonly title: string;
	readonly receipt: ActiveUseReceipt;
	readonly previousRef: VersionRef | undefined;
}

interface ReapedPins {
	readonly revision: number;
	readonly removed: readonly ActiveUseRecord[];
	readonly next?: number;
}

export interface ActiveUseFence {
	readonly acquire: (pin: ActiveUsePin) => Promise<ActiveUseReceipt>;
	readonly release: (pin: ActiveUsePin) => Promise<{ readonly revision: number }>;
	readonly inspect: (after?: number, limit?: number) => Promise<ActiveUsePage>;
	readonly assertUnpinned: (ref: unknown) => Promise<void>;
	readonly reap: (after?: number, limit?: number) => Promise<ReapedPins>;
}

async function reapPages(fence: ActiveUseFence, after?: number): Promise<void> {
	const { next } = await fence.reap(after);
	if (next !== undefined) {
		await reapPages(fence, next);
	}
}

export interface ActiveUseOptions {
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
	readonly #probe: ExistingLockProbe | undefined;

	constructor(root: StoreRoot, options: ActiveUseOptions = {}) {
		this.#root = root;
		const { locks } = root;
		this.#probe = options.probe ?? (locks.probeExisting && { probeExisting: locks.probeExisting.bind(locks) });
	}

	reapAbandoned(admission: LockScope): Promise<void> {
		return this.#root.track(admission, async () => {
			if (!this.#probe) {
				return;
			}
			const existing = await this.#root.managedDirectory("locks").file("references.lock");
			if (!existing) {
				return;
			}
			await this.#phase((fence) => reapPages(fence), referenceOptions(admission, { waitMs: 0 }));
		});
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
		use: (
			record: ActiveUseRecord,
			scope: LockScope,
			previousRef: VersionRef | undefined,
			title: string,
		) => Promise<Value>,
		options: LockOptions & { readonly includePreviousRef?: boolean } = {},
	): Promise<Value> {
		return this.#root.track(admission, async () => {
			const pin = this.prepare(ref);
			const { includePreviousRef = false, ...lockOptions } = options;
			const phaseOptions = referenceOptions(admission, lockOptions);
			const [result] = await Promise.allSettled([
				Promise.try(async () => {
					const { receipt, previousRef, title } = await runReferenceFence(
						this.#root,
						(scope) => scope.track(() => this.#acquire(pin, scope)),
						phaseOptions,
					);
					return runIoScope(
						(scope) => use(receipt.record, scope, includePreviousRef ? previousRef : undefined, title),
						phaseOptions.signal,
					);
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
					this.#root,
					scope,
					(invoke): ActiveUseFence =>
						Object.freeze({
							acquire: (pin: ActiveUsePin) =>
								invoke(async (methodScope) => {
									const { receipt } = await this.#acquire(pin, methodScope);
									return receipt;
								}),
							release: (pin: ActiveUsePin) => invoke((methodScope) => this.#release(pin, methodScope)),
							inspect: (after = 0, limit = REFERENCE_PAGE_SIZE) =>
								invoke((methodScope) => this.#root.publications(methodScope).activeUses(after, limit)),
							assertUnpinned: (ref: unknown) => invoke((methodScope) => this.#assertUnpinned(ref, methodScope)),
							reap: (after = 0, limit = REFERENCE_PAGE_SIZE) =>
								invoke((methodScope) => this.#reap(methodScope, after, limit)),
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

	async #acquire(pin: ActiveUsePin, scope: LockScope): Promise<ActiveUseAdmission> {
		const own = this.#pin(pin);
		const ownerFile = this.#root.leaseFileIdentity;
		await verifyRuntimeLeaseIdentity(this.#root.paths.leases, this.#root.leaseId, ownerFile);
		await assertNotTombstoned(this.#root, own.ref, scope);
		const { version, previousRef } = await checkedSelectedPublishedReferenceEvidence(this.#root, own.ref, scope);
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
		own.record = record;
		const receipt = await this.#root.publications(scope).pin(authorise(record));
		return { receipt, previousRef, title: version.title };
	}

	async #release(pin: ActiveUsePin, scope: LockScope): Promise<{ readonly revision: number }> {
		const { record } = this.#pin(pin);
		const { revision } = await this.#root
			.publications(scope)
			.unpin(authorise<PinRemoval>({ kind: "release", id: pin.id, record }));
		return { revision };
	}

	async #assertUnpinned(input: unknown, scope: LockScope): Promise<void> {
		const ref = validateInput(() => referenceRef(input));
		await assertUnpinned(this.#root, ref, scope);
	}

	async #freeOwner(nonce: string, expected: RuntimeLeaseFileIdentity | undefined): Promise<readonly string[]> {
		if (!expected || !this.#probe) {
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

	async #reap(scope: LockScope, after: number, limit: number): Promise<ReapedPins> {
		const database = this.#root.publications(scope);
		const page = await database.activeUses(after, limit);
		// Strict acquisition is point-in-time evidence. The fence excludes concurrent pin admission and deletion,
		// and runtime nonces are never reused; no result is cached across fence acquisitions.
		const owners = new Map<string, RuntimeLeaseFileIdentity | undefined>();
		for (const record of page.records) {
			const prior = owners.get(record.ownerNonce);
			if (!owners.has(record.ownerNonce)) {
				owners.set(record.ownerNonce, record.ownerFile);
			} else if (!prior || !sameRuntimeLeaseFile(prior, record.ownerFile)) {
				owners.set(record.ownerNonce, undefined);
			}
		}
		const results = await mapDrained([...owners], ([nonce, expected]) => this.#freeOwner(nonce, expected));
		const free = new Set(results.flat());
		const records = page.records.filter((record) => free.has(record.ownerNonce));
		const receipt =
			records.length === 0
				? { revision: page.revision, removed: [] }
				: await database.unpin(authorise<PinRemoval>({ kind: "reap", records }));
		return page.next === undefined ? receipt : { ...receipt, next: page.next };
	}
}
