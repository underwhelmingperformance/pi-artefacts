/// <reference lib="esnext.error" />

import type { BindingSnapshot, CheckoutInput, DraftSnapshot, OperationOrigin, VersionRef } from "../api/types.ts";
import { draftIdentifier } from "./draft.ts";
import type { DraftOwner } from "./draft.ts";
import { fingerprintOperation } from "./fingerprint.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import { parsePublicationScope, publicationFields } from "./publication.ts";
import { referenceRef, referenceText, sameReference } from "./retained-reference.ts";
import { StorageRecordError } from "./storage-errors.ts";
import { decodeBindingSnapshot, operationKeyDigest, parseOperationKey } from "./storage-model.ts";
import type { OperationKey } from "./storage-model.ts";

export interface CommittedCheckout {
	readonly binding: BindingSnapshot & {
		readonly selectedVersion: VersionRef;
		readonly draft: DraftSnapshot & { readonly sourceVersion: VersionRef };
	};
}

export interface BindingCheckoutInput {
	readonly operation: OperationKey;
	readonly origin: OperationOrigin;
	readonly workspaceId: string;
	readonly request: CheckoutInput;
	readonly requestDigest: string;
}

export interface BindingCheckoutRecord extends BindingCheckoutInput {
	readonly schemaVersion: 1;
	readonly kind: "checkout";
	readonly state: "reserved" | "committed";
	readonly expectedBinding: BindingSnapshot;
	readonly result: CommittedCheckout;
}

export class BindingCheckoutConflictError extends Error {
	override readonly name = "BindingCheckoutConflictError";
	readonly kind: "operation" | "binding";
	constructor(kind: BindingCheckoutConflictError["kind"], options?: Readonly<ErrorOptions>) {
		super("Checkout conflicts with the operation or active binding", options);
		this.kind = kind;
	}
}

function originOf(value: unknown): OperationOrigin {
	const fields = publicationFields(
		value,
		["sessionId", "consumerId", "bindingId", "bindingGeneration"],
		["anchorEntryId"],
	);
	const scope = parsePublicationScope({ sessionId: fields.get("sessionId"), consumerId: fields.get("consumerId") });
	return {
		sessionId: referenceText(scope.sessionId),
		consumerId: scope.consumerId,
		bindingId: draftIdentifier("binding", fields.get("bindingId")),
		bindingGeneration: draftIdentifier("generation", fields.get("bindingGeneration")),
		...(fields.has("anchorEntryId") ? { anchorEntryId: referenceText(fields.get("anchorEntryId")) } : {}),
	};
}

function requestOf(value: unknown): CheckoutInput {
	const fields = fixedDataFields(value, [["bindingId", "expectedBindingGeneration", "ref"]]);
	return {
		bindingId: draftIdentifier("binding", fields.get("bindingId")),
		expectedBindingGeneration: draftIdentifier("generation", fields.get("expectedBindingGeneration")),
		ref: referenceRef(fields.get("ref")),
	};
}

/** Own all public semantics before queues; the caller's consumer ID is routing, not binding ownership. */
export function ownBindingCheckout(value: unknown, storageId: string): BindingCheckoutInput {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["operationId", "origin", "workspaceId", "request"]]);
		const origin = originOf(fields.get("origin"));
		const operation = parseOperationKey({
			storageId,
			sessionId: origin.sessionId,
			consumerId: origin.consumerId,
			operationId: fields.get("operationId"),
		});
		const request = requestOf(fields.get("request"));
		if (origin.bindingId !== request.bindingId || origin.bindingGeneration !== request.expectedBindingGeneration) {
			throw new InputValidationError("Checkout origin disagrees with expected binding");
		}
		return {
			operation,
			origin,
			workspaceId: referenceText(fields.get("workspaceId")),
			request,
			requestDigest: fingerprintOperation("checkout", { ...request, ref: { ...request.ref } }),
		};
	});
}

export function checkoutOwner(record: BindingCheckoutRecord): DraftOwner {
	return {
		artefactId: record.result.binding.artefactId,
		bindingId: record.result.binding.id,
		generation: record.result.binding.generation,
		sessionId: record.origin.sessionId,
		workspaceId: record.workspaceId,
	};
}

export function decodeBindingCheckoutRecord(value: unknown, expected?: OperationKey): BindingCheckoutRecord {
	try {
		const fields = fixedDataFields(value, [
			[
				"schemaVersion",
				"kind",
				"operation",
				"origin",
				"workspaceId",
				"request",
				"requestDigest",
				"state",
				"expectedBinding",
				"result",
			],
		]);
		const operation = parseOperationKey(fields.get("operation"));
		const input = ownBindingCheckout(
			{
				operationId: operation.operationId,
				origin: fields.get("origin"),
				workspaceId: fields.get("workspaceId"),
				request: fields.get("request"),
			},
			operation.storageId,
		);
		const expectedBinding = decodeBindingSnapshot(fields.get("expectedBinding"));
		const result = fixedDataFields(fields.get("result"), [["binding"]]);
		const binding = decodeBindingSnapshot(result.get("binding"));
		const state = fields.get("state");
		if (
			fields.get("schemaVersion") !== 1 ||
			fields.get("kind") !== "checkout" ||
			(state !== "reserved" && state !== "committed") ||
			operationKeyDigest(operation) !== operationKeyDigest(input.operation) ||
			(expected !== undefined && operationKeyDigest(operation) !== operationKeyDigest(expected)) ||
			fields.get("requestDigest") !== input.requestDigest ||
			expectedBinding.feedback.sessionId !== input.origin.sessionId ||
			expectedBinding.id !== input.request.bindingId ||
			expectedBinding.generation !== input.request.expectedBindingGeneration ||
			expectedBinding.artefactId !== input.request.ref.artefactId ||
			binding.id !== expectedBinding.id ||
			binding.artefactId !== expectedBinding.artefactId ||
			binding.generation === expectedBinding.generation ||
			binding.draft?.id === expectedBinding.draft?.id ||
			JSON.stringify(binding.feedback) !== JSON.stringify(expectedBinding.feedback) ||
			!binding.selectedVersion ||
			!sameReference(binding.selectedVersion, input.request.ref) ||
			!binding.draft?.sourceVersion ||
			!sameReference(binding.draft.sourceVersion, input.request.ref)
		) {
			throw new InputValidationError("Inconsistent checkout reservation");
		}
		return {
			...input,
			schemaVersion: 1,
			kind: "checkout",
			state,
			expectedBinding,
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
			"checkout operation",
			Error.isError(error) ? error : new Error("Invalid checkout record", { cause: error }),
		);
	}
}
