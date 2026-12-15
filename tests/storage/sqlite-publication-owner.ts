import { DatabaseSync } from "node:sqlite";

import { decodeStorageIdentity, parseOperationKey } from "../../src/domain/storage-model.ts";
import { SqlitePublications } from "../../src/storage/sqlite-publications.ts";
import { identity } from "../domain/storage-model-fixtures.ts";
import { PublicationProtocol } from "./publication-fixtures.ts";

const [path, key, phase] = process.argv.slice(2);
if (path === undefined || key === undefined || (phase !== "before" && phase !== "after")) {
	throw new Error("Expected a temporary database, an operation and a crash point");
}
const operation = parseOperationKey(JSON.parse(key));
using database = new DatabaseSync(path);
let publishing = false;
const store = new SqlitePublications(
	{
		get isTransaction() {
			return database.isTransaction;
		},
		prepare: (sql) => database.prepare(sql),
		exec(sql) {
			if (!publishing || sql !== "COMMIT") {
				database.exec(sql);
				return;
			}
			if (phase === "after") {
				database.exec(sql);
			}
			process.kill(process.pid, "SIGKILL");
		},
	},
	decodeStorageIdentity(identity),
);
const capture = store.read(operation);
if (capture?.state !== "capturing") {
	throw new Error("Expected a captured publication");
}
publishing = true;
store.commit({ ...capture, state: "capturing" }, new PublicationProtocol());
