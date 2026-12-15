import { fixedDataFields, validateInput } from "../domain/input-errors.ts";
import { parseLibraryBundleId } from "../domain/library-bundle.ts";
import {
	parseReferenceLimits,
	parseReferenceOwner,
	referenceRef,
	referenceText,
} from "../domain/retained-reference.ts";
import type { RetainedReferenceLimits } from "../domain/retained-reference.ts";
import { parseOperationKey } from "../domain/storage-model.ts";
import { assertNoActiveUses, assertNotTombstoned, DEFAULT_ACTIVE_USE_LIMITS } from "./active-use-records.ts";
import type { LockOptions, LockScope } from "./kernel-lock.ts";
import { referenceOptions, runReferenceFence, withReferenceMethods } from "./reference-fence.ts";
import { ReferenceProtectionError } from "./reference-protection.ts";
import {
	checkedPublishedReference,
	checkPermanentReferenceClaim,
	checkUnlistedReferenceMetadata,
	readPermanentReferenceClaim,
} from "./retained-reference-metadata.ts";
import { REFERENCE_PAGE_SIZE } from "./sqlite-references.ts";
import type { ReferencePage, ReferenceReceipt, TombstonePage, TombstoneReceipt } from "./sqlite-references.ts";
import type { StoreRoot } from "./store-root.ts";

export { ReferenceConflictError, ReferenceLimitError } from "../domain/retained-reference.ts";
export type { DurableReference, ReferenceOwner, RetainedReferenceLimits } from "../domain/retained-reference.ts";

export { ReferenceProtectionError } from "./reference-protection.ts";

export type { ReferenceReceipt } from "./sqlite-references.ts";

export interface RetainedReferenceInspection extends ReferencePage {
	readonly schemaVersion: 1;
	readonly storageId: string;
	readonly tombstones: TombstonePage;
	readonly historyCoverage: "unknown";
	readonly next?: number;
}

export interface ReferenceFence {
	readonly retainPublished: (input: unknown, requireAuthority?: () => void) => Promise<ReferenceReceipt>;
	readonly retainPendingPublication: (input: unknown) => Promise<ReferenceReceipt>;
	readonly inspect: (after?: number, limit?: number) => Promise<RetainedReferenceInspection>;
	readonly tombstoneUnretained: (ref: unknown) => Promise<TombstoneReceipt>;
}

export interface RetainedReferencesOptions {
	readonly activeUseLimits?: RetainedReferenceLimits;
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
	readonly #activeUseLimits: RetainedReferenceLimits;

	constructor(root: StoreRoot, options: RetainedReferencesOptions = {}) {
		this.#root = root;
		this.#activeUseLimits = parseReferenceLimits(options.activeUseLimits ?? DEFAULT_ACTIVE_USE_LIMITS);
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
						this.#root,
						scope,
						(invoke): ReferenceFence =>
							Object.freeze({
								retainPublished: (input: unknown, requireAuthority?: () => void) =>
									invoke((methodScope) => this.#retainPublished(input, methodScope, requireAuthority)),
								retainPendingPublication: (input: unknown) =>
									invoke((methodScope) => this.#retainPending(input, methodScope)),
								inspect: (after = 0, limit = REFERENCE_PAGE_SIZE) =>
									invoke((methodScope) => this.#inspect(methodScope, after, limit)),
								tombstoneUnretained: (ref: unknown) => invoke((methodScope) => this.#tombstone(ref, methodScope)),
							}),
						use,
					),
				referenceOptions(admission, options),
			),
		);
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
		await assertNotTombstoned(this.#root, request.ref, scope);
		const version = await checkedPublishedReference(this.#root, request.ref, scope);
		return this.#root.publications(scope).retain(
			{
				id: request.id,
				owner: request.owner,
				target: { kind: "published", ref: request.ref, libraryBundleId: version.libraryBundleId },
			},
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
		await assertNotTombstoned(this.#root, request.ref, scope);
		await checkPermanentReferenceClaim(
			this.#root,
			{
				schemaVersion: 1,
				ref: request.ref,
				operation: request.operation,
			},
			scope,
		);
		return this.#root.publications(scope).retain({
			id: request.id,
			owner: { kind: "operation", operation: request.operation },
			target: {
				kind: "pending-publication",
				ref: request.ref,
				inventoryDigest: request.inventoryDigest,
				libraryBundleId: request.libraryBundleId,
			},
		});
	}

	async #inspect(scope: LockScope, after: number, limit: number): Promise<RetainedReferenceInspection> {
		const store = this.#root.publications(scope);
		const page = await store.references(after, limit);
		const tombstones = await store.tombstones(after, limit);
		const next = after + Math.max(page.records.length, tombstones.refs.length);
		return {
			...page,
			schemaVersion: 1,
			storageId: this.#root.identity.storageId,
			tombstones,
			historyCoverage: "unknown",
			...(next < Math.max(page.revision, tombstones.revision) ? { next } : {}),
		};
	}

	async #tombstone(input: unknown, scope: LockScope): Promise<TombstoneReceipt> {
		const ref = validateInput(() => referenceRef(input));
		const store = this.#root.publications(scope);
		const existing = await store.tombstoned(ref);
		if (existing) {
			return existing;
		}
		await assertNoActiveUses(this.#root, ref, scope, this.#activeUseLimits);
		const claim = await readPermanentReferenceClaim(this.#root, ref, scope);
		if (await store.publishedReference(ref)) {
			throw new ReferenceProtectionError("published", ref);
		}
		if (await store.retained(ref)) {
			throw new ReferenceProtectionError("retained", ref);
		}
		await checkUnlistedReferenceMetadata(this.#root, claim, scope);
		return store.tombstone(ref);
	}
}
