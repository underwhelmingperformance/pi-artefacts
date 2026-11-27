import { basename, join } from "node:path";

import type { ArtefactId, VersionInfo, VersionRef } from "../api/types.ts";
import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import { parseLibraryBundleId } from "../domain/library-bundle.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { decodeAllocationClaim, decodeArtefactManifest, operationKeyDigest } from "../domain/storage-model.ts";
import type { AllocationClaim, ArtefactManifest } from "../domain/storage-model.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { CheckedJsonRecordReader } from "./checked-json-record.ts";
import { errorCause, StorageIoError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { decodeLibraryBundleDescriptor, LibraryBundleEvidenceError } from "./library-bundle-evidence.ts";
import { DEFAULT_LIBRARY_BUNDLE_LIMITS } from "./library-bundles.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import type { ManagedDirectoryIo } from "./managed-descendants.ts";
import { referenceFailure } from "./reference-fence.ts";
import { checkTreeCancellation } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";
import { VERSION_ALLOCATION_LIMITS } from "./version-allocations.ts";
import { checkEnvelopeEvidence, readEnvelopeRecord, VersionEnvelopeError } from "./version-envelope-evidence.ts";
import type { EnvelopeEvidence } from "./version-envelope-evidence.ts";

export class PublishedReferenceMissingError extends Error {
	override readonly name = "PublishedReferenceMissingError";
	readonly ref: VersionRef;
	constructor(ref: Readonly<VersionRef>, options?: Readonly<ErrorOptions>) {
		super("Version is not a manifest member", options);
		this.ref = { ...ref };
	}
}

const manifestReader = new CheckedJsonRecordReader({
	maximumBytes: VERSION_ALLOCATION_LIMITS.manifestBytes,
	failure: (_kind, path, cause) => new StorageRecordError(path, cause ?? new InputValidationError("Missing manifest")),
});

async function artefactDirectory(
	root: StoreRoot,
	ref: VersionRef,
	io?: ManagedDirectoryIo,
	beforeIo?: () => void,
): Promise<ManagedDirectory> {
	const ancestor = await ManagedDirectory.admit(root.path, io, beforeIo);
	const artefacts = await ancestor.child("artefacts", false, beforeIo);
	return artefacts.child(ref.artefactId, false, beforeIo);
}

export async function readArtefactManifestInDirectory(
	root: StoreRoot,
	artefactId: ArtefactId,
	directory: ManagedDirectory,
	options: { readonly signal?: Readonly<AbortSignal> | undefined },
	beforeIo?: () => void,
): Promise<ArtefactManifest | undefined> {
	const file = await directory.file("manifest.json", beforeIo);
	beforeIo?.();
	if (!file) {
		await directory.verify();
		beforeIo?.();
		return undefined;
	}
	const record = await manifestReader.read(directory, "manifest.json", options);
	const manifest = decodeArtefactManifest(record.value, root.identity.storageId, artefactId, root.modelLimits);
	await record.verify();
	return manifest;
}

export async function readReferenceManifest(
	root: StoreRoot,
	ref: VersionRef,
	options: { readonly signal?: Readonly<AbortSignal> | undefined } = {},
	io?: ManagedDirectoryIo,
): Promise<ArtefactManifest | undefined> {
	const { manifest } = root.artefactPaths(ref.artefactId);
	const beforeIo = () => {
		checkTreeCancellation(manifest, options.signal);
	};
	const directory = await artefactDirectory(root, ref, io, beforeIo);
	return readArtefactManifestInDirectory(root, ref.artefactId, directory, options, beforeIo);
}

/** No manifest means no published inventory; unpublished creation facts live in canonical operations. */
export async function readArtefactManifest(
	root: StoreRoot,
	artefactId: ArtefactId,
	options: { readonly signal?: Readonly<AbortSignal> | undefined } = {},
): Promise<ArtefactManifest | undefined> {
	const ancestor = await ManagedDirectory.admit(root.path);
	const artefacts = await ancestor.child("artefacts");
	const directory = await artefacts.child(artefactId).catch(async (error: unknown) => {
		if (
			error instanceof StorageIoError &&
			error.path === join(artefacts.path, artefactId) &&
			hasFileErrorCode(error.cause, "ENOENT")
		) {
			await artefacts.verify();
			return;
		}
		throw errorCause(error);
	});
	return directory ? readArtefactManifestInDirectory(root, artefactId, directory, options) : undefined;
}

export async function readPermanentReferenceClaim(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
	beforeIo?: () => void,
): Promise<AllocationClaim> {
	const artefact = await artefactDirectory(root, ref, undefined, beforeIo);
	const directory = await artefact.child("allocations", false, beforeIo);
	const record = await readEnvelopeRecord(directory, basename(root.allocationPath(ref)), scope);
	const claim = decodeAllocationClaim(record.value, root.identity.storageId, ref);
	await record.verify();
	return claim;
}

export async function checkPermanentReferenceClaim(
	root: StoreRoot,
	claim: AllocationClaim,
	scope: LockScope,
	beforeIo?: () => void,
): Promise<void> {
	const stored = await readPermanentReferenceClaim(root, claim.ref, scope, beforeIo);
	if (operationKeyDigest(stored.operation) !== operationKeyDigest(claim.operation)) {
		throw new VersionEnvelopeError("mismatch", root.allocationPath(claim.ref));
	}
}

async function checkedEnvelope(
	root: StoreRoot,
	directory: ManagedDirectory,
	expected: EnvelopeEvidence,
	scope: LockScope,
	inspectionSignal?: Readonly<AbortSignal>,
): Promise<void> {
	const checkCancellation = () => {
		checkTreeCancellation(directory.path, inspectionSignal);
	};
	const names = await directory.names(4, checkCancellation);
	if (names.length !== 3 || !["intent.json", "installed.json", "files"].every((name) => names.includes(name))) {
		throw new VersionEnvelopeError("ambiguous", directory.path);
	}
	const intent = await readEnvelopeRecord(directory, "intent.json", scope);
	const installed = await readEnvelopeRecord(directory, "installed.json", scope);
	checkEnvelopeEvidence(intent.value, expected, directory.path, root.fileLimits);
	checkEnvelopeEvidence(installed.value, expected, directory.path, root.fileLimits);
	const payload = await directory.child("files", false, checkCancellation);
	await intent.verify();
	await installed.verify();
	checkCancellation();
	await payload.verify();
	checkCancellation();
	await directory.verify();
	const finalNames = await directory.names(4, checkCancellation);
	if (finalNames.length !== names.length || finalNames.some((name) => !names.includes(name))) {
		throw new VersionEnvelopeError("ambiguous", directory.path);
	}
}

async function checkBundleMetadata(
	root: StoreRoot,
	version: VersionInfo,
	scope: LockScope,
	io: ManagedDirectoryIo | undefined,
	beforeIo: () => void,
): Promise<void> {
	const id = parseLibraryBundleId(version.libraryBundleId);
	const ancestor = await ManagedDirectory.admit(root.path, io, beforeIo);
	const libraries = await ancestor.child("libraries", false, beforeIo);
	const directory = await libraries.child(id, false, beforeIo).catch((error: unknown) => {
		if (error instanceof StorageIoError && hasFileErrorCode(error.cause, "ENOENT")) {
			throw new LibraryBundleEvidenceError("missing", `${libraries.path}/${id}`, error);
		}
		throw errorCause(error);
	});
	const checkCancellation = () => {
		checkTreeCancellation(directory.path, scope.signal);
	};
	const names = await directory.names(3, checkCancellation);
	if (names.length !== 2 || !names.includes("files") || !names.includes("sealed.json")) {
		throw new LibraryBundleEvidenceError("unsealed", directory.path);
	}
	const reader = new CheckedJsonRecordReader({
		maximumBytes: DEFAULT_LIBRARY_BUNDLE_LIMITS.descriptorBytes,
		failure: (kind, path, cause) =>
			new LibraryBundleEvidenceError(kind === "missing" ? "unsealed" : "corrupt", path, cause),
	});
	const seal = await reader.read(directory, "sealed.json", scope);
	decodeLibraryBundleDescriptor(seal.value, id, directory.path, {
		files: DEFAULT_LIBRARY_BUNDLE_LIMITS.files,
		versionBytes: DEFAULT_LIBRARY_BUNDLE_LIMITS.versionBytes,
	});
	const payload = await directory.child("files", false, checkCancellation);
	await seal.verify();
	checkCancellation();
	await payload.verify();
	checkCancellation();
	await directory.verify();
	const finalNames = await directory.names(3, checkCancellation);
	if (finalNames.length !== names.length || finalNames.some((name) => !names.includes(name))) {
		throw new LibraryBundleEvidenceError("unsealed", directory.path);
	}
}

async function verifyNoInstalledVersion(
	root: StoreRoot,
	ref: VersionRef,
	directory: ManagedDirectory,
	scope: LockScope,
	beforeIo: () => void,
): Promise<void> {
	const versions = await directory.child("versions", false, beforeIo);
	const names = await versions.names(VERSION_ALLOCATION_LIMITS.entries, beforeIo);
	if (names.length > 0) {
		throw new StorageRecordError(
			"published reference",
			new InputValidationError("Missing manifest with version installation evidence"),
		);
	}
	const allocations = await directory.child("allocations", false, beforeIo);
	if (await allocations.file(basename(root.allocationPath(ref)), beforeIo)) {
		await readPermanentReferenceClaim(root, ref, scope, beforeIo);
	}
}

async function readManifestCheckingAbsentEvidence(
	root: StoreRoot,
	ref: VersionRef,
	directory: ManagedDirectory,
	scope: LockScope,
	beforeIo: () => void,
): Promise<ArtefactManifest | undefined> {
	const manifest = await readArtefactManifestInDirectory(root, ref.artefactId, directory, scope, beforeIo);
	if (manifest) {
		return manifest;
	}
	// Installation precedes the manifest commit. Exclude cooperating installers before inspecting absence;
	// an unlisted envelope cannot prove publication, but it prevents treating a lost manifest as genuine absence.
	const ancestor = await ManagedDirectory.admit(root.path, undefined, beforeIo);
	const locks = await ancestor.child("locks", false, beforeIo);
	const name = basename(root.artefactPaths(ref.artefactId).lock);
	const prior = await locks.file(name, beforeIo);
	const lock = await root.locks.acquire(`${locks.path}/${name}`, scope.signal ? { signal: scope.signal } : {});
	const [result] = await Promise.allSettled([
		Promise.try(async () => {
			await prior?.();
			const verify = await locks.file(name, beforeIo);
			if (!verify) {
				throw new UnsafeStoreEntryError(locks.path);
			}
			const value = await lock.run(async (inspectionScope) => {
				const current = await readArtefactManifestInDirectory(
					root,
					ref.artefactId,
					directory,
					inspectionScope,
					beforeIo,
				);
				if (current === undefined) {
					await verifyNoInstalledVersion(root, ref, directory, inspectionScope, beforeIo);
				}
				return current;
			}, scope.signal);
			await verify();
			return value;
		}),
	]);
	try {
		await lock.close();
	} catch (error) {
		if (result.status === "rejected") {
			throw referenceFailure(result.reason, error, "Absent manifest inspection and artefact lock release failed");
		}
		throw errorCause(error);
	}
	if (result.status === "rejected") {
		throw errorCause(result.reason);
	}
	return result.value;
}

interface PublishedReferenceEvidence {
	readonly version: VersionInfo;
	readonly manifest: ArtefactManifest;
}

/** Bounded metadata consistency only: neither authored payload nor bundle content is rehashed here. */
export async function checkedPublishedReference(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
	io?: ManagedDirectoryIo,
): Promise<VersionInfo> {
	const { version } = await readPublishedReferenceMetadata(root, ref, scope, "verify-absence", io);
	return version;
}

export function checkedPublishedReferenceEvidence(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
): Promise<PublishedReferenceEvidence> {
	return readPublishedReferenceMetadata(root, ref, scope, "verify-absence");
}

/** A selected published version requires a manifest; never take an absence-inspection lock under the writer fence. */
export async function checkedSelectedPublishedReference(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
	io?: ManagedDirectoryIo,
): Promise<VersionInfo> {
	const { version } = await checkedSelectedPublishedReferenceEvidence(root, ref, scope, io);
	return version;
}

export function checkedSelectedPublishedReferenceEvidence(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
	io?: ManagedDirectoryIo,
): Promise<PublishedReferenceEvidence> {
	return readPublishedReferenceMetadata(root, ref, scope, "require-manifest", io);
}

async function readPublishedReferenceMetadata(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
	manifestRead: "verify-absence" | "require-manifest",
	io?: ManagedDirectoryIo,
): Promise<PublishedReferenceEvidence> {
	const beforeIo = () => {
		checkTreeCancellation(root.path, scope.signal);
	};
	const ancestor = await ManagedDirectory.admit(root.path, io, beforeIo);
	const artefacts = await ancestor.child("artefacts", false, beforeIo);
	const directory = await artefacts.child(ref.artefactId, false, beforeIo).catch(async (error: unknown) => {
		if (
			error instanceof StorageIoError &&
			error.path === `${artefacts.path}/${ref.artefactId}` &&
			hasFileErrorCode(error.cause, "ENOENT")
		) {
			beforeIo();
			await artefacts.verify();
			throw new PublishedReferenceMissingError(ref, { cause: error });
		}
		throw errorCause(error);
	});
	const manifest =
		manifestRead === "verify-absence"
			? await readManifestCheckingAbsentEvidence(root, ref, directory, scope, beforeIo)
			: await readArtefactManifestInDirectory(root, ref.artefactId, directory, scope, beforeIo);
	const version = manifest?.versions.find((entry) => sameReference(entry.ref, ref));
	const publication = manifest?.publications.find((entry) => sameReference(entry.ref, ref));
	if (!version && !publication) {
		throw new PublishedReferenceMissingError(ref);
	}
	if (!manifest || !version || !publication) {
		throw new StorageRecordError("published reference", new InputValidationError("Version is not a manifest member"));
	}
	const claim = { schemaVersion: 1, ref, operation: publication.operation } satisfies AllocationClaim;
	await checkPermanentReferenceClaim(root, claim, scope, beforeIo);
	const inventory = parseCaptureInventory(
		version.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
		root.fileLimits,
	);
	if (inventory.digest !== version.sha256) {
		throw new StorageRecordError(
			"published reference",
			new InputValidationError("Authored inventory digest disagrees with version metadata"),
		);
	}
	const artefact = await artefactDirectory(root, ref, io, beforeIo);
	const versions = await artefact.child("versions", false, beforeIo);
	await checkedEnvelope(
		root,
		await versions.child(String(ref.version), false, beforeIo),
		{ schemaVersion: 1, ref, operation: publication.operation, ...inventory },
		scope,
		scope.signal,
	);
	await checkBundleMetadata(root, version, scope, io, beforeIo);
	return { version, manifest };
}

/** Unknown or incomplete target envelopes are not deletion evidence; preserve them and fail closed. */
export async function checkUnlistedReferenceMetadata(
	root: StoreRoot,
	claim: AllocationClaim,
	scope: LockScope,
): Promise<void> {
	const artefact = await artefactDirectory(root, claim.ref);
	const versions = await artefact.child("versions");
	const directory = await versions.child(String(claim.ref.version)).catch((error: unknown) => {
		if (error instanceof StorageIoError && hasFileErrorCode(error.cause, "ENOENT")) {
			return;
		}
		throw errorCause(error);
	});
	if (!directory) {
		return;
	}
	const record = await readEnvelopeRecord(directory, "intent.json", scope);
	const fields = fixedDataFields(record.value, [
		["schemaVersion", "ref", "operation", "files", "totalBytes", "digest"],
	]);
	const inventory = parseCaptureInventory(fields.get("files"), root.fileLimits);
	await checkedEnvelope(
		root,
		directory,
		{ schemaVersion: 1, ref: claim.ref, operation: claim.operation, ...inventory },
		scope,
	);
	await record.verify();
}
