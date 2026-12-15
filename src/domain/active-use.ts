/// <reference lib="esnext.error" />

import type { VersionRef } from "../api/types.ts";
import { fixedDataFields, InputValidationError } from "./input-errors.ts";
import { parseLibraryBundleId } from "./library-bundle.ts";
import { ReferenceLimitError, referenceRef } from "./retained-reference.ts";
import { parseRuntimeLeaseFileIdentity } from "./runtime-lease.ts";
import type { RuntimeLeaseFileIdentity } from "./runtime-lease.ts";
import { StorageRecordError } from "./storage-errors.ts";

export interface ActiveUseRecord {
	readonly id: string;
	readonly storageId: string;
	readonly ownerNonce: string;
	readonly ownerFile: RuntimeLeaseFileIdentity;
	readonly ref: VersionRef;
	readonly libraryBundleId: string;
}

export interface ActiveUsePage {
	readonly schemaVersion: 1;
	readonly storageId: string;
	readonly revision: number;
	readonly records: readonly ActiveUseRecord[];
	readonly next?: number;
}

export function activeUseNonce(value: unknown): string {
	if (typeof value !== "string" || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(value)) {
		throw new InputValidationError("Invalid active-use nonce");
	}
	return value;
}

export function decodeActiveUse(value: unknown, storageId: string): ActiveUseRecord {
	try {
		const record = fixedDataFields(value, [["id", "storageId", "ownerNonce", "ownerFile", "ref", "libraryBundleId"]]);
		if (record.get("storageId") !== storageId) {
			throw new InputValidationError("Pin belongs to another store");
		}
		return {
			id: activeUseNonce(record.get("id")),
			storageId,
			ownerNonce: activeUseNonce(record.get("ownerNonce")),
			ownerFile: parseRuntimeLeaseFileIdentity(record.get("ownerFile")),
			ref: referenceRef(record.get("ref")),
			libraryBundleId: parseLibraryBundleId(record.get("libraryBundleId")),
		};
	} catch (error) {
		if (Error.isError(error)) {
			let passthrough = false;
			try {
				passthrough = error instanceof StorageRecordError || error instanceof ReferenceLimitError;
			} catch {
				// Native errors can also have prototypes that throw during classification.
			}
			if (passthrough) {
				throw error;
			}
			throw new StorageRecordError("active uses", error);
		}
		throw new StorageRecordError(
			"active uses",
			new InputValidationError("Invalid active-use record", { cause: error }),
		);
	}
}
