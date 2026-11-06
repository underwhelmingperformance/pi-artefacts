/// <reference lib="esnext.error" />

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

import { parseIdentifier, parseVersionRef } from "../api/identifiers.ts";
import type {
	ArtefactId,
	BindingSnapshot,
	DraftSnapshot,
	FeedbackDestination,
	FileInfo,
	Format,
	IdentifierTypes,
	OperationId,
	RegistryStatus,
	VersionInfo,
	VersionRef,
} from "../api/types.ts";
import { normaliseFilePath } from "./file-path.ts";
import { arrayValues, fixedDataFields, InputValidationError, requireWellFormedText } from "./input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS } from "./owned-files.ts";
import { StorageRecordError } from "./storage-errors.ts";

export interface StorageIdentity {
	readonly schemaVersion: 1;
	readonly storageId: string;
}

export interface OperationKey {
	readonly storageId: string;
	readonly sessionId: string;
	readonly consumerId: string;
	readonly operationId: OperationId;
}

export interface AllocationClaim {
	readonly schemaVersion: 1;
	readonly ref: VersionRef;
	readonly operation: OperationKey;
}

// The referenced immutable VersionInfo plus this evidence reconstructs the exact
// publication receipt, even after a newer head hides an interrupted journal update.
export interface PublicationEvidence {
	readonly operation: OperationKey;
	readonly requestDigest: string;
	readonly ref: VersionRef;
	readonly binding: BindingSnapshot;
	readonly registry: RegistryStatus;
}

export interface ArtefactManifest {
	readonly schemaVersion: 1;
	readonly storageId: string;
	readonly id: ArtefactId;
	readonly revision: number;
	readonly format: Format;
	readonly title: string;
	readonly description: string;
	readonly workspaceId: string;
	readonly sessionId: string;
	readonly head?: VersionRef;
	readonly versions: readonly VersionInfo[];
	readonly publications: readonly PublicationEvidence[];
}

export interface StorageModelLimits {
	readonly files: number;
	readonly versionBytes: number;
	readonly versions: number;
}

export const DEFAULT_STORAGE_MODEL_LIMITS: StorageModelLimits = Object.freeze({
	...DEFAULT_FILE_INPUT_LIMITS,
	versions: 20,
});

function invalid(message: string): never {
	throw new InputValidationError(message);
}

function checked<Value>(record: string, decode: () => Value): Value {
	try {
		return decode();
	} catch (error) {
		if (!Error.isError(error)) {
			throw new StorageRecordError(record, new Error("Record inspection failed", { cause: error }));
		}
		let storageRecordError = false;
		try {
			storageRecordError = error instanceof StorageRecordError;
		} catch {
			// Native errors can have prototype chains that throw during classification.
		}
		if (storageRecordError) {
			throw error;
		}
		throw new StorageRecordError(record, error);
	}
}

function fields(
	value: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): ReadonlyMap<string, unknown> {
	const shapes: (readonly string[])[] = [required];
	for (const name of optional) {
		const additions = shapes.map((shape) => [...shape, name]);
		shapes.push(...additions);
	}
	return fixedDataFields(value, shapes);
}

function text(value: unknown, maximum = 65_536, nonempty = false): string {
	if (typeof value !== "string" || value.length > maximum) {
		return invalid("Expected bounded text");
	}
	const result = requireWellFormedText(value);
	if (
		Buffer.byteLength(result, "utf8") > maximum ||
		(nonempty && (!result || result.split("").some((character) => (character.codePointAt(0) ?? 0) < 32)))
	) {
		return invalid("Invalid bounded text");
	}
	return result;
}

function scope(value: unknown): string {
	return text(value, 1024, true);
}

function storageId(value: unknown): string {
	const result = text(value, 36, true);
	if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(result)) {
		return invalid("Invalid storage identity");
	}
	return result;
}

function integer(value: unknown, minimum: number): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
		return invalid("Expected a finite safe integer");
	}
	return value;
}

function schema(value: unknown): 1 {
	if (value !== 1) {
		return invalid("Unsupported storage schema version");
	}
	return value;
}

function identifier<Kind extends keyof IdentifierTypes>(kind: Kind, value: unknown): IdentifierTypes[Kind] {
	const result = parseIdentifier(kind, value);
	if (!result.ok) {
		return invalid("Invalid storage identifier");
	}
	return result.value;
}

function versionRef(value: unknown): VersionRef {
	fields(value, ["artefactId", "version"]);
	const result = parseVersionRef(value);
	if (!result.ok) {
		return invalid("Invalid storage version reference");
	}
	return result.value;
}

function digest(value: unknown): string {
	const result = text(value, 64);
	if (!/^[\da-f]{64}$/u.test(result)) {
		return invalid("Invalid SHA-256 digest");
	}
	return result;
}

function sameRef(left: VersionRef, right: VersionRef): boolean {
	return left.artefactId === right.artefactId && left.version === right.version;
}

export function decodeStorageIdentity(value: unknown): StorageIdentity {
	return checked("storage identity", () => {
		const record = fields(value, ["schemaVersion", "storageId"]);
		return { schemaVersion: schema(record.get("schemaVersion")), storageId: storageId(record.get("storageId")) };
	});
}

export function parseOperationKey(value: unknown): OperationKey {
	return checked("operation key", () => {
		const record = fields(value, ["storageId", "sessionId", "consumerId", "operationId"]);
		return {
			storageId: storageId(record.get("storageId")),
			sessionId: scope(record.get("sessionId")),
			consumerId: scope(record.get("consumerId")),
			operationId: identifier("operation", record.get("operationId")),
		};
	});
}

export function operationKeyDigest(value: unknown): string {
	const key = parseOperationKey(value);
	return createHash("sha256")
		.update(
			JSON.stringify(["pi-artefacts:operation:v1", key.storageId, key.sessionId, key.consumerId, key.operationId]),
		)
		.digest("hex");
}

export function decodeAllocationClaim(
	value: unknown,
	expectedStorageId: string,
	expectedRef: VersionRef,
): AllocationClaim {
	return checked("allocation claim", () => {
		const record = fields(value, ["schemaVersion", "ref", "operation"]);
		const operation = parseOperationKey(record.get("operation"));
		const ref = versionRef(record.get("ref"));
		if (operation.storageId !== storageId(expectedStorageId) || !sameRef(ref, versionRef(expectedRef))) {
			return invalid("Allocation scope does not match its location");
		}
		return { schemaVersion: schema(record.get("schemaVersion")), ref, operation };
	});
}

function fileInventory(value: unknown, limits: StorageModelLimits): readonly FileInfo[] {
	const entries = arrayValues(value, limits.files);
	if (entries.length === 0) {
		return invalid("Published versions require a nonempty file inventory");
	}
	const paths = new Set<string>();
	const directories = new Set<string>();
	let bytes = 0;
	return entries.map((entry) => {
		const record = fields(entry, ["path", "mediaType", "bytes", "sha256"]);
		const path = normaliseFilePath(record.get("path"));
		if (path !== record.get("path")) {
			return invalid("Disk inventories require canonical relative paths");
		}
		const segments = path.split("/");
		segments.pop();
		let ancestor = "";
		for (const segment of segments) {
			ancestor = ancestor ? `${ancestor}/${segment}` : segment;
			if (paths.has(ancestor)) {
				return invalid("A file is also a directory");
			}
			directories.add(ancestor);
		}
		if (paths.has(path) || directories.has(path)) {
			return invalid("Conflicting inventory paths");
		}
		paths.add(path);
		const size = integer(record.get("bytes"), 0);
		if (size > limits.versionBytes - bytes) {
			return invalid("Version inventory exceeds its byte limit");
		}
		bytes += size;
		return {
			path,
			mediaType: text(record.get("mediaType"), 256, true),
			bytes: size,
			sha256: digest(record.get("sha256")),
		};
	});
}

function versionInfo(value: unknown, limits: StorageModelLimits): VersionInfo {
	const record = fields(value, [
		"ref",
		"title",
		"versionDescription",
		"createdAt",
		"sha256",
		"files",
		"libraryBundleId",
	]);
	const createdAt = text(record.get("createdAt"), 32, true);
	if (
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(createdAt) ||
		!Number.isFinite(Date.parse(createdAt)) ||
		new Date(createdAt).toISOString() !== createdAt
	) {
		return invalid("Invalid version timestamp");
	}
	return {
		ref: versionRef(record.get("ref")),
		title: text(record.get("title")),
		versionDescription: text(record.get("versionDescription")),
		createdAt,
		sha256: digest(record.get("sha256")),
		files: fileInventory(record.get("files"), limits),
		libraryBundleId: digest(record.get("libraryBundleId")),
	};
}

function feedback(value: unknown): FeedbackDestination {
	const record = fields(value, ["kind", "sessionId", "bindingId"], ["consumerId"]);
	const sessionId = scope(record.get("sessionId"));
	const bindingId = identifier("binding", record.get("bindingId"));
	if (record.get("kind") === "pi" && !record.has("consumerId")) {
		return { kind: "pi", sessionId, bindingId };
	}
	if (record.get("kind") === "consumer" && record.has("consumerId")) {
		return { kind: "consumer", sessionId, bindingId, consumerId: scope(record.get("consumerId")) };
	}
	return invalid("Invalid feedback destination");
}

function draftSnapshot(value: unknown): DraftSnapshot {
	const record = fields(value, ["id", "directory", "entryFile"], ["sourceVersion"]);
	const directory = text(record.get("directory"), 4096, true);
	const entryFile = record.get("entryFile");
	if (!isAbsolute(directory) || directory.includes("\0") || entryFile !== "index.html") {
		return invalid("Invalid draft snapshot");
	}
	return {
		id: identifier("draft", record.get("id")),
		directory,
		entryFile,
		...(record.has("sourceVersion") ? { sourceVersion: versionRef(record.get("sourceVersion")) } : {}),
	};
}

function bindingSnapshot(value: unknown): BindingSnapshot {
	const record = fields(value, ["id", "artefactId", "generation", "feedback"], ["selectedVersion", "draft"]);
	const id = identifier("binding", record.get("id"));
	const artefactId = identifier("artefact", record.get("artefactId"));
	const destination = feedback(record.get("feedback"));
	const selectedVersion = record.has("selectedVersion") ? versionRef(record.get("selectedVersion")) : undefined;
	const draft = record.has("draft") ? draftSnapshot(record.get("draft")) : undefined;
	if (
		destination.bindingId !== id ||
		(selectedVersion && selectedVersion.artefactId !== artefactId) ||
		(draft?.sourceVersion && draft.sourceVersion.artefactId !== artefactId)
	) {
		return invalid("Binding receipt contains inconsistent identities");
	}
	return {
		id,
		artefactId,
		generation: identifier("generation", record.get("generation")),
		feedback: destination,
		...(selectedVersion ? { selectedVersion } : {}),
		...(draft ? { draft } : {}),
	};
}

function registryStatus(value: unknown): RegistryStatus {
	const record = fixedDataFields(value, [
		["status", "recordId", "persistence"],
		["status", "recordId", "reason"],
	]);
	const recordId = scope(record.get("recordId"));
	if (record.get("status") === "recorded" && record.get("persistence") === "session-managed" && !record.has("reason")) {
		return { status: "recorded", recordId, persistence: "session-managed" };
	}
	const reason = record.get("reason");
	if (
		record.get("status") === "pending" &&
		!record.has("persistence") &&
		(reason === "transition" || reason === "stale-branch" || reason === "append-failed")
	) {
		return { status: "pending", recordId, reason };
	}
	return invalid("Invalid registry receipt");
}

function publicationEvidence(value: unknown, expectedStorageId: string): PublicationEvidence {
	const record = fields(value, ["operation", "requestDigest", "ref", "binding", "registry"]);
	const operation = parseOperationKey(record.get("operation"));
	const ref = versionRef(record.get("ref"));
	const binding = bindingSnapshot(record.get("binding"));
	if (operation.storageId !== expectedStorageId || !binding.selectedVersion || !sameRef(binding.selectedVersion, ref)) {
		return invalid("Publication evidence has inconsistent scope or selection");
	}
	return {
		operation,
		requestDigest: digest(record.get("requestDigest")),
		ref,
		binding,
		registry: registryStatus(record.get("registry")),
	};
}

function modelLimits(value: StorageModelLimits): StorageModelLimits {
	const record = fields(value, ["files", "versionBytes", "versions"]);
	return {
		files: integer(record.get("files"), 1),
		versionBytes: integer(record.get("versionBytes"), 1),
		versions: integer(record.get("versions"), 1),
	};
}

export function decodeArtefactManifest(
	value: unknown,
	expectedStorageId: string,
	expectedArtefactId: ArtefactId,
	limits: StorageModelLimits = DEFAULT_STORAGE_MODEL_LIMITS,
): ArtefactManifest {
	return checked("artefact manifest", () => {
		const bounded = modelLimits(limits);
		const record = fields(
			value,
			[
				"schemaVersion",
				"storageId",
				"id",
				"revision",
				"format",
				"title",
				"description",
				"workspaceId",
				"sessionId",
				"versions",
				"publications",
			],
			["head"],
		);
		const id = identifier("artefact", record.get("id"));
		const store = storageId(record.get("storageId"));
		const format = record.get("format");
		if (
			id !== identifier("artefact", expectedArtefactId) ||
			store !== storageId(expectedStorageId) ||
			format !== "html"
		) {
			return invalid("Manifest scope or format does not match its location");
		}
		const versions = arrayValues(record.get("versions"), bounded.versions).map((entry) => versionInfo(entry, bounded));
		const publications = arrayValues(record.get("publications"), bounded.versions).map((entry) =>
			publicationEvidence(entry, store),
		);
		const head = record.has("head") ? versionRef(record.get("head")) : undefined;
		const title = text(record.get("title"));
		const numbers = new Set(versions.map((version) => version.ref.version));
		const operations = new Set(publications.map((publication) => operationKeyDigest(publication.operation)));
		const published = new Set(publications.map((publication) => publication.ref.version));
		if (
			numbers.size !== versions.length ||
			published.size !== versions.length ||
			operations.size !== publications.length ||
			publications.length !== versions.length ||
			versions.some((version) => version.ref.artefactId !== id) ||
			publications.some((publication) => publication.ref.artefactId !== id || !numbers.has(publication.ref.version))
		) {
			return invalid("Manifest versions and permanent operation evidence disagree");
		}
		if (
			(versions.length === 0 && head !== undefined) ||
			(versions.length > 0 &&
				(!head ||
					head.artefactId !== id ||
					head.version !== Math.max(...numbers) ||
					versions.find((version) => sameRef(version.ref, head))?.title !== title))
		) {
			return invalid("Manifest head does not match published versions");
		}
		return {
			schemaVersion: schema(record.get("schemaVersion")),
			storageId: store,
			id,
			revision: integer(record.get("revision"), 0),
			format,
			title,
			description: text(record.get("description")),
			workspaceId: scope(record.get("workspaceId")),
			sessionId: scope(record.get("sessionId")),
			...(head ? { head } : {}),
			versions,
			publications,
		};
	});
}
