import { createHash } from "node:crypto";

import type { VersionInfo } from "../api/types.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import type {
	CommittedPublication,
	DraftPublicationReservation,
	StoredPublicationRecord,
} from "../domain/publication.ts";
import { publicationRecordContinues } from "../domain/publication.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import type { ManagedDirectoryIo } from "./managed-descendants.ts";
import { readReferenceManifest } from "./retained-reference-metadata.ts";
import type { StoreRoot } from "./store-root.ts";

export function isDraftReservation(record: StoredPublicationRecord): record is DraftPublicationReservation {
	return record.state === "draft-reserved" || record.state === "draft-failed";
}

export type PublicationInventory = Pick<CommittedPublication["version"], "sha256" | "files">;

export function requirePublicationContinuation(
	expected: StoredPublicationRecord,
	current: StoredPublicationRecord,
	inventory?: PublicationInventory,
): void {
	if (
		((isDraftReservation(expected) || expected.draftSource) && !publicationRecordContinues(expected, current)) ||
		(inventory &&
			!isDraftReservation(current) &&
			(inventory.sha256 !== current.result.version.sha256 ||
				JSON.stringify(inventory.files) !== JSON.stringify(current.result.version.files)))
	) {
		throw new StorageRecordError(
			"publication operation",
			new InputValidationError("Publication evidence disagrees with its original reservation or captured inventory"),
		);
	}
}

export interface PublicationCommitEvidence {
	readonly requestDigest: string;
	readonly versionDigest: string | undefined;
}

export function publicationCommitVersionDigest(version: VersionInfo): string {
	return createHash("sha256").update(JSON.stringify(version)).digest("hex");
}

/** Verifies manifest commitment without completing a journal or acquiring another native fence. */
export class PublicationCommitReads {
	readonly #root: StoreRoot;
	readonly #record: (operation: OperationKey) => Promise<StoredPublicationRecord>;
	readonly #directoryIo: ManagedDirectoryIo | undefined;

	constructor(
		root: StoreRoot,
		record: (operation: OperationKey) => Promise<StoredPublicationRecord>,
		directoryIo?: ManagedDirectoryIo,
	) {
		this.#root = root;
		this.#record = record;
		this.#directoryIo = directoryIo;
	}

	/** Prove commitment from an already matched manifest member and the current canonical journal. */
	static prove(
		record: StoredPublicationRecord,
		member: PublicationCommitEvidence | undefined,
	): CommittedPublication | undefined {
		if (!member) {
			if (record.state === "committed") {
				throw new StorageRecordError(
					"publication commit",
					new InputValidationError("Committed operation is not a manifest member"),
				);
			}
			return undefined;
		}
		if (isDraftReservation(record)) {
			throw new StorageRecordError(
				"publication commit",
				new InputValidationError("Manifest member lacks captured operation evidence"),
			);
		}
		if (
			member.requestDigest !== record.requestDigest ||
			member.versionDigest !== publicationCommitVersionDigest(record.result.version)
		) {
			throw new StorageRecordError(
				"publication commit",
				new InputValidationError("Manifest and reserved operation disagree"),
			);
		}
		return record.result;
	}

	async read(
		record: StoredPublicationRecord,
		options: { readonly signal?: Readonly<AbortSignal> | undefined } = {},
		validateRecord?: (record: StoredPublicationRecord) => void,
	): Promise<CommittedPublication | undefined> {
		const manifest = await readReferenceManifest(this.#root, record.result.version.ref, options, this.#directoryIo);
		const operationDigest = operationKeyDigest(record.operation);
		const member = manifest?.publications.find((entry) => operationKeyDigest(entry.operation) === operationDigest);
		if (member && isDraftReservation(record)) {
			const captured = await this.#record(record.operation);
			if (isDraftReservation(captured)) {
				throw new StorageRecordError(
					"publication commit",
					new InputValidationError("Manifest member lacks captured operation evidence"),
				);
			}
			requirePublicationContinuation(record, captured);
			validateRecord?.(captured);
			return this.read(captured, options, validateRecord);
		}
		const version = member && manifest?.versions.find((entry) => entry.ref.version === member.ref.version);
		return structuredClone(
			PublicationCommitReads.prove(
				record,
				member && {
					requestDigest: member.requestDigest,
					versionDigest: version && publicationCommitVersionDigest(version),
				},
			),
		);
	}
}
