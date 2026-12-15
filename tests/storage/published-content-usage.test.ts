import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { PublishedContentUsageScan } from "../../src/storage/published-content-usage.ts";
import { publishedVersion } from "../domain/storage-model-fixtures.ts";

const origin = { sessionId: "session", workspaceId: "workspace" };

function usageEntry(bytes: number, libraryBundleId = "a".repeat(64)) {
	const version = publishedVersion();
	const [file] = version.files;
	return { ...origin, versions: [{ ...version, libraryBundleId, files: [{ ...file, bytes }] }] };
}

describe("published content usage inventory accumulator", () => {
	it("fails atomically rather than returning an imprecise aggregate", () => {
		const scan = new PublishedContentUsageScan(origin, { scope: "global" });
		scan.add(usageEntry(Number.MAX_SAFE_INTEGER));
		expect(() => {
			scan.add(usageEntry(1));
		}).toThrow(StorageRecordError);
	});

	it.each([
		{ sessionId: "", workspaceId: "workspace" },
		{ sessionId: "session", workspaceId: "" },
	])("checks provenance even for global scope %#", (invalid) => {
		expect(() => new PublishedContentUsageScan(invalid, { scope: "global" })).toThrow(InputValidationError);
	});

	it("counts each distinct bundle once across repeated references", async () => {
		const scan = new PublishedContentUsageScan(origin, { scope: "global" });
		const ids = Array.from({ length: 33 }, (_, index) => index.toString(16).padStart(64, "0"));
		for (const id of ids) {
			const entry = usageEntry(1, id);
			scan.add(entry);
			scan.add(entry);
		}
		const checked: string[] = [];
		const usage = await scan.finish((id) => {
			checked.push(id);
			return Promise.resolve(3);
		});
		expect(checked.toSorted()).toStrictEqual(ids);
		expect(usage).toStrictEqual({
			label: "Artefact content usage",
			scope: "global",
			origin,
			versionCount: 66,
			declaredPayloadBytes: 66,
			checkedLibraryBundleBytes: 99,
			checkedOperationJournalBytes: 0,
			unassignedOperationJournalBytes: 0,
			checkedAppDataStateBytes: 0,
		});
	});

	it("returns detached provenance without giving ownership to callers", async () => {
		const selected = { ...origin };
		const scan = new PublishedContentUsageScan(selected, { scope: "session" });
		selected.sessionId = "changed";
		scan.add(usageEntry(11));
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
