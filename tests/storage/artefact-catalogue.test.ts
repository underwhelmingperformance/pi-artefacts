import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { ArtefactSummary } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { CatalogueCursorError, CataloguePage, CatalogueTextSnapshot } from "../../src/storage/artefact-catalogue.ts";
import { HeadTextLimitError } from "../../src/storage/catalogue-head-text.ts";
import { publishedManifest } from "../domain/storage-model-fixtures.ts";

const storageId = "11111111-1111-4111-8111-111111111111";
const origin = { sessionId: "session", workspaceId: "workspace" };
function summary(number: number): ArtefactSummary {
	const id = parseIdentifier("artefact", `artefact_00000000-0000-4000-8000-${String(number).padStart(12, "0")}`);
	assert.ok(id.ok);
	return {
		id: id.value,
		format: "html",
		title: `Title ${number}`,
		description: "Description",
		...origin,
		versionCount: 0,
	};
}
function page(input: unknown, order = [3, 1, 2]) {
	const selected = new CataloguePage(storageId, origin, input);
	for (const number of order) {
		selected.add(summary(number), `generation-${number}`);
	}
	return selected.finish();
}

describe("bounded catalogue text snapshots", () => {
	it("bounds eligible members without retaining out-of-scope summaries", () => {
		const selected = new CataloguePage(storageId, origin, { scope: "session", query: "body" });
		const snapshot = new CatalogueTextSnapshot(selected);
		for (let number = 1; number <= 256; number += 1) {
			snapshot.add(summary(number), `generation-${number}`);
		}
		expect(snapshot.entries).toStrictEqual(
			Array.from({ length: 256 }, (_, index) => ({ summary: summary(index + 1) })),
		);
		snapshot.add({ ...summary(257), sessionId: "other" }, "outside");
		expect(() => {
			snapshot.add(summary(258), "excess");
		}).toThrow(HeadTextLimitError);
	});

	it("reserves all six bundle descriptor reads and declared supporting bytes at the preflight boundary", () => {
		const selected = new CataloguePage(storageId, origin, { scope: "global", query: "body" });
		const [version] = publishedManifest().versions;
		const files = [{ path: "index.html", bytes: 0, mediaType: "text/html", sha256: "a".repeat(64) }];
		const admitHeads = (attachmentBytes: number) => {
			const snapshot = new CatalogueTextSnapshot(selected);
			// 46 heads at 22 MiB each leave exactly 12 MiB for declared authored files.
			for (let number = 1; number <= 45; number += 1) {
				snapshot.add(summary(number), String(number), { ...version, files });
			}
			snapshot.add(summary(46), "boundary", {
				...version,
				files: [
					...files,
					{
						path: "attachment.bin",
						bytes: attachmentBytes,
						mediaType: "application/octet-stream",
						sha256: "b".repeat(64),
					},
				],
			});
			return snapshot.entries;
		};
		const remainingBytes = 12 * 1024 * 1024;
		expect(admitHeads(remainingBytes)).toHaveLength(46);
		expect(() => admitHeads(remainingBytes + 1)).toThrow(HeadTextLimitError);
	});

	it("rejects unsafe declared arithmetic and oversized detached snapshots", () => {
		const selected = new CataloguePage(storageId, origin, { scope: "global", query: "body" });
		const [version] = publishedManifest().versions;
		expect(() => {
			new CatalogueTextSnapshot(selected).add(summary(1), "overflow", {
				...version,
				files: [
					{ path: "index.html", bytes: 0, mediaType: "text/html", sha256: "a".repeat(64) },
					{ path: "attachment", bytes: Number.MAX_SAFE_INTEGER, mediaType: "text/plain", sha256: "b".repeat(64) },
				],
			});
		}).toThrow(HeadTextLimitError);
		const snapshot = new CatalogueTextSnapshot(selected);
		expect(() => {
			for (let number = 1; number <= 64; number += 1) {
				snapshot.add({ ...summary(number), description: "x".repeat(65_536) }, String(number));
			}
		}).toThrow(HeadTextLimitError);
	});

	it("normalises query whitespace and binds text matches to persisted generation, not cache state", () => {
		const first = new CataloguePage(storageId, origin, { scope: "global", query: " BODY  text ", limit: 1 });
		first.add(summary(1), "one", "body text");
		first.add(summary(2), "two", "body text");
		const result = first.finish();
		assert.ok(result.nextCursor !== undefined);
		const second = new CataloguePage(storageId, origin, {
			scope: "global",
			query: " BODY  text ",
			cursor: result.nextCursor,
		});
		second.add(summary(1), "one", "body text");
		second.add(summary(2), "two", "body text");
		expect(second.finish()).toStrictEqual({ items: [summary(2)] });
	});
});

describe("artefact catalogue metadata pages", () => {
	it("returns ascending detached pages independent of native enumeration order and page size", () => {
		const first = page({ scope: "global", limit: 1 });
		assert.ok(first.nextCursor !== undefined);
		expect(first).toStrictEqual({ items: [summary(1)], nextCursor: first.nextCursor });
		expect(page({ scope: "global", limit: 1 }, [2, 3, 1])).toStrictEqual(first);
		expect(page({ scope: "global", limit: 2, cursor: first.nextCursor })).toStrictEqual({
			items: [summary(2), summary(3)],
		});
	});

	it.each([
		{ limit: 1, count: 1 },
		{ limit: 100, count: 100 },
	])("bounds detached result items by the selected page size %#", ({ limit, count }) => {
		const input = { scope: "global", limit };
		const order = Array.from({ length: 101 }, (_unused, index) => 101 - index);
		const result = page(input, order);
		expect(result).toStrictEqual({
			items: Array.from({ length: count }, (_unused, index) => summary(index + 1)),
			nextCursor: result.nextCursor,
		});
		expect(result.nextCursor).toBeTypeOf("string");
	});

	it("defaults to fifty metadata entries", () => {
		const result = page(
			{ scope: "global" },
			Array.from({ length: 51 }, (_unused, index) => index + 1),
		);
		expect(result.items).toStrictEqual(Array.from({ length: 50 }, (_unused, index) => summary(index + 1)));
		expect(result.nextCursor).toBeTypeOf("string");
	});

	it("binds the cursor to the complete metadata generation", () => {
		const first = page({ scope: "session", limit: 1, query: "Title" });
		assert.ok(first.nextCursor !== undefined);
		const next = new CataloguePage(storageId, origin, { scope: "session", query: "Title", cursor: first.nextCursor });
		next.add(summary(1), "changed generation");
		next.add(summary(2), "generation-2");
		next.add(summary(3), "generation-3");
		expect(() => next.finish()).toThrow(CatalogueCursorError);
	});

	it.each([
		{ after: "artefact_00000000-0000-4000-8000-000000000099" },
		{ after: "artefact_00000000-0000-4000-8000-000000000003" },
		{ generation: "0".repeat(64) },
	])("rejects an absent, terminal or stale continuation anchor %#", (change) => {
		const first = page({ scope: "global", limit: 1 });
		assert.ok(first.nextCursor !== undefined);
		const fields = cursorObject(first.nextCursor);
		const cursor = JSON.stringify({ ...fields, ...change });
		expect(() => page({ scope: "global", cursor })).toThrow(CatalogueCursorError);
	});

	it.each([
		{ scope: "global", query: "a".repeat(1025) },
		{ scope: "global", query: "£".repeat(513) },
		{ scope: "global", query: 1 },
		{ scope: "global", limit: 1.5 },
		{ scope: "global", limit: Number.NaN },
		{ scope: "global", limit: Number.POSITIVE_INFINITY },
		{ scope: "global", cursor: undefined, extra: true },
		Object.defineProperty({}, "scope", { enumerable: true, get: () => "global" }),
	])("rejects unchecked query, limit and object shapes %#", (input) => {
		expect(() => new CataloguePage(storageId, origin, input)).toThrow(InputValidationError);
	});

	it("binds workspace cursors to workspace provenance but does not give global cursors session authority", () => {
		const workspace = page({ scope: "workspace", limit: 1 });
		expect(
			() =>
				new CataloguePage(
					storageId,
					{ ...origin, workspaceId: "other" },
					{ scope: "workspace", cursor: workspace.nextCursor },
				),
		).toThrow(CatalogueCursorError);
		const global = page({ scope: "global", limit: 1 });
		const next = new CataloguePage(
			storageId,
			{ sessionId: "other", workspaceId: "other" },
			{ scope: "global", cursor: global.nextCursor },
		);
		for (const number of [1, 2, 3]) {
			next.add(summary(number), `generation-${number}`);
		}
		expect(next.finish()).toStrictEqual({ items: [summary(2), summary(3)] });
	});
});

function cursorObject(cursor: string): object {
	const value: unknown = JSON.parse(cursor);
	assert.ok(typeof value === "object" && value !== null);
	return value;
}
