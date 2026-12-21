import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { parseIdentifier } from "../api/identifiers.ts";
import type { ArtefactId } from "../api/types.ts";
import {
	APP_DATA_LIMITS,
	AppDataConflictError,
	AppDataHistory,
	appDataDigest,
	appDataOperation,
	parseAppDataCommit,
	parseAppDataDocument,
	parseAppDataRemovalCommit,
	prepareAppDataMutation,
	replayAppDataMutation,
	replayAppDataRemoval,
} from "../domain/app-data.ts";
import type {
	ActiveAppData,
	AppDataDocument,
	AppDataList,
	AppDataMutation,
	AppDataRemovalCommit,
	AppDataRemovalOperation,
} from "../domain/app-data.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { errorCause } from "./errors.ts";

export const appDataSchema = `
	CREATE TABLE app_data_commit (
		id INTEGER PRIMARY KEY,
		artefact TEXT NOT NULL,
		record TEXT NOT NULL CHECK(json_valid(record) AND octet_length(record) <= 1024),
		incarnation TEXT AS (json_extract(record,'$.incarnation')) NOT NULL,
		revision INTEGER AS (json_extract(record,'$.revision')) NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
		operation TEXT AS (json_extract(record,'$.operation')) NOT NULL,
		action TEXT AS (json_extract(record,'$.action')) NOT NULL CHECK(action IN ('create','update','delete')),
		key TEXT AS (json_extract(record,'$.key')) NOT NULL,
		superseded_by INTEGER CHECK(superseded_by > revision),
		FOREIGN KEY(artefact, incarnation, key, superseded_by)
			REFERENCES app_data_commit(artefact, incarnation, key, revision) DEFERRABLE INITIALLY DEFERRED,
		UNIQUE(artefact, operation),
		UNIQUE(artefact, incarnation, revision),
		UNIQUE(artefact, incarnation, key, revision)
	) STRICT;
	CREATE INDEX app_data_latest ON app_data_commit(artefact,id);
	CREATE UNIQUE INDEX app_data_successor ON app_data_commit(artefact, incarnation, superseded_by, key)
		WHERE superseded_by IS NOT NULL;
	CREATE UNIQUE INDEX app_data_current ON app_data_commit(artefact, incarnation, key)
		WHERE superseded_by IS NULL AND action!='delete';
	CREATE TABLE app_data_document (
		artefact TEXT NOT NULL,
		incarnation TEXT NOT NULL,
		record TEXT NOT NULL CHECK(json_valid(record) AND octet_length(record) <= ${APP_DATA_LIMITS.inputBytes + 256}),
		key TEXT AS (json_extract(record,'$.key')) NOT NULL,
		revision INTEGER AS (json_extract(record,'$.revision')) NOT NULL,
		UNIQUE(artefact, key),
		FOREIGN KEY(artefact, incarnation, key, revision) REFERENCES app_data_commit(artefact, incarnation, key, revision)
	) STRICT;
	CREATE INDEX app_data_owner ON app_data_document(artefact, incarnation);
	CREATE TABLE app_data_removal (
		id INTEGER PRIMARY KEY,
		removed_at INTEGER NOT NULL CHECK(removed_at BETWEEN 0 AND 8640000000000000),
		artefact TEXT NOT NULL,
		record TEXT NOT NULL CHECK(json_valid(record) AND octet_length(record) <= 1024),
		authority TEXT AS (json_extract(record,'$.authority')) NOT NULL,
		incarnation TEXT AS (json_extract(record,'$.incarnation')) NOT NULL,
		revision INTEGER AS (json_extract(record,'$.revision')) NOT NULL,
		operation TEXT AS (json_extract(record,'$.operationId')) NOT NULL,
		UNIQUE(artefact, operation),
		UNIQUE(artefact, incarnation),
		FOREIGN KEY(artefact, incarnation, revision) REFERENCES app_data_commit(artefact, incarnation, revision)
	) STRICT;
	CREATE INDEX app_data_last_removal ON app_data_removal(artefact,authority,id);
	CREATE TRIGGER supersede_app_data_commit BEFORE INSERT ON app_data_commit BEGIN
		UPDATE app_data_commit SET superseded_by=NEW.revision
		WHERE artefact=NEW.artefact AND incarnation=NEW.incarnation AND key=NEW.key
			AND superseded_by IS NULL AND action!='delete';
	END;
	CREATE TRIGGER preserve_app_data_commit BEFORE UPDATE ON app_data_commit
	WHEN NEW.id!=OLD.id OR NEW.artefact!=OLD.artefact OR NEW.record!=OLD.record
		OR OLD.superseded_by IS NOT NULL OR OLD.action='delete' BEGIN
		SELECT RAISE(ABORT, 'Cannot change an application data receipt');
	END;
	CREATE TRIGGER retain_app_data_commit BEFORE DELETE ON app_data_commit BEGIN
		SELECT RAISE(ABORT, 'Cannot delete an application data receipt');
	END;
	CREATE TRIGGER preserve_app_data_removal BEFORE UPDATE ON app_data_removal BEGIN
		SELECT RAISE(ABORT, 'Cannot change an application data removal receipt');
	END;
	CREATE TRIGGER retain_app_data_removal BEFORE DELETE ON app_data_removal BEGIN
		SELECT RAISE(ABORT, 'Cannot delete an application data removal receipt');
	END;
`;

const documentQuery = `
	SELECT live.record AS receipt,doc.incarnation,doc.record
	FROM app_data_commit AS live
	LEFT JOIN app_data_document AS doc ON doc.artefact=live.artefact AND doc.key=live.key
		AND live.revision=(SELECT max(revision) FROM app_data_commit
			WHERE artefact=live.artefact AND incarnation=live.incarnation AND key=live.key)
	WHERE live.artefact=? AND live.incarnation=?
		AND live.superseded_by IS NULL AND live.action!='delete'`;

export interface AppDataChange {
	readonly artefactId: ArtefactId;
	readonly mutation: AppDataMutation;
	readonly authorityScope: string;
	readonly newIncarnation: string;
}

export interface AppDataRemoval {
	readonly artefactId: ArtefactId;
	readonly operation: AppDataRemovalOperation;
	readonly approvedDigest: string;
	readonly removedAt: number;
}

type Row = Readonly<Record<string, unknown>>;
type Connection = Readonly<Pick<DatabaseSync, "prepare">>;

function invalid(artefact: string): never {
	throw new StorageRecordError(artefact, new InputValidationError("Inconsistent application data record"));
}

function decode<Value>(artefact: ArtefactId, row: Row, parse: (input: unknown) => Value): Value {
	const { record } = row;
	if (typeof record !== "string") {
		invalid(artefact);
	}
	try {
		const value = parse(JSON.parse(record) as unknown);
		if (JSON.stringify(value) !== record) {
			throw new InputValidationError("Non-canonical application data record");
		}
		return value;
	} catch (error) {
		throw new StorageRecordError(artefact, errorCause(error));
	}
}

function document(artefact: ArtefactId, row: Row, incarnation: string): AppDataDocument {
	if (row["incarnation"] !== incarnation) {
		invalid(artefact);
	}
	const receipt = decode(artefact, { record: row["receipt"] }, parseAppDataCommit);
	const item = decode(artefact, row, parseAppDataDocument);
	if (item.key !== receipt.key || item.revision !== receipt.revision) {
		invalid(artefact);
	}
	return item;
}

export class SqliteAppData {
	readonly #database: Connection;
	readonly #storageId: string;

	constructor(database: Connection, storageId: string) {
		this.#database = database;
		this.#storageId = storageId;
	}

	#head(id: ArtefactId): Pick<ActiveAppData, "incarnation" | "revision"> | undefined {
		const latest = this.#database
			.prepare(`SELECT head.record, (
				SELECT max(revision) FROM app_data_commit
				WHERE artefact=head.artefact AND incarnation=head.incarnation
			) AS revision
			FROM app_data_commit AS head WHERE head.artefact=? ORDER BY head.id DESC LIMIT 1`)
			.get(id);
		if (!latest) {
			this.#verifyDocumentCount(id, 0);
			this.#verifyRemovalCount(id, 0);
			return undefined;
		}
		const { incarnation, revision } = decode(id, latest, parseAppDataCommit);
		if (revision !== latest["revision"]) {
			invalid(id);
		}
		const removed = this.#database
			.prepare("SELECT record FROM app_data_removal WHERE artefact=? AND incarnation=?")
			.get(id, incarnation);
		if (removed) {
			if (decode(id, removed, parseAppDataRemovalCommit).revision !== revision) {
				invalid(id);
			}
			this.#verifyDocumentCount(id, 0);
			return undefined;
		}
		return { incarnation, revision };
	}

	#document(id: ArtefactId, incarnation: string, key: string): AppDataDocument | undefined {
		const row = this.#database.prepare(`${documentQuery} AND live.key=?`).get(id, incarnation, key);
		return row && document(id, row, incarnation);
	}

	#documentCount(id: ArtefactId): number {
		const count = this.#database.prepare("SELECT count(*) AS total FROM app_data_document WHERE artefact=?").get(id)?.[
			"total"
		];
		if (typeof count !== "number" || !Number.isSafeInteger(count)) {
			invalid(id);
		}
		return count;
	}

	#verifyDocumentCount(id: ArtefactId, expected: number): void {
		if (this.#documentCount(id) !== expected) {
			invalid(id);
		}
	}

	#verifyRemovalCount(id: ArtefactId, expected: number): void {
		const row = this.#database.prepare("SELECT count(*) AS total FROM app_data_removal WHERE artefact=?").get(id);
		if (row?.["total"] !== expected) {
			invalid(id);
		}
	}

	*#documents(id: ArtefactId, incarnation: string, request?: AppDataList) {
		const prefix = request?.keyPrefix ?? "";
		const after = request?.cursor?.after;
		// Include the cursor key to check its existence and one extra document to detect continuation.
		const rows = request
			? this.#database
					.prepare(`${documentQuery} AND live.key>=? AND live.key<? ORDER BY live.key LIMIT ?`)
					.iterate(id, incarnation, after ?? prefix, `${prefix}~`, request.limit + (after === undefined ? 1 : 2))
			: this.#database.prepare(`${documentQuery} ORDER BY live.key`).iterate(id, incarnation);
		for (const row of rows) {
			yield document(id, row, incarnation);
		}
	}

	*#snapshot(id: ArtefactId, active: Pick<ActiveAppData, "incarnation" | "revision">, checked?: AppDataHistory) {
		const { incarnation, revision } = active;
		if (checked && (checked.incarnation !== incarnation || checked.revision !== revision)) {
			invalid(id);
		}
		let count = 0;
		for (const item of this.#documents(id, incarnation)) {
			if (item.revision > revision) {
				invalid(id);
			}
			yield item;
			count += 1;
		}
		if (checked && count !== checked.documentCount) {
			invalid(id);
		}
		this.#verifyDocumentCount(id, count);
	}

	backupHeader(id: ArtefactId) {
		const active = this.#head(id);
		return active && { ...active, documentCount: this.#documentCount(id) };
	}

	inspect(
		id: ArtefactId,
	): { readonly incarnation: string; readonly revision: number; readonly documentCount: number } | undefined {
		const active = this.#head(id);
		if (!active) {
			return undefined;
		}
		const documentCount = this.#snapshot(id, active).reduce((count) => count + 1, 0);
		return { ...active, documentCount };
	}

	read(id: ArtefactId, request: string | AppDataList): ActiveAppData | undefined {
		const active = this.#head(id);
		if (!active) {
			return undefined;
		}
		const { incarnation } = active;
		const documents: AppDataDocument[] = [];
		if (typeof request === "string") {
			const item = this.#document(id, incarnation, request);
			if (item) {
				documents.push(item);
			}
		} else {
			documents.push(...this.#documents(id, incarnation, request));
		}
		return { storageId: this.#storageId, artefactId: id, ...active, documents };
	}

	receipt({ artefactId: id, authorityScope, mutation }: AppDataChange) {
		const operation = appDataOperation(authorityScope, mutation);
		const row = this.#database
			.prepare("SELECT record FROM app_data_commit WHERE artefact=? AND operation=?")
			.get(id, operation);
		return row && replayAppDataMutation(decode(id, row, parseAppDataCommit), mutation);
	}

	#checkCreation(id: ArtefactId, incarnation: string): void {
		const missing = this.#database
			.prepare(`SELECT 1 FROM app_data_removal AS retired
				WHERE retired.artefact=? AND NOT EXISTS (
					SELECT 1 FROM app_data_commit
					WHERE artefact=retired.artefact AND incarnation=retired.incarnation AND revision=1
				) LIMIT 1`)
			.get(id);
		if (missing) {
			invalid(id);
		}
		if (
			this.#database.prepare("SELECT 1 FROM app_data_removal WHERE artefact=? AND incarnation=?").get(id, incarnation)
		) {
			throw new AppDataConflictError("incarnation");
		}
	}

	mutate(change: AppDataChange) {
		const replay = this.receipt(change);
		if (replay) {
			return replay;
		}
		const { artefactId: id, authorityScope, mutation, newIncarnation } = change;
		const active = this.#head(id);
		const current = active && this.#document(id, active.incarnation, mutation.key);
		const receipt = prepareAppDataMutation(active, current, newIncarnation, mutation);
		const { incarnation, revision, key } = receipt;
		if (!active) {
			this.#checkCreation(id, incarnation);
		}
		const entry = parseAppDataCommit({
			...receipt,
			operation: appDataOperation(authorityScope, mutation),
			digest: appDataDigest(mutation),
		});
		this.#database.prepare("INSERT INTO app_data_commit(artefact,record) VALUES (?,?)").run(id, JSON.stringify(entry));
		if (mutation.action === "delete") {
			this.#database.prepare("DELETE FROM app_data_document WHERE artefact=? AND key=?").run(id, key);
			return receipt;
		}
		const item = parseAppDataDocument({ key, revision, value: mutation.value });
		if (mutation.action === "create") {
			this.#database
				.prepare("INSERT INTO app_data_document(artefact,incarnation,record) VALUES (?,?,?)")
				.run(id, incarnation, JSON.stringify(item));
		} else {
			this.#database
				.prepare("UPDATE app_data_document SET record=? WHERE artefact=? AND incarnation=? AND key=?")
				.run(JSON.stringify(item), id, incarnation, key);
		}
		return receipt;
	}

	#verifyRemoval(
		id: ArtefactId,
		commit: AppDataRemovalCommit,
		operation: AppDataRemovalOperation,
		approvedDigest?: string,
	) {
		const receipt = replayAppDataRemoval(commit, operation, approvedDigest);
		const remaining = this.#database
			.prepare("SELECT 1 FROM app_data_document WHERE artefact=? AND incarnation=? LIMIT 1")
			.get(id, receipt.incarnation);
		if (remaining || this.#history(id, receipt.incarnation).history.incarnation !== undefined) {
			invalid(id);
		}
		return receipt;
	}

	lastRemoval(id: ArtefactId, authority: string) {
		const row = this.#database
			.prepare(
				"SELECT record,removed_at FROM app_data_removal WHERE artefact=? AND authority=? ORDER BY id DESC LIMIT 1",
			)
			.get(id, authority);
		if (!row) {
			return void 0;
		}
		const removedAt = row["removed_at"];
		if (
			typeof removedAt !== "number" ||
			!Number.isSafeInteger(removedAt) ||
			!Number.isFinite(new Date(removedAt).getTime())
		) {
			invalid(id);
		}
		const commit = decode(id, row, parseAppDataRemovalCommit);
		const receipt = this.#verifyRemoval(id, commit, { authority, operationId: commit.operationId });
		return { removedAt, receipt };
	}

	preview(id: ArtefactId, operation: AppDataRemovalOperation, receiptOnly: boolean, approvedDigest?: string) {
		const { operationId } = operation;
		const row = this.#database
			.prepare("SELECT record FROM app_data_removal WHERE artefact=? AND operation=?")
			.get(id, operationId);
		if (row) {
			const receipt = this.#verifyRemoval(id, decode(id, row, parseAppDataRemovalCommit), operation, approvedDigest);
			return { status: "replayed" as const, receipt };
		}
		if (receiptOnly) {
			return { status: "missing" as const };
		}
		const active = this.#head(id);
		if (!active) {
			return { status: "missing" as const };
		}
		const hash = createHash("sha256").update(JSON.stringify([this.#storageId, id, active]));
		let documentCount = 0;
		const { history } = this.#history(id, active.incarnation, (record) => {
			hash.update(record);
		});
		for (const item of this.#snapshot(id, active, history)) {
			hash.update(JSON.stringify(item));
			documentCount += 1;
		}
		return {
			status: "unconfirmed" as const,
			digest: hash.digest("hex"),
			receipt: { operationId, ...active, documentCount },
		};
	}

	remove({ artefactId: id, operation, approvedDigest, removedAt }: AppDataRemoval) {
		const preview = this.preview(id, operation, false, approvedDigest);
		if (preview.status === "replayed") {
			return preview;
		}
		if (preview.status === "missing" || approvedDigest !== preview.digest) {
			throw new AppDataConflictError("state");
		}
		const removal = parseAppDataRemovalCommit({
			...preview.receipt,
			authority: operation.authority,
			stateDigest: approvedDigest,
		});
		this.#database
			.prepare("INSERT INTO app_data_removal(artefact,record,removed_at) VALUES (?,?,?)")
			.run(id, JSON.stringify(removal), removedAt);
		this.#database
			.prepare("DELETE FROM app_data_document WHERE artefact=? AND incarnation=?")
			.run(id, removal.incarnation);
		return { status: "removed" as const, receipt: preview.receipt };
	}

	candidates(after: string) {
		const comparison = after === "" ? ">=" : ">";
		return this.#database
			.prepare(`
				SELECT artefact FROM app_data_commit WHERE artefact${comparison}?
				UNION SELECT artefact FROM app_data_document WHERE artefact${comparison}?
				UNION SELECT artefact FROM app_data_removal WHERE artefact${comparison}?
				ORDER BY artefact LIMIT 128
			`)
			.all(after, after, after)
			.map((row) => {
				const id = parseIdentifier("artefact", row["artefact"]);
				if (!id.ok) {
					invalid("application data usage");
				}
				return id.value;
			});
	}

	#history(id: ArtefactId, incarnation?: string, includeReceipt?: (record: string) => void) {
		const history = new AppDataHistory();
		let removals = 0;
		let total = 0;
		const query = `
			SELECT receipt.record, removal.record AS removal, previous.revision AS previous
			FROM app_data_commit AS receipt
			LEFT JOIN app_data_removal AS removal USING(artefact, incarnation, revision)
			LEFT JOIN app_data_commit AS previous
				ON previous.artefact=receipt.artefact AND previous.incarnation=receipt.incarnation
				AND previous.superseded_by=receipt.revision AND previous.key=receipt.key
			WHERE receipt.artefact=?`;
		const commits =
			incarnation === undefined
				? this.#database.prepare(`${query} ORDER BY receipt.id`).iterate(id)
				: this.#database
						.prepare(`${query} AND receipt.incarnation=? ORDER BY receipt.revision`)
						.iterate(id, incarnation);
		for (const row of commits) {
			const commit = decode(id, row, parseAppDataCommit);
			const removal =
				row["removal"] === null ? undefined : decode(id, { record: row["removal"] }, parseAppDataRemovalCommit);
			try {
				history.append(commit, row["previous"] !== null, removal);
			} catch (error) {
				throw new StorageRecordError(id, errorCause(error));
			}
			const record = JSON.stringify(commit);
			includeReceipt?.(record);
			total += Buffer.byteLength(record);
			if (removal) {
				removals += 1;
				total += Buffer.byteLength(JSON.stringify(removal));
			}
		}
		if (total === 0) {
			invalid(id);
		}
		return { total, history, removals };
	}

	usage(id: ArtefactId) {
		const receipts = this.#history(id);
		this.#verifyRemovalCount(id, receipts.removals);
		const { history } = receipts;
		let { total } = receipts;
		if (history.incarnation === undefined) {
			this.#verifyDocumentCount(id, 0);
			return total;
		}
		const active = { incarnation: history.incarnation, revision: history.revision };
		for (const item of this.#snapshot(id, active, history)) {
			total += Buffer.byteLength(JSON.stringify(item));
		}
		return total;
	}
}
