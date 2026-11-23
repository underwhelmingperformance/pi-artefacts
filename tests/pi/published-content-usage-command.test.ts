import { describe, expect, it } from "vitest";

import type { PublishedContentUsage } from "../../src/api/types.ts";
import { publishedContentUsageCommand } from "../../src/pi/published-content-usage-command.ts";
import type {
	PublishedContentUsageClient,
	PublishedContentUsageResult,
} from "../../src/pi/published-content-usage-command.ts";

const value: PublishedContentUsage = {
	label: "Artefact content usage",
	scope: "session",
	origin: { sessionId: "session", workspaceId: "workspace" },
	draftCount: 1,
	checkedDraftPayloadBytes: 11,
	versionCount: 2,
	declaredPayloadBytes: 25,
	checkedLibraryBundleBytes: 13,
	checkedOperationJournalBytes: 17,
	unassignedOperationJournalBytes: 0,
	checkedAppDataStateBytes: 23,
};
function withoutAppDataTotal(): PublishedContentUsage {
	const report = { ...value };
	Reflect.deleteProperty(report, "checkedAppDataStateBytes");
	return report;
}

function fixture(read: PublishedContentUsageClient["publishedContentUsage"] = () => Promise.resolve(value)) {
	const state = { active: true, disposed: false };
	const calls: Parameters<PublishedContentUsageClient["publishedContentUsage"]>[] = [];
	const results: PublishedContentUsageResult[] = [];
	const { signal } = new AbortController();
	const client: PublishedContentUsageClient = {
		signal,
		isOriginActive: () => state.active,
		publishedContentUsage: (...args) => {
			calls.push(args);
			return read(...args);
		},
		dispose: () => {
			state.disposed = true;
		},
	};
	const run = (args = "", ui?: Parameters<typeof publishedContentUsageCommand>[3]) =>
		publishedContentUsageCommand(
			args,
			() => client,
			(result) => {
				results.push(result);
			},
			ui,
		);
	return { state, calls, results, run, signal };
}

describe("published content usage native presentation boundary", () => {
	it.each(["session", "workspace", "global"] as const)(
		"accepts the same JSON scope syntax as list: %s",
		async (scope) => {
			const selected = { ...value, scope };
			const host = fixture(() => Promise.resolve(selected));
			await host.run(JSON.stringify({ scope }));
			expect({ results: host.results, calls: host.calls, state: host.state }).toStrictEqual({
				results: [{ schemaVersion: 1, ok: true, action: "published-content-usage", value: selected }],
				calls: [[{ scope }, { signal: host.signal }]],
				state: { active: true, disposed: true },
			});
		},
	);

	it("labels the application data total and its provenance in TUI mode", async () => {
		const host = fixture();
		const messages: string[] = [];
		await host.run("", {
			notify: (message) => {
				messages.push(message);
			},
		});
		const [message] = messages;
		expect(message?.split("\n")).toStrictEqual(
			expect.arrayContaining([
				"Checked canonical application data bytes (including receipts): 23",
				"Application data bytes use the artefact's checked birth origin, not its current binding or latest publication.",
			]),
		);
		expect(host.results).toStrictEqual([]);
	});

	it.each([
		{ ...value, draftCount: 0 },
		{ ...value, draftCount: 0.5 },
		{ ...value, checkedDraftPayloadBytes: -1 },
		{ ...value, checkedDraftPayloadBytes: Number.MAX_SAFE_INTEGER + 1 },
		{ ...value, declaredPayloadBytes: -1 },
		{ ...value, declaredPayloadBytes: Number.POSITIVE_INFINITY },
		{ ...value, versionCount: 0 },
		{ ...value, versionCount: 0, declaredPayloadBytes: 0 },
		{ ...value, versionCount: 0, declaredPayloadBytes: 0, checkedLibraryBundleBytes: 0 },
		{ ...value, checkedLibraryBundleBytes: -1 },
		{ ...value, checkedLibraryBundleBytes: 0.5 },
		{ ...value, checkedLibraryBundleBytes: Number.MAX_SAFE_INTEGER + 1 },
		{ ...value, checkedOperationJournalBytes: -1 },
		{ ...value, checkedOperationJournalBytes: Number.MAX_SAFE_INTEGER + 1 },
		{ ...value, unassignedOperationJournalBytes: 1 },
		withoutAppDataTotal(),
		{ ...value, checkedAppDataStateBytes: -1 },
		{ ...value, checkedAppDataStateBytes: Number.MAX_SAFE_INTEGER + 1 },
		{ ...value, scope: "workspace" },
	] as const)("rejects malformed service output rather than presenting a plausible total %#", async (invalid) => {
		const host = fixture(() => Promise.resolve(invalid));
		await host.run();
		expect({ results: host.results, disposed: host.state.disposed }).toStrictEqual({
			results: [
				{
					schemaVersion: 1,
					ok: false,
					error: {
						code: "unavailable",
						message: "Artefact content usage could not be read. No zero total has been substituted.",
					},
				},
			],
			disposed: true,
		});
	});

	it.each([18, 0.5])("rejects an invalid global unassigned journal total of %s", async (unassigned) => {
		const host = fixture(() =>
			Promise.resolve({ ...value, scope: "global", unassignedOperationJournalBytes: unassigned }),
		);
		await host.run('{"scope":"global"}');
		expect(host.results).toStrictEqual([
			{
				schemaVersion: 1,
				ok: false,
				error: {
					code: "unavailable",
					message: "Artefact content usage could not be read. No zero total has been substituted.",
				},
			},
		]);
	});

	it.each([false, true])(
		"discards a delayed result or failure after origin revocation (failure: %s)",
		async (failure) => {
			const read = Promise.withResolvers<PublishedContentUsage>();
			const host = fixture(() => read.promise);
			const pending = host.run();
			host.state.active = false;
			settle(read, failure);
			await pending;
			expect({ results: host.results, state: host.state }).toStrictEqual({
				results: [],
				state: { active: false, disposed: true },
			});
		},
	);
});

function settle(
	read: Readonly<ReturnType<typeof Promise.withResolvers<PublishedContentUsage>>>,
	failure: boolean,
): void {
	if (failure) {
		read.reject(new Error("Read failed"));
		return;
	}
	read.resolve(value);
}
