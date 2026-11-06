import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { VersionRef } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { decodeReferenceSnapshot, DEFAULT_RETAINED_REFERENCE_LIMITS } from "../../src/domain/retained-reference.ts";
import type { DurableReference } from "../../src/domain/retained-reference.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import { ReferenceLimitError, RetainedReferences } from "../../src/storage/retained-references.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { allocation } from "../domain/storage-model-fixtures.ts";
import { pendingReference, referenceOperation, withReferenceStore } from "./retained-reference-fixtures.ts";

async function prepare(root: StoreRoot) {
	const operation = referenceOperation(root);
	await root.run((scope) => new VersionAllocations(root).allocate(allocation.ref.artefactId, operation, scope));
	return pendingReference(operation);
}

function retain(root: StoreRoot, input: unknown, limits: unknown = DEFAULT_RETAINED_REFERENCE_LIMITS) {
	return root.run((scope) =>
		new RetainedReferences(root, limits).run(scope, (fence) => fence.retainPendingPublication(input)),
	);
}

function mutate(
	root: StoreRoot,
	kind: "references" | "tombstones",
	request: { readonly ref: VersionRef },
	limits: unknown = DEFAULT_RETAINED_REFERENCE_LIMITS,
): Promise<unknown> {
	return root.run((scope) =>
		new RetainedReferences(root, limits).run<unknown>(scope, (fence) =>
			kind === "references" ? fence.retainPendingPublication(request) : fence.tombstoneUnretained(request.ref),
		),
	);
}

function snapshot(root: StoreRoot, records: readonly DurableReference[], revision = records.length) {
	return decodeReferenceSnapshot(
		{ schemaVersion: 1, storageId: root.identity.storageId, revision, records },
		root.identity.storageId,
		DEFAULT_RETAINED_REFERENCE_LIMITS.records,
	);
}

function capacityInspection(root: StoreRoot, kind: "references" | "tombstones", record: DurableReference) {
	return {
		schemaVersion: 1,
		storageId: root.identity.storageId,
		revision: kind === "references" ? 1 : 0,
		records: kind === "references" ? [record] : [],
		tombstones: kind === "tombstones" ? { revision: 1, refs: [record.target.ref] } : { revision: 0, refs: [] },
		historyCoverage: "unknown",
	};
}

async function seed(root: StoreRoot, value: unknown) {
	await writeFile(join(root.paths.references, "ledger.json"), JSON.stringify(value), { mode: 0o600 });
}

async function seedLeftovers(path: string, count: number) {
	const names = Array.from({ length: count }, () => `.atomic-${randomUUID()}.tmp`);
	await Promise.all(names.map((name) => writeFile(join(path, name), "leftover", { mode: 0o600 })));
	return names;
}

describe("retained reference capacity and unknown histories", () => {
	it("reserves the final configured record slot under the fence and allows exact replay at capacity", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const limits = { ...DEFAULT_RETAINED_REFERENCE_LIMITS, records: 1 };
			const receipt = await retain(root, request, limits);
			await expect(retain(root, request, limits)).resolves.toStrictEqual(receipt);
			await expect(retain(root, { ...request, id: "other" }, limits)).rejects.toStrictEqual(
				new ReferenceLimitError("records", 1),
			);
		});
	});

	it("enforces the real default 4096-record boundary without pruning", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const receipt = await retain(root, request);
			const records = Array.from({ length: DEFAULT_RETAINED_REFERENCE_LIMITS.records - 1 }, (_value, index) => ({
				...receipt.record,
				id: `record-${index}`,
			}));
			await seed(root, snapshot(root, records));
			await expect(retain(root, request)).resolves.toStrictEqual({ revision: 4096, record: receipt.record });
			const before = await readFile(join(root.paths.references, "ledger.json"), "utf8");
			await expect(retain(root, { ...request, id: "overflow" })).rejects.toStrictEqual(
				new ReferenceLimitError("records", 4096),
			);
			await expect(readFile(join(root.paths.references, "ledger.json"), "utf8")).resolves.toBe(before);
		});
	});

	it("measures snapshot capacity in actual UTF-8 bytes before replacement", async () => {
		await withReferenceStore(async (root) => {
			const request = { ...(await prepare(root)), id: "évidence" };
			const receipt = await retain(root, request);
			const bytes = Buffer.byteLength(JSON.stringify(snapshot(root, [receipt.record])), "utf8");
			await expect(
				retain(root, request, { ...DEFAULT_RETAINED_REFERENCE_LIMITS, snapshotBytes: bytes }),
			).resolves.toStrictEqual(receipt);
			const next = { ...request, id: "other" };
			const intended = snapshot(root, [receipt.record, { ...receipt.record, id: next.id }]);
			const exact = Buffer.byteLength(JSON.stringify(intended), "utf8");
			await expect(
				retain(root, next, { ...DEFAULT_RETAINED_REFERENCE_LIMITS, snapshotBytes: exact - 1 }),
			).rejects.toStrictEqual(new ReferenceLimitError("snapshotBytes", exact - 1));
			await expect(
				retain(root, next, { ...DEFAULT_RETAINED_REFERENCE_LIMITS, snapshotBytes: exact }),
			).resolves.toStrictEqual({ revision: 2, record: { ...receipt.record, id: next.id } });
		});
	});

	it("rejects actual writes crossing the default 8 MiB snapshot boundary", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const receipt = await retain(root, request);
			const padded = {
				...receipt.record,
				id: "x".repeat(1024),
				owner: {
					...receipt.record.owner,
					operation: { ...request.operation, sessionId: "s".repeat(1024), consumerId: "c".repeat(1024) },
				},
			};
			const recordBytes = Buffer.byteLength(JSON.stringify(padded), "utf8") + 1;
			const maximum = DEFAULT_RETAINED_REFERENCE_LIMITS.snapshotBytes;
			const count = Math.floor((maximum - 2048) / recordBytes);
			const records = Array.from({ length: count }, (_value, index) => ({
				...padded,
				id: `${index}`.padEnd(1024, "x"),
			}));
			const base = snapshot(root, records);
			const remaining = maximum - Buffer.byteLength(JSON.stringify(base), "utf8");
			const fillers = Math.max(0, Math.floor((remaining - 500) / 1024));
			const extra = Array.from({ length: fillers }, (_value, index) => ({
				...receipt.record,
				id: `extra-${index}`.padEnd(600, "x"),
			}));
			await seed(root, snapshot(root, [...records, ...extra]));
			await expect(
				retain(root, { ...request, id: "z".repeat(1024), operation: request.operation }),
			).rejects.toStrictEqual(new ReferenceLimitError("snapshotBytes", maximum));
		});
	});

	it.each(["references", "tombstones"] as const)(
		"reserves a sibling temp slot for an existing %s snapshot and preserves leftovers",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const request = await prepare(root);
				const path = root.paths[kind];
				await mutate(root, kind, request);
				const before = await readFile(join(path, "ledger.json"), "utf8");
				const names = await seedLeftovers(path, DEFAULT_RETAINED_REFERENCE_LIMITS.namespaceEntries - 1);
				const nextOperation = referenceOperation(root);
				const claim = await root.run((scope) =>
					new VersionAllocations(root).allocate(allocation.ref.artefactId, nextOperation, scope),
				);
				const next = pendingReference(nextOperation, "next", claim.ref.version);
				await expect(mutate(root, kind, next)).rejects.toStrictEqual(new ReferenceLimitError("namespaceEntries", 64));
				const actualNames = await readdir(path);
				const [leftover] = names;
				const leftoverPath = join(path, String(leftover));
				expect({
					names: actualNames.toSorted(),
					snapshot: await readFile(join(path, "ledger.json"), "utf8"),
					leftover: await readFile(leftoverPath, "utf8"),
				}).toStrictEqual({ names: ["ledger.json", ...names].toSorted(), snapshot: before, leftover: "leftover" });
			});
		},
	);

	it.each(["references", "tombstones"] as const)(
		"admits the first %s snapshot at one entry but rejects a replacement requiring two",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const request = await prepare(root);
				const limits = { ...DEFAULT_RETAINED_REFERENCE_LIMITS, namespaceEntries: 1 };
				const ledger = new RetainedReferences(root, limits);
				const receipt = await mutate(root, kind, request, limits);
				const path = root.paths[kind];
				const before = await readFile(join(path, "ledger.json"), "utf8");
				const record: DurableReference = {
					id: request.id,
					owner: { kind: "operation", operation: request.operation },
					target: {
						kind: "pending-publication",
						ref: request.ref,
						inventoryDigest: request.inventoryDigest,
						libraryBundleId: request.libraryBundleId,
					},
				};
				await expect(mutate(root, kind, request, limits)).resolves.toStrictEqual(receipt);
				const inspection = await root.run((scope) => ledger.run(scope, (fence) => fence.inspect()));
				expect({ names: await readdir(path), inspection }).toStrictEqual({
					names: ["ledger.json"],
					inspection: capacityInspection(root, kind, record),
				});
				const nextOperation = referenceOperation(root);
				const claim = await root.run((scope) =>
					new VersionAllocations(root).allocate(allocation.ref.artefactId, nextOperation, scope),
				);
				const next = pendingReference(nextOperation, "next", claim.ref.version);
				await expect(mutate(root, kind, next, limits)).rejects.toStrictEqual(
					new ReferenceLimitError("namespaceEntries", 1),
				);
				expect({
					names: await readdir(path),
					snapshot: await readFile(join(path, "ledger.json"), "utf8"),
				}).toStrictEqual({ names: ["ledger.json"], snapshot: before });
			});
		},
	);

	it("fails before writing at safe revision exhaustion but still permits exact replay", async () => {
		await withReferenceStore(async (root) => {
			const request = await prepare(root);
			const receipt = await retain(root, request);
			await seed(root, snapshot(root, [receipt.record], Number.MAX_SAFE_INTEGER));
			await expect(retain(root, request)).resolves.toStrictEqual({ ...receipt, revision: Number.MAX_SAFE_INTEGER });
			await expect(retain(root, { ...request, id: "next" })).rejects.toStrictEqual(
				new ReferenceLimitError("revision", Number.MAX_SAFE_INTEGER),
			);
		});
	});

	it.each(["references", "tombstones"] as const)(
		"preserves unknown %s entries and refuses ambiguous partial snapshots",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const path = root.paths[kind];
				const [temporary] = await seedLeftovers(path, 1);
				await expect(
					root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect())),
				).rejects.toStrictEqual(new StorageRecordError(path, new InputValidationError("Partial ledger namespace")));
				await writeFile(join(path, "unknown.json"), "unknown", { mode: 0o600 });
				await expect(
					root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect())),
				).rejects.toStrictEqual(new UnsafeStoreEntryError(path));
				await expect(readdir(path)).resolves.toStrictEqual(expect.arrayContaining([temporary, "unknown.json"]));
			});
		},
	);

	it.each([
		{ kind: "references", field: "records" },
		{ kind: "tombstones", field: "refs" },
	] as const)("preserves corrupt $kind snapshots without inferring history coverage", async ({ kind, field }) => {
		await withReferenceStore(async (root) => {
			const path = join(root.paths[kind], "ledger.json");
			const text = JSON.stringify({ schemaVersion: 1, storageId: root.identity.storageId, revision: -1, [field]: [] });
			await writeFile(path, text, { mode: 0o600 });
			await expect(
				root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect())),
			).rejects.toStrictEqual(
				new StorageRecordError(
					"retained references",
					new InputValidationError("Invalid reference snapshot identity or revision"),
				),
			);
			await expect(readFile(path, "utf8")).resolves.toBe(text);
		});
	});

	it("fails closed on an exhausted namespace inspection budget", async () => {
		await withReferenceStore(async (root) => {
			await seedLeftovers(root.paths.references, 65);
			await expect(
				root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect())),
			).rejects.toStrictEqual(new ManagedEntryLimitError(root.paths.references));
			await expect(readdir(root.paths.references)).resolves.toHaveLength(65);
		});
	});
});
