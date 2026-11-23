import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import type { ArtefactManifest } from "../../src/domain/storage-model.ts";
import {
	PublishedContentUsageLimitError,
	PublishedContentUsageScan,
} from "../../src/storage/published-content-usage.ts";

const origin = { sessionId: "session", workspaceId: "workspace" };
function manifest(bytes: number, libraryBundleId = "a".repeat(64)): ArtefactManifest {
	const id = parseIdentifier("artefact", "artefact_00000000-0000-4000-8000-000000000001");
	assert.ok(id.ok);
	const ref = { artefactId: id.value, version: 1 };
	return {
		schemaVersion: 1,
		storageId: "11111111-1111-4111-8111-111111111111",
		id: id.value,
		revision: 1,
		format: "html",
		title: "Title",
		description: "Description",
		...origin,
		head: ref,
		publications: [],
		versions: [
			{
				ref,
				title: "Title",
				versionDescription: "Version",
				createdAt: "2026-01-01T00:00:00.000Z",
				sha256: "a".repeat(64),
				libraryBundleId,
				files: [{ path: "index.html", mediaType: "text/html", bytes, sha256: "a".repeat(64) }],
			},
		],
	};
}

describe("published content usage inventory accumulator", () => {
	it("fails atomically rather than returning an imprecise aggregate", () => {
		const scan = new PublishedContentUsageScan(origin, { scope: "global" });
		scan.add(manifest(Number.MAX_SAFE_INTEGER));
		expect(() => {
			scan.add(manifest(1));
		}).toThrow(StorageRecordError);
	});

	it.each([
		{ sessionId: "", workspaceId: "workspace" },
		{ sessionId: "session", workspaceId: "" },
	])("checks provenance even for global scope %#", (invalid) => {
		expect(() => new PublishedContentUsageScan(invalid, { scope: "global" })).toThrow(InputValidationError);
	});

	it("rejects too many distinct bundles, not additional references to the same bundle", () => {
		const scan = new PublishedContentUsageScan(origin, { scope: "global" });
		for (let index = 0; index < 32; index += 1) {
			const entry = manifest(1, index.toString(16).padStart(64, "0"));
			scan.add(entry);
			scan.add(entry);
		}
		expect(() => {
			scan.add(manifest(1));
		}).toThrow(PublishedContentUsageLimitError);
	});

	it("returns detached provenance without giving ownership to callers", async () => {
		const selected = { ...origin };
		const scan = new PublishedContentUsageScan(selected, { scope: "session" });
		selected.sessionId = "changed";
		scan.add(manifest(11));
		const result = await scan.finish(() => Promise.resolve(13));
		Object.assign(result.origin, { sessionId: "changed again" });
		await expect(scan.finish(() => Promise.resolve(13))).resolves.toStrictEqual({
			label: "Artefact content usage",
			scope: "session",
			origin,
			versionCount: 1,
			declaredPayloadBytes: 11,
			checkedLibraryBundleBytes: 13,
			checkedOperationJournalBytes: 0,
			unassignedOperationJournalBytes: 0,
			checkedAppDataStateBytes: 0,
		});
	});
});
