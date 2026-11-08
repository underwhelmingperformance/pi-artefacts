import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { errorCause } from "./errors.ts";
import type { ManagedDirectory } from "./managed-descendants.ts";
import { byteDigest, readBounded, withClosedHandle } from "./sealed-tree-io.ts";
import { checkTreeCancellation, requireSameFile, TreeVerificationError } from "./sealed-tree.ts";
import type { TreeReadIo } from "./sealed-tree.ts";

export interface CheckedJsonRecord {
	readonly value: unknown;
	readonly verify: () => Promise<void>;
}

export interface CheckedJsonRecordPolicy {
	readonly maximumBytes: number;
	readonly failure: (kind: "missing" | "corrupt", path: string, cause?: Readonly<Error>) => Error;
}

export interface CheckedRecordMetadataIo {
	readonly lstat: (path: string) => Promise<Stats>;
	readonly stat: (handle: Pick<FileHandle, "stat">) => Promise<Stats>;
}

const nodeRecordMetadataIo: CheckedRecordMetadataIo = {
	lstat: (path) => lstat(path),
	stat: (handle) => handle.stat(),
};

const nodeRecordIo: TreeReadIo = {
	openRead: (path) => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
};

/** Binds namespace limits and evidence errors; rechecks raw record bytes after payload verification. */
export class CheckedJsonRecordReader {
	readonly #policy: CheckedJsonRecordPolicy;
	readonly #io: TreeReadIo;
	readonly #metadata: CheckedRecordMetadataIo;

	constructor(
		policy: CheckedJsonRecordPolicy,
		io: TreeReadIo = nodeRecordIo,
		metadata: CheckedRecordMetadataIo = nodeRecordMetadataIo,
	) {
		this.#policy = policy;
		this.#io = io;
		this.#metadata = metadata;
	}

	async read(
		directory: ManagedDirectory,
		name: string,
		options: { readonly signal?: Readonly<AbortSignal> | undefined } = {},
	): Promise<CheckedJsonRecord> {
		const { maximumBytes, failure } = this.#policy;
		const path = join(directory.path, name);
		const verify = await directory.file(name);
		if (!verify) {
			throw failure("missing", path);
		}
		const before = await this.#metadata.lstat(path);
		if (before.size > maximumBytes) {
			throw failure("corrupt", path);
		}
		checkTreeCancellation(path, options.signal);
		const handle = await this.#io.openRead(path);
		const original = await withClosedHandle(handle, async () => {
			requireSameFile(path, before, await this.#metadata.stat(handle));
			const bytes = await readBounded(handle, before.size);
			if (bytes.byteLength !== before.size) {
				throw failure("corrupt", path);
			}
			requireSameFile(path, before, await this.#metadata.stat(handle));
			try {
				const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
				return { value: parsed, digest: byteDigest(bytes) };
			} catch (error) {
				throw failure("corrupt", path, errorCause(error));
			}
		});
		const checkIdentity = async () => {
			await verify();
			requireSameFile(path, before, await this.#metadata.lstat(path));
			checkTreeCancellation(path, options.signal);
		};
		await checkIdentity();
		const check = async () => {
			await checkIdentity();
			const reader = await this.#io.openRead(path);
			await withClosedHandle(reader, async () => {
				requireSameFile(path, before, await this.#metadata.stat(reader));
				const bytes = await readBounded(reader, before.size);
				if (bytes.byteLength !== before.size || byteDigest(bytes) !== original.digest) {
					throw new TreeVerificationError(path);
				}
				requireSameFile(path, before, await this.#metadata.stat(reader));
			});
			await checkIdentity();
		};
		return { value: original.value, verify: check };
	}
}
