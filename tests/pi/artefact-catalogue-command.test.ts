import assert from "node:assert/strict";

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { ArtefactSummary } from "../../src/api/types.ts";
import { catalogueCommand as presentCatalogueCommand } from "../../src/pi/artefact-catalogue-command.ts";
import type { CatalogueClient, CatalogueResult } from "../../src/pi/artefact-catalogue-command.ts";
import { AuthoringAdmissionError } from "../../src/service/authoring-service.ts";
import { CatalogueCursorError } from "../../src/storage/artefact-catalogue.ts";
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

function client(list: CatalogueClient["list"] = () => Promise.resolve({ items: [] })) {
	const controller = new AbortController();
	const state = { disposed: false, inputs: [] as unknown[] };
	const origin = { active: true };
	return {
		state,
		controller,
		origin,
		value: {
			signal: controller.signal,
			isOriginActive: () => origin.active,
			list: (input: unknown) => {
				state.inputs.push(input);
				return list(input);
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

const actions = ["Refresh / first page", "Search titles/descriptions", "Change origin scope", "Close"];
const emptyTitle = "Artefacts — session origins\nAll titles/descriptions\nNo artefacts in this origin scope.";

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

function nextNativeSlice(options: readonly string[]): string {
	return options.includes("More artefacts") ? "More artefacts" : "Close";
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

	it("distinguishes stale pages and disposes its client", async () => {
		const source = client(() => Promise.reject(new CatalogueCursorError()));
		await expect(catalogueCommand('{"cursor":"old"}', () => source.value)).resolves.toStrictEqual({
			schemaVersion: 1,
			ok: false,
			error: { code: "stale_cursor", message: "Catalogue changed or cursor is invalid. Refresh without a cursor." },
		});
		expect(source.state.disposed).toBe(true);
	});

	it("shows empty, searched and refreshed states and resets the cursor on scope/query changes", async () => {
		const source = client();
		const ui = dialogs(
			["Search titles/descriptions", "Change origin scope", "workspace", "Refresh / first page", "Close"],
			["multi word"],
		);
		await expect(catalogueCommand("", () => source.value, ui.value)).resolves.toBeUndefined();
		expect(source.state).toStrictEqual({
			disposed: true,
			inputs: [
				{ scope: "session", query: "", limit: 20 },
				{ scope: "session", query: "multi word", limit: 20 },
				{ scope: "workspace", query: "multi word", limit: 20 },
				{ scope: "workspace", query: "multi word", limit: 20 },
			],
		});
		expect(ui.calls).toStrictEqual([
			{ title: emptyTitle, options: actions },
			{
				title: "Artefacts — session origins\nSearch: multi word\nNo matching titles or descriptions.",
				options: actions,
			},
			{
				title: "Origin provenance, not active bindings or access control",
				options: ["session", "workspace", "global"],
			},
			{
				title: "Artefacts — workspace origins\nSearch: multi word\nNo matching titles or descriptions.",
				options: actions,
			},
			{
				title: "Artefacts — workspace origins\nSearch: multi word\nNo matching titles or descriptions.",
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
		const ui = dialogs(["Next page", "1. Example — unpublished", "Back", "Close"]);
		await catalogueCommand("", () => source.value, ui.value);
		expect(source.state).toStrictEqual({
			disposed: true,
			inputs: [
				{ scope: "session", query: "", limit: 20 },
				{ scope: "session", query: "", cursor: "next", limit: 20 },
				{ scope: "session", query: "", limit: 20 },
			],
		});
		expect(ui.notifications).toStrictEqual([
			{ message: "Catalogue changed or cursor is invalid. Refreshing from the first page.", type: "warning" },
			{
				message: `Example\nDescription\nArtefact: ${item.id}\nFormat: html\nOrigin session: session\nOrigin workspace: workspace\nVersions: 0\nUnpublished; no catalogue head`,
				type: "info",
			},
		]);
		expect(ui.calls.map(({ options }) => options)).toStrictEqual([
			["1. Example — unpublished", "Next page", ...actions],
			["1. Example — unpublished", "Next page", ...actions],
			["Back", "Close"],
			["1. Example — unpublished", "Next page", ...actions],
		]);
	});

	it.each([
		{ action: "Back", reopened: ["catalogue"] },
		{ action: "Close", reopened: [] },
		{ action: undefined, reopened: [] },
	])("holds a compact detail stage until $action, without rereading", async ({ action, reopened }) => {
		const source = client(() => Promise.resolve({ items: [summary()] }));
		const ui = dialogs(["1. Example — unpublished", action, "Close"]);
		await catalogueCommand("", () => source.value, ui.value);
		expect(ui.calls).toStrictEqual([
			{
				title: "Artefacts — session origins\nAll titles/descriptions\nItems 1–1: select for metadata",
				options: ["1. Example — unpublished", ...actions],
			},
			{ title: "Details · PgUp/PgDn to scroll", options: ["Back", "Close"] },
			...reopened.map(() => ({
				title: "Artefacts — session origins\nAll titles/descriptions\nItems 1–1: select for metadata",
				options: ["1. Example — unpublished", ...actions],
			})),
		]);
		expect(source.state).toStrictEqual({ disposed: true, inputs: [{ scope: "session", query: "", limit: 20 }] });
		expect(ui.signals.every((signal) => signal === source.controller.signal)).toBe(true);
	});

	it.each(
		[40, 80, 120].flatMap((width) => {
			const item = summary();
			return [
				{ width, base: item, label: "unpublished", status: "Unpublished; no catalogue head" },
				{
					width,
					base: { ...item, head: { artefactId: item.id, version: 123 }, versionCount: 123 },
					label: "v123",
					status: `Published catalogue head: v123 (not a binding selection)\nCatalogue head artefact: ${item.id}`,
				},
			];
		}),
	)(
		"reads complete $label details with a compact dock in Pi's composed $width × 24 fullscreen layout",
		async ({ width, base, label, status }) => {
			vi.useFakeTimers();
			const item = { ...base, description: `Description ${"readable 界 ".repeat(30)}` };
			const source = client(() => Promise.resolve({ items: [item] }));
			const notifications: string[] = [];
			const selections: string[] = [];
			const errors: unknown[] = [];
			const handlers = [
				() => Promise.resolve(`1. Example — ${label}`),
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
						screen.key("\n");
						screen.key("j");
						screen.key("\n");
						screen.key("k");
						screen.key("\u001B");
						expect(selections).toStrictEqual(["Back", "Close", "cancelled"]);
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
				expect(notifications).toStrictEqual([
					`Example\n${item.description}\nArtefact: ${item.id}\nFormat: html\nOrigin session: session\nOrigin workspace: workspace\nVersions: ${item.versionCount}\n${status}`,
				]);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each([40, 80, 120].flatMap((width) => selectorStates.map((state) => ({ width, state }))))(
		"keeps a $state catalogue and maximum query navigable in Pi's real selector at $width × 24",
		async ({ width, state }) => {
			const items = selectorItems(state);
			const source = client(() => Promise.resolve({ items, nextCursor: "next" }));
			const seen: string[] = [];
			const selected: string[] = [];
			const expectedSelections: string[] = [];
			const heights: number[] = [];
			const notifications: string[] = [];
			const query = `${"界".repeat(341)}a`;
			await catalogueCommand(JSON.stringify({ query }), () => source.value, {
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
					return nextNativeSlice(options);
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
			expect(source.state).toStrictEqual({ disposed: true, inputs: [{ scope: "session", query, limit: 20 }] });
		},
	);

	it("navigates native subpages without rereading and resolves metadata against the visible slice", async () => {
		const items = Array.from({ length: 20 }, (_, index) => ({ ...summary(), title: `Item ${index + 1}` }));
		const source = client(() => Promise.resolve({ items, nextCursor: "next" }));
		const ui = dialogs([
			"More artefacts",
			"5. Item 5 — unpublished",
			"Back",
			"Previous artefacts",
			"More artefacts",
			"More artefacts",
			"More artefacts",
			"More artefacts",
			"Next page",
			"Close",
		]);
		await catalogueCommand("", () => source.value, ui.value);
		expect(source.state).toStrictEqual({
			disposed: true,
			inputs: [
				{ scope: "session", query: "", limit: 20 },
				{ scope: "session", query: "", cursor: "next", limit: 20 },
			],
		});
		expect(
			ui.calls.map(({ options }) =>
				options.filter((option) => Number.isInteger(labelNumber(option))).map((label) => labelNumber(label)),
			),
		).toStrictEqual([
			[1, 2, 3, 4],
			[5, 6, 7, 8],
			[],
			[5, 6, 7, 8],
			[1, 2, 3, 4],
			[5, 6, 7, 8],
			[9, 10, 11, 12],
			[13, 14, 15, 16],
			[17, 18, 19, 20],
			[1, 2, 3, 4],
		]);
		expect(ui.notifications).toStrictEqual([
			{
				type: "info",
				message: `Item 5\nDescription\nArtefact: ${items[4]?.id}\nFormat: html\nOrigin session: session\nOrigin workspace: workspace\nVersions: 0\nUnpublished; no catalogue head`,
			},
		]);
	});

	it.each(["metadata", "page", "search", "scope"] as const)(
		"does not act on a native %s selection after synchronous origin revocation with a live signal",
		async (action) => {
			const item = summary();
			const source = client(() => Promise.resolve({ items: [item], nextCursor: "next" }));
			const choices = {
				metadata: "1. Example — unpublished",
				page: "Next page",
				search: "Search titles/descriptions",
				scope: "Change origin scope",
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
				state: { disposed: true, inputs: [{ scope: "session", query: "", limit: 20 }] },
				notifications: [],
				dialogs: 1,
			});
		},
	);

	it("returns only one page in machine mode, with the supplied cursor", async () => {
		const item = summary();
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
	});

	it.each([undefined, "Close"])("disposes on native dialog exit: %s", async (choice) => {
		const source = client();
		const ui = dialogs([choice]);
		await catalogueCommand("", () => source.value, ui.value);
		expect({ state: source.state, notifications: ui.notifications }).toStrictEqual({
			state: { disposed: true, inputs: [{ scope: "session", query: "", limit: 20 }] },
			notifications: [],
		});
	});

	it("keeps cancellation and an invalid search on the current page without new reads", async () => {
		const source = client();
		const ui = dialogs(
			["Search titles/descriptions", "Change origin scope", undefined, "Search titles/descriptions", "Close"],
			[undefined, "x".repeat(1025)],
		);
		await catalogueCommand("", () => source.value, ui.value);
		expect(source.state).toStrictEqual({ disposed: true, inputs: [{ scope: "session", query: "", limit: 20 }] });
		expect(ui.notifications).toStrictEqual([
			{
				type: "error",
				message: "Use /artefacts list [JSON object with scope, query and cursor]; query is at most 1024 UTF-8 bytes.",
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
		const ui = dialogs([String.raw`1. Hello\u001b[3… — unpublished`, "Close"]);
		await catalogueCommand("", () => source.value, ui.value);
		expect(ui.notifications).toStrictEqual([
			{
				type: "info",
				message: `Hello\\u001b[31m\\u000a\nDescription\nArtefact: ${item.id}\nFormat: html\nOrigin session: session\nOrigin workspace: workspace\nVersions: 0\nUnpublished; no catalogue head`,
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
