/// <reference lib="esnext.error" />

import type { AttachInput } from "../api/types.ts";
import { decodeUnpublishedBinding } from "./binding-create.ts";
import type { CommittedBinding } from "./binding-create.ts";
import type { DraftOwner } from "./draft.ts";
import { fingerprintOperation } from "./fingerprint.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import { attachmentOrigin, attachmentWorkspace } from "./reference-attachment.ts";
import type { AttachmentOrigin } from "./reference-attachment.ts";
import { referenceRef } from "./retained-reference.ts";
import { StorageRecordError } from "./storage-errors.ts";
import { operationKeyDigest, parseOperationKey } from "./storage-model.ts";
import type { OperationKey } from "./storage-model.ts";

export type CopyAttachmentRequest = Omit<AttachInput, "mode"> & { readonly mode: "copy" };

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
}

export class CopyAttachmentConflictError extends Error {
	override readonly name = "CopyAttachmentConflictError";
	readonly kind: "operation" | "origin";
	constructor(kind: CopyAttachmentConflictError["kind"], options?: Readonly<ErrorOptions>) {
		super("Copy attachment conflicts with the operation or active origin", options);
		this.kind = kind;
	}
}

function requestOf(value: unknown): CopyAttachmentRequest {
	const fields = fixedDataFields(value, [["mode", "ref", "feedback"]]);
	const feedback = fields.get("feedback");
	if (fields.get("mode") !== "copy" || (feedback !== "pi" && feedback !== "consumer")) {
		throw new InputValidationError("Invalid copy attachment mode or feedback destination");
	}
	return { mode: "copy", ref: referenceRef(fields.get("ref")), feedback };
}

export function ownCopyAttachment(value: unknown, storageId: string): CopyAttachmentInput {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["operationId", "origin", "workspaceId", "request"]]);
		const origin = attachmentOrigin(fields.get("origin"));
		const operation = parseOperationKey({
			storageId,
			sessionId: origin.sessionId,
			consumerId: origin.consumerId,
			operationId: fields.get("operationId"),
		});
		const request = requestOf(fields.get("request"));
		return {
			operation,
			origin,
			workspaceId: attachmentWorkspace(fields.get("workspaceId"), origin.consumerId),
			request,
			requestDigest: fingerprintOperation("attach", { ...request, ref: { ...request.ref } }),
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

export function decodeCopyAttachmentRecord(value: unknown, expected?: OperationKey): CopyAttachmentRecord {
	try {
		const fields = fixedDataFields(value, [
			["schemaVersion", "kind", "operation", "origin", "workspaceId", "request", "requestDigest", "state", "result"],
		]);
		const operation = parseOperationKey(fields.get("operation"));
		const origin = attachmentOrigin(fields.get("origin"));
		const workspaceId = attachmentWorkspace(fields.get("workspaceId"), origin.consumerId);
		const request = requestOf(fields.get("request"));
		const requestDigest = fingerprintOperation("attach", { ...request, ref: { ...request.ref } });
		const result = decodeUnpublishedBinding(fields.get("result"), origin);
		const state = fields.get("state");
		if (
			fields.get("schemaVersion") !== 1 ||
			fields.get("kind") !== "attach" ||
			(state !== "reserved" && state !== "committed") ||
			(expected !== undefined && operationKeyDigest(operation) !== operationKeyDigest(expected)) ||
			operation.sessionId !== origin.sessionId ||
			operation.consumerId !== origin.consumerId ||
			fields.get("requestDigest") !== requestDigest ||
			result.binding.artefactId === request.ref.artefactId ||
			result.initialArtefact.workspaceId !== workspaceId ||
			result.binding.feedback.kind !== request.feedback
		) {
			throw new InputValidationError("Inconsistent copy attachment reservation");
		}
		return { schemaVersion: 1, kind: "attach", operation, origin, workspaceId, request, requestDigest, state, result };
	} catch (error) {
		throw new StorageRecordError(
			"copy attachment operation",
			Error.isError(error) ? error : new Error("Invalid copy attachment record", { cause: error }),
		);
	}
}
