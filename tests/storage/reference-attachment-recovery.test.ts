import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { DraftConflictError } from "../../src/domain/draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	attachmentOwner,
	ownReferenceAttachment,
	ReferenceAttachmentConflictError,
} from "../../src/domain/reference-attachment.ts";
import type { AttachmentOrigin, CommittedAttachment } from "../../src/domain/reference-attachment.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { PublicationPartialOperationError } from "../../src/storage/publication-namespace.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import {
	commitStage,
	commitRenameFault,
	corruptingCommitIo,
	draftTree,
	interruptedReservation,
} from "./binding-create-fixtures.ts";
import { attachmentInput, attachmentRecord, AttachmentProtocol } from "./reference-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

class UnavailableAttachmentProtocol extends AttachmentProtocol {
	unavailable = false;
	readonly failure = new Error("Ancestry unavailable", { cause: new Error("Session reader failed") });
	override validate(origin: AttachmentOrigin): boolean {
		if (this.unavailable) {
			throw this.failure;
		}
		return super.validate(origin);
	}
}

class ThrowingAttachmentConsumer extends AttachmentProtocol {
	override consume(_origin: AttachmentOrigin, _result: CommittedAttachment): void {
		throw new Error("Binding consumer failed");
	}
}

async function reservedAttachment(root: StoreRoot) {
	const source = await seedReferenceVersion(root);
	const input = attachmentInput(source.version.ref);
	const gate = new AttachmentProtocol();
	await expect(
		root.run((scope) =>
			new ReferenceAttachments(root, gate, { recordIo: interruptedReservation() }).attach(input, scope),
		),
	).rejects.toBeInstanceOf(AtomicFileError);
	return { input, gate, record: await attachmentRecord(root, input) };
}

async function aggregateFailure(pending: Promise<unknown>): Promise<AggregateError> {
	try {
		await pending;
	} catch (error) {
		if (error instanceof AggregateError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected a combined commit and recovery failure");
}

function opaqueFailureFacts(error: { readonly cause?: unknown; readonly errors: readonly unknown[] }, opaque: unknown) {
	const primary = error.cause;
	const atomic = primary instanceof AtomicFileError ? primary : undefined;
	const wrapper = atomic?.cause;
	const errors: readonly unknown[] = error.errors;
	return {
		primaryName: primary instanceof Error ? primary.name : undefined,
		kind: atomic?.kind,
		path: atomic?.path,
		wrapperName: wrapper instanceof Error ? wrapper.name : undefined,
		wrapperMessage: wrapper instanceof Error ? wrapper.message : undefined,
		retainsOriginal: wrapper instanceof Error && wrapper.cause === opaque,
		primaryFirst: errors[0] === primary,
		secondaryStorageError: errors[1] instanceof StorageRecordError,
		count: errors.length,
	};
}

describe("reference attachment recovery", () => {
	it("reserves identities before materialising outputs and resumes the same reservation after restart", async () => {
		await withReferenceStore(async (root) => {
			const { input, gate, record } = await reservedAttachment(root);
			expect({ state: record.state, drafts: await readdir(root.paths.drafts), consumed: gate.consumed }).toStrictEqual({
				state: "reserved",
				drafts: [],
				consumed: [],
			});
			const reopened = await StoreRoot.open(root.path);
			try {
				await expect(
					reopened.run((scope) => new ReferenceAttachments(reopened, gate).attach(input, scope)),
				).resolves.toStrictEqual(record.result);
			} finally {
				await reopened.close();
			}
		});
	});

	it.each(["ancestry", "lifetime", "cancelled"] as const)(
		"rechecks original %s after staging and preserves the reserved dirty clone",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				const gate = new AttachmentProtocol();
				const abort = new AbortController();
				const staged = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const pending = root.run(
					(scope) =>
						new ReferenceAttachments(root, gate, { recordIo: commitStage(staged.resolve, release.promise) }).attach(
							input,
							scope,
						),
					abort.signal,
				);
				void Promise.allSettled([pending]);
				await staged.promise;
				const record = await attachmentRecord(root, input);
				const changes = {
					ancestry: () => {
						gate.anchor = "other";
					},
					lifetime: () => {
						gate.active = false;
					},
					cancelled: () => {
						abort.abort(new Error("Before binding installation"));
					},
				};
				changes[fault]();
				release.resolve();
				await expect(pending).rejects.toBeInstanceOf(AtomicFileError);
				await writeFile(join(record.result.binding.draft.directory, "index.html"), "edited before retry");
				expect({ record: await attachmentRecord(root, input), consumed: gate.consumed }).toStrictEqual({
					record,
					consumed: [],
				});
				gate.active = true;
				gate.anchor = "attached-anchor";
				await expect(
					root.run((scope) => new ReferenceAttachments(root, gate).attach(input, scope)),
				).resolves.toStrictEqual(record.result);
				await expect(readFile(join(record.result.binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
					"edited before retry",
				);
			});
		},
	);

	it.each(["throw", "cancel", "cancel-and-throw"] as const)(
		"recovers actual binding installation followed by %s",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				const gate = new AttachmentProtocol();
				const abort = new AbortController();
				const rename = commitRenameFault(fault, () => {
					abort.abort(new Error("After commit"));
				});
				const result = await root.run(
					(scope) => new ReferenceAttachments(root, gate, { rename }).attach(input, scope),
					abort.signal,
				);
				const record = await attachmentRecord(root, input);
				expect({ state: record.state, result: record.result, consumed: gate.consumed }).toStrictEqual({
					state: "committed",
					result,
					consumed: [{ origin: input.origin, result }],
				});
			});
		},
	);

	it.each(["awaited", "detached"] as const)(
		"returns actual committed facts after consume failure for %s calls",
		async (mode) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				const attachments = new ReferenceAttachments(root, new ThrowingAttachmentConsumer());
				const invokes = {
					awaited: () => root.run((scope) => attachments.attach(input, scope)),
					detached: () =>
						root.run((scope) => {
							void attachments.attach(input, scope);
							return Promise.resolve("callback returned");
						}),
				};
				const output = await invokes[mode]();
				const record = await attachmentRecord(root, input);
				const expected = { awaited: record.result, detached: "callback returned" };
				expect({ state: record.state, output }).toStrictEqual({ state: "committed", output: expected[mode] });
				await expect(root.run((scope) => attachments.attach(input, scope))).resolves.toStrictEqual(record.result);
			});
		},
	);

	it("recovers after a committed rename throws an unclassifiable value and validation becomes unavailable", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const gate = new UnavailableAttachmentProtocol();
			const revoked = Proxy.revocable(new Error("Opaque failure"), {});
			revoked.revoke();
			const result = await root.run((scope) =>
				new ReferenceAttachments(root, gate, {
					rename: (from, to) => {
						nodeAtomicMetadataIo.rename(from, to);
						gate.unavailable = true;
						throw revoked.proxy;
					},
				}).attach(input, scope),
			);
			expect({ record: await attachmentRecord(root, input), consumed: gate.consumed }).toStrictEqual({
				record: { ...(await attachmentRecord(root, input)), state: "committed", result },
				consumed: [],
			});
			await expect(
				root.run((scope) => new ReferenceAttachments(root, gate).attach(input, scope)),
			).resolves.toStrictEqual(result);
		});
	});

	it("preserves unavailable pre-reservation authority and creates no attachment or draft", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const gate = new UnavailableAttachmentProtocol();
			gate.unavailable = true;
			await expect(root.run((scope) => new ReferenceAttachments(root, gate).attach(input, scope))).rejects.toBe(
				gate.failure,
			);
			expect({
				operations: await readdir(root.paths.operations),
				drafts: await readdir(root.paths.drafts),
			}).toStrictEqual({ operations: [basename(root.operationPaths(source.operation).capture)], drafts: [] });
		});
	});

	it("does not replace original ancestry with a retry's anchor", async () => {
		await withReferenceStore(async (root) => {
			const { input, gate, record } = await reservedAttachment(root);
			gate.anchor = "different";
			await expect(
				root.run((scope) =>
					new ReferenceAttachments(root, gate).attach(
						{ ...input, origin: { ...input.origin, anchorEntryId: "different" } },
						scope,
					),
				),
			).rejects.toStrictEqual(new ReferenceAttachmentConflictError("origin"));
			expect({
				record: await attachmentRecord(root, input),
				drafts: await readdir(root.paths.drafts),
				consumed: gate.consumed,
			}).toStrictEqual({ record, drafts: [], consumed: [] });
		});
	});

	it.each(["empty", "payload", "missing-entry"] as const)(
		"preserves and rejects unknown %s final draft partials",
		async (partial) => {
			await withReferenceStore(async (root) => {
				const { input, gate, record } = await reservedAttachment(root);
				const generation = join(root.paths.drafts, record.result.binding.draft.id);
				const setups = {
					empty: () => mkdir(generation, { mode: 0o700 }),
					payload: async () => {
						await mkdir(join(generation, "files"), { recursive: true, mode: 0o700 });
						await writeFile(join(generation, "files", "unknown.txt"), "preserve");
					},
					"missing-entry": async () => {
						await root.run((scope) =>
							new Drafts(root).cloneVersion(
								{ id: record.result.binding.draft.id, owner: attachmentOwner(record), ref: input.request.ref },
								scope,
							),
						);
						await rm(join(record.result.binding.draft.directory, "index.html"));
					},
				};
				await setups[partial]();
				const before = await draftTree(generation);
				const errors = {
					empty: StorageRecordError,
					payload: StorageRecordError,
					"missing-entry": InputValidationError,
				};
				await expect(
					root.run((scope) => new ReferenceAttachments(root, gate).attach(input, scope)),
				).rejects.toBeInstanceOf(errors[partial]);
				expect({
					tree: await draftTree(generation),
					record: await attachmentRecord(root, input),
					consumed: gate.consumed,
				}).toStrictEqual({ tree: before, record, consumed: [] });
			});
		},
	);

	it.each(["owner", "format", "source"] as const)(
		"rejects complete reserved clones with mismatched %s",
		async (mismatch) => {
			await withReferenceStore(async (root) => {
				const { input, gate, record } = await reservedAttachment(root);
				await root.run((scope) =>
					new Drafts(root).cloneVersion(
						{ id: record.result.binding.draft.id, owner: attachmentOwner(record), ref: input.request.ref },
						scope,
					),
				);
				const path = join(root.paths.drafts, record.result.binding.draft.id, "metadata.json");
				const metadata = {
					schemaVersion: 1,
					storageId: root.identity.storageId,
					id: record.result.binding.draft.id,
					owner: attachmentOwner(record),
					format: "html",
					sourceVersion: input.request.ref,
				};
				const changes = {
					owner: { ...metadata, owner: { ...metadata.owner, workspaceId: "other" } },
					format: { ...metadata, format: "markdown" },
					source: { ...metadata, sourceVersion: { ...input.request.ref, version: 2 } },
				};
				const errors = {
					owner: new DraftConflictError(record.result.binding.draft.id),
					format: new StorageRecordError("draft metadata", new InputValidationError("Unsupported draft format")),
					source: new DraftConflictError(record.result.binding.draft.id),
				};
				await writeFile(path, JSON.stringify(changes[mismatch]));
				await expect(
					root.run((scope) => new ReferenceAttachments(root, gate).attach(input, scope)),
				).rejects.toStrictEqual(errors[mismatch]);
				await expect(readFile(path, "utf8")).resolves.toBe(JSON.stringify(changes[mismatch]));
			});
		},
	);

	it.each(["selected", "source", "feedback", "path", "digest", "mode", "workspace"] as const)(
		"rejects inconsistent committed %s records without rewriting them",
		async (change) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				await root.run((scope) => new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope));
				const record = await attachmentRecord(root, input);
				const { binding } = record.result;
				const changes = {
					selected: {
						...record,
						result: { binding: { ...binding, selectedVersion: { ...input.request.ref, version: 2 } } },
					},
					source: {
						...record,
						result: {
							binding: { ...binding, draft: { ...binding.draft, sourceVersion: { ...input.request.ref, version: 2 } } },
						},
					},
					feedback: {
						...record,
						result: { binding: { ...binding, feedback: { ...binding.feedback, sessionId: "old-owner" } } },
					},
					path: {
						...record,
						result: { binding: { ...binding, draft: { ...binding.draft, directory: "/not-this-store/files" } } },
					},
					digest: { ...record, requestDigest: "a".repeat(64) },
					mode: { ...record, request: { ...record.request, mode: "copy" } },
					workspace: { ...record, workspaceId: "bad\u007F" },
				};
				const path = root.operationPaths(record.operation).record;
				const text = JSON.stringify(changes[change]);
				await writeFile(path, text);
				const error = await aggregateFailure(
					root.run((scope) => new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope)),
				);
				const cause: unknown = error.cause;
				const errors: readonly unknown[] = error.errors;
				const storageError: unknown = expect.any(StorageRecordError);
				expect({ cause, errors }).toStrictEqual({ cause: storageError, errors: [cause, storageError] });
				await expect(readFile(path, "utf8")).resolves.toBe(text);
			});
		},
	);

	it("rejects and preserves an unreserved operation capture", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const { operation } = ownReferenceAttachment(input, root.identity.storageId);
			const path = root.operationPaths(operation).capture;
			await mkdir(path, { mode: 0o700 });
			await writeFile(join(path, "unknown"), "preserve");
			await expect(
				root.run((scope) => new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope)),
			).rejects.toStrictEqual(new PublicationPartialOperationError());
			await expect(readFile(join(path, "unknown"), "utf8")).resolves.toBe("preserve");
			await expect(readdir(root.paths.drafts)).resolves.toStrictEqual([]);
		});
	});

	it("rejects corrupt immutable source bytes without installing a final clone", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			await writeFile(join(root.versionPath(source.version.ref), "files", "index.html"), "tampered");
			const gate = new AttachmentProtocol();
			await expect(
				root.run((scope) => new ReferenceAttachments(root, gate).attach(input, scope)),
			).rejects.toBeInstanceOf(TreeVerificationError);
			const record = await attachmentRecord(root, input);
			expect({ state: record.state, drafts: await readdir(root.paths.drafts), consumed: gate.consumed }).toStrictEqual({
				state: "reserved",
				drafts: [],
				consumed: [],
			});
		});
	});

	it("normalises opaque finalisation failures before uncertain commit recovery", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const revoked = Proxy.revocable(new Error("Opaque finalisation failure"), {});
			revoked.revoke();
			const error = await aggregateFailure(
				root.run((scope) =>
					new ReferenceAttachments(root, new AttachmentProtocol(), {
						recordIo: corruptingCommitIo(),
						rename: (from, to) => {
							nodeAtomicMetadataIo.rename(from, to);
							throw revoked.proxy;
						},
					}).attach(input, scope),
				),
			);
			const owned = ownReferenceAttachment(input, root.identity.storageId);
			expect(opaqueFailureFacts(error, revoked.proxy)).toStrictEqual({
				primaryName: "AtomicFileError",
				kind: "io",
				path: root.operationPaths(owned.operation).record,
				wrapperName: "Error",
				wrapperMessage: "Non-error thrown by filesystem operation",
				retainsOriginal: true,
				primaryFirst: true,
				secondaryStorageError: true,
				count: 2,
			});
		});
	});

	it("keeps primary-first typed causes when commit recovery cannot decode the installed record", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const primary = new Error("Commit completed before rename failure");
			const error = await aggregateFailure(
				root.run((scope) =>
					new ReferenceAttachments(root, new AttachmentProtocol(), {
						recordIo: corruptingCommitIo(),
						rename: (from, to) => {
							nodeAtomicMetadataIo.rename(from, to);
							throw primary;
						},
					}).attach(input, scope),
				),
			);
			const errors: readonly unknown[] = error.errors;
			const cause: unknown = error.cause;
			const owned = ownReferenceAttachment(input, root.identity.storageId);
			const commitError = new AtomicFileError("io", root.operationPaths(owned.operation).record, { cause: primary });
			expect({ cause, errors }).toStrictEqual({
				cause: commitError,
				errors: [commitError, expect.any(StorageRecordError)],
			});
		});
	});
});
