import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import {
	copyAttachmentOwner,
	decodeCopyAttachmentRecord,
	ownDraftCopyAttachment,
} from "../../src/domain/copy-attachment.ts";
import { decodeDraftRecord } from "../../src/domain/draft.ts";
import { fingerprintOperation } from "../../src/domain/fingerprint.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	PublicationOperationLimitError,
	PublicationPartialOperationError,
	PublicationNamespace,
} from "../../src/storage/publication-namespace.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { copyGate, copyInput, copyRecord } from "./copy-attachment-fixtures.ts";
import { draftCopyGate, draftCopyRecord, draftCopySource } from "./draft-copy-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

describe("unpublished COPY record admission", () => {
	it("omits absent capture facts and preserves complete installed capture metadata", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			await root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope));
			const record = await draftCopyRecord(root, input);
			const { capture, ...uncaptured } = record;
			const reservation = { ...uncaptured, state: "reserved" };
			const { id } = record.result.binding.draft;
			const metadataWithoutCapture = {
				schemaVersion: 1,
				storageId: root.identity.storageId,
				id,
				owner: copyAttachmentOwner(record),
				format: "html",
			};
			const metadataWithCapture = { ...metadataWithoutCapture, captureDigest: capture?.digest };
			const metadata: unknown = JSON.parse(await readFile(join(root.paths.drafts, id, "metadata.json"), "utf8"));
			expect({
				reservation: decodeCopyAttachmentRecord(reservation, record.operation),
				operation: decodeCopyAttachmentRecord(record, record.operation),
				metadata,
				decodedMetadata: decodeDraftRecord(metadata, root.identity.storageId, id),
				decodedWithoutCapture: decodeDraftRecord(metadataWithoutCapture, root.identity.storageId, id),
			}).toStrictEqual({
				reservation,
				operation: record,
				metadata: metadataWithCapture,
				decodedMetadata: metadataWithCapture,
				decodedWithoutCapture: metadataWithoutCapture,
			});
		});
	});

	it("reads a private draft reservation through the canonical COPY namespace without a version reference", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = copyInput(source.version.ref);
			await root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope));
			const published = await copyRecord(root, input);
			const request = {
				mode: "copy",
				feedback: input.request.feedback,
				source: {
					kind: "draft",
					id: `draft_${randomUUID()}`,
					birthOwner: {
						artefactId: source.version.ref.artefactId,
						bindingId: `binding_${randomUUID()}`,
						generation: `generation_${randomUUID()}`,
						sessionId: "source-session",
						workspaceId: "source-workspace",
					},
					format: published.result.initialArtefact.format,
					title: published.result.initialArtefact.title,
					description: published.result.initialArtefact.description,
				},
			};
			const reserved = {
				...published,
				state: "reserved",
				request,
				requestDigest: fingerprintOperation("attach", {
					request,
					origin: published.origin,
					workspaceId: published.workspaceId,
				}),
			};
			await writeFile(root.operationPaths(published.operation).record, JSON.stringify(reserved));
			await expect(
				new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS).read(published.operation),
			).resolves.toStrictEqual(reserved);
		});
	});

	it.each(["binding", "generation", "draft", "capture", "metadata"] as const)(
		"rejects inconsistent %s facts",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const { input } = await draftCopySource(root);
				await root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope));
				const record = await draftCopyRecord(root, input);
				const { binding } = record.result;
				const { source } = input.request;
				const changes = {
					binding: {
						...record,
						result: {
							...record.result,
							binding: {
								...binding,
								id: source.birthOwner.bindingId,
								feedback: { ...binding.feedback, bindingId: source.birthOwner.bindingId },
							},
						},
					},
					generation: {
						...record,
						result: { ...record.result, binding: { ...binding, generation: source.birthOwner.generation } },
					},
					draft: {
						...record,
						result: {
							...record.result,
							binding: {
								...binding,
								draft: { ...binding.draft, id: source.id, directory: join(root.paths.drafts, source.id, "files") },
							},
						},
					},
					capture: { ...record, capture: { ...record.capture, digest: "a".repeat(64) } },
					metadata: {
						...record,
						result: { ...record.result, initialArtefact: { ...record.result.initialArtefact, title: "Different" } },
					},
				};
				expect(() => decodeCopyAttachmentRecord(changes[fault], record.operation)).toThrow(StorageRecordError);
			});
		},
	);

	it("decodes operation capture inventories using the admitted store's bounds", async () => {
		await withReferenceStore(async (root) => {
			const expanded = await StoreRoot.open(root.path, { modelLimits: { ...root.modelLimits, files: 201 } });
			try {
				const { input, original } = await draftCopySource(expanded);
				await Promise.all(
					Array.from({ length: 199 }, (_, index) =>
						writeFile(join(original.binding.draft.directory, `file-${index}.txt`), "asset"),
					),
				);
				const copies = new CopyAttachments(expanded, draftCopyGate());
				const result = await expanded.run((scope) => copies.attachDraft(input, scope));
				await expect(expanded.run((scope) => copies.attachDraft(input, scope))).resolves.toStrictEqual(result);
				const record = await draftCopyRecord(expanded, input);
				expect({ files: record.capture?.files.length, result: record.result }).toStrictEqual({ files: 201, result });
			} finally {
				await expanded.close();
			}
		});
	});

	it("shares fenced capacity and preserves unknown unreserved capture content", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const copies = new CopyAttachments(root, draftCopyGate(), {
				operationLimits: { entries: 5, recordBytes: 1_048_576 },
			});
			await root.run((scope) => copies.attachDraft(input, scope));
			const before = await readdir(root.paths.locks);
			await expect(
				root.run((scope) => copies.attachDraft({ ...input, operationId: newOperationId() }, scope)),
			).rejects.toStrictEqual(new PublicationOperationLimitError("entries", 5));
			await expect(readdir(root.paths.locks)).resolves.toStrictEqual(before);
			const unknown = { ...input, operationId: newOperationId() };
			const owned = ownDraftCopyAttachment(unknown, root.identity.storageId);
			const { capture } = root.operationPaths(owned.operation);
			await mkdir(capture);
			await writeFile(join(capture, "unknown"), "preserve");
			await expect(
				root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(unknown, scope)),
			).rejects.toStrictEqual(new PublicationPartialOperationError());
			await expect(readFile(join(capture, "unknown"), "utf8")).resolves.toBe("preserve");
		});
	});
});
