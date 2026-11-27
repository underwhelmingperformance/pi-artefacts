import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ownPublication } from "../../src/domain/publication.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import {
	parsePublicationOperationLimits,
	PublicationOperationLimitError,
	PublicationOperationMissingError,
} from "../../src/storage/publication-namespace.ts";
import { PublicationCursorError } from "../../src/storage/publication-pages.ts";
import { Publications } from "../../src/storage/publications.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import {
	nextPublication,
	publicationInput,
	PublicationProtocol,
	RecordingPublicationProtocol,
} from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const operationScope = { sessionId: "session", consumerId: "consumer" };
const operationLimits = { entries: 3, recordBytes: 1_048_576 };
const now = () => new Date("2026-07-01T00:00:00.000Z");

function cursorOf(cursor: string | undefined): string {
	if (cursor === undefined) {
		throw new Error("Expected a cursor");
	}
	return cursor;
}

describe("publication namespace budgets", () => {
	it.each(["operation", "reconcile"] as const)(
		"keeps all lock entries unchanged for missing %s queries",
		async (method) => {
			await withReferenceStore(async (root) => {
				const publisher = new Publications(root, new PublicationProtocol(), { operationLimits });
				await expect(root.run((scope) => publisher.operations(operationScope, {}, scope))).resolves.toStrictEqual({
					items: [],
				});
				const before = await readdir(root.paths.locks);
				await Promise.all(
					Array.from({ length: 8 }, async () => {
						await expect(
							root.run((scope) => publisher[method](operationScope, newOperationId(), scope)),
						).rejects.toStrictEqual(new PublicationOperationMissingError());
					}),
				);
				const after = await readdir(root.paths.locks);
				expect(after.toSorted()).toStrictEqual(before.toSorted());
				await expect(readdir(root.paths.operations)).resolves.toStrictEqual([]);
			});
		},
	);

	it.each([0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1])(
		"rejects unreadable record-byte budget %s at service entry",
		async (recordBytes) => {
			await withReferenceStore(async (root) => {
				expect(
					() =>
						new Publications(root, new PublicationProtocol(), {
							operationLimits: { ...operationLimits, recordBytes },
						}),
				).toThrow(InputValidationError);
				await expect(readdir(root.paths.operations)).resolves.toStrictEqual([]);
			});
		},
	);

	it.each([1, Number.MAX_SAFE_INTEGER - 1])("accepts readable record-byte boundary %s", (recordBytes) => {
		const limits = { ...operationLimits, recordBytes };
		expect(parsePublicationOperationLimits(limits)).toStrictEqual(limits);
	});

	it.each(["unknown.partial", ".atomic-11111111-1111-4111-8111-111111111111.tmp"])(
		"preserves %s and budgets a temporary sibling before creating another operation",
		async (name) => {
			await withReferenceStore(async (root) => {
				const path = join(root.paths.operations, name);
				await writeFile(path, "preserve", { mode: 0o600 });
				const publisher = new Publications(root, new PublicationProtocol(), { operationLimits });
				await expect(root.run((scope) => publisher.publish(publicationInput(), scope))).rejects.toStrictEqual(
					new PublicationOperationLimitError("entries", 3),
				);
				expect({ names: await readdir(root.paths.operations), content: await readFile(path, "utf8") }).toStrictEqual({
					names: [name],
					content: "preserve",
				});
				await expect(root.run((scope) => publisher.operations(operationScope, {}, scope))).resolves.toStrictEqual({
					items: [],
				});
			});
		},
	);

	it("counts an orphan capture against different-ID admission without adopting or pruning it", async () => {
		await withReferenceStore(async (root) => {
			const orphan = ownPublication(publicationInput(), root.identity.storageId, root.modelLimits);
			await mkdir(root.operationPaths(orphan.operation).capture, { mode: 0o700 });
			const publisher = new Publications(root, new PublicationProtocol(), { operationLimits });
			await expect(root.run((scope) => publisher.publish(publicationInput(), scope))).rejects.toStrictEqual(
				new PublicationOperationLimitError("entries", 3),
			);
			await expect(readdir(root.paths.operations)).resolves.toStrictEqual([
				basename(root.operationPaths(orphan.operation).capture),
			]);
		});
	});

	it("checks the file reservation for version 10 against the size of a version 9 reservation", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const { artefactId } = gate.binding;
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const allocations = new VersionAllocations(root);
			await Promise.all(
				Array.from({ length: 8 }, () => {
					const earlier = { ...operation, operationId: newOperationId() };
					return root.run((scope) => allocations.allocate(artefactId, earlier, scope));
				}),
			);
			const observation = { bytes: 0 };
			const measure = new Publications(root, gate, {
				now,
				recordIo: {
					...nodeAtomicFileIo,
					rename: async (temporary) => {
						const text = await readFile(temporary);
						observation.bytes = text.byteLength;
						throw new Error("Interrupt version 9 before reservation visibility");
					},
				},
			});
			await expect(root.run((scope) => measure.publish(input, scope))).rejects.toBeInstanceOf(AtomicFileError);
			const recordBytes = observation.bytes;
			expect(recordBytes).toBeGreaterThan(1);
			const publisher = new Publications(root, gate, { now, operationLimits: { ...operationLimits, recordBytes } });
			const next = { ...input, operationId: newOperationId() };

			await expect(root.run((scope) => publisher.publish(next, scope))).rejects.toStrictEqual(
				new PublicationOperationLimitError("recordBytes", recordBytes),
			);
			await expect(readdir(root.paths.operations)).resolves.toStrictEqual([]);
			const claims = await readdir(root.artefactPaths(artefactId).allocations);
			expect(claims.toSorted()).toStrictEqual(Array.from({ length: 9 }, (_, index) => `${index + 1}.json`));
		});
	});

	it("preserves an owned claim when its file reservation exceeds the record budget", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const { artefactId } = gate.binding;
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const claim = await root.run((scope) => new VersionAllocations(root).allocate(artefactId, operation, scope));
			const path = root.allocationPath(claim.ref);
			const text = await readFile(path, "utf8");
			const publisher = new Publications(root, gate, { operationLimits: { ...operationLimits, recordBytes: 1 } });

			await expect(root.run((scope) => publisher.publish(input, scope))).rejects.toStrictEqual(
				new PublicationOperationLimitError("recordBytes", 1),
			);
			await expect(readdir(root.paths.operations)).resolves.toStrictEqual([]);
			await expect(readdir(root.artefactPaths(artefactId).allocations)).resolves.toStrictEqual([basename(path)]);
			await expect(readFile(path, "utf8")).resolves.toStrictEqual(text);
		});
	});

	it("bounds streaming directory inspection including unknown entries", async () => {
		await withReferenceStore(async (root) => {
			await Promise.all(
				["one", "two", "three", "four"].map((name) =>
					writeFile(join(root.paths.operations, name), "", { mode: 0o600 }),
				),
			);
			const publisher = new Publications(root, new PublicationProtocol(), { operationLimits });
			await expect(root.run((scope) => publisher.operations(operationScope, {}, scope))).rejects.toStrictEqual(
				new ManagedEntryLimitError(root.paths.operations),
			);
		});
	});

	it.each([{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { status: "reserved" }, { limit: undefined }, { signal: {} }])(
		"rejects invalid pagination input %j",
		async (input) => {
			await withReferenceStore(async (root) => {
				const publisher = new Publications(root, new PublicationProtocol());
				await expect(root.run((scope) => publisher.operations(operationScope, input, scope))).rejects.toBeInstanceOf(
					InputValidationError,
				);
			});
		},
	);

	it.each(["", "not-json", "{}", "x".repeat(1025)])("rejects malformed cursor %j", async (cursor) => {
		await withReferenceStore(async (root) => {
			const publisher = new Publications(root, new PublicationProtocol());
			await expect(root.run((scope) => publisher.operations(operationScope, { cursor }, scope))).rejects.toBeInstanceOf(
				PublicationCursorError,
			);
		});
	});

	it("invalidates an existing cursor when explicit registry reconciliation changes the listing", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			const publisher = new Publications(root, gate);
			const first = await root.run((scope) => publisher.publish(input, scope));
			const secondInput = nextPublication(input, first);
			await root.run((scope) => publisher.publish(secondInput, scope));
			const page = await root.run((scope) => publisher.operations(operationScope, { limit: 1 }, scope));
			const cursor = cursorOf(page.nextCursor);
			await root.run((scope) => publisher.reconcile(operationScope, secondInput.operationId, scope));
			await expect(root.run((scope) => publisher.operations(operationScope, { cursor }, scope))).rejects.toBeInstanceOf(
				PublicationCursorError,
			);
		});
	});
});
