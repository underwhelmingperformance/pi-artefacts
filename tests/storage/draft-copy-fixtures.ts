import { constants } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { Format } from "../../src/api/types.ts";
import { bindingCreateOwner } from "../../src/domain/binding-create.ts";
import { decodeCopyAttachmentRecord, ownDraftCopyAttachment } from "../../src/domain/copy-attachment.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS } from "../../src/storage/publication-namespace.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { createInput, createRecord, CreateProtocol } from "./binding-create-fixtures.ts";

export function draftCopyGate() {
	const gate = new CreateProtocol();
	gate.anchor = "copied-anchor";
	return gate;
}

export async function draftCopySource(root: StoreRoot, format: Format = "html", feedback: "pi" | "consumer" = "pi") {
	const create = createInput(format);
	const original = await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(create, scope));
	const record = await createRecord(root, create);
	const owner = bindingCreateOwner(record);
	await mkdir(join(original.binding.draft.directory, "assets"));
	await writeFile(join(original.binding.draft.directory, "assets/binary.bin"), new Uint8Array([0, 255, 128, 1]));
	await writeFile(
		join(original.binding.draft.directory, original.binding.draft.entryFile),
		"<!doctype html><title>Dirty entry</title><p>Unpublished edits</p>",
	);
	const inspection = await root.run((scope) => new Drafts(root).inspect({ id: original.binding.draft.id }, scope));
	const input = {
		operationId: newOperationId(),
		origin: { sessionId: "copied-session", consumerId: "copied-consumer", anchorEntryId: "copied-anchor" },
		workspaceId: "copied-workspace",
		request: {
			mode: "copy",
			feedback,
			source: {
				kind: "draft",
				id: inspection.draft.id,
				birthOwner: inspection.birthOwner,
				format: inspection.format,
				title: "Copy title",
				description: "Copy description",
			},
		},
	} as const;
	return { input, original, owner };
}

export type DraftCopyInput = Awaited<ReturnType<typeof draftCopySource>>["input"];
export type DraftCopyWritePhase = "reservation" | "capture-amendment" | "committed";

export function draftCopyRecordIo(
	root: StoreRoot,
	input: DraftCopyInput,
	afterClose: (phase: DraftCopyWritePhase) => Promise<void>,
): AtomicFileIo {
	const owned = ownDraftCopyAttachment(input, root.identity.storageId);
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			if ((flags & constants.O_WRONLY) === 0) {
				return handle;
			}
			let written = new Uint8Array(0);
			let complete = false;
			let eligible = true;
			return {
				...handle,
				// Atomic record writes request the remaining suffix of one bounded journal.
				write: async (buffer, offset, length, position) => {
					complete = false;
					const result = await handle.write(buffer, offset, length, position);
					if (
						!eligible ||
						position !== written.byteLength ||
						!Number.isInteger(result.bytesWritten) ||
						result.bytesWritten <= 0 ||
						result.bytesWritten > length ||
						position + length > DEFAULT_PUBLICATION_OPERATION_LIMITS.recordBytes
					) {
						eligible = false;
						return result;
					}
					const extended = new Uint8Array(position + result.bytesWritten);
					extended.set(written);
					extended.set(buffer.subarray(offset, offset + result.bytesWritten), position);
					written = extended;
					complete = result.bytesWritten === length;
					return result;
				},
				close: async () => {
					const completed = complete;
					complete = false;
					await handle.close();
					if (!completed) {
						return;
					}
					const raw: unknown = JSON.parse(new TextDecoder().decode(written));
					const record = decodeCopyAttachmentRecord(raw, owned.operation, root.fileLimits);
					if (record.state === "committed") {
						await afterClose("committed");
						return;
					}
					await afterClose(record.capture ? "capture-amendment" : "reservation");
				},
			};
		},
	};
}

export async function draftCopyRecord(root: StoreRoot, input: DraftCopyInput) {
	const owned = ownDraftCopyAttachment(input, root.identity.storageId);
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
	return decodeCopyAttachmentRecord(raw, owned.operation, root.fileLimits);
}
