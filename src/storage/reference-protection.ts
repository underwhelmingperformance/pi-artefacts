import type { VersionRef } from "../api/types.ts";
import type { LockScope } from "./kernel-lock.ts";
import type { StoreRoot } from "./store-root.ts";

export class ReferenceProtectionError extends Error {
	override readonly name = "ReferenceProtectionError";
	readonly kind: "retained" | "published" | "tombstoned" | "active-use";
	readonly ref: VersionRef;
	constructor(kind: ReferenceProtectionError["kind"], ref: VersionRef) {
		super("Version retention and tombstone evidence exclude this action");
		this.kind = kind;
		this.ref = { ...ref };
	}
}

export async function assertNotTombstoned(root: StoreRoot, ref: VersionRef, scope: LockScope): Promise<void> {
	if (await root.publications(scope).tombstoned(ref)) {
		throw new ReferenceProtectionError("tombstoned", ref);
	}
}

export async function assertUnpinned(root: StoreRoot, ref: VersionRef, scope: LockScope): Promise<void> {
	if (await root.publications(scope).pinned(ref)) {
		throw new ReferenceProtectionError("active-use", ref);
	}
}
