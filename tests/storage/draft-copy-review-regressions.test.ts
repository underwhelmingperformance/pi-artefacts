import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { CommittedBinding } from "../../src/domain/binding-create.ts";
import { ownDraftCopyAttachment } from "../../src/domain/copy-attachment.ts";
import { decodeDraftRecord } from "../../src/domain/draft.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { observeAttachments, removeAttachment } from "./attachment-evidence.ts";
import { createEvidence, draftTree } from "./binding-create-fixtures.ts";
import { draftCopyGate, draftCopyRecord, draftCopySource } from "./draft-copy-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function collectionBarrierLocks(
	root: StoreRoot,
	target: string,
	entered: () => void,
	release: Promise<void>,
): KernelLockProvider {
	let acquisitions = 0;
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === target) {
				acquisitions += 1;
				if (acquisitions === 1) {
					entered();
					await release;
				}
			}
			return root.locks.acquire(path, options);
		},
	};
}

function closeFaultLocks(
	root: StoreRoot,
	operationLock: string,
	fault: "namespace" | "scope" | "release",
	entered: () => void,
	release: Promise<void>,
	proofAvailable: () => boolean,
) {
	const outstanding = new Set<string>();
	const observed = { operationAcquisitions: 0, faultReleased: false, closeCompleted: false, scopeFailed: false };
	let injected = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === operationLock) {
				observed.operationAcquisitions += 1;
			}
			const native = await root.locks.acquire(path, options);
			const name = `${path}:${crypto.randomUUID()}`;
			outstanding.add(name);
			const target = fault === "release" ? path === operationLock : path.endsWith("/operations.lock");
			return {
				...(native.ownedFileIdentity ? { ownedFileIdentity: native.ownedFileIdentity } : {}),
				run: (use, signal) =>
					native.run(async (scope) => {
						const result = await use(scope);
						if (target && fault === "scope" && !injected && proofAvailable()) {
							observed.scopeFailed = true;
							throw new Error("Owned native scope reported failure after its callback");
						}
						return result;
					}, signal),
				close: async () => {
					await native.close();
					outstanding.delete(name);
					if (target && !injected && proofAvailable()) {
						injected = true;
						observed.faultReleased = true;
						entered();
						await release;
						observed.closeCompleted = true;
						if (fault !== "scope") {
							throw new Error("Native close completed before reporting failure");
						}
					}
				},
			};
		},
	};
	return { locks, outstanding, observed };
}

function removingReceiptGate(root: StoreRoot, record: OperationKey) {
	const consumed: CommittedBinding[] = [];
	return {
		consumed,
		gate: {
			validate: () => true,
			consume: (_origin: unknown, result: CommittedBinding) => {
				consumed.push(structuredClone(result));
				removeAttachment(root, record);
			},
		},
	};
}

async function observeSettlement(pending: Promise<unknown>, settled: () => void): Promise<void> {
	try {
		await pending;
	} finally {
		settled();
	}
}

describe("unpublished COPY review regressions", () => {
	it("revalidates canonical format under the collection lock after waiting", async () => {
		await withReferenceStore(async (root) => {
			const { input, original } = await draftCopySource(root);
			await writeFile(join(original.binding.draft.directory, "index.md"), "alternate entry");
			const sourceLock = join(root.paths.locks, `draft-${original.binding.draft.id}.lock`);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const reopened = await StoreRoot.open(root.path, {
				locks: collectionBarrierLocks(root, sourceLock, entered.resolve, release.promise),
			});
			try {
				const pending = reopened.run((scope) =>
					new CopyAttachments(reopened, draftCopyGate()).attachDraft(input, scope),
				);
				void Promise.allSettled([pending]);
				await entered.promise;
				const source = await root.locks.acquire(sourceLock);
				try {
					await source.run(async () => {
						const path = join(root.paths.drafts, original.binding.draft.id, "metadata.json");
						const raw: unknown = JSON.parse(await readFile(path, "utf8"));
						const metadata = decodeDraftRecord(raw, root.identity.storageId, original.binding.draft.id);
						await writeFile(path, JSON.stringify({ ...metadata, format: "markdown" }));
					});
				} finally {
					await source.close();
				}
				const before = await draftTree(join(root.paths.drafts, original.binding.draft.id));
				release.resolve();
				await expect(pending).rejects.toBeInstanceOf(StorageRecordError);
				await expect(draftTree(join(root.paths.drafts, original.binding.draft.id))).resolves.toStrictEqual(before);
				const owned = ownDraftCopyAttachment(input, root.identity.storageId);
				const { capture } = root.operationPaths(owned.operation);
				await expect(readdir(capture)).rejects.toMatchObject({ code: "ENOENT" });
				const record = await draftCopyRecord(root, input);
				expect({ state: record.state, request: record.request, capture: record.capture }).toStrictEqual({
					state: "reserved",
					request: input.request,
					capture: undefined,
				});
			} finally {
				release.resolve();
				await reopened.close();
			}
		});
	});

	it("makes namespace-stage recovery terminal after the real close drains", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const result = await root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope));
			const owned = ownDraftCopyAttachment(input, root.identity.storageId);
			const paths = root.operationPaths(owned.operation);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const fault = closeFaultLocks(root, paths.lock, "namespace", entered.resolve, release.promise, () => true);
			const reopened = await StoreRoot.open(root.path, { locks: fault.locks });
			const { gate, consumed } = removingReceiptGate(root, owned.operation);
			try {
				let settled = false;
				const pending = reopened.run((scope) => new CopyAttachments(reopened, gate).attachDraft(input, scope));
				void Promise.allSettled([
					observeSettlement(pending, () => {
						settled = true;
					}),
				]);
				await entered.promise;
				expect({
					settled,
					released: fault.observed.faultReleased,
					closeCompleted: fault.observed.closeCompleted,
				}).toStrictEqual({ settled: false, released: true, closeCompleted: false });
				release.resolve();
				await expect(pending).resolves.toStrictEqual(result);
				expect({
					consumed,
					operationAcquisitions: fault.observed.operationAcquisitions,
					closeCompleted: fault.observed.closeCompleted,
				}).toStrictEqual({ consumed: [result], operationAcquisitions: 0, closeCompleted: true });
				expect(createEvidence(root, owned.operation)).toBeUndefined();
			} finally {
				release.resolve();
				await reopened.close();
			}
			expect([...fault.outstanding]).toStrictEqual([]);
		});
	});

	it.each(["scope", "release"] as const)(
		"preserves recovered commit A through a later %s failure and unavailable evidence",
		async (phase) => {
			await withReferenceStore(async (root) => {
				const { input } = await draftCopySource(root);
				const owned = ownDraftCopyAttachment(input, root.identity.storageId);
				const paths = root.operationPaths(owned.operation);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const { gate, consumed } = removingReceiptGate(root, owned.operation);
				const fault = closeFaultLocks(
					root,
					paths.lock,
					phase,
					entered.resolve,
					release.promise,
					() => consumed.length > 0,
				);
				const reopened = await StoreRoot.open(root.path, { locks: fault.locks });
				try {
					let settled = false;
					observeAttachments(reopened, {
						afterCommit: () => {
							throw new Error("Commit reply lost");
						},
					});
					const pending = reopened.run((scope) => new CopyAttachments(reopened, gate).attachDraft(input, scope));
					void Promise.allSettled([
						observeSettlement(pending, () => {
							settled = true;
						}),
					]);
					await entered.promise;
					const [result] = consumed;
					expect({
						settled,
						receipts: consumed.length,
						released: fault.observed.faultReleased,
						closeCompleted: fault.observed.closeCompleted,
					}).toStrictEqual({ settled: false, receipts: 1, released: true, closeCompleted: false });
					expect(createEvidence(root, owned.operation)).toBeUndefined();
					release.resolve();
					await expect(pending).resolves.toStrictEqual(result);
					expect({
						receipts: consumed.length,
						closeCompleted: fault.observed.closeCompleted,
						scopeFailed: fault.observed.scopeFailed,
					}).toStrictEqual({
						receipts: 1,
						closeCompleted: true,
						scopeFailed: { scope: true, release: false }[phase],
					});
					await expect(root.locks.probe(paths.lock)).resolves.toBe("free");
				} finally {
					release.resolve();
					await reopened.close();
				}
				expect([...fault.outstanding]).toStrictEqual([]);
			});
		},
	);
});
