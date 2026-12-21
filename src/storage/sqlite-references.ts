import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import type { VersionRef } from "../api/types.ts";
import { activeUseNonce, decodeActiveUse } from "../domain/active-use.ts";
import type { ActiveUseRecord, ActiveUsePage } from "../domain/active-use.ts";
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
export const retainedReferenceIds = "SELECT id FROM retained_reference";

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

export type PinRemoval =
	| { readonly kind: "release"; readonly id: string; readonly record: ActiveUseRecord | undefined }
	| { readonly kind: "reap"; readonly records: readonly ActiveUseRecord[] };

export const referenceSchema = `
	CREATE TABLE IF NOT EXISTS active_use (
		revision INTEGER PRIMARY KEY CHECK (revision BETWEEN 1 AND 9007199254740991),
		record TEXT NOT NULL CHECK (json_valid(record)),
		checksum TEXT NOT NULL,
		id TEXT AS (json_extract(record, '$.id')) NOT NULL UNIQUE,
		artefact TEXT AS (json_extract(record, '$.ref.artefactId')) NOT NULL,
		version INTEGER AS (json_extract(record, '$.ref.version')) NOT NULL CHECK (version > 0),
		owner TEXT AS (json_extract(record, '$.ownerNonce')) NOT NULL,
		device TEXT AS (json_extract(record, '$.ownerFile.device')) NOT NULL,
		inode TEXT AS (json_extract(record, '$.ownerFile.inode')) NOT NULL
	) STRICT;
	CREATE TRIGGER IF NOT EXISTS immutable_pin BEFORE UPDATE ON active_use
	BEGIN
		SELECT RAISE(ABORT, 'Active-use pins are immutable');
	END;
	CREATE INDEX IF NOT EXISTS active_version ON active_use(artefact, version);
	CREATE INDEX IF NOT EXISTS active_owner ON active_use(owner, device, inode);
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

type PermanentTable = "retained_reference" | "version_tombstone";
type Table = PermanentTable | "active_use";
type Row = Readonly<Record<string, unknown>>;
type Connection = Readonly<Pick<DatabaseSync, "prepare">>;

function invalid(message: string): never {
	throw new StorageRecordError("retained references", new InputValidationError(message));
}

function validatePage(after: number, limit: number): void {
	if (
		!Number.isSafeInteger(after) ||
		after < 0 ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > REFERENCE_PAGE_SIZE
	) {
		throw new InputValidationError("Invalid retention page");
	}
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
			return invalid("The stored reference has changed");
		}
		try {
			return decode(JSON.parse(text));
		} catch (error) {
			throw new StorageRecordError("retained references", errorCause(error));
		}
	}

	#revision(table: Table): number {
		const query =
			table === "active_use"
				? "SELECT pin_revision AS revision FROM store"
				: `SELECT coalesce(max(revision), 0) AS revision FROM ${table}`;
		const revision = this.#database.prepare(query).get()?.["revision"];
		if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
			return invalid("Invalid retention revision");
		}
		return revision;
	}

	#nextRevision(table: Table): number {
		const current = this.#revision(table);
		if (current === Number.MAX_SAFE_INTEGER) {
			throw new ReferenceLimitError("revision", current);
		}
		return current + 1;
	}

	#append(table: PermanentTable, value: DurableReference | VersionRef, requireAuthority?: () => void): number {
		const revision = this.#nextRevision(table);
		const text = JSON.stringify(value);
		const checksum = this.#checksum(table, revision, text);
		requireAuthority?.();
		this.#database
			.prepare(`INSERT INTO ${table}(revision, record, checksum) VALUES (?, ?, ?)`)
			.run(revision, text, checksum);
		return revision;
	}

	#pin(row: Row): ActiveUseRecord {
		return this.#decode("active_use", row, (value) => decodeActiveUse(value, this.#storageId));
	}

	#existingPin(id: string): ActiveUseRecord | undefined {
		const row = this.#database
			.prepare("SELECT revision, record, checksum FROM active_use WHERE id = ?")
			.get(activeUseNonce(id));
		return row && this.#pin(row);
	}

	pinned(input: VersionRef): boolean {
		const ref = referenceRef(input);
		const row = this.#database
			.prepare("SELECT revision, record, checksum FROM active_use WHERE artefact = ? AND version = ? LIMIT 1")
			.get(ref.artefactId, ref.version);
		if (!row) {
			return false;
		}
		this.#pin(row);
		return true;
	}

	activeUses(after: number, limit: number): ActiveUsePage {
		validatePage(after, limit);
		const revision = this.#revision("active_use");
		const rows = this.#database
			.prepare("SELECT revision, record, checksum FROM active_use WHERE revision > ? ORDER BY revision LIMIT ?")
			.all(after, limit + 1);
		const records = rows.slice(0, limit).map((row) => this.#pin(row));
		const last = rows.at(records.length - 1)?.["revision"];
		if (records.length > 0 && (typeof last !== "number" || last > revision)) {
			return invalid("Invalid active-use revision");
		}
		return {
			schemaVersion: 1,
			storageId: this.#storageId,
			revision,
			records,
			...(rows.length > limit && typeof last === "number" ? { next: last } : {}),
		};
	}

	#advancePins(): number {
		const revision = this.#nextRevision("active_use");
		this.#database.prepare("UPDATE store SET pin_revision = ?").run(revision);
		return revision;
	}

	pin(input: ActiveUseRecord) {
		const record = decodeActiveUse(input, this.#storageId);
		if (this.tombstoned(record.ref)) {
			throw new ReferenceProtectionError("tombstoned", record.ref);
		}
		const existing = this.#existingPin(record.id);
		if (existing) {
			if (!isDeepStrictEqual(existing, record)) {
				throw new ReferenceConflictError(record.id);
			}
			return { revision: this.#revision("active_use"), record };
		}
		const revision = this.#advancePins();
		const text = JSON.stringify(record);
		this.#database
			.prepare("INSERT INTO active_use(revision, record, checksum) VALUES (?, ?, ?)")
			.run(revision, text, this.#checksum("active_use", revision, text));
		return { revision, record };
	}

	#ambiguousOwner({ ownerNonce, ownerFile }: ActiveUseRecord): boolean {
		// A conflicting lease identity can appear outside the page under inspection.
		return ["<", ">"].some((comparison) =>
			this.#database
				.prepare(`SELECT 1 FROM active_use WHERE owner = ? AND (device, inode) ${comparison} (?, ?) LIMIT 1`)
				.get(ownerNonce, ownerFile.device, ownerFile.inode),
		);
	}

	unpin(input: PinRemoval) {
		const candidates = input.kind === "release" ? [input] : input.records.map((record) => ({ id: record.id, record }));
		if (candidates.length > REFERENCE_PAGE_SIZE) {
			throw new InputValidationError("Invalid active-use removal page");
		}
		const removed: ActiveUseRecord[] = [];
		for (const { id, record } of candidates) {
			const existing = this.#existingPin(id);
			if (!existing && input.kind === "release") {
				continue;
			}
			if (!existing || !record || !isDeepStrictEqual(existing, record)) {
				throw new ReferenceConflictError(id);
			}
			if (input.kind === "reap" && this.#ambiguousOwner(existing)) {
				continue;
			}
			removed.push(existing);
		}
		if (removed.length === 0) {
			return { revision: this.#revision("active_use"), removed };
		}
		const revision = this.#advancePins();
		const remove = this.#database.prepare("DELETE FROM active_use WHERE id = ?");
		for (const record of removed) {
			if (remove.run(record.id).changes !== 1) {
				throw new ReferenceConflictError(record.id);
			}
		}
		return { revision, removed };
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

	#page<Value>(table: PermanentTable, after: number, limit: number, decode: (value: unknown) => Value) {
		validatePage(after, limit);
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
