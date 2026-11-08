import { createHash } from "node:crypto";

import type { Page } from "../api/types.ts";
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

/** Bounded page selection; the namespace scan retains hashes, not all operation payloads. */
export class PublicationPage {
	readonly #context: string;
	readonly #limit: number;
	readonly #status: string | undefined;
	readonly #cursor: { readonly generation: string; readonly after: string } | undefined;
	readonly #items: { readonly name: string; readonly operation: PublicationOperation }[] = [];
	readonly #generation: string[] = [];

	constructor(storageId: string, scope: PublicationScope, value: unknown) {
		const fields = publicationFields(value, [], ["status", "cursor", "limit"]);
		const status = fields.get("status");
		const limit = fields.has("limit") ? fields.get("limit") : 50;
		if (
			(fields.has("status") && status !== "pending" && status !== "committed" && status !== "failed") ||
			typeof limit !== "number" ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > 100
		) {
			throw new InputValidationError("Invalid publication operations filter or limit");
		}
		this.#status = typeof status === "string" ? status : undefined;
		this.#limit = limit;
		this.#context = publicationListingDigest({ storageId, scope, status });
		if (fields.has("cursor")) {
			try {
				const cursor = fields.get("cursor");
				if (typeof cursor !== "string" || cursor.length > 1024) {
					throw new PublicationCursorError();
				}
				const parsed: unknown = JSON.parse(cursor);
				const decoded = publicationFields(parsed, ["context", "generation", "after"]);
				const generation = decoded.get("generation");
				const after = decoded.get("after");
				if (
					decoded.get("context") !== this.#context ||
					typeof generation !== "string" ||
					!/^[a-f\d]{64}$/u.test(generation) ||
					typeof after !== "string" ||
					!/^[a-f\d]{64}\.json$/u.test(after)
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
		if (
			!operation ||
			(this.#status !== undefined && operation.status !== this.#status) ||
			(this.#cursor !== undefined && name <= this.#cursor.after)
		) {
			return;
		}
		this.#items.push({ name, operation });
		this.#items.sort((first, second) => first.name.localeCompare(second.name));
		this.#items.splice(this.#limit + 1);
	}

	finish(): Page<PublicationOperation> {
		const generation = publicationListingDigest(this.#generation.toSorted());
		if (this.#cursor && this.#cursor.generation !== generation) {
			throw new PublicationCursorError();
		}
		const items = this.#items.slice(0, this.#limit);
		const last = items.at(-1);
		return {
			items: items.map((item) => item.operation),
			...(this.#items.length > this.#limit && last
				? {
						nextCursor: JSON.stringify({ context: this.#context, generation, after: last.name }),
					}
				: {}),
		};
	}
}
