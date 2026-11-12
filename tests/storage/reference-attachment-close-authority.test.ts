/// <reference lib="es2024.promise" />

import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ReferenceAttachmentConflictError } from "../../src/domain/reference-attachment.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { commitStage } from "./binding-create-fixtures.ts";
import { attachmentInput, attachmentRecord, AttachmentProtocol } from "./reference-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

type CloseReport = "local-origin" | "atomic-wrapper" | "successful-close";

async function referenceCloseAuthority(report: CloseReport): Promise<void> {
	await withReferenceStore(async (root) => {
		const source = await seedReferenceVersion(root);
		const input = attachmentInput(source.version.ref);
		const gate = new AttachmentProtocol();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const observed: { callback?: Error; local?: Error; close?: Error } = {};
		const refreshed: unknown[] = [];
		let injected = false;
		const recordIo = commitStage(entered.resolve, release.promise);
		const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS, recordIo);
		const write = namespace.write.bind(namespace);
		const spy = vi.spyOn(PublicationNamespace.prototype, "write").mockImplementation(async (...args) => {
			try {
				await write(...args);
			} catch (error) {
				const failure = errorCause(error);
				if (
					failure instanceof AtomicFileError &&
					failure.cause instanceof ReferenceAttachmentConflictError &&
					failure.cause.kind === "origin"
				) {
					observed.callback = failure;
					observed.local = failure.cause;
				}
				throw failure;
			}
		});
		const admitted = await StoreRoot.open(root.path, {
			locks: {
				probe: (path) => root.locks.probe(path),
				acquire: async (path, options) => {
					const lock = await root.locks.acquire(path, options);
					return {
						...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
						run: (use, signal) => lock.run(use, signal),
						close: async () => {
							await lock.close();
							if (
								!path.startsWith(join(root.paths.locks, "binding-")) ||
								injected ||
								report === "successful-close" ||
								!observed.callback ||
								!observed.local
							) {
								return;
							}
							injected = true;
							observed.close = report === "local-origin" ? observed.local : observed.callback;
							throw observed.close;
						},
					};
				},
			},
		});
		const fences = async () => {
			const record = await attachmentRecord(root, input);
			return {
				operation: await root.locks.probe(root.operationPaths(record.operation).lock),
				namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
				binding: await root.locks.probe(join(root.paths.locks, `binding-${record.result.binding.id}.lock`)),
				draft: await root.locks.probe(join(root.paths.locks, `draft-${record.result.binding.draft.id}.lock`)),
			};
		};
		const attachments = new ReferenceAttachments(
			admitted,
			{
				validate: (origin) => gate.validate(origin),
				consume: (origin, result) => {
					gate.consume(origin, result);
				},
				refresh: async (origin) => {
					refreshed.push({ origin, ...(await fences()) });
					gate.active = true;
					return true;
				},
			},
			{ recordIo },
		);
		const attaching = Promise.allSettled([admitted.run((scope) => attachments.attachRecord(input, scope))]);
		try {
			const phase = await Promise.race([
				entered.promise.then(() => ({ stage: "staged" })),
				attaching.then((outcome) => ({ stage: "settled", outcome })),
			]);
			expect(phase).toStrictEqual({ stage: "staged" });
			const reserved = await attachmentRecord(root, input);
			gate.active = false;
			release.resolve();
			const [outcome] = await attaching;
			const successful = report === "successful-close";
			expect({
				callbackCaptured: observed.callback instanceof AtomicFileError,
				localCaptured: observed.local instanceof ReferenceAttachmentConflictError,
				localIdentity: observed.callback?.cause === observed.local,
				closeIdentity: observed.close === (report === "local-origin" ? observed.local : observed.callback),
				injected,
			}).toStrictEqual({
				callbackCaptured: true,
				localCaptured: true,
				localIdentity: true,
				closeIdentity: !successful,
				injected: !successful,
			});
			expect(outcome?.status === "rejected" ? outcome.reason : undefined).toBe(observed.close);
			const free = { operation: "free", namespace: "free", binding: "free", draft: "free" };
			expect({
				outcome,
				refreshed,
				record: await attachmentRecord(root, input),
				consumed: gate.consumed,
				fences: await fences(),
			}).toStrictEqual({
				outcome: successful
					? { status: "fulfilled", value: { ...reserved, state: "committed" } }
					: { status: "rejected", reason: observed.close },
				refreshed: successful ? [{ origin: reserved.origin, ...free }] : [],
				record: successful ? { ...reserved, state: "committed" } : reserved,
				consumed: successful ? [{ origin: reserved.origin, result: reserved.result }] : [],
				fences: free,
			});
		} finally {
			release.resolve();
			await attaching;
			spy.mockRestore();
			await admitted.close();
		}
	});
}

describe("reference attachment provider close authority", () => {
	it.each<CloseReport>(["local-origin", "atomic-wrapper", "successful-close"])(
		"only refreshes after successful provider close settlement: %s",
		async (report) => {
			await expect(referenceCloseAuthority(report)).resolves.toBeUndefined();
		},
	);
});
