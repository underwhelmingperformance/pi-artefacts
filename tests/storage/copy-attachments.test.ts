import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { CopyAttachmentConflictError, copyAttachmentOwner } from "../../src/domain/copy-attachment.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import type { CopyAttachmentNamespace } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { CreateProtocol } from "./binding-create-fixtures.ts";
import { copyGate, copyInput, copyRecord } from "./copy-attachment-fixtures.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { attachmentInput, attachmentSource } from "./reference-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

describe("copy attachments", () => {
	it("stores the attachment in SQLite after the supplied namespace admits it", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = copyInput(source.version.ref);
			const native = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			const namespace = { admit: vi.fn<PublicationNamespace["admit"]>(native.admit.bind(native)) };
			const before = await readdir(root.paths.operations);
			const attachments = new CopyAttachments(root, copyGate(), {}, namespace);
			const record = await root.run((scope) => attachments.attachRecord(input, scope));
			expect({
				record,
				admissions: namespace.admit.mock.calls,
				files: await readdir(root.paths.operations),
			}).toStrictEqual({
				record: await copyRecord(root, input),
				admissions: [[record.operation, expect.any(Object), expect.any(Function)]],
				files: before,
			});
		});
	});

	it("rolls back if the branch revision changes during approval", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = copyInput(source.version.ref);
			const gate = copyGate();
			let revision = 0;
			const attachments = new CopyAttachments(root, {
				get revision() {
					return revision;
				},
				validate: (origin) => gate.validate(origin),
				beforeCommit: () => {
					revision += 1;
				},
				consume: (origin, result) => {
					gate.consume(origin, result);
				},
			});
			await expect(root.run((scope) => attachments.attach(input, scope))).rejects.toBeInstanceOf(
				CopyAttachmentConflictError,
			);
			const record = await copyRecord(root, input);
			expect({ state: record.state, consumed: gate.consumed }).toStrictEqual({ state: "reserved", consumed: [] });
		});
	});

	it.each([
		{ supplied: false, select: (): undefined => {} },
		{ supplied: true, select: (namespace: CopyAttachmentNamespace) => namespace },
	])("validates limits before COPY namespace selection (supplied: $supplied)", async ({ select }) => {
		await withReferenceStore((root) => {
			const namespace = { admit: vi.fn<PublicationNamespace["admit"]>() };
			expect(
				() =>
					new CopyAttachments(root, new CreateProtocol(), { operationLimits: { recordBytes: 0 } }, select(namespace)),
			).toThrow(InputValidationError);
			expect(namespace.admit.mock.calls).toStrictEqual([]);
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
			const before = await root.run((scope) => root.publications(scope).publishedReference(source.first.version.ref));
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
			const record = await copyRecord(root, input);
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
				original: await root.run((scope) => root.publications(scope).publishedReference(source.first.version.ref)),
			}).toStrictEqual({
				ref: { artefactId: binding.artefactId, version: 1 },
				edited: "edited copy",
				original: before,
			});
		});
	});
});
