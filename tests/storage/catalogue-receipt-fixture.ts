import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";

export class CatalogueReceipt {
	readonly #database: string;
	readonly #key: string;
	constructor(root: Pick<StoreRoot, "paths">, operation: OperationKey) {
		this.#database = join(root.paths.database, "artefacts.sqlite");
		this.#key = operationKeyDigest(operation);
	}

	text(): string {
		using database = new DatabaseSync(this.#database);
		const text = database.prepare("SELECT receipt FROM operation WHERE operation_key = ?").get(this.#key)?.["receipt"];
		assert.ok(typeof text === "string");
		return text;
	}

	bytes(): number {
		return Buffer.byteLength(this.text());
	}

	read(): object {
		const value: unknown = JSON.parse(this.text());
		assert.ok(value !== null && typeof value === "object");
		return value;
	}

	replace(value: object): void {
		using database = new DatabaseSync(this.#database);
		const text = JSON.stringify(value);
		const digest = createHash("sha256").update(text).digest("hex");
		const result = database
			.prepare("INSERT OR REPLACE INTO operation(operation_key,receipt,checksum) VALUES(?,?,?)")
			.run(this.#key, text, digest);
		assert.equal(result.changes, 1);
	}

	damage(): void {
		using database = new DatabaseSync(this.#database);
		const result = database
			.prepare("UPDATE operation SET receipt = receipt || ' ' WHERE operation_key = ?")
			.run(this.#key);
		assert.equal(result.changes, 1);
	}

	remove(): void {
		using database = new DatabaseSync(this.#database);
		const result = database.prepare("DELETE FROM operation WHERE operation_key = ?").run(this.#key);
		assert.equal(result.changes, 1);
	}
}
