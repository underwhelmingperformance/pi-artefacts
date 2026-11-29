import { Buffer } from "node:buffer";

import { InputValidationError } from "../domain/input-errors.ts";
import { ReferenceLimitError } from "../domain/retained-reference.ts";
import type { RetainedReferenceLimits } from "../domain/retained-reference.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { finaliseAtomicText, replaceAtomicText } from "./atomic-file.ts";
import { CheckedJsonRecordReader } from "./checked-json-record.ts";
import { errorCause } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import type { ManagedDirectory } from "./managed-descendants.ts";

export class ReferenceSnapshotFile {
	readonly #name: string;
	readonly #limits: RetainedReferenceLimits;
	readonly #io: AtomicFileIo;
	readonly #reader: CheckedJsonRecordReader;
	readonly #rename: typeof nodeAtomicMetadataIo.rename;

	constructor(
		name: string,
		limits: RetainedReferenceLimits,
		io: AtomicFileIo = nodeAtomicFileIo,
		rename = nodeAtomicMetadataIo.rename,
	) {
		this.#name = name;
		this.#limits = limits;
		this.#io = io;
		this.#rename = rename;
		this.#reader = new CheckedJsonRecordReader({
			maximumBytes: limits.snapshotBytes,
			failure: (_kind, path, cause) =>
				new StorageRecordError(path, cause ?? new InputValidationError("Missing or oversized ledger snapshot")),
		});
	}

	async #namespace(directory: ManagedDirectory): Promise<readonly string[]> {
		const names = await directory.names(this.#limits.namespaceEntries);
		const results = await Promise.allSettled(
			names.map(async (name) => {
				const temporary = /^\.atomic-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.tmp$/u.test(name);
				if ((name !== this.#name && !temporary) || !(await directory.file(name))) {
					throw new UnsafeStoreEntryError(directory.path);
				}
			}),
		);
		const failures = results.flatMap((result) => (result.status === "rejected" ? [errorCause(result.reason)] : []));
		if (failures.length > 1) {
			throw new AggregateError(failures, "Reference namespace inspection failed", { cause: failures[0] });
		}
		if (failures[0]) {
			throw failures[0];
		}
		if (names.length > 0 && !names.includes(this.#name)) {
			throw new StorageRecordError(directory.path, new InputValidationError("Partial ledger namespace"));
		}
		return names;
	}

	async read(directory: ManagedDirectory, initial: unknown, scope: LockScope): Promise<unknown> {
		const names = await this.#namespace(directory);
		if (!names.includes(this.#name)) {
			return initial;
		}
		const record = await this.#reader.read(directory, this.#name, scope);
		await record.verify();
		return record.value;
	}

	async write(
		directory: ManagedDirectory,
		snapshot: unknown,
		scope: LockScope,
		requireAuthority?: () => void,
	): Promise<void> {
		const text = JSON.stringify(snapshot);
		if (Buffer.byteLength(text, "utf8") > this.#limits.snapshotBytes) {
			throw new ReferenceLimitError("snapshotBytes", this.#limits.snapshotBytes);
		}
		const names = await this.#namespace(directory);
		// Atomic replacement needs one sibling file even when a snapshot already exists.
		if (names.length + 1 > this.#limits.namespaceEntries) {
			throw new ReferenceLimitError("namespaceEntries", this.#limits.namespaceEntries);
		}
		await directory.verify();
		const options = scope.signal ? { signal: scope.signal } : {};
		await (requireAuthority === undefined
			? replaceAtomicText(directory.path, this.#name, text, options, this.#io)
			: finaliseAtomicText(
					directory.path,
					this.#name,
					text,
					(temporary, path) => {
						requireAuthority();
						this.#rename(temporary, path);
					},
					options,
					this.#io,
				));
		// Rename commits the mutation; subsequent cancellation does not undo it.
		await directory.verify();
	}
}
