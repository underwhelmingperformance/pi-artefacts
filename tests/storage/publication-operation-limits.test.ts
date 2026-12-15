import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ownPublication } from "../../src/domain/publication.ts";
import {
	parsePublicationOperationLimits,
	PublicationOperationMissingError,
} from "../../src/storage/publication-namespace.ts";
import { PublicationCursorError } from "../../src/storage/publication-pages.ts";
import { Publications } from "../../src/storage/publications.ts";
import {
	nextPublication,
	publicationInput,
	PublicationProtocol,
	RecordingPublicationProtocol,
} from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const operationScope = { sessionId: "session", consumerId: "consumer" };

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
				const publisher = new Publications(root, new PublicationProtocol());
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
							operationLimits: { recordBytes },
						}),
				).toThrow(InputValidationError);
				await expect(readdir(root.paths.operations)).resolves.toStrictEqual([]);
			});
		},
	);

	it.each([1, Number.MAX_SAFE_INTEGER - 1])("accepts readable record-byte boundary %s", (recordBytes) => {
		const limits = { recordBytes };
		expect(parsePublicationOperationLimits(limits)).toStrictEqual(limits);
	});

	it("preserves unrelated operation files and orphan captures while listing SQLite publications", async () => {
		await withReferenceStore(async (root) => {
			const orphan = ownPublication(publicationInput(), root.identity.storageId, root.modelLimits);
			const { capture } = root.operationPaths(orphan.operation);
			await mkdir(capture, { mode: 0o700 });
			const paths = ["unknown.partial", ".atomic-11111111-1111-4111-8111-111111111111.tmp", "other"].map((file) =>
				join(root.paths.operations, file),
			);
			await Promise.all(paths.map((path) => writeFile(path, "preserve", { mode: 0o600 })));
			const publisher = new Publications(root, new PublicationProtocol());
			const input = publicationInput();
			await root.run((scope) => publisher.publish(input, scope));
			const expected = await root.run((scope) => publisher.operation(operationScope, input.operationId, scope));
			expect({
				page: await root.run((scope) => publisher.operations(operationScope, {}, scope)),
				files: await Promise.all(paths.map((path) => readFile(path, "utf8"))),
				orphan: await readdir(capture),
			}).toStrictEqual({ page: { items: [expected] }, files: ["preserve", "preserve", "preserve"], orphan: [] });
		});
	});

	it("applies a page limit independently of publication history", async () => {
		await withReferenceStore(async (root) => {
			const publisher = new Publications(root, new PublicationProtocol());
			const input = publicationInput();
			const first = await root.run((scope) => publisher.publish(input, scope));
			const secondInput = nextPublication(input, first);
			const second = await root.run((scope) => publisher.publish(secondInput, scope));
			const thirdInput = nextPublication(secondInput, second);
			const third = await root.run((scope) => publisher.publish(thirdInput, scope));
			const fourthInput = nextPublication(thirdInput, third);
			await root.run((scope) => publisher.publish(fourthInput, scope));
			const page = await root.run((scope) => publisher.operations(operationScope, { limit: 3 }, scope));
			const cursor = cursorOf(page.nextCursor);
			const last = await root.run((scope) => publisher.operations(operationScope, { limit: 3, cursor }, scope));
			const all = await root.run((scope) => publisher.operations(operationScope, {}, scope));
			expect({
				items: [...page.items, ...last.items],
				next: last.nextCursor,
				ids: new Set(all.items.map((item) => item.operationId)),
				replayed: await root.run((scope) => publisher.publish(input, scope)),
			}).toStrictEqual({
				items: all.items,
				next: undefined,
				ids: new Set([input.operationId, secondInput.operationId, thirdInput.operationId, fourthInput.operationId]),
				replayed: first,
			});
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
