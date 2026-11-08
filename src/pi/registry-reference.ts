import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import { publicationRecordId } from "../domain/publication.ts";
import { operationKeyDigest, parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";

export const PUBLICATION_REFERENCE_TYPE = "pi-artefacts.publication-reference";
export const BINDING_MUTATION_REFERENCE_TYPE = "pi-artefacts.binding-mutation-reference";

export type BindingMutationKind = "create" | "attach" | "checkout";

/** Binding and publication facts remain solely in the storage operation record. */
export interface PublicationReference {
	readonly schemaVersion: 1;
	readonly kind: "publish";
	readonly operation: OperationKey;
	readonly recordId: string;
}

export interface BindingMutationReference {
	readonly schemaVersion: 1;
	readonly kind: BindingMutationKind;
	readonly operation: OperationKey;
	readonly recordId: string;
}

export type PiRegistryReference = PublicationReference | BindingMutationReference;

export function bindingMutationRecordId(kind: BindingMutationKind, operation: OperationKey): string {
	return `binding-${kind}-${operationKeyDigest(operation)}`;
}

export function referenceType(reference: PiRegistryReference): string {
	return reference.kind === "publish" ? PUBLICATION_REFERENCE_TYPE : BINDING_MUTATION_REFERENCE_TYPE;
}

export function readRegistryReference(customType: string, value: unknown): PiRegistryReference {
	const fields = fixedDataFields(value, [["schemaVersion", "kind", "operation", "recordId"]]);
	const operation = parseOperationKey(fields.get("operation"));
	const kind = fields.get("kind");
	if (customType === PUBLICATION_REFERENCE_TYPE) {
		const recordId = publicationRecordId(operation);
		if (fields.get("schemaVersion") !== 1 || kind !== "publish" || fields.get("recordId") !== recordId) {
			throw new InputValidationError("Invalid Pi publication reference");
		}
		return { schemaVersion: 1, kind, operation, recordId };
	}
	if (
		customType !== BINDING_MUTATION_REFERENCE_TYPE ||
		fields.get("schemaVersion") !== 1 ||
		(kind !== "create" && kind !== "attach" && kind !== "checkout") ||
		fields.get("recordId") !== bindingMutationRecordId(kind, operation)
	) {
		throw new InputValidationError("Invalid Pi binding mutation reference");
	}
	return { schemaVersion: 1, kind, operation, recordId: bindingMutationRecordId(kind, operation) };
}
