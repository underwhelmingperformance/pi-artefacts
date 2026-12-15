import { createHash } from "node:crypto";

import type { OperationsInput, Page } from "../api/types.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { publicationFields } from "../domain/publication.ts";
import type { PublicationOperation, PublicationScope } from "../domain/publication.ts";

export class PublicationCursorError extends Error {
	override readonly name = "PublicationCursorError";
	constructor() {
		super("Publication cursor is invalid or its listing has changed");
	}
}

export function publicationListingDigest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

interface PublicationItem {
	readonly key: string;
	readonly operation: PublicationOperation;
}

/** Bounded page selection; the namespace scan retains hashes, not all operation payloads. */
export class PublicationPage {
	readonly #context: string;
	readonly #limit: number;
	readonly status: PublicationOperation["status"] | undefined;
	readonly #cursor: { readonly generation: string; readonly after: string } | undefined;
	readonly #items: PublicationItem[] = [];
	readonly #generation: string[] = [];

	static input(value: unknown): OperationsInput & { readonly limit: number } {
		const fields = publicationFields(value, [], ["status", "cursor", "limit"]);
		let status: PublicationOperation["status"] | undefined = undefined;
		if (fields.has("status")) {
			const filter = fields.get("status");
			if (filter !== "pending" && filter !== "committed" && filter !== "failed") {
				throw new InputValidationError("Invalid publication operations filter");
			}
			status = filter;
		}
		const limit = fields.has("limit") ? fields.get("limit") : 50;
		if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
			throw new InputValidationError("Invalid publication operations limit");
		}
		const result = { limit, ...(status === undefined ? {} : { status }) };
		if (!fields.has("cursor")) {
			return result;
		}
		const cursor = fields.get("cursor");
		if (typeof cursor !== "string" || cursor.length > 1024) {
			throw new PublicationCursorError();
		}
		return { ...result, cursor };
	}

	constructor(storageId: string, scope: PublicationScope, value: unknown) {
		const { status, limit, cursor } = PublicationPage.input(value);
		this.status = status;
		this.#limit = limit;
		this.#context = publicationListingDigest({ storageId, scope, status });
		if (cursor !== undefined) {
			try {
				const parsed: unknown = JSON.parse(cursor);
				const decoded = publicationFields(parsed, ["context", "generation", "after"]);
				const generation = decoded.get("generation");
				const after = decoded.get("after");
				if (
					decoded.get("context") !== this.#context ||
					typeof generation !== "string" ||
					!/^[a-f\d]{64}$/u.test(generation) ||
					typeof after !== "string" ||
					!/^[a-f\d]{64}$/u.test(after)
				) {
					throw new PublicationCursorError();
				}
				this.#cursor = { generation, after };
			} catch (error) {
				if (error instanceof PublicationCursorError) {
					throw error;
				}
				throw new PublicationCursorError();
			}
		}
	}

	add(name: string, recordDigest?: string, operation?: PublicationOperation): void {
		this.#generation.push(JSON.stringify([name, recordDigest]));
		const key = name.slice(0, -".json".length);
		if (
			!operation ||
			(this.status !== undefined && operation.status !== this.status) ||
			(this.#cursor !== undefined && key <= this.#cursor.after)
		) {
			return;
		}
		this.#items.push({ key, operation });
		this.#items.sort((first, second) => first.key.localeCompare(second.key));
		this.#items.splice(this.#limit + 1);
	}

	finish(): Page<PublicationOperation> {
		const generation = publicationListingDigest(this.#generation.toSorted());
		if (this.#cursor && this.#cursor.generation !== generation) {
			throw new PublicationCursorError();
		}
		return this.#result(generation, this.#items);
	}

	select(
		generation: string,
		contains: (key: string) => boolean,
		fetch: (after: string, count: number) => readonly PublicationItem[],
	): Page<PublicationOperation> {
		const cursor = this.#cursor;
		if (cursor && (cursor.generation !== generation || !contains(cursor.after))) {
			throw new PublicationCursorError();
		}
		const remaining = fetch(cursor?.after ?? "", this.#limit + 1);
		if (cursor && remaining.length === 0) {
			throw new PublicationCursorError();
		}
		return this.#result(generation, remaining);
	}

	#result(generation: string, remaining: readonly PublicationItem[]): Page<PublicationOperation> {
		const items = remaining.slice(0, this.#limit);
		const last = items.at(-1);
		return {
			items: items.map((item) => item.operation),
			...(remaining.length > this.#limit && last
				? {
						nextCursor: JSON.stringify({ context: this.#context, generation, after: last.key }),
					}
				: {}),
		};
	}
}
