import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import type { VersionRef } from "../api/types.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import {
	decodeDurableReference,
	ReferenceConflictError,
	ReferenceLimitError,
	referenceRef,
	referenceText,
} from "../domain/retained-reference.ts";
import type { DurableReference } from "../domain/retained-reference.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { errorCause } from "./errors.ts";
import { ReferenceProtectionError } from "./reference-protection.ts";

export const REFERENCE_PAGE_SIZE = 128;

export interface ReferenceReceipt {
	readonly revision: number;
	readonly record: DurableReference;
}

export interface TombstoneReceipt {
	readonly revision: number;
	readonly ref: VersionRef;
}

export interface ReferencePage {
	readonly revision: number;
	readonly records: readonly DurableReference[];
}

export interface TombstonePage {
	readonly revision: number;
	readonly refs: readonly VersionRef[];
}

export const referenceSchema = `
	CREATE TABLE IF NOT EXISTS retained_reference (
		revision INTEGER PRIMARY KEY CHECK (revision BETWEEN 1 AND 9007199254740991),
		record TEXT NOT NULL CHECK (json_valid(record)),
		checksum TEXT NOT NULL,
		id TEXT AS (json_extract(record, '$.id')) NOT NULL UNIQUE,
		artefact TEXT AS (json_extract(record, '$.target.ref.artefactId')) NOT NULL,
		version INTEGER AS (json_extract(record, '$.target.ref.version')) NOT NULL CHECK (version > 0)
	) STRICT;
	CREATE INDEX IF NOT EXISTS retained_version ON retained_reference(artefact, version);
	CREATE TABLE IF NOT EXISTS version_tombstone (
		revision INTEGER PRIMARY KEY CHECK (revision BETWEEN 1 AND 9007199254740991),
		record TEXT NOT NULL CHECK (json_valid(record)),
		checksum TEXT NOT NULL,
		artefact TEXT AS (json_extract(record, '$.artefactId')) NOT NULL,
		version INTEGER AS (json_extract(record, '$.version')) NOT NULL CHECK (version > 0),
		UNIQUE (artefact, version)
	) STRICT;
`;

type Table = "retained_reference" | "version_tombstone";
type Row = Readonly<Record<string, unknown>>;
type Connection = Readonly<Pick<DatabaseSync, "prepare">>;

function invalid(message: string): never {
	throw new StorageRecordError("retained references", new InputValidationError(message));
}

export class SqliteReferences {
	readonly #database: Connection;
	readonly #storageId: string;

	constructor(database: Connection, storageId: string) {
		this.#database = database;
		this.#storageId = storageId;
	}

	#checksum(table: Table, revision: number, text: string): string {
		return createHash("sha256")
			.update(JSON.stringify([this.#storageId, table, revision, text]))
			.digest("hex");
	}

	#decode<Value>(table: Table, row: Row, decode: (value: unknown) => Value): Value {
		const { revision, record: text, checksum } = row;
		if (
			typeof revision !== "number" ||
			typeof text !== "string" ||
			this.#checksum(table, revision, text) !== checksum
		) {
			return invalid("The retained reference or version tombstone has changed");
		}
		try {
			return decode(JSON.parse(text));
		} catch (error) {
			throw new StorageRecordError("retained references", errorCause(error));
		}
	}

	#revision(table: Table): number {
		const revision = this.#database.prepare(`SELECT coalesce(max(revision), 0) AS revision FROM ${table}`).get()?.[
			"revision"
		];
		if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
			return invalid("Invalid retention revision");
		}
		return revision;
	}

	#append(table: Table, value: DurableReference | VersionRef, requireAuthority?: () => void): number {
		const current = this.#revision(table);
		if (current === Number.MAX_SAFE_INTEGER) {
			throw new ReferenceLimitError("revision", current);
		}
		const revision = current + 1;
		const text = JSON.stringify(value);
		const checksum = this.#checksum(table, revision, text);
		requireAuthority?.();
		this.#database
			.prepare(`INSERT INTO ${table}(revision, record, checksum) VALUES (?, ?, ?)`)
			.run(revision, text, checksum);
		return revision;
	}

	reference(id: string): DurableReference | undefined {
		const row = this.#database
			.prepare("SELECT revision, record, checksum FROM retained_reference WHERE id = ?")
			.get(referenceText(id));
		return row && this.#decode("retained_reference", row, (value) => decodeDurableReference(value, this.#storageId));
	}

	retained(input: VersionRef): boolean {
		const ref = referenceRef(input);
		const row = this.#database
			.prepare("SELECT revision, record, checksum FROM retained_reference WHERE artefact = ? AND version = ? LIMIT 1")
			.get(ref.artefactId, ref.version);
		if (!row) {
			return false;
		}
		this.#decode("retained_reference", row, (value) => decodeDurableReference(value, this.#storageId));
		return true;
	}

	tombstoned(input: VersionRef): TombstoneReceipt | undefined {
		const ref = referenceRef(input);
		const row = this.#database
			.prepare("SELECT revision, record, checksum FROM version_tombstone WHERE artefact = ? AND version = ?")
			.get(ref.artefactId, ref.version);
		if (!row) {
			return undefined;
		}
		return { revision: this.#revision("version_tombstone"), ref: this.#decode("version_tombstone", row, referenceRef) };
	}

	retain(input: DurableReference, requireAuthority?: () => void): ReferenceReceipt {
		const record = decodeDurableReference(input, this.#storageId);
		if (this.tombstoned(record.target.ref)) {
			throw new ReferenceProtectionError("tombstoned", record.target.ref);
		}
		const existing = this.reference(record.id);
		if (existing) {
			if (!isDeepStrictEqual(existing, record)) {
				throw new ReferenceConflictError(record.id);
			}
			return { revision: this.#revision("retained_reference"), record: existing };
		}
		return { revision: this.#append("retained_reference", record, requireAuthority), record };
	}

	tombstone(input: VersionRef): TombstoneReceipt {
		const ref = referenceRef(input);
		const existing = this.tombstoned(ref);
		if (existing) {
			return existing;
		}
		if (this.retained(ref)) {
			throw new ReferenceProtectionError("retained", ref);
		}
		return { revision: this.#append("version_tombstone", ref), ref };
	}

	#page<Value>(table: Table, after: number, limit: number, decode: (value: unknown) => Value) {
		if (
			!Number.isSafeInteger(after) ||
			after < 0 ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > REFERENCE_PAGE_SIZE
		) {
			throw new InputValidationError("Invalid retention page");
		}
		const revision = this.#revision(table);
		const rows = this.#database
			.prepare(`SELECT revision, record, checksum FROM ${table} WHERE revision > ? ORDER BY revision LIMIT ?`)
			.all(after, limit);
		const entries = rows.map((row, index) => {
			if (row["revision"] !== after + index + 1) {
				return invalid("Missing retention revision");
			}
			return this.#decode(table, row, decode);
		});
		return { revision, entries };
	}

	references(after: number, limit: number): ReferencePage {
		const page = this.#page("retained_reference", after, limit, (value) =>
			decodeDurableReference(value, this.#storageId),
		);
		return { revision: page.revision, records: page.entries };
	}

	tombstones(after: number, limit: number): TombstonePage {
		const page = this.#page("version_tombstone", after, limit, referenceRef);
		return { revision: page.revision, refs: page.entries };
	}
}
