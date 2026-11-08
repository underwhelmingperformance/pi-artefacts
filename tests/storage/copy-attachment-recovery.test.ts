import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	CopyAttachmentConflictError,
	copyAttachmentOwner,
	ownCopyAttachment,
} from "../../src/domain/copy-attachment.ts";
import { DraftConflictError } from "../../src/domain/draft.ts";
import { ReferenceConflictError } from "../../src/domain/retained-reference.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { commitRenameFault, commitStage, interruptedReservation } from "./binding-create-fixtures.ts";
import { copyGate, copyInput, copyRecord, rejectNamespaceLocks } from "./copy-attachment-fixtures.ts";
import { attachmentSource } from "./reference-attachment-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function operationConflictFacts(error: unknown, expectedCause: Readonly<Error>) {
	if (!(error instanceof CopyAttachmentConflictError)) {
		throw new Error("Expected current COPY operation conflict", { cause: error });
	}
	return { kind: error.kind, exactCause: error.cause === expectedCause };
}

function poisonedNativeError(): Error {
	const error = new Error("Native error with an unavailable prototype");
	Object.setPrototypeOf(
		error,
		new Proxy(Error.prototype, {
			getPrototypeOf: () => {
				throw new Error("Prototype trap must not replace the native error");
			},
		}),
	);
	return error;
}

describe("copy attachment recovery", () => {
	it("rejects corrupt immutable source bytes without installing a draft", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = copyInput(source.first.version.ref);
			await writeFile(join(root.versionPath(source.first.version.ref), "files", "index.html"), "tampered source");
			await expect(
				root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope)),
			).rejects.toBeInstanceOf(TreeVerificationError);
			const record = await copyRecord(root, input);
			expect({ state: record.state, drafts: await readdir(root.paths.drafts) }).toStrictEqual({
				state: "reserved",
				drafts: [],
			});
		});
	});

	it.each(["empty", "different-source"] as const)("refuses to adopt a complete %s installation", async (kind) => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = copyInput(source.first.version.ref);
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, copyGate(), { recordIo: interruptedReservation() }).attach(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const record = await copyRecord(root, input);
			const drafts = new Drafts(root);
			const allocated = { id: record.result.binding.draft.id, owner: copyAttachmentOwner(record) };
			const installs = {
				empty: () => root.run((scope) => drafts.createReserved({ ...allocated, format: "html" }, scope)),
				"different-source": () =>
					root.run((scope) => drafts.copyVersionReserved({ ...allocated, ref: source.second.version.ref }, scope)),
			};
			await installs[kind]();
			const path = join(record.result.binding.draft.directory, "index.html");
			const before = await readFile(path);
			const errors = {
				empty: new DraftConflictError(allocated.id),
				"different-source": new ReferenceConflictError(`draft:${allocated.id}`),
			};
			await expect(
				root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope)),
			).rejects.toStrictEqual(errors[kind]);
			expect({ record: await copyRecord(root, input), bytes: await readFile(path) }).toStrictEqual({
				record,
				bytes: before,
			});
		});
	});

	it("reserves all identities before materialisation and resumes the same allocation after restart", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = copyInput(source.first.version.ref);
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, copyGate(), { recordIo: interruptedReservation() }).attach(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const record = await copyRecord(root, input);
			expect({ state: record.state, drafts: await readdir(root.paths.drafts) }).toStrictEqual({
				state: "reserved",
				drafts: [],
			});
			const reopened = await StoreRoot.open(root.path);
			try {
				await expect(
					reopened.run((scope) => new CopyAttachments(reopened, copyGate()).attach(input, scope)),
				).resolves.toStrictEqual(record.result);
			} finally {
				await reopened.close();
			}
		});
	});

	it.each(["ancestry", "lifetime", "cancelled"] as const)(
		"rechecks original %s immediately before commit and resumes edited reserved drafts",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const source = await attachmentSource(root);
				const input = copyInput(source.first.version.ref);
				const gate = copyGate();
				const abort = new AbortController();
				const staged = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const pending = root.run(
					(scope) =>
						new CopyAttachments(root, gate, { recordIo: commitStage(staged.resolve, release.promise) }).attach(
							input,
							scope,
						),
					abort.signal,
				);
				void Promise.allSettled([pending]);
				await staged.promise;
				const record = await copyRecord(root, input);
				const changes = {
					ancestry: () => {
						gate.anchor = "other";
					},
					lifetime: () => {
						gate.active = false;
					},
					cancelled: () => {
						abort.abort(new Error("Before binding commit"));
					},
				};
				changes[fault]();
				release.resolve();
				await expect(pending).rejects.toBeInstanceOf(AtomicFileError);
				expect({ record: await copyRecord(root, input), consumed: gate.consumed }).toStrictEqual({
					record,
					consumed: [],
				});
				await writeFile(join(record.result.binding.draft.directory, "index.html"), "edited reserved copy");
				gate.active = true;
				gate.anchor = "attached-anchor";
				await expect(root.run((scope) => new CopyAttachments(root, gate).attach(input, scope))).resolves.toStrictEqual(
					record.result,
				);
				await expect(readFile(join(record.result.binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
					"edited reserved copy",
				);
			});
		},
	);

	it.each(["throw", "cancel", "cancel-and-throw"] as const)(
		"returns actual commit after rename reports %s",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const source = await attachmentSource(root);
				const input = copyInput(source.first.version.ref);
				const gate = copyGate();
				const abort = new AbortController();
				const result = await root.run(
					(scope) =>
						new CopyAttachments(root, gate, {
							rename: commitRenameFault(fault, () => {
								abort.abort(new Error("After commit"));
							}),
						}).attach(input, scope),
					abort.signal,
				);
				const record = await copyRecord(root, input);
				expect({ state: record.state, result: record.result, consumed: gate.consumed }).toStrictEqual({
					state: "committed",
					result,
					consumed: [{ origin: input.origin, result }],
				});
			});
		},
	);

	it("returns actual committed facts through store close and a failing notification", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = copyInput(source.first.version.ref);
			let closing = Promise.resolve();
			const result = await root.run((scope) =>
				new CopyAttachments(
					root,
					{
						validate: () => true,
						consume: () => {
							throw poisonedNativeError();
						},
					},
					{
						rename: (from, to) => {
							nodeAtomicMetadataIo.rename(from, to);
							closing = root.close();
						},
					},
				).attach(input, scope),
			);
			await closing;
			const reopened = await StoreRoot.open(root.path);
			try {
				const record = await copyRecord(reopened, input);
				expect({ state: record.state, result: record.result }).toStrictEqual({ state: "committed", result });
			} finally {
				await reopened.close();
			}
		});
	});

	it("recovers a matching committed operation even when the initial namespace lock cannot be acquired", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = copyInput(source.first.version.ref);
			const gate = copyGate();
			const result = await root.run((scope) => new CopyAttachments(root, gate).attach(input, scope));
			const failure = poisonedNativeError();
			const reopened = await StoreRoot.open(root.path, { locks: rejectNamespaceLocks(root, failure) });
			try {
				gate.active = false;
				await expect(
					reopened.run((scope) =>
						new CopyAttachments(reopened, gate).attach(
							{ ...input, origin: { ...input.origin, anchorEntryId: "new-branch" } },
							scope,
						),
					),
				).resolves.toStrictEqual(result);
				const conflict = await reopened
					.run((scope) => new CopyAttachments(reopened, gate).attach({ ...input, workspaceId: "other" }, scope))
					.then(undefined, (error: unknown) => operationConflictFacts(error, failure));
				expect(conflict).toStrictEqual({ kind: "operation", exactCause: true });
			} finally {
				await reopened.close();
			}
		});
	});

	it("preserves native error identity with a hostile prototype during original-origin validation", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = copyInput(source.first.version.ref);
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, copyGate(), { recordIo: interruptedReservation() }).attach(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const record = await copyRecord(root, input);
			const failure = poisonedNativeError();
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, {
						validate: () => {
							throw failure;
						},
						consume: () => {},
					}).attach(input, scope),
				),
			).rejects.toBe(failure);
			await expect(copyRecord(root, input)).resolves.toStrictEqual(record);
		});
	});

	it("does not consume a reserved operation using a changed caller origin", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = copyInput(source.first.version.ref);
			const gate = copyGate();
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, gate, { recordIo: interruptedReservation() }).attach(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			gate.anchor = "other";
			await expect(
				root.run((scope) =>
					new CopyAttachments(root, gate).attach(
						{ ...input, origin: { ...input.origin, anchorEntryId: "other" } },
						scope,
					),
				),
			).rejects.toStrictEqual(new CopyAttachmentConflictError("origin"));
			const owned = ownCopyAttachment(input, root.identity.storageId);
			const record = await copyRecord(root, input);
			expect({ origin: record.origin, scope: record.operation, consumed: gate.consumed }).toStrictEqual({
				origin: input.origin,
				scope: owned.operation,
				consumed: [],
			});
		});
	});
});
