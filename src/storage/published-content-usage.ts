import type { PublishedContentUsage, Scope } from "../api/types.ts";
import type { DraftRecord } from "../domain/draft.ts";
import { InputValidationError, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope, publicationFields } from "../domain/publication.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import type { ArtefactManifest } from "../domain/storage-model.ts";
import type { CatalogueOrigin } from "./artefact-catalogue.ts";
import { mapDrained } from "./sealed-tree-io.ts";
import { checkTreeCancellation } from "./sealed-tree.ts";

const MAX_USAGE_LIBRARY_BUNDLES = 32;

export class PublishedContentUsageLimitError extends Error {
	override readonly name = "PublishedContentUsageLimitError";
	constructor() {
		super(`Published content usage exceeds ${MAX_USAGE_LIBRARY_BUNDLES} distinct library bundles`);
	}
}

export class PublishedContentUsageScan {
	readonly #scope: Scope;
	readonly #origin: CatalogueOrigin;
	readonly #bundleIds = new Set<string>();
	#checkedOperationJournalBytes = 0;
	#unassignedOperationJournalBytes = 0;
	#checkedAppDataStateBytes = 0;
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

	includesDraft(draft: Pick<DraftRecord, "owner">): boolean {
		return this.#includesOrigin(draft.owner);
	}

	#includesOrigin(origin: CatalogueOrigin): boolean {
		return (
			this.#scope === "global" ||
			(this.#scope === "session" && origin.sessionId === this.#origin.sessionId) ||
			(this.#scope === "workspace" && origin.workspaceId === this.#origin.workspaceId)
		);
	}

	addOperation(sessionId: string, bytes: number, workspaceId: string | undefined): void {
		if (
			this.#scope === "global" ||
			(this.#scope === "session" && sessionId === this.#origin.sessionId) ||
			(this.#scope === "workspace" && workspaceId === this.#origin.workspaceId)
		) {
			this.#checkedOperationJournalBytes = checkedSum(this.#checkedOperationJournalBytes, bytes);
			if (this.#scope === "global" && workspaceId === undefined) {
				this.#unassignedOperationJournalBytes = checkedSum(this.#unassignedOperationJournalBytes, bytes);
			}
		}
	}

	addAppData(origin: CatalogueOrigin, bytes: number): void {
		if (this.#includesOrigin(origin)) {
			this.#checkedAppDataStateBytes = checkedSum(this.#checkedAppDataStateBytes, bytes);
		}
	}

	add(manifest: ArtefactManifest): void {
		if (!this.#includesOrigin(manifest)) {
			return;
		}
		this.#versionCount = checkedSum(this.#versionCount, manifest.versions.length);
		for (const version of manifest.versions) {
			if (this.#bundleIds.size === MAX_USAGE_LIBRARY_BUNDLES && !this.#bundleIds.has(version.libraryBundleId)) {
				throw new PublishedContentUsageLimitError();
			}
			this.#bundleIds.add(version.libraryBundleId);
			for (const file of version.files) {
				this.#declaredPayloadBytes = checkedSum(this.#declaredPayloadBytes, file.bytes);
			}
		}
	}

	async finish(
		readBundleBytes: (id: string) => Promise<number>,
		signal?: Readonly<AbortSignal>,
	): Promise<Omit<PublishedContentUsage, "draftCount" | "checkedDraftPayloadBytes">> {
		const sizes = await mapDrained(
			[...this.#bundleIds],
			(id) => {
				checkTreeCancellation("published content usage", signal);
				return readBundleBytes(id);
			},
			1,
		);
		checkTreeCancellation("published content usage", signal);
		return {
			label: "Artefact content usage",
			scope: this.#scope,
			origin: { ...this.#origin },
			versionCount: this.#versionCount,
			declaredPayloadBytes: this.#declaredPayloadBytes,
			checkedLibraryBundleBytes: sizes.reduce((total, bytes) => checkedSum(total, bytes), 0),
			checkedOperationJournalBytes: this.#checkedOperationJournalBytes,
			unassignedOperationJournalBytes: this.#unassignedOperationJournalBytes,
			checkedAppDataStateBytes: this.#checkedAppDataStateBytes,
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
