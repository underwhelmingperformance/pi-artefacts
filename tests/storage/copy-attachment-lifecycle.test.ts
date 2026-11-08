import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { copyAttachmentOwner } from "../../src/domain/copy-attachment.ts";
import { DraftConflictError } from "../../src/domain/draft.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { LeaseClosedError, LockCancelledError } from "../../src/storage/errors.ts";
import { ReferenceProtectionError, RetainedReferences } from "../../src/storage/retained-references.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { blockedDraftClose, closingCreateLocks, interruptedReservation } from "./binding-create-fixtures.ts";
import { copyGate, copyInput, copyRecord } from "./copy-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

describe("copy attachment lifecycle", () => {
	it("retains the source version and bundle durably before materialisation and releases the reference fence", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = copyInput(source.version.ref);
			const ledger = new RetainedReferences(root);
			const before = await root.run((scope) => ledger.run(scope, (fence) => fence.inspect()));
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const pending = root.run((scope) =>
				new CopyAttachments(root, copyGate(), {
					drafts: {
						destinationIo: blockedDraftClose(() => {
							entered.resolve();
						}, release.promise),
					},
				}).attach(input, scope),
			);
			void Promise.allSettled([pending]);
			await entered.promise;
			try {
				const record = await copyRecord(root, input);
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
				const manifestPath = root.artefactPaths(input.request.ref.artefactId).manifest;
				const manifest = await readFile(manifestPath);
				try {
					await expect(
						root.run((scope) =>
							ledger.run(scope, async (fence) => {
								await rm(manifestPath);
								return fence.tombstoneUnretained(input.request.ref);
							}),
						),
					).rejects.toStrictEqual(new ReferenceProtectionError("retained", input.request.ref));
				} finally {
					await writeFile(manifestPath, manifest);
				}
				await expect(root.locks.probe(join(root.paths.locks, "references.lock"))).resolves.toBe("free");
			} finally {
				release.resolve();
				await pending;
			}
		});
	});

	it("scans a matching reserved copy outside the reference fence", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = copyInput(source.version.ref);
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, copyGate(), { recordIo: interruptedReservation() }).attach(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const record = await copyRecord(root, input);
			await root.run((scope) =>
				new Drafts(root).copyVersionReserved(
					{ id: record.result.binding.draft.id, owner: copyAttachmentOwner(record), ref: input.request.ref },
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
				new CopyAttachments(root, copyGate(), { drafts: { sourceIo } }).attach(input, scope),
			);
			void Promise.allSettled([pending]);
			await entered.promise;
			try {
				await expect(root.locks.probe(join(root.paths.locks, "references.lock"))).resolves.toBe("free");
			} finally {
				release.resolve();
			}
			await expect(pending).resolves.toStrictEqual(record.result);
		});
	});

	it.each(["cancel", "close-failure"] as const)("drains native draft I/O and close after %s", async (fault) => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = copyInput(source.version.ref);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const abort = new AbortController();
			const failure = new Error("Copy destination close failed");
			let materialisationPath = "";
			const materialising = (path: string) => {
				materialisationPath = dirname(dirname(path));
				entered.resolve();
			};
			const actions = {
				cancel: {
					io: blockedDraftClose(materialising, release.promise),
					action: () => {
						abort.abort();
					},
				},
				"close-failure": { io: blockedDraftClose(materialising, release.promise, failure), action: () => {} },
			};
			const gate = copyGate();
			const pending = root.run(
				(scope) =>
					new CopyAttachments(root, gate, { drafts: { destinationIo: actions[fault].io } }).attach(input, scope),
				abort.signal,
			);
			void Promise.allSettled([pending]);
			await entered.promise;
			const record = await copyRecord(root, input);
			actions[fault].action();
			let closed = false;
			const closing = root.close().finally(() => {
				closed = true;
			});
			try {
				await expect(root.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
				expect({
					closed,
					operation: await root.locks.probe(root.operationPaths(record.operation).lock),
					draft: await root.locks.probe(join(root.paths.locks, `draft-${record.result.binding.draft.id}.lock`)),
					drafts: await readdir(root.paths.drafts),
					consumed: gate.consumed,
				}).toStrictEqual({ closed: false, operation: "held", draft: "held", drafts: [], consumed: [] });
			} finally {
				release.resolve();
			}
			const failures = { cancel: new LockCancelledError(materialisationPath), "close-failure": failure };
			await expect(pending).rejects.toStrictEqual(failures[fault]);
			await closing;
			const reopened = await StoreRoot.open(root.path);
			try {
				await expect(
					reopened.run((scope) => new CopyAttachments(reopened, gate).attach(input, scope)),
				).resolves.toStrictEqual(record.result);
				await expect(readFile(join(record.result.binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
					"original",
				);
			} finally {
				await reopened.close();
			}
		});
	});

	it("preserves an unknown destination appearing during staged materialisation", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = copyInput(source.version.ref);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const pending = root.run((scope) =>
				new CopyAttachments(root, copyGate(), {
					drafts: {
						destinationIo: blockedDraftClose(() => {
							entered.resolve();
						}, release.promise),
					},
				}).attach(input, scope),
			);
			void Promise.allSettled([pending]);
			await entered.promise;
			const record = await copyRecord(root, input);
			const directory = join(root.paths.drafts, record.result.binding.draft.id);
			try {
				await mkdir(directory);
			} finally {
				release.resolve();
			}
			await expect(pending).rejects.toStrictEqual(new DraftConflictError(record.result.binding.draft.id));
			expect({ names: await readdir(directory), record: await copyRecord(root, input) }).toStrictEqual({
				names: [],
				record,
			});
		});
	});

	it.each([
		["binding", "close"],
		["operation", "close"],
		["namespace", "close"],
		["binding", "post-check"],
		["operation", "post-check"],
		["namespace", "post-check"],
	])("returns actual commit through %s lock %s errors", async (target, phase) => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			let committed = false;
			const admitted = await StoreRoot.open(root.path, {
				locks: closingCreateLocks(root, target, phase, () => committed),
			});
			try {
				const input = copyInput(source.version.ref);
				const gate = copyGate();
				const result = await admitted.run((scope) =>
					new CopyAttachments(admitted, gate, {
						rename: (from, to) => {
							nodeAtomicMetadataIo.rename(from, to);
							committed = true;
						},
					}).attach(input, scope),
				);
				const record = await copyRecord(admitted, input);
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
});
