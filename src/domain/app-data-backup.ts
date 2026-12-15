import { createHash } from "node:crypto";

import type { OperationId } from "../api/types.ts";
import { appDataInspectionSelection, appDataOperationId } from "./app-data-selection.ts";
import type { AppDataSelection } from "./app-data-selection.ts";
import { APP_DATA_LIMITS, appDataDigest, appDataIncarnation, parseAppDataDocument } from "./app-data.ts";
import type { AppDataDocument } from "./app-data.ts";
import { fixedDataFields, InputValidationError } from "./input-errors.ts";

export interface AppDataBackupHeader {
	readonly schemaVersion: 1;
	readonly storageId: string;
	readonly operationId: OperationId;
	readonly selection: AppDataSelection;
	readonly incarnation: string;
	readonly revision: number;
	readonly documentCount: number;
}

export interface AppDataBackupRecord extends AppDataBackupHeader {
	readonly documents: AsyncIterable<AppDataDocument> | readonly AppDataDocument[];
}

export function appDataBackupName(storageId: string, operationId: OperationId): string {
	return `${appDataDigest(["pi-artefacts:app-data-backup:v1", storageId, operationId])}.json`;
}

function headerLine(header: AppDataBackupHeader): string {
	const { schemaVersion, storageId, operationId, selection, incarnation, revision, documentCount } = header;
	const fields = { schemaVersion, storageId, operationId, selection, incarnation, revision, documentCount };
	return `${JSON.stringify(fields).slice(0, -1)},"documents":[`;
}

function parseHeader(line: string, storageId: string): AppDataBackupHeader {
	const fields = fixedDataFields(JSON.parse(`${line}]}`) as unknown, [
		["schemaVersion", "storageId", "operationId", "selection", "incarnation", "revision", "documentCount", "documents"],
	]);
	const revision = fields.get("revision");
	const documentCount = fields.get("documentCount");
	if (
		typeof revision !== "number" ||
		!Number.isSafeInteger(revision) ||
		revision < 1 ||
		typeof documentCount !== "number" ||
		!Number.isSafeInteger(documentCount) ||
		documentCount < 0 ||
		documentCount > revision
	) {
		throw new InputValidationError("Invalid application data backup revision or document count");
	}
	const header = {
		schemaVersion: 1 as const,
		storageId,
		operationId: appDataOperationId(fields.get("operationId")),
		selection: appDataInspectionSelection(fields.get("selection")),
		incarnation: appDataIncarnation(fields.get("incarnation")),
		revision,
		documentCount,
	};
	if (line !== headerLine(header)) {
		throw new InputValidationError("Invalid application data backup header");
	}
	return header;
}

export async function* encodeAppDataBackup(snapshot: AppDataBackupRecord) {
	const first = `${headerLine(snapshot)}\n`;
	const hash = createHash("sha256").update(first);
	yield first;
	let count = 0;
	for await (const item of snapshot.documents) {
		count += 1;
		const line = `${JSON.stringify(item)}${count < snapshot.documentCount ? "," : ""}\n`;
		hash.update(line);
		yield line;
	}
	if (count !== snapshot.documentCount) {
		throw new InputValidationError("Incomplete application data backup");
	}
	yield `],"contentSha256":"${hash.digest("hex")}"}`;
}

export class AppDataBackupReader {
	readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	readonly #storageId: string;
	readonly #hash = createHash("sha256");
	#count = 0;
	#header?: AppDataBackupHeader;
	#partial = "";
	#previous = "";

	constructor(storageId: string) {
		this.#storageId = storageId;
	}

	push(bytes: Readonly<Uint8Array>): void {
		const lines = (this.#partial + this.#decoder.decode(bytes, { stream: true })).split("\n");
		this.#partial = lines.pop() ?? "";
		if (this.#partial.length > APP_DATA_LIMITS.inputBytes + 256) {
			throw new InputValidationError("Application data backup line exceeds the document size limit");
		}
		for (const line of lines) {
			this.#hash.update(line).update("\n");
			if (!this.#header) {
				this.#header = parseHeader(line, this.#storageId);
				continue;
			}
			const comma = this.#count + 1 < this.#header.documentCount;
			const item = parseAppDataDocument(JSON.parse(comma ? line.slice(0, -1) : line) as unknown);
			if (
				line !== JSON.stringify(item) + (comma ? "," : "") ||
				item.key <= this.#previous ||
				item.revision > this.#header.revision
			) {
				throw new InputValidationError("Inconsistent application data backup documents");
			}
			this.#previous = item.key;
			this.#count += 1;
		}
	}

	finish(): AppDataBackupHeader {
		if (
			!this.#header ||
			this.#partial + this.#decoder.decode() !== `],"contentSha256":"${this.#hash.digest("hex")}"}` ||
			this.#count !== this.#header.documentCount
		) {
			throw new InputValidationError("Incomplete application data backup");
		}
		return this.#header;
	}
}
