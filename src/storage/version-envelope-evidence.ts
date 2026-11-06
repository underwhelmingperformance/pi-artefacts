import { parseVersionRef } from "../api/identifiers.ts";
import type { VersionRef } from "../api/types.ts";
import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import type { CaptureInventory } from "../domain/capture-inventory.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import type { FileInputLimits } from "../domain/owned-files.ts";
import { decodeAllocationClaim, operationKeyDigest, parseOperationKey } from "../domain/storage-model.ts";
import type { AllocationClaim, OperationKey } from "../domain/storage-model.ts";
import { CheckedJsonRecordReader } from "./checked-json-record.ts";
import type { CheckedRecordMetadataIo } from "./checked-json-record.ts";
import { errorCause } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import type { ManagedDirectory } from "./managed-descendants.ts";
import type { TreeReadIo } from "./sealed-tree.ts";

export const ENVELOPE_EVIDENCE_BYTES = 1_048_576;

export class VersionEnvelopeError extends Error {
	override readonly name = "VersionEnvelopeError";
	readonly kind: "ambiguous" | "corrupt" | "mismatch";
	readonly path: string;
	constructor(kind: VersionEnvelopeError["kind"], path: string, cause?: Readonly<Error>) {
		super("Version installation evidence is invalid or conflicting", cause ? { cause } : undefined);
		this.kind = kind;
		this.path = path;
	}
}

export interface VersionInstallationInfo extends CaptureInventory {
	readonly ref: VersionRef;
	readonly operation: OperationKey;
	readonly directory: string;
}

export interface EnvelopeEvidence extends CaptureInventory {
	readonly schemaVersion: 1;
	readonly ref: VersionRef;
	readonly operation: OperationKey;
}

export function envelopeClaim(value: unknown, storageId: string): AllocationClaim {
	const fields = fixedDataFields(value, [["schemaVersion", "ref", "operation"]]);
	const refValue = fields.get("ref");
	fixedDataFields(refValue, [["artefactId", "version"]]);
	const parsed = parseVersionRef(refValue);
	if (!parsed.ok) {
		throw new InputValidationError("Expected a valid allocation reference.");
	}
	return decodeAllocationClaim(value, storageId, parsed.value);
}

export interface CheckedEnvelopeRecord {
	readonly value: unknown;
	readonly verify: () => Promise<void>;
}

export interface EnvelopeRecordDependencies {
	readonly read?: TreeReadIo;
	readonly metadata?: CheckedRecordMetadataIo;
}

export class EnvelopeRecordReader {
	readonly #reader: CheckedJsonRecordReader;

	constructor(dependencies: EnvelopeRecordDependencies = {}) {
		this.#reader = new CheckedJsonRecordReader(
			{
				maximumBytes: ENVELOPE_EVIDENCE_BYTES,
				failure: (kind, path, cause) =>
					new VersionEnvelopeError(kind === "missing" ? "ambiguous" : "corrupt", path, cause),
			},
			dependencies.read,
			dependencies.metadata,
		);
	}

	read(directory: ManagedDirectory, name: string, scope: LockScope): Promise<CheckedEnvelopeRecord> {
		return this.#reader.read(directory, name, scope);
	}
}

export function readEnvelopeRecord(
	directory: ManagedDirectory,
	name: string,
	scope: LockScope,
	dependencies: EnvelopeRecordDependencies = {},
): Promise<CheckedEnvelopeRecord> {
	return new EnvelopeRecordReader(dependencies).read(directory, name, scope);
}

export function checkEnvelopeEvidence(
	value: unknown,
	expected: EnvelopeEvidence,
	path: string,
	limits: FileInputLimits,
): void {
	try {
		const fields = fixedDataFields(value, [["schemaVersion", "ref", "operation", "files", "totalBytes", "digest"]]);
		const claim = decodeAllocationClaim(
			{ schemaVersion: fields.get("schemaVersion"), ref: fields.get("ref"), operation: fields.get("operation") },
			expected.operation.storageId,
			expected.ref,
		);
		const inventory = parseCaptureInventory(fields.get("files"), limits);
		const operation = parseOperationKey(claim.operation);
		if (
			operationKeyDigest(operation) !== operationKeyDigest(expected.operation) ||
			inventory.digest !== expected.digest
		) {
			throw new VersionEnvelopeError("mismatch", path);
		}
		if (fields.get("totalBytes") !== inventory.totalBytes || fields.get("digest") !== inventory.digest) {
			throw new VersionEnvelopeError("corrupt", path);
		}
	} catch (error) {
		if (error instanceof VersionEnvelopeError) {
			throw error;
		}
		throw new VersionEnvelopeError("corrupt", path, errorCause(error));
	}
}
