/// <reference lib="esnext.error" />

import { Buffer } from "node:buffer";

import { parseIdentifier } from "../api/identifiers.ts";
import type {
	BindingSnapshot,
	DraftId,
	Failure,
	OperationOrigin,
	PublicationReceipt,
	PublishInput,
	RegistryStatus,
	VersionInfo,
} from "../api/types.ts";
import { parseCaptureInventory } from "./capture-inventory.ts";
import { draftIdentifier, parseDraftOwner } from "./draft.ts";
import type { DraftOwner } from "./draft.ts";
import { fingerprintOperation, fingerprintOperationWithInventory } from "./fingerprint.ts";
import {
	fixedDataFields,
	InputLimitError,
	InputValidationError,
	requireWellFormedText,
	validateInput,
} from "./input-errors.ts";
import { parseLibraryBundleId } from "./library-bundle.ts";
import { OwnedFiles } from "./owned-files.ts";
import type { CapturedFileInfo, FileInputLimits } from "./owned-files.ts";
import { referenceRef } from "./retained-reference.ts";
import { StorageRecordError } from "./storage-errors.ts";
import { decodeBindingSnapshot, decodeVersionInfo, operationKeyDigest, parseOperationKey } from "./storage-model.ts";
import type { OperationKey } from "./storage-model.ts";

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
	readonly requestedAppData?: boolean;
	readonly registry?: RegistryStatus;
	readonly requestDigest: string;
	readonly origin: OperationOrigin;
	readonly binding: BindingSnapshot;
	readonly initialArtefact?: InitialArtefact;
	readonly result: CommittedPublication;
	readonly draftSource?: DraftPublicationSource;
}

export type PublicationRecord = PublicationRecordCore &
	(
		| { readonly state: "reserved" | "capturing" | "committed"; readonly failure?: never }
		| { readonly state: "failed"; readonly failure: PublicationFailure }
	);

export interface DraftPublicationSource {
	readonly request: PublishInput & { readonly source: { readonly kind: "draft"; readonly draftId: DraftId } };
	readonly birthOwner: DraftOwner;
}

export type DraftPublicationReservation = Omit<PublicationRecordCore, "result" | "draftSource" | "registry"> & {
	readonly requestedAppData?: never;
	readonly registry?: never;
	readonly draftSource: DraftPublicationSource;
	readonly result: {
		readonly version: Omit<VersionInfo, "sha256" | "files">;
		readonly successorBinding: BindingSnapshot;
	};
} & (
		| { readonly state: "draft-reserved"; readonly failure?: never }
		| { readonly state: "draft-failed"; readonly failure: PublicationFailure }
	);

export type StoredPublicationRecord = PublicationRecord | DraftPublicationReservation;
export type FailedPublicationRecord = Extract<StoredPublicationRecord, { readonly state: "draft-failed" | "failed" }>;

export function isDraftReservation(record: StoredPublicationRecord): record is DraftPublicationReservation {
	return record.state === "draft-reserved" || record.state === "draft-failed";
}

export function publicationFollowsHead(
	record: Readonly<Pick<StoredPublicationRecord, "base_version" | "result">>,
	previousHead: number | undefined,
): boolean {
	return (
		record.base_version === previousHead &&
		(previousHead === undefined || record.result.version.ref.version > previousHead)
	);
}

export function effectivePublicationAppData(
	requested: boolean | undefined,
	base: number | undefined,
	head: Pick<VersionInfo, "ref" | "appData"> | undefined,
): boolean | undefined {
	return requested ?? (base === head?.ref.version ? head?.appData : undefined);
}

export function publicationAppDataMatchesBase(record: StoredPublicationRecord, head: VersionInfo | undefined): boolean {
	const requested = record.draftSource?.request.appData ?? record.requestedAppData;
	return record.result.version.appData === effectivePublicationAppData(requested, record.base_version, head);
}

/** Capture inventories, state and registry outcomes are later facts, not reservation identity. */
export function publicationReservationProjection(
	record: StoredPublicationRecord,
): Omit<PublicationRecordCore, "registry" | "result"> & { readonly result: DraftPublicationReservation["result"] } {
	const { version, successorBinding } = record.result;
	return {
		schemaVersion: record.schemaVersion,
		kind: record.kind,
		operation: record.operation,
		requestDigest: record.requestDigest,
		origin: record.origin,
		binding: record.binding,
		...(record.base_version === undefined ? {} : { base_version: record.base_version }),
		...(record.requestedAppData === undefined ? {} : { requestedAppData: record.requestedAppData }),
		...(record.initialArtefact ? { initialArtefact: record.initialArtefact } : {}),
		...(record.draftSource ? { draftSource: record.draftSource } : {}),
		result: {
			version: {
				ref: version.ref,
				title: version.title,
				versionDescription: version.versionDescription,
				createdAt: version.createdAt,
				libraryBundleId: version.libraryBundleId,
				...(version.appData === undefined ? {} : { appData: version.appData }),
			},
			successorBinding,
		},
	};
}

export function publicationRecordContinues(
	expected: StoredPublicationRecord,
	current: StoredPublicationRecord,
): boolean {
	if (
		JSON.stringify(publicationReservationProjection(expected)) !==
		JSON.stringify(publicationReservationProjection(current))
	) {
		return false;
	}
	if (expected.state === "draft-reserved" || expected.state === "draft-failed") {
		return true;
	}
	if (current.state === "draft-reserved" || current.state === "draft-failed") {
		return false;
	}
	return (
		expected.result.version.sha256 === current.result.version.sha256 &&
		JSON.stringify(expected.result.version.files) === JSON.stringify(current.result.version.files)
	);
}

export interface DraftPublicationInput extends Omit<PublicationInput, "files" | "request"> {
	readonly request: DraftPublicationSource["request"];
}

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

export function failPublication(
	record: StoredPublicationRecord,
	code: PublicationFailure["code"],
): FailedPublicationRecord {
	const failure = publicationFailureOutcome(record.operation, code);
	if (record.state === "draft-reserved") {
		return { ...record, state: "draft-failed", failure };
	}
	if (record.state !== "capturing" && record.state !== "reserved") {
		throw new PublicationConflictError("operation");
	}
	return { ...record, state: "failed", failure };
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

export const PUBLICATION_RECORD_PREFIX = "publication-";

export function publicationRecordId(operation: OperationKey): string {
	return PUBLICATION_RECORD_PREFIX + operationKeyDigest(operation);
}

function operationCore(record: StoredPublicationRecord) {
	return {
		kind: "publish",
		operationId: record.operation.operationId,
		origin: structuredClone(record.origin),
		requestDigest: record.requestDigest,
		recordId: publicationRecordId(record.operation),
	} as const;
}

export function uncommittedOperation(record: StoredPublicationRecord): PublicationOperation {
	const core = operationCore(record);
	if (record.state === "failed" || record.state === "draft-failed") {
		return { ...core, status: "failed", error: structuredClone(record.failure) };
	}
	return { ...core, status: "pending", phase: "capturing" };
}

export function committedOperation(
	record: StoredPublicationRecord,
	result: CommittedPublication,
): Extract<PublicationOperation, { readonly status: "committed" }> {
	return {
		...operationCore(record),
		status: "committed",
		result: structuredClone(result),
		...(record.registry
			? {
					receipt: {
						operationId: record.operation.operationId,
						binding: structuredClone(result.successorBinding),
						version: structuredClone(result.version),
						registry: structuredClone(record.registry),
					},
				}
			: {}),
	};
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
		(reason === "transition" || reason === "stale-branch" || reason === "append-failed" || reason === "unrecorded")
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
export function ownPublication(value: unknown, storageId: string, limits: FileInputLimits): PublicationInput {
	const input = ownPublicationSource(value, storageId, limits, "files");
	if (!("files" in input)) {
		throw new InputValidationError("Expected complete files");
	}
	return input;
}

export function ownDraftPublication(value: unknown, storageId: string, limits: FileInputLimits): DraftPublicationInput {
	const input = ownPublicationSource(value, storageId, limits, "draft");
	if ("files" in input) {
		throw new InputValidationError("Expected draft source");
	}
	return input;
}

export type OwnedPublishRequest = Omit<PublishInput, "source"> & {
	readonly source:
		| { readonly kind: "draft"; readonly draftId: DraftId }
		| { readonly kind: "files"; readonly files: OwnedFiles };
};

/** Detaches and validates the public request before any asynchronous authoring admission. */
export function ownPublishRequest(value: unknown, limits: FileInputLimits): OwnedPublishRequest {
	return validateInput(() => {
		const raw = publicationFields(
			value,
			["bindingId", "expectedBindingGeneration", "versionDescription", "source"],
			["base_version", "title", "appData"],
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
		const source = fixedDataFields(raw.get("source"), [
			["kind", "files"],
			["kind", "draftId"],
		]);
		const kind = source.get("kind");
		if (kind !== "files" && kind !== "draft") {
			throw new InputValidationError("Unexpected publication source");
		}
		const rawFiles = source.get("files");
		const ownedSource: OwnedPublishRequest["source"] =
			kind === "draft"
				? { kind, draftId: draftIdentifier("draft", source.get("draftId")) }
				: { kind, files: rawFiles instanceof OwnedFiles ? rawFiles : new OwnedFiles(rawFiles, limits) };
		if (ownedSource.kind === "files") {
			parseCaptureInventory(OwnedFiles.inventoryOf(ownedSource.files), limits);
		}
		return {
			bindingId: bindingId.value,
			expectedBindingGeneration: generation.value,
			versionDescription: text(raw.get("versionDescription")),
			...(typeof base === "number" ? { base_version: base } : {}),
			...(raw.has("title") ? { title: text(raw.get("title")) } : {}),
			...publicationAppData(raw),
			source: ownedSource,
		};
	});
}

function ownPublicationSource(
	value: unknown,
	storageId: string,
	limits: FileInputLimits,
	kind: "files" | "draft",
): PublicationInput | DraftPublicationInput {
	try {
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
		const ownedRequest = ownPublishRequest(fields.get("request"), limits);
		if (ownedRequest.source.kind !== kind) {
			throw new InputValidationError("Unexpected publication source");
		}
		const { source, ...request } = ownedRequest;
		const owned = source.kind === "files" ? source.files : undefined;
		const draftId = source.kind === "draft" ? source.draftId : undefined;
		const bundle = fixedDataFields(fields.get("bundle"), [["files", "digest"]]);
		const rawBundle = bundle.get("files");
		const bundleFiles = rawBundle instanceof OwnedFiles ? rawBundle : new OwnedFiles(rawBundle);
		const bundleDigest = parseLibraryBundleId(bundle.get("digest"));
		if (parseCaptureInventory(OwnedFiles.inventoryOf(bundleFiles)).digest !== bundleDigest) {
			throw new InputValidationError("Library bundle digest does not match its bytes");
		}
		const initialArtefact = fields.has("initialArtefact") ? initialOf(fields.get("initialArtefact")) : undefined;
		if (draftId !== undefined) {
			const draftRequest = { ...request, source: { kind: "draft" as const, draftId } };
			return {
				operation,
				origin,
				request: draftRequest,
				bundleFiles,
				bundleDigest,
				requestDigest: draftPublicationDigest(origin, draftRequest, bundleDigest, initialArtefact),
				...(initialArtefact ? { initialArtefact } : {}),
			};
		}
		if (!owned) {
			throw new InputValidationError("Missing complete files");
		}
		const requestDigest = filePublicationDigest(request, bundleDigest, OwnedFiles.inventoryOf(owned));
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
	limits: FileInputLimits,
): PublicationRecord {
	try {
		const fields = publicationFields(
			value,
			["schemaVersion", "kind", "operation", "requestDigest", "origin", "binding", "state", "result"],
			["initialArtefact", "base_version", "registry", "failure", "draftSource", "requestedAppData"],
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
		checkPublicationIdentities(binding, origin, version.ref, successorBinding);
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
		const draftSource = fields.has("draftSource") ? decodeDraftPublicationSource(fields.get("draftSource")) : undefined;
		const requestedAppData = fields.get("requestedAppData");
		if (fields.has("requestedAppData")) {
			if (typeof requestedAppData !== "boolean" || draftSource !== undefined) {
				throw new InputValidationError("Invalid original file publication application data setting");
			}
			if (state === "committed" && !publicationAppDataMatchesRequest(requestedAppData, version.appData)) {
				throw new InputValidationError(
					"Committed file publication application data setting disagrees with the request",
				);
			}
		}
		if (draftSource) {
			checkDraftPublicationSource(
				draftSource,
				binding,
				origin,
				fields.get("requestDigest"),
				version,
				base,
				fields.has("initialArtefact") ? initialOf(fields.get("initialArtefact")) : undefined,
			);
		}
		return {
			schemaVersion: 1,
			kind: "publish",
			...(draftSource ? { draftSource } : {}),
			operation,
			...(typeof base === "number" ? { base_version: base } : {}),
			...(typeof requestedAppData === "boolean" ? { requestedAppData } : {}),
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

export function matchesPublicationRequest(record: PublicationRecord, request: OwnedPublishRequest): boolean {
	const { source, ...fields } = request;
	const bundleDigest = record.result.version.libraryBundleId;
	if (source.kind === "draft") {
		return (
			record.draftSource !== undefined &&
			draftPublicationDigest(record.origin, { ...fields, source }, bundleDigest, record.initialArtefact) ===
				record.requestDigest
		);
	}
	if (record.draftSource !== undefined) {
		return false;
	}
	try {
		return filePublicationDigest(fields, bundleDigest, OwnedFiles.inventoryOf(source.files)) === record.requestDigest;
	} catch (error) {
		if (error instanceof InputLimitError) {
			return false;
		}
		throw error;
	}
}

function filePublicationDigest(
	request: PublicationInput["request"],
	bundleDigest: string,
	files: readonly CapturedFileInfo[],
): string {
	return fingerprintOperationWithInventory("publish", { request, bundleDigest }, files);
}

export function requirePendingFilePublicationRequest(record: PublicationRecord): void {
	const { version } = record.result;
	const files = version.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }));
	const request: PublicationInput["request"] = {
		bindingId: record.binding.id,
		expectedBindingGeneration: record.binding.generation,
		versionDescription: version.versionDescription,
		...(record.base_version === undefined ? {} : { base_version: record.base_version }),
		...(record.requestedAppData === undefined ? {} : { appData: record.requestedAppData }),
	};
	// The resolved title is either the exact requested title or a default; the fingerprint distinguishes omission.
	if (
		filePublicationDigest(request, version.libraryBundleId, files) === record.requestDigest ||
		filePublicationDigest({ ...request, title: version.title }, version.libraryBundleId, files) === record.requestDigest
	) {
		return;
	}
	throw new StorageRecordError(
		"publication operation",
		new InputValidationError("Pending file publication disagrees with its original request fingerprint"),
	);
}

function draftPublicationDigest(
	origin: OperationOrigin,
	request: DraftPublicationSource["request"],
	bundleDigest: string,
	initialArtefact?: InitialArtefact,
): string {
	return fingerprintOperation("publish", {
		origin: { ...origin },
		request: { ...request },
		bundleDigest,
		...(initialArtefact ? { initialArtefact: { ...initialArtefact } } : {}),
	});
}

function publicationAppData(fields: ReadonlyMap<string, unknown>): { readonly appData?: boolean } {
	const appData = fields.get("appData");
	if (!fields.has("appData")) {
		return {};
	}
	if (typeof appData !== "boolean") {
		throw new InputValidationError("Invalid application data setting");
	}
	return { appData };
}

function publicationAppDataMatchesRequest(requested: boolean | undefined, effective: boolean | undefined): boolean {
	return requested === undefined || requested === effective;
}

function decodeDraftPublicationSource(value: unknown): DraftPublicationSource {
	const fields = fixedDataFields(value, [["request", "birthOwner"]]);
	const raw = publicationFields(
		fields.get("request"),
		["bindingId", "expectedBindingGeneration", "versionDescription", "source"],
		["base_version", "title", "appData"],
	);
	const source = fixedDataFields(raw.get("source"), [["kind", "draftId"]]);
	if (source.get("kind") !== "draft") {
		throw new InputValidationError("Invalid draft publication source");
	}
	const base = raw.get("base_version");
	if (raw.has("base_version") && (typeof base !== "number" || !Number.isSafeInteger(base) || base < 1)) {
		throw new InputValidationError("Invalid draft publication base");
	}
	return {
		birthOwner: parseDraftOwner(fields.get("birthOwner")),
		request: {
			bindingId: draftIdentifier("binding", raw.get("bindingId")),
			expectedBindingGeneration: draftIdentifier("generation", raw.get("expectedBindingGeneration")),
			versionDescription: text(raw.get("versionDescription")),
			source: { kind: "draft", draftId: draftIdentifier("draft", source.get("draftId")) },
			...(typeof base === "number" ? { base_version: base } : {}),
			...(raw.has("title") ? { title: text(raw.get("title")) } : {}),
			...publicationAppData(raw),
		},
	};
}

function checkDraftPublicationSource(
	source: DraftPublicationSource,
	binding: BindingSnapshot,
	origin: OperationOrigin,
	digest: unknown,
	version: Pick<VersionInfo, "title" | "versionDescription" | "libraryBundleId" | "appData">,
	base: unknown,
	initialArtefact?: InitialArtefact,
): void {
	if (
		binding.draft?.id !== source.request.source.draftId ||
		source.request.bindingId !== binding.id ||
		source.request.expectedBindingGeneration !== binding.generation ||
		source.birthOwner.artefactId !== binding.artefactId ||
		source.birthOwner.bindingId !== binding.id ||
		source.birthOwner.sessionId !== origin.sessionId ||
		source.request.base_version !== base ||
		source.request.versionDescription !== version.versionDescription ||
		!publicationAppDataMatchesRequest(source.request.appData, version.appData) ||
		(source.request.title !== undefined && source.request.title !== version.title) ||
		digest !== draftPublicationDigest(origin, source.request, version.libraryBundleId, initialArtefact)
	) {
		throw new InputValidationError("Draft publication does not match its original association or semantics");
	}
}

export function decodeStoredPublicationRecord(
	value: unknown,
	expected: OperationKey | undefined,
	limits: FileInputLimits,
): StoredPublicationRecord {
	try {
		const fields = publicationFields(
			value,
			["schemaVersion", "kind", "operation", "requestDigest", "origin", "binding", "state", "result"],
			["initialArtefact", "base_version", "registry", "failure", "draftSource", "requestedAppData"],
		);
		const state = fields.get("state");
		if (state !== "draft-reserved" && state !== "draft-failed") {
			return decodePublicationRecord(value, expected, limits);
		}
		const base = fields.get("base_version");
		if (fields.has("base_version") && (typeof base !== "number" || !Number.isSafeInteger(base) || base < 1)) {
			throw new InputValidationError("Invalid original base version");
		}
		const source = decodeDraftPublicationSource(fields.get("draftSource"));
		const result = fixedDataFields(fields.get("result"), [["version", "successorBinding"]]);
		const pending = publicationFields(
			result.get("version"),
			["ref", "title", "versionDescription", "createdAt", "libraryBundleId"],
			["appData"],
		);
		const createdAt = text(pending.get("createdAt"), 32);
		if (
			!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(createdAt) ||
			!Number.isFinite(Date.parse(createdAt)) ||
			new Date(createdAt).toISOString() !== createdAt
		) {
			throw new InputValidationError("Invalid reserved publication timestamp");
		}
		const version = {
			ref: referenceRef(pending.get("ref")),
			title: text(pending.get("title")),
			versionDescription: text(pending.get("versionDescription")),
			createdAt,
			libraryBundleId: parseLibraryBundleId(pending.get("libraryBundleId")),
			...publicationAppData(pending),
		};
		const operation = parseOperationKey(fields.get("operation"));
		if (
			fields.get("schemaVersion") !== 1 ||
			fields.get("kind") !== "publish" ||
			(expected !== undefined && operationKeyDigest(operation) !== operationKeyDigest(expected)) ||
			fields.has("registry") ||
			fields.has("requestedAppData") ||
			fields.has("failure") !== (state === "draft-failed")
		) {
			throw new InputValidationError("Invalid draft reservation identity or outcome");
		}
		const binding = decodeBindingSnapshot(fields.get("binding"));
		const origin = originOf(fields.get("origin"), operation);
		const successorBinding = decodeBindingSnapshot(result.get("successorBinding"));
		checkPublicationIdentities(binding, origin, version.ref, successorBinding);
		const initialArtefact = fields.has("initialArtefact") ? initialOf(fields.get("initialArtefact")) : undefined;
		checkDraftPublicationSource(
			source,
			binding,
			origin,
			fields.get("requestDigest"),
			version,
			fields.get("base_version"),
			initialArtefact,
		);
		return {
			schemaVersion: 1,
			kind: "publish",
			operation,
			origin,
			binding,
			requestDigest: parseLibraryBundleId(fields.get("requestDigest")),
			...(source.request.base_version === undefined ? {} : { base_version: source.request.base_version }),
			...(initialArtefact ? { initialArtefact } : {}),
			draftSource: source,
			result: { version, successorBinding },
			...(state === "draft-failed"
				? { state, failure: decodePublicationFailure(fields.get("failure"), operation) }
				: { state }),
		};
	} catch (error) {
		const nativeError = Error.isError(error);
		if (nativeError) {
			let storageError = false;
			try {
				storageError = error instanceof StorageRecordError;
			} catch {
				// Native Errors can have prototype traps; preserve the original failure.
			}
			if (storageError) {
				throw error;
			}
		}
		throw new StorageRecordError(
			"publication operation",
			nativeError ? error : new Error("Invalid reservation", { cause: error }),
		);
	}
}

function checkPublicationIdentities(
	binding: BindingSnapshot,
	origin: OperationOrigin,
	ref: VersionInfo["ref"],
	successorBinding: BindingSnapshot,
): void {
	if (
		binding.id !== origin.bindingId ||
		binding.generation !== origin.bindingGeneration ||
		binding.artefactId !== ref.artefactId ||
		binding.feedback.sessionId !== origin.sessionId ||
		JSON.stringify(successorBinding.feedback) !== JSON.stringify(binding.feedback) ||
		JSON.stringify(successorBinding.draft) !== JSON.stringify(binding.draft) ||
		successorBinding.id !== origin.bindingId ||
		successorBinding.generation === origin.bindingGeneration ||
		successorBinding.artefactId !== ref.artefactId ||
		successorBinding.selectedVersion?.version !== ref.version
	) {
		throw new InputValidationError("Inconsistent reserved publication identities");
	}
}
