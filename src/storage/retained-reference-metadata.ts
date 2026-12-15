import { join } from "node:path";

import type { VersionInfo, VersionRef } from "../api/types.ts";
import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import { parseLibraryBundleId } from "../domain/library-bundle.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import type { AllocationClaim } from "../domain/storage-model.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { CheckedJsonRecordReader } from "./checked-json-record.ts";
import { errorCause, StorageIoError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { decodeLibraryBundleDescriptor, LibraryBundleEvidenceError } from "./library-bundle-evidence.ts";
import { DEFAULT_LIBRARY_BUNDLE_LIMITS } from "./library-bundles.ts";
import type { ManagedDirectory, ManagedDirectoryIo } from "./managed-descendants.ts";
import { checkTreeCancellation } from "./sealed-tree.ts";
import type { PublishedReference } from "./sqlite-publications.ts";
import type { StoreRoot } from "./store-root.ts";
import { checkEnvelopeEvidence, readEnvelopeRecord, VersionEnvelopeError } from "./version-envelope-evidence.ts";
import type { EnvelopeEvidence } from "./version-envelope-evidence.ts";

export class PublishedReferenceMissingError extends Error {
	override readonly name = "PublishedReferenceMissingError";
	readonly ref: VersionRef;
	constructor(ref: Readonly<VersionRef>, options?: Readonly<ErrorOptions>) {
		super("Version has not been published", options);
		this.ref = { ...ref };
	}
}

async function optionalChild(
	parent: ManagedDirectory,
	name: string,
	beforeIo: () => void,
): Promise<ManagedDirectory | undefined> {
	try {
		return await parent.child(name, false, beforeIo);
	} catch (error) {
		if (
			error instanceof StorageIoError &&
			error.path === join(parent.path, name) &&
			hasFileErrorCode(error.cause, "ENOENT")
		) {
			beforeIo();
			await parent.verify();
			beforeIo();
			return undefined;
		}
		throw errorCause(error);
	}
}

async function installedDirectory(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
	io?: ManagedDirectoryIo,
): Promise<ManagedDirectory | undefined> {
	const beforeIo = () => {
		checkTreeCancellation(root.path, scope.signal);
	};
	const artefact = await optionalChild(root.managedDirectory("artefacts", io), ref.artefactId, beforeIo);
	if (!artefact) {
		return undefined;
	}
	const versions = await optionalChild(artefact, "versions", beforeIo);
	return versions && optionalChild(versions, String(ref.version), beforeIo);
}

export async function readPermanentReferenceClaim(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
): Promise<AllocationClaim> {
	const claim = await root.publications(scope).claim(ref);
	if (!claim) {
		throw new VersionEnvelopeError("ambiguous", root.versionPath(ref));
	}
	return claim;
}

export async function checkPermanentReferenceClaim(
	root: StoreRoot,
	claim: AllocationClaim,
	scope: LockScope,
): Promise<void> {
	const stored = await readPermanentReferenceClaim(root, claim.ref, scope);
	if (operationKeyDigest(stored.operation) !== operationKeyDigest(claim.operation)) {
		throw new VersionEnvelopeError("mismatch", root.versionPath(claim.ref));
	}
}

async function checkedEnvelope(
	root: StoreRoot,
	directory: ManagedDirectory,
	expected: EnvelopeEvidence,
	scope: LockScope,
): Promise<void> {
	const checkCancellation = () => {
		checkTreeCancellation(directory.path, scope.signal);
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
	const libraries = root.managedDirectory("libraries", io);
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

export async function checkedPublishedReference(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
	io?: ManagedDirectoryIo,
): Promise<VersionInfo> {
	const { version } = await checkedSelectedPublishedReferenceEvidence(root, ref, scope, io);
	return version;
}

/** Checks the version envelope and bundle descriptor without rehashing their payloads. */
export async function checkedSelectedPublishedReferenceEvidence(
	root: StoreRoot,
	ref: VersionRef,
	scope: LockScope,
	io?: ManagedDirectoryIo,
): Promise<PublishedReference> {
	const beforeIo = () => {
		checkTreeCancellation(root.path, scope.signal);
	};
	beforeIo();
	const store = root.publications(scope);
	const evidence = await store.publishedReference(ref);
	if (!evidence) {
		beforeIo();
		if (!(await store.claim(ref)) && (await installedDirectory(root, ref, scope, io))) {
			throw new StorageRecordError(
				"published reference",
				new InputValidationError("Installed version has no publication reservation"),
			);
		}
		throw new PublishedReferenceMissingError(ref);
	}
	const { version, publication } = evidence;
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
	const directory = await installedDirectory(root, ref, scope, io);
	if (!directory) {
		throw new VersionEnvelopeError("ambiguous", root.versionPath(ref));
	}
	await checkedEnvelope(
		root,
		directory,
		{ schemaVersion: 1, ref, operation: publication.operation, ...inventory },
		scope,
	);
	await checkBundleMetadata(root, version, scope, io, beforeIo);
	return evidence;
}

/** Unknown or incomplete target envelopes are not deletion evidence; preserve them and fail closed. */
export async function checkUnlistedReferenceMetadata(
	root: StoreRoot,
	claim: AllocationClaim,
	scope: LockScope,
): Promise<void> {
	const directory = await installedDirectory(root, claim.ref, scope);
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
