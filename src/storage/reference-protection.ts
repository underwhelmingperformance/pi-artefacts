import type { VersionRef } from "../api/types.ts";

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
