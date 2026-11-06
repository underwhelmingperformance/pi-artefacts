import { basename, join } from "node:path";

import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import type { CaptureInventory } from "../domain/capture-inventory.ts";
import { InputLimitError, InputValidationError } from "../domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS, parseFileInputLimits } from "../domain/owned-files.ts";
import type { FileInputLimits } from "../domain/owned-files.ts";
import { decodeAllocationClaim, operationKeyDigest } from "../domain/storage-model.ts";
import type { AllocationClaim, OperationKey } from "../domain/storage-model.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { errorCause, StorageIoError } from "./errors.ts";
import { FileTreeDestination } from "./file-tree.ts";
import type { FileTreeIo } from "./file-tree.ts";
import type { LockScope } from "./kernel-lock.ts";
import { ManagedDirectory, ManagedEntryLimitError } from "./managed-descendants.ts";
import { SealedCaptures, sealedCaptureInfo } from "./sealed-captures.ts";
import type { SealedCaptureInfo } from "./sealed-captures.ts";
import { byteDigest, mapDrained, readBounded, withClosedHandle, writeComplete } from "./sealed-tree-io.ts";
import { checkTreeCancellation, requireSameFile, TreeVerificationError, verifySealedTree } from "./sealed-tree.ts";
import type { TreeReadIo } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";
import { VERSION_ALLOCATION_LIMITS } from "./version-allocations.ts";
import {
	checkEnvelopeEvidence,
	ENVELOPE_EVIDENCE_BYTES,
	envelopeClaim,
	EnvelopeRecordReader,
	VersionEnvelopeError,
} from "./version-envelope-evidence.ts";
import type {
	EnvelopeEvidence,
	EnvelopeRecordDependencies,
	VersionInstallationInfo,
} from "./version-envelope-evidence.ts";
import {
	nodeVersionEnvelopeRead,
	nodeVersionEnvelopeSourceMetadata,
	nodeVersionEnvelopeWriter,
} from "./version-envelope-io.ts";
import type { VersionEnvelopeSourceMetadataIo, VersionEnvelopeWriter } from "./version-envelope-io.ts";

export { VersionEnvelopeError } from "./version-envelope-evidence.ts";
export type { VersionInstallationInfo } from "./version-envelope-evidence.ts";

const preparationToken = Symbol("version preparation");

export interface VersionPreparationInfo extends CaptureInventory {
	readonly operation: OperationKey;
	readonly directory: string;
}

class Preparation {
	readonly #info: VersionPreparationInfo;
	readonly #root: string;
	readonly #directory: ManagedDirectory;
	constructor(token: symbol, root: string, directory: ManagedDirectory, info: VersionPreparationInfo) {
		if (token !== preparationToken) {
			throw new InputValidationError("Expected verified preparation evidence.");
		}
		this.#root = root;
		this.#directory = directory;
		this.#info = info;
		Object.freeze(this);
	}
	static checked(value: unknown): Preparation {
		if (typeof value !== "object" || value === null || !(#info in value)) {
			throw new InputValidationError("Expected a prepared version capability.");
		}
		return value;
	}
	static infoOf(value: unknown): VersionPreparationInfo {
		const info = Preparation.checked(value).#info;
		return {
			...info,
			operation: { ...info.operation },
			files: info.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
		};
	}
	static directoryOf(value: unknown, root: string): ManagedDirectory {
		const preparation = Preparation.checked(value);
		if (preparation.#root !== root) {
			throw new InputValidationError("Preparation belongs to another store.");
		}
		return preparation.#directory;
	}
}

export type PreparedVersion = Preparation;

export function versionPreparationInfo(value: unknown): VersionPreparationInfo {
	return Preparation.infoOf(value);
}

export type VersionEnvelopeInspection =
	| { readonly status: "missing" }
	| { readonly status: "intent" | "payload" | "installed"; readonly info: VersionInstallationInfo };

async function versionsDirectory(root: StoreRoot, claim: AllocationClaim): Promise<ManagedDirectory> {
	const ancestor = await ManagedDirectory.admit(root.path);
	const artefacts = await ancestor.child(basename(root.paths.artefacts));
	const artefact = await artefacts.child(claim.ref.artefactId);
	return artefact.child("versions");
}

async function checkPermanentClaim(
	root: StoreRoot,
	claim: AllocationClaim,
	scope: LockScope,
	records: EnvelopeRecordReader,
): Promise<void> {
	const ancestor = await ManagedDirectory.admit(root.path);
	const artefacts = await ancestor.child(basename(root.paths.artefacts));
	const artefact = await artefacts.child(claim.ref.artefactId);
	const allocations = await artefact.child("allocations");
	const name = basename(root.allocationPath(claim.ref));
	const record = await records.read(allocations, name, scope);
	const stored = decodeAllocationClaim(record.value, root.identity.storageId, claim.ref);
	await record.verify();
	if (operationKeyDigest(stored.operation) !== operationKeyDigest(claim.operation)) {
		throw new VersionEnvelopeError("mismatch", root.allocationPath(claim.ref));
	}
}

function expectedEvidence(info: VersionPreparationInfo, claim: AllocationClaim): EnvelopeEvidence {
	if (operationKeyDigest(info.operation) !== operationKeyDigest(claim.operation)) {
		throw new VersionEnvelopeError("mismatch", info.directory);
	}
	return {
		schemaVersion: 1,
		ref: claim.ref,
		operation: claim.operation,
		files: info.files,
		totalBytes: info.totalBytes,
		digest: info.digest,
	};
}

function installationInfo(path: string, evidence: EnvelopeEvidence): VersionInstallationInfo {
	return {
		directory: path,
		ref: { ...evidence.ref },
		operation: { ...evidence.operation },
		files: evidence.files.map((file) => ({ ...file })),
		totalBytes: evidence.totalBytes,
		digest: evidence.digest,
	};
}

async function removePreparation(directory: ManagedDirectory, writer: VersionEnvelopeWriter): Promise<void> {
	await directory.verify();
	await writer.removePreparation(directory.path);
}

async function failPreparation(
	directory: ManagedDirectory,
	primary: Readonly<Error>,
	writer: VersionEnvelopeWriter,
): Promise<never> {
	const [cleanup] = await Promise.allSettled([removePreparation(directory, writer)]);
	if (cleanup.status === "rejected") {
		throw new AggregateError([primary, errorCause(cleanup.reason)], "Version preparation and cleanup failed", {
			cause: primary,
		});
	}
	throw errorCause(primary);
}

export interface VersionEnvelopeDependencies {
	readonly destination?: FileTreeIo;
	readonly payloadRead?: TreeReadIo;
	readonly sourceMetadata?: VersionEnvelopeSourceMetadataIo;
	readonly writer?: VersionEnvelopeWriter;
	readonly records?: EnvelopeRecordDependencies;
}

/**
 * The caller retains this store's lifetime admission and operation serialisation throughout.
 * Call prepare() outside global, binding and artefact commit locks. Call install() and inspect() only inside
 * VersionAllocations.run with the matching claim, after acquiring any required outer locks in order.
 * This component does not enter lifetime admission, acquire outer locks, publish versions or call fsync.
 * A crash after exclusive mkdir but before a complete intent.json leaves an ambiguous root. It is never adopted or removed.
 */
export class VersionEnvelopes {
	readonly #root: StoreRoot;
	readonly #limits: FileInputLimits;
	readonly #destination: FileTreeIo | undefined;
	readonly #payloadRead: TreeReadIo;
	readonly #sourceMetadata: VersionEnvelopeSourceMetadataIo;
	readonly #writer: VersionEnvelopeWriter;
	readonly #records: EnvelopeRecordReader;
	constructor(
		root: StoreRoot,
		limits: unknown = DEFAULT_FILE_INPUT_LIMITS,
		dependencies: VersionEnvelopeDependencies = {},
	) {
		this.#root = root;
		this.#limits = parseFileInputLimits(limits);
		this.#destination = dependencies.destination;
		this.#payloadRead = dependencies.payloadRead ?? nodeVersionEnvelopeRead;
		this.#sourceMetadata = dependencies.sourceMetadata ?? nodeVersionEnvelopeSourceMetadata;
		this.#writer = dependencies.writer ?? nodeVersionEnvelopeWriter;
		this.#records = new EnvelopeRecordReader(dependencies.records);
	}

	prepare(capture: unknown, admission: LockScope): Promise<PreparedVersion> {
		const info = sealedCaptureInfo(capture);
		this.#root.operationPaths(info.operation);
		parseCaptureInventory(info.files, this.#limits);
		return admission.track(() => this.#prepare(info, admission));
	}

	install(prepared: unknown, value: unknown, scope: LockScope): Promise<VersionInstallationInfo> {
		const source = Preparation.directoryOf(prepared, this.#root.path);
		const info = versionPreparationInfo(prepared);
		this.#root.operationPaths(info.operation);
		parseCaptureInventory(info.files, this.#limits);
		const claim = envelopeClaim(value, this.#root.identity.storageId);
		const expected = expectedEvidence(info, claim);
		const data = new TextEncoder().encode(JSON.stringify(expected));
		if (data.byteLength > ENVELOPE_EVIDENCE_BYTES) {
			throw new InputLimitError("canonicalBytes", ENVELOPE_EVIDENCE_BYTES, data.byteLength);
		}
		return scope.track(() => this.#install(source, claim, expected, data, scope));
	}

	inspect(capture: unknown, value: unknown, scope: LockScope): Promise<VersionEnvelopeInspection> {
		const info = sealedCaptureInfo(capture);
		this.#root.operationPaths(info.operation);
		parseCaptureInventory(info.files, this.#limits);
		const claim = envelopeClaim(value, this.#root.identity.storageId);
		const expected = expectedEvidence(info, claim);
		return scope.track(async () => {
			await checkPermanentClaim(this.#root, claim, scope, this.#records);
			return this.#inspect(await versionsDirectory(this.#root, claim), expected, scope);
		});
	}

	async #prepare(info: SealedCaptureInfo, scope: LockScope): Promise<PreparedVersion> {
		// The outer tracked promise includes both awaited opens; do not register more work after the callback returns.
		const captureScope: LockScope = { signal: scope.signal, track: (use) => Promise.try(use) };
		const reopened = await new SealedCaptures(this.#root, this.#limits).open(info.operation, captureScope);
		const original = sealedCaptureInfo(reopened);
		if (original.digest !== info.digest) {
			throw new VersionEnvelopeError("mismatch", original.directory);
		}
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		const temporary = await ancestor.child(basename(this.#root.paths.temporary));
		checkTreeCancellation(temporary.path, scope.signal);
		const path = await this.#writer.createPreparation(join(temporary.path, "version-"));
		const directory = await temporary.child(basename(path));
		try {
			const destination = new FileTreeDestination(path, this.#destination);
			await mapDrained(info.files, async (file) => {
				checkTreeCancellation(path, scope.signal);
				const source = join(this.#root.operationPaths(info.operation).capture, "files", file.path);
				const before = await this.#sourceMetadata.lstat(source);
				const handle = await this.#payloadRead.openRead(source);
				await withClosedHandle(handle, async () => {
					requireSameFile(source, before, await this.#sourceMetadata.stat(handle));
					const bytes = await readBounded(handle, file.bytes);
					if (bytes.byteLength !== file.bytes || byteDigest(bytes) !== file.sha256) {
						throw new TreeVerificationError(source);
					}
					requireSameFile(source, before, await this.#sourceMetadata.stat(handle));
					const output = await destination.openFile(file.path);
					await withClosedHandle(output, () => writeComplete(output, bytes));
				});
			});
			await verifySealedTree(directory, info.files, this.#limits, scope.signal, this.#payloadRead);
			const checked = await new SealedCaptures(this.#root, this.#limits).open(info.operation, captureScope);
			if (sealedCaptureInfo(checked).digest !== info.digest) {
				throw new VersionEnvelopeError("mismatch", original.directory);
			}
			return new Preparation(preparationToken, this.#root.path, directory, { ...info, directory: path });
		} catch (error) {
			return failPreparation(directory, errorCause(error), this.#writer);
		}
	}

	async #inspect(
		versions: ManagedDirectory,
		expected: EnvelopeEvidence,
		scope: LockScope,
	): Promise<VersionEnvelopeInspection> {
		const path = join(versions.path, String(expected.ref.version));
		checkTreeCancellation(path, scope.signal);
		const directory = await versions.child(String(expected.ref.version)).catch((error: unknown) => {
			if (error instanceof StorageIoError && hasFileErrorCode(error.cause, "ENOENT")) {
				return;
			}
			throw errorCause(error);
		});
		if (!directory) {
			return { status: "missing" };
		}
		const before = await this.#sourceMetadata.lstat(path);
		const names = await directory.names(4);
		if (
			!names.includes("intent.json") ||
			names.some((name) => !["intent.json", "installed.json", "files"].includes(name))
		) {
			throw new VersionEnvelopeError("ambiguous", path);
		}
		const intent = await this.#records.read(directory, "intent.json", scope);
		checkEnvelopeEvidence(intent.value, expected, path, this.#limits);
		const records = [intent];
		const complete = names.includes("installed.json");
		if (complete) {
			const installed = await this.#records.read(directory, "installed.json", scope);
			checkEnvelopeEvidence(installed.value, expected, path, this.#limits);
			records.push(installed);
		}
		const hasPayload = names.includes("files");
		if (!hasPayload && complete) {
			throw new VersionEnvelopeError("corrupt", path);
		}
		if (hasPayload) {
			await verifySealedTree(
				await directory.child("files"),
				expected.files,
				this.#limits,
				scope.signal,
				this.#payloadRead,
			);
		}
		await mapDrained(records, (record) => record.verify());
		const finalNames = await directory.names(4);
		if (finalNames.length !== names.length || finalNames.some((name) => !names.includes(name))) {
			throw new VersionEnvelopeError("ambiguous", path);
		}
		requireSameFile(path, before, await this.#sourceMetadata.lstat(path));
		if (complete) {
			return { status: "installed", info: installationInfo(path, expected) };
		}
		return { status: hasPayload ? "payload" : "intent", info: installationInfo(path, expected) };
	}

	async #install(
		source: ManagedDirectory,
		claim: AllocationClaim,
		expected: EnvelopeEvidence,
		data: Readonly<Uint8Array>,
		scope: LockScope,
	): Promise<VersionInstallationInfo> {
		await checkPermanentClaim(this.#root, claim, scope, this.#records);
		const versions = await versionsDirectory(this.#root, claim);
		const path = this.#root.versionPath(claim.ref);
		let inspection = await this.#inspect(versions, expected, scope);
		if (inspection.status === "missing") {
			const entries = await versions.names(VERSION_ALLOCATION_LIMITS.entries);
			if (entries.length === VERSION_ALLOCATION_LIMITS.entries) {
				throw new ManagedEntryLimitError(versions.path);
			}
			// Never rename onto this root: Node rename can replace an existing empty directory.
			await Promise.try(() => this.#writer.createEnvelope(path)).catch((error: unknown) => {
				if (hasFileErrorCode(error, "EEXIST")) {
					throw new VersionEnvelopeError("ambiguous", path, errorCause(error));
				}
				throw new StorageIoError(path, errorCause(error));
			});
			const directory = await versions.child(String(claim.ref.version));
			await this.#writeEvidence(directory, "intent.json", data, scope);
			inspection = await this.#inspect(versions, expected, scope);
		}
		if (inspection.status === "intent") {
			await verifySealedTree(source, expected.files, this.#limits, scope.signal, this.#payloadRead);
			const directory = await versions.child(String(claim.ref.version));
			const names = await directory.names(4);
			if (names.length !== 1 || names[0] !== "intent.json") {
				throw new VersionEnvelopeError("ambiguous", path);
			}
			checkTreeCancellation(path, scope.signal);
			await this.#writer.movePayload(source.path, join(path, "files"));
			inspection = await this.#inspect(versions, expected, scope);
		}
		if (inspection.status === "payload") {
			const directory = await versions.child(String(claim.ref.version));
			await this.#writeEvidence(directory, "installed.json", data, scope);
			inspection = await this.#inspect(versions, expected, scope);
		}
		if (inspection.status !== "installed") {
			throw new VersionEnvelopeError("ambiguous", path);
		}
		const remaining = await Promise.try(() => this.#sourceMetadata.lstat(source.path)).catch((error: unknown) => {
			if (hasFileErrorCode(error, "ENOENT")) {
				return;
			}
			throw errorCause(error);
		});
		if (remaining) {
			await verifySealedTree(source, expected.files, this.#limits, scope.signal, this.#payloadRead);
			await removePreparation(source, this.#writer);
		}
		return inspection.info;
	}

	async #writeEvidence(
		directory: ManagedDirectory,
		name: string,
		data: Readonly<Uint8Array>,
		scope: LockScope,
	): Promise<void> {
		checkTreeCancellation(directory.path, scope.signal);
		await directory.verify();
		const handle = await new FileTreeDestination(directory.path, this.#destination).openFile(name);
		await withClosedHandle(handle, () => writeComplete(handle, data));
		await directory.verify();
	}
}
