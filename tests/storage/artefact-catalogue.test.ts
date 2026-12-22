import assert from "node:assert/strict";

import pMap from "p-map";
import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { ArtefactSummary } from "../../src/api/types.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { AuthoringService } from "../../src/service/authoring-service.ts";
import {
	CatalogueCursorError,
	CataloguePage,
	readCatalogue,
	searchCatalogue,
	readCatalogueUsageInventory,
} from "../../src/storage/artefact-catalogue.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { PublishedContentUsageScan } from "../../src/storage/published-content-usage.ts";
import { createInput, createProposal, CreateProtocol } from "./binding-create-fixtures.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { withReferenceStore, seedReferenceVersion } from "./retained-reference-fixtures.ts";

const storageId = "11111111-1111-4111-8111-111111111111";
const generation = "a".repeat(64);
const origin = { sessionId: "session", workspaceId: "workspace" };
function summary(number: number, title = `Title ${number}`): ArtefactSummary {
	const id = parseIdentifier("artefact", `artefact_00000000-0000-4000-8000-${String(number).padStart(12, "0")}`);
	assert.ok(id.ok);
	return {
		id: id.value,
		format: "html",
		title,
		description: "Description",
		...origin,
		versionCount: 0,
	};
}
function page(input: unknown, order = [3, 1, 2]) {
	const selected = new CataloguePage(storageId, origin, input);
	for (const number of order) {
		selected.add(summary(number));
	}
	return selected.finish(generation);
}

describe("catalogue text search", () => {
	it("rejects a cursor from a different search mode", () => {
		const input = { scope: "global", query: "title", limit: 1 };
		const metadata = { interactive: true, search: "metadata" } as const;
		const first = new CataloguePage(storageId, origin, input, metadata);
		first.add(summary(1));
		first.add(summary(2));
		const { nextCursor } = first.finish(generation);
		assert.ok(nextCursor !== undefined);
		const next = { ...input, cursor: nextCursor };
		expect(() => new CataloguePage(storageId, origin, next, { interactive: true, search: "all" })).toThrow(
			CatalogueCursorError,
		);
	});

	it.each(["metadata", "all"] as const)("pages backwards over matches in %s search", (search) => {
		const query = { scope: "session", query: "match", limit: 2 };
		const select = (continuation: { readonly cursor?: string } = {}) => {
			const input = { ...query, ...continuation };
			const selected = new CataloguePage(storageId, origin, input, { interactive: true, search });
			for (const entry of [
				summary(4),
				summary(7, "Match"),
				summary(5, "Match"),
				summary(1, "Match"),
				summary(8),
				summary(3, "Match"),
				summary(9, "Match"),
			]) {
				selected.add(entry);
			}
			return selected.finish(generation);
		};
		const first = select();
		assert.ok(first.nextCursor !== undefined);
		const middle = select({ cursor: first.nextCursor });
		assert.ok(middle.nextCursor !== undefined);
		assert.ok(middle.previousCursor !== undefined);
		expect(() => new CataloguePage(storageId, origin, { ...query, cursor: middle.previousCursor })).toThrow(
			CatalogueCursorError,
		);
		const last = select({ cursor: middle.nextCursor });
		assert.ok(last.previousCursor !== undefined);
		expect([first, middle, last]).toStrictEqual([
			{ items: [summary(1, "Match"), summary(3, "Match")], nextCursor: first.nextCursor },
			{
				items: [summary(5, "Match"), summary(7, "Match")],
				previousCursor: middle.previousCursor,
				nextCursor: middle.nextCursor,
			},
			{ items: [summary(9, "Match")], previousCursor: last.previousCursor },
		]);
		expect([select({ cursor: last.previousCursor }), select({ cursor: middle.previousCursor })]).toStrictEqual([
			middle,
			first,
		]);
	});

	it("normalises query whitespace and binds text matches to persisted generation, not cache state", () => {
		const first = new CataloguePage(storageId, origin, { scope: "global", query: " BODY  text ", limit: 1 });
		first.add(summary(1), "body text");
		first.add(summary(2), "body text");
		const result = first.finish(generation);
		assert.ok(result.nextCursor !== undefined);
		const second = new CataloguePage(storageId, origin, {
			scope: "global",
			query: " BODY  text ",
			cursor: result.nextCursor,
		});
		second.add(summary(1), "body text");
		second.add(summary(2), "body text");
		expect(second.finish(generation)).toStrictEqual({ items: [summary(2)] });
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

	it("binds the cursor to the catalogue generation", () => {
		const first = page({ scope: "session", limit: 1, query: "Title" });
		assert.ok(first.nextCursor !== undefined);
		const next = new CataloguePage(storageId, origin, { scope: "session", query: "Title", cursor: first.nextCursor });
		next.add(summary(1));
		next.add(summary(2));
		next.add(summary(3));
		expect(() => next.finish("b".repeat(64))).toThrow(CatalogueCursorError);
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
			next.add(summary(number));
		}
		expect(next.finish(generation)).toStrictEqual({ items: [summary(2), summary(3)] });
	});
});

function cursorObject(cursor: string): object {
	const value: unknown = JSON.parse(cursor);
	assert.ok(typeof value === "object" && value !== null);
	return value;
}

describe("committed SQLite catalogue", () => {
	it("finds matches on every page of a catalogue with more than 256 artefacts", async () => {
		await withReferenceStore(async (root) => {
			const expected = Array.from({ length: 257 }, (_, index) => summary(index + 1, "Title"));
			await root.run(async (scope) => {
				const store = root.publications(scope);
				await pMap(
					expected,
					async ({ id: artefactId }) => {
						const id = draftIdentifier("binding", `binding_${crypto.randomUUID()}`);
						const proposal = createProposal({ id, artefactId }, root.identity.storageId);
						const reserved = await store.reserveCreate(proposal);
						await store.commitCreate(reserved, { revision: 1, signal: undefined, validate: () => true });
					},
					{ concurrency: 1 },
				);
			});
			const service = new AuthoringService(root);
			const context = { ...origin, signal: new AbortController().signal };
			const selection = { scope: "session", query: "title", limit: 100 };
			const first = await service.list(context, selection);
			assert.ok(first.nextCursor !== undefined);
			const second = await service.list(context, { ...selection, cursor: first.nextCursor });
			assert.ok(second.nextCursor !== undefined);
			const last = await service.list(context, { ...selection, cursor: second.nextCursor });
			expect([first.items, second.items, last]).toStrictEqual([
				expected.slice(0, 100),
				expected.slice(100, 200),
				{ items: expected.slice(200) },
			]);
		});
	});

	it("continues past a full database page and counts receipts beyond the cleanup record byte limit", async () => {
		await withReferenceStore(async (root) => {
			const limits = { recordBytes: 1 };
			const creates = new BindingCreates(root, new CreateProtocol(), { operationLimits: limits });
			await root.run(async (scope) => {
				const created = await pMap(
					Array.from({ length: 101 }, () => createInput()),
					(input) => creates.createRecord(input, scope),
					{ concurrency: 1 },
				);
				const expected = created
					.map(({ result }) => ({ id: result.binding.artefactId, ...result.initialArtefact, versionCount: 0 }))
					.toSorted((left, right) => left.id.localeCompare(right.id));
				const select = (input: unknown) =>
					readCatalogue(root, new CataloguePage(root.identity.storageId, origin, input), scope);
				const first = await select({ scope: "global", limit: 100 });
				assert.ok(first.nextCursor !== undefined);
				expect(first).toStrictEqual({ items: expected.slice(0, 100), nextCursor: first.nextCursor });
				await expect(select({ scope: "global", cursor: first.nextCursor })).resolves.toStrictEqual({
					items: expected.slice(100),
				});
				const bytes = created.reduce(
					(total, { operation }) => total + new CatalogueReceipt(root, operation).bytes(),
					0,
				);
				let observed = 0;
				await readCatalogueUsageInventory(
					root,
					new PublicationNamespace(root, limits),
					{
						published: () => {
							throw new Error("Unexpected publication");
						},
						operationUsage: (_sessionId, size) => {
							observed += size;
						},
					},
					scope,
				);
				expect(observed).toBe(bytes);
				await creates.createRecord(createInput(), scope);
				await expect(select({ scope: "global", cursor: first.nextCursor })).rejects.toBeInstanceOf(
					CatalogueCursorError,
				);
			});
		});
	});

	it("uses the committed head for metadata and text when a later version is installed", async () => {
		await withReferenceStore(async (root) => {
			const { version, operation } = await seedReferenceVersion(root);
			const pending = await seedReferenceVersion(root, "pending", "installed");
			await root.run(async (scope) => {
				const store = root.publications(scope);
				const published = await store.publishedReference(version.ref);
				assert.ok(published);
				const expected = {
					...published.initialArtefact,
					id: version.ref.artefactId,
					head: version.ref,
					title: version.title,
					versionCount: 1,
				};
				const metadata = new CataloguePage(root.identity.storageId, origin, { scope: "global" });
				await expect(readCatalogue(root, metadata, scope)).resolves.toStrictEqual({ items: [expected] });
				const text = new CataloguePage(root.identity.storageId, origin, { scope: "global", query: "head" });
				const revision = await store.catalogueGeneration();
				const visited: unknown[] = [];
				await searchCatalogue(root, text, scope, revision, (selected) => {
					visited.push(selected);
					return Promise.resolve("head");
				});
				expect({ visited, result: text.finish(revision) }).toStrictEqual({
					visited: [version],
					result: { items: [expected] },
				});
				const usage = new PublishedContentUsageScan(origin, { scope: "workspace" });
				await readCatalogueUsageInventory(
					root,
					new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS),
					{
						published: (entry) => {
							usage.add(entry);
						},
						operationUsage: (sessionId, bytes, workspaceId) => {
							usage.addOperation(sessionId, bytes, workspaceId);
						},
					},
					scope,
				);
				await expect(usage.finish(() => Promise.resolve(8))).resolves.toStrictEqual({
					label: "Artefact content usage",
					scope: "workspace",
					origin,
					versionCount: 1,
					declaredPayloadBytes: 8,
					checkedLibraryBundleBytes: 8,
					checkedOperationJournalBytes:
						new CatalogueReceipt(root, operation).bytes() + new CatalogueReceipt(root, pending.operation).bytes(),
					unassignedOperationJournalBytes: 0,
					checkedAppDataStateBytes: 0,
				});
			});
		});
	});
});
