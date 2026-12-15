import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ActiveUseRecord } from "../../src/domain/active-use.ts";
import { REFERENCE_PAGE_SIZE, SqliteReferences } from "../../src/storage/sqlite-references.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";

export function inspectPins(root: StoreRoot) {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"), { readOnly: true });
	return new SqliteReferences(database, root.identity.storageId).activeUses(0, REFERENCE_PAGE_SIZE);
}

export function replacePins(root: StoreRoot, records: readonly ActiveUseRecord[]) {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
	database.exec("BEGIN IMMEDIATE; DELETE FROM active_use; UPDATE store SET pin_revision = 0");
	const references = new SqliteReferences(database, root.identity.storageId);
	for (const record of records) {
		references.pin(record);
	}
	database.exec("COMMIT");
}
