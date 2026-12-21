import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import type { CommittedBinding } from "../../src/domain/binding-create.ts";
import {
	CopyAttachmentConflictError,
	DraftAlreadyPublishedError,
	ownDraftCopyAttachment,
} from "../../src/domain/copy-attachment.ts";
import { DraftSourceChangedError } from "../../src/domain/draft.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { CaptureEvidenceError } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { interruptAttachment, observeAttachments, replaceAttachment } from "./attachment-evidence.ts";
import { draftCopyGate, draftCopyRecord, draftCopySource } from "./draft-copy-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function nativeFailure(kind: "foreign" | "poisoned" | "revoked"): Error {
	if (kind === "foreign") {
		const foreign: unknown = runInNewContext("new Error('Foreign origin failure')");
		if (!Error.isError(foreign)) {
			throw new TypeError("Expected native foreign Error");
		}
		return foreign;
	}
	const error = new Error("Native origin failure");
	const prototype = Proxy.revocable(Error.prototype, {
		getPrototypeOf: () => {
			throw new Error("Prototype trap");
		},
	});
	Object.setPrototypeOf(error, prototype.proxy);
	if (kind === "revoked") {
		prototype.revoke();
	}
	return error;
}

function waitingLocks(root: StoreRoot, target: string, entered: () => void): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: (path, options) => {
			if (path === target) {
				entered();
			}
			return root.locks.acquire(path, options);
		},
	};
}

function sourceReadBarrier(directory: string, entered: () => void, release: Promise<void>, count: () => void) {
	return {
		...nodeDraftSourceIo,
		openRead: async (path: string) => {
			if (path.startsWith(directory)) {
				count();
				entered();
				await release;
			}
			return nodeDraftSourceIo.openRead(path);
		},
	};
}

function publishSource(root: StoreRoot, original: CommittedBinding) {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	gate.binding = original.binding;
	const { id, generation } = original.binding;
	return root.run((scope) =>
		new Publications(root, gate).publish(
			{
				...input,
				origin: { ...input.origin, bindingId: id, bindingGeneration: generation },
				request: { ...input.request, bindingId: id, expectedBindingGeneration: generation },
				initialArtefact: original.initialArtefact,
			},
			scope,
		),
	);
}

function changingSource(entry: string) {
	let changed = false;
	return {
		...nodeDraftSourceIo,
		openRead: async (path: string) => {
			if (path === entry && !changed) {
				changed = true;
				await writeFile(path, "changed during checked collection");
			}
			return nodeDraftSourceIo.openRead(path);
		},
	};
}

function failingFinalGate(failure: Readonly<Error>) {
	let validates = 0;
	return {
		validate: () => {
			validates += 1;
			if (validates === 3) {
				throw errorCause(failure);
			}
			return true;
		},
		consume: () => {},
	};
}

describe("unpublished COPY lifetime and lock handoff", () => {
	it("skips a published source before reserving a copy or reading its draft", async () => {
		await withReferenceStore(async (root) => {
			const { input, original } = await draftCopySource(root);
			await publishSource(root, original);
			await writeFile(join(original.binding.draft.directory, "index.html"), "Private edit");
			let reads = 0;
			const sourceIo = {
				...nodeDraftSourceIo,
				openRead: (path: string) => {
					reads += 1;
					return nodeDraftSourceIo.openRead(path);
				},
			};
			const copies = new CopyAttachments(root, draftCopyGate(), { drafts: { sourceIo } });
			await expect(root.run((scope) => copies.attachDraft(input, scope))).rejects.toBeInstanceOf(
				DraftAlreadyPublishedError,
			);
			const { operation } = ownDraftCopyAttachment(input, root.identity.storageId);
			const record = await root.run((scope) => root.publications(scope).read(operation));
			expect({ reads, record }).toStrictEqual({ reads: 0, record: undefined });
		});
	});

	it("discards a collection if the source publishes during the read", async () => {
		await withReferenceStore(async (root) => {
			const { input, original } = await draftCopySource(root);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const sourceIo = sourceReadBarrier(original.binding.draft.directory, entered.resolve, release.promise, () => {});
			const copies = new CopyAttachments(root, draftCopyGate(), { drafts: { sourceIo } });
			const copy = () => root.run((scope) => copies.attachDraft(input, scope));
			const pending = copy();
			try {
				await Promise.race([entered.promise, pending]);
				await publishSource(root, original);
			} finally {
				release.resolve();
				await Promise.allSettled([pending]);
			}
			await expect(pending).rejects.toBeInstanceOf(DraftAlreadyPublishedError);
			await expect(copy()).rejects.toBeInstanceOf(DraftAlreadyPublishedError);
			const record = await draftCopyRecord(root, input);
			expect({ state: record.state, capture: record.capture, drafts: await readdir(root.paths.drafts) }).toStrictEqual({
				state: "reserved",
				capture: undefined,
				drafts: [original.binding.draft.id],
			});
			await expect(readdir(root.operationPaths(record.operation).capture)).rejects.toMatchObject({ code: "ENOENT" });
		});
	});

	it.each(["beforeCapture", "beforeCommit"] as const)(
		"reuses the seal after interruption at %s and publication of the source",
		async (stage) => {
			await withReferenceStore(async (root) => {
				const { input, original } = await draftCopySource(root);
				const copies = new CopyAttachments(root, draftCopyGate());
				const copy = () => root.run((scope) => copies.attachDraft(input, scope));
				const interrupted = interruptAttachment(root, stage);
				await expect(copy()).rejects.toBe(interrupted);
				const record = await draftCopyRecord(root, input);
				await publishSource(root, original);
				await writeFile(join(original.binding.draft.directory, "index.html"), "Private edit");
				await expect(copy()).resolves.toStrictEqual(record.result);
				await expect(readFile(join(record.result.binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
					"<!doctype html><title>Dirty entry</title><p>Unpublished edits</p>",
				);
			});
		},
	);

	it("returns a committed copy after publication of the source", async () => {
		await withReferenceStore(async (root) => {
			const { input, original } = await draftCopySource(root);
			const copies = new CopyAttachments(root, draftCopyGate());
			const copied = await root.run((scope) => copies.attachDraft(input, scope));
			await publishSource(root, original);
			await expect(root.run((scope) => copies.attachDraft(input, scope))).resolves.toStrictEqual(copied);
		});
	});

	it("does not capture or create per-operation inodes before successful reservation", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const before = await readdir(root.paths.locks);
			let reads = 0;
			const fault = new Error("No reservation");
			observeAttachments(root, {
				beforeReserve: () => {
					throw fault;
				},
			});
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, draftCopyGate(), {
						drafts: {
							sourceIo: {
								...nodeDraftSourceIo,
								openRead: (path) => {
									reads += 1;
									return nodeDraftSourceIo.openRead(path);
								},
							},
						},
					}).attachDraft(input, scope),
				),
			).rejects.toBe(fault);
			expect({ reads, locks: await readdir(root.paths.locks) }).toStrictEqual({ reads: 0, locks: before });
			const owned = ownDraftCopyAttachment(input, root.identity.storageId);
			await expect(root.run((scope) => root.publications(scope).read(owned.operation))).resolves.toBeUndefined();
		});
	});

	it("hands the operation lock to the fresh reserver and makes a simultaneous retry reuse its capture", async () => {
		await withReferenceStore(async (root) => {
			const { input, original } = await draftCopySource(root);
			const owned = ownDraftCopyAttachment(input, root.identity.storageId);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const retryWaiting = Promise.withResolvers<void>();
			let reads = 0;
			const options = {
				drafts: {
					sourceIo: sourceReadBarrier(original.binding.draft.directory, entered.resolve, release.promise, () => {
						reads += 1;
					}),
				},
			};
			const first = root.run((scope) => new CopyAttachments(root, draftCopyGate(), options).attachDraft(input, scope));
			void Promise.allSettled([first]);
			await entered.promise;
			const reserved = await draftCopyRecord(root, input);
			expect({ state: reserved.state, capture: reserved.capture, request: reserved.request }).toStrictEqual({
				state: "reserved",
				capture: undefined,
				request: input.request,
			});
			const reopened = await StoreRoot.open(root.path, {
				locks: waitingLocks(root, root.operationPaths(owned.operation).lock, retryWaiting.resolve),
			});
			try {
				const retry = reopened.run((scope) =>
					new CopyAttachments(reopened, draftCopyGate(), options).attachDraft(input, scope),
				);
				void Promise.allSettled([retry]);
				await retryWaiting.promise;
				release.resolve();
				const result = await first;
				await expect(retry).resolves.toStrictEqual(result);
				expect({ reads }).toStrictEqual({ reads: 4 });
			} finally {
				release.resolve();
				await reopened.close();
			}
		});
	});

	it.each(["origin", "cancelled"] as const)("rechecks %s at the atomic binding installation", async (fault) => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const gate = draftCopyGate();
			const abort = new AbortController();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			observeAttachments(root, {
				beforeCommit: () => {
					entered.resolve();
					return release.promise;
				},
			});
			const pending = root.run((scope) => new CopyAttachments(root, gate).attachDraft(input, scope), abort.signal);
			void Promise.allSettled([pending]);
			await entered.promise;
			const record = await draftCopyRecord(root, input);
			const cancelled = new Error("Before commit");
			const invalidate = {
				origin: () => {
					gate.active = false;
				},
				cancelled: () => {
					abort.abort(cancelled);
				},
			};
			invalidate[fault]();
			release.resolve();
			await expect(pending).rejects.toStrictEqual(
				{ origin: new CopyAttachmentConflictError("origin"), cancelled }[fault],
			);
			expect({ record: await draftCopyRecord(root, input), consumed: gate.consumed }).toStrictEqual({
				record,
				consumed: [],
			});
			await writeFile(join(record.result.binding.draft.directory, "index.html"), "edited reserved destination");
			gate.active = true;
			await expect(
				root.run((scope) => new CopyAttachments(root, gate).attachDraft(input, scope)),
			).resolves.toStrictEqual(record.result);
			await expect(readFile(join(record.result.binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
				"edited reserved destination",
			);
		});
	});

	it("returns an actual committed binding after losing the commit reply without rerouting into a changed lifetime", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const gate = draftCopyGate();
			observeAttachments(root, {
				afterCommit: () => {
					gate.active = false;
					throw new Error("Lost commit reply");
				},
			});
			const copied = await root.run((scope) => new CopyAttachments(root, gate).attachDraft(input, scope));
			const record = await draftCopyRecord(root, input);
			expect({ copied, record: record.result, consumed: gate.consumed }).toStrictEqual({
				copied,
				record: copied,
				consumed: [],
			});
		});
	});

	it.each(["foreign", "poisoned", "revoked"] as const)(
		"preserves a native %s failure during final origin validation",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { input } = await draftCopySource(root);
				const failure = nativeFailure(kind);
				const pending = root.run((scope) =>
					new CopyAttachments(root, failingFinalGate(failure)).attachDraft(input, scope),
				);
				await expect(pending).rejects.toBe(failure);
			});
		},
	);

	it("rejects a changed canonical allocation after waiting for the operation lock", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const interrupted = interruptAttachment(root, "beforeCommit");
			await expect(
				root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope)),
			).rejects.toBe(interrupted);
			const record = await draftCopyRecord(root, input);
			const paths = root.operationPaths(record.operation);
			const waiting = Promise.withResolvers<void>();
			const held = await root.locks.acquire(paths.lock);
			const reopened = await StoreRoot.open(root.path, { locks: waitingLocks(root, paths.lock, waiting.resolve) });
			try {
				const pending = reopened.run((scope) =>
					new CopyAttachments(reopened, draftCopyGate()).attachDraft(input, scope),
				);
				void Promise.allSettled([pending]);
				await waiting.promise;
				const changed = {
					...record,
					result: {
						...record.result,
						binding: { ...record.result.binding, generation: `generation_${crypto.randomUUID()}` },
					},
				};
				replaceAttachment(root, record.operation, changed);
				await held.close();
				await expect(pending).rejects.toStrictEqual(new CopyAttachmentConflictError("operation"));
				await expect(draftCopyRecord(root, input)).resolves.toStrictEqual(changed);
			} finally {
				await held.close();
				await reopened.close();
			}
		});
	});

	it("rejects detected source changes and cannot recollect the uncaptured operation on retry", async () => {
		await withReferenceStore(async (root) => {
			const { input, original } = await draftCopySource(root);
			const sourceIo = changingSource(join(original.binding.draft.directory, "index.html"));
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, draftCopyGate(), { drafts: { sourceIo } }).attachDraft(input, scope),
				),
			).rejects.toBeInstanceOf(DraftSourceChangedError);
			const reserved = await draftCopyRecord(root, input);
			await expect(
				root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope)),
			).rejects.toBeInstanceOf(CaptureEvidenceError);
			await expect(draftCopyRecord(root, input)).resolves.toStrictEqual(reserved);
		});
	});

	it("rejects an owner that disagrees with the committed source before collection", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const mismatched = {
				...input,
				request: {
					...input.request,
					source: { ...input.request.source, birthOwner: { ...input.request.source.birthOwner, workspaceId: "wrong" } },
				},
			};
			await expect(
				root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(mismatched, scope)),
			).rejects.toBeInstanceOf(StorageRecordError);
		});
	});
});
