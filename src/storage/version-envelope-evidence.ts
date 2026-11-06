import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { parseVersionRef } from "../api/identifiers.ts";
import type { VersionRef } from "../api/types.ts";
import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import type { CaptureInventory } from "../domain/capture-inventory.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import type { FileInputLimits } from "../domain/owned-files.ts";
import { decodeAllocationClaim, operationKeyDigest, parseOperationKey } from "../domain/storage-model.ts";
import type { AllocationClaim, OperationKey } from "../domain/storage-model.ts";
import { errorCause } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import type { ManagedDirectory } from "./managed-descendants.ts";
import { byteDigest, readBounded, withClosedHandle } from "./sealed-tree-io.ts";
import { checkTreeCancellation, requireSameFile, TreeVerificationError } from "./sealed-tree.ts";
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

export interface EnvelopeRecordMetadataIo {
	readonly lstat: (path: string) => Promise<Readonly<Stats>>;
	readonly stat: (handle: FileHandle) => Promise<Readonly<Stats>>;
}

export interface EnvelopeRecordDependencies {
	readonly read?: TreeReadIo;
	readonly metadata?: EnvelopeRecordMetadataIo;
}

const nodeEnvelopeRecordRead: TreeReadIo = {
	openRead: (path) => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
};

const nodeEnvelopeRecordMetadata: EnvelopeRecordMetadataIo = {
	lstat,
	stat: (handle) => handle.stat(),
};

export class EnvelopeRecordReader {
	readonly #read: TreeReadIo;
	readonly #metadata: EnvelopeRecordMetadataIo;

	constructor(dependencies: EnvelopeRecordDependencies = {}) {
		this.#read = dependencies.read ?? nodeEnvelopeRecordRead;
		this.#metadata = dependencies.metadata ?? nodeEnvelopeRecordMetadata;
	}

	read(directory: ManagedDirectory, name: string, scope: LockScope): Promise<CheckedEnvelopeRecord> {
		return readRecord(directory, name, scope, this.#read, this.#metadata);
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

async function readRecord(
	directory: ManagedDirectory,
	name: string,
	scope: LockScope,
	read: TreeReadIo,
	metadata: EnvelopeRecordMetadataIo,
): Promise<CheckedEnvelopeRecord> {
	const path = join(directory.path, name);
	const verify = await directory.file(name);
	if (!verify) {
		throw new VersionEnvelopeError("ambiguous", path);
	}
	const before = await metadata.lstat(path);
	if (before.size > ENVELOPE_EVIDENCE_BYTES) {
		throw new VersionEnvelopeError("corrupt", path);
	}
	checkTreeCancellation(path, scope.signal);
	const handle = await read.openRead(path);
	const original = await withClosedHandle(handle, async () => {
		requireSameFile(path, before, await metadata.stat(handle));
		const bytes = await readBounded(handle, before.size);
		if (bytes.byteLength !== before.size) {
			throw new VersionEnvelopeError("corrupt", path);
		}
		requireSameFile(path, before, await metadata.stat(handle));
		try {
			const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
			return { value: parsed, digest: byteDigest(bytes) };
		} catch (error) {
			throw new VersionEnvelopeError("corrupt", path, errorCause(error));
		}
	});
	const checkIdentity = async () => {
		await verify();
		requireSameFile(path, before, await metadata.lstat(path));
		checkTreeCancellation(path, scope.signal);
	};
	await checkIdentity();
	const check = async () => {
		await checkIdentity();
		const reader = await read.openRead(path);
		await withClosedHandle(reader, async () => {
			requireSameFile(path, before, await metadata.stat(reader));
			const bytes = await readBounded(reader, before.size);
			if (bytes.byteLength !== before.size || byteDigest(bytes) !== original.digest) {
				throw new TreeVerificationError(path);
			}
			requireSameFile(path, before, await metadata.stat(reader));
		});
		await checkIdentity();
	};
	return { value: original.value, verify: check };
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
