import type { PublishedContentUsage, Scope, VersionInfo } from "../api/types.ts";
import type { DraftRecord } from "../domain/draft.ts";
import { InputValidationError, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope, publicationFields } from "../domain/publication.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import type { CatalogueOrigin } from "./artefact-catalogue.ts";
import { checkTreeCancellation } from "./sealed-tree.ts";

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

	add(entry: CatalogueOrigin & { readonly versions: readonly VersionInfo[] }): void {
		if (!this.#includesOrigin(entry)) {
			return;
		}
		this.#versionCount = checkedSum(this.#versionCount, entry.versions.length);
		for (const version of entry.versions) {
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
		let checkedLibraryBundleBytes = 0;
		for await (const bytes of this.#bundleSizes(readBundleBytes, signal)) {
			checkedLibraryBundleBytes = checkedSum(checkedLibraryBundleBytes, bytes);
		}
		checkTreeCancellation("published content usage", signal);
		return {
			label: "Artefact content usage",
			scope: this.#scope,
			origin: { ...this.#origin },
			versionCount: this.#versionCount,
			declaredPayloadBytes: this.#declaredPayloadBytes,
			checkedLibraryBundleBytes,
			checkedOperationJournalBytes: this.#checkedOperationJournalBytes,
			unassignedOperationJournalBytes: this.#unassignedOperationJournalBytes,
			checkedAppDataStateBytes: this.#checkedAppDataStateBytes,
		};
	}

	async *#bundleSizes(readBundleBytes: (id: string) => Promise<number>, signal?: Readonly<AbortSignal>) {
		for (const id of this.#bundleIds) {
			checkTreeCancellation("published content usage", signal);
			yield readBundleBytes(id);
		}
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
