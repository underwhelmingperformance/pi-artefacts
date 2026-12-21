/// <reference lib="esnext.error" />

import type { AttachInput, BindingSnapshot, DraftSnapshot, OperationOrigin, VersionRef } from "../api/types.ts";
import type { DraftOwner } from "./draft.ts";
import { fingerprintOperation } from "./fingerprint.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import { parsePublicationScope, publicationFields } from "./publication.ts";
import { referenceRef, referenceText, sameReference } from "./retained-reference.ts";
import { StorageRecordError } from "./storage-errors.ts";
import { decodeBindingSnapshot, operationKeyDigest, parseOperationKey } from "./storage-model.ts";
import type { OperationKey } from "./storage-model.ts";

export const PUBLISHED_INHERITANCE_CONSUMER = "pi-artefacts:published-inheritance";

export type AttachmentOrigin = Pick<OperationOrigin, "sessionId" | "consumerId" | "anchorEntryId">;
export type ReferenceAttachmentRequest = Omit<AttachInput, "mode"> & { readonly mode: "reference" };

export interface CommittedAttachment {
	readonly binding: BindingSnapshot & {
		readonly selectedVersion: VersionRef;
		readonly draft: DraftSnapshot & { readonly sourceVersion: VersionRef };
	};
}

export interface ReferenceAttachmentInput {
	readonly operation: OperationKey;
	readonly origin: AttachmentOrigin;
	readonly workspaceId: string;
	readonly request: ReferenceAttachmentRequest;
	readonly requestDigest: string;
}

export interface ReferenceAttachmentRecord extends ReferenceAttachmentInput {
	readonly schemaVersion: 1;
	readonly kind: "attach";
	readonly state: "reserved" | "committed";
	readonly result: CommittedAttachment;
	readonly initialDraftDigest?: string;
}

export class ReferenceAttachmentConflictError extends Error {
	override readonly name = "ReferenceAttachmentConflictError";
	readonly kind: "operation" | "origin";
	constructor(kind: ReferenceAttachmentConflictError["kind"], options?: Readonly<ErrorOptions>) {
		super("Reference attachment conflicts with the operation or active origin", options);
		this.kind = kind;
	}
}

export function attachmentOrigin(value: unknown): AttachmentOrigin {
	const fields = publicationFields(value, ["sessionId", "consumerId"], ["anchorEntryId"]);
	const scope = parsePublicationScope({ sessionId: fields.get("sessionId"), consumerId: fields.get("consumerId") });
	const anchor = fields.has("anchorEntryId")
		? parsePublicationScope({ sessionId: fields.get("anchorEntryId"), consumerId: scope.consumerId }).sessionId
		: undefined;
	return {
		sessionId: referenceText(scope.sessionId),
		consumerId: scope.consumerId,
		...(anchor === undefined ? {} : { anchorEntryId: anchor }),
	};
}

function requestOf(value: unknown): ReferenceAttachmentRequest {
	const fields = fixedDataFields(value, [["mode", "ref", "feedback"]]);
	const feedback = fields.get("feedback");
	if (fields.get("mode") !== "reference" || (feedback !== "pi" && feedback !== "consumer")) {
		throw new InputValidationError("Invalid reference attachment mode or feedback destination");
	}
	return { mode: "reference", ref: referenceRef(fields.get("ref")), feedback };
}

export function attachmentWorkspace(value: unknown, consumerId: string): string {
	return referenceText(parsePublicationScope({ sessionId: value, consumerId }).sessionId);
}

/** Own the reference, routing and scope synchronously before admission or queues. */
export function ownReferenceAttachment(value: unknown, storageId: string): ReferenceAttachmentInput {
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

export function attachmentOwner(record: ReferenceAttachmentRecord): DraftOwner {
	return {
		artefactId: record.result.binding.artefactId,
		bindingId: record.result.binding.id,
		generation: record.result.binding.generation,
		sessionId: record.origin.sessionId,
		workspaceId: record.workspaceId,
	};
}

export function decodeReferenceAttachmentRecord(value: unknown, expected?: OperationKey): ReferenceAttachmentRecord {
	try {
		const fields = publicationFields(
			value,
			["schemaVersion", "kind", "operation", "origin", "workspaceId", "request", "requestDigest", "state", "result"],
			["initialDraftDigest"],
		);
		const initialDraftDigest = fields.get("initialDraftDigest");
		if (
			fields.has("initialDraftDigest") &&
			(typeof initialDraftDigest !== "string" || !/^[\da-f]{64}$/u.test(initialDraftDigest))
		) {
			throw new InputValidationError("Invalid working draft digest");
		}
		const operation = parseOperationKey(fields.get("operation"));
		const origin = attachmentOrigin(fields.get("origin"));
		const workspaceId = attachmentWorkspace(fields.get("workspaceId"), origin.consumerId);
		const request = requestOf(fields.get("request"));
		const requestDigest = fingerprintOperation("attach", { ...request, ref: { ...request.ref } });
		const result = fixedDataFields(fields.get("result"), [["binding"]]);
		const binding = decodeBindingSnapshot(result.get("binding"));
		const state = fields.get("state");
		if (
			fields.get("schemaVersion") !== 1 ||
			fields.get("kind") !== "attach" ||
			(state !== "reserved" && state !== "committed") ||
			(expected !== undefined && operationKeyDigest(operation) !== operationKeyDigest(expected)) ||
			operation.sessionId !== origin.sessionId ||
			operation.consumerId !== origin.consumerId ||
			(initialDraftDigest !== undefined &&
				(origin.consumerId !== PUBLISHED_INHERITANCE_CONSUMER || request.feedback !== "pi")) ||
			fields.get("requestDigest") !== requestDigest ||
			!binding.selectedVersion ||
			!sameReference(binding.selectedVersion, request.ref) ||
			!binding.draft?.sourceVersion ||
			!sameReference(binding.draft.sourceVersion, request.ref) ||
			binding.feedback.kind !== request.feedback ||
			binding.feedback.sessionId !== origin.sessionId ||
			(binding.feedback.kind === "consumer" && binding.feedback.consumerId !== origin.consumerId)
		) {
			throw new InputValidationError("Inconsistent reference attachment reservation");
		}
		return {
			schemaVersion: 1,
			kind: "attach",
			operation,
			origin,
			workspaceId,
			request,
			requestDigest,
			...(typeof initialDraftDigest === "string" ? { initialDraftDigest } : {}),
			state,
			result: {
				binding: {
					...binding,
					selectedVersion: binding.selectedVersion,
					draft: { ...binding.draft, sourceVersion: binding.draft.sourceVersion },
				},
			},
		};
	} catch (error) {
		throw new StorageRecordError(
			"reference attachment operation",
			Error.isError(error) ? error : new Error("Invalid attachment record", { cause: error }),
		);
	}
}
