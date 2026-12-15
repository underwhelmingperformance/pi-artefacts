import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ArtefactId } from "../../src/api/types.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";

export function appDataEvidence(root: StoreRoot, id: ArtefactId) {
	const path = join(root.paths.database, "artefacts.sqlite");
	return {
		read: () => {
			using db = new DatabaseSync(path, { readOnly: true });
			const records = db
				.prepare(`SELECT record FROM app_data_commit WHERE artefact=?
				UNION ALL SELECT record FROM app_data_document WHERE artefact=?
				UNION ALL SELECT record FROM app_data_removal WHERE artefact=?
				ORDER BY record`)
				.all(id, id, id);
			return records.map((row) => row["record"]).join("");
		},
		damage: () => {
			using db = new DatabaseSync(path);
			db.exec("DROP TRIGGER preserve_app_data_commit");
			db.prepare("UPDATE app_data_commit SET record=json_remove(record,'$.digest') WHERE artefact=?").run(id);
		},
		replaceValue: (value: string) => {
			using db = new DatabaseSync(path);
			db.prepare("UPDATE app_data_document SET record=json_set(record,'$.value',?) WHERE artefact=?").run(value, id);
		},
	};
}
