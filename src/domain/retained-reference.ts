/// <reference lib="esnext.error" />

import { Buffer } from "node:buffer";

import { parseIdentifier, parseVersionRef } from "../api/identifiers.ts";
import type { BatchId, BindingId, DraftId, Generation, IdentifierTypes, VersionRef } from "../api/types.ts";
import { arrayValues, fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import { parseLibraryBundleId } from "./library-bundle.ts";
import { reviewOwner } from "./review-owner.ts";
import type { ReviewOwner } from "./review-owner.ts";
import { StorageRecordError } from "./storage-errors.ts";
import { decodeStorageIdentity, parseOperationKey } from "./storage-model.ts";
import type { OperationKey } from "./storage-model.ts";

export type ReferenceOwner =
	| {
			readonly kind: "history";
			readonly sessionId: string;
			readonly bindingId: BindingId;
			readonly generation: Generation;
			readonly recordId: string;
	  }
	| {
			readonly kind: "draft";
			readonly sessionId: string;
			readonly draftId: DraftId;
			readonly generation: Generation;
			readonly recordId: string;
	  }
	| (ReviewOwner & { readonly kind: "review-composition" })
	| { readonly kind: "operation"; readonly operation: OperationKey }
	| { readonly kind: "feedback"; readonly sessionId: string; readonly batchId: BatchId; readonly submissionId: string }
	| {
			readonly kind: "last-good";
			readonly viewerId: string;
			readonly bindingId?: BindingId;
			readonly promotionId: string;
	  };

export type ReferenceTarget =
	| { readonly kind: "published"; readonly ref: VersionRef; readonly libraryBundleId: string }
	| {
			readonly kind: "pending-publication";
			readonly ref: VersionRef;
			readonly inventoryDigest: string;
			readonly libraryBundleId: string;
	  };

export interface DurableReference {
	readonly id: string;
	readonly owner: ReferenceOwner;
	readonly target: ReferenceTarget;
}

export interface ReferenceSnapshot {
	readonly schemaVersion: 1;
	readonly storageId: string;
	readonly revision: number;
	readonly records: readonly DurableReference[];
}

export interface VersionTombstones {
	readonly schemaVersion: 1;
	readonly storageId: string;
	readonly revision: number;
	readonly refs: readonly VersionRef[];
}

export interface RetainedReferenceLimits {
	readonly records: number;
	readonly snapshotBytes: number;
	readonly namespaceEntries: number;
}

export const DEFAULT_RETAINED_REFERENCE_LIMITS: RetainedReferenceLimits = Object.freeze({
	records: 4096,
	snapshotBytes: 8_388_608,
	namespaceEntries: 64,
});

export class ReferenceLimitError extends Error {
	override readonly name = "ReferenceLimitError";
	readonly limit: keyof RetainedReferenceLimits | "revision";
	readonly maximum: number;
	constructor(limit: ReferenceLimitError["limit"], maximum: number) {
		super("Retained reference capacity is exhausted");
		this.limit = limit;
		this.maximum = maximum;
	}
}

export class ReferenceConflictError extends Error {
	override readonly name = "ReferenceConflictError";
	readonly id: string;
	constructor(id: string) {
		super("Retained reference identity has conflicting evidence");
		this.id = id;
	}
}

export function referenceText(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > 1024 ||
		!value.isWellFormed() ||
		Buffer.byteLength(value, "utf8") > 1024 ||
		value.split("").some((character) => (character.codePointAt(0) ?? 0) < 32 || character === "\u007F")
	) {
		throw new InputValidationError("Expected bounded reference identity");
	}
	return value;
}

function identifier<Kind extends keyof IdentifierTypes>(kind: Kind, value: unknown): IdentifierTypes[Kind] {
	const result = parseIdentifier(kind, value);
	if (!result.ok) {
		throw new InputValidationError("Invalid reference owner identifier");
	}
	return result.value;
}

export function referenceRef(value: unknown): VersionRef {
	fixedDataFields(value, [["artefactId", "version"]]);
	const result = parseVersionRef(value);
	if (!result.ok) {
		throw new InputValidationError("Invalid retained version reference");
	}
	return result.value;
}

export function sameReference(left: VersionRef, right: VersionRef): boolean {
	return left.artefactId === right.artefactId && left.version === right.version;
}

export function parseReferenceLimits(value: unknown): RetainedReferenceLimits {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["records", "snapshotBytes", "namespaceEntries"]]);
		const positive = (name: string): number => {
			const limit = fields.get(name);
			if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
				throw new InputValidationError("Reference limits must be positive safe integers");
			}
			return limit;
		};
		return {
			records: positive("records"),
			snapshotBytes: positive("snapshotBytes"),
			namespaceEntries: positive("namespaceEntries"),
		};
	});
}

export function parseReferenceOwner(value: unknown, storageId: string): ReferenceOwner {
	const fields = fixedDataFields(value, [
		["kind", "sessionId", "bindingId", "generation", "recordId"],
		["kind", "sessionId", "draftId", "generation", "recordId"],
		["kind", "operation"],
		["kind", "sessionId", "workspaceId", "bindingId", "branchId"],
		["kind", "sessionId", "batchId", "submissionId"],
		["kind", "viewerId", "bindingId", "promotionId"],
		["kind", "viewerId", "promotionId"],
	]);
	const kind = fields.get("kind");
	if (kind === "history" && fields.has("bindingId") && fields.has("generation")) {
		return {
			kind,
			sessionId: referenceText(fields.get("sessionId")),
			bindingId: identifier("binding", fields.get("bindingId")),
			generation: identifier("generation", fields.get("generation")),
			recordId: referenceText(fields.get("recordId")),
		};
	}
	if (kind === "draft" && fields.has("draftId")) {
		return {
			kind,
			sessionId: referenceText(fields.get("sessionId")),
			draftId: identifier("draft", fields.get("draftId")),
			generation: identifier("generation", fields.get("generation")),
			recordId: referenceText(fields.get("recordId")),
		};
	}
	if (kind === "review-composition" && fields.has("branchId")) {
		const owner = reviewOwner({
			sessionId: fields.get("sessionId"),
			workspaceId: fields.get("workspaceId"),
			bindingId: fields.get("bindingId"),
			branchId: fields.get("branchId"),
		});
		return { kind, ...owner };
	}
	if (kind === "operation" && fields.has("operation")) {
		const operation = parseOperationKey(fields.get("operation"));
		if (operation.storageId !== storageId) {
			throw new InputValidationError("Reference operation belongs to another store");
		}
		return { kind, operation };
	}
	if (kind === "feedback" && fields.has("batchId")) {
		return {
			kind,
			sessionId: referenceText(fields.get("sessionId")),
			batchId: identifier("batch", fields.get("batchId")),
			submissionId: referenceText(fields.get("submissionId")),
		};
	}
	if (kind === "last-good" && fields.has("viewerId")) {
		return {
			kind,
			viewerId: referenceText(fields.get("viewerId")),
			...(fields.has("bindingId") ? { bindingId: identifier("binding", fields.get("bindingId")) } : {}),
			promotionId: referenceText(fields.get("promotionId")),
		};
	}
	throw new InputValidationError("Invalid reference owner evidence");
}

function durableReference(value: unknown, storageId: string): DurableReference {
	const fields = fixedDataFields(value, [["id", "owner", "target"]]);
	const owner = parseReferenceOwner(fields.get("owner"), storageId);
	const target = fixedDataFields(fields.get("target"), [
		["kind", "ref", "libraryBundleId"],
		["kind", "ref", "inventoryDigest", "libraryBundleId"],
	]);
	const ref = referenceRef(target.get("ref"));
	const libraryBundleId = parseLibraryBundleId(target.get("libraryBundleId"));
	const kind = target.get("kind");
	if (kind === "published" && !target.has("inventoryDigest")) {
		return { id: referenceText(fields.get("id")), owner, target: { kind, ref, libraryBundleId } };
	}
	if (kind === "pending-publication" && target.has("inventoryDigest") && owner.kind === "operation") {
		return {
			id: referenceText(fields.get("id")),
			owner,
			target: { kind, ref, libraryBundleId, inventoryDigest: parseLibraryBundleId(target.get("inventoryDigest")) },
		};
	}
	throw new InputValidationError("Invalid retained target evidence");
}

function header(fields: ReadonlyMap<string, unknown>, storageId: string) {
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
		throw new InputValidationError("Invalid reference snapshot identity or revision");
	}
	return { ...identity, revision };
}

function entries(value: unknown, maximum: number): readonly unknown[] {
	return arrayValues(value, Number.MAX_SAFE_INTEGER, (length) => {
		if (length > maximum) {
			throw new ReferenceLimitError("records", maximum);
		}
	});
}

function checked<Value>(use: () => Value): Value {
	try {
		return use();
	} catch (error) {
		let passthrough = false;
		if (Error.isError(error)) {
			try {
				passthrough = error instanceof StorageRecordError || error instanceof ReferenceLimitError;
			} catch {
				// A genuine Error can have a throwing prototype chain; retain the original failure.
			}
		}
		if (passthrough) {
			throw error;
		}
		throw new StorageRecordError(
			"retained references",
			Error.isError(error) ? error : new InputValidationError("Invalid reference snapshot", { cause: error }),
		);
	}
}

export function decodeReferenceSnapshot(value: unknown, storageId: string, maximum: number): ReferenceSnapshot {
	return checked(() => {
		const fields = fixedDataFields(value, [["schemaVersion", "storageId", "revision", "records"]]);
		const records = entries(fields.get("records"), maximum).map((entry) => durableReference(entry, storageId));
		if (new Set(records.map((entry) => entry.id)).size !== records.length) {
			throw new InputValidationError("Duplicate reference identities");
		}
		return { ...header(fields, storageId), records };
	});
}

export function decodeVersionTombstones(value: unknown, storageId: string, maximum: number): VersionTombstones {
	return checked(() => {
		const fields = fixedDataFields(value, [["schemaVersion", "storageId", "revision", "refs"]]);
		const refs = entries(fields.get("refs"), maximum).map((entry) => referenceRef(entry));
		if (new Set(refs.map((ref) => JSON.stringify(ref))).size !== refs.length) {
			throw new InputValidationError("Duplicate version tombstones");
		}
		return { ...header(fields, storageId), refs };
	});
}
