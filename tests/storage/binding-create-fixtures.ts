import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { onTestFinished, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, Format } from "../../src/api/types.ts";
import { decodeBindingCreateRecord, ownBindingCreate } from "../../src/domain/binding-create.ts";
import type { BindingCreateRecord, CommittedBinding, CreateOrigin } from "../../src/domain/binding-create.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { BindingCreateGate } from "../../src/storage/binding-creates.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { FileTreeIo } from "../../src/storage/file-tree.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { binding, identity } from "../domain/storage-model-fixtures.ts";
import { publicationInput } from "./publication-fixtures.ts";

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

export function createProposal(
	{ id, artefactId }: Pick<BindingSnapshot, "id" | "artefactId"> = binding,
	storageId = identity.storageId,
) {
	const { operation, origin, requestDigest } = ownBindingCreate(createInput(), storageId);
	return {
		schemaVersion: 1,
		kind: "create",
		state: "reserved",
		operation,
		origin,
		requestDigest,
		result: {
			binding: {
				...binding,
				id,
				artefactId,
				generation: draftIdentifier("generation", `generation_${crypto.randomUUID()}`),
				feedback: { ...binding.feedback, bindingId: id },
				draft: {
					id: draftIdentifier("draft", `draft_${crypto.randomUUID()}`),
					directory: "/draft/files",
					entryFile: "index.html",
				},
			},
			initialArtefact: publicationInput().initialArtefact,
		},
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

export function createEvidence(root: StoreRoot, operation: OperationKey) {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"), { readOnly: true });
	return database
		.prepare("SELECT receipt, checksum FROM operation WHERE operation_key = ?")
		.get(operationKeyDigest(operation));
}

export function createRecord(root: StoreRoot, input: ReturnType<typeof createInput>) {
	return Promise.try(() => {
		const { operation } = ownBindingCreate(input, root.identity.storageId);
		const text = createEvidence(root, operation)?.["receipt"];
		if (typeof text !== "string") {
			throw new TypeError("Expected a binding creation receipt");
		}
		return decodeBindingCreateRecord(JSON.parse(text), operation);
	});
}

export function replaceCreateRecord(root: StoreRoot, record: BindingCreateRecord) {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
	const text = JSON.stringify(record);
	const checksum = createHash("sha256").update(text).digest("hex");
	database
		.prepare("INSERT OR REPLACE INTO operation(receipt, checksum, operation_key) VALUES (?, ?, ?)")
		.run(text, checksum, operationKeyDigest(record.operation));
}

export function corruptCreateRecord(root: StoreRoot, operation: OperationKey) {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
	database
		.prepare("UPDATE operation SET receipt = receipt || ' ' WHERE operation_key = ?")
		.run(operationKeyDigest(operation));
}

interface CreateHooks {
	readonly beforeCommit?: () => Promise<void> | void;
	readonly afterCommit?: (record: BindingCreateRecord) => void;
	readonly afterReserve?: (record: BindingCreateRecord) => void;
	readonly beforeRead?: () => void;
}

export function observeCreates(root: StoreRoot, hooks: CreateHooks) {
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const queries = publications(scope);
		const commit = queries.commitCreate.bind(queries);
		const reserve = queries.reserveCreate.bind(queries);
		const read = queries.read.bind(queries);
		queries.read = (...args) => {
			hooks.beforeRead?.();
			return read(...args);
		};
		queries.reserveCreate = async (...args) => {
			const record = await reserve(...args);
			hooks.afterReserve?.(record);
			return record;
		};
		queries.commitCreate = async (...args) => {
			await hooks.beforeCommit?.();
			const record = await commit(...args);
			hooks.afterCommit?.(record);
			return record;
		};
		return queries;
	});
	onTestFinished(() => {
		spy.mockRestore();
	});
}

export function pauseCreateCommit(root: StoreRoot) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	observeCreates(root, {
		beforeCommit: () => {
			entered.resolve();
			return release.promise;
		},
	});
	return { entered: entered.promise, release: release.resolve };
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
