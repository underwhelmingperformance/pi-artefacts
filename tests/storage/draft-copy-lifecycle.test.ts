import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { CopyAttachmentConflictError, ownDraftCopyAttachment } from "../../src/domain/copy-attachment.ts";
import { DraftConflictError, DraftSourceChangedError } from "../../src/domain/draft.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { CaptureEvidenceError } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { draftCopyGate, draftCopyRecord, draftCopyRecordIo, draftCopySource } from "./draft-copy-fixtures.ts";
import type { DraftCopyInput } from "./draft-copy-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function commitBarrier(root: StoreRoot, input: DraftCopyInput, entered: () => void, release: Promise<void>) {
	return draftCopyRecordIo(root, input, async (phase) => {
		if (phase === "committed") {
			entered();
			await release;
		}
	});
}

function reservationFailure(root: StoreRoot, input: DraftCopyInput) {
	return draftCopyRecordIo(root, input, (phase) =>
		phase === "reservation" ? Promise.reject(new Error("No reservation")) : Promise.resolve(),
	);
}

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

async function atomicFailureFacts(pending: Promise<unknown>, expected: Readonly<Error>) {
	try {
		await pending;
	} catch (error) {
		try {
			if (Error.isError(error) && error instanceof AtomicFileError) {
				return { atomic: true, originalCause: error.cause === expected };
			}
		} catch {
			// Hostile prototypes must not replace the observed failure.
		}
		return { atomic: false, originalCause: error === expected };
	}
	throw new Error("Expected final origin failure");
}

describe("unpublished COPY lifetime and lock handoff", () => {
	it("does not capture or create per-operation inodes before successful reservation", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const before = await readdir(root.paths.locks);
			let reads = 0;
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, draftCopyGate(), {
						recordIo: reservationFailure(root, input),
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
			).rejects.toBeInstanceOf(AtomicFileError);
			expect({ reads, locks: await readdir(root.paths.locks) }).toStrictEqual({ reads: 0, locks: before });
			const owned = ownDraftCopyAttachment(input, root.identity.storageId);
			await expect(readFile(root.operationPaths(owned.operation).record)).rejects.toMatchObject({ code: "ENOENT" });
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
			const pending = root.run(
				(scope) =>
					new CopyAttachments(root, gate, {
						recordIo: commitBarrier(root, input, entered.resolve, release.promise),
					}).attachDraft(input, scope),
				abort.signal,
			);
			void Promise.allSettled([pending]);
			await entered.promise;
			const record = await draftCopyRecord(root, input);
			const invalidate = {
				origin: () => {
					gate.active = false;
				},
				cancelled: () => {
					abort.abort(new Error("Before commit"));
				},
			};
			invalidate[fault]();
			release.resolve();
			await expect(pending).rejects.toBeInstanceOf(AtomicFileError);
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

	it("returns an actual committed binding after rename failure without rerouting into a changed lifetime", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const gate = draftCopyGate();
			const copied = await root.run((scope) =>
				new CopyAttachments(root, gate, {
					rename: (from, to) => {
						nodeAtomicMetadataIo.rename(from, to);
						gate.active = false;
						throw new Error("Actual commit won");
					},
				}).attachDraft(input, scope),
			);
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
				await expect(atomicFailureFacts(pending, failure)).resolves.toStrictEqual({
					atomic: true,
					originalCause: true,
				});
			});
		},
	);

	it("rejects a changed canonical allocation after waiting for the operation lock", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, draftCopyGate(), {
						rename: () => {
							throw new Error("Reserve only");
						},
					}).attachDraft(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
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
				await writeFile(paths.record, JSON.stringify(changed));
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

	it("checks canonical birth ownership under the collection lock before reading bytes", async () => {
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
			).rejects.toStrictEqual(new DraftConflictError(input.request.source.id));
		});
	});
});
