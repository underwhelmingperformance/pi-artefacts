import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { bindingCreateOwner, ownBindingCreate } from "../../src/domain/binding-create.ts";
import { DraftConflictError } from "../../src/domain/draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import {
	createInput,
	createRecord,
	commitStage,
	commitRenameFault,
	corruptingCommitIo,
	CreateProtocol,
	interruptedReservation,
	draftTree,
} from "./binding-create-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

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

describe("binding create recovery", () => {
	it("reuses IDs after a reservation rename reports failure, before exposing or materialising a draft", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const gate = new CreateProtocol();
			await expect(
				root.run((scope) =>
					new BindingCreates(root, gate, { recordIo: interruptedReservation() }).create(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const reserved = await createRecord(root, input);
			expect({
				state: reserved.state,
				consumed: gate.consumed,
				drafts: await readdir(root.paths.drafts),
			}).toStrictEqual({ state: "reserved", consumed: [], drafts: [] });
			const reopened = await StoreRoot.open(root.path);
			try {
				await expect(
					reopened.run((scope) => new BindingCreates(reopened, gate).create(input, scope)),
				).resolves.toStrictEqual(reserved.result);
			} finally {
				await reopened.close();
			}
		});
	});

	it.each(["ancestry", "lifetime", "cancelled"] as const)(
		"rechecks %s after staging and resumes only the original complete draft",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const gate = new CreateProtocol();
				const abort = new AbortController();
				const staged = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const recordIo = commitStage(staged.resolve, release.promise);
				const pending = root.run(
					(scope) => new BindingCreates(root, gate, { recordIo }).create(input, scope),
					abort.signal,
				);
				void Promise.allSettled([pending]);
				await staged.promise;
				const reserved = await createRecord(root, input);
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
				expect({ record: await createRecord(root, input), consumed: gate.consumed }).toStrictEqual({
					record: reserved,
					consumed: [],
				});
				gate.active = true;
				gate.anchor = "anchor";
				const reopened = await StoreRoot.open(root.path);
				try {
					await expect(
						reopened.run((scope) => new BindingCreates(reopened, gate).create(input, scope)),
					).resolves.toStrictEqual(reserved.result);
				} finally {
					await reopened.close();
				}
				await expect(readFile(join(reserved.result.binding.draft.directory, "index.html"), "utf8")).resolves.toBe("");
			});
		},
	);

	it.each(["throw", "cancel", "cancel-and-throw"] as const)(
		"recovers actual binding installation followed by %s",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const gate = new CreateProtocol();
				const abort = new AbortController();
				const rename = commitRenameFault(fault, () => {
					abort.abort(new Error("After commit"));
				});
				const result = await root.run(
					(scope) => new BindingCreates(root, gate, { rename }).create(input, scope),
					abort.signal,
				);
				const committed = await createRecord(root, input);
				expect({ state: committed.state, result: committed.result, consumed: gate.consumed }).toStrictEqual({
					state: "committed",
					result,
					consumed: [{ origin: input.origin, result }],
				});
				gate.active = false;
				await expect(root.run((scope) => new BindingCreates(root, gate).create(input, scope))).resolves.toStrictEqual(
					result,
				);
			});
		},
	);

	it("keeps original typed primary-first causes when the installed record cannot be decoded", async () => {
		await withReferenceStore(async (root) => {
			const primary = new Error("Corrupt commit rename reported failure");
			const input = createInput();
			const recordIo = corruptingCommitIo();
			const rename = (source: string, destination: string) => {
				nodeAtomicMetadataIo.rename(source, destination);
				throw primary;
			};
			const error = await aggregateFailure(
				root.run((scope) => new BindingCreates(root, new CreateProtocol(), { recordIo, rename }).create(input, scope)),
			);
			const errors: readonly unknown[] = error.errors;
			const owned = ownBindingCreate(input, root.identity.storageId);
			const commitError = new AtomicFileError("io", root.operationPaths(owned.operation).record, { cause: primary });
			const cause: unknown = error.cause;
			expect({ cause, errors }).toStrictEqual({
				cause: commitError,
				errors: [commitError, expect.any(StorageRecordError)],
			});
		});
	});

	it.each(["empty", "payload", "missing-entry"] as const)(
		"preserves and rejects an unknown %s draft partial",
		async (partial) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const gate = new CreateProtocol();
				await expect(
					root.run((scope) =>
						new BindingCreates(root, gate, { recordIo: interruptedReservation() }).create(input, scope),
					),
				).rejects.toBeInstanceOf(AtomicFileError);
				const record = await createRecord(root, input);
				const generation = join(root.paths.drafts, record.result.binding.draft.id);
				const setups = {
					empty: () => mkdir(generation, { mode: 0o700 }),
					payload: async () => {
						await mkdir(join(generation, "files"), { recursive: true, mode: 0o700 });
						await writeFile(join(generation, "files", "unknown.txt"), "preserve");
					},
					"missing-entry": async () => {
						await root.run((scope) =>
							new Drafts(root).create(
								{ id: record.result.binding.draft.id, owner: bindingCreateOwner(record), format: "html" },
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
				await expect(root.run((scope) => new BindingCreates(root, gate).create(input, scope))).rejects.toBeInstanceOf(
					errors[partial],
				);
				expect({
					names: await draftTree(generation),
					record: await createRecord(root, input),
					consumed: gate.consumed,
				}).toStrictEqual({ names: before, record, consumed: [] });
			});
		},
	);

	it("rejects a committed record whose draft path escapes the canonical store", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const gate = new CreateProtocol();
			await root.run((scope) => new BindingCreates(root, gate).create(input, scope));
			const record = await createRecord(root, input);
			const changed = {
				...record,
				result: {
					...record.result,
					binding: {
						...record.result.binding,
						draft: { ...record.result.binding.draft, directory: "/not-this-store/files" },
					},
				},
			};
			const path = root.operationPaths(record.operation).record;
			await writeFile(path, JSON.stringify(changed));
			await expect(root.run((scope) => new BindingCreates(root, gate).create(input, scope))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			await expect(readFile(path, "utf8")).resolves.toBe(JSON.stringify(changed));
		});
	});

	it("does not adopt a complete reserved draft with a different owner", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const gate = new CreateProtocol();
			await expect(
				root.run((scope) =>
					new BindingCreates(root, gate, { recordIo: interruptedReservation() }).create(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const record = await createRecord(root, input);
			await root.run((scope) =>
				new Drafts(root).create(
					{
						id: record.result.binding.draft.id,
						owner: { ...bindingCreateOwner(record), workspaceId: "other" },
						format: "html",
					},
					scope,
				),
			);
			await expect(root.run((scope) => new BindingCreates(root, gate).create(input, scope))).rejects.toStrictEqual(
				new DraftConflictError(record.result.binding.draft.id),
			);
			expect({ record: await createRecord(root, input), consumed: gate.consumed }).toStrictEqual({
				record,
				consumed: [],
			});
		});
	});

	it("does not adopt a complete reserved draft with unsupported persisted format metadata", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const gate = new CreateProtocol();
			await expect(
				root.run((scope) =>
					new BindingCreates(root, gate, { recordIo: interruptedReservation() }).create(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const record = await createRecord(root, input);
			const owner = bindingCreateOwner(record);
			await root.run((scope) =>
				new Drafts(root).create({ id: record.result.binding.draft.id, owner, format: "html" }, scope),
			);
			const path = join(root.paths.drafts, record.result.binding.draft.id, "metadata.json");
			const metadata = JSON.stringify({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				id: record.result.binding.draft.id,
				owner,
				format: "markdown",
			});
			await writeFile(path, metadata);
			await expect(root.run((scope) => new BindingCreates(root, gate).create(input, scope))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			expect({
				record: await createRecord(root, input),
				consumed: gate.consumed,
				metadata: await readFile(path, "utf8"),
			}).toStrictEqual({ record, consumed: [], metadata });
		});
	});
});
