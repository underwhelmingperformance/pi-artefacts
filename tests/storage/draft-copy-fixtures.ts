import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { Format } from "../../src/api/types.ts";
import { bindingCreateOwner } from "../../src/domain/binding-create.ts";
import { decodeCopyAttachmentRecord, ownDraftCopyAttachment } from "../../src/domain/copy-attachment.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { attachmentEvidence } from "./attachment-evidence.ts";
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
				title: original.initialArtefact.title,
				description: original.initialArtefact.description,
			},
		},
	} as const;
	return { input, original, owner };
}

export type DraftCopyInput = Awaited<ReturnType<typeof draftCopySource>>["input"];
export function draftCopyRecord(root: StoreRoot, input: DraftCopyInput) {
	return Promise.try(() => {
		const owned = ownDraftCopyAttachment(input, root.identity.storageId);
		const raw: unknown = attachmentEvidence(root, owned.operation);
		return decodeCopyAttachmentRecord(raw, owned.operation, root.fileLimits);
	});
}
