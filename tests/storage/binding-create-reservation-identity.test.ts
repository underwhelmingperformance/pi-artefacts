import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { bindingCreateOwner, decodeBindingCreateRecord, ownBindingCreate } from "../../src/domain/binding-create.ts";
import type { BindingCreateRecord } from "../../src/domain/binding-create.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { replaceAtomicText } from "../../src/storage/atomic-file.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createInput, createRecord, CreateProtocol, draftTree } from "./binding-create-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

type Handoff = "operation" | "draft" | "namespace" | "binding" | "recovery";
type Substitution =
	| "feedback"
	| "artefact"
	| "binding"
	| "generation"
	| "draft"
	| "origin"
	| "workspace"
	| "committed-allocation"
	| "progress";

async function pausedHandoff(root: StoreRoot, input: ReturnType<typeof createInput>, handoff: Handoff) {
	const { operation } = ownBindingCreate(input, root.identity.storageId);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let namespaces = 0;
	const admitted = await StoreRoot.open(root.path, {
		locks: {
			probe: (path) => root.locks.probe(path),
			acquire: async (path, options) => {
				if (path === join(root.paths.locks, "operations.lock")) {
					namespaces += 1;
				}
				const targets = {
					operation: path === root.operationPaths(operation).lock,
					draft: path.startsWith(join(root.paths.locks, "draft-")),
					recovery: path === root.operationPaths(operation).lock,
					namespace: path === join(root.paths.locks, "operations.lock") && namespaces === 2,
					binding: path.startsWith(join(root.paths.locks, "binding-")),
				};
				if (targets[handoff]) {
					entered.resolve();
					await release.promise;
					if (handoff === "recovery") {
						throw new Error("Operation acquisition failed after observing reservation");
					}
				}
				return root.locks.acquire(path, options);
			},
		},
	});
	return { admitted, entered: entered.promise, release: release.resolve };
}

function substitute(root: StoreRoot, original: BindingCreateRecord, change: Substitution): BindingCreateRecord {
	const { binding } = original.result;
	const id = draftIdentifier("binding", `binding_${randomUUID()}`);
	const draftId = draftIdentifier("draft", `draft_${randomUUID()}`);
	const allocation = {
		...binding,
		id,
		generation: draftIdentifier("generation", `generation_${randomUUID()}`),
		draft: { ...binding.draft, id: draftId, directory: join(root.paths.drafts, draftId, "files") },
		feedback: { ...binding.feedback, bindingId: id },
	};
	const feedback = ownBindingCreate(
		{
			operationId: original.operation.operationId,
			origin: original.origin,
			workspaceId: original.result.initialArtefact.workspaceId,
			request: {
				format: original.result.initialArtefact.format,
				title: original.result.initialArtefact.title,
				description: original.result.initialArtefact.description,
				feedback: "consumer",
			},
		},
		root.identity.storageId,
	);
	const choices = {
		feedback: {
			...original,
			requestDigest: feedback.requestDigest,
			result: {
				...original.result,
				binding: {
					...binding,
					feedback: {
						kind: "consumer",
						sessionId: original.origin.sessionId,
						consumerId: original.origin.consumerId,
						bindingId: binding.id,
					},
				},
			},
		},
		artefact: {
			...original,
			result: {
				...original.result,
				binding: { ...binding, artefactId: draftIdentifier("artefact", `artefact_${randomUUID()}`) },
			},
		},
		binding: {
			...original,
			result: { ...original.result, binding: { ...binding, id, feedback: { ...binding.feedback, bindingId: id } } },
		},
		generation: {
			...original,
			result: { ...original.result, binding: { ...binding, generation: allocation.generation } },
		},
		draft: { ...original, result: { ...original.result, binding: { ...binding, draft: allocation.draft } } },
		origin: { ...original, origin: { ...original.origin, anchorEntryId: "substituted-origin" } },
		workspace: {
			...original,
			result: {
				...original.result,
				initialArtefact: { ...original.result.initialArtefact, workspaceId: "other-workspace" },
			},
		},
		"committed-allocation": { ...original, state: "committed", result: { ...original.result, binding: allocation } },
		progress: { ...original, state: "committed" },
	};
	return decodeBindingCreateRecord(choices[change], original.operation);
}

async function replaceRecord(root: StoreRoot, record: BindingCreateRecord): Promise<void> {
	await replaceAtomicText(
		root.paths.operations,
		basename(root.operationPaths(record.operation).record),
		JSON.stringify(record),
	);
}

const handoffs = ["operation", "namespace", "binding", "recovery"] as const;
const changes = [
	"feedback",
	"artefact",
	"binding",
	"generation",
	"draft",
	"origin",
	"workspace",
	"committed-allocation",
	"progress",
] as const;
const cases = handoffs.flatMap((handoff) => changes.map((change) => ({ handoff, change })));

async function prepareProgress(root: StoreRoot, original: BindingCreateRecord, change: Substitution): Promise<boolean> {
	if (change !== "progress") {
		return true;
	}
	await root.run((scope) =>
		new Drafts(root).createReserved(
			{
				id: original.result.binding.draft.id,
				owner: bindingCreateOwner(original),
				format: original.result.initialArtefact.format,
			},
			scope,
		),
	);
	await writeFile(join(original.result.binding.draft.directory, "index.html"), "committed dirty draft");
	return false;
}

async function outcome(pending: Promise<unknown>) {
	try {
		return { status: "fulfilled", result: await pending };
	} catch (error) {
		return { status: "rejected", error };
	}
}

function expectedOutcome(change: Substitution, original: BindingCreateRecord) {
	const error: unknown = expect.any(AggregateError);
	return change === "progress" ? { status: "fulfilled", result: original.result } : { status: "rejected", error };
}

async function contendingCreate(root: StoreRoot, input: ReturnType<typeof createInput>) {
	const { operation } = ownBindingCreate(input, root.identity.storageId);
	const entered = Promise.withResolvers<void>();
	let writes = 0;
	let acquisitions = 0;
	const admitted = await StoreRoot.open(root.path, {
		locks: {
			probe: (path) => root.locks.probe(path),
			acquire: (path, options) => {
				if (path === root.operationPaths(operation).lock) {
					acquisitions += 1;
					entered.resolve();
				}
				return root.locks.acquire(path, options);
			},
		},
	});
	return {
		admitted,
		entered: entered.promise,
		writes: () => writes,
		acquisitions: () => acquisitions,
		recordIo: {
			...nodeAtomicFileIo,
			rename: async (from: string, to: string) => {
				writes += 1;
				await nodeAtomicFileIo.rename(from, to);
			},
		},
	};
}

describe("binding create reservation identity", () => {
	it("keeps the canonical operation locked against cooperating writers throughout the nested draft-lock wait", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const barrier = await pausedHandoff(root, input, "draft");
			const first = barrier.admitted.run((scope) =>
				new BindingCreates(barrier.admitted, new CreateProtocol()).create(input, scope),
			);
			void Promise.allSettled([first]);
			try {
				await barrier.entered;
				const original = await createRecord(root, input);
				const contender = await contendingCreate(root, input);
				let completed = false;
				const second = contender.admitted.run((scope) =>
					new BindingCreates(contender.admitted, new CreateProtocol(), { recordIo: contender.recordIo }).create(
						input,
						scope,
					),
				);
				void second
					.finally(() => {
						completed = true;
					})
					.catch(() => {});
				try {
					await contender.entered;
					expect({
						record: await createRecord(root, input),
						drafts: await draftTree(root.paths.drafts),
						operation: await root.locks.probe(root.operationPaths(original.operation).lock),
						completed,
						writes: contender.writes(),
					}).toStrictEqual({ record: original, drafts: [], operation: "held", completed: false, writes: 0 });
					barrier.release();
					await expect(Promise.all([first, second])).resolves.toStrictEqual([original.result, original.result]);
					expect({ record: await createRecord(root, input), writes: contender.writes() }).toStrictEqual({
						record: { ...original, state: "committed" },
						writes: 0,
					});
				} finally {
					barrier.release();
					await Promise.allSettled([first, second]);
					await contender.admitted.close();
				}
			} finally {
				barrier.release();
				await Promise.allSettled([first]);
				await barrier.admitted.close();
			}
		});
	});

	it.each(cases)("preserves $change across the $handoff handoff", async ({ handoff, change }) => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const gate = new CreateProtocol();
			const barrier = await pausedHandoff(root, input, handoff);
			const pending = barrier.admitted.run((scope) => new BindingCreates(barrier.admitted, gate).create(input, scope));
			void Promise.allSettled([pending]);
			try {
				await barrier.entered;
				const original = await createRecord(root, input);
				gate.active = await prepareProgress(root, original, change);
				const replacement = substitute(root, original, change);
				await replaceRecord(root, replacement);
				const protectedDrafts = await draftTree(root.paths.drafts);
				const path = root.operationPaths(original.operation).record;
				const text = await readFile(path, "utf8");
				barrier.release();
				await expect(outcome(pending)).resolves.toStrictEqual(expectedOutcome(change, original));
				expect({
					record: await createRecord(root, input),
					text: await readFile(path, "utf8"),
					drafts: await draftTree(root.paths.drafts),
					consumed: gate.consumed,
				}).toStrictEqual({ record: replacement, text, drafts: protectedDrafts, consumed: [] });
			} finally {
				barrier.release();
				await Promise.allSettled([pending]);
				await barrier.admitted.close();
			}
		});
	});

	it("returns the first checked committed replay without another operation handoff or draft write", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(input, scope));
			const committed = await createRecord(root, input);
			await writeFile(join(committed.result.binding.draft.directory, "index.html"), "dirty committed replay");
			const drafts = await draftTree(root.paths.drafts);
			const gate = new CreateProtocol();
			gate.active = false;
			const replay = await contendingCreate(root, input);
			try {
				await expect(
					replay.admitted.run((scope) =>
						new BindingCreates(replay.admitted, gate, { recordIo: replay.recordIo }).create(input, scope),
					),
				).resolves.toStrictEqual(committed.result);
				expect({
					record: await createRecord(root, input),
					drafts: await draftTree(root.paths.drafts),
					consumed: gate.consumed,
					acquisitions: replay.acquisitions(),
					writes: replay.writes(),
				}).toStrictEqual({ record: committed, drafts, consumed: [], acquisitions: 0, writes: 0 });
			} finally {
				await replay.admitted.close();
			}
		});
	});
});
