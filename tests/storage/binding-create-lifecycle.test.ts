import { mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { ownBindingCreate } from "../../src/domain/binding-create.ts";
import { DraftConflictError } from "../../src/domain/draft.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { ForeignRuntimeAdmissionError, LeaseClosedError, LockCancelledError } from "../../src/storage/errors.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import {
	blockedDraftClose,
	closingCreateLocks,
	commitStage,
	createInput,
	createRecord,
	CreateProtocol,
} from "./binding-create-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

describe("binding create lifetime and lock admission", () => {
	it("owns caller fields synchronously before storage admission", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const original = structuredClone(input);
			const gate = new CreateProtocol();
			const result = await root.run((scope) => {
				const pending = new BindingCreates(root, gate).create(input, scope);
				Reflect.set(input.request, "title", "mutated");
				Reflect.set(input.request, "feedback", "consumer");
				Reflect.set(input.origin, "anchorEntryId", "mutated");
				Reflect.set(input, "workspaceId", "mutated");
				return pending;
			});
			const record = await createRecord(root, original);
			expect({ origin: record.origin, result, requestDigest: record.requestDigest }).toStrictEqual({
				origin: original.origin,
				result: {
					binding: { ...result.binding, feedback: { kind: "pi", sessionId: "session", bindingId: result.binding.id } },
					initialArtefact: {
						format: "html",
						title: "Title",
						description: "Description",
						workspaceId: "workspace",
						sessionId: "session",
					},
				},
				requestDigest: ownBindingCreate(original, root.identity.storageId).requestDigest,
			});
		});
	});

	it("persists its reservation before waiting for the per-ID lock", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const { operation } = ownBindingCreate(input, root.identity.storageId);
			const lock = await root.locks.acquire(root.operationPaths(operation).lock);
			const reserved = Promise.withResolvers<void>();
			const recordIo = {
				...nodeAtomicFileIo,
				rename: async (source: string, destination: string) => {
					await nodeAtomicFileIo.rename(source, destination);
					reserved.resolve();
				},
			};
			const pending = root.run((scope) =>
				new BindingCreates(root, new CreateProtocol(), { recordIo }).create(input, scope),
			);
			void Promise.allSettled([pending]);
			try {
				await reserved.promise;
				const record = await createRecord(root, input);
				expect({ state: record.state, drafts: await readdir(root.paths.drafts) }).toStrictEqual({
					state: "reserved",
					drafts: [],
				});
				await lock.close();
				await expect(pending).resolves.toStrictEqual(record.result);
			} finally {
				await lock.close();
				await Promise.allSettled([pending]);
			}
		});
	});

	it("drains detached commit work before releasing a closing root", async () => {
		await withReferenceStore(async (root) => {
			const staged = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const input = createInput();
			const gate = new CreateProtocol();
			const creates = new BindingCreates(root, gate, { recordIo: commitStage(staged.resolve, release.promise) });
			const pending = root.run((scope) => {
				void creates.create(input, scope);
				return Promise.resolve("callback returned");
			});
			void Promise.allSettled([pending]);
			await staged.promise;
			let closed = false;
			const closing = root.close().finally(() => {
				closed = true;
			});
			await expect(root.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
			expect({ closed, consumed: gate.consumed }).toStrictEqual({ closed: false, consumed: [] });
			release.resolve();
			await expect(pending).resolves.toBe("callback returned");
			await closing;
			const record = await createRecord(root, input);
			expect({ state: record.state, consumed: gate.consumed }).toStrictEqual({
				state: "committed",
				consumed: [{ origin: input.origin, result: record.result }],
			});
		});
	});

	it.each(["cancel", "close-failure"] as const)(
		"drains draft I/O on %s and retries the same allocation after reopening",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const input = createInput();
				const gate = new CreateProtocol();
				const abort = new AbortController();
				const failure = new Error("Draft close failed");
				let materialisationPath = "";
				const materialising = (file: string) => {
					materialisationPath = dirname(dirname(file));
					entered.resolve();
				};
				const options = {
					cancel: {
						io: blockedDraftClose(materialising, release.promise),
						action: () => {
							abort.abort(new Error("During draft I/O"));
						},
					},
					"close-failure": { io: blockedDraftClose(materialising, release.promise, failure), action: () => {} },
				};
				const creates = new BindingCreates(root, gate, { drafts: { destinationIo: options[fault].io } });
				const pending = root.run((scope) => creates.create(input, scope), abort.signal);
				void Promise.allSettled([pending]);
				await entered.promise;
				const record = await createRecord(root, input);
				options[fault].action();
				let closed = false;
				const closing = root.close().finally(() => {
					closed = true;
				});
				await expect(root.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
				expect({
					closed,
					operation: await root.locks.probe(root.operationPaths(record.operation).lock),
					draft: await root.locks.probe(join(root.paths.locks, `draft-${record.result.binding.draft.id}.lock`)),
					binding: await root.locks.probe(join(root.paths.locks, `binding-${record.result.binding.id}.lock`)),
					consumed: gate.consumed,
					drafts: await readdir(root.paths.drafts),
				}).toStrictEqual({
					closed: false,
					operation: "held",
					draft: "held",
					binding: "free",
					consumed: [],
					drafts: [],
				});
				release.resolve();
				const errors = {
					cancel: new LockCancelledError(materialisationPath),
					"close-failure": failure,
				};
				await expect(pending).rejects.toStrictEqual(errors[fault]);
				await closing;
				const current = await createRecord(root, input);
				const reopened = await StoreRoot.open(root.path);
				try {
					const replay = await reopened.run((scope) => new BindingCreates(reopened, gate).create(input, scope));
					expect({
						reserved: current,
						replay,
						record: await createRecord(reopened, input),
						consumed: gate.consumed,
					}).toStrictEqual({
						reserved: record,
						replay: record.result,
						record: { ...record, state: "committed" },
						consumed: [{ origin: input.origin, result: record.result }],
					});
				} finally {
					await reopened.close();
				}
			});
		},
	);

	it("preserves an unknown empty destination that appears while the reserved draft is staged", async () => {
		await withReferenceStore(async (root) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const input = createInput();
			const gate = new CreateProtocol();
			const destinationIo = blockedDraftClose(() => {
				entered.resolve();
			}, release.promise);
			const pending = root.run((scope) =>
				new BindingCreates(root, gate, { drafts: { destinationIo } }).create(input, scope),
			);
			void Promise.allSettled([pending]);
			await entered.promise;
			const record = await createRecord(root, input);
			const path = join(root.paths.drafts, record.result.binding.draft.id);
			await mkdir(path, { mode: 0o700 });
			release.resolve();
			await expect(pending).rejects.toStrictEqual(new DraftConflictError(record.result.binding.draft.id));
			expect({
				entries: await readdir(path),
				record: await createRecord(root, input),
				consumed: gate.consumed,
			}).toStrictEqual({ entries: [], record, consumed: [] });
		});
	});

	it.each([
		["binding", "close"],
		["operation", "close"],
		["namespace", "close"],
		["binding", "post-check"],
		["operation", "post-check"],
		["namespace", "post-check"],
	])("returns the installed binding through %s lock %s failure", async (target, phase) => {
		await withReferenceStore(async (root) => {
			let committed = false;
			const admitted = await StoreRoot.open(root.path, {
				locks: closingCreateLocks(root, target, phase, () => committed),
			});
			try {
				const input = createInput();
				const gate = new CreateProtocol();
				const creates = new BindingCreates(admitted, gate, {
					rename: (source, destination) => {
						nodeAtomicMetadataIo.rename(source, destination);
						committed = true;
					},
				});
				const result = await admitted.run((scope) => creates.create(input, scope));
				expect({ record: await createRecord(admitted, input), consumed: gate.consumed }).toStrictEqual({
					record: { ...(await createRecord(admitted, input)), state: "committed", result },
					consumed: [{ origin: input.origin, result }],
				});
			} finally {
				await admitted.close();
			}
		});
	});

	it("rejects an authentic admission belonging to another root", async () => {
		await withReferenceStore(async (root) => {
			const other = await StoreRoot.open(root.path);
			try {
				const creates = new BindingCreates(root, new CreateProtocol());
				await expect(other.run((scope) => creates.create(createInput(), scope))).rejects.toBeInstanceOf(
					ForeignRuntimeAdmissionError,
				);
			} finally {
				await other.close();
			}
		});
	});
});
