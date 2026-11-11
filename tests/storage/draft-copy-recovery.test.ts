import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import {
	CopyAttachmentConflictError,
	copyAttachmentOwner,
	ownDraftCopyAttachment,
} from "../../src/domain/copy-attachment.ts";
import { DraftConflictError } from "../../src/domain/draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { CaptureEvidenceError } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createInput, draftTree, interruptedReservation } from "./binding-create-fixtures.ts";
import { copyInput, rejectNamespaceLocks } from "./copy-attachment-fixtures.ts";
import { draftCopyGate, draftCopyRecord, draftCopyRecordIo, draftCopySource } from "./draft-copy-fixtures.ts";
import type { DraftCopyInput, DraftCopyWritePhase } from "./draft-copy-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

function failWrite(root: StoreRoot, input: DraftCopyInput, target: DraftCopyWritePhase) {
	return draftCopyRecordIo(root, input, (phase) =>
		phase === target ? Promise.reject(new Error("Interrupted journal write")) : Promise.resolve(),
	);
}

describe("unpublished draft COPY recovery", () => {
	it.each(["edit", "delete"] as const)(
		"reuses a seal after capture-journal interruption and source %s",
		async (change) => {
			await withReferenceStore(async (root) => {
				const { input, original } = await draftCopySource(root);
				await expect(
					root.run((scope) =>
						new CopyAttachments(root, draftCopyGate(), {
							recordIo: failWrite(root, input, "capture-amendment"),
						}).attachDraft(input, scope),
					),
				).rejects.toBeInstanceOf(AtomicFileError);
				const reserved = await draftCopyRecord(root, input);
				expect({ capture: reserved.capture, state: reserved.state }).toStrictEqual({
					capture: undefined,
					state: "reserved",
				});
				const changes = {
					edit: () => writeFile(join(original.binding.draft.directory, "index.html"), "later source"),
					delete: () => rm(join(root.paths.drafts, original.binding.draft.id), { recursive: true }),
				};
				await changes[change]();
				const copied = await root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope));
				expect(copied).toStrictEqual(reserved.result);
				await expect(readFile(join(copied.binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
					"<!doctype html><title>Dirty entry</title><p>Unpublished edits</p>",
				);
				await expect(readFile(join(copied.binding.draft.directory, "assets/binary.bin"))).resolves.toStrictEqual(
					Buffer.from([0, 255, 128, 1]),
				);
			});
		},
	);

	it("never recollects an interrupted uncaptured reservation", async () => {
		await withReferenceStore(async (root) => {
			const { input, original } = await draftCopySource(root);
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, draftCopyGate(), { recordIo: interruptedReservation() }).attachDraft(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const before = await draftCopyRecord(root, input);
			await writeFile(join(original.binding.draft.directory, "index.html"), "later source");
			const owned = ownDraftCopyAttachment(input, root.identity.storageId);
			await expect(
				root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope)),
			).rejects.toMatchObject({
				name: "CaptureEvidenceError",
				kind: "missing",
				path: root.operationPaths(owned.operation).capture,
			});
			await expect(draftCopyRecord(root, input)).resolves.toStrictEqual(before);
			await expect(readdir(root.paths.drafts)).resolves.toStrictEqual([original.binding.draft.id]);
		});
	});

	it.each(["missing", "corrupt", "unsealed"] as const)(
		"preserves %s capture evidence without recapturing",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const { input } = await draftCopySource(root);
				await expect(
					root.run((scope) =>
						new CopyAttachments(root, draftCopyGate(), { recordIo: failWrite(root, input, "committed") }).attachDraft(
							input,
							scope,
						),
					),
				).rejects.toBeInstanceOf(AtomicFileError);
				const record = await draftCopyRecord(root, input);
				const { capture } = root.operationPaths(record.operation);
				const mutations = {
					missing: () => rm(capture, { recursive: true }),
					corrupt: () => writeFile(join(capture, "sealed.json"), "corrupt"),
					unsealed: () => rm(join(capture, "sealed.json")),
				};
				await mutations[fault]();
				const before = await draftTree(root.paths.operations);
				await expect(
					root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope)),
				).rejects.toBeInstanceOf(CaptureEvidenceError);
				await expect(draftTree(root.paths.operations)).resolves.toStrictEqual(before);
				await expect(draftCopyRecord(root, input)).resolves.toStrictEqual(record);
			});
		},
	);

	it.each(["non-private partial", "private partial", "empty-create"] as const)(
		"preserves the %s destination instead of adopting it",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const { input } = await draftCopySource(root);
				await expect(
					root.run((scope) =>
						new CopyAttachments(root, draftCopyGate(), {
							recordIo: failWrite(root, input, "capture-amendment"),
						}).attachDraft(input, scope),
					),
				).rejects.toBeInstanceOf(AtomicFileError);
				const record = await draftCopyRecord(root, input);
				const { id } = record.result.binding.draft;
				const path = join(root.paths.drafts, id);
				const installPartial = async (mode: number) => {
					await mkdir(path, { mode: 0o700 });
					await chmod(path, mode);
					await writeFile(join(path, "unknown"), "preserve", { mode: 0o600 });
				};
				const installs = {
					"non-private partial": () => installPartial(0o755),
					"private partial": () => installPartial(0o700),
					"empty-create": () =>
						root.run((scope) =>
							new Drafts(root).createReserved({ id, owner: copyAttachmentOwner(record), format: "html" }, scope),
						),
				};
				await installs[fault]();
				const before = await draftTree(path);
				const expected = {
					"non-private partial": new UnsafeStoreEntryError(path),
					"private partial": new StorageRecordError(
						"draft generation",
						new InputValidationError("Incomplete or unknown generation entries"),
					),
					"empty-create": new DraftConflictError(id),
				};
				await expect(
					root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope)),
				).rejects.toStrictEqual(expected[fault]);
				await expect(draftTree(path)).resolves.toStrictEqual(before);
			});
		},
	);

	it.each(["owner", "identity", "format", "metadata", "feedback", "workspace", "origin"] as const)(
		"rejects canonical %s changes on replay",
		async (change) => {
			await withReferenceStore(async (root) => {
				const { input } = await draftCopySource(root);
				const copies = new CopyAttachments(root, draftCopyGate());
				await root.run((scope) => copies.attachDraft(input, scope));
				const before = await draftCopyRecord(root, input);
				const { source } = input.request;
				const changes = {
					owner: {
						...input,
						request: {
							...input.request,
							source: { ...source, birthOwner: { ...source.birthOwner, workspaceId: "other" } },
						},
					},
					identity: {
						...input,
						request: { ...input.request, source: { ...source, id: `draft_${crypto.randomUUID()}` } },
					},
					format: { ...input, request: { ...input.request, source: { ...source, format: "markdown" } } },
					metadata: { ...input, request: { ...input.request, source: { ...source, title: "other" } } },
					feedback: { ...input, request: { ...input.request, feedback: "consumer" } },
					workspace: { ...input, workspaceId: "other" },
					origin: { ...input, origin: { ...input.origin, anchorEntryId: "other" } },
				};
				const conflict = new CopyAttachmentConflictError("operation");
				const failures = {
					owner: conflict,
					identity: conflict,
					format: new InputValidationError("Unsupported draft format"),
					metadata: conflict,
					feedback: conflict,
					workspace: conflict,
					origin: conflict,
				};
				await expect(root.run((scope) => copies.attachDraft(changes[change], scope))).rejects.toStrictEqual(
					failures[change],
				);
				await expect(draftCopyRecord(root, input)).resolves.toStrictEqual(before);
			});
		},
	);

	it("rejects published COPY and CREATE operation reuse in both directions", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const source = await seedReferenceVersion(root);
			const gate = draftCopyGate();
			const copies = new CopyAttachments(root, gate);
			await root.run((scope) => copies.attachDraft(input, scope));
			const published = {
				...copyInput(source.version.ref),
				origin: input.origin,
				workspaceId: input.workspaceId,
				operationId: input.operationId,
			};
			await expect(root.run((scope) => copies.attach(published, scope))).rejects.toStrictEqual(
				new CopyAttachmentConflictError("operation"),
			);
			const second = { ...published, operationId: newOperationId() };
			await root.run((scope) => copies.attach(second, scope));
			await expect(
				root.run((scope) => copies.attachDraft({ ...input, operationId: second.operationId }, scope)),
			).rejects.toStrictEqual(new CopyAttachmentConflictError("operation"));
			const create = {
				...createInput(),
				origin: input.origin,
				workspaceId: input.workspaceId,
				operationId: newOperationId(),
			};
			await root.run((scope) => new BindingCreates(root, gate).create(create, scope));
			await expect(
				root.run((scope) => copies.attachDraft({ ...input, operationId: create.operationId }, scope)),
			).rejects.toStrictEqual(new CopyAttachmentConflictError("operation"));
		});
	});

	it("recovers committed owned input before the first namespace read even after source removal", async () => {
		await withReferenceStore(async (root) => {
			const { input, original } = await draftCopySource(root);
			const gate = draftCopyGate();
			const result = await root.run((scope) => new CopyAttachments(root, gate).attachDraft(input, scope));
			await rm(join(root.paths.drafts, original.binding.draft.id), { recursive: true });
			const failure = new Error("namespace unavailable");
			const reopened = await StoreRoot.open(root.path, { locks: rejectNamespaceLocks(root, failure) });
			try {
				gate.active = false;
				await expect(
					reopened.run((scope) => new CopyAttachments(reopened, gate).attachDraft(input, scope)),
				).resolves.toStrictEqual(result);
				expect(gate.consumed).toStrictEqual([{ origin: input.origin, result }]);
			} finally {
				await reopened.close();
			}
		});
	});
});
