import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { copyAttachmentOwner } from "../../src/domain/copy-attachment.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { draftCopyGate, draftCopyRecord, draftCopySource } from "./draft-copy-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

describe("unpublished draft copy attachments", () => {
	it.each([
		{ format: "html", feedback: "pi", extraFeedback: {} },
		{ format: "html", feedback: "consumer", extraFeedback: { consumerId: "copied-consumer" } },
	] as const)(
		"copies dirty $format bytes with independent $feedback ownership",
		async ({ format, feedback, extraFeedback }) => {
			await withReferenceStore(async (root) => {
				const { input, original, owner } = await draftCopySource(root, format, feedback);
				const sourceFiles = await root.run((scope) =>
					new Drafts(root).collect({ id: original.binding.draft.id, owner }, scope),
				);
				const gate = draftCopyGate();
				const copies = new CopyAttachments(root, gate);
				const copied = await root.run((scope) => copies.attachDraft(input, scope));
				const record = await draftCopyRecord(root, input);
				const files = await root.run((scope) =>
					new Drafts(root).collect({ id: copied.binding.draft.id, owner: copyAttachmentOwner(record) }, scope),
				);
				expect(copied).toStrictEqual({
					binding: {
						id: copied.binding.id,
						artefactId: copied.binding.artefactId,
						generation: copied.binding.generation,
						draft: {
							id: copied.binding.draft.id,
							directory: copied.binding.draft.directory,
							entryFile: original.binding.draft.entryFile,
						},
						feedback: {
							kind: feedback,
							sessionId: input.origin.sessionId,
							bindingId: copied.binding.id,
							...extraFeedback,
						},
					},
					initialArtefact: {
						format,
						title: original.initialArtefact.title,
						description: original.initialArtefact.description,
						workspaceId: input.workspaceId,
						sessionId: input.origin.sessionId,
					},
				});
				const artefacts = await readdir(root.paths.artefacts);
				expect({
					files: OwnedFiles.filesOf(files),
					distinct: [
						copied.binding.id !== original.binding.id,
						copied.binding.artefactId !== original.binding.artefactId,
						copied.binding.generation !== original.binding.generation,
						copied.binding.draft.id !== original.binding.draft.id,
					],
					published: artefacts.includes(copied.binding.artefactId),
				}).toStrictEqual({
					files: OwnedFiles.filesOf(sourceFiles),
					distinct: [true, true, true, true],
					published: false,
				});
				expect(
					OwnedFiles.filesOf(
						await root.run((scope) => new Drafts(root).collect({ id: original.binding.draft.id, owner }, scope)),
					),
				).toStrictEqual(OwnedFiles.filesOf(sourceFiles));
				await writeFile(join(copied.binding.draft.directory, copied.binding.draft.entryFile), "destination edits");
				gate.active = false;
				await expect(root.run((scope) => copies.attachDraft(input, scope))).resolves.toStrictEqual(copied);
				await expect(
					readFile(join(copied.binding.draft.directory, copied.binding.draft.entryFile), "utf8"),
				).resolves.toBe("destination edits");
			});
		},
	);
});
