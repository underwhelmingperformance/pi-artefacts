import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { errorCause } from "./errors.ts";
import type { ManagedDirectory } from "./managed-descendants.ts";
import { byteDigest, withClosedHandle } from "./sealed-tree-io.ts";
import { checkTreeCancellation, requireSameFile, TreeVerificationError } from "./sealed-tree.ts";
import type { TreeReadIo } from "./sealed-tree.ts";

export interface CheckedJsonRecord {
	readonly value: unknown;
	readonly bytes: number;
	readonly digest: string;
	readonly fileIdentity?: { readonly device: bigint; readonly inode: bigint };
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
		options: {
			readonly signal?: Readonly<AbortSignal> | undefined;
			readonly requireAdmission?: () => void;
			readonly includeFileIdentity?: true;
		} = {},
	): Promise<CheckedJsonRecord> {
		const { maximumBytes, failure } = this.#policy;
		const { signal, requireAdmission, includeFileIdentity } = options;
		const path = join(directory.path, name);
		const beforeIo = () => {
			checkTreeCancellation(path, signal);
			requireAdmission?.();
		};
		const verify = await directory.file(name, beforeIo);
		if (!verify) {
			requireAdmission?.();
			throw failure("missing", path);
		}
		beforeIo();
		const before = await this.#metadata.lstat(path);
		if (before.size > maximumBytes) {
			throw failure("corrupt", path);
		}
		beforeIo();
		const handle = await this.#io.openRead(path);
		const original = await withClosedHandle(handle, async () => {
			let evidence: Pick<CheckedJsonRecord, "fileIdentity"> = {};
			if (includeFileIdentity === true) {
				beforeIo();
				const { dev, ino } = await handle.stat({ bigint: true });
				evidence = { fileIdentity: { device: dev, inode: ino } };
			}
			const bytes = await this.#readSnapshot(path, handle, before, beforeIo);
			if (bytes.byteLength !== before.size) {
				throw failure("corrupt", path);
			}
			requireAdmission?.();
			requireSameFile(path, before, await this.#metadata.stat(handle));
			try {
				const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
				return { value: parsed, bytes: bytes.byteLength, digest: byteDigest(bytes), ...evidence };
			} catch (error) {
				throw failure("corrupt", path, errorCause(error));
			}
		});
		const checkIdentity = async () => {
			await verify();
			beforeIo();
			requireSameFile(path, before, await this.#metadata.lstat(path));
			beforeIo();
		};
		await checkIdentity();
		const check = async () => {
			await checkIdentity();
			beforeIo();
			const reader = await this.#io.openRead(path);
			await withClosedHandle(reader, async () => {
				const bytes = await this.#readSnapshot(path, reader, before, beforeIo);
				if (bytes.byteLength !== before.size || byteDigest(bytes) !== original.digest) {
					throw new TreeVerificationError(path);
				}
				requireAdmission?.();
				requireSameFile(path, before, await this.#metadata.stat(reader));
			});
			await checkIdentity();
		};
		return { ...original, verify: check };
	}

	async #readSnapshot(
		path: string,
		handle: Readonly<Pick<FileHandle, "read" | "stat">>,
		before: Readonly<Stats>,
		beforeIo: () => void,
	): Promise<Uint8Array> {
		beforeIo();
		const stat = await this.#metadata.stat(handle);
		beforeIo();
		requireSameFile(path, before, stat);
		// Read one byte beyond the admitted size to detect growth.
		const bytes = new Uint8Array(before.size + 1);
		const read = async (position: number): Promise<Uint8Array> => {
			const { bytesRead } = await handle.read(bytes, position, Math.min(65_536, bytes.length - position), position);
			beforeIo();
			if (bytesRead === 0) {
				return bytes.subarray(0, position);
			}
			const next = position + bytesRead;
			return next === bytes.length ? bytes : read(next);
		};
		return read(0);
	}
}
