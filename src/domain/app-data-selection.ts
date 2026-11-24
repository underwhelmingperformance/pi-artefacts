import { parseIdentifier, parseVersionRef } from "../api/identifiers.ts";
import type { BindingId, Generation, OperationId, VersionRef } from "../api/types.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";

export interface AppDataSelection {
	readonly bindingId: BindingId;
	readonly expectedBindingGeneration: Generation;
	readonly ref: VersionRef;
}

export function appDataInspectionSelection(input: unknown): AppDataSelection {
	return validateInput(() => {
		const fields = fixedDataFields(input, [["bindingId", "expectedBindingGeneration", "ref"]]);
		const binding = parseIdentifier("binding", fields.get("bindingId"));
		const generation = parseIdentifier("generation", fields.get("expectedBindingGeneration"));
		const ref = fixedDataFields(fields.get("ref"), [["artefactId", "version"]]);
		const parsed = parseVersionRef(Object.fromEntries(ref));
		if (!binding.ok || !generation.ok || !parsed.ok) {
			throw new InputValidationError("Invalid application data inspection selection");
		}
		return { bindingId: binding.value, expectedBindingGeneration: generation.value, ref: parsed.value };
	});
}

export function appDataOperationId(value: unknown): OperationId {
	const id = parseIdentifier("operation", typeof value === "string" && value.length === 46 ? value : undefined);
	if (!id.ok) {
		throw new InputValidationError("Invalid application data operation identifier");
	}
	return id.value;
}

export function appDataOperationRequest(input: unknown): {
	readonly selection: AppDataSelection;
	readonly operationId?: OperationId;
} {
	return validateInput(() => {
		const selectionFields = ["bindingId", "expectedBindingGeneration", "ref"];
		const fields = fixedDataFields(input, [selectionFields, [...selectionFields, "operationId"]]);
		const operationId = fields.has("operationId") ? appDataOperationId(fields.get("operationId")) : undefined;
		const selection = appDataInspectionSelection(
			Object.fromEntries(selectionFields.map((field) => [field, fields.get(field)])),
		);
		return { selection, ...(operationId === undefined ? {} : { operationId }) };
	});
}
