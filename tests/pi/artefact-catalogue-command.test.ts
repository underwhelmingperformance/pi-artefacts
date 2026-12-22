import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { ArtefactSummary, VersionInfo } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { catalogueCommand as presentCatalogueCommand } from "../../src/pi/artefact-catalogue-command.ts";
import type { CatalogueClient, CatalogueResult } from "../../src/pi/artefact-catalogue-command.ts";
import { AuthoringAdmissionError } from "../../src/service/authoring-service.ts";
import type { GalleryEntry, GalleryQuery } from "../../src/service/gallery-reads.ts";
import { CatalogueCursorError } from "../../src/storage/artefact-catalogue.ts";
import { HeadTextEvidenceError, HeadTextLimitError } from "../../src/storage/catalogue-head-text.ts";
import type { VersionHistory } from "../../src/storage/version-pages.ts";
import { VersionCursorError } from "../../src/storage/version-pages.ts";
import { nativeCatalogueViewport } from "../harness/pi-native-catalogue-viewport.ts";
import { nativeSelector } from "../harness/pi-native-selector.ts";

async function catalogueCommand(
	args: string,
	resolve: () => CatalogueClient,
	ui?: Parameters<typeof presentCatalogueCommand>[3],
): Promise<CatalogueResult | undefined> {
	let result: CatalogueResult | undefined = undefined;
	await presentCatalogueCommand(
		args,
		resolve,
		(value) => {
			result = value;
		},
		ui,
	);
	return result;
}

function client(
	list: CatalogueClient["list"] = () => Promise.resolve({ items: [] }),
	versions: (input: GalleryQuery) => Promise<VersionHistory> = () => Promise.resolve({ items: [] }),
	columns = 80,
) {
	const controller = new AbortController();
	const state = { disposed: false, inputs: [] as unknown[] };
	const versionReads: { readonly input: unknown; readonly options: unknown }[] = [];
	const origin = { active: true };
	return {
		state,
		versionReads,
		controller,
		origin,
		value: {
			signal: controller.signal,
			sessionId: "session",
			isOriginActive: () => origin.active,
			list: (input: unknown) => {
				state.inputs.push(input);
				return list(input);
			},
			columns: () => columns,
			browse: async (input: GalleryQuery, options?: unknown) => {
				if (input.artefactId === undefined) {
					state.inputs.push(input);
					return { kind: "listing", catalogue: await list(input) } as const;
				}
				versionReads.push({ input, options });
				return { kind: "detail", artefact: publishedSummary(), versions: await versions(input) } as const;
			},
			dispose: () => {
				state.disposed = true;
				controller.abort();
			},
		},
	};
}

function dialogs(choices: readonly (string | undefined)[], queries: readonly (string | undefined)[] = []) {
	const selections = [...choices];
	const inputs = [...queries];
	const notifications: { readonly message: string; readonly type: string | undefined }[] = [];
	const calls: { readonly title: string; readonly options: readonly string[] }[] = [];
	const signals: (AbortSignal | undefined)[] = [];
	const value: Pick<ExtensionUIContext, "select" | "input" | "notify"> = {
		select: (title, options, opts) => {
			calls.push({ title, options });
			signals.push(opts?.signal);
			return Promise.resolve(selections.shift());
		},
		input: (_title, _placeholder, opts) => {
			signals.push(opts?.signal);
			return Promise.resolve(inputs.shift());
		},
		notify: (message, type) => {
			notifications.push({ message, type });
		},
	};
	return { value, calls, signals, notifications };
}

const actions = ["Search", "Change scope", "Refresh", "Close"];
const branchHint = "See branch selections in /artefacts";
const sessionTitle = `Library · Created in this session\n${branchHint}`;
const workspaceTitle = `Library · Created in this workspace\n${branchHint}`;
const draftHint = "Choose a draft to see how to resume.";
const draftDetails =
	"Details · PgUp/PgDn to scroll\nThis session. Use /tree if you need to find the branch. Ask Pi to continue the draft there.";
const emptyTitle = `${sessionTitle}\nNo artefacts yet.`;

function summary(): ArtefactSummary {
	const parsed = parseIdentifier("artefact", "artefact_00000000-0000-4000-8000-000000000001");
	assert.ok(parsed.ok);
	return {
		id: parsed.value,
		format: "html",
		title: "Example",
		description: "Description",
		workspaceId: "workspace",
		sessionId: "session",
		versionCount: 0,
	};
}

function versionInfo(version = 1): VersionInfo {
	return {
		ref: { artefactId: summary().id, version },
		title: "Earlier title",
		versionDescription: "Earlier description",
		createdAt: "2026-01-02T03:04:05.000Z",
		files: [{ path: "index.html", mediaType: "text/html", bytes: 11, sha256: "1".repeat(64) }],
		sha256: "2".repeat(64),
		libraryBundleId: "3".repeat(64),
	};
}

function otherVersionInfo(): VersionInfo {
	const otherArtefact = parseIdentifier("artefact", "artefact_00000000-0000-4000-8000-000000000002");
	assert.ok(otherArtefact.ok);
	return { ...versionInfo(), ref: { artefactId: otherArtefact.value, version: 1 } };
}

function solarResult(day: string): GalleryEntry {
	const id = parseIdentifier("artefact", `artefact_00000000-0000-4000-8000-0000000000${day}`);
	assert.ok(id.ok);
	return {
		...summary(),
		id: id.value,
		head: { artefactId: id.value, version: 1 },
		versionCount: 1,
		title: "Solar eclipse",
		publishedAt: `2026-02-${day}T04:05:01.123Z`,
		passage: "The solar corona",
	};
}

function publishedSummary(): ArtefactSummary {
	const item = summary();
	return { ...item, head: { artefactId: item.id, version: 7 }, versionCount: 7 };
}

type SelectorState = "unpublished" | "published" | "empty";
const selectorStates: readonly SelectorState[] = ["unpublished", "published", "empty"];

function selectorItems(state: SelectorState): readonly ArtefactSummary[] {
	const item = summary();
	return Array.from({ length: state === "empty" ? 0 : 20 }, (_, index) => ({
		...item,
		title: `${index + 1}: ${"界".repeat(100)}`,
		...(state === "published"
			? { head: { artefactId: item.id, version: Number.MAX_SAFE_INTEGER }, versionCount: Number.MAX_SAFE_INTEGER }
			: {}),
	}));
}

function labelNumber(label: string): number {
	return Number(label.split(".")[0]);
}

describe("artefact catalogue command", () => {
	it.each(["session", "workspace", "global"])("returns a bounded checked %s metadata page", async (scope) => {
		const source = client();
		await expect(
			catalogueCommand(JSON.stringify({ scope, query: "multi word" }), () => source.value),
		).resolves.toStrictEqual({
			schemaVersion: 1,
			ok: true,
			action: "list",
			selection: { scope, query: "multi word" },
			value: { items: [] },
		});
		expect(source.state).toStrictEqual({ disposed: true, inputs: [{ scope, query: "multi word", limit: 20 }] });
	});

	it.each([
		"{",
		'"global"',
		'{"scope":"branch"}',
		'{"limit":100}',
		'{"versionCursor":"unsupported"}',
		'{"query":1}',
		JSON.stringify({ query: "é".repeat(513) }),
		'{"cursor":""}',
	])("rejects invalid input before admission: %s", async (args) => {
		const source = client();
		const result = await catalogueCommand(args, () => source.value);
		expect(result).toStrictEqual({
			schemaVersion: 1,
			ok: false,
			error: {
				code: "invalid_input",
				message: "Use /artefacts list [JSON object with scope, query and cursor]; query is at most 1024 UTF-8 bytes.",
			},
		});
		expect(source.state).toStrictEqual({ disposed: false, inputs: [] });
	});

	it("suggests a literal workspace search after malformed list JSON in Pi", async () => {
		const ui = dialogs([]);
		await catalogueCommand("{", () => client().value, ui.value);
		expect(ui.notifications).toStrictEqual([
			{
				message:
					"Use /artefacts open for a literal workspace search of up to 1024 UTF-8 bytes. /artefacts list accepts a JSON object with scope, query and cursor.",
				type: "error",
			},
		]);
	});

	it("reports bounded text work as unavailable with an actionable message, not an empty page", async () => {
		const error = new HeadTextLimitError();
		const source = client(() => Promise.reject(error));
		await expect(catalogueCommand('{"query":"body"}', () => source.value)).resolves.toStrictEqual({
			schemaVersion: 1,
			ok: false,
			error: { code: "unavailable", message: error.message },
		});
		expect(source.state).toStrictEqual({ disposed: true, inputs: [{ scope: "session", query: "body", limit: 20 }] });
	});

	it("retries a limited search from the first page with the same scope and query", async () => {
		const selection = { scope: "workspace", query: "Example" };
		const first = { ...selection, cursor: "previous" };
		const retry = { ...selection, search: "metadata" };
		const source = client(
			vi
				.fn<CatalogueClient["list"]>()
				.mockRejectedValueOnce(new HeadTextLimitError())
				.mockResolvedValue({ items: [summary()] }),
		);
		const ui = dialogs(["Search titles and descriptions", "Refresh", "Close"]);
		await catalogueCommand(JSON.stringify(first), () => source.value, ui.value);
		expect(source.state).toStrictEqual({ disposed: true, inputs: [first, retry, retry] });
		const results = {
			title: `${workspaceTitle}\nTitles and descriptions only\nSearch · Example\n${draftHint}`,
			options: ["1. Example · Draft · This session", "Include page text", ...actions],
		};
		expect(ui.calls).toStrictEqual([
			{
				title: "Page text search exceeded its limit.\nThis workspace · Example",
				options: ["Search titles and descriptions", "Close"],
			},
			results,
			results,
		]);
	});

	it("keeps the query, scope and search mode when returning to the previous page", async () => {
		const selection = { scope: "workspace", query: "Example" };
		const retry = { ...selection, search: "metadata" };
		const first = { items: [summary()], nextCursor: "next" };
		const second = { items: [{ ...summary(), title: "Example 2" }], previousCursor: "previous" };
		const source = client(
			vi
				.fn<CatalogueClient["list"]>()
				.mockRejectedValueOnce(new HeadTextLimitError())
				.mockResolvedValueOnce(first)
				.mockResolvedValueOnce(second)
				.mockResolvedValueOnce(first),
		);
		const ui = dialogs(["Search titles and descriptions", "Next page", "Previous page", "Close"]);
		await catalogueCommand(JSON.stringify(selection), () => source.value, ui.value);
		expect(source.state).toStrictEqual({
			disposed: true,
			inputs: [selection, retry, { ...retry, cursor: "next" }, { ...retry, cursor: "previous" }],
		});
		const options = ["1. Example · Draft · This session", "Next page", "Include page text", ...actions];
		expect(ui.calls.map((call) => call.options)).toStrictEqual([
			["Search titles and descriptions", "Close"],
			options,
			["1. Example 2 · Draft · This session", "Previous page", "Include page text", ...actions],
			options,
		]);
	});

	it("reports missing page evidence without offering a metadata retry", async () => {
		const source = client(() => Promise.reject(new HeadTextEvidenceError(new Error("Missing page"))));
		const ui = dialogs([]);
		await catalogueCommand('{"query":"Example"}', () => source.value, ui.value);
		expect({ calls: ui.calls, notifications: ui.notifications }).toStrictEqual({
			calls: [],
			notifications: [{ type: "error", message: "Pi could not read the library. Try again later." }],
		});
	});

	it("distinguishes stale pages and disposes its client", async () => {
		const source = client(() => Promise.reject(new CatalogueCursorError()));
		await expect(catalogueCommand('{"cursor":"old"}', () => source.value)).resolves.toStrictEqual({
			schemaVersion: 1,
			ok: false,
			error: { code: "stale_cursor", message: "Catalogue changed or cursor is invalid. Refresh without a cursor." },
		});
		expect(source.state.disposed).toBe(true);
	});

	it.each([
		{
			lookup: "unavailable",
			label: "The sol… eclipse · v7 · Access unknown",
			passage: "… Solar C…",
			access: { prepareReviews: () => () => Promise.reject(new Error("Cannot read branch selection")) },
			heading: "Details · PgUp/PgDn to scroll\nPi could not check comment access. You can still open v7 read-only.",
		},
		{
			lookup: "read-only",
			label: "The sola…r eclipse · v7 · Read-only",
			passage: "…he Solar Co…",
			access: {},
			heading: "Details · PgUp/PgDn to scroll",
		},
	])(
		"fits a full search result in 90 columns and opens it with $lookup comment access",
		async ({ access, heading, label, passage }) => {
			const item: GalleryEntry = {
				...publishedSummary(),
				title: "The solar corona during a total solar eclipse",
				workspaceId: "/projects/astronomy",
				publishedAt: "2026-01-02T03:04:05.012Z",
				passage: "The Solar Corona is visible during totality.",
			};
			const id = otherVersionInfo().ref.artefactId;
			const source = client(
				() =>
					Promise.resolve({
						items: [
							item,
							{ ...item, id, head: { artefactId: id, version: 7 }, publishedAt: "2026-01-02T03:04:05.013Z" },
						],
					}),
				undefined,
				90,
			);
			const first = `1. ${label} · 2026-01-02 03:04:05.012 UTC · “${passage}”`;
			const ui = dialogs([first, "Open v7 read-only"]);
			const opened: unknown[] = [];
			await catalogueCommand(
				'{"query":"solar","scope":"global"}',
				() => ({
					...source.value,
					...access,
					openVersion: (ref) => {
						opened.push(ref);
						return Promise.resolve();
					},
				}),
				ui.value,
			);
			expect({
				labels: ui.calls[0]?.options,
				heading: ui.calls[1]?.title,
				notifications: ui.notifications,
				opened,
			}).toStrictEqual({
				heading,
				labels: [first, `2. ${label} · 2026-01-02 03:04:05.013 UTC · “${passage}”`, ...actions],
				notifications: [
					{
						type: "info",
						message: `${item.title} · v7
Description
“${item.passage}”
7 published versions · 2026-01-02 03:04:05.012 UTC
Workspace · /projects/astronomy`,
					},
				],
				opened: [item.head],
			});
		},
	);

	it.each([
		{ columns: 64, match: { passage: "Solar" }, suffix: " · “Solar”" },
		{ columns: 70, match: {}, suffix: "" },
	])("distinguishes same-day results by the second at $columns columns", async ({ columns, match, suffix }) => {
		const first: GalleryEntry = {
			...summary(),
			head: versionInfo().ref,
			versionCount: 1,
			title: "Solar eclipse",
			publishedAt: "2026-02-03T04:05:01.123Z",
			...match,
		};
		const head = otherVersionInfo().ref;
		const items = [first, { ...first, id: head.artefactId, head, publishedAt: "2026-02-03T04:05:02.123Z" }];
		const source = client(() => Promise.resolve({ items }), undefined, columns);
		const ui = dialogs(["Close"]);
		await catalogueCommand('{"query":"solar"}', () => source.value, ui.value);
		expect(ui.calls[0]?.options).toStrictEqual([
			`1. Solar eclipse · v1 · 2026-02-03 04:05:01 UTC${suffix}`,
			`2. Solar eclipse · v1 · 2026-02-03 04:05:02 UTC${suffix}`,
			...actions,
		]);
	});

	it.each([
		{ title: "Sun", label: "Sun", passage: "Solar", suffix: " · “Solar”" },
		{ title: "Solar eclipse", label: "Solar eclipse", passage: "The solar corona", suffix: "" },
		{ title: "Solar eclipse 2026", label: "Solar eclipse …", passage: "The solar corona", suffix: "" },
	])("keeps distinguishing dates for $title in 40 columns", async ({ title, label, passage, suffix }) => {
		const first = {
			...summary(),
			head: versionInfo().ref,
			versionCount: 1,
			title,
			publishedAt: "2026-02-01T04:05:01.123Z",
			passage,
		};
		const head = otherVersionInfo().ref;
		const items = [first, { ...first, id: head.artefactId, head, publishedAt: "2026-02-02T04:05:01.123Z" }];
		const source = client(() => Promise.resolve({ items }), undefined, 40);
		const ui = dialogs(["Close"]);
		await catalogueCommand('{"query":"solar"}', () => source.value, ui.value);
		expect(ui.calls[0]?.options).toStrictEqual([
			`1. ${label} · v1 · 2026-02-01${suffix}`,
			`2. ${label} · v1 · 2026-02-02${suffix}`,
			...actions,
		]);
	});

	it.each([
		{
			columns: 40,
			secondDay: "02",
			a: "Solar eclipse",
			b: "Solar eclipse",
			firstLabel: "Solar eclipse · v1 · 2026-02-01",
			secondLabel: "Solar eclipse · v1 · 2026-02-02",
		},
		{
			columns: 50,
			secondDay: "01",
			a: "Observation at site A during the eclipse",
			b: "Observation at site B during the eclipse",
			firstLabel: "Observation at site A du… · v1 · 2026-02-01",
			secondLabel: "Observation at site B du… · v1 · 2026-02-01",
		},
	])(
		"keeps distinguishing titles and dates beside comment access in $columns columns",
		async ({ columns, secondDay, a, b, firstLabel, secondLabel }) => {
			const first = {
				...summary(),
				head: versionInfo().ref,
				versionCount: 1,
				title: a,
				publishedAt: "2026-02-01T04:05:01.123Z",
				passage: "The solar corona",
			};
			const head = otherVersionInfo().ref;
			const items = [
				first,
				{ ...first, title: b, id: head.artefactId, head, publishedAt: `2026-02-${secondDay}T04:05:02.123Z` },
			];
			const source = client(() => Promise.resolve({ items }), undefined, columns);
			const ui = dialogs(["Close"]);
			await catalogueCommand(
				'{"query":"solar"}',
				() => ({
					...source.value,
					openVersion: () => Promise.resolve(),
					prepareReviews: () => () => Promise.resolve("Read-only"),
				}),
				ui.value,
			);
			expect(ui.calls).toStrictEqual([
				{
					title: `${sessionTitle}\nSearch · solar\nPublished · Read-only · History`,
					options: [`1. ${firstLabel}`, `2. ${secondLabel}`, ...actions],
				},
			]);
		},
	);

	it("shows dates and mixed comment access together in Pi’s 40-column selector", async () => {
		const items = [solarResult("01"), solarResult("02"), solarResult("03")];
		const source = client(() => Promise.resolve({ items }), undefined, 40);
		const ui = dialogs(["Close"]);
		const check = vi
			.fn<ReturnType<NonNullable<CatalogueClient["prepareReviews"]>>>()
			.mockResolvedValueOnce("Read-only")
			.mockResolvedValueOnce("Read-only")
			.mockResolvedValueOnce(() => Promise.resolve());
		await catalogueCommand(
			'{"query":"solar"}',
			() => ({ ...source.value, openVersion: () => Promise.resolve(), prepareReviews: () => check }),
			ui.value,
		);
		const [page] = ui.calls;
		assert.ok(page);
		const renderer = await nativeSelector(page.title, page.options, () => {});
		try {
			const screen = renderer.render(40).map((line) => stripVTControlCharacters(line).trim());
			expect(screen.slice(2, screen.indexOf("Search"))).toStrictEqual([
				"Library · Created in this session",
				"See branch selections in /artefacts",
				"Search · solar",
				"R Read-only · C Can comment",
				"",
				"→ 1. Solar eclipse v1 R · 2026-02-01",
				"2. Solar eclipse v1 R · 2026-02-02",
				"3. Solar eclipse v1 C · 2026-02-03",
			]);
		} finally {
			renderer.dispose();
		}
	});

	it("keeps distinct titles and times when two excerpts would make the rows identical", async () => {
		const first = {
			...summary(),
			head: versionInfo().ref,
			versionCount: 1,
			title: "Observation at site A during the eclipse",
			publishedAt: "2026-01-02T03:04:00.000Z",
			passage: "The solar corona is visible during totality.",
		};
		const head = otherVersionInfo().ref;
		const second = {
			...first,
			id: head.artefactId,
			head,
			title: "Observation at site B during the eclipse",
			publishedAt: "2026-01-02T03:04:01.000Z",
		};
		const source = client(() => Promise.resolve({ items: [first, second] }));
		const ui = dialogs(["Close"]);
		await catalogueCommand('{"query":"solar"}', () => source.value, ui.value);
		expect(ui.calls[0]?.options).toStrictEqual([
			"1. Observation at site A during the eclipse · v1 · 2026-01-02 03:04:00 UTC",
			"2. Observation at site B during the eclipse · v1 · 2026-01-02 03:04:01 UTC",
			...actions,
		]);
	});

	it("hides private viewer links and escapes direction controls in search passages", async () => {
		const item = {
			...publishedSummary(),
			title: "Solar",
			publishedAt: "2026-02-01T04:05:01.123Z",
			passage: `Solar\u202E http://127.0.0.1:3210/p/${"a".repeat(64)}`,
		};
		const source = client(() => Promise.resolve({ items: [item] }), undefined, 160);
		const ui = dialogs(["Close"]);
		await catalogueCommand('{"query":"solar"}', () => source.value, ui.value);
		expect(ui.calls[0]?.options).toStrictEqual([
			String.raw`1. Solar · v7 · 2026-02-01 · “Solar\u202e [private link]”`,
			...actions,
		]);
	});

	it.each([
		{ columns: 41, excerpt: "… 你好 a…" },
		{ columns: 42, excerpt: "…e 你好 a…" },
	])("keeps a wide match visible ahead of an optional date at $columns columns", async ({ columns, excerpt }) => {
		const item: GalleryEntry = {
			...publishedSummary(),
			title: "Long title for the presentation",
			publishedAt: "2026-02-03T04:05:01.123Z",
			passage: "before 你好 after",
		};
		const source = client(() => Promise.resolve({ items: [item] }), undefined, columns);
		const ui = dialogs(["Close"]);
		await catalogueCommand('{"query":"你好"}', () => source.value, ui.value);
		expect(ui.calls[0]?.options).toStrictEqual([`1. Long ti…ntation · v7 · “${excerpt}”`, ...actions]);
	});

	it("shows a match inside a long passage and checks comment access before selection", async () => {
		const item: GalleryEntry = {
			...publishedSummary(),
			title: "Solar eclipse",
			publishedAt: "2026-01-02T03:04:05.012Z",
			passage: `${"界".repeat(30)}Solar Corona\u001B[31m`,
		};
		const source = client(() => Promise.resolve({ items: [item] }));
		const ui = dialogs(["Close"]);
		const prepareReview = vi.fn<ReturnType<NonNullable<CatalogueClient["prepareReviews"]>>>(() =>
			Promise.resolve("Read-only"),
		);
		await catalogueCommand(
			'{"scope":"workspace","query":"solar   corona"}',
			() => ({ ...source.value, openVersion: () => Promise.resolve(), prepareReviews: () => prepareReview }),
			ui.value,
		);
		expect({ calls: ui.calls, checks: prepareReview.mock.calls }).toStrictEqual({
			calls: [
				{
					title: `${workspaceTitle}\nSearch · solar   corona\nOpen read-only, review where shown or see version history.`,
					options: [
						String.raw`1. Solar eclipse · v7 · Read-only · 2026-01-02 · “…界界Solar Corona\u001b[…”`,
						...actions,
					],
				},
			],
			checks: [[item.head]],
		});
	});

	it("shows empty, searched and refreshed states and resets the cursor on scope/query changes", async () => {
		const source = client();
		const ui = dialogs(["Search", "Change scope", "This workspace", "Refresh", "Close"], ["multi word"]);
		await expect(catalogueCommand("", () => source.value, ui.value)).resolves.toBeUndefined();
		expect(source.state).toStrictEqual({
			disposed: true,
			inputs: [
				{ scope: "session", query: "" },
				{ scope: "session", query: "multi word" },
				{ scope: "workspace", query: "multi word" },
				{ scope: "workspace", query: "multi word" },
			],
		});
		expect(ui.calls).toStrictEqual([
			{ title: emptyTitle, options: actions },
			{
				title: `${sessionTitle}\nSearch · multi word\nNo matches. Try another search.`,
				options: actions,
			},
			{
				title: "Where was the artefact created?",
				options: ["This session", "This workspace", "All workspaces"],
			},
			{
				title: `${workspaceTitle}\nSearch · multi word\nNo matches. Try another search.`,
				options: actions,
			},
			{
				title: `${workspaceTitle}\nSearch · multi word\nNo matches. Try another search.`,
				options: actions,
			},
		]);
		expect({
			notifications: ui.notifications,
			signals: ui.signals.map((signal) => signal === source.controller.signal),
		}).toStrictEqual({ notifications: [], signals: [true, true, true, true, true, true] });
	});

	it("navigates checked pages and visibly restarts rather than merging stale inventory", async () => {
		const item = summary();
		const reads = [
			() => Promise.resolve({ items: [item], nextCursor: "next" }),
			() => Promise.reject(new CatalogueCursorError()),
			() => Promise.resolve({ items: [item], nextCursor: "next" }),
		];
		const source = client(() => {
			const read = reads.shift();
			assert.ok(read);
			return read();
		});
		const ui = dialogs(["Next page", "1. Example · unpublished", "Back", "Close"]);
		await catalogueCommand("", () => source.value, ui.value);
		expect(source.state).toStrictEqual({
			disposed: true,
			inputs: [
				{ scope: "session", query: "" },
				{ scope: "session", query: "", cursor: "next" },
				{ scope: "session", query: "" },
			],
		});
		expect(ui.notifications).toStrictEqual([
			{ message: "The results changed. Showing the first page.", type: "warning" },
			{
				message: `Example · Unpublished\nDescription`,
				type: "info",
			},
		]);
		expect(ui.calls.map(({ options }) => options)).toStrictEqual([
			["1. Example · unpublished", "Next page", ...actions],
			["1. Example · unpublished", "Next page", ...actions],
			["Back", "Close"],
			["1. Example · unpublished", "Next page", ...actions],
		]);
	});

	it.each([
		{ columns: 80, origin: "Session started 2026-01-02 03:04:05 UTC" },
		{ columns: 40, origin: "01-02 03:04 UTC" },
	])("distinguishes same-title drafts in a workspace search at $columns columns", async ({ columns, origin }) => {
		const items = [
			summary(),
			{ ...summary(), id: otherVersionInfo().ref.artefactId, sessionId: "019b7ca9-8c8e-7000-8000-0000cafe1234" },
		];
		const source = client(() => Promise.resolve({ items }), undefined, columns);
		const here = "1. Example · Draft · This session";
		const other = `2. Example · Draft · ${origin}`;
		const results = {
			title: `${workspaceTitle}\nSearch · Example\n${draftHint}`,
			options: [here, other, ...actions],
		};
		const ui = dialogs([here, "Back", other, "Close"]);
		const selection = { scope: "workspace", query: "Example" };
		await catalogueCommand(JSON.stringify(selection), () => source.value, ui.value);
		expect(ui.calls).toStrictEqual([
			results,
			{ title: draftDetails, options: ["Back", "Close"] },
			results,
			{
				title:
					"Details · PgUp/PgDn to scroll\nSession started 2026-01-02 03:04:05 UTC. In /resume, search all folders for “cafe1234”. Check the conversation before resuming. Use /tree if you need to find the branch. Ask Pi to continue the draft there.",
				options: ["Back", "Close"],
			},
		]);
		expect(source.state).toStrictEqual({ disposed: true, inputs: [selection] });
	});

	it("uses the chosen session id as the search term for a custom session", async () => {
		const items = [
			{ ...summary(), sessionId: "alpha-solar-eclipse" },
			{ ...summary(), id: otherVersionInfo().ref.artefactId, sessionId: "beta-solar-eclipse" },
		];
		const source = client(() => Promise.resolve({ items }));
		const ui = dialogs(["2. Example · Draft · Another session", "Close"]);
		await catalogueCommand('{"scope":"workspace"}', () => source.value, ui.value);
		expect(ui.calls[1]).toStrictEqual({
			title:
				"Details · PgUp/PgDn to scroll\nAnother session. In /resume, search all folders for “beta-solar-eclipse”. Check the conversation before resuming. Use /tree if you need to find the branch. Ask Pi to continue the draft there.",
			options: ["Back", "Close"],
		});
	});

	it.each([
		{ action: "Back", reopened: ["catalogue"] },
		{ action: "Close", reopened: [] },
		{ action: undefined, reopened: [] },
	])("holds a compact detail stage until $action, without rereading", async ({ action, reopened }) => {
		const source = client(() => Promise.resolve({ items: [summary()] }));
		const ui = dialogs(["1. Example · unpublished", action, "Close"]);
		await catalogueCommand("", () => source.value, ui.value);
		expect(ui.calls).toStrictEqual([
			{
				title: `${sessionTitle}\n${draftHint}`,
				options: ["1. Example · unpublished", ...actions],
			},
			{ title: draftDetails, options: ["Back", "Close"] },
			...reopened.map(() => ({
				title: `${sessionTitle}\n${draftHint}`,
				options: ["1. Example · unpublished", ...actions],
			})),
		]);
		expect(source.state).toStrictEqual({ disposed: true, inputs: [{ scope: "session", query: "" }] });
		expect(ui.signals.every((signal) => signal === source.controller.signal)).toBe(true);
	});

	it.each(
		[40, 80, 120].flatMap((width) => {
			const item = summary();
			return [
				{
					width,
					base: item,
					label: "unpublished",
					status: "Example · Unpublished",
					count: "",
					detail: ["Back", "Close"],
				},
				{
					width,
					base: { ...item, head: { artefactId: item.id, version: 123 }, versionCount: 123 },
					label: "v123",
					detail: ["Back", "Version history", "Close"],
					status: "Example · v123",
					count: "\n123 published versions",
				},
			];
		}),
	)(
		"reads complete $label details with a compact dock in Pi's composed $width × 24 fullscreen layout",
		async ({ width, base, label, status, count, detail }) => {
			vi.useFakeTimers();
			const item = { ...base, description: `Description ${"readable 界 ".repeat(30)}` };
			const source = client(() => Promise.resolve({ items: [item] }));
			const notifications: string[] = [];
			const selections: string[] = [];
			const errors: unknown[] = [];
			const handlers = [
				() => Promise.resolve(`1. Example · ${label}`),
				async (title: string, options: readonly string[]) => {
					const renderer = await nativeSelector(
						title,
						options,
						(selected) => {
							selections.push(selected);
						},
						() => {
							selections.push("cancelled");
						},
					);
					assert.ok(notifications[0] !== undefined);
					const screen = await nativeCatalogueViewport(notifications[0], renderer, width);
					try {
						const bottom = screen.frame();
						const seen = [...bottom];
						for (let remaining = screen.metadataLines.length; remaining > 0; remaining--) {
							screen.key("\u001B[5~");
							seen.push(...screen.frame());
						}
						const top = screen.frame();
						expect({ top, bottom }).toMatchSnapshot();
						const readableLines = new Set(seen.map((line) => line.replaceAll("│", "").replaceAll("┃", "").trimEnd()));
						expect(screen.metadataLines.filter((line) => !readableLines.has(line))).toStrictEqual([]);
						for (let remaining = screen.metadataLines.length; remaining > 0; remaining--) {
							screen.key("\u001B[6~");
							screen.frame();
						}
						const returned = new Set(
							screen.frame().map((line) => line.replaceAll("│", "").replaceAll("┃", "").trimEnd()),
						);
						expect(bottom.filter((line) => !returned.has(line))).toStrictEqual([]);
						expect(options).toStrictEqual(detail);
						for (const option of detail) {
							screen.key("\n");
							expect(selections.at(-1)).toBe(option);
							screen.key("j");
						}
						screen.key("\u001B");
						expect(selections).toStrictEqual([...detail, "cancelled"]);
						return "Close";
					} finally {
						screen.dispose();
						renderer.dispose();
					}
				},
			];
			try {
				await catalogueCommand("", () => source.value, {
					select: (title, options) => {
						const handler = handlers.shift();
						assert.ok(handler);
						return handler(title, options).catch((error: unknown) => {
							errors.push(error);
							throw error;
						});
					},
					input: () => Promise.reject(new Error("No input expected")),
					notify: (message) => {
						notifications.push(message);
					},
				});
				expect(errors).toStrictEqual([]);
				expect(notifications).toStrictEqual([`${status}\n${item.description}${count}`]);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each([40, 80, 120].flatMap((width) => selectorStates.map((state) => ({ width, state }))))(
		"keeps a $state catalogue and maximum query navigable in Pi's real selector at $width × 24",
		async ({ width, state }) => {
			const items = selectorItems(state);
			const source = client(() => Promise.resolve({ items, nextCursor: "next" }), undefined, width);
			const seen: string[] = [];
			const selected: string[] = [];
			const expectedSelections: string[] = [];
			const heights: number[] = [];
			const notifications: string[] = [];
			const query = `${"界".repeat(341)}a`;
			const library = {
				...source.value,
				openVersion: () => Promise.resolve(),
				prepareReviews: () => () => Promise.resolve("Read-only" as const),
			};
			await catalogueCommand(JSON.stringify({ query }), () => library, {
				select: async (title, options) => {
					seen.push(...options.filter((option) => Number.isInteger(labelNumber(option))));
					const renderer = await nativeSelector(title, options, (value) => {
						selected.push(value);
					});
					try {
						for (const option of options) {
							const lines = renderer.render(width);
							heights.push(lines.length);
							expectedSelections.push(option);
							renderer.handleInput("\n");
							renderer.handleInput("j");
						}
					} finally {
						renderer.dispose();
					}
					return "Close";
				},
				input: () => Promise.reject(new Error("No input expected")),
				notify: (message) => {
					notifications.push(message);
				},
			});
			expect(notifications).toStrictEqual([]);
			expect(Math.max(...heights)).toBeLessThanOrEqual(24);
			expect(selected).toStrictEqual(expectedSelections);
			expect(seen.map((label) => labelNumber(label))).toStrictEqual(
				Array.from({ length: items.length }, (_, index) => index + 1),
			);
			expect(source.state).toStrictEqual({ disposed: true, inputs: [{ scope: "session", query }] });
		},
	);

	it("lets Pi scroll the full catalogue page and reads again only for the next page", async () => {
		const items = Array.from({ length: 20 }, (_, index) => ({ ...summary(), title: `Item ${index + 1}` }));
		const source = client(() => Promise.resolve({ items, nextCursor: "next" }));
		const ui = dialogs(["20. Item 20 · unpublished", "Back", "Next page", "Close"]);
		await catalogueCommand("", () => source.value, ui.value);
		expect(source.state).toStrictEqual({
			disposed: true,
			inputs: [
				{ scope: "session", query: "" },
				{ scope: "session", query: "", cursor: "next" },
			],
		});
		const options = [
			...items.map(({ title }, index) => `${index + 1}. ${title} · unpublished`),
			"Next page",
			...actions,
		];
		expect(ui.calls.map((call) => call.options)).toStrictEqual([options, ["Back", "Close"], options, options]);
		expect(ui.notifications).toStrictEqual([
			{
				type: "info",
				message: `Item 20 · Unpublished\nDescription`,
			},
		]);
	});

	it.each(["metadata", "page", "search", "scope"] as const)(
		"does not act on a native %s selection after synchronous origin revocation with a live signal",
		async (action) => {
			const item = summary();
			const source = client(() => Promise.resolve({ items: [item], nextCursor: "next" }));
			const choices = {
				metadata: "1. Example · unpublished",
				page: "Next page",
				search: "Search",
				scope: "Change scope",
			};
			const notifications: unknown[] = [];
			const titles: string[] = [];
			await catalogueCommand("", () => source.value, {
				select: (title) => {
					titles.push(title);
					expect(source.controller.signal.aborted).toBe(false);
					source.origin.active = false;
					return Promise.resolve(choices[action]);
				},
				input: () => {
					throw new Error("No input after revocation");
				},
				notify: (message, type) => {
					notifications.push({ message, type });
				},
			});
			expect({ state: source.state, notifications, dialogs: titles.length }).toStrictEqual({
				state: { disposed: true, inputs: [{ scope: "session", query: "" }] },
				notifications: [],
				dialogs: 1,
			});
		},
	);

	it("restarts version history without a cursor after a stale continuation", async () => {
		const item = publishedSummary();
		const version = versionInfo(7);
		const reads = [
			() => Promise.resolve({ items: [version], nextCursor: "opaque first cursor" }),
			() => {
				throw new VersionCursorError();
			},
			() => Promise.resolve({ items: [version], nextCursor: "opaque fresh cursor" }),
			() => Promise.resolve({ items: [versionInfo(2)], previousCursor: "newer" }),
		];
		const source = client(
			() => Promise.resolve({ items: [item] }),
			() => {
				const read = reads.shift();
				assert.ok(read);
				return read();
			},
		);
		const ui = dialogs(["1. Example · v7", "Version history", "Older versions", "Older versions", "Close"]);
		await catalogueCommand("", () => source.value, ui.value);
		const page = { scope: "session", query: "", artefactId: item.id };
		expect(source.versionReads).toStrictEqual(
			[
				page,
				{ ...page, versionCursor: "opaque first cursor" },
				page,
				{ ...page, versionCursor: "opaque fresh cursor" },
			].map((input) => ({ input, options: { signal: source.controller.signal } })),
		);
		expect(ui.calls.slice(2).map(({ options }) => options)).toStrictEqual([
			["v7 · Earlier title · 2026-01-02 03:04:05 UTC", "Older versions", "Back", "Close"],
			["v7 · Earlier title · 2026-01-02 03:04:05 UTC", "Older versions", "Back", "Close"],
			["v2 · Earlier title · 2026-01-02 03:04:05 UTC", "Newer versions", "Back", "Close"],
		]);
		expect(ui.notifications.slice(1)).toStrictEqual([
			{ message: "The history changed. Showing the newest versions.", type: "warning" },
		]);
		expect(source.state).toStrictEqual({ disposed: true, inputs: [{ scope: "session", query: "" }] });
	});

	it.each([
		{ kind: "schema-invalid", items: [{ ...versionInfo(), createdAt: "not a timestamp" }] },
		{ kind: "oversized", items: Array.from({ length: 11 }, (_, index) => versionInfo(11 - index)) },
		{ kind: "out-of-lineage", items: [otherVersionInfo()] },
		{ kind: "duplicate", items: [versionInfo(), versionInfo()] },
		{ kind: "out of order", items: [versionInfo(), versionInfo(2)] },
	])("rejects $kind version page output before presentation", async ({ items }) => {
		const item = publishedSummary();
		const source = client(
			() => Promise.resolve({ items: [item] }),
			() => Promise.resolve({ items }),
		);
		const ui = dialogs(["1. Example · v7", "Version history", "Close"]);
		await catalogueCommand("", () => source.value, ui.value);
		expect(ui.calls.map(({ options }) => options)).toStrictEqual([
			["1. Example · v7", ...actions],
			["Back", "Version history", "Close"],
		]);
		expect(ui.notifications.slice(1)).toStrictEqual([
			{ message: "Pi could not read the library. Try again later.", type: "error" },
		]);
	});

	it("does not mistake unsupported version pagination for invalid /artefacts list arguments", async () => {
		const source = client(
			() => Promise.resolve({ items: [publishedSummary()] }),
			() => Promise.reject(new InputValidationError("Unsupported version pagination")),
		);
		const ui = dialogs(["1. Example · v7", "Version history"]);
		await catalogueCommand("", () => source.value, ui.value);
		expect(ui.notifications.slice(1)).toStrictEqual([
			{ message: "Pi could not read the library. Try again later.", type: "error" },
		]);
	});

	it.each([
		{ choices: ["1. Example · v7", "Version history"], reads: 0, stage: "opening history" },
		{ choices: ["1. Example · v7", "Version history", "Older versions"], reads: 1, stage: "paging history" },
		{
			choices: ["1. Example · v7", "Version history", "v1 · Earlier title · 2026-01-02 03:04:05 UTC"],
			reads: 1,
			stage: "opening a version",
		},
	])("does not act on replies to cancelled selections when $stage", async ({ choices, reads }) => {
		const source = client(
			() => Promise.resolve({ items: [publishedSummary()] }),
			() => Promise.resolve({ items: [versionInfo()], nextCursor: "opaque cursor" }),
		);
		const ui = dialogs(choices);
		const pending = Promise.withResolvers<string>();
		const entered = Promise.withResolvers<"selected">();
		const handlers = [
			...choices.slice(0, -1).map(() => (result: Promise<string | undefined>) => result),
			() => {
				entered.resolve("selected");
				return pending.promise;
			},
		];
		const command = catalogueCommand("", () => source.value, {
			...ui.value,
			select: (title, options, opts) => {
				const choose = handlers.shift();
				assert.ok(choose);
				return choose(ui.value.select(title, options, opts));
			},
		});
		await expect(Promise.race([entered.promise, command])).resolves.toBe("selected");
		source.controller.abort();
		const action = choices.at(-1);
		assert.ok(action !== undefined);
		pending.resolve(action);
		await command;
		expect({
			reads: source.versionReads.length,
			notifications: ui.notifications.length,
			calls: ui.calls.length,
		}).toStrictEqual({
			reads,
			notifications: 1,
			calls: choices.length,
		});
		expect(ui.signals.every((signal) => signal === source.controller.signal)).toBe(true);
	});

	it("keeps version choices and complete metadata readable in Pi's composed 40 × 24 fullscreen layout", async () => {
		vi.useFakeTimers();
		try {
			const item = publishedSummary();
			const version = {
				...versionInfo(Number.MAX_SAFE_INTEGER),
				title: "界".repeat(100),
				versionDescription: `${"Description 界 ".repeat(30)}\u001B[31m\n`,
			};
			const reads: VersionHistory[] = [
				{ items: [versionInfo()], nextCursor: "first cursor" },
				{
					items: [
						version,
						{ ...version, ref: { ...version.ref, version: version.ref.version - 1 } },
						{ ...version, ref: { ...version.ref, version: version.ref.version - 2 } },
						{ ...version, ref: { ...version.ref, version: version.ref.version - 3 } },
					],
					nextCursor: "second cursor",
					previousCursor: "previous cursor",
				},
			];
			const source = client(
				() => Promise.resolve({ items: [item] }),
				() => {
					const page = reads.shift();
					assert.ok(page);
					return Promise.resolve(page);
				},
				40,
			);
			const notifications: string[] = [];
			const errors: unknown[] = [];
			const inspect = async (title: string, options: readonly string[]) => {
				const selected: string[] = [];
				const renderer = await nativeSelector(title, options, (option) => {
					selected.push(option);
				});
				const message = notifications.at(-1);
				assert.ok(message !== undefined);
				const screen = await nativeCatalogueViewport(message, renderer, 40);
				try {
					const seen = [...screen.frame()];
					for (let remaining = screen.metadataLines.length; remaining > 0; remaining--) {
						screen.key("\u001B[5~");
						seen.push(...screen.frame());
					}
					for (const option of options) {
						expect(renderer.render(40).length).toBeLessThanOrEqual(24);
						screen.key("\n");
						screen.key("j");
						expect(selected.at(-1)).toBe(option);
					}
					const readableLines = new Set(seen.map((line) => line.replaceAll("│", "").replaceAll("┃", "").trimEnd()));
					expect(screen.metadataLines.filter((line) => !readableLines.has(line))).toStrictEqual([]);
					return selected[0];
				} finally {
					screen.dispose();
					renderer.dispose();
				}
			};
			const handlers = [
				(_title: string, options: readonly string[]) => Promise.resolve(options[0]),
				() => Promise.resolve("Version history"),
				() => Promise.resolve("Older versions"),
				inspect,
				async (title: string, options: readonly string[]) => {
					await inspect(title, options);
					return "Close";
				},
			];
			await catalogueCommand("", () => source.value, {
				input: () => Promise.reject(new Error("No input expected")),
				notify: (message) => {
					notifications.push(message);
				},
				select: (title, options) => {
					const handler = handlers.shift();
					assert.ok(handler);
					return handler(title, options).catch((error: unknown) => {
						errors.push(error);
						throw error;
					});
				},
			});
			expect(errors).toStrictEqual([]);
			expect(handlers).toStrictEqual([]);
			expect(notifications.slice(1)).toStrictEqual([
				`${version.title} · v${version.ref.version}\n${"Description 界 ".repeat(30)}\\u001b[31m\\u000a\n2026-01-02 03:04:05 UTC · 1 file · 11 bytes`,
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("returns only one catalogue page in machine mode, with the supplied cursor and no history read", async () => {
		const item = publishedSummary();
		const source = client(() => Promise.resolve({ items: [item], nextCursor: "next" }));
		await expect(catalogueCommand('{"scope":"global","cursor":"previous"}', () => source.value)).resolves.toStrictEqual(
			{
				schemaVersion: 1,
				ok: true,
				action: "list",
				selection: { scope: "global", query: "" },
				value: { items: [item], nextCursor: "next" },
			},
		);
		expect(source.state).toStrictEqual({
			disposed: true,
			inputs: [{ scope: "global", query: "", cursor: "previous", limit: 20 }],
		});
		expect(source.versionReads).toStrictEqual([]);
	});

	it.each([undefined, "Close"])("disposes on native dialog exit: %s", async (choice) => {
		const source = client();
		const ui = dialogs([choice]);
		await catalogueCommand("", () => source.value, ui.value);
		expect({ state: source.state, notifications: ui.notifications }).toStrictEqual({
			state: { disposed: true, inputs: [{ scope: "session", query: "" }] },
			notifications: [],
		});
	});

	it("keeps cancellation and an invalid search on the current page without new reads", async () => {
		const source = client();
		const ui = dialogs(["Search", "Change scope", undefined, "Search", "Close"], [undefined, "x".repeat(1025)]);
		await catalogueCommand("", () => source.value, ui.value);
		expect(source.state).toStrictEqual({ disposed: true, inputs: [{ scope: "session", query: "" }] });
		expect(ui.notifications).toStrictEqual([
			{
				type: "error",
				message: "Use up to 1024 UTF-8 bytes for your search.",
			},
		]);
	});

	it("reports unavailable admission distinctly from an empty catalogue", async () => {
		await expect(
			catalogueCommand("", () => {
				throw new AuthoringAdmissionError("stale_runtime");
			}),
		).resolves.toStrictEqual({
			schemaVersion: 1,
			ok: false,
			error: { code: "stale_runtime", message: "Catalogue origin is no longer active. Reopen /artefacts list." },
		});
	});

	it.each([
		{ kind: "corrupt", items: [{ ...summary(), versionCount: -1 }] },
		{ kind: "oversized", items: Array.from({ length: 21 }, () => summary()) },
	])("does not present $kind output as a checked page", async ({ items }) => {
		const source = client(() => Promise.resolve({ items }));
		await expect(catalogueCommand("", () => source.value)).resolves.toStrictEqual({
			schemaVersion: 1,
			ok: false,
			error: { code: "unavailable", message: "Catalogue could not be read. No empty result has been substituted." },
		});
		expect(source.state.disposed).toBe(true);
	});

	it("escapes terminal controls in native metadata without changing the checked DTO", async () => {
		const item = { ...summary(), title: "Hello\u001B[31m\n" };
		const source = client(() => Promise.resolve({ items: [item] }));
		const ui = dialogs([String.raw`1. Hello\u001b[31m\u000a · unpublished`, "Close"]);
		await catalogueCommand("", () => source.value, ui.value);
		expect(ui.notifications).toStrictEqual([
			{
				type: "info",
				message: `Hello\\u001b[31m\\u000a · Unpublished\nDescription`,
			},
		]);
	});

	it("presents a machine result synchronously while its client is still active", async () => {
		const source = client();
		const presented: unknown[] = [];
		await presentCatalogueCommand(
			"",
			() => source.value,
			(value) => {
				presented.push({ value, active: !source.controller.signal.aborted });
			},
		);
		expect(presented).toStrictEqual([
			{
				value: {
					schemaVersion: 1,
					ok: true,
					action: "list",
					selection: { scope: "session", query: "" },
					value: { items: [] },
				},
				active: true,
			},
		]);
		expect(source.state.disposed).toBe(true);
	});

	it("does not retry presentation when the native transport throws", async () => {
		const source = client();
		const error = new Error("Transport rejected presentation");
		const presented: unknown[] = [];
		await expect(
			presentCatalogueCommand(
				"",
				() => source.value,
				(value) => {
					presented.push(value);
					throw error;
				},
			),
		).rejects.toBe(error);
		expect(presented).toStrictEqual([
			{ schemaVersion: 1, ok: true, action: "list", selection: { scope: "session", query: "" }, value: { items: [] } },
		]);
		expect(source.state.disposed).toBe(true);
	});

	it("closes a pending native dialogue on origin revocation without presenting old-context metadata", async () => {
		const source = client();
		const entered = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<string>();
		const notifications: unknown[] = [];
		const command = catalogueCommand("", () => source.value, {
			select: (_title, _options, opts) => {
				assert.equal(opts?.signal, source.controller.signal);
				source.controller.signal.addEventListener(
					"abort",
					() => {
						closed.resolve("Close");
					},
					{ once: true },
				);
				entered.resolve();
				return closed.promise;
			},
			input: () => Promise.reject(new Error("No input expected")),
			notify: (message, type) => {
				notifications.push({ message, type });
			},
		});
		await entered.promise;
		source.controller.abort();
		await expect(command).resolves.toBeUndefined();
		expect({ notifications, disposed: source.state.disposed }).toStrictEqual({ notifications: [], disposed: true });
	});

	it("discards a completed read after origin revocation", async () => {
		const source = client(() => {
			source.controller.abort();
			return Promise.resolve({ items: [] });
		});
		await expect(catalogueCommand("", () => source.value)).resolves.toBeUndefined();
		expect(source.state.disposed).toBe(true);
	});
});
