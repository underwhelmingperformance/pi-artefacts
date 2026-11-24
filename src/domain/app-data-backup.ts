import { parseIdentifier } from "../api/identifiers.ts";
import type { OperationId } from "../api/types.ts";
import { appDataInspectionSelection } from "./app-data-selection.ts";
import type { AppDataSelection } from "./app-data-selection.ts";
import { APP_DATA_LIMITS, appDataDigest, appDataIncarnation, parseAppDataDocument } from "./app-data.ts";
import type { ActiveAppData, AppDataDocument } from "./app-data.ts";
import { arrayValues, fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";

export interface AppDataBackupRequest {
	readonly selection: AppDataSelection;
	readonly operationId?: OperationId;
}

export interface AppDataBackupRecord {
	readonly schemaVersion: 1;
	readonly storageId: string;
	readonly operationId: OperationId;
	readonly selection: AppDataSelection;
	readonly incarnation: string;
	readonly revision: number;
	readonly documents: readonly AppDataDocument[];
}

function backupOperationId(value: unknown): OperationId {
	const id = parseIdentifier("operation", typeof value === "string" && value.length === 46 ? value : undefined);
	if (!id.ok) {
		throw new InputValidationError("Invalid application data backup operation identifier");
	}
	return id.value;
}

export function appDataBackupRequest(input: unknown): AppDataBackupRequest {
	return validateInput(() => {
		const selectionFields = ["bindingId", "expectedBindingGeneration", "ref"];
		const fields = fixedDataFields(input, [selectionFields, [...selectionFields, "operationId"]]);
		const operationId = fields.has("operationId") ? backupOperationId(fields.get("operationId")) : undefined;
		const selection = appDataInspectionSelection(
			Object.fromEntries(selectionFields.map((field) => [field, fields.get(field)])),
		);
		return { selection, ...(operationId === undefined ? {} : { operationId }) };
	});
}

export function appDataBackupName(storageId: string, operationId: OperationId): string {
	return `${appDataDigest(["pi-artefacts:app-data-backup:v1", storageId, operationId])}.json`;
}

export function appDataBackupSnapshot(
	state: ActiveAppData,
	selection: AppDataSelection,
	operationId: OperationId,
): AppDataBackupRecord {
	return {
		schemaVersion: 1,
		storageId: state.storageId,
		operationId,
		selection,
		incarnation: state.incarnation,
		revision: state.receipts.length,
		documents: state.documents.toSorted((first, second) =>
			first.key < second.key ? -1 : Number(first.key > second.key),
		),
	};
}

export function decodeAppDataBackup(value: unknown, storageId: string): AppDataBackupRecord {
	const fields = fixedDataFields(value, [
		["schemaVersion", "storageId", "operationId", "selection", "incarnation", "revision", "documents"],
	]);
	const revision = fields.get("revision");
	if (
		fields.get("schemaVersion") !== 1 ||
		fields.get("storageId") !== storageId ||
		typeof revision !== "number" ||
		!Number.isSafeInteger(revision) ||
		revision < 1 ||
		revision > APP_DATA_LIMITS.stateBytes
	) {
		throw new InputValidationError("Invalid application data backup schema, owner or revision");
	}
	const documents = arrayValues(fields.get("documents"), APP_DATA_LIMITS.records).map((entry) =>
		parseAppDataDocument(entry),
	);
	let previous = "";
	const revisions = new Set<number>();
	for (const document of documents) {
		if (document.key <= previous || document.revision > revision || revisions.has(document.revision)) {
			throw new InputValidationError("Inconsistent application data backup documents");
		}
		previous = document.key;
		revisions.add(document.revision);
	}
	return {
		schemaVersion: 1,
		storageId,
		operationId: backupOperationId(fields.get("operationId")),
		selection: appDataInspectionSelection(fields.get("selection")),
		incarnation: appDataIncarnation(fields.get("incarnation")),
		revision,
		documents,
	};
}
