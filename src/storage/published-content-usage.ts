import type { PublishedContentUsage, Scope } from "../api/types.ts";
import { InputValidationError, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope, publicationFields } from "../domain/publication.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import type { ArtefactManifest } from "../domain/storage-model.ts";
import type { CatalogueOrigin } from "./artefact-catalogue.ts";

export class PublishedContentUsageScan {
	readonly #scope: Scope;
	readonly #origin: CatalogueOrigin;
	#versionCount = 0;
	#declaredPayloadBytes = 0;

	constructor(origin: CatalogueOrigin, value: unknown) {
		const input = validateInput((): { readonly scope: Scope; readonly origin: CatalogueOrigin } => {
			const fields = publicationFields(value, ["scope"]);
			const scope = fields.get("scope");
			if (scope !== "session" && scope !== "workspace" && scope !== "global") {
				throw new InputValidationError("Invalid published content usage scope");
			}
			const checked = parsePublicationScope({ sessionId: origin.sessionId, consumerId: origin.workspaceId });
			return { scope, origin: { sessionId: checked.sessionId, workspaceId: checked.consumerId } };
		});
		this.#scope = input.scope;
		this.#origin = input.origin;
	}

	add(manifest: ArtefactManifest): void {
		if (
			(this.#scope === "session" && manifest.sessionId !== this.#origin.sessionId) ||
			(this.#scope === "workspace" && manifest.workspaceId !== this.#origin.workspaceId)
		) {
			return;
		}
		this.#versionCount = checkedSum(this.#versionCount, manifest.versions.length);
		for (const version of manifest.versions) {
			for (const file of version.files) {
				this.#declaredPayloadBytes = checkedSum(this.#declaredPayloadBytes, file.bytes);
			}
		}
	}

	finish(): PublishedContentUsage {
		return {
			label: "Published content usage",
			scope: this.#scope,
			origin: { ...this.#origin },
			versionCount: this.#versionCount,
			declaredPayloadBytes: this.#declaredPayloadBytes,
		};
	}
}

function checkedSum(total: number, value: number): number {
	const sum = total + value;
	if (!Number.isSafeInteger(sum) || sum < 0) {
		throw new StorageRecordError(
			"published content usage",
			new InputValidationError("Inventory total exceeds safe integer range"),
		);
	}
	return sum;
}
