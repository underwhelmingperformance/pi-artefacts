import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { VersionRef } from "../../src/api/types.ts";
import type { ReferenceOwner } from "../../src/domain/retained-reference.ts";
import { decodeArtefactManifest } from "../../src/domain/storage-model.ts";
import { ActiveUses, DEFAULT_ACTIVE_USE_LIMITS } from "../../src/storage/active-uses.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { replaceAtomicText } from "../../src/storage/atomic-file.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { RetainedReferences, ReferenceProtectionError } from "../../src/storage/retained-references.ts";
import { probeExistingRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import { acquiredRecord, startActiveUseOwner } from "./active-use-process-fixtures.ts";
import { waitForSuspension } from "./process-suspension.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

function inspect(root: StoreRoot) {
	return root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
}

function reap(root: StoreRoot) {
	return root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.reap()));
}

async function publishedHistoryOwner(root: StoreRoot, ref: VersionRef): Promise<ReferenceOwner> {
	const paths = root.artefactPaths(ref.artefactId);
	const raw: unknown = JSON.parse(await readFile(paths.manifest, "utf8"));
	const manifest = decodeArtefactManifest(raw, root.identity.storageId, ref.artefactId);
	const publication = manifest.publications.find((entry) => entry.ref.version === ref.version);
	if (!publication) {
		throw new Error("Expected fixture publication");
	}
	return {
		kind: "history",
		sessionId: publication.operation.sessionId,
		bindingId: binding.id,
		generation: binding.generation,
		recordId: "permanent-history",
	};
}

describe("active-use native process fencing", () => {
	it("preserves a genuinely paused and resumed owner, then reaps only ephemeral pins after SIGKILL", async ({
		signal,
	}) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const ownerEvidence = await publishedHistoryOwner(root, version.ref);
			await root.run((scope) =>
				new RetainedReferences(root).run(scope, (fence) =>
					fence.retainPublished({ id: "permanent-history", owner: ownerEvidence, ref: version.ref }),
				),
			);
			const durable = await readFile(join(root.paths.references, "ledger.json"), "utf8");
			const owner = startActiveUseOwner(root, version.ref);
			try {
				await owner.message();
				owner.child.send("go");
				await owner.message();
				const record = acquiredRecord(root, await owner.message());
				const lease = join(root.paths.leases, `runtime-${record.ownerNonce}.lock`);
				const inode = await stat(lease);
				owner.child.kill("SIGSTOP");
				await waitForSuspension(owner.child.pid, signal);
				await expect(reap(root)).resolves.toStrictEqual({ revision: 1, removed: [] });
				owner.child.kill("SIGCONT");
				owner.child.send("ping");
				await expect(owner.message()).resolves.toStrictEqual({ status: "pong" });
				await expect(reap(root)).resolves.toStrictEqual({ revision: 1, removed: [] });
				await owner.stop();
				const removed = await reap(root);
				const finalLease = await stat(lease);
				expect({
					removed,
					snapshot: await inspect(root),
					durable: await readFile(join(root.paths.references, "ledger.json"), "utf8"),
					lease: await probeExistingRuntimeLease(root.paths.leases, record.ownerNonce),
					inode: finalLease.ino,
					exit: await owner.exited,
				}).toStrictEqual({
					removed: { revision: 2, removed: [record] },
					snapshot: { schemaVersion: 1, storageId: root.identity.storageId, revision: 2, records: [] },
					durable,
					lease: "free",
					inode: inode.ino,
					exit: { code: undefined, signal: "SIGKILL" },
				});
			} finally {
				await owner.stop();
			}
		});
	});

	it("admits one of two native different-ID mutations racing for the real default final slot", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const pin = uses.prepare(version.ref);
			const receipt = await root.run((scope) => uses.fenced(scope, (fence) => fence.acquire(pin)));
			const records = Array.from({ length: DEFAULT_ACTIVE_USE_LIMITS.records - 1 }, () => ({
				...receipt.record,
				id: randomUUID(),
			}));
			await writeFile(
				join(root.paths.activeUses, "pins.json"),
				JSON.stringify({ schemaVersion: 1, storageId: root.identity.storageId, revision: records.length, records }),
				{ mode: 0o600 },
			);
			const first = startActiveUseOwner(root, version.ref, "pin");
			const second = startActiveUseOwner(root, version.ref, "pin");
			try {
				await Promise.all([first.message(), second.message()]);
				await root.run((scope) =>
					uses.fenced(scope, async () => {
						first.child.send("go");
						second.child.send("go");
						await expect(Promise.all([first.message(), second.message()])).resolves.toStrictEqual([
							{ status: "attempting" },
							{ status: "attempting" },
						]);
					}),
				);
				const results = await Promise.all([first.message(), second.message()]);
				const snapshot = await inspect(root);
				const winner = snapshot.records.at(-1);
				expect({
					revision: snapshot.revision,
					records: snapshot.records,
					results: results.toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
				}).toStrictEqual({
					revision: 4096,
					records: [...records, winner],
					results: [
						{ status: "acquired", record: winner },
						{ status: "limit", limit: "records", maximum: 4096 },
					].toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
				});
			} finally {
				await Promise.all([first.stop(), second.stop()]);
			}
		});
	});

	it("pin-first rejects both the native guard and the actual unretained tombstone path, not merely publication", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const uses = new ActiveUses(root);
			const contender = startActiveUseOwner(root, version.ref, "controlled-tombstone");
			try {
				await contender.message();
				await root.run((scope) =>
					uses.fenced(scope, async (fence) => {
						contender.child.send("go");
						await expect(contender.message()).resolves.toStrictEqual({ status: "attempting" });
						await fence.acquire(uses.prepare(version.ref));
					}),
				);
				await expect(contender.message()).resolves.toStrictEqual({
					status: "protected",
					kind: "active-use",
					ref: version.ref,
				});
				await expect(
					root.run((scope) =>
						new RetainedReferences(root).run(scope, (fence) => fence.tombstoneUnretained(version.ref)),
					),
				).rejects.toStrictEqual(new ReferenceProtectionError("active-use", version.ref));
				await expect(contender.exited).resolves.toStrictEqual({ code: 0, signal: undefined });
			} finally {
				await contender.stop();
			}
		});
	});

	it("excludes pin admission after a CONTROLLED protocol tombstone through the same native fence", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const contender = startActiveUseOwner(root, version.ref, "pin");
			try {
				await contender.message();
				await root.run((scope) =>
					new ActiveUses(root).fenced(scope, async (fence) => {
						contender.child.send("go");
						await expect(contender.message()).resolves.toStrictEqual({ status: "attempting" });
						await fence.assertUnpinned(version.ref);
						// CONTROLLED protocol fixture: no referenced-cleanup handler exists.
						await replaceAtomicText(
							root.paths.tombstones,
							"ledger.json",
							JSON.stringify({
								schemaVersion: 1,
								storageId: root.identity.storageId,
								revision: 1,
								refs: [version.ref],
							}),
						);
					}),
				);
				await expect(contender.message()).resolves.toStrictEqual({
					status: "protected",
					kind: "tombstoned",
					ref: version.ref,
				});
				await expect(inspect(root)).resolves.toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 0,
					records: [],
				});
				await expect(contender.exited).resolves.toStrictEqual({ code: 0, signal: undefined });
			} finally {
				await contender.stop();
			}
		});
	});

	it("commits reaping atomically before a native deletion guard can observe the reference as unpinned", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const owner = await StoreRoot.open(root.path);
			await owner.run((scope) =>
				new ActiveUses(owner).fenced(scope, (fence) => fence.acquire(new ActiveUses(owner).prepare(version.ref))),
			);
			await owner.close();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const uses = new ActiveUses(root, {
				io: {
					...nodeAtomicFileIo,
					rename: async (source, destination) => {
						entered.resolve();
						await release.promise;
						await nodeAtomicFileIo.rename(source, destination);
					},
				},
			});
			const contender = startActiveUseOwner(root, version.ref, "controlled-tombstone");
			const pending = root.run((scope) => uses.fenced(scope, (fence) => fence.reap()));
			try {
				await contender.message();
				await entered.promise;
				contender.child.send("go");
				await expect(contender.message()).resolves.toStrictEqual({ status: "attempting" });
				await expect(new KernelLocks().probe(join(root.paths.locks, "references.lock"))).resolves.toBe("held");
				release.resolve();
				await pending;
				await expect(contender.message()).resolves.toStrictEqual({ status: "tombstoned" });
				await expect(inspect(root)).resolves.toStrictEqual({
					schemaVersion: 1,
					storageId: root.identity.storageId,
					revision: 2,
					records: [],
				});
			} finally {
				release.resolve();
				await pending;
				await contender.stop();
			}
		});
	});
});
