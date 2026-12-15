import type { BigIntStats } from "node:fs";
import { lstat, mkdir, opendir } from "node:fs/promises";
import { join } from "node:path";

import type { RuntimeLeaseFileIdentity } from "../domain/runtime-lease.ts";
import { UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { errorCause, LockCancelledError, StorageIoError } from "./errors.ts";

export interface ManagedDirectoryHandle {
	readonly read: () => Promise<{ readonly name: string } | undefined>;
	readonly close: () => Promise<void>;
}

export interface ManagedDirectoryIo {
	readonly lstat: (
		path: string,
	) => Promise<Pick<BigIntStats, "dev" | "ino" | "mode" | "nlink" | "isDirectory" | "isFile" | "isSymbolicLink">>;
	readonly mkdir: (path: string, options: { readonly mode: number }) => Promise<void>;
	readonly opendir: (path: string, options: { readonly bufferSize: number }) => Promise<ManagedDirectoryHandle>;
}

export const nodeManagedDirectoryIo: ManagedDirectoryIo = {
	lstat: (path) => lstat(path, { bigint: true }),
	mkdir,
	opendir: async (path, options) => {
		const directory = await opendir(path, options);
		return {
			read: async () => (await directory.read()) ?? undefined,
			close: () => directory.close(),
		};
	},
};

export class ManagedEntryLimitError extends Error {
	override readonly name = "ManagedEntryLimitError";
	readonly path: string;
	constructor(path: string) {
		super("Managed directory exceeds its entry limit");
		this.path = path;
	}
}

interface DirectoryEvidence {
	readonly path: string;
	readonly device: bigint;
	readonly inode: bigint;
}

interface EntryIdentity extends DirectoryEvidence {
	readonly directory: boolean;
}

async function inspect(
	path: string,
	device: bigint,
	directory: boolean,
	io: ManagedDirectoryIo,
): Promise<EntryIdentity> {
	try {
		const info = await io.lstat(path);
		if (
			info.isSymbolicLink() ||
			info.dev !== device ||
			(info.mode & 0o077n) !== 0n ||
			(directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)
		) {
			throw new UnsafeStoreEntryError(path);
		}
		return { path, device, inode: info.ino, directory };
	} catch (error) {
		if (error instanceof UnsafeStoreEntryError) {
			throw error;
		}
		throw new StorageIoError(path, errorCause(error));
	}
}

async function verify(entry: EntryIdentity, io: ManagedDirectoryIo): Promise<void> {
	const current = await inspect(entry.path, entry.device, entry.directory, io);
	if (entry.inode !== current.inode) {
		throw new UnsafeStoreEntryError(entry.path);
	}
}

/** Snapshots managed descendants only; the caller retains ancestor admission and its mutation lock. */
export class ManagedDirectory {
	readonly path: string;
	readonly #entries: readonly EntryIdentity[];
	readonly #io: ManagedDirectoryIo;

	private constructor(entries: readonly EntryIdentity[], path: string, io: ManagedDirectoryIo) {
		this.#entries = entries;
		this.path = path;
		this.#io = io;
	}

	static async admit(
		path: string,
		io: ManagedDirectoryIo = nodeManagedDirectoryIo,
		beforeIo?: () => void,
	): Promise<ManagedDirectory> {
		beforeIo?.();
		const info = await Promise.try(() => io.lstat(path)).catch((error: unknown) => {
			if (error instanceof StorageIoError || error instanceof UnsafeStoreEntryError) {
				throw error;
			}
			throw new StorageIoError(path, errorCause(error));
		});
		beforeIo?.();
		return new ManagedDirectory([await inspect(path, info.dev, true, io)], path, io);
	}

	static fromStoreAdmission(
		root: Readonly<DirectoryEvidence>,
		directory: Readonly<DirectoryEvidence>,
		io: ManagedDirectoryIo = nodeManagedDirectoryIo,
	): ManagedDirectory {
		return new ManagedDirectory(
			[
				{ ...root, directory: true },
				{ ...directory, directory: true },
			],
			directory.path,
			io,
		);
	}

	get root(): ManagedDirectory {
		const [root] = this.#entries;
		if (!root) {
			throw new UnsafeStoreEntryError(this.path);
		}
		return new ManagedDirectory([root], root.path, this.#io);
	}

	async verify(): Promise<void> {
		const results = await Promise.allSettled(this.#entries.map((entry) => verify(entry, this.#io)));
		for (const result of results) {
			if (result.status === "rejected") {
				throw errorCause(result.reason);
			}
		}
	}

	async child(name: string, create = false, beforeIo?: () => void): Promise<ManagedDirectory> {
		const path = this.#childPath(name);
		beforeIo?.();
		await this.verify();
		if (create) {
			beforeIo?.();
			try {
				await this.#io.mkdir(path, { mode: 0o700 });
			} catch (error) {
				if (!hasFileErrorCode(error, "EEXIST")) {
					throw new StorageIoError(path, errorCause(error));
				}
			}
		}
		const [parent] = this.#entries;
		if (!parent) {
			throw new UnsafeStoreEntryError(this.path);
		}
		beforeIo?.();
		const entry = await inspect(path, parent.device, true, this.#io);
		beforeIo?.();
		await this.verify();
		return new ManagedDirectory([...this.#entries, entry], path, this.#io);
	}

	async file(
		name: string,
		beforeIo?: () => void,
	): Promise<((opened?: RuntimeLeaseFileIdentity) => Promise<void>) | undefined> {
		const path = this.#childPath(name);
		const [parent] = this.#entries;
		if (!parent) {
			throw new UnsafeStoreEntryError(this.path);
		}
		beforeIo?.();
		await this.verify();
		beforeIo?.();
		try {
			const entry = await inspect(path, parent.device, false, this.#io);
			return async (opened) => {
				beforeIo?.();
				await this.verify();
				beforeIo?.();
				await verify(entry, this.#io);
				if (opened && (opened.device !== String(entry.device) || opened.inode !== String(entry.inode))) {
					throw new UnsafeStoreEntryError(path);
				}
			};
		} catch (error) {
			if (error instanceof StorageIoError && hasFileErrorCode(error.cause, "ENOENT")) {
				return undefined;
			}
			throw error;
		}
	}

	async contains(name: string, beforeIo?: () => void): Promise<boolean> {
		const path = this.#childPath(name);
		beforeIo?.();
		await this.verify();
		beforeIo?.();
		try {
			await this.#io.lstat(path);
		} catch (error) {
			if (!hasFileErrorCode(error, "ENOENT")) {
				throw new StorageIoError(path, errorCause(error));
			}
			await this.verify();
			return false;
		}
		return true;
	}

	async names(maximum: number, checkCancellation?: () => void): Promise<readonly string[]> {
		const names: string[] = [];
		await this.inspectEntries(
			maximum,
			(name) => {
				names.push(name);
			},
			checkCancellation,
		);
		return names;
	}

	async inspectEntries(
		maximum: number,
		inspectEntry: (name: string) => void | Promise<void>,
		cancellation?: Readonly<AbortSignal> | (() => void),
	): Promise<void> {
		if (!Number.isSafeInteger(maximum) || maximum < 1) {
			throw new RangeError("Managed directory inspection requires a positive safe entry limit");
		}
		const checkCancellation =
			typeof cancellation === "function"
				? cancellation
				: () => {
						if (cancellation?.aborted === true) {
							throw new LockCancelledError(this.path);
						}
					};
		checkCancellation();
		await this.verify();
		checkCancellation();
		const directory = await Promise.try(() => this.#io.opendir(this.path, { bufferSize: 32 })).catch(
			(error: unknown) => {
				throw new StorageIoError(this.path, errorCause(error));
			},
		);
		const failures: Error[] = [];
		let count = 0;
		try {
			while (true) {
				checkCancellation();
				const entry = await Promise.try(() => directory.read()).catch((error: unknown) => {
					throw new StorageIoError(this.path, errorCause(error));
				});
				checkCancellation();
				if (!entry) {
					break;
				}
				if (count === maximum) {
					throw new ManagedEntryLimitError(this.path);
				}
				count += 1;
				await inspectEntry(entry.name);
			}
		} catch (error) {
			failures.push(errorCause(error));
		}
		try {
			await directory.close();
		} catch (error) {
			failures.push(new StorageIoError(this.path, errorCause(error)));
		}
		if (failures.length > 1) {
			throw new AggregateError(failures, "Managed directory inspection and close failed", { cause: failures[0] });
		}
		if (failures[0]) {
			throw failures[0];
		}
		checkCancellation();
		await this.verify();
		checkCancellation();
	}

	#childPath(name: string): string {
		if (!name || name === "." || name === ".." || /[/\\\0]/u.test(name)) {
			throw new UnsafeStoreEntryError(this.path);
		}
		return join(this.path, name);
	}
}
