/// <reference lib="esnext.error" />

import { Buffer } from "node:buffer";

import type { BindingSnapshot, CreateInput, DraftSnapshot, OperationOrigin } from "../api/types.ts";
import type { DraftOwner } from "./draft.ts";
import { fingerprintOperation } from "./fingerprint.ts";
import { fixedDataFields, InputValidationError, requireWellFormedText, validateInput } from "./input-errors.ts";
import type { InitialArtefact } from "./publication.ts";
import { parsePublicationScope, publicationFields } from "./publication.ts";
import { referenceText } from "./retained-reference.ts";
import { StorageRecordError } from "./storage-errors.ts";
import { decodeBindingSnapshot, operationKeyDigest, parseOperationKey } from "./storage-model.ts";
import type { OperationKey } from "./storage-model.ts";

export type CreateOrigin = Pick<OperationOrigin, "sessionId" | "consumerId" | "anchorEntryId">;

export interface CommittedBinding {
	readonly binding: BindingSnapshot & { readonly draft: DraftSnapshot };
	readonly initialArtefact: InitialArtefact;
}

export interface BindingCreateRecord {
	readonly schemaVersion: 1;
	readonly kind: "create";
	readonly operation: OperationKey;
	readonly origin: CreateOrigin;
	readonly requestDigest: string;
	readonly state: "reserved" | "committed";
	readonly result: CommittedBinding;
}

export interface BindingCreateInput {
	readonly operation: OperationKey;
	readonly origin: CreateOrigin;
	readonly workspaceId: string;
	readonly request: CreateInput;
	readonly requestDigest: string;
}

export class BindingCreateConflictError extends Error {
	override readonly name = "BindingCreateConflictError";
	readonly kind: "operation" | "origin";
	constructor(kind: BindingCreateConflictError["kind"], options?: Readonly<ErrorOptions>) {
		super("Binding creation conflicts with the operation or active origin", options);
		this.kind = kind;
	}
}

function text(value: unknown): string {
	if (typeof value !== "string" || value.length > 65_536 || Buffer.byteLength(requireWellFormedText(value)) > 65_536) {
		throw new InputValidationError("Expected bounded create text");
	}
	return value;
}

function originOf(value: unknown): CreateOrigin {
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

function requestOf(value: unknown): CreateInput {
	const fields = fixedDataFields(value, [["format", "title", "description", "feedback"]]);
	const format = fields.get("format");
	const feedback = fields.get("feedback");
	if (format !== "html" || (feedback !== "pi" && feedback !== "consumer")) {
		throw new InputValidationError("Invalid create format or feedback destination");
	}
	return { format, feedback, title: text(fields.get("title")), description: text(fields.get("description")) };
}

/** Own public semantics and bound scope synchronously, before admission or queues. */
export function ownBindingCreate(value: unknown, storageId: string): BindingCreateInput {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["operationId", "origin", "workspaceId", "request"]]);
		const origin = originOf(fields.get("origin"));
		const operation = parseOperationKey({
			storageId,
			sessionId: origin.sessionId,
			consumerId: origin.consumerId,
			operationId: fields.get("operationId"),
		});
		const workspaceId = referenceText(
			parsePublicationScope({
				sessionId: fields.get("workspaceId"),
				consumerId: origin.consumerId,
			}).sessionId,
		);
		const request = requestOf(fields.get("request"));
		return { operation, origin, workspaceId, request, requestDigest: fingerprintOperation("create", { ...request }) };
	});
}

export function bindingCreateOwner(record: BindingCreateRecord): DraftOwner {
	return {
		artefactId: record.result.binding.artefactId,
		bindingId: record.result.binding.id,
		generation: record.result.binding.generation,
		sessionId: record.origin.sessionId,
		workspaceId: record.result.initialArtefact.workspaceId,
	};
}

export function decodeUnpublishedBinding(value: unknown, origin: CreateOrigin): CommittedBinding {
	const fields = fixedDataFields(value, [["binding", "initialArtefact"]]);
	const binding = decodeBindingSnapshot(fields.get("binding"));
	const initial = fixedDataFields(fields.get("initialArtefact"), [
		["format", "title", "description", "workspaceId", "sessionId"],
	]);
	const request = requestOf({
		format: initial.get("format"),
		title: initial.get("title"),
		description: initial.get("description"),
		feedback: binding.feedback.kind,
	});
	const workspaceId = referenceText(
		parsePublicationScope({ sessionId: initial.get("workspaceId"), consumerId: origin.consumerId }).sessionId,
	);
	if (
		initial.get("sessionId") !== origin.sessionId ||
		binding.feedback.sessionId !== origin.sessionId ||
		(binding.feedback.kind === "consumer" && binding.feedback.consumerId !== origin.consumerId) ||
		!binding.draft ||
		binding.selectedVersion !== undefined ||
		binding.draft.sourceVersion !== undefined ||
		binding.draft.entryFile !== "index.html"
	) {
		throw new InputValidationError("Inconsistent binding create reservation");
	}
	return {
		binding: { ...binding, draft: binding.draft },
		initialArtefact: {
			format: request.format,
			title: request.title,
			description: request.description,
			workspaceId,
			sessionId: origin.sessionId,
		},
	};
}

export function decodeBindingCreateRecord(value: unknown, expected?: OperationKey): BindingCreateRecord {
	try {
		const fields = fixedDataFields(value, [
			["schemaVersion", "kind", "operation", "origin", "requestDigest", "state", "result"],
		]);
		const operation = parseOperationKey(fields.get("operation"));
		const origin = originOf(fields.get("origin"));
		const state = fields.get("state");
		const result = decodeUnpublishedBinding(fields.get("result"), origin);
		const { format, title, description } = result.initialArtefact;
		const requestDigest = fingerprintOperation("create", {
			format,
			title,
			description,
			feedback: result.binding.feedback.kind,
		});
		if (
			fields.get("schemaVersion") !== 1 ||
			fields.get("kind") !== "create" ||
			(state !== "reserved" && state !== "committed") ||
			(expected !== undefined && operationKeyDigest(operation) !== operationKeyDigest(expected)) ||
			operation.sessionId !== origin.sessionId ||
			operation.consumerId !== origin.consumerId ||
			fields.get("requestDigest") !== requestDigest
		) {
			throw new InputValidationError("Inconsistent binding create reservation");
		}
		return {
			schemaVersion: 1,
			kind: "create",
			operation,
			origin,
			state,
			requestDigest,
			result,
		};
	} catch (error) {
		throw new StorageRecordError(
			"binding create operation",
			Error.isError(error) ? error : new Error("Invalid create record", { cause: error }),
		);
	}
}
