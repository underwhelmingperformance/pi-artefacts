import { randomUUID } from "node:crypto";
import { lstat, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { CommittedBinding, CreateOrigin } from "../../src/domain/binding-create.ts";
import {
	CopyAttachmentConflictError,
	copyAttachmentOwner,
	decodeCopyAttachmentRecord,
	ownCopyAttachment,
} from "../../src/domain/copy-attachment.ts";
import type { CopyAttachmentRecord } from "../../src/domain/copy-attachment.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { fingerprintOperation } from "../../src/domain/fingerprint.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { replaceAttachment, observeAttachments } from "./attachment-evidence.ts";
import { copyGate, copyInput, copyRecord } from "./copy-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

type Handoff = "operation" | "namespace" | "commit";
type Substitution = "semantics" | "allocation";

function acquisitionBarrier(root: StoreRoot, input: ReturnType<typeof copyInput>, handoff: Handoff) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { operation } = ownCopyAttachment(input, root.identity.storageId);
	const namespacePath = join(root.paths.locks, "operations.lock");
	let namespaceAcquisitions = 0;
	let blocked = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === namespacePath) {
				namespaceAcquisitions += 1;
			}
			const selected = {
				operation: path === root.operationPaths(operation).lock,
				namespace: path === namespacePath && namespaceAcquisitions === 2,
				commit: false,
			};
			if (!blocked && selected[handoff]) {
				blocked = true;
				entered.resolve();
				await release.promise;
			}
			return root.locks.acquire(path, options);
		},
	};
	return {
		locks,
		entered: entered.promise,
		release: release.resolve,
		beforeCommit: async () => {
			if (handoff === "commit") {
				entered.resolve();
				await release.promise;
			}
		},
	};
}

function namespaceReleaseBarrier(root: StoreRoot, input: ReturnType<typeof copyInput>) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { operation } = ownCopyAttachment(input, root.identity.storageId);
	const observed = { operations: 0 };
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === root.operationPaths(operation).lock) {
				observed.operations += 1;
			}
			const lock = await root.locks.acquire(path, options);
			if (path !== join(root.paths.locks, "operations.lock")) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					entered.resolve();
					await release.promise;
					await lock.close();
				},
			};
		},
	};
	return { locks, observed, entered: entered.promise, release: release.resolve };
}

function earlyNamespaceIdentityFault(root: StoreRoot, input: ReturnType<typeof copyInput>) {
	const releaseOperation = Promise.withResolvers<void>();
	const { operation } = ownCopyAttachment(input, root.identity.storageId);
	const namespacePath = join(root.paths.locks, "operations.lock");
	const observed = { namespaceAcquisitions: 0, inodeChanged: false, operationAcquisitions: 0 };
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			try {
				if (path === namespacePath) {
					observed.namespaceAcquisitions += 1;
					if (observed.namespaceAcquisitions === 1) {
						const before = await lstat(path);
						await rename(path, `${path}.previous`);
						await writeFile(path, "", { mode: 0o600, flag: "wx" });
						const after = await lstat(path);
						observed.inodeChanged = before.ino !== after.ino;
					}
				}
				if (path === root.operationPaths(operation).lock) {
					observed.operationAcquisitions += 1;
					await releaseOperation.promise;
				}
				return lock;
			} catch (error) {
				await lock.close();
				throw errorCause(error);
			}
		},
	};
	return { locks, observed, release: releaseOperation.resolve };
}

function substitute(
	root: StoreRoot,
	original: CopyAttachmentRecord,
	change: Substitution,
	state: CopyAttachmentRecord["state"],
): CopyAttachmentRecord {
	if (!("ref" in original.request)) {
		throw new TypeError("Expected published COPY substitution input");
	}
	const bindingId = draftIdentifier("binding", `binding_${randomUUID()}`);
	const draftId = draftIdentifier("draft", `draft_${randomUUID()}`);
	const request = { ...original.request, feedback: "consumer" } as const;
	const replacements = {
		semantics: {
			...original,
			state,
			request,
			requestDigest: fingerprintOperation("attach", { ...request, ref: { ...request.ref } }),
			result: {
				...original.result,
				binding: {
					...original.result.binding,
					feedback: {
						kind: "consumer",
						sessionId: original.origin.sessionId,
						bindingId: original.result.binding.id,
						consumerId: original.origin.consumerId,
					},
				},
			},
		},
		allocation: {
			...original,
			state,
			result: {
				...original.result,
				binding: {
					...original.result.binding,
					id: bindingId,
					artefactId: draftIdentifier("artefact", `artefact_${randomUUID()}`),
					generation: draftIdentifier("generation", `generation_${randomUUID()}`),
					draft: {
						...original.result.binding.draft,
						id: draftId,
						directory: join(root.paths.drafts, draftId, "files"),
					},
					feedback: { ...original.result.binding.feedback, bindingId },
				},
			},
		},
	};
	return decodeCopyAttachmentRecord(replacements[change], original.operation);
}

function replaceRecord(root: StoreRoot, record: CopyAttachmentRecord): Promise<unknown> {
	return Promise.try(() => {
		replaceAttachment(root, record.operation, record);
	});
}

async function outcome(pending: Promise<unknown>) {
	try {
		return { status: "fulfilled", receipt: await pending };
	} catch (error) {
		const failure = Error.isError(error) ? error : new Error("Non-error COPY failure", { cause: error });
		return {
			status: "rejected",
			error: failure instanceof CopyAttachmentConflictError ? failure : failure.cause,
		};
	}
}

describe("copy attachment reservation identity", () => {
	it.each([
		{ feedback: "pi", replacement: "unchanged" },
		{ feedback: "pi", replacement: "replaced" },
		{ feedback: "consumer", replacement: "unchanged" },
		{ feedback: "consumer", replacement: "replaced" },
	] as const)(
		"terminates early native identity recovery for $feedback feedback with $replacement allocation",
		async ({ feedback, replacement }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = copyInput(source.version.ref, feedback);
				await root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope));
				const original = await copyRecord(root, input);
				const substituteRecord = substitute(root, original, "allocation", "committed");
				const draftsBefore = await readdir(root.paths.drafts);
				const fault = earlyNamespaceIdentityFault(root, input);
				const admitted = await StoreRoot.open(root.path, { locks: fault.locks });
				const gate = copyGate();
				const recovered = Promise.withResolvers<void>();
				const consumed: { readonly origin: CreateOrigin; readonly result: CommittedBinding }[] = [];
				const pending = admitted.run((scope) =>
					new CopyAttachments(admitted, {
						validate: (origin) => gate.validate(origin),
						consume: (origin, result) => {
							consumed.push(structuredClone({ origin, result }));
							recovered.resolve();
						},
					}).attach(input, scope),
				);
				void Promise.allSettled([pending]);
				try {
					await recovered.promise;
					const substitutions = {
						unchanged: () => Promise.resolve(),
						replaced: () => replaceRecord(root, substituteRecord),
					};
					await substitutions[replacement]();
					fault.release();
					const result = await outcome(pending);
					const expectedRecords = { unchanged: original, replaced: substituteRecord };
					expect({
						result,
						record: await copyRecord(root, input),
						drafts: await readdir(root.paths.drafts),
						consumed,
						fault: fault.observed,
						digestMatches: substituteRecord.requestDigest === original.requestDigest,
					}).toStrictEqual({
						result: { status: "fulfilled", receipt: original.result },
						record: expectedRecords[replacement],
						drafts: draftsBefore,
						consumed: [{ origin: original.origin, result: original.result }],
						fault: { namespaceAcquisitions: 1, inodeChanged: true, operationAcquisitions: 0 },
						digestMatches: true,
					});
				} finally {
					fault.release();
					await Promise.allSettled([pending]);
					await admitted.close();
				}
			});
		},
	);

	it.each([
		{ handoff: "operation", change: "semantics", state: "reserved" },
		{ handoff: "operation", change: "allocation", state: "reserved" },
		{ handoff: "namespace", change: "semantics", state: "reserved" },
		{ handoff: "namespace", change: "allocation", state: "reserved" },
		{ handoff: "commit", change: "semantics", state: "reserved" },
		{ handoff: "commit", change: "allocation", state: "reserved" },
		{ handoff: "operation", change: "semantics", state: "committed" },
		{ handoff: "operation", change: "allocation", state: "committed" },
		{ handoff: "namespace", change: "semantics", state: "committed" },
		{ handoff: "namespace", change: "allocation", state: "committed" },
		{ handoff: "commit", change: "semantics", state: "committed" },
		{ handoff: "commit", change: "allocation", state: "committed" },
	] as const)(
		"rejects and preserves $state $change substitution across the $handoff handoff",
		async ({ handoff, change, state }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = copyInput(source.version.ref);
				const barrier = acquisitionBarrier(root, input, handoff);
				const admitted = await StoreRoot.open(root.path, { locks: barrier.locks });
				const gate = copyGate();
				observeAttachments(admitted, { beforeCommit: barrier.beforeCommit });
				const pending = admitted.run((scope) => new CopyAttachments(admitted, gate).attach(input, scope));
				void Promise.allSettled([pending]);
				try {
					await barrier.entered;
					const original = await copyRecord(root, input);
					const before = await readdir(root.paths.drafts);
					const replacement = substitute(root, original, change, state);
					const digestMatches = { semantics: false, allocation: true };
					expect(replacement.requestDigest === original.requestDigest).toBe(digestMatches[change]);
					await replaceRecord(root, replacement);
					barrier.release();
					const result = await outcome(pending);
					expect({
						result,
						record: await copyRecord(root, input),
						drafts: await readdir(root.paths.drafts),
						consumed: gate.consumed,
					}).toStrictEqual({
						result: { status: "rejected", error: new CopyAttachmentConflictError("operation") },
						record: replacement,
						drafts: before,
						consumed: [],
					});
				} finally {
					barrier.release();
					await Promise.allSettled([pending]);
					await admitted.close();
				}
			});
		},
	);

	it.each(["operation", "namespace", "commit"] as const)(
		"accepts only the original allocation's committed progress across the %s handoff",
		async (handoff) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = copyInput(source.version.ref);
				const barrier = acquisitionBarrier(root, input, handoff);
				const admitted = await StoreRoot.open(root.path, { locks: barrier.locks });
				const gate = copyGate();
				let approvals = 0;
				observeAttachments(admitted, { beforeCommit: barrier.beforeCommit });
				const pending = admitted.run((scope) =>
					new CopyAttachments(admitted, {
						validate: (origin) => gate.validate(origin),
						consume: (origin, result) => {
							gate.consume(origin, result);
						},
						beforeCommit: () => {
							approvals += 1;
						},
					}).attach(input, scope),
				);
				void Promise.allSettled([pending]);
				try {
					await barrier.entered;
					const original = await copyRecord(root, input);
					await root.run((scope) =>
						new Drafts(root).copyVersionReserved(
							{
								id: original.result.binding.draft.id,
								owner: copyAttachmentOwner(original),
								ref: original.request.ref,
							},
							scope,
						),
					);
					const entry = join(original.result.binding.draft.directory, "index.html");
					const committed = decodeCopyAttachmentRecord({ ...original, state: "committed" }, original.operation);
					await replaceRecord(root, committed);
					barrier.release();
					const result = await outcome(pending);
					expect({
						result,
						record: await copyRecord(root, input),
						approvals,
						entry: await readFile(entry, "utf8"),
						consumed: gate.consumed,
					}).toStrictEqual({
						result: { status: "fulfilled", receipt: original.result },
						record: committed,
						approvals: 0,
						entry: "original",
						consumed: [{ origin: input.origin, result: original.result }],
					});
				} finally {
					barrier.release();
					await Promise.allSettled([pending]);
					await admitted.close();
				}
			});
		},
	);

	it("retains the initial verified commit despite a later on-disk regression", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = copyInput(source.version.ref);
			await root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope));
			const original = await copyRecord(root, input);
			const barrier = namespaceReleaseBarrier(root, input);
			const admitted = await StoreRoot.open(root.path, { locks: barrier.locks });
			const gate = copyGate();
			const pending = admitted.run((scope) => new CopyAttachments(admitted, gate).attach(input, scope));
			void Promise.allSettled([pending]);
			try {
				await barrier.entered;
				const regressed = decodeCopyAttachmentRecord({ ...original, state: "reserved" }, original.operation);
				await replaceRecord(root, regressed);
				barrier.release();
				const result = await outcome(pending);
				expect({
					result,
					record: await copyRecord(root, input),
					consumed: gate.consumed,
					operations: barrier.observed.operations,
				}).toStrictEqual({
					result: { status: "fulfilled", receipt: original.result },
					record: regressed,
					consumed: [{ origin: original.origin, result: original.result }],
					operations: 0,
				});
			} finally {
				barrier.release();
				await Promise.allSettled([pending]);
				await admitted.close();
			}
		});
	});
});
