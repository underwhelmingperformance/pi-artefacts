import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { Format } from "../../src/api/types.ts";
import { decodeBindingCreateRecord, ownBindingCreate } from "../../src/domain/binding-create.ts";
import type { CommittedBinding, CreateOrigin } from "../../src/domain/binding-create.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { BindingCreateGate } from "../../src/storage/binding-creates.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { FileTreeIo } from "../../src/storage/file-tree.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";

export async function draftTree(directory: string) {
	const entries = await readdir(directory, { recursive: true, withFileTypes: true });
	return Promise.all(
		entries.map(async (entry) => {
			const path = join(entry.parentPath, entry.name);
			return { path: relative(directory, path), content: entry.isFile() ? await readFile(path, "utf8") : undefined };
		}),
	);
}

export function createInput(format: Format = "html", feedback: "pi" | "consumer" = "pi") {
	return {
		operationId: newOperationId(),
		origin: { sessionId: "session", consumerId: "consumer", anchorEntryId: "anchor" },
		workspaceId: "workspace",
		request: { format, title: "Title", description: "Description", feedback },
	} as const;
}

export class CreateProtocol implements BindingCreateGate {
	active = true;
	anchor = "anchor";
	readonly consumed: { readonly origin: CreateOrigin; readonly result: CommittedBinding }[] = [];
	validate(origin: CreateOrigin): boolean {
		return this.active && origin.anchorEntryId === this.anchor;
	}
	consume(origin: CreateOrigin, result: CommittedBinding): void {
		if (!this.consumed.some((entry) => entry.result.binding.id === result.binding.id)) {
			this.consumed.push(structuredClone({ origin, result }));
		}
	}
}

export async function createRecord(root: StoreRoot, input: ReturnType<typeof createInput>) {
	const owned = ownBindingCreate(input, root.identity.storageId);
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
	return decodeBindingCreateRecord(raw, owned.operation);
}

export function commitStage(entered: () => void, release: Promise<void>): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			let written = new Uint8Array(0);
			let committed = false;
			return {
				...handle,
				write: async (buffer, offset, length, position) => {
					const result = await handle.write(buffer, offset, length, position);
					const end = position + result.bytesWritten;
					if (end > written.byteLength) {
						const extended = new Uint8Array(end);
						extended.set(written);
						written = extended;
					}
					written.set(buffer.subarray(offset, offset + result.bytesWritten), position);
					committed = new TextDecoder().decode(written).includes('"state":"committed"');
					return result;
				},
				close: async () => {
					await handle.close();
					if (committed) {
						entered();
						await release;
					}
				},
			};
		},
	};
}

export function commitRenameFault(fault: "throw" | "cancel" | "cancel-and-throw", abort: () => void) {
	return (source: string, destination: string) => {
		nodeAtomicMetadataIo.rename(source, destination);
		if (fault !== "throw") {
			abort();
		}
		if (fault !== "cancel") {
			throw new Error("Committed rename reported failure");
		}
	};
}

export function corruptingCommitIo(): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				write: (buffer, offset, length, position) => {
					const text = new TextDecoder().decode(buffer);
					const bytes = text.includes('"state":"committed"')
						? new TextEncoder().encode("{}".padEnd(buffer.byteLength, " "))
						: buffer;
					return handle.write(bytes, offset, length, position);
				},
			};
		},
	};
}

export function closingCreateLocks(
	root: StoreRoot,
	target: string,
	phase: string,
	committed: () => boolean,
): KernelLockProvider {
	let injected = false;
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			const eligible = () =>
				committed() &&
				!injected &&
				(target === "namespace" ? path.endsWith("/operations.lock") : path.includes(`/${target}-`));
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (phase === "post-check" && eligible()) {
							injected = true;
							await rename(path, `${path}.previous`);
							await writeFile(path, "", { mode: 0o600 });
						}
						return result;
					}, signal),
				close: async () => {
					await lock.close();
					if (phase === "close" && eligible()) {
						injected = true;
						throw new Error("Native lock closed before reporting failure");
					}
				},
			};
		},
	};
}

export function blockedDraftClose(
	entered: (file: string) => void,
	release: Promise<void>,
	failure?: Readonly<Error>,
): FileTreeIo {
	return {
		createDirectory: async (path) => {
			await mkdir(path, { mode: 0o700 });
		},
		openExclusive: async (path) => {
			const handle = await open(
				path,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
				0o600,
			);
			const close = handle.close.bind(handle);
			vi.spyOn(handle, "close").mockImplementation(async () => {
				entered(path);
				await release;
				await close();
				if (failure) {
					throw errorCause(failure);
				}
			});
			return handle;
		},
	};
}

export function interruptedReservation(): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		rename: async (source, destination) => {
			await nodeAtomicFileIo.rename(source, destination);
			throw new Error("Reservation rename completed before reporting failure");
		},
	};
}
