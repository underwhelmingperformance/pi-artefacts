/// <reference lib="es2024.promise" />

import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { blockedDraftClose } from "./binding-create-fixtures.ts";
import { copyGate, copyInput, copyRecord } from "./copy-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

async function failedCloseRetry() {
	await withReferenceStore(async (root) => {
		const source = await seedReferenceVersion(root);
		const input = copyInput(source.version.ref);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const observed: { failure?: Error } = {};
		let refreshes = 0;
		const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
		const method = namespace.write.bind(namespace);
		const spy = vi.spyOn(PublicationNamespace.prototype, "write").mockImplementation(async (...args) => {
			try {
				await method(...args);
			} catch (error) {
				observed.failure = errorCause(error);
				throw observed.failure;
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
							if (observed.failure !== undefined && path.includes("/binding-")) {
								throw observed.failure;
							}
						},
					};
				},
			},
		});
		const gate = copyGate();
		const attaching = Promise.allSettled([
			admitted.run((scope) =>
				new CopyAttachments(
					admitted,
					{
						validate: (origin) => gate.validate(origin),
						consume: () => {},
						refresh: () => {
							refreshes += 1;
							gate.active = true;
							return Promise.resolve(true);
						},
					},
					{
						drafts: {
							destinationIo: blockedDraftClose(() => {
								entered.resolve();
							}, release.promise),
						},
					},
				).attach(input, scope),
			),
		]);
		try {
			await entered.promise;
			gate.active = false;
			release.resolve();
			const [outcome] = await attaching;
			const record = await copyRecord(root, input);
			expect({ outcome, refreshes, state: record.state }).toStrictEqual({
				outcome: { status: "rejected", reason: observed.failure },
				refreshes: 0,
				state: "reserved",
			});
		} finally {
			release.resolve();
			await attaching;
			spy.mockRestore();
			await admitted.close();
		}
	});
}

describe("copy attachment deferred authority", () => {
	it("does not turn a failed close carrying the deferred origin into refresh authority", async () => {
		await expect(failedCloseRetry()).resolves.toBeUndefined();
	});

	it("refreshes compatible progress outside every mutation fence with the original reservation", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = copyInput(source.version.ref);
			const gate = copyGate();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const refreshed: unknown[] = [];
			const attachments = new CopyAttachments(
				root,
				{
					validate: (origin) => gate.validate(origin),
					consume: (origin, result) => {
						gate.consume(origin, result);
					},
					refresh: async (origin) => {
						const reserved = await copyRecord(root, input);
						refreshed.push({
							origin,
							operation: await root.locks.probe(root.operationPaths(reserved.operation).lock),
							namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
							binding: await root.locks.probe(join(root.paths.locks, `binding-${reserved.result.binding.id}.lock`)),
							draft: await root.locks.probe(join(root.paths.locks, `draft-${reserved.result.binding.draft.id}.lock`)),
						});
						gate.active = true;
						return true;
					},
				},
				{
					drafts: {
						destinationIo: blockedDraftClose(() => {
							entered.resolve();
						}, release.promise),
					},
				},
			);
			const attaching = Promise.allSettled([root.run((scope) => attachments.attach(input, scope))]);
			try {
				await entered.promise;
				const reserved = await copyRecord(root, input);
				gate.active = false;
				release.resolve();
				const [outcome] = await attaching;
				expect({ outcome, refreshed, record: await copyRecord(root, input) }).toStrictEqual({
					outcome: { status: "fulfilled", value: reserved.result },
					refreshed: [
						{ origin: reserved.origin, operation: "free", namespace: "free", binding: "free", draft: "free" },
					],
					record: { ...reserved, state: "committed" },
				});
			} finally {
				release.resolve();
				await attaching;
			}
		});
	});
});
