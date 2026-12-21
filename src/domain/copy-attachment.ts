/// <reference lib="esnext.error" />

import type { AttachInput, DraftId, Format } from "../api/types.ts";
import { decodeUnpublishedBinding } from "./binding-create.ts";
import type { CommittedBinding } from "./binding-create.ts";
import { parseCaptureInventory } from "./capture-inventory.ts";
import type { CaptureInventory } from "./capture-inventory.ts";
import { checkDraftPaths, draftFormat, draftIdentifier, parseDraftOwner } from "./draft.ts";
import type { DraftOwner } from "./draft.ts";
import { fingerprintOperation } from "./fingerprint.ts";
import { fixedDataFields, InputValidationError, requireWellFormedText, validateInput } from "./input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS } from "./owned-files.ts";
import type { FileInputLimits } from "./owned-files.ts";
import { publicationFields } from "./publication.ts";
import { attachmentOrigin, attachmentWorkspace } from "./reference-attachment.ts";
import type { AttachmentOrigin } from "./reference-attachment.ts";
import { referenceRef } from "./retained-reference.ts";
import { StorageRecordError } from "./storage-errors.ts";
import { operationKeyDigest, parseOperationKey } from "./storage-model.ts";
import type { OperationKey } from "./storage-model.ts";

export type PublishedCopyRequest = Omit<AttachInput, "mode"> & { readonly mode: "copy" };

export interface DraftCopyRequest {
	readonly mode: "copy";
	readonly feedback: AttachInput["feedback"];
	readonly source: {
		readonly kind: "draft";
		readonly id: DraftId;
		readonly birthOwner: DraftOwner;
		readonly format: Format;
		readonly title: string;
		readonly description: string;
	};
}

export type CopyAttachmentRequest = PublishedCopyRequest | DraftCopyRequest;

export interface CopyAttachmentInput {
	readonly operation: OperationKey;
	readonly origin: AttachmentOrigin;
	readonly workspaceId: string;
	readonly request: CopyAttachmentRequest;
	readonly requestDigest: string;
}

export interface CopyAttachmentRecord extends CopyAttachmentInput {
	readonly schemaVersion: 1;
	readonly kind: "attach";
	readonly state: "reserved" | "committed";
	readonly result: CommittedBinding;
	readonly capture?: CaptureInventory;
}

export class DraftAlreadyPublishedError extends Error {
	override readonly name = "DraftAlreadyPublishedError";
	constructor(options?: Readonly<ErrorOptions>) {
		super("The source artefact already has a published version", options);
	}
}

export class CopyAttachmentConflictError extends Error {
	override readonly name = "CopyAttachmentConflictError";
	readonly kind: "operation" | "origin";
	constructor(kind: CopyAttachmentConflictError["kind"], options?: Readonly<ErrorOptions>) {
		super("Copy attachment conflicts with the operation or active origin", options);
		this.kind = kind;
	}
}

function requestOf(value: unknown): PublishedCopyRequest {
	const fields = fixedDataFields(value, [["mode", "ref", "feedback"]]);
	const feedback = fields.get("feedback");
	if (fields.get("mode") !== "copy" || (feedback !== "pi" && feedback !== "consumer")) {
		throw new InputValidationError("Invalid copy attachment mode or feedback destination");
	}
	return { mode: "copy", ref: referenceRef(fields.get("ref")), feedback };
}

function text(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length > 65_536 ||
		new TextEncoder().encode(requireWellFormedText(value)).byteLength > 65_536
	) {
		throw new InputValidationError("Invalid draft copy metadata");
	}
	return value;
}

function draftRequestOf(value: unknown): DraftCopyRequest {
	const fields = fixedDataFields(value, [["mode", "source", "feedback"]]);
	const feedback = fields.get("feedback");
	if (fields.get("mode") !== "copy" || (feedback !== "pi" && feedback !== "consumer")) {
		throw new InputValidationError("Invalid draft copy feedback");
	}
	const source = fixedDataFields(fields.get("source"), [
		["kind", "id", "birthOwner", "format", "title", "description"],
	]);
	if (source.get("kind") !== "draft") {
		throw new InputValidationError("Expected unpublished draft source");
	}
	return {
		mode: "copy",
		feedback,
		source: {
			kind: "draft",
			id: draftIdentifier("draft", source.get("id")),
			birthOwner: parseDraftOwner(source.get("birthOwner")),
			format: draftFormat(source.get("format")),
			title: text(source.get("title")),
			description: text(source.get("description")),
		},
	};
}

function requestDigest(request: CopyAttachmentRequest, origin: AttachmentOrigin, workspaceId: string): string {
	return fingerprintOperation(
		"attach",
		"ref" in request
			? { ...request, ref: { ...request.ref } }
			: {
					request: { ...request, source: { ...request.source, birthOwner: { ...request.source.birthOwner } } },
					origin: { ...origin },
					workspaceId,
				},
	);
}

export function ownCopyAttachment(value: unknown, storageId: string): CopyAttachmentInput {
	return ownAttachment(value, storageId, false);
}

export function ownDraftCopyAttachment(value: unknown, storageId: string): CopyAttachmentInput {
	return ownAttachment(value, storageId, true);
}

function ownAttachment(value: unknown, storageId: string, draft: boolean): CopyAttachmentInput {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["operationId", "origin", "workspaceId", "request"]]);
		const origin = attachmentOrigin(fields.get("origin"));
		const operation = parseOperationKey({
			storageId,
			sessionId: origin.sessionId,
			consumerId: origin.consumerId,
			operationId: fields.get("operationId"),
		});
		const request = draft ? draftRequestOf(fields.get("request")) : requestOf(fields.get("request"));
		const workspaceId = attachmentWorkspace(fields.get("workspaceId"), origin.consumerId);
		return {
			operation,
			origin,
			workspaceId,
			request,
			requestDigest: requestDigest(request, origin, workspaceId),
		};
	});
}

export function copyAttachmentOwner(record: CopyAttachmentRecord): DraftOwner {
	return {
		artefactId: record.result.binding.artefactId,
		bindingId: record.result.binding.id,
		generation: record.result.binding.generation,
		sessionId: record.origin.sessionId,
		workspaceId: record.workspaceId,
	};
}

function parseCopyCapture(value: unknown, limits: FileInputLimits): CaptureInventory {
	const fields = fixedDataFields(value, [["files", "totalBytes", "digest"]]);
	const inventory = parseCaptureInventory(fields.get("files"), limits);
	if (inventory.totalBytes !== fields.get("totalBytes") || inventory.digest !== fields.get("digest")) {
		throw new InputValidationError("Invalid copy capture fact");
	}
	return inventory;
}

export function decodeCopyAttachmentRecord(
	value: unknown,
	expected?: OperationKey,
	limits: FileInputLimits = DEFAULT_FILE_INPUT_LIMITS,
): CopyAttachmentRecord {
	try {
		const fields = publicationFields(
			value,
			["schemaVersion", "kind", "operation", "origin", "workspaceId", "request", "requestDigest", "state", "result"],
			["capture"],
		);
		const operation = parseOperationKey(fields.get("operation"));
		const origin = attachmentOrigin(fields.get("origin"));
		const workspaceId = attachmentWorkspace(fields.get("workspaceId"), origin.consumerId);
		const rawRequest = fields.get("request");
		const request = fixedDataFields(rawRequest, [
			["mode", "ref", "feedback"],
			["mode", "source", "feedback"],
		]).has("source")
			? draftRequestOf(rawRequest)
			: requestOf(rawRequest);
		const digest = requestDigest(request, origin, workspaceId);
		const capture = fields.has("capture") ? parseCopyCapture(fields.get("capture"), limits) : undefined;
		const result = decodeUnpublishedBinding(fields.get("result"), origin);
		const state = fields.get("state");
		if ("source" in request && capture) {
			checkDraftPaths(
				capture.files.map((file) => file.path),
				request.source.format,
			);
		}
		if (
			fields.get("schemaVersion") !== 1 ||
			fields.get("kind") !== "attach" ||
			(state !== "reserved" && state !== "committed") ||
			(expected !== undefined && operationKeyDigest(operation) !== operationKeyDigest(expected)) ||
			operation.sessionId !== origin.sessionId ||
			operation.consumerId !== origin.consumerId ||
			fields.get("requestDigest") !== digest ||
			result.binding.artefactId ===
				("ref" in request ? request.ref.artefactId : request.source.birthOwner.artefactId) ||
			("source" in request &&
				(result.binding.id === request.source.birthOwner.bindingId ||
					result.binding.generation === request.source.birthOwner.generation ||
					result.binding.draft.id === request.source.id ||
					result.initialArtefact.format !== request.source.format ||
					result.initialArtefact.title !== request.source.title ||
					result.initialArtefact.description !== request.source.description ||
					(state === "committed" && !capture))) ||
			("ref" in request && capture !== undefined) ||
			result.initialArtefact.workspaceId !== workspaceId ||
			result.binding.feedback.kind !== request.feedback
		) {
			throw new InputValidationError("Inconsistent copy attachment reservation");
		}
		const record: CopyAttachmentRecord = {
			schemaVersion: 1,
			kind: "attach",
			operation,
			origin,
			workspaceId,
			request,
			requestDigest: digest,
			state,
			result,
		};
		if (capture === undefined) {
			return record;
		}
		return { ...record, capture };
	} catch (error) {
		throw new StorageRecordError(
			"copy attachment operation",
			Error.isError(error) ? error : new Error("Invalid copy attachment record", { cause: error }),
		);
	}
}
