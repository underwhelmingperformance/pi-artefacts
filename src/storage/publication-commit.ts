import { InputValidationError } from "../domain/input-errors.ts";
import type { CommittedPublication, PublicationRecord } from "../domain/publication.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import { readReferenceManifest } from "./retained-reference-metadata.ts";
import type { StoreRoot } from "./store-root.ts";

/** Verifies manifest commitment without completing a journal or acquiring another native fence. */
export class PublicationCommitReads {
	readonly #root: StoreRoot;

	constructor(root: StoreRoot) {
		this.#root = root;
	}

	async read(
		record: PublicationRecord,
		options: { readonly signal?: Readonly<AbortSignal> | undefined } = {},
	): Promise<CommittedPublication | undefined> {
		const manifest = await readReferenceManifest(this.#root, record.result.version.ref, options);
		const member = manifest?.publications.find(
			(entry) => operationKeyDigest(entry.operation) === operationKeyDigest(record.operation),
		);
		if (!member) {
			if (record.state === "committed") {
				throw new StorageRecordError(
					"publication commit",
					new InputValidationError("Committed operation is not a manifest member"),
				);
			}
			return undefined;
		}
		const version = manifest?.versions.find((entry) => entry.ref.version === member.ref.version);
		if (
			member.requestDigest !== record.requestDigest ||
			JSON.stringify(version) !== JSON.stringify(record.result.version)
		) {
			throw new StorageRecordError(
				"publication commit",
				new InputValidationError("Manifest and reserved operation disagree"),
			);
		}
		return structuredClone(record.result);
	}
}
