import { parseIdentifier } from "../api/identifiers.ts";
import type {
	ArtefactId,
	BindingId,
	DraftId,
	DraftSnapshot,
	Format,
	Generation,
	IdentifierTypes,
	VersionRef,
} from "../api/types.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import { publicationFields } from "./publication.ts";
import { referenceRef, referenceText } from "./retained-reference.ts";
import { StorageRecordError } from "./storage-errors.ts";

export interface DraftOwner {
	readonly artefactId: ArtefactId;
	readonly bindingId: BindingId;
	readonly generation: Generation;
	readonly sessionId: string;
	readonly workspaceId: string;
}

export interface DraftRecord {
	readonly schemaVersion: 1;
	readonly storageId: string;
	readonly id: DraftId;
	readonly owner: DraftOwner;
	readonly format: Format;
	readonly sourceVersion?: VersionRef;
	/** Installation provenance only; never a version in the editable artefact's lineage. */
	readonly copiedFrom?: VersionRef;
	/** Complete reserved capture installation; editable bytes may subsequently diverge. */
	readonly captureDigest?: string;
}

export class DraftConflictError extends Error {
	override readonly name = "DraftConflictError";
	readonly id: DraftId;
	constructor(id: DraftId) {
		super("Draft generation already exists or belongs to a different owner");
		this.id = id;
	}
}

export class DraftSourceChangedError extends Error {
	override readonly name = "DraftSourceChangedError";
	readonly path: string;
	constructor(path: string, options?: Readonly<ErrorOptions>) {
		super("Editable draft changed during collection", options);
		this.path = path;
	}
}

export class DraftDirectoryLimitError extends Error {
	override readonly name = "DraftDirectoryLimitError";
	readonly limit: "entries" | "depth";
	readonly maximum: number;
	readonly actual: number;
	constructor(limit: DraftDirectoryLimitError["limit"], maximum: number, actual: number) {
		super("Editable draft exceeds its directory bounds");
		this.limit = limit;
		this.maximum = maximum;
		this.actual = actual;
	}
}

export function draftIdentifier<Kind extends keyof IdentifierTypes>(kind: Kind, value: unknown): IdentifierTypes[Kind] {
	const parsed = parseIdentifier(kind, value);
	if (!parsed.ok) {
		throw new InputValidationError("Invalid draft identity");
	}
	return parsed.value;
}

export function parseDraftOwner(value: unknown): DraftOwner {
	const fields = fixedDataFields(value, [["artefactId", "bindingId", "generation", "sessionId", "workspaceId"]]);
	return {
		artefactId: draftIdentifier("artefact", fields.get("artefactId")),
		bindingId: draftIdentifier("binding", fields.get("bindingId")),
		generation: draftIdentifier("generation", fields.get("generation")),
		sessionId: referenceText(fields.get("sessionId")),
		workspaceId: referenceText(fields.get("workspaceId")),
	};
}

export function draftFormat(value: unknown): Format {
	if (value !== "html") {
		throw new InputValidationError("Unsupported draft format");
	}
	return value;
}

export function draftEntry(format: Format): DraftSnapshot["entryFile"] {
	draftFormat(format);
	return "index.html";
}

export function parseDraftAccess(value: unknown): { readonly id: DraftId; readonly owner: DraftOwner } {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["id", "owner"]]);
		return { id: draftIdentifier("draft", fields.get("id")), owner: parseDraftOwner(fields.get("owner")) };
	});
}

export function decodeDraftRecord(value: unknown, storageId: string, id: DraftId): DraftRecord {
	try {
		const fields = publicationFields(
			value,
			["schemaVersion", "storageId", "id", "owner", "format"],
			["sourceVersion", "copiedFrom", "captureDigest"],
		);
		if (["sourceVersion", "copiedFrom", "captureDigest"].filter((field) => fields.has(field)).length > 1) {
			throw new InputValidationError("Draft cannot both reference and copy a source version");
		}
		if (fields.get("schemaVersion") !== 1 || fields.get("storageId") !== storageId || fields.get("id") !== id) {
			throw new InputValidationError("Draft metadata does not match its location");
		}
		const captureDigest = fields.get("captureDigest");
		if (fields.has("captureDigest") && (typeof captureDigest !== "string" || !/^[a-f\d]{64}$/u.test(captureDigest))) {
			throw new InputValidationError("Invalid draft capture identity");
		}
		const record: DraftRecord = {
			schemaVersion: 1,
			storageId,
			id,
			owner: parseDraftOwner(fields.get("owner")),
			format: draftFormat(fields.get("format")),
			...(fields.has("sourceVersion") ? { sourceVersion: referenceRef(fields.get("sourceVersion")) } : {}),
			...(fields.has("copiedFrom") ? { copiedFrom: referenceRef(fields.get("copiedFrom")) } : {}),
		};
		if (typeof captureDigest !== "string") {
			return record;
		}
		return { ...record, captureDigest };
	} catch (error) {
		throw new StorageRecordError("draft metadata", error instanceof Error ? error : new Error("Invalid draft record"));
	}
}

// Alternate browser document forms are unsupported. Server-side source extensions remain code assets.
const unsupportedDocuments = /\.(?:xhtml|xht|mhtml|mht|hta)$/iu;

export function checkDraftPaths(paths: readonly string[], format: Format): void {
	if (!paths.includes(draftEntry(format))) {
		throw new InputValidationError("Draft is missing its format-specific entry file");
	}
	if (paths.some((path) => unsupportedDocuments.test(path))) {
		throw new InputValidationError("Unsupported active document form in draft");
	}
}
