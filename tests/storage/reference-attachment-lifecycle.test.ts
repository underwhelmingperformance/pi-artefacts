import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { DraftConflictError } from "../../src/domain/draft.ts";
import { attachmentOwner, ownReferenceAttachment } from "../../src/domain/reference-attachment.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { ForeignRuntimeAdmissionError, LeaseClosedError, LockCancelledError } from "../../src/storage/errors.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { ReferenceProtectionError, RetainedReferences } from "../../src/storage/retained-references.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { blockedDraftClose, closingCreateLocks, interruptedReservation } from "./binding-create-fixtures.ts";
import { attachmentInput, attachmentRecord, AttachmentProtocol } from "./reference-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

describe("reference attachment lifetime and fences", () => {
	it("owns reference, route, workspace and origin before admission", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const original = structuredClone(input);
			const gate = new AttachmentProtocol();
			const result = await root.run((scope) => {
				const pending = new ReferenceAttachments(root, gate).attach(input, scope);
				Reflect.set(input.request.ref, "version", 99);
				Reflect.set(input.request, "feedback", "consumer");
				Reflect.set(input.origin, "anchorEntryId", "different");
				Reflect.set(input, "workspaceId", "different");
				return pending;
			});
			const record = await attachmentRecord(root, original);
			expect({
				request: record.request,
				origin: record.origin,
				workspace: record.workspaceId,
				selected: result.binding.selectedVersion,
				digest: record.requestDigest,
			}).toStrictEqual({
				request: original.request,
				origin: original.origin,
				workspace: original.workspaceId,
				selected: original.request.ref,
				digest: ownReferenceAttachment(original, root.identity.storageId).requestDigest,
			});
		});
	});

	it("persists allocation before waiting for the per-operation lock", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const { operation } = ownReferenceAttachment(input, root.identity.storageId);
			const lock = await root.locks.acquire(root.operationPaths(operation).lock);
			const reserved = Promise.withResolvers<void>();
			const recordIo = {
				...nodeAtomicFileIo,
				rename: async (from: string, to: string) => {
					await nodeAtomicFileIo.rename(from, to);
					reserved.resolve();
				},
			};
			const pending = root.run((scope) =>
				new ReferenceAttachments(root, new AttachmentProtocol(), { recordIo }).attach(input, scope),
			);
			void Promise.allSettled([pending]);
			try {
				await reserved.promise;
				const record = await attachmentRecord(root, input);
				expect({ state: record.state, drafts: await readdir(root.paths.drafts) }).toStrictEqual({
					state: "reserved",
					drafts: [],
				});
				await lock.close();
				await expect(pending).resolves.toStrictEqual(record.result);
			} finally {
				await lock.close();
				await Promise.allSettled([pending]);
			}
		});
	});

	it("retains the exact source for operation and draft before materialisation, fencing deletion", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const ledger = new RetainedReferences(root);
			const before = await root.run((scope) => ledger.run(scope, (fence) => fence.inspect()));
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const destinationIo = blockedDraftClose(() => {
				entered.resolve();
			}, release.promise);
			const pending = root.run((scope) =>
				new ReferenceAttachments(root, new AttachmentProtocol(), { drafts: { destinationIo } }).attach(input, scope),
			);
			void Promise.allSettled([pending]);
			await entered.promise;
			const record = await attachmentRecord(root, input);
			const { binding } = record.result;
			const during = await root.run((scope) => ledger.run(scope, (fence) => fence.inspect()));
			const target = { kind: "published", ref: input.request.ref, libraryBundleId: source.version.libraryBundleId };
			expect(during).toStrictEqual({
				...before,
				revision: before.revision + 2,
				records: [
					...before.records,
					{
						id: `attachment:${operationKeyDigest(record.operation)}:${input.request.ref.artefactId}:${input.request.ref.version}`,
						owner: { kind: "operation", operation: record.operation },
						target,
					},
					{
						id: `draft:${binding.draft.id}`,
						owner: {
							kind: "draft",
							sessionId: input.origin.sessionId,
							draftId: binding.draft.id,
							generation: binding.generation,
							recordId: binding.id,
						},
						target,
					},
				],
			});
			await expect(
				root.run((scope) =>
					ledger.run(scope, async (fence) => {
						await rm(root.artefactPaths(binding.artefactId).manifest);
						return fence.tombstoneUnretained(input.request.ref);
					}),
				),
			).rejects.toStrictEqual(new ReferenceProtectionError("retained", input.request.ref));
			release.resolve();
			await expect(pending).resolves.toStrictEqual(record.result);
		});
	});

	it("releases the reference fence before scanning an existing reserved clone", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const gate = new AttachmentProtocol();
			await expect(
				root.run((scope) =>
					new ReferenceAttachments(root, gate, { recordIo: interruptedReservation() }).attach(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const record = await attachmentRecord(root, input);
			await root.run((scope) =>
				new Drafts(root).cloneVersion(
					{ id: record.result.binding.draft.id, owner: attachmentOwner(record), ref: input.request.ref },
					scope,
				),
			);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const sourceIo = {
				...nodeDraftSourceIo,
				openRead: async (path: string) => {
					const handle = await nodeDraftSourceIo.openRead(path);
					entered.resolve();
					await release.promise;
					return handle;
				},
			};
			const pending = root.run((scope) =>
				new ReferenceAttachments(root, gate, { drafts: { sourceIo } }).attach(input, scope),
			);
			void Promise.allSettled([pending]);
			await entered.promise;
			const referenceFence = await root.locks.probe(join(root.paths.locks, "references.lock"));
			release.resolve();
			const result = await pending;
			expect({ referenceFence, result }).toStrictEqual({ referenceFence: "free", result: record.result });
		});
	});

	it.each(["cancel", "close-failure"] as const)(
		"drains outstanding clone I/O after %s before releasing locks or lifetime",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				const gate = new AttachmentProtocol();
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const abort = new AbortController();
				const failure = new Error("Clone close failed");
				let materialisationPath = "";
				const materialising = (file: string) => {
					materialisationPath = dirname(dirname(file));
					entered.resolve();
				};
				const options = {
					cancel: {
						io: blockedDraftClose(materialising, release.promise),
						action: () => {
							abort.abort(new Error("During clone I/O"));
						},
					},
					"close-failure": { io: blockedDraftClose(materialising, release.promise, failure), action: () => {} },
				};
				const pending = root.run(
					(scope) =>
						new ReferenceAttachments(root, gate, { drafts: { destinationIo: options[fault].io } }).attach(input, scope),
					abort.signal,
				);
				void Promise.allSettled([pending]);
				await entered.promise;
				const record = await attachmentRecord(root, input);
				options[fault].action();
				let closed = false;
				const closing = root.close().finally(() => {
					closed = true;
				});
				await expect(root.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
				expect({
					closed,
					operation: await root.locks.probe(root.operationPaths(record.operation).lock),
					draft: await root.locks.probe(join(root.paths.locks, `draft-${record.result.binding.draft.id}.lock`)),
					binding: await root.locks.probe(join(root.paths.locks, `binding-${record.result.binding.id}.lock`)),
					drafts: await readdir(root.paths.drafts),
					consumed: gate.consumed,
				}).toStrictEqual({
					closed: false,
					operation: "held",
					draft: "held",
					binding: "free",
					drafts: [],
					consumed: [],
				});
				release.resolve();
				const errors = { cancel: new LockCancelledError(materialisationPath), "close-failure": failure };
				await expect(pending).rejects.toStrictEqual(errors[fault]);
				await closing;
				const reopened = await StoreRoot.open(root.path);
				try {
					await expect(
						reopened.run((scope) => new ReferenceAttachments(reopened, gate).attach(input, scope)),
					).resolves.toStrictEqual(record.result);
					await expect(readFile(join(record.result.binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
						"original",
					);
				} finally {
					await reopened.close();
				}
			});
		},
	);

	it("preserves a final unknown destination appearing while the clone is staged", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const gate = new AttachmentProtocol();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const destinationIo = blockedDraftClose(() => {
				entered.resolve();
			}, release.promise);
			const pending = root.run((scope) =>
				new ReferenceAttachments(root, gate, { drafts: { destinationIo } }).attach(input, scope),
			);
			void Promise.allSettled([pending]);
			await entered.promise;
			const record = await attachmentRecord(root, input);
			const destination = join(root.paths.drafts, record.result.binding.draft.id);
			await mkdir(destination, { mode: 0o700 });
			release.resolve();
			await expect(pending).rejects.toStrictEqual(new DraftConflictError(record.result.binding.draft.id));
			expect({
				names: await readdir(destination),
				record: await attachmentRecord(root, input),
				consumed: gate.consumed,
			}).toStrictEqual({ names: [], record, consumed: [] });
		});
	});

	it.each([
		["binding", "close"],
		["operation", "close"],
		["namespace", "close"],
		["binding", "post-check"],
		["operation", "post-check"],
		["namespace", "post-check"],
	])("returns actual binding through %s lock %s errors", async (target, phase) => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			let committed = false;
			const admitted = await StoreRoot.open(root.path, {
				locks: closingCreateLocks(root, target, phase, () => committed),
			});
			try {
				const input = attachmentInput(source.version.ref);
				const gate = new AttachmentProtocol();
				const result = await admitted.run((scope) =>
					new ReferenceAttachments(admitted, gate, {
						rename: (from, to) => {
							nodeAtomicMetadataIo.rename(from, to);
							committed = true;
						},
					}).attach(input, scope),
				);
				const record = await attachmentRecord(admitted, input);
				expect({ state: record.state, result: record.result, consumed: gate.consumed }).toStrictEqual({
					state: "committed",
					result,
					consumed: [{ origin: input.origin, result }],
				});
			} finally {
				await admitted.close();
			}
		});
	});

	it("rejects another root's authentic admission", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const other = await StoreRoot.open(root.path);
			try {
				await expect(
					other.run((scope) =>
						new ReferenceAttachments(root, new AttachmentProtocol()).attach(attachmentInput(source.version.ref), scope),
					),
				).rejects.toBeInstanceOf(ForeignRuntimeAdmissionError);
			} finally {
				await other.close();
			}
		});
	});
});
