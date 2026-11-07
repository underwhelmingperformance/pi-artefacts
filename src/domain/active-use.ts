/// <reference lib="esnext.error" />

import type { VersionRef } from "../api/types.ts";
import { arrayValues, fixedDataFields, InputValidationError } from "./input-errors.ts";
import { parseLibraryBundleId } from "./library-bundle.ts";
import { ReferenceLimitError, referenceRef } from "./retained-reference.ts";
import { parseRuntimeLeaseFileIdentity } from "./runtime-lease.ts";
import type { RuntimeLeaseFileIdentity } from "./runtime-lease.ts";
import { StorageRecordError } from "./storage-errors.ts";
import { decodeStorageIdentity } from "./storage-model.ts";

export interface ActiveUseRecord {
	readonly id: string;
	readonly storageId: string;
	readonly ownerNonce: string;
	readonly ownerFile: RuntimeLeaseFileIdentity;
	readonly ref: VersionRef;
	readonly libraryBundleId: string;
}

export interface ActiveUseSnapshot {
	readonly schemaVersion: 1;
	readonly storageId: string;
	readonly revision: number;
	readonly records: readonly ActiveUseRecord[];
}

export function activeUseNonce(value: unknown): string {
	if (typeof value !== "string" || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(value)) {
		throw new InputValidationError("Invalid active-use nonce");
	}
	return value;
}

export function decodeActiveUses(value: unknown, storageId: string, maximum: number): ActiveUseSnapshot {
	try {
		const fields = fixedDataFields(value, [["schemaVersion", "storageId", "revision", "records"]]);
		const identity = decodeStorageIdentity({
			schemaVersion: fields.get("schemaVersion"),
			storageId: fields.get("storageId"),
		});
		const revision = fields.get("revision");
		if (
			identity.storageId !== storageId ||
			typeof revision !== "number" ||
			!Number.isSafeInteger(revision) ||
			revision < 0
		) {
			throw new InputValidationError("Invalid active-use snapshot identity or revision");
		}
		const records = arrayValues(fields.get("records"), Number.MAX_SAFE_INTEGER, (length) => {
			if (length > maximum) {
				throw new ReferenceLimitError("records", maximum);
			}
		}).map((entry): ActiveUseRecord => {
			const record = fixedDataFields(entry, [["id", "storageId", "ownerNonce", "ownerFile", "ref", "libraryBundleId"]]);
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
		});
		if (new Set(records.map((record) => record.id)).size !== records.length) {
			throw new InputValidationError("Duplicate active-use identities");
		}
		return { ...identity, revision, records };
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
			new InputValidationError("Invalid active-use snapshot", { cause: error }),
		);
	}
}
