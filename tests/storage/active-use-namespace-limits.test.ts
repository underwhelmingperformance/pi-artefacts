import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { VersionRef } from "../../src/api/types.ts";
import { decodeActiveUses } from "../../src/domain/active-use.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodeVersionTombstones,
	DEFAULT_RETAINED_REFERENCE_LIMITS,
	ReferenceLimitError,
} from "../../src/domain/retained-reference.ts";
import type { RetainedReferenceLimits } from "../../src/domain/retained-reference.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { replaceAtomicText } from "../../src/storage/atomic-file.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { referenceOperation, seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

const raised = { ...DEFAULT_RETAINED_REFERENCE_LIMITS, records: 4098, namespaceEntries: 68 };
type Namespace = "pins" | "tombstones";

interface Fixture {
	readonly target: VersionRef;
	readonly source: string;
	readonly published: VersionRef;
	readonly expected: unknown;
}

function allocate(root: StoreRoot, ref: VersionRef) {
	return root.run((scope) => new VersionAllocations(root).allocate(ref.artefactId, referenceOperation(root), scope));
}

async function fixture(root: StoreRoot, namespace: Namespace, count: number): Promise<Fixture> {
	const { version } = await seedReferenceVersion(root);
	if (namespace === "pins") {
		const uses = new ActiveUses(root, { limits: raised });
		await root.run((scope) =>
			uses.fenced(scope, async (fence) => {
				const first = await fence.acquire(uses.prepare(version.ref));
				const records = Array.from({ length: count }, () => ({ ...first.record, id: randomUUID() }));
				const snapshot = decodeActiveUses(
					{ schemaVersion: 1, storageId: root.identity.storageId, revision: count, records },
					root.identity.storageId,
					raised.records,
				);
				await replaceAtomicText(root.paths.activeUses, "pins.json", JSON.stringify(snapshot));
			}),
		);
		const claim = await allocate(root, version.ref);
		return {
			target: claim.ref,
			published: version.ref,
			source: root.paths.activeUses,
			expected: { revision: 1, ref: claim.ref },
		};
	}
	await root.run((scope) =>
		new RetainedReferences(root, raised).run(scope, async () => {
			// CONTROLLED permanent-tombstone snapshot fixture; no physical cleanup is implemented.
			const refs = Array.from({ length: count }, (_entry, index) => ({ ...version.ref, version: 10_000 + index }));
			const snapshot = decodeVersionTombstones(
				{ schemaVersion: 1, storageId: root.identity.storageId, revision: count, refs },
				root.identity.storageId,
				raised.records,
			);
			await replaceAtomicText(root.paths.tombstones, "ledger.json", JSON.stringify(snapshot));
		}),
	);
	return { target: version.ref, published: version.ref, source: root.paths.tombstones, expected: "used" };
}

function snapshotPath(item: Fixture, namespace: Namespace): string {
	return join(item.source, namespace === "pins" ? "pins.json" : "ledger.json");
}

function attempt(
	root: StoreRoot,
	namespace: Namespace,
	item: Fixture,
	peerLimits: RetainedReferenceLimits,
): Promise<unknown> {
	if (namespace === "pins") {
		return root.run((scope) =>
			new RetainedReferences(root, raised, undefined, { activeUseLimits: peerLimits }).run(scope, (fence) =>
				fence.tombstoneUnretained(item.target),
			),
		);
	}
	const options = { limits: raised, tombstoneLimits: peerLimits };
	return root.run((scope) => new ActiveUses(root, options).use(scope, item.target, () => Promise.resolve("used")));
}

async function leftovers(root: StoreRoot, directory: string, count: number): Promise<void> {
	await root.run((scope) =>
		new RetainedReferences(root).run(scope, async () => {
			await Promise.all(
				Array.from({ length: count }, () =>
					writeFile(join(directory, `.atomic-${randomUUID()}.tmp`), "preserve", { mode: 0o600 }),
				),
			);
		}),
	);
}

async function produceAboveDefaultNamespace(root: StoreRoot, namespace: Namespace, item: Fixture): Promise<void> {
	const limits = { ...raised, namespaceEntries: 66 };
	if (namespace === "pins") {
		await root.run((scope) =>
			new ActiveUses(root, { limits }).fenced(scope, (fence) =>
				fence.acquire(new ActiveUses(root).prepare(item.published)),
			),
		);
		return;
	}
	const claim = await allocate(root, item.published);
	await root.run((scope) =>
		new RetainedReferences(root, limits).run(scope, (fence) => fence.tombstoneUnretained(claim.ref)),
	);
}

async function paddedSnapshot(root: StoreRoot, item: Fixture, namespace: Namespace, bytes: number): Promise<string> {
	const path = snapshotPath(item, namespace);
	const original = await readFile(path, "utf8");
	const text = original.padEnd(bytes, " ");
	await root.run((scope) =>
		new RetainedReferences(root, { ...raised, snapshotBytes: bytes }).run(scope, () =>
			replaceAtomicText(item.source, namespace === "pins" ? "pins.json" : "ledger.json", text),
		),
	);
	return text;
}

describe("active-use cooperating namespace budgets", () => {
	it.each(["pins", "tombstones"] as const)(
		"reads a real 4097-record %s snapshot with an explicit cooperating budget",
		async (namespace) => {
			await withReferenceStore(async (root) => {
				const item = await fixture(root, namespace, 4097);
				const path = snapshotPath(item, namespace);
				const before = await readFile(path, "utf8");
				await expect(attempt(root, namespace, item, DEFAULT_RETAINED_REFERENCE_LIMITS)).rejects.toStrictEqual(
					new ReferenceLimitError("records", 4096),
				);
				await expect(attempt(root, namespace, item, { ...raised, records: 4097 })).resolves.toStrictEqual(
					item.expected,
				);
				await expect(readFile(path, "utf8")).resolves.toBe(before);
			});
		},
	);

	it.each(["pins", "tombstones"] as const)(
		"preserves genuinely over-budget 4098-record %s snapshots",
		async (namespace) => {
			await withReferenceStore(async (root) => {
				const item = await fixture(root, namespace, 4098);
				const path = snapshotPath(item, namespace);
				const before = await readFile(path, "utf8");
				await expect(attempt(root, namespace, item, { ...raised, records: 4097 })).rejects.toStrictEqual(
					new ReferenceLimitError("records", 4097),
				);
				await expect(readFile(path, "utf8")).resolves.toBe(before);
			});
		},
	);

	it.each(["pins", "tombstones"] as const)(
		"shares the producer's above-default %s namespace inspection budget",
		async (namespace) => {
			await withReferenceStore(async (root) => {
				const item = await fixture(root, namespace, 1);
				await leftovers(root, item.source, 64);
				await produceAboveDefaultNamespace(root, namespace, item);
				const names = await readdir(item.source);
				const path = snapshotPath(item, namespace);
				const before = await readFile(path, "utf8");
				await expect(attempt(root, namespace, item, DEFAULT_RETAINED_REFERENCE_LIMITS)).rejects.toStrictEqual(
					new ManagedEntryLimitError(item.source),
				);
				await expect(attempt(root, namespace, item, { ...raised, namespaceEntries: 66 })).resolves.toStrictEqual(
					item.expected,
				);
				expect({
					count: names.length,
					names: await readdir(item.source),
					snapshot: await readFile(path, "utf8"),
				}).toStrictEqual({ count: 65, names, snapshot: before });
			});
		},
	);

	it.each(["pins", "tombstones"] as const)(
		"reads actual above-default UTF-8 %s snapshots with an explicit byte budget",
		async (namespace) => {
			await withReferenceStore(async (root) => {
				const item = await fixture(root, namespace, 1);
				const maximum = 9_437_184;
				const before = await paddedSnapshot(root, item, namespace, maximum);
				const path = snapshotPath(item, namespace);
				await expect(attempt(root, namespace, item, DEFAULT_RETAINED_REFERENCE_LIMITS)).rejects.toStrictEqual(
					new StorageRecordError(path, new InputValidationError("Missing or oversized ledger snapshot")),
				);
				await expect(attempt(root, namespace, item, { ...raised, snapshotBytes: maximum })).resolves.toStrictEqual(
					item.expected,
				);
				await expect(readFile(path, "utf8")).resolves.toBe(before);
			});
		},
	);

	it.each(["pins", "tombstones"] as const)(
		"preserves genuinely exceeded above-default %s byte budgets",
		async (namespace) => {
			await withReferenceStore(async (root) => {
				const item = await fixture(root, namespace, 1);
				const maximum = 9_437_184;
				const before = await paddedSnapshot(root, item, namespace, maximum + 1);
				const path = snapshotPath(item, namespace);
				await expect(attempt(root, namespace, item, { ...raised, snapshotBytes: maximum })).rejects.toStrictEqual(
					new StorageRecordError(path, new InputValidationError("Missing or oversized ledger snapshot")),
				);
				await expect(readFile(path, "utf8")).resolves.toBe(before);
			});
		},
	);

	it.each(["pins", "tombstones"] as const)("preserves genuinely exceeded %s namespace budgets", async (namespace) => {
		await withReferenceStore(async (root) => {
			const item = await fixture(root, namespace, 1);
			await leftovers(root, item.source, 66);
			const names = await readdir(item.source);
			const path = snapshotPath(item, namespace);
			const before = await readFile(path, "utf8");
			await expect(attempt(root, namespace, item, { ...raised, namespaceEntries: 66 })).rejects.toStrictEqual(
				new ManagedEntryLimitError(item.source),
			);
			expect({
				count: names.length,
				names: await readdir(item.source),
				snapshot: await readFile(path, "utf8"),
			}).toStrictEqual({ count: 67, names, snapshot: before });
		});
	});
});
