/// <reference lib="esnext.error" />

import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { draftIdentifier } from "../../src/domain/draft.ts";
import {
	decodeReferenceAttachmentRecord,
	ownReferenceAttachment,
	ReferenceAttachmentConflictError,
} from "../../src/domain/reference-attachment.ts";
import type {
	AttachmentOrigin,
	CommittedAttachment,
	ReferenceAttachmentRecord,
} from "../../src/domain/reference-attachment.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { replaceAtomicText } from "../../src/storage/atomic-file.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { draftTree } from "./binding-create-fixtures.ts";
import { attachmentInput, attachmentRecord, AttachmentProtocol } from "./reference-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

type Handoff = "operation" | "namespace" | "binding";
type Substitution =
	| "feedback"
	| "binding"
	| "generation"
	| "draft"
	| "committed-allocation"
	| "committed-original"
	| "regressed-original";
type Input = ReturnType<typeof attachmentInput>;

const handoffs = ["operation", "namespace", "binding"] as const;
const substitutions = [
	"feedback",
	"binding",
	"generation",
	"draft",
	"committed-allocation",
	"committed-original",
] as const;
const scenarios: readonly { readonly handoff: Handoff; readonly substitution: Substitution }[] = [
	...handoffs.flatMap((handoff) => substitutions.map((substitution) => ({ handoff, substitution }))),
	{ handoff: "operation", substitution: "regressed-original" },
];

function pausedHandoff(root: StoreRoot, input: Input, handoff: Handoff) {
	const { operation } = ownReferenceAttachment(input, root.identity.storageId);
	const operationLock = root.operationPaths(operation).lock;
	const namespaceLock = join(root.paths.locks, "operations.lock");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let reserved = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const pause =
				(handoff === "operation" && path === operationLock) ||
				(handoff === "namespace" && path === namespaceLock && reserved) ||
				(handoff === "binding" && path.startsWith(join(root.paths.locks, "binding-")));
			if (pause) {
				entered.resolve();
				await release.promise;
			}
			return root.locks.acquire(path, options);
		},
	};
	const recordIo = {
		...nodeAtomicFileIo,
		rename: async (from: string, to: string) => {
			await nodeAtomicFileIo.rename(from, to);
			reserved = true;
		},
	};
	return { entered: entered.promise, release: release.resolve, locks, recordIo };
}

function earlyRecoveryHandoff(root: StoreRoot, input: Input) {
	const { operation } = ownReferenceAttachment(input, root.identity.storageId);
	const namespaceLock = join(root.paths.locks, "operations.lock");
	const preservedLock = `${namespaceLock}.preserved`;
	const operationLock = root.operationPaths(operation).lock;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let replaced = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === operationLock) {
				entered.resolve();
				await release.promise;
			}
			const lock = await root.locks.acquire(path, options);
			if (path === namespaceLock && !replaced) {
				await rename(path, preservedLock);
				await writeFile(path, "", { flag: "wx", mode: 0o600 });
				replaced = true;
			}
			return lock;
		},
	};
	return {
		locks,
		entered: entered.promise,
		release: release.resolve,
		restore: async () => {
			if (replaced) {
				await unlink(namespaceLock);
				await rename(preservedLock, namespaceLock);
			}
		},
	};
}

function substitutedRecord(
	root: StoreRoot,
	input: Input,
	original: ReferenceAttachmentRecord,
	substitution: Substitution,
): ReferenceAttachmentRecord {
	const { binding } = original.result;
	const id = draftIdentifier("binding", `binding_${randomUUID()}`);
	const generation = draftIdentifier("generation", `generation_${randomUUID()}`);
	const draftId = draftIdentifier("draft", `draft_${randomUUID()}`);
	const draft = { ...binding.draft, id: draftId, directory: join(root.paths.drafts, draftId, "files") };
	const consumer = ownReferenceAttachment(
		{ ...input, request: { ...input.request, feedback: "consumer" } },
		root.identity.storageId,
	);
	const choices = {
		feedback: {
			...original,
			request: consumer.request,
			requestDigest: consumer.requestDigest,
			result: {
				binding: {
					...binding,
					feedback: {
						kind: "consumer",
						bindingId: binding.id,
						sessionId: original.origin.sessionId,
						consumerId: original.origin.consumerId,
					},
				},
			},
		},
		binding: { ...original, result: { binding: { ...binding, id, feedback: { ...binding.feedback, bindingId: id } } } },
		generation: { ...original, result: { binding: { ...binding, generation } } },
		draft: { ...original, result: { binding: { ...binding, draft } } },
		"committed-allocation": {
			...original,
			state: "committed",
			result: { binding: { ...binding, id, generation, draft, feedback: { ...binding.feedback, bindingId: id } } },
		},
		"committed-original": { ...original, state: "committed" },
		"regressed-original": { ...original, state: "reserved" },
	};
	return decodeReferenceAttachmentRecord(choices[substitution], original.operation);
}

async function prepareOriginal(root: StoreRoot, input: Input, substitution: Substitution): Promise<void> {
	if (substitution === "regressed-original") {
		const committed = await root.run((scope) =>
			new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope),
		);
		await writeFile(join(committed.binding.draft.directory, "index.html"), "committed edit");
	}
}

async function installSubstitution(
	root: StoreRoot,
	input: Input,
	handoff: Handoff,
	substitution: Substitution,
	original: ReferenceAttachmentRecord,
): Promise<ReferenceAttachmentRecord> {
	if (substitution === "committed-original") {
		if (handoff === "operation") {
			await root.run((scope) => new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope));
		}
		await writeFile(join(original.result.binding.draft.directory, "index.html"), "committed edit");
	}
	const replacement = substitutedRecord(root, input, original, substitution);
	await replaceAtomicText(
		root.paths.operations,
		basename(root.operationPaths(original.operation).record),
		JSON.stringify(replacement),
	);
	return replacement;
}

function rejectionKind(error: unknown): "operation" | "reservation" | "unexpected" {
	if (!Error.isError(error)) {
		return "unexpected";
	}
	try {
		if (error instanceof ReferenceAttachmentConflictError && error.kind === "operation") {
			return "operation";
		}
		if (error instanceof AggregateError && Error.isError(error.cause) && error.cause instanceof StorageRecordError) {
			return "reservation";
		}
	} catch {
		return "unexpected";
	}
	return "unexpected";
}

async function outcome(pending: Promise<CommittedAttachment>) {
	try {
		return { status: "fulfilled", result: await pending };
	} catch (error) {
		return { status: "rejected", kind: rejectionKind(error) };
	}
}

function expectedOutcome(substitution: Substitution, original: ReferenceAttachmentRecord) {
	const choices = {
		feedback: { status: "rejected", kind: "operation" },
		binding: { status: "rejected", kind: "reservation" },
		generation: { status: "rejected", kind: "reservation" },
		draft: { status: "rejected", kind: "reservation" },
		"committed-allocation": { status: "rejected", kind: "reservation" },
		"committed-original": { status: "fulfilled", result: original.result },
		"regressed-original": { status: "fulfilled", result: original.result },
	};
	return choices[substitution];
}

function expectedConsumption(substitution: Substitution, original: ReferenceAttachmentRecord) {
	if (substitution === "committed-original" || substitution === "regressed-original") {
		return [{ origin: original.origin, result: original.result }];
	}
	return [];
}

function expectedPhase(substitution: Substitution): "settled" | "waiting" {
	return substitution === "regressed-original" ? "settled" : "waiting";
}

describe("reference attachment reservation identity", () => {
	it("returns the recovered committed receipt without another operation handoff", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			await root.run((scope) => new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope));
			const original = await attachmentRecord(root, input);
			await writeFile(join(original.result.binding.draft.directory, "index.html"), "committed edit");
			const protectedDrafts = await draftTree(root.paths.drafts);
			const paused = earlyRecoveryHandoff(root, input);
			const admitted = await StoreRoot.open(root.path, { locks: paused.locks });
			const protocol = new AttachmentProtocol();
			const consumed: { readonly origin: AttachmentOrigin; readonly result: CommittedAttachment }[] = [];
			const pending = admitted.run((scope) =>
				new ReferenceAttachments(admitted, {
					validate: (origin) => protocol.validate(origin),
					consume: (origin, result) => {
						consumed.push({ origin, result });
					},
				}).attach(input, scope),
			);
			const settled = outcome(pending);
			try {
				const next = await Promise.race([paused.entered.then(() => "operation"), settled.then(() => "settled")]);
				const replacement = await installSubstitution(root, input, "operation", "committed-allocation", original);
				const path = root.operationPaths(original.operation).record;
				const protectedRecord = await readFile(path, "utf8");
				paused.release();
				const result = await settled;
				expect({
					next,
					result,
					consumed,
					record: await attachmentRecord(root, input),
					text: await readFile(path, "utf8"),
					drafts: await draftTree(root.paths.drafts),
				}).toStrictEqual({
					next: "settled",
					result: { status: "fulfilled", result: original.result },
					consumed: [{ origin: original.origin, result: original.result }],
					record: replacement,
					text: protectedRecord,
					drafts: protectedDrafts,
				});
			} finally {
				paused.release();
				await Promise.allSettled([pending]);
				await admitted.close();
				await paused.restore();
			}
		});
	});

	it.each(scenarios)(
		"preserves the original reservation across $handoff with $substitution",
		async ({ handoff, substitution }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				await prepareOriginal(root, input, substitution);
				const paused = pausedHandoff(root, input, handoff);
				const admitted = await StoreRoot.open(root.path, { locks: paused.locks });
				const gate = new AttachmentProtocol();
				const pending = admitted.run((scope) =>
					new ReferenceAttachments(admitted, gate, { recordIo: paused.recordIo }).attach(input, scope),
				);
				const settled = outcome(pending);
				try {
					const phase = await Promise.race([paused.entered.then(() => "waiting"), settled.then(() => "settled")]);
					expect(phase).toBe(expectedPhase(substitution));
					const original = await attachmentRecord(root, input);
					const replacement = await installSubstitution(root, input, handoff, substitution, original);
					const protectedDrafts = await draftTree(root.paths.drafts);
					const path = root.operationPaths(original.operation).record;
					const protectedRecord = await readFile(path, "utf8");
					paused.release();
					const result = await settled;
					expect({
						outcome: result,
						record: await attachmentRecord(root, input),
						text: await readFile(path, "utf8"),
						drafts: await draftTree(root.paths.drafts),
						consumed: gate.consumed,
					}).toStrictEqual({
						outcome: expectedOutcome(substitution, original),
						record: replacement,
						text: protectedRecord,
						drafts: protectedDrafts,
						consumed: expectedConsumption(substitution, original),
					});
				} finally {
					paused.release();
					await Promise.allSettled([pending]);
					await admitted.close();
				}
			});
		},
	);
});
