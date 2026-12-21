import { parseIdentifier } from "../api/identifiers.ts";
import type { Page, VersionInfo, VersionsInput } from "../api/types.ts";
import { InputValidationError, validateInput } from "../domain/input-errors.ts";
import { publicationFields } from "../domain/publication.ts";
import { publicationListingDigest } from "./publication-pages.ts";

export type VersionOrder = "oldest" | "newest";

export interface VersionHistory extends Page<VersionInfo> {
	readonly previousCursor?: string;
}

export class VersionCursorError extends Error {
	override readonly name = "VersionCursorError";
	constructor() {
		super("Version cursor is invalid or the publication history has changed");
	}
}

/** Publication inventory only: page bounds may change without changing the query context. */
export class VersionPage {
	readonly request: VersionsInput & { readonly limit: number };
	get artefactId() {
		return this.request.artefactId;
	}
	readonly #context: string;
	readonly #order: VersionOrder;
	readonly #cursor: { readonly generation: string; readonly after: number; readonly newer: boolean } | undefined;

	static input(value: unknown): VersionsInput & { readonly limit: number } {
		const input = validateInput(() => {
			const fields = publicationFields(value, ["artefactId"], ["cursor", "limit"]);
			const id = parseIdentifier("artefact", fields.get("artefactId"));
			const limit = fields.has("limit") ? fields.get("limit") : 50;
			if (!id.ok || typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
				throw new InputValidationError("Invalid versions artefact or page limit");
			}
			return { artefactId: id.value, limit, fields };
		});
		const { artefactId, limit, fields } = input;
		if (!fields.has("cursor")) {
			return { artefactId, limit };
		}
		const cursor = fields.get("cursor");
		if (typeof cursor !== "string" || cursor.length > 1024) {
			throw new VersionCursorError();
		}
		return { artefactId, limit, cursor };
	}

	constructor(storageId: string, value: unknown, order: VersionOrder = "oldest") {
		this.#order = order;
		const input = VersionPage.input(value);
		this.request = input;
		this.#context = publicationListingDigest({
			kind: order === "newest" ? "history:v1" : "versions:v1",
			storageId,
			artefactId: this.artefactId,
		});
		if (input.cursor !== undefined) {
			try {
				const parsed: unknown = JSON.parse(input.cursor);
				const fields = publicationFields(
					parsed,
					["context", "generation", "after"],
					order === "newest" ? ["newer"] : [],
				);
				const generation = fields.get("generation");
				const after = fields.get("after");
				if (
					fields.get("context") !== this.#context ||
					(fields.has("newer") && fields.get("newer") !== true) ||
					typeof generation !== "string" ||
					!/^[a-f\d]{64}$/u.test(generation) ||
					typeof after !== "number" ||
					!Number.isSafeInteger(after) ||
					after < 1
				) {
					throw new VersionCursorError();
				}
				this.#cursor = { generation, after, newer: fields.has("newer") };
			} catch {
				throw new VersionCursorError();
			}
		}
	}

	select(
		generation: string,
		contains: (version: number) => boolean,
		fetch: (anchor: number | undefined, count: number, order: VersionOrder) => readonly VersionInfo[],
	): VersionHistory {
		const cursor = this.#cursor;
		if (cursor && (cursor.generation !== generation || !contains(cursor.after))) {
			throw new VersionCursorError();
		}
		const newer = cursor?.newer === true;
		const remaining = fetch(cursor?.after, this.request.limit + 1, newer ? "oldest" : this.#order);
		if (cursor && remaining.length === 0) {
			throw new VersionCursorError();
		}
		const items = remaining.slice(0, this.request.limit);
		if (newer) {
			items.reverse();
		}
		const [first] = items;
		const last = items.at(-1);
		const more = remaining.length > this.request.limit;
		const hasPrevious = this.#order === "newest" && (newer ? more : cursor !== undefined);
		return structuredClone({
			items,
			...((newer || more) && last
				? { nextCursor: JSON.stringify({ context: this.#context, generation, after: last.ref.version }) }
				: {}),
			...(hasPrevious && first
				? {
						previousCursor: JSON.stringify({
							context: this.#context,
							generation,
							after: first.ref.version,
							newer: true,
						}),
					}
				: {}),
		});
	}
}
