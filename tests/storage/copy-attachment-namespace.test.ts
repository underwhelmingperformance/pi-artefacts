import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { BindingCreateConflictError } from "../../src/domain/binding-create.ts";
import { CopyAttachmentConflictError, ownCopyAttachment } from "../../src/domain/copy-attachment.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { PublicationConflictError } from "../../src/domain/publication.ts";
import { ReferenceAttachmentConflictError } from "../../src/domain/reference-attachment.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import {
	PublicationOperationLimitError,
	PublicationPartialOperationError,
} from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { createInput, CreateProtocol, interruptedReservation } from "./binding-create-fixtures.ts";
import { copyGate, copyInput, copyRecord } from "./copy-attachment-fixtures.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { attachmentSource } from "./reference-attachment-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

describe("copy attachment namespace", () => {
	it.each(["reference", "create", "publish"] as const)("rejects %s reuse in both directions", async (kind) => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const original = copyInput(source.first.version.ref);
			const input = { ...original, origin: { sessionId: "session", consumerId: "consumer", anchorEntryId: "anchor" } };
			const gate = new CreateProtocol();
			const copies = new CopyAttachments(root, gate);
			const create = { ...createInput(), operationId: input.operationId };
			const publish = nextPublication(publicationInput(), source.second);
			const publicationGate = new PublicationProtocol();
			publicationGate.binding = source.second.successorBinding;
			const alternatives = {
				reference: () =>
					root.run((scope) =>
						new ReferenceAttachments(root, { validate: () => true, consume: () => {} }).attach(
							{
								...input,
								request: { ...input.request, mode: "reference" },
							},
							scope,
						),
					),
				create: () => root.run((scope) => new BindingCreates(root, gate).create(create, scope)),
				publish: () =>
					root.run((scope) =>
						new Publications(root, publicationGate).publish(
							{
								...publish,
								operationId: input.operationId,
								request: { ...publish.request, base_version: source.second.version.ref.version },
							},
							scope,
						),
					),
			};
			await root.run((scope) => copies.attach(input, scope));
			const errors = {
				reference: new ReferenceAttachmentConflictError("operation"),
				create: new BindingCreateConflictError("operation"),
				publish: new PublicationConflictError("operation"),
			};
			await expect(alternatives[kind]()).rejects.toStrictEqual(errors[kind]);
			const second = { ...input, operationId: newOperationId() };
			const reverse = {
				reference: () =>
					root.run((scope) =>
						new ReferenceAttachments(root, { validate: () => true, consume: () => {} }).attach(
							{
								...second,
								request: { ...second.request, mode: "reference" },
							},
							scope,
						),
					),
				create: () =>
					root.run((scope) =>
						new BindingCreates(root, gate).create({ ...create, operationId: second.operationId }, scope),
					),
				publish: () =>
					root.run((scope) =>
						new Publications(root, publicationGate).publish(
							{
								...publish,
								operationId: second.operationId,
								request: { ...publish.request, base_version: source.second.version.ref.version },
							},
							scope,
						),
					),
			};
			await reverse[kind]();
			await expect(root.run((scope) => copies.attach(second, scope))).rejects.toStrictEqual(
				new CopyAttachmentConflictError("operation"),
			);
		});
	});

	it.each(["ref", "feedback", "workspace"] as const)("rejects conflicting %s reuse", async (change) => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = copyInput(source.first.version.ref);
			const copies = new CopyAttachments(root, copyGate());
			await root.run((scope) => copies.attach(input, scope));
			const before = await copyRecord(root, input);
			const changes = {
				ref: { ...input, request: { ...input.request, ref: source.second.version.ref } },
				feedback: { ...input, request: { ...input.request, feedback: "consumer" } },
				workspace: { ...input, workspaceId: "other" },
			};
			await expect(root.run((scope) => copies.attach(changes[change], scope))).rejects.toStrictEqual(
				new CopyAttachmentConflictError("operation"),
			);
			await expect(copyRecord(root, input)).resolves.toStrictEqual(before);
		});
	});

	it.each(["mode", "ref", "feedback", "undefined", "extra"] as const)(
		"rejects invalid %s before reservation",
		async (change) => {
			await withReferenceStore(async (root) => {
				const source = await attachmentSource(root);
				const input = copyInput(source.first.version.ref);
				const before = await readdir(root.path, { recursive: true });
				const changes = {
					mode: { ...input, request: { ...input.request, mode: "reference" } },
					ref: { ...input, request: { ...input.request, ref: { ...input.request.ref, version: 0 } } },
					feedback: { ...input, request: { ...input.request, feedback: "old-owner" } },
					undefined: { ...input, workspaceId: undefined },
					extra: { ...input, request: { ...input.request, extra: true } },
				};
				await expect(
					root.run((scope) => new CopyAttachments(root, copyGate()).attach(changes[change], scope)),
				).rejects.toBeInstanceOf(InputValidationError);
				await expect(readdir(root.path, { recursive: true })).resolves.toStrictEqual(before);
			});
		},
	);

	it("shares namespace capacity and preserves unknown operation partials", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = copyInput(source.first.version.ref);
			const copies = new CopyAttachments(root, copyGate(), { operationLimits: { entries: 7, recordBytes: 1_048_576 } });
			await root.run((scope) => copies.attach(input, scope));
			await expect(
				root.run((scope) => copies.attach({ ...input, operationId: newOperationId() }, scope)),
			).rejects.toStrictEqual(new PublicationOperationLimitError("entries", 7));
			const unknown = { ...input, operationId: newOperationId() };
			const owned = ownCopyAttachment(unknown, root.identity.storageId);
			await mkdir(root.operationPaths(owned.operation).capture);
			await writeFile(join(root.operationPaths(owned.operation).capture, "unknown"), "preserve");
			await expect(
				root.run((scope) => new CopyAttachments(root, copyGate()).attach(unknown, scope)),
			).rejects.toStrictEqual(new PublicationPartialOperationError());
			const partial = join(root.operationPaths(owned.operation).capture, "unknown");
			await expect(readFile(partial, "utf8")).resolves.toBe("preserve");
		});
	});

	it.each([
		{
			mode: 0o700,
			failure: () =>
				new StorageRecordError(
					"draft generation",
					new InputValidationError("Incomplete or unknown generation entries"),
				),
		},
		{ mode: 0o755, failure: (directory: string) => new UnsafeStoreEntryError(directory) },
	])("does not adopt or overwrite an unknown reserved draft partial with mode $mode", async ({ mode, failure }) => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = copyInput(source.first.version.ref);
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, copyGate(), { recordIo: interruptedReservation() }).attach(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const record = await copyRecord(root, input);
			const directory = join(root.paths.drafts, record.result.binding.draft.id);
			await mkdir(directory, { mode: 0o700 });
			await chmod(directory, mode);
			await writeFile(join(directory, "unknown"), "preserve", { mode: 0o600 });
			await expect(
				root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope)),
			).rejects.toStrictEqual(failure(directory));
			expect({
				record: await copyRecord(root, input),
				entries: await readdir(directory),
				content: await readFile(join(directory, "unknown"), "utf8"),
			}).toStrictEqual({ record, entries: ["unknown"], content: "preserve" });
		});
	});
});
