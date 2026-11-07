/// <reference lib="esnext.error" />

import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { ownReferenceAttachment, ReferenceAttachmentConflictError } from "../../src/domain/reference-attachment.ts";
import type { AttachmentOrigin, CommittedAttachment } from "../../src/domain/reference-attachment.ts";
import { UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { AtomicFileError, hasFileErrorCode } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { draftTree } from "./binding-create-fixtures.ts";
import { attachmentInput, attachmentRecord, AttachmentProtocol } from "./reference-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

type Invocation = "awaited" | "detached";
type LaterFailure = "postcheck" | "release" | "both";
type Proof = "recovery" | "replay";

const successScenarios = (["awaited", "detached"] as const).flatMap((mode) =>
	(["postcheck", "release", "both"] as const).flatMap((later) =>
		(["recovery", "replay"] as const).map((proof) => ({ mode, later, proof })),
	),
);

function invoke(
	root: StoreRoot,
	attachments: ReferenceAttachments,
	input: unknown,
	mode: Invocation,
): Promise<unknown> {
	if (mode === "awaited") {
		return root.run((scope) => attachments.attach(input, scope));
	}
	return root.run((scope) => {
		void attachments.attach(input, scope);
		return Promise.resolve("callback returned");
	});
}

async function outcome(pending: Promise<unknown>) {
	try {
		return { status: "fulfilled", value: await pending };
	} catch (error) {
		return { status: "rejected", error: errorCause(error) };
	}
}

async function failureOf(pending: Promise<unknown>): Promise<AggregateError> {
	try {
		await pending;
	} catch (error) {
		if (Error.isError(error) && error instanceof AggregateError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected a failed commit inspection");
}

async function preparedReplay(root: StoreRoot, input: ReturnType<typeof attachmentInput>, proof: Proof): Promise<void> {
	if (proof === "replay") {
		const committed = await root.run((scope) =>
			new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope),
		);
		await writeFile(join(committed.binding.draft.directory, "index.html"), "edited replay");
	}
}

async function restoreRecordMode(path: string): Promise<void> {
	try {
		await chmod(path, 0o600);
	} catch (error) {
		if (!hasFileErrorCode(error, "ENOENT")) {
			throw error;
		}
	}
}

function hasPostcheck(later: LaterFailure): boolean {
	return later === "postcheck" || later === "both";
}

function hasRelease(later: LaterFailure): boolean {
	return later === "release" || later === "both";
}

async function retainsCommittedOutcome({
	proof,
	later,
	mode,
}: {
	readonly proof: Proof;
	readonly later: LaterFailure;
	readonly mode: Invocation;
}) {
	await withReferenceStore(async (root) => {
		const source = await seedReferenceVersion(root);
		const input = attachmentInput(source.version.ref);
		await preparedReplay(root, input, proof);
		const owned = ownReferenceAttachment(input, root.identity.storageId);
		const recordPath = root.operationPaths(owned.operation).record;
		const primary = new Error("Native rename reported failure after committing");
		const releaseFailure = new Error("Native handle released before reporting failure");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const acquired: string[] = [];
		const closed: string[] = [];
		const state: { target?: string } = {};
		if (proof === "replay") {
			state.target = join(root.paths.locks, "operations.lock");
		}
		const admitted = await StoreRoot.open(root.path, {
			locks: {
				probe: (path) => root.locks.probe(path),
				acquire: async (path, options) => {
					const lock = await root.locks.acquire(path, options);
					const selected =
						proof === "recovery"
							? path.startsWith(join(root.paths.locks, "binding-"))
							: path === join(root.paths.locks, "operations.lock");
					if (!selected) {
						return lock;
					}
					acquired.push(path);
					return {
						run: (use, signal) =>
							lock.run(async (admission) => {
								const value = await use(admission);
								if (path === state.target) {
									await chmod(recordPath, 0o644);
									if (hasPostcheck(later)) {
										await chmod(path, 0o644);
									}
								}
								return value;
							}, signal),
						close: async () => {
							if (path === state.target) {
								entered.resolve();
								await release.promise;
							}
							await lock.close();
							closed.push(path);
							if (path === state.target && hasRelease(later)) {
								throw releaseFailure;
							}
						},
					};
				},
			},
		});
		const protocol = new AttachmentProtocol();
		const consumed: { readonly origin: AttachmentOrigin; readonly result: CommittedAttachment }[] = [];
		const attachments = new ReferenceAttachments(
			admitted,
			{
				validate: (origin) => protocol.validate(origin),
				consume: (origin, result) => {
					consumed.push({ origin, result });
					state.target =
						proof === "recovery"
							? join(root.paths.locks, `binding-${result.binding.id}.lock`)
							: join(root.paths.locks, "operations.lock");
				},
			},
			proof === "recovery"
				? {
						rename: (temporary, path) => {
							nodeAtomicMetadataIo.rename(temporary, path);
							throw primary;
						},
					}
				: {},
		);
		const retry = proof === "replay" ? { ...input, origin: { ...input.origin, anchorEntryId: "retry-anchor" } } : input;
		const pending = outcome(invoke(admitted, attachments, retry, mode));
		try {
			const phase = await Promise.race([
				entered.promise.then(() => ({ stage: "closing" })),
				pending.then((result) => ({ stage: "settled", result })),
			]);
			expect(phase).toStrictEqual({ stage: "closing" });
			const record = await attachmentRecord(root, input);
			const protectedRecord = await readFile(recordPath, "utf8");
			const protectedDrafts = await draftTree(root.paths.drafts);
			const closing = admitted.close();
			release.resolve();
			const actual = await pending;
			await closing;
			await chmod(recordPath, 0o600);
			if (state.target !== undefined) {
				await chmod(state.target, 0o600);
			}
			const values = { awaited: record.result, detached: "callback returned" };
			expect({
				outcome: actual,
				consumed,
				record: await attachmentRecord(root, input),
				text: await readFile(recordPath, "utf8"),
				drafts: await draftTree(root.paths.drafts),
				edit: await readFile(join(record.result.binding.draft.directory, "index.html"), "utf8"),
				closed: closed.toSorted(),
				targetClosures: closed.filter((path) => path === state.target).length,
			}).toStrictEqual({
				outcome: { status: "fulfilled", value: values[mode] },
				consumed: [{ origin: input.origin, result: record.result }],
				record,
				text: protectedRecord,
				drafts: protectedDrafts,
				edit: proof === "replay" ? "edited replay" : "original",
				closed: acquired.toSorted(),
				targetClosures: 1,
			});
			if (state.target === undefined) {
				throw new Error("Expected the proven attachment lock");
			}
			await expect(root.locks.probe(state.target)).resolves.toBe("free");
		} finally {
			release.resolve();
			await pending;
			await restoreRecordMode(recordPath);
			if (state.target !== undefined) {
				await chmod(state.target, 0o600);
			}
			await admitted.close();
		}
	});
}

async function inspectsOwnedOperation({
	mode,
	scope,
}: {
	readonly mode: Invocation;
	readonly scope: "matching" | "absent" | "conflict";
}) {
	await withReferenceStore(async (root) => {
		const source = await seedReferenceVersion(root);
		const input = attachmentInput(source.version.ref);
		const committed = await root.run((admission) =>
			new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, admission),
		);
		await writeFile(join(committed.binding.draft.directory, "index.html"), "edited replay");
		const record = await attachmentRecord(root, input);
		const recordPath = root.operationPaths(record.operation).record;
		const protectedRecord = await readFile(recordPath, "utf8");
		const protectedDrafts = await draftTree(root.paths.drafts);
		const primary = new Error("Earlier namespace acquisition failure");
		let acquisitionFailure: Error = primary;
		const admitted = await StoreRoot.open(root.path, {
			locks: {
				probe: (path) => root.locks.probe(path),
				acquire: (path, options) => {
					if (path === join(root.paths.locks, "operations.lock")) {
						throw acquisitionFailure;
					}
					return root.locks.acquire(path, options);
				},
			},
		});
		const gate = new AttachmentProtocol();
		const attachments = new ReferenceAttachments(admitted, gate);
		try {
			await chmod(recordPath, 0o644);
			const older = await failureOf(admitted.run((admission) => attachments.attach(input, admission)));
			expect({ cause: older.cause, errors: older.errors }).toStrictEqual({
				cause: primary,
				errors: [primary, new UnsafeStoreEntryError(recordPath)],
			});
			await chmod(recordPath, 0o600);
			acquisitionFailure = older;
			const retry = { ...input, origin: { ...input.origin, anchorEntryId: "retry-anchor" } };
			const inputs = {
				matching: retry,
				absent: { ...retry, operationId: newOperationId() },
				conflict: { ...retry, request: { ...retry.request, feedback: "consumer" } },
			};
			const actual = await outcome(invoke(admitted, attachments, inputs[scope], mode));
			const matching = { status: "fulfilled", value: mode === "awaited" ? committed : "callback returned" };
			const expected = {
				matching,
				absent: { status: "rejected", error: older },
				conflict: { status: "rejected", error: new ReferenceAttachmentConflictError("operation", { cause: older }) },
			};
			expect({
				outcome: actual,
				consumed: gate.consumed,
				record: await attachmentRecord(root, input),
				text: await readFile(recordPath, "utf8"),
				drafts: await draftTree(root.paths.drafts),
			}).toStrictEqual({
				outcome: expected[scope],
				consumed: scope === "matching" ? [{ origin: input.origin, result: committed }] : [],
				record,
				text: protectedRecord,
				drafts: protectedDrafts,
			});
		} finally {
			await chmod(recordPath, 0o600);
			await admitted.close();
		}
	});
}

async function retainsOwnFailure(mode: Invocation) {
	await withReferenceStore(async (root) => {
		const source = await seedReferenceVersion(root);
		const input = attachmentInput(source.version.ref);
		const owned = ownReferenceAttachment(input, root.identity.storageId);
		const recordPath = root.operationPaths(owned.operation).record;
		const primary = new Error("Native rename failure after commit");
		const release = new Error("Native release failed after closing");
		const state: { target?: string; failure?: Error } = {};
		let renamed = false;
		let targetClosures = 0;
		const admitted = await StoreRoot.open(root.path, {
			locks: {
				probe: (path) => root.locks.probe(path),
				acquire: async (path, options) => {
					const lock = await root.locks.acquire(path, options);
					if (!path.startsWith(join(root.paths.locks, "binding-"))) {
						return lock;
					}
					return {
						run: (use, signal) =>
							lock.run(async (admission) => {
								try {
									return await use(admission);
								} catch (error) {
									if (path === state.target) {
										state.failure = errorCause(error);
									}
									throw error;
								}
							}, signal),
						close: async () => {
							await lock.close();
							if (path === state.target) {
								targetClosures++;
								await chmod(recordPath, 0o600);
								throw release;
							}
						},
					};
				},
			},
		});
		const gate = new AttachmentProtocol();
		try {
			const error = await failureOf(
				invoke(
					admitted,
					new ReferenceAttachments(admitted, gate, {
						recordIo: {
							...nodeAtomicFileIo,
							unlink: async (path) => {
								if (renamed) {
									const current = await attachmentRecord(root, input);
									state.target = join(root.paths.locks, `binding-${current.result.binding.id}.lock`);
									await chmod(recordPath, 0o644);
								}
								return nodeAtomicFileIo.unlink(path);
							},
						},
						rename: (temporary, path) => {
							nodeAtomicMetadataIo.rename(temporary, path);
							renamed = true;
							throw primary;
						},
					}),
					input,
					mode,
				),
			);
			expect({ cause: error.cause, errors: error.errors, consumed: gate.consumed, targetClosures }).toStrictEqual({
				cause: state.failure,
				errors: [state.failure, release],
				consumed: [],
				targetClosures: 1,
			});
			const inspection = state.failure;
			if (!Error.isError(inspection) || !(inspection instanceof AggregateError)) {
				throw new Error("Expected the current invocation's failed inspection", { cause: inspection });
			}
			const atomic = inspection.cause;
			if (!Error.isError(atomic) || !(atomic instanceof AtomicFileError)) {
				throw new Error("Expected the original atomic failure", { cause: atomic });
			}
			expect({
				atomic: atomic instanceof AtomicFileError,
				cause: atomic.cause,
				errors: inspection.errors,
			}).toStrictEqual({ atomic: true, cause: primary, errors: [atomic, new UnsafeStoreEntryError(recordPath)] });
			if (state.target === undefined) {
				throw new Error("Expected the failed attachment lock");
			}
			await expect(root.locks.probe(state.target)).resolves.toBe("free");
		} finally {
			await chmod(recordPath, 0o600);
			await admitted.close();
		}
	});
}

async function synchronousCloseFailure(mode: Invocation): Promise<void> {
	await withReferenceStore(async (root) => {
		const source = await seedReferenceVersion(root);
		const input = attachmentInput(source.version.ref);
		const target = join(root.paths.locks, "operations.lock");
		const nested = new Error("Original origin failure context");
		const primary = new Error("Origin validation failed", { cause: nested });
		const release = new Error("Synchronous exposed close failed");
		let nativeClosures = 0;
		const admitted = await StoreRoot.open(root.path, {
			locks: {
				probe: (path) => root.locks.probe(path),
				acquire: async (path, options) => {
					const lock = await root.locks.acquire(path, options);
					if (path !== target) {
						return lock;
					}
					return {
						run: async (use, signal) => {
							try {
								return await lock.run(use, signal);
							} finally {
								await lock.close();
								nativeClosures++;
							}
						},
						close: () => {
							throw release;
						},
					};
				},
			},
		});
		try {
			const gate = new AttachmentProtocol();
			const result = await failureOf(
				invoke(
					admitted,
					new ReferenceAttachments(admitted, {
						validate: () => {
							throw primary;
						},
						consume: (origin, value) => {
							gate.consume(origin, value);
						},
					}),
					input,
					mode,
				),
			);
			expect({
				cause: result.cause,
				errors: result.errors,
				nested: primary.cause,
				nativeClosures,
				consumed: gate.consumed,
			}).toStrictEqual({
				cause: primary,
				errors: [primary, release],
				nested,
				nativeClosures: 1,
				consumed: [],
			});
			await expect(root.locks.probe(target)).resolves.toBe("free");
		} finally {
			await admitted.close();
		}
	});
}

describe("reference attachment invocation-local recovery", () => {
	it.each(["awaited", "detached"] as const)(
		"retains primary-first causes through synchronous close for %s work",
		synchronousCloseFailure,
	);

	it.each(successScenarios)(
		"retains $proof success through later $later failure and unavailable evidence for $mode work",
		retainsCommittedOutcome,
	);

	it.each(
		(["awaited", "detached"] as const).flatMap((mode) =>
			(["matching", "absent", "conflict"] as const).map((scope) => ({ mode, scope })),
		),
	)("inspects $scope ownership despite a genuine older recovery error for $mode work", inspectsOwnedOperation);

	it.each(["awaited", "detached"] as const)(
		"does not retry its own failed inspection and retains cleanup causes for %s work",
		retainsOwnFailure,
	);
});
