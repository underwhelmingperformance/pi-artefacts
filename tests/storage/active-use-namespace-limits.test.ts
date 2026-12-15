import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { VersionRef } from "../../src/api/types.ts";
import { decodeActiveUses } from "../../src/domain/active-use.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ReferenceLimitError } from "../../src/domain/retained-reference.ts";
import type { RetainedReferenceLimits } from "../../src/domain/retained-reference.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { ActiveUses, DEFAULT_ACTIVE_USE_LIMITS } from "../../src/storage/active-uses.ts";
import { replaceAtomicText } from "../../src/storage/atomic-file.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import {
	allocateReference,
	referenceOperation,
	seedReferenceVersion,
	withReferenceStore,
} from "./retained-reference-fixtures.ts";

const raised = { ...DEFAULT_ACTIVE_USE_LIMITS, records: 4098, namespaceEntries: 68 };

interface Fixture {
	readonly target: VersionRef;
	readonly source: string;
	readonly published: VersionRef;
	readonly expected: unknown;
}

function allocate(root: StoreRoot, ref: VersionRef) {
	return root.run((scope) => allocateReference(root, referenceOperation(root), scope, { artefactId: ref.artefactId }));
}

async function fixture(root: StoreRoot, count: number): Promise<Fixture> {
	const { version } = await seedReferenceVersion(root);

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

function snapshotPath(item: Fixture): string {
	return join(item.source, "pins.json");
}

function attempt(root: StoreRoot, item: Fixture, activeUseLimits: RetainedReferenceLimits) {
	return root.run((scope) =>
		new RetainedReferences(root, { activeUseLimits }).run(scope, (fence) => fence.tombstoneUnretained(item.target)),
	);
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

async function produceAboveDefaultNamespace(root: StoreRoot, item: Fixture): Promise<void> {
	const limits = { ...raised, namespaceEntries: 66 };
	await root.run((scope) =>
		new ActiveUses(root, { limits }).fenced(scope, (fence) =>
			fence.acquire(new ActiveUses(root).prepare(item.published)),
		),
	);
}

async function paddedSnapshot(root: StoreRoot, item: Fixture, bytes: number): Promise<string> {
	const path = snapshotPath(item);
	const original = await readFile(path, "utf8");
	const text = original.padEnd(bytes, " ");
	await root.run((scope) =>
		new RetainedReferences(root).run(scope, () => replaceAtomicText(item.source, "pins.json", text)),
	);
	return text;
}

describe("active-use cooperating namespace budgets", () => {
	it("reads a real 4097-record pin snapshot with an explicit cooperating budget", async () => {
		await withReferenceStore(async (root) => {
			const item = await fixture(root, 4097);
			const path = snapshotPath(item);
			const before = await readFile(path, "utf8");
			await expect(attempt(root, item, DEFAULT_ACTIVE_USE_LIMITS)).rejects.toStrictEqual(
				new ReferenceLimitError("records", 4096),
			);
			await expect(attempt(root, item, { ...raised, records: 4097 })).resolves.toStrictEqual(item.expected);
			await expect(readFile(path, "utf8")).resolves.toBe(before);
		});
	});

	it("preserves genuinely over-budget 4098-record pin snapshots", async () => {
		await withReferenceStore(async (root) => {
			const item = await fixture(root, 4098);
			const path = snapshotPath(item);
			const before = await readFile(path, "utf8");
			await expect(attempt(root, item, { ...raised, records: 4097 })).rejects.toStrictEqual(
				new ReferenceLimitError("records", 4097),
			);
			await expect(readFile(path, "utf8")).resolves.toBe(before);
		});
	});

	it("shares the producer's above-default pin namespace inspection budget", async () => {
		await withReferenceStore(async (root) => {
			const item = await fixture(root, 1);
			await leftovers(root, item.source, 64);
			await produceAboveDefaultNamespace(root, item);
			const names = await readdir(item.source);
			const path = snapshotPath(item);
			const before = await readFile(path, "utf8");
			await expect(attempt(root, item, DEFAULT_ACTIVE_USE_LIMITS)).rejects.toStrictEqual(
				new ManagedEntryLimitError(item.source),
			);
			await expect(attempt(root, item, { ...raised, namespaceEntries: 66 })).resolves.toStrictEqual(item.expected);
			expect({
				count: names.length,
				names: await readdir(item.source),
				snapshot: await readFile(path, "utf8"),
			}).toStrictEqual({ count: 65, names, snapshot: before });
		});
	});

	it("reads actual above-default UTF-8 pin snapshots with an explicit byte budget", async () => {
		await withReferenceStore(async (root) => {
			const item = await fixture(root, 1);
			const maximum = 9_437_184;
			const before = await paddedSnapshot(root, item, maximum);
			const path = snapshotPath(item);
			await expect(attempt(root, item, DEFAULT_ACTIVE_USE_LIMITS)).rejects.toStrictEqual(
				new StorageRecordError(path, new InputValidationError("Missing or oversized ledger snapshot")),
			);
			await expect(attempt(root, item, { ...raised, snapshotBytes: maximum })).resolves.toStrictEqual(item.expected);
			await expect(readFile(path, "utf8")).resolves.toBe(before);
		});
	});

	it("preserves genuinely exceeded above-default pin byte budgets", async () => {
		await withReferenceStore(async (root) => {
			const item = await fixture(root, 1);
			const maximum = 9_437_184;
			const before = await paddedSnapshot(root, item, maximum + 1);
			const path = snapshotPath(item);
			await expect(attempt(root, item, { ...raised, snapshotBytes: maximum })).rejects.toStrictEqual(
				new StorageRecordError(path, new InputValidationError("Missing or oversized ledger snapshot")),
			);
			await expect(readFile(path, "utf8")).resolves.toBe(before);
		});
	});

	it("preserves genuinely exceeded pin namespace budgets", async () => {
		await withReferenceStore(async (root) => {
			const item = await fixture(root, 1);
			await leftovers(root, item.source, 66);
			const names = await readdir(item.source);
			const path = snapshotPath(item);
			const before = await readFile(path, "utf8");
			await expect(attempt(root, item, { ...raised, namespaceEntries: 66 })).rejects.toStrictEqual(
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
