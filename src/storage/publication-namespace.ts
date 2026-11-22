import { Buffer } from "node:buffer";
import { basename, join } from "node:path";

import type { BindingSnapshot, OperationOrigin } from "../api/types.ts";
import { decodeBindingCheckoutRecord } from "../domain/binding-checkout.ts";
import type { BindingCheckoutRecord } from "../domain/binding-checkout.ts";
import { decodeBindingCreateRecord } from "../domain/binding-create.ts";
import type { BindingCreateRecord } from "../domain/binding-create.ts";
import { decodeCopyAttachmentRecord } from "../domain/copy-attachment.ts";
import type { CopyAttachmentRecord } from "../domain/copy-attachment.ts";
import { dataFields, fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import { decodeStoredPublicationRecord, PublicationConflictError } from "../domain/publication.ts";
import type { StoredPublicationRecord } from "../domain/publication.ts";
import { decodeReferenceAttachmentRecord } from "../domain/reference-attachment.ts";
import type { ReferenceAttachmentRecord } from "../domain/reference-attachment.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { finaliseAtomicText, readAtomicText, replaceAtomicText } from "./atomic-file.ts";
import { errorCause } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import { PublicationCommitReads } from "./publication-commit.ts";
import { mapDrained } from "./sealed-tree-io.ts";
import type { StoreRoot } from "./store-root.ts";

export interface CommittedPredecessor {
	readonly operation: OperationKey;
	readonly origin: OperationOrigin;
}

export type StoredOperation =
	| StoredPublicationRecord
	| BindingCreateRecord
	| ReferenceAttachmentRecord
	| CopyAttachmentRecord
	| BindingCheckoutRecord;

export function isReferenceAttachment(record: StoredOperation): record is ReferenceAttachmentRecord {
	return record.kind === "attach" && record.request.mode === "reference";
}

export function isCopyAttachment(record: StoredOperation): record is CopyAttachmentRecord {
	return record.kind === "attach" && record.request.mode === "copy";
}

export interface PublicationOperationLimits {
	readonly entries: number;
	readonly recordBytes: number;
}

export const DEFAULT_PUBLICATION_OPERATION_LIMITS: PublicationOperationLimits = Object.freeze({
	entries: 4096,
	recordBytes: 1_048_576,
});

export function parsePublicationOperationLimits(value: unknown): PublicationOperationLimits {
	const fields = fixedDataFields(value, [["entries", "recordBytes"]]);
	const entries = fields.get("entries");
	const recordBytes = fields.get("recordBytes");
	if (
		typeof entries !== "number" ||
		!Number.isSafeInteger(entries) ||
		entries < 3 ||
		typeof recordBytes !== "number" ||
		!Number.isSafeInteger(recordBytes) ||
		recordBytes === Number.MAX_SAFE_INTEGER ||
		recordBytes < 1
	) {
		throw new InputValidationError("Invalid publication operation limits");
	}
	return { entries, recordBytes };
}

export class PublicationOperationMissingError extends Error {
	override readonly name = "PublicationOperationMissingError";
	constructor() {
		super("Publication operation is not present in this scope");
	}
}

export class PublicationPartialOperationError extends Error {
	override readonly name = "PublicationPartialOperationError";
	constructor() {
		super("Unreserved operation content is preserved and cannot be adopted");
	}
}

export class PublicationOperationLimitError extends Error {
	override readonly name = "PublicationOperationLimitError";
	readonly kind: "entries" | "recordBytes";
	readonly maximum: number;
	constructor(kind: PublicationOperationLimitError["kind"], maximum: number) {
		super("Publication operation capacity is full");
		this.kind = kind;
		this.maximum = maximum;
	}
}

function isStorageRecordError(value: unknown): value is StorageRecordError {
	if (!Error.isError(value)) {
		return false;
	}
	try {
		return value instanceof StorageRecordError;
	} catch {
		// Native Errors can retain their identity while their prototype chain becomes uninspectable.
		return false;
	}
}

/** Read under the operation lock or namespace fence; mutate only under the common namespace fence. */
export class PublicationNamespace {
	readonly #root: StoreRoot;
	readonly #limits: PublicationOperationLimits;
	readonly #io: AtomicFileIo | undefined;
	constructor(root: StoreRoot, limits: PublicationOperationLimits, io?: AtomicFileIo) {
		this.#root = root;
		this.#limits = limits;
		this.#io = io;
	}

	async directory(): Promise<ManagedDirectory> {
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		return ancestor.child("operations");
	}

	async admit(operation: OperationKey): Promise<void> {
		const directory = await this.directory();
		const names = await directory.names(this.#limits.entries);
		const digest = operationKeyDigest(operation);
		if (names.includes(`${digest}.capture`)) {
			throw new PublicationPartialOperationError();
		}
		this.#checkCapacity(names, digest);
	}

	#checkCapacity(names: readonly string[], digest: string): void {
		const roots = new Set<string>([digest]);
		let unknown = 0;
		for (const name of names) {
			const match = /^(?<digest>[a-f\d]{64})\.(?:json|capture)$/u.exec(name);
			const root = match?.groups?.["digest"];
			if (root === undefined) {
				unknown += 1;
			} else {
				roots.add(root);
			}
		}
		// One shared sibling-temp slot is sufficient because record replacements use the common fence.
		if (roots.size * 2 + unknown + 1 > this.#limits.entries) {
			throw new PublicationOperationLimitError("entries", this.#limits.entries);
		}
	}

	read(operation: OperationKey): Promise<StoredOperation | undefined> {
		return this.readName(basename(this.#root.operationPaths(operation).record), operation);
	}

	async readName(name: string, expected?: OperationKey): Promise<StoredOperation | undefined> {
		const stored = await this.readNamedRecord(name, expected);
		return stored?.record;
	}

	async readNamedRecord(
		name: string,
		expected?: OperationKey,
	): Promise<{ readonly record: StoredOperation; readonly bytes: number } | undefined> {
		const directory = await this.directory();
		const verify = await directory.file(name);
		const stored = await readAtomicText(directory.path, name, this.#limits.recordBytes, {}, this.#io);
		await verify?.();
		await directory.verify();
		if (stored.status === "missing") {
			if (verify) {
				throw new StorageRecordError("publication operation", new InputValidationError("Operation disappeared"));
			}
			return undefined;
		}
		try {
			const value: unknown = JSON.parse(stored.text);
			const kind = dataFields(value).get("kind");
			let record: StoredOperation | undefined = undefined;
			if (kind === "create") {
				record = decodeBindingCreateRecord(value, expected);
			} else if (kind === "checkout") {
				record = decodeBindingCheckoutRecord(value, expected);
			} else if (kind === "attach") {
				record =
					dataFields(dataFields(value).get("request")).get("mode") === "copy"
						? decodeCopyAttachmentRecord(value, expected, this.#root.fileLimits)
						: decodeReferenceAttachmentRecord(value, expected);
			} else {
				record = decodeStoredPublicationRecord(value, expected, this.#root.modelLimits);
			}
			if (basename(this.#root.operationPaths(record.operation).record) !== name) {
				throw new InputValidationError("Operation filename disagrees with scope");
			}
			if (
				(record.kind === "create" || record.kind === "attach" || record.kind === "checkout") &&
				record.result.binding.draft.directory !== join(this.#root.paths.drafts, record.result.binding.draft.id, "files")
			) {
				throw new InputValidationError("Reserved draft path disagrees with its store");
			}
			return { record, bytes: stored.bytes };
		} catch (error) {
			if (isStorageRecordError(error)) {
				throw error;
			}
			throw new StorageRecordError("publication operation", errorCause(error));
		}
	}

	/** Keep the namespace fence acquired until the final commit uses these original operation facts. */
	async committedPredecessors(
		binding: BindingSnapshot,
		operation: OperationKey,
		scope: LockScope,
	): Promise<readonly CommittedPredecessor[]> {
		const directory = await this.directory();
		const names = await directory.names(this.#limits.entries);
		const own = operationKeyDigest(operation);
		const publications = new PublicationCommitReads(this.#root, (key) => this.#publication(key));
		const predecessors = await mapDrained(
			names.filter((entry) => /^[a-f\d]{64}\.json$/u.test(entry)).toSorted(),
			async (name): Promise<CommittedPredecessor | undefined> => {
				const record = await this.readName(name);
				if (!record) {
					throw new PublicationOperationMissingError();
				}
				if ((record.kind !== "checkout" && record.kind !== "publish") || operationKeyDigest(record.operation) === own) {
					return undefined;
				}
				const expected = record.kind === "checkout" ? record.expectedBinding : record.binding;
				if (expected.id !== binding.id || expected.generation !== binding.generation) {
					return undefined;
				}
				const committed =
					record.kind === "checkout"
						? record.state === "committed"
						: (await publications.read(record, scope)) !== undefined;
				return committed ? structuredClone({ operation: record.operation, origin: record.origin }) : undefined;
			},
		);
		return predecessors.filter((record) => record !== undefined);
	}

	async #publication(operation: OperationKey): Promise<StoredPublicationRecord> {
		const record = await this.read(operation);
		if (!record) {
			throw new PublicationOperationMissingError();
		}
		if (record.kind !== "publish") {
			throw new PublicationConflictError("operation");
		}
		return record;
	}

	async write(
		record: StoredOperation,
		scope: LockScope,
		finalise?: (temporary: string, path: string) => void,
	): Promise<void> {
		const text = JSON.stringify(record);
		if (Buffer.byteLength(text) > this.#limits.recordBytes) {
			throw new PublicationOperationLimitError("recordBytes", this.#limits.recordBytes);
		}
		const directory = await this.directory();
		const name = basename(this.#root.operationPaths(record.operation).record);
		this.#checkCapacity(await directory.names(this.#limits.entries), operationKeyDigest(record.operation));
		await directory.file(name);
		const options = scope.signal ? { signal: scope.signal } : {};
		await (finalise
			? finaliseAtomicText(directory.path, name, text, finalise, options, this.#io)
			: replaceAtomicText(directory.path, name, text, options, this.#io));
		await directory.verify();
	}
}
