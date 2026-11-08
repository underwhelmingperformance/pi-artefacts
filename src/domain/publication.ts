/// <reference lib="esnext.error" />

import { Buffer } from "node:buffer";

import { parseIdentifier } from "../api/identifiers.ts";
import type {
	BindingSnapshot,
	Failure,
	OperationOrigin,
	PublicationReceipt,
	PublishInput,
	RegistryStatus,
	VersionInfo,
} from "../api/types.ts";
import { parseCaptureInventory } from "./capture-inventory.ts";
import { fingerprintOperation } from "./fingerprint.ts";
import { fixedDataFields, InputLimitError, InputValidationError, requireWellFormedText } from "./input-errors.ts";
import { parseLibraryBundleId } from "./library-bundle.ts";
import { OwnedFiles } from "./owned-files.ts";
import { StorageRecordError } from "./storage-errors.ts";
import { decodeBindingSnapshot, decodeVersionInfo, operationKeyDigest, parseOperationKey } from "./storage-model.ts";
import type { OperationKey, StorageModelLimits } from "./storage-model.ts";

export interface InitialArtefact {
	readonly format: "html";
	readonly title: string;
	readonly description: string;
	readonly workspaceId: string;
	readonly sessionId: string;
}

export interface CommittedPublication {
	readonly version: VersionInfo;
	readonly successorBinding: BindingSnapshot;
}

interface PublicationRecordCore {
	readonly schemaVersion: 1;
	readonly kind: "publish";
	readonly operation: OperationKey;
	readonly base_version?: number;
	readonly registry?: RegistryStatus;
	readonly requestDigest: string;
	readonly origin: OperationOrigin;
	readonly binding: BindingSnapshot;
	readonly initialArtefact?: InitialArtefact;
	readonly result: CommittedPublication;
}

export type PublicationRecord = PublicationRecordCore &
	(
		| { readonly state: "reserved" | "capturing" | "committed"; readonly failure?: never }
		| { readonly state: "failed"; readonly failure: PublicationFailure }
	);

export interface PublicationFailure extends Failure {
	readonly code: "conflict" | "source_changed";
	readonly retryable: false;
	readonly operationId: OperationKey["operationId"];
}

export function publicationFailureOutcome(
	operation: OperationKey,
	code: PublicationFailure["code"],
): PublicationFailure {
	return {
		code,
		retryable: false,
		operationId: operation.operationId,
		message:
			code === "conflict"
				? "Publication base version does not match the artefact head"
				: "Publication capture is missing or does not match its sealed inventory",
	};
}

function decodePublicationFailure(value: unknown, operation: OperationKey): PublicationFailure {
	const fields = fixedDataFields(value, [["code", "message", "retryable", "operationId"]]);
	const code = fields.get("code");
	if (code !== "conflict" && code !== "source_changed") {
		throw new InputValidationError("Invalid terminal publication failure");
	}
	const failure = publicationFailureOutcome(operation, code);
	if (fields.get("retryable") !== false || fields.get("operationId") !== operation.operationId) {
		throw new InputValidationError("Invalid terminal publication failure");
	}
	return { ...failure, message: text(fields.get("message")) };
}

export class PublicationFailedError extends Error {
	override readonly name = "PublicationFailedError";
	readonly failure: PublicationFailure;
	constructor(failure: PublicationFailure) {
		super(failure.message);
		this.failure = structuredClone(failure);
	}
}

/** Internal inspection exposes committed content even before a registry attempt can yield a public receipt. */
export type PublicationOperation = {
	readonly kind: "publish";
	readonly operationId: OperationKey["operationId"];
	readonly origin: OperationOrigin;
	readonly requestDigest: string;
	readonly recordId: string;
} & (
	| { readonly status: "pending"; readonly phase: "capturing" }
	| { readonly status: "failed"; readonly error: PublicationFailure }
	| { readonly status: "committed"; readonly result: CommittedPublication; readonly receipt?: PublicationReceipt }
);

export function publicationRecordId(operation: OperationKey): string {
	return `publication-${operationKeyDigest(operation)}`;
}

export function decodePublicationRegistry(value: unknown, operation: OperationKey): RegistryStatus {
	const fields = publicationFields(value, ["status", "recordId"], ["reason", "persistence"]);
	if (fields.get("recordId") !== publicationRecordId(operation)) {
		throw new InputValidationError("Registry outcome does not match publication identity");
	}
	if (fields.get("status") === "recorded" && fields.get("persistence") === "session-managed" && !fields.has("reason")) {
		return { status: "recorded", recordId: publicationRecordId(operation), persistence: "session-managed" };
	}
	const reason = fields.get("reason");
	if (
		fields.get("status") === "pending" &&
		!fields.has("persistence") &&
		(reason === "transition" || reason === "stale-branch" || reason === "append-failed")
	) {
		return { status: "pending", recordId: publicationRecordId(operation), reason };
	}
	throw new InputValidationError("Invalid publication registry outcome");
}

export interface PublicationInput {
	readonly operation: OperationKey;
	readonly origin: OperationOrigin;
	readonly request: Omit<PublishInput, "source">;
	readonly files: OwnedFiles;
	readonly bundleFiles: OwnedFiles;
	readonly bundleDigest: string;
	readonly initialArtefact?: InitialArtefact;
	readonly requestDigest: string;
}

export class PublicationConflictError extends Error {
	override readonly name = "PublicationConflictError";
	readonly kind: "operation" | "head" | "generation";
	constructor(kind: PublicationConflictError["kind"], options?: Readonly<ErrorOptions>) {
		super("Publication conflicts with the admitted operation, head or binding generation", options);
		this.kind = kind;
	}
}

export class PublicationLimitError extends Error {
	override readonly name = "PublicationLimitError";
	readonly maximum: number;
	constructor(maximum: number) {
		super("Published version capacity is full");
		this.maximum = maximum;
	}
}

export function publicationFields(
	value: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): ReadonlyMap<string, unknown> {
	const shapes: (readonly string[])[] = [required];
	for (const name of optional) {
		shapes.push(...shapes.map((shape) => [...shape, name]));
	}
	return fixedDataFields(value, shapes);
}

function text(value: unknown, maximum = 65_536): string {
	if (
		typeof value !== "string" ||
		value.length > maximum ||
		Buffer.byteLength(requireWellFormedText(value)) > maximum
	) {
		throw new InputValidationError("Expected bounded publication text");
	}
	return value;
}

function scopeText(value: unknown): string {
	const result = text(value, 1024);
	if (!result || result.split("").some((character) => (character.codePointAt(0) ?? 0) < 32)) {
		throw new InputValidationError("Expected nonempty publication scope text");
	}
	return result;
}

export interface PublicationScope {
	readonly sessionId: string;
	readonly consumerId: string;
}

export function parsePublicationScope(value: unknown): PublicationScope {
	const fields = fixedDataFields(value, [["sessionId", "consumerId"]]);
	return { sessionId: scopeText(fields.get("sessionId")), consumerId: scopeText(fields.get("consumerId")) };
}

function originOf(value: unknown, operation: OperationKey): OperationOrigin {
	const fields = publicationFields(
		value,
		["sessionId", "consumerId", "bindingId", "bindingGeneration"],
		["anchorEntryId"],
	);
	const bindingId = parseIdentifier("binding", fields.get("bindingId"));
	const generation = parseIdentifier("generation", fields.get("bindingGeneration"));
	if (
		fields.get("sessionId") !== operation.sessionId ||
		fields.get("consumerId") !== operation.consumerId ||
		!bindingId.ok ||
		!generation.ok
	) {
		throw new InputValidationError("Publication origin does not match operation scope");
	}
	return {
		sessionId: operation.sessionId,
		consumerId: operation.consumerId,
		bindingId: bindingId.value,
		bindingGeneration: generation.value,
		...(fields.has("anchorEntryId") ? { anchorEntryId: scopeText(fields.get("anchorEntryId")) } : {}),
	};
}

function initialOf(value: unknown): InitialArtefact {
	const fields = fixedDataFields(value, [["format", "title", "description", "workspaceId", "sessionId"]]);
	const format = fields.get("format");
	if (format !== "html") {
		throw new InputValidationError("Unsupported publication format");
	}
	return {
		format,
		title: text(fields.get("title")),
		description: text(fields.get("description")),
		workspaceId: scopeText(fields.get("workspaceId")),
		sessionId: scopeText(fields.get("sessionId")),
	};
}

/** Own every caller-controlled byte and field synchronously, before admission or queues. */
export function ownPublication(value: unknown, storageId: string, limits: StorageModelLimits): PublicationInput {
	try {
		const fileLimits = { files: limits.files, versionBytes: limits.versionBytes };
		const fields = publicationFields(value, ["operationId", "origin", "request", "bundle"], ["initialArtefact"]);
		const originFields = publicationFields(
			fields.get("origin"),
			["sessionId", "consumerId", "bindingId", "bindingGeneration"],
			["anchorEntryId"],
		);
		const operation = parseOperationKey({
			storageId,
			sessionId: originFields.get("sessionId"),
			consumerId: originFields.get("consumerId"),
			operationId: fields.get("operationId"),
		});
		const origin = originOf(fields.get("origin"), operation);
		const raw = publicationFields(
			fields.get("request"),
			["bindingId", "expectedBindingGeneration", "versionDescription", "source"],
			["base_version", "title"],
		);
		const bindingId = parseIdentifier("binding", raw.get("bindingId"));
		const generation = parseIdentifier("generation", raw.get("expectedBindingGeneration"));
		if (!bindingId.ok || !generation.ok) {
			throw new InputValidationError("Invalid publication binding or expected generation");
		}
		const base = raw.get("base_version");
		if (raw.has("base_version") && (typeof base !== "number" || !Number.isSafeInteger(base) || base < 1)) {
			throw new InputValidationError("Invalid base version");
		}
		const source = fixedDataFields(raw.get("source"), [["kind", "files"]]);
		if (source.get("kind") !== "files") {
			throw new InputValidationError("Publication requires complete files; draft collection is not available");
		}
		const rawFiles = source.get("files");
		const owned = rawFiles instanceof OwnedFiles ? rawFiles : new OwnedFiles(rawFiles, fileLimits);
		parseCaptureInventory(OwnedFiles.inventoryOf(owned), fileLimits);
		const bundle = fixedDataFields(fields.get("bundle"), [["files", "digest"]]);
		const rawBundle = bundle.get("files");
		const bundleFiles = rawBundle instanceof OwnedFiles ? rawBundle : new OwnedFiles(rawBundle);
		const bundleDigest = parseLibraryBundleId(bundle.get("digest"));
		if (parseCaptureInventory(OwnedFiles.inventoryOf(bundleFiles)).digest !== bundleDigest) {
			throw new InputValidationError("Library bundle digest does not match its bytes");
		}
		const initialArtefact = fields.has("initialArtefact") ? initialOf(fields.get("initialArtefact")) : undefined;
		const request = {
			bindingId: bindingId.value,
			expectedBindingGeneration: generation.value,
			versionDescription: text(raw.get("versionDescription")),
			...(typeof base === "number" ? { base_version: base } : {}),
			...(raw.has("title") ? { title: text(raw.get("title")) } : {}),
		};
		const requestDigest = fingerprintOperation(
			"publish",
			{
				request,
				bundleDigest,
			},
			owned,
		);
		return {
			operation,
			origin,
			request,
			files: owned,
			bundleFiles,
			bundleDigest,
			requestDigest,
			...(initialArtefact ? { initialArtefact } : {}),
		};
	} catch (error) {
		let recognised = false;
		if (Error.isError(error)) {
			try {
				recognised =
					error instanceof InputValidationError ||
					error instanceof InputLimitError ||
					error instanceof PublicationConflictError;
			} catch {
				// Prototype inspection must not replace the original failure.
			}
		}
		if (recognised) {
			throw error;
		}
		throw new InputValidationError("Unable to validate publication input", {
			cause: Error.isError(error) ? error : new Error("Input inspection threw a non-Error value", { cause: error }),
		});
	}
}

export function decodePublicationRecord(
	value: unknown,
	expected: OperationKey | undefined,
	limits: StorageModelLimits,
): PublicationRecord {
	try {
		const fields = publicationFields(
			value,
			["schemaVersion", "kind", "operation", "requestDigest", "origin", "binding", "state", "result"],
			["initialArtefact", "base_version", "registry", "failure"],
		);
		const operation = parseOperationKey(fields.get("operation"));
		const state = fields.get("state");
		if (
			fields.get("schemaVersion") !== 1 ||
			fields.get("kind") !== "publish" ||
			(expected !== undefined && operationKeyDigest(operation) !== operationKeyDigest(expected)) ||
			(state !== "reserved" && state !== "capturing" && state !== "committed" && state !== "failed")
		) {
			throw new InputValidationError("Invalid publication reservation");
		}
		const resultFields = fixedDataFields(fields.get("result"), [["version", "successorBinding"]]);
		const version = decodeVersionInfo(resultFields.get("version"), limits);
		const successorBinding = decodeBindingSnapshot(resultFields.get("successorBinding"));
		const origin = originOf(fields.get("origin"), operation);
		const binding = decodeBindingSnapshot(fields.get("binding"));
		if (
			binding.id !== origin.bindingId ||
			binding.generation !== origin.bindingGeneration ||
			binding.artefactId !== version.ref.artefactId ||
			binding.feedback.sessionId !== origin.sessionId ||
			JSON.stringify(successorBinding.feedback) !== JSON.stringify(binding.feedback) ||
			JSON.stringify(successorBinding.draft) !== JSON.stringify(binding.draft) ||
			successorBinding.id !== origin.bindingId ||
			successorBinding.generation === origin.bindingGeneration ||
			successorBinding.artefactId !== version.ref.artefactId ||
			successorBinding.selectedVersion?.version !== version.ref.version
		) {
			throw new InputValidationError("Inconsistent reserved publication identities");
		}
		const base = fields.get("base_version");
		if (fields.has("base_version") && (typeof base !== "number" || !Number.isSafeInteger(base) || base < 1)) {
			throw new InputValidationError("Invalid original base version");
		}
		if (fields.has("registry") && state !== "committed") {
			throw new InputValidationError("Uncommitted publication cannot have a registry outcome");
		}
		if (fields.has("failure") !== (state === "failed")) {
			throw new InputValidationError("Terminal publication state requires its failure outcome");
		}
		return {
			schemaVersion: 1,
			kind: "publish",
			operation,
			...(typeof base === "number" ? { base_version: base } : {}),
			...(fields.has("registry") ? { registry: decodePublicationRegistry(fields.get("registry"), operation) } : {}),
			requestDigest: parseLibraryBundleId(fields.get("requestDigest")),
			origin,
			binding,
			...(fields.has("initialArtefact") ? { initialArtefact: initialOf(fields.get("initialArtefact")) } : {}),
			...(state === "failed"
				? { state, failure: decodePublicationFailure(fields.get("failure"), operation) }
				: { state }),
			result: { version, successorBinding },
		};
	} catch (error) {
		throw new StorageRecordError(
			"publication operation",
			Error.isError(error) ? error : new Error("Record decoding failed", { cause: error }),
		);
	}
}
