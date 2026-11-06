import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { EventEmitter } from "node:events";
import { readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { decodeReferenceSnapshot, DEFAULT_RETAINED_REFERENCE_LIMITS } from "../../src/domain/retained-reference.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { LibraryBundles, libraryBundleInfo } from "../../src/storage/library-bundles.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { SealedCaptures, sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { VersionEnvelopes } from "../../src/storage/version-envelopes.ts";
import { allocation } from "../domain/storage-model-fixtures.ts";
import { createTestProcess } from "../harness/process.ts";
import { pendingReference, referenceOperation, withReferenceStore } from "./retained-reference-fixtures.ts";
import { envelopeIo } from "./version-envelope-fixtures.ts";

interface Owner {
	readonly child: ChildProcess;
	readonly exited: Promise<{ readonly code: number | undefined; readonly signal: string | undefined }>;
	readonly message: () => Promise<unknown>;
	readonly stop: () => Promise<void>;
}

async function exitInfo(child: Readonly<EventEmitter>) {
	const values: readonly unknown[] = await once(child, "exit");
	const [code, signal] = values;
	if ((code !== null && typeof code !== "number") || (signal !== null && typeof signal !== "string")) {
		throw new Error("Invalid child exit result");
	}
	return { code: code ?? undefined, signal: signal ?? undefined };
}

function startOwner(root: StoreRoot, request: unknown, action = "retain"): Owner {
	const child = createTestProcess(() =>
		fork(new URL("retained-reference-owner.ts", import.meta.url), [root.path, JSON.stringify(request), action], {
			execArgv: [],
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		}),
	);
	const exited = exitInfo(child);
	const queue: unknown[] = [];
	const waiters: ((value: unknown) => void)[] = [];
	child.on("message", (value: unknown) => {
		const resolve = waiters.shift();
		if (resolve) {
			resolve(value);
		} else {
			queue.push(value);
		}
	});
	return {
		child,
		exited,
		message: () => {
			if (queue.length > 0) {
				return Promise.resolve(queue.shift());
			}
			const waiter = Promise.withResolvers<unknown>();
			waiters.push(waiter.resolve);
			return waiter.promise;
		},
		stop: async () => {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
			await exited;
		},
	};
}

function installerGate() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const io = envelopeIo(async (path) => {
		if (basename(path) === "intent.json") {
			entered.resolve();
			await release.promise;
		}
	});
	return {
		entered: entered.promise,
		release: () => {
			release.resolve();
		},
		io,
	};
}

describe("retained reference native process fencing", () => {
	it("admits exactly one of two different IDs racing for the real default final slot", async () => {
		await withReferenceStore(async (root) => {
			const operation = referenceOperation(root);
			await root.run((scope) => new VersionAllocations(root).allocate(allocation.ref.artefactId, operation, scope));
			const request = pendingReference(operation);
			const ledger = new RetainedReferences(root);
			const receipt = await root.run((scope) => ledger.run(scope, (fence) => fence.retainPendingPublication(request)));
			const records = Array.from({ length: DEFAULT_RETAINED_REFERENCE_LIMITS.records - 1 }, (_value, index) => ({
				...receipt.record,
				id: `seed-${index}`,
			}));
			const snapshot = decodeReferenceSnapshot(
				{ schemaVersion: 1, storageId: root.identity.storageId, revision: records.length, records },
				root.identity.storageId,
				DEFAULT_RETAINED_REFERENCE_LIMITS.records,
			);
			await writeFile(join(root.paths.references, "ledger.json"), JSON.stringify(snapshot), { mode: 0o600 });
			const first = startOwner(root, { ...request, id: "first" });
			const second = startOwner(root, { ...request, id: "second" });
			try {
				await expect(Promise.all([first.message(), second.message()])).resolves.toStrictEqual([
					{ status: "ready" },
					{ status: "ready" },
				]);
				await root.run((scope) =>
					ledger.run(scope, async () => {
						first.child.send("go");
						second.child.send("go");
						await expect(Promise.all([first.message(), second.message()])).resolves.toStrictEqual([
							{ status: "attempting" },
							{ status: "attempting" },
						]);
					}),
				);
				const results = await Promise.all([first.message(), second.message()]);
				const inspected = await root.run((scope) => ledger.run(scope, (fence) => fence.inspect()));
				const winner = inspected.records.at(-1);
				expect(inspected).toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 4096,
					records: [...records, winner],
					tombstones: { revision: 0, refs: [] },
					historyCoverage: "unknown",
				});
				expect(results).toStrictEqual(
					expect.arrayContaining([
						{ status: "committed", receipt: { revision: 4096, record: winner } },
						{ status: "limit", limit: "records", maximum: 4096 },
					]),
				);
				await expect(Promise.all([first.exited, second.exited])).resolves.toStrictEqual([
					{ code: 0, signal: undefined },
					{ code: 0, signal: undefined },
				]);
			} finally {
				await Promise.all([first.stop(), second.stop()]);
			}
		});
	});

	it("protects before bundle ensure and keeps the common fence available during a paused real installer", async () => {
		await withReferenceStore(async (root) => {
			const gate = installerGate();
			const envelopes = new VersionEnvelopes(root, undefined, { destination: gate.io });
			const operation = referenceOperation(root);
			const libraryInput = [{ path: "runtime.js", content: { kind: "utf8", text: "runtime" } }];
			const bundleInventory = parseCaptureInventory(OwnedFiles.inventoryOf(new OwnedFiles(libraryInput)));
			await root.run(async (admission) => {
				const operationLock = await root.locks.acquire(root.operationPaths(operation).lock);
				try {
					await operationLock.run(async () => {
						const capture = await new SealedCaptures(root).create(
							operation,
							[{ path: "index.html", content: { kind: "utf8", text: "content" } }],
							admission,
						);
						const prepared = await envelopes.prepare(capture, admission);
						const ledger = new RetainedReferences(root);
						const allocations = new VersionAllocations(root);
						const pending = await ledger.run(admission, (fence, fenceScope) =>
							allocations.run(allocation.ref.artefactId, operation, fenceScope, (claim) =>
								fence.retainPendingPublication({
									id: "install",
									operation,
									ref: claim.ref,
									inventoryDigest: sealedCaptureInfo(capture).digest,
									libraryBundleId: bundleInventory.digest,
								}),
							),
						);
						await expect(readdir(root.paths.libraries)).resolves.toStrictEqual([]);
						const bundle = await new LibraryBundles(root).ensure(libraryInput, admission);
						expect(libraryBundleInfo(bundle).id).toBe(pending.record.target.libraryBundleId);
						const installing = allocations.run(
							allocation.ref.artefactId,
							operation,
							admission,
							(claim, _paths, scope) => envelopes.install(prepared, claim, scope),
						);
						await gate.entered;
						const contender = startOwner(root, pending.record.target.ref, "tombstone");
						try {
							await expect(contender.message()).resolves.toStrictEqual({ status: "ready" });
							contender.child.send("go");
							await expect(contender.message()).resolves.toStrictEqual({ status: "attempting" });
							await expect(contender.message()).resolves.toStrictEqual({
								status: "protected",
								kind: "retained",
								ref: pending.record.target.ref,
							});
							expect({
								fence: await new KernelLocks().probe(join(root.paths.locks, "references.lock")),
								artefact: await new KernelLocks().probe(root.artefactPaths(allocation.ref.artefactId).lock),
							}).toStrictEqual({ fence: "free", artefact: "held" });
							await expect(contender.exited).resolves.toStrictEqual({ code: 0, signal: undefined });
						} finally {
							gate.release();
							await contender.stop();
							await installing;
						}
					});
				} finally {
					gate.release();
					await operationLock.close();
				}
			});
		});
	});
});
