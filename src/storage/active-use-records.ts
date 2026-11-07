import type { VersionRef } from "../api/types.ts";
import { decodeActiveUses } from "../domain/active-use.ts";
import type { ActiveUseSnapshot } from "../domain/active-use.ts";
import {
	decodeVersionTombstones,
	DEFAULT_RETAINED_REFERENCE_LIMITS,
	sameReference,
} from "../domain/retained-reference.ts";
import type { RetainedReferenceLimits } from "../domain/retained-reference.ts";
import { nodeAtomicFileIo } from "./atomic-file-io.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import type { LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import { ReferenceProtectionError } from "./reference-protection.ts";
import { ReferenceSnapshotFile } from "./reference-snapshot.ts";
import type { StoreRoot } from "./store-root.ts";

export const DEFAULT_ACTIVE_USE_LIMITS: RetainedReferenceLimits = Object.freeze({
	records: 4096,
	snapshotBytes: 8_388_608,
	namespaceEntries: 64,
});

/** All reads and replacements require the common reference fence, including deletion inspection. */
export class ActiveUseRecords {
	readonly #root: StoreRoot;
	readonly #limits: RetainedReferenceLimits;
	readonly #file: ReferenceSnapshotFile;
	constructor(root: StoreRoot, limits = DEFAULT_ACTIVE_USE_LIMITS, io: AtomicFileIo = nodeAtomicFileIo) {
		this.#root = root;
		this.#limits = limits;
		this.#file = new ReferenceSnapshotFile("pins.json", limits, io);
	}

	async #directory(): Promise<ManagedDirectory> {
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		return ancestor.child("active-uses");
	}

	async read(scope: LockScope): Promise<ActiveUseSnapshot> {
		return decodeActiveUses(
			await this.#file.read(
				await this.#directory(),
				{
					schemaVersion: 1,
					storageId: this.#root.identity.storageId,
					revision: 0,
					records: [],
				},
				scope,
			),
			this.#root.identity.storageId,
			this.#limits.records,
		);
	}

	async write(snapshot: ActiveUseSnapshot, scope: LockScope): Promise<void> {
		await this.#file.write(await this.#directory(), snapshot, scope);
	}
}

export async function assertNoActiveUses(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
	limits: RetainedReferenceLimits = DEFAULT_ACTIVE_USE_LIMITS,
): Promise<void> {
	const snapshot = await new ActiveUseRecords(root, limits).read(scope);
	if (snapshot.records.some((record) => sameReference(record.ref, ref))) {
		throw new ReferenceProtectionError("active-use", ref);
	}
}

export async function assertNotTombstoned(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
	limits: RetainedReferenceLimits = DEFAULT_RETAINED_REFERENCE_LIMITS,
): Promise<void> {
	const ancestor = await ManagedDirectory.admit(root.path);
	const directory = await ancestor.child("tombstones");
	const snapshot = decodeVersionTombstones(
		await new ReferenceSnapshotFile("ledger.json", limits).read(
			directory,
			{ schemaVersion: 1, storageId: root.identity.storageId, revision: 0, refs: [] },
			scope,
		),
		root.identity.storageId,
		limits.records,
	);
	if (snapshot.refs.some((entry) => sameReference(entry, ref))) {
		throw new ReferenceProtectionError("tombstoned", ref);
	}
}
