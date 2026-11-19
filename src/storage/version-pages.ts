import { parseIdentifier } from "../api/identifiers.ts";
import type { Page, VersionInfo, VersionsInput } from "../api/types.ts";
import { InputValidationError, validateInput } from "../domain/input-errors.ts";
import { publicationFields } from "../domain/publication.ts";
import type { ArtefactManifest } from "../domain/storage-model.ts";
import { publicationListingDigest } from "./publication-pages.ts";

export class VersionCursorError extends Error {
	override readonly name = "VersionCursorError";
	constructor() {
		super("Version cursor is invalid or its manifest has changed");
	}
}

/** Publication inventory only: page bounds may change without changing the query context. */
export class VersionPage {
	readonly artefactId: VersionsInput["artefactId"];
	readonly #context: string;
	readonly #limit: number;
	readonly #cursor: { readonly generation: string; readonly after: number } | undefined;

	constructor(storageId: string, value: unknown) {
		const input = validateInput(() => {
			const fields = publicationFields(value, ["artefactId"], ["cursor", "limit"]);
			const id = parseIdentifier("artefact", fields.get("artefactId"));
			const limit = fields.has("limit") ? fields.get("limit") : 50;
			if (!id.ok || typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
				throw new InputValidationError("Invalid versions artefact or page limit");
			}
			return { artefactId: id.value, limit, fields };
		});
		this.artefactId = input.artefactId;
		this.#limit = input.limit;
		this.#context = publicationListingDigest({ kind: "versions:v1", storageId, artefactId: this.artefactId });
		if (input.fields.has("cursor")) {
			try {
				const cursor = input.fields.get("cursor");
				if (typeof cursor !== "string" || cursor.length > 1024) {
					throw new VersionCursorError();
				}
				const parsed: unknown = JSON.parse(cursor);
				const fields = publicationFields(parsed, ["context", "generation", "after"]);
				const generation = fields.get("generation");
				const after = fields.get("after");
				if (
					fields.get("context") !== this.#context ||
					typeof generation !== "string" ||
					!/^[a-f\d]{64}$/u.test(generation) ||
					typeof after !== "number" ||
					!Number.isSafeInteger(after) ||
					after < 1
				) {
					throw new VersionCursorError();
				}
				this.#cursor = { generation, after };
			} catch {
				throw new VersionCursorError();
			}
		}
	}

	finish(manifest: ArtefactManifest | undefined): Page<VersionInfo> {
		const generation = publicationListingDigest(manifest ?? {});
		const versions = (manifest?.versions ?? []).toSorted((first, second) => first.ref.version - second.ref.version);
		const cursor = this.#cursor;
		if (
			cursor &&
			(cursor.generation !== generation ||
				!versions.some((version) => version.ref.version === cursor.after) ||
				!versions.some((version) => version.ref.version > cursor.after))
		) {
			throw new VersionCursorError();
		}
		const remaining = cursor ? versions.filter((version) => version.ref.version > cursor.after) : versions;
		const items = remaining.slice(0, this.#limit);
		const last = items.at(-1);
		return structuredClone({
			items,
			...(remaining.length > this.#limit && last
				? { nextCursor: JSON.stringify({ context: this.#context, generation, after: last.ref.version }) }
				: {}),
		});
	}
}
