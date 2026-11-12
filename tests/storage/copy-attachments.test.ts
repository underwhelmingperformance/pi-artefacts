import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import {
	copyAttachmentOwner,
	decodeCopyAttachmentRecord,
	ownCopyAttachment,
} from "../../src/domain/copy-attachment.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import type { CopyAttachmentNamespace } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { CreateProtocol } from "./binding-create-fixtures.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { attachmentInput, attachmentSource } from "./reference-attachment-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

describe("copy attachments", () => {
	it("forwards COPY reads, admission and both writes to one supplied native namespace", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const original = attachmentInput(source.first.version.ref);
			const input = { ...original, request: { ...original.request, mode: "copy" } };
			const native = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			const namespace = {
				read: vi.fn<PublicationNamespace["read"]>(native.read.bind(native)),
				admit: vi.fn<PublicationNamespace["admit"]>(native.admit.bind(native)),
				write: vi.fn<PublicationNamespace["write"]>(native.write.bind(native)),
			};
			const gate = new CreateProtocol();
			gate.anchor = input.origin.anchorEntryId;
			const attachments = new CopyAttachments(root, gate, {}, namespace);
			const record = await root.run((scope) => attachments.attachRecord(input, scope));
			const raw: unknown = JSON.parse(await readFile(root.operationPaths(record.operation).record, "utf8"));
			expect({
				record,
				reads: namespace.read.mock.calls,
				admissions: namespace.admit.mock.calls,
				writes: namespace.write.mock.calls,
			}).toStrictEqual({
				record: decodeCopyAttachmentRecord(raw, record.operation),
				reads: Array.from({ length: 4 }, () => [record.operation]),
				admissions: [[record.operation]],
				writes: [
					[{ ...record, state: "reserved" }, expect.any(Object)],
					[record, expect.any(Object), expect.any(Function)],
				],
			});
		});
	});

	it.each([
		{ supplied: false, select: (): undefined => {} },
		{ supplied: true, select: (namespace: CopyAttachmentNamespace) => namespace },
	])("validates limits before COPY namespace selection (supplied: $supplied)", async ({ select }) => {
		await withReferenceStore((root) => {
			const namespace = {
				read: vi.fn<PublicationNamespace["read"]>().mockRejectedValue(new Error("Unexpected namespace read")),
				admit: vi.fn<PublicationNamespace["admit"]>().mockRejectedValue(new Error("Unexpected namespace admission")),
				write: vi.fn<PublicationNamespace["write"]>().mockRejectedValue(new Error("Unexpected namespace write")),
			};
			expect(
				() =>
					new CopyAttachments(
						root,
						new CreateProtocol(),
						{ operationLimits: { entries: 0, recordBytes: 1 } },
						select(namespace),
					),
			).toThrow(InputValidationError);
			expect({
				reads: namespace.read.mock.calls,
				admissions: namespace.admit.mock.calls,
				writes: namespace.write.mock.calls,
			}).toStrictEqual({ reads: [], admissions: [], writes: [] });
			return Promise.resolve();
		});
	});

	it("derives the initial title from the selected version rather than the current head", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const gate = new PublicationProtocol();
			gate.binding = source.second.successorBinding;
			const next = nextPublication(publicationInput(), source.second);
			await root.run((scope) =>
				new Publications(root, gate).publish(
					{
						...next,
						request: { ...next.request, title: "Different head title" },
					},
					scope,
				),
			);
			const input = attachmentInput(source.first.version.ref);
			const copied = await root.run((scope) =>
				new CopyAttachments(root, {
					validate: () => true,
					consume: () => {},
				}).attach({ ...input, request: { ...input.request, mode: "copy" } }, scope),
			);
			expect(copied.initialArtefact).toStrictEqual({
				format: "html",
				title: source.first.version.title,
				description: source.input.initialArtefact.description,
				workspaceId: input.workspaceId,
				sessionId: input.origin.sessionId,
			});
		});
	});

	it.each([
		{ format: "html", feedback: "pi" },
		{ format: "html", feedback: "consumer" },
	] as const)("copies exact $format bytes into unpublished $feedback ownership", async ({ format, feedback }) => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const original = attachmentInput(source.first.version.ref, feedback);
			const input = { ...original, request: { ...original.request, mode: "copy" } } as const;
			const before = await readFile(root.artefactPaths(source.first.version.ref.artefactId).manifest, "utf8");
			const gate = new CreateProtocol();
			gate.anchor = input.origin.anchorEntryId;
			const result = await root.run((scope) => new CopyAttachments(root, gate).attach(input, scope));
			const { binding } = result;
			expect(result).toStrictEqual({
				binding: {
					id: binding.id,
					artefactId: binding.artefactId,
					generation: binding.generation,
					draft: { id: binding.draft.id, directory: binding.draft.directory, entryFile: source.entry },
					feedback: {
						pi: { kind: "pi", sessionId: input.origin.sessionId, bindingId: binding.id },
						consumer: {
							kind: "consumer",
							sessionId: input.origin.sessionId,
							bindingId: binding.id,
							consumerId: input.origin.consumerId,
						},
					}[feedback],
				},
				initialArtefact: {
					format,
					title: source.first.version.title,
					description: source.input.initialArtefact.description,
					workspaceId: input.workspaceId,
					sessionId: input.origin.sessionId,
				},
			});
			const artefacts = await readdir(root.paths.artefacts);
			const unpublished = !artefacts.includes(binding.artefactId);
			const owned = ownCopyAttachment(input, root.identity.storageId);
			const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
			const record = decodeCopyAttachmentRecord(raw, owned.operation);
			const files = await root.run((scope) =>
				new Drafts(root).collect({ id: binding.draft.id, owner: copyAttachmentOwner(record) }, scope),
			);
			expect({
				request: record.request,
				files: OwnedFiles.filesOf(files),
				unpublished,
				newArtefact: binding.artefactId !== source.first.version.ref.artefactId,
				newBinding: binding.id !== source.first.successorBinding.id,
				newGeneration: binding.generation !== source.first.successorBinding.generation,
			}).toStrictEqual({
				request: input.request,
				files: OwnedFiles.filesOf(new OwnedFiles(source.files)),
				unpublished: true,
				newArtefact: true,
				newBinding: true,
				newGeneration: true,
			});
			await writeFile(join(binding.draft.directory, source.entry), "edited copy");
			gate.active = false;
			await expect(root.run((scope) => new CopyAttachments(root, gate).attach(input, scope))).resolves.toStrictEqual(
				result,
			);
			const edited = await readFile(join(binding.draft.directory, source.entry), "utf8");
			const publishGate = new PublicationProtocol();
			publishGate.binding = binding;
			publishGate.anchor = input.origin.anchorEntryId;
			const publication = publicationInput();
			const published = await root.run((scope) =>
				new Publications(root, publishGate).publish(
					{
						operationId: newOperationId(),
						origin: { ...input.origin, bindingId: binding.id, bindingGeneration: binding.generation },
						request: {
							bindingId: binding.id,
							expectedBindingGeneration: binding.generation,
							versionDescription: "First copy publication",
							source: { kind: "files", files: source.files },
						},
						initialArtefact: result.initialArtefact,
						bundle: publication.bundle,
					},
					scope,
				),
			);
			expect({
				ref: published.version.ref,
				edited,
				original: await readFile(root.artefactPaths(source.first.version.ref.artefactId).manifest, "utf8"),
			}).toStrictEqual({
				ref: { artefactId: binding.artefactId, version: 1 },
				edited: "edited copy",
				original: before,
			});
		});
	});
});
