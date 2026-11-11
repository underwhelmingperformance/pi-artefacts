import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import type { CommittedBinding } from "../../src/domain/binding-create.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { decodeCopyAttachmentRecord, ownDraftCopyAttachment } from "../../src/domain/copy-attachment.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { CaptureEvidenceError, SealedCaptures, sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { draftTree, interruptedReservation } from "./binding-create-fixtures.ts";
import { draftCopyGate, draftCopyRecord, draftCopyRecordIo, draftCopySource } from "./draft-copy-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function amendmentBarrier(root: StoreRoot, entered: () => void, release: Promise<void>): KernelLockProvider {
	let namespaces = 0;
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path.endsWith("/operations.lock")) {
				namespaces += 1;
				if (namespaces === 2) {
					entered();
					await release;
				}
			}
			return root.locks.acquire(path, options);
		},
	};
}

describe("unpublished COPY canonical capture regressions", () => {
	it("retains the committed receipt before consumption makes the operations directory unavailable", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const owned = ownDraftCopyAttachment(input, root.identity.storageId);
			const unavailable = `${root.paths.operations}.unavailable`;
			const consumed: CommittedBinding[] = [];
			try {
				const pending = root.run((scope) =>
					new CopyAttachments(root, {
						validate: () => true,
						consume: (_origin, result) => {
							consumed.push(structuredClone(result));
							nodeAtomicMetadataIo.rename(root.paths.operations, unavailable);
						},
					}).attachDraft(input, scope),
				);
				const outcomes = await Promise.allSettled([pending]);
				const recordPath = root.operationPaths(owned.operation).record;
				const unavailableRecord = join(unavailable, basename(recordPath));
				const raw: unknown = JSON.parse(await readFile(unavailableRecord, "utf8"));
				const record = decodeCopyAttachmentRecord(raw, owned.operation, root.fileLimits);
				expect({ state: record.state, consumed }).toStrictEqual({ state: "committed", consumed: [record.result] });
				expect(outcomes).toStrictEqual([{ status: "fulfilled", value: record.result }]);
			} finally {
				await rename(unavailable, root.paths.operations);
			}
		});
	});

	it("preserves a different canonical capture fact installed while amendment waits", async () => {
		await withReferenceStore(async (root) => {
			const { input, original } = await draftCopySource(root);
			const sourceBefore = await draftTree(join(root.paths.drafts, original.binding.draft.id));
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const reopened = await StoreRoot.open(root.path, {
				locks: amendmentBarrier(root, entered.resolve, release.promise),
			});
			try {
				const pending = reopened.run((scope) =>
					new CopyAttachments(reopened, draftCopyGate()).attachDraft(input, scope),
				);
				void Promise.allSettled([pending]);
				await entered.promise;
				const record = await draftCopyRecord(root, input);
				const paths = root.operationPaths(record.operation);
				const sealBefore = await draftTree(paths.capture);
				const inventory = parseCaptureInventory(
					OwnedFiles.inventoryOf(
						new OwnedFiles([{ path: "index.html", content: { kind: "utf8", text: "different canonical capture" } }]),
					),
				);
				const canonical = { ...record, capture: inventory };
				const fence = await root.locks.acquire(join(root.paths.locks, "operations.lock"));
				try {
					await fence.run(() => writeFile(paths.record, JSON.stringify(canonical)));
				} finally {
					await fence.close();
				}
				release.resolve();
				await expect(pending).rejects.toStrictEqual(new CaptureEvidenceError("mismatch", paths.capture));
				await expect(draftCopyRecord(root, input)).resolves.toStrictEqual(canonical);
				await expect(draftTree(paths.capture)).resolves.toStrictEqual(sealBefore);
				await expect(draftTree(join(root.paths.drafts, original.binding.draft.id))).resolves.toStrictEqual(
					sourceBefore,
				);
				await expect(readdir(join(root.paths.drafts, record.result.binding.draft.id))).rejects.toMatchObject({
					code: "ENOENT",
				});
			} finally {
				release.resolve();
				await reopened.close();
			}
		});
	});

	it("adopts an equal canonical capture fact without rewriting it", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const reopened = await StoreRoot.open(root.path, {
				locks: amendmentBarrier(root, entered.resolve, release.promise),
			});
			const writes: number[] = [];
			try {
				const pending = reopened.run((scope) =>
					new CopyAttachments(reopened, draftCopyGate(), {
						recordIo: draftCopyRecordIo(reopened, input, () => {
							writes.push(writes.length + 1);
							return Promise.resolve();
						}),
					}).attachDraft(input, scope),
				);
				void Promise.allSettled([pending]);
				await entered.promise;
				const record = await draftCopyRecord(root, input);
				const paths = root.operationPaths(record.operation);
				const info = sealedCaptureInfo(
					await root.run((scope) => new SealedCaptures(root).open(record.operation, scope)),
				);
				const canonical = { ...record, capture: parseCaptureInventory(info.files, root.fileLimits) };
				const fence = await root.locks.acquire(join(root.paths.locks, "operations.lock"));
				try {
					await fence.run(() => writeFile(paths.record, JSON.stringify(canonical)));
				} finally {
					await fence.close();
				}
				release.resolve();
				await expect(pending).resolves.toStrictEqual(record.result);
				expect({ writes, record: await draftCopyRecord(root, input) }).toStrictEqual({
					writes: [1, 2],
					record: { ...canonical, state: "committed" },
				});
			} finally {
				release.resolve();
				await reopened.close();
			}
		});
	});

	it("rejects a verified seal for the wrong format without amending the readable reservation", async () => {
		await withReferenceStore(async (root) => {
			const { input, original } = await draftCopySource(root);
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, draftCopyGate(), { recordIo: interruptedReservation() }).attachDraft(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const record = await draftCopyRecord(root, input);
			const paths = root.operationPaths(record.operation);
			const lock = await root.locks.acquire(paths.lock);
			try {
				await root.run((scope) =>
					lock.run(() =>
						new SealedCaptures(root).create(
							record.operation,
							[{ path: "index.md", content: { kind: "utf8", text: "wrong format" } }],
							scope,
						),
					),
				);
			} finally {
				await lock.close();
			}
			const before = {
				journal: await readFile(paths.record),
				seal: await draftTree(paths.capture),
				source: await draftTree(join(root.paths.drafts, original.binding.draft.id)),
			};
			await expect(
				root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope)),
			).rejects.toBeInstanceOf(InputValidationError);
			expect({
				journal: await readFile(paths.record),
				seal: await draftTree(paths.capture),
				source: await draftTree(join(root.paths.drafts, original.binding.draft.id)),
			}).toStrictEqual(before);
			await expect(draftCopyRecord(root, input)).resolves.toStrictEqual(record);
		});
	});
});
