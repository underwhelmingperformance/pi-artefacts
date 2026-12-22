/// <reference lib="es2023" />

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { AgentSessionEvent, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { ArtefactSummary, BindingReceipt, BindingSnapshot } from "../../src/api/types.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { loadOfflineLibraries } from "../../src/offline-libraries/catalogue.ts";
import type { AuthoringClient } from "../../src/pi/authoring-runtime.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import type { NativePiAuthoringOptions } from "../../src/pi/native-authoring.ts";
import { AuthoringService } from "../../src/service/authoring-service.ts";
import { LockCancelledError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";
import { fetchLoopback } from "./native-authoring-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];
const releases: (() => void)[] = [];

async function fixture(
	mode: "json" | "rpc" | "print" = "json",
	options: Pick<NativePiAuthoringOptions, "storageRoot" | "composition" | "storeOptions" | "createOptions"> & {
		readonly workspaceId?: string;
	} = {},
) {
	const state: { ui?: ExtensionUIContext; context?: ExtensionContext; storageRoot?: string } = {};
	const host = await authoringRuntimeFixture({
		mode,
		register: (pi, lifecycle, paths) => {
			pi.on("session_start", (_event, ctx) => {
				state.ui = ctx.ui;
				state.context = ctx;
			});
			return registerNativePiAuthoring(pi, {
				...lifecycle,
				...options,
				workspaceId: options.workspaceId ?? "workspace",
				columns: () => 90,
				getAgentDir: () => paths.agentDir,
				openStore: (path) => {
					state.storageRoot = path;
					return StoreRoot.open(path, options.storeOptions);
				},
			});
		},
	});
	fixtures.push(host);
	const results: unknown[] = [];
	const messages: unknown[] = [];
	const events: AgentSessionEvent[] = [];
	const unsubscribe = host.runtime.session.subscribe((event) => {
		events.push(event);
		if (event.type === "message_end" && event.message.role === "custom") {
			results.push(event.message.details);
			const { customType, content, display, details } = event.message;
			messages.push({ customType, content, display, details });
		}
	});
	return { host, state, results, messages, events, unsubscribe };
}

function create(host: ReadonlyDeep<Fixture>, title: string, description = "Description") {
	return host
		.active()
		.connect("catalogue-fixture")
		.create({ format: "html", title, description, feedback: "consumer" }, { operationId: newOperationId() });
}

function summary(
	host: ReadonlyDeep<Fixture>,
	receipt: ReadonlyDeep<BindingReceipt>,
	title: string,
	workspaceId = "workspace",
): ArtefactSummary {
	return {
		id: receipt.binding.artefactId,
		format: "html",
		title,
		description: "Description",
		workspaceId,
		sessionId: host.runtime.session.sessionManager.getSessionId(),
		versionCount: 0,
	};
}

function result(items: readonly ArtefactSummary[], scope = "session", query = "") {
	return { schemaVersion: 1, ok: true, action: "list", selection: { scope, query }, value: { items } };
}

function publishHistoryVersion(
	client: Readonly<AuthoringClient>,
	binding: ReadonlyDeep<BindingSnapshot>,
	number: number,
) {
	return client.publish(
		{
			bindingId: binding.id,
			expectedBindingGeneration: binding.generation,
			...(binding.selectedVersion ? { base_version: binding.selectedVersion.version } : {}),
			title: `Title ${number}`,
			versionDescription: `Description ${number}`,
			source: {
				kind: "files",
				files: [
					{ path: "index.html", content: { kind: "utf8", text: `<p>${number}</p>` } },
					{ path: "note.txt", content: { kind: "utf8", text: "£" } },
				],
			},
		},
		{ operationId: newOperationId() },
	);
}

function historyLabel(number: number) {
	return `v${number} · Title ${number} · 2026-01-02 03:04:05 UTC`;
}

function completedCatalogue<Value>(outcome: "page" | "failure", page: Value): Value {
	if (outcome === "failure") {
		throw new Error("Delayed read failed");
	}
	return page;
}

async function bindCatalogueUi(mode: "json" | "tui", bind: () => Promise<void>): Promise<void> {
	if (mode === "tui") {
		await bind();
	}
}

function heldCatalogueLocks(
	state: { readonly hold: () => boolean; readonly close: () => void },
	entered: (signal: Readonly<AbortSignal>) => void,
	release: Promise<void>,
): KernelLockProvider {
	const native = new KernelLocks();
	return {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			let held = false;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						if (path.endsWith("/operations.lock") && state.hold()) {
							held = true;
							assert.ok(scope.signal);
							entered(scope.signal);
							await release;
						}
						return use(scope);
					}, signal),
				close: async () => {
					await lock.close();
					if (held) {
						state.close();
					}
				},
			};
		},
	};
}

function closeCatalogueDialogue(): Promise<string> {
	return Promise.resolve("Close");
}

async function observeCompletion(operation: Promise<void>, complete: () => void): Promise<void> {
	await operation;
	complete();
}

describe("native catalogue command in released Pi", () => {
	afterEach(async () => {
		vi.useRealTimers();
		for (const release of releases.splice(0)) {
			release();
		}
		await using sessions = new AsyncDisposableStack();
		for (const host of fixtures.splice(0)) {
			sessions.defer(() => host.close());
		}
	});

	it.each(["json", "rpc"] as const)(
		"lists canonical metadata and origin provenance in %s without authoring appends or a turn",
		async (mode) => {
			const source = await fixture(mode, { workspaceId: "source-workspace" });
			const created = await create(source.host, "Original");
			const published = await source.host
				.active()
				.connect("catalogue-fixture")
				.publish(
					{
						bindingId: created.binding.id,
						expectedBindingGeneration: created.binding.generation,
						title: "Published title",
						versionDescription: "First publication",
						source: {
							kind: "files",
							files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Content</h1>" } }],
						},
					},
					{ operationId: newOperationId() },
				);
			const latest = await source.host
				.active()
				.connect("catalogue-fixture")
				.publish(
					{
						bindingId: published.binding.id,
						expectedBindingGeneration: published.binding.generation,
						base_version: 1,
						title: "Published title",
						versionDescription: "Later catalogue head",
						source: {
							kind: "files",
							files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Later content</h1>" } }],
						},
					},
					{ operationId: newOperationId() },
				);
			assert.ok(source.state.storageRoot !== undefined);
			const target = await fixture(mode, { storageRoot: source.state.storageRoot });
			const client = target.host.active().connect("catalogue-fixture");
			await client.attach(
				{ mode: "reference", ref: published.version.ref, feedback: "consumer" },
				{ operationId: newOperationId() },
			);
			const copy = await client.attach(
				{ mode: "copy", ref: published.version.ref, feedback: "consumer" },
				{ operationId: newOperationId() },
			);
			const { session } = target.host.runtime;
			const appends = [...target.host.appendCalls];
			const bindings = await client.bindings();
			const operations = await client.operations();
			const before = session.sessionManager.getBranch();
			target.events.length = 0;
			await session.prompt("/artefacts list");
			await session.prompt('/artefacts list {"scope":"workspace","query":"PUBLISHED TITLE"}');
			await session.prompt('/artefacts list {"scope":"global","query":"multi word"}');
			await session.prompt('/artefacts list {"scope":"global"}');
			await session.prompt('/artefacts list {"cursor":"invalid"}');
			await session.prompt('/artefacts list {"scope":"active"}');
			const own = summary(target.host, copy, "Published title");
			const original = {
				...summary(source.host, created, "Published title", "source-workspace"),
				head: latest.version.ref,
				versionCount: 2,
			};
			const expected = [
				result([own]),
				result([own], "workspace", "PUBLISHED TITLE"),
				result([], "global", "multi word"),
				result(
					[original, own].toSorted((first: ArtefactSummary, second: ArtefactSummary) =>
						first.id.localeCompare(second.id),
					),
					"global",
				),
				{
					schemaVersion: 1,
					ok: false,
					error: { code: "stale_cursor", message: "Catalogue changed or cursor is invalid. Refresh without a cursor." },
				},
				{
					schemaVersion: 1,
					ok: false,
					error: {
						code: "invalid_input",
						message:
							"Use /artefacts list [JSON object with scope, query and cursor]; query is at most 1024 UTF-8 bytes.",
					},
				},
			];
			expect(target.results).toStrictEqual(expected);
			expect(target.messages).toStrictEqual(
				expected.map((details) => ({
					customType: "pi-artefacts:catalogue",
					content: JSON.stringify(details, undefined, 2),
					display: true,
					details,
				})),
			);
			expect({
				appends: target.host.appendCalls,
				bindings: await client.bindings(),
				operations: await client.operations(),
				events: target.events.map((event) => event.type),
				errors: target.host.errors,
			}).toStrictEqual({
				appends,
				bindings,
				operations,
				events: Array.from({ length: 6 }, () => ["message_start", "message_end"]).flat(),
				errors: [],
			});
			expect(session.sessionManager.getBranch().slice(0, before.length)).toStrictEqual(before);
			expect(
				session.sessionManager
					.getBranch()
					.slice(before.length)
					.map((entry) => entry.type),
			).toStrictEqual(Array.from({ length: 6 }, () => "custom_message"));
			target.unsubscribe();
			source.unsubscribe();
		},
	);

	it.each(["json", "rpc"] as const)(
		"reports separate draft, published, library and journal byte totals in %s",
		async (mode) => {
			const value = await fixture(mode);
			const { files } = await loadOfflineLibraries();
			const libraryBytes = OwnedFiles.inventoryOf(files).reduce((sum, file) => sum + file.bytes, 0);
			const created = await create(value.host, "Published");
			assert.ok(created.binding.draft);
			await writeFile(join(created.binding.draft.directory, "index.html"), "£");
			await value.host
				.active()
				.connect("usage-fixture")
				.publish(
					{
						bindingId: created.binding.id,
						expectedBindingGeneration: created.binding.generation,
						title: "Published",
						versionDescription: "Usage inventory",
						source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>£</h1>" } }] },
					},
					{ operationId: newOperationId() },
				);
			assert.ok(value.state.storageRoot !== undefined);
			using db = new DatabaseSync(join(value.state.storageRoot, "database", "artefacts.sqlite"), { readOnly: true });
			const total = db
				.prepare("SELECT count(*) AS records, sum(length(CAST(receipt AS BLOB))) AS bytes FROM operation")
				.get();
			assert.equal(total?.["records"], 2);
			const journalBytes = total["bytes"];
			assert.ok(typeof journalBytes === "number");
			const sessionId = value.host.runtime.session.sessionManager.getSessionId();
			const appends = [...value.host.appendCalls];
			value.events.length = 0;
			await value.host.runtime.session.prompt('/artefacts usage {"scope":"workspace"}');
			const details = {
				schemaVersion: 1,
				ok: true,
				action: "published-content-usage",
				value: {
					label: "Artefact content usage",
					scope: "workspace",
					origin: { sessionId, workspaceId: "workspace" },
					draftCount: 1,
					checkedDraftPayloadBytes: 2,
					versionCount: 1,
					declaredPayloadBytes: 11,
					checkedLibraryBundleBytes: libraryBytes,
					checkedOperationJournalBytes: journalBytes,
					unassignedOperationJournalBytes: 0,
					checkedAppDataStateBytes: 0,
				},
			};
			expect({
				messages: value.messages,
				appends: value.host.appendCalls,
				events: value.events.map((event) => event.type),
				errors: value.host.errors,
			}).toStrictEqual({
				messages: [
					{
						customType: "pi-artefacts:published-content-usage",
						content: JSON.stringify(details, undefined, 2),
						display: true,
						details,
					},
				],
				appends,
				events: ["message_start", "message_end"],
				errors: [],
			});
			value.unsubscribe();
		},
	);

	it.each(["tree", "reload"] as const)(
		"discards pending usage after native %s origin replacement",
		async (transition) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			releases.push(() => {
				release.resolve();
			});
			class DelayedUsage extends AuthoringService {
				override async publishedContentUsage(
					...args: ReadonlyDeep<Parameters<AuthoringService["publishedContentUsage"]>>
				) {
					const usage = await super.publishedContentUsage(...args);
					entered.resolve();
					await release.promise;
					return usage;
				}
			}
			const value = await fixture("json", {
				composition: { createService: (root, options) => new DelayedUsage(root, options) },
			});
			const { session } = value.host.runtime;
			const anchor = session.sessionManager.appendCustomEntry("Usage origin anchor", {});
			await create(value.host, "Origin lineage");
			value.events.length = 0;
			const pending = session.prompt("/artefacts usage");
			await entered.promise;
			const transitions = { tree: () => session.navigateTree(anchor), reload: () => session.reload() };
			await transitions[transition]();
			release.resolve();
			await pending;
			expect({
				results: value.results,
				events: value.events.map((event) => event.type),
				errors: value.host.errors,
			}).toStrictEqual({ results: [], events: [], errors: [] });
			value.unsubscribe();
		},
	);

	it.each([
		{
			args: "",
			scope: "This session",
			journal: "Journal entries count in the session that ran each operation.",
			unassigned: [],
		},
		{
			args: " global",
			scope: "All workspaces",
			journal: "Includes journal entries without an assigned workspace.",
			unassigned: ["Of which unassigned · 0 bytes"],
		},
	])(
		"explains $scope measurements and overlapping scopes in TUI without a transcript message",
		async ({ args, scope, journal, unassigned }) => {
			const value = await fixture();
			assert.ok(value.state.ui);
			const notifications: unknown[] = [];
			await value.host.runtime.session.bindExtensions({
				mode: "tui",
				uiContext: {
					...value.state.ui,
					notify: (message, type) => {
						notifications.push({ message, type });
					},
				},
			});
			const before = value.host.runtime.session.sessionManager.getBranch();
			await value.host.runtime.session.prompt(`/artefacts usage${args}`);
			expect({
				notifications,
				results: value.results,
				branch: value.host.runtime.session.sessionManager.getBranch(),
			}).toStrictEqual({
				notifications: [
					{
						type: "info",
						message: [
							`${scope} · 0 bytes of artefact content`,
							"0 editable drafts · 0 bytes",
							"0 published versions · 0 bytes declared",
							"Shared libraries · 0 bytes",
							"Application data and receipts · 0 bytes",
							"Operation journal · 0 bytes",
							...unassigned,
							"Each draft counts in the session and workspace where Pi created that draft.",
							"All versions and application data count in the artefact’s original session and workspace, even when another workspace publishes through a reference.",
							journal,
							"Logical sizes can change during the scan. Shared libraries can count in several scopes.",
							"Excludes reviews, caches, exports, other metadata, temporary files and trash.",
							"The total does not measure disk space or predict how much cleanup will free.",
						].join("\n"),
					},
				],
				results: [],
				branch: before,
			});
			value.unsubscribe();
		},
	);

	it.each(["global", '{"scope":"active"}', '{"scope":"global","query":""}', '{"scope":"global","cursor":"x"}'])(
		"rejects unsupported usage syntax %s rather than falling through to configuration",
		async (args) => {
			const value = await fixture();
			await value.host.runtime.session.prompt(`/artefacts usage ${args}`);
			expect(value.results).toStrictEqual([
				{
					schemaVersion: 1,
					ok: false,
					error: {
						code: "invalid_input",
						message: "Use /artefacts usage [JSON object with scope: session, workspace or global].",
					},
				},
			]);
			value.unsubscribe();
		},
	);

	it("uses native selection and metadata notifications in TUI without a transcript message", async () => {
		const value = await fixture();
		await create(value.host, "Unpublished");
		assert.ok(value.state.ui);
		const notifications: unknown[] = [];
		const selections: unknown[] = [];
		const choices = ["1. Unpublished · unpublished", "Back", "Close"];
		await value.host.runtime.session.bindExtensions({
			mode: "tui",
			uiContext: {
				...value.state.ui,
				select: (title, options) => {
					selections.push({ title, options });
					return Promise.resolve(choices.shift());
				},
				notify: (message, type) => {
					notifications.push({ message, type });
				},
			},
		});
		const before = value.host.runtime.session.sessionManager.getBranch();
		const appends = [...value.host.appendCalls];
		value.events.length = 0;
		await value.host.runtime.session.prompt("/artefacts list");
		expect(notifications).toStrictEqual([
			{
				type: "info",
				message: `Unpublished · Unpublished\nDescription`,
			},
		]);
		const dialog = {
			title:
				"Library · Created in this session\nSee branch selections in /artefacts\nChoose a draft to see how to resume.",
			options: ["1. Unpublished · unpublished", "Search", "Change scope", "Refresh", "Close"],
		};
		expect(selections).toStrictEqual([
			dialog,
			{
				title:
					"Details · PgUp/PgDn to scroll\nAsk Pi to continue this draft on its branch. Use /tree to find the branch or /resume to reopen a saved session.",
				options: ["Back", "Close"],
			},
			dialog,
		]);
		expect({
			messages: value.results,
			events: value.events,
			appends: value.host.appendCalls,
			branch: value.host.runtime.session.sessionManager.getBranch(),
			errors: value.host.errors,
		}).toStrictEqual({ messages: [], events: [], appends, branch: before, errors: [] });
		value.unsubscribe();
	});

	it.each(["tree", "reload"] as const)(
		"discards a pending page when %s revokes its origin, then admits a fresh command",
		async (transition) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			releases.push(() => {
				release.resolve();
			});
			class DelayedCatalogue extends AuthoringService {
				override async list(...args: ReadonlyDeep<Parameters<AuthoringService["list"]>>) {
					const page = await super.list(...args);
					entered.resolve();
					await release.promise;
					return page;
				}
			}
			const value = await fixture("json", {
				composition: {
					createService: (root, options) =>
						new DelayedCatalogue(root, { loadLibraries: loadOfflineLibraries, ...options }),
				},
			});
			const anchor = value.host.runtime.session.sessionManager.appendCustomEntry("Catalogue lifecycle anchor", {});
			const created = await create(value.host, "Old origin data");
			value.events.length = 0;
			const command = value.host.runtime.session.prompt("/artefacts list");
			await entered.promise;
			const appends = [...value.host.appendCalls];
			const transitions = {
				tree: () => value.host.runtime.session.navigateTree(anchor),
				reload: () => value.host.runtime.session.reload(),
			};
			await transitions[transition]();
			release.resolve();
			await command;
			expect({
				results: value.results,
				appends: value.host.appendCalls,
				events: value.events.map((event) => event.type),
				errors: value.host.errors,
			}).toStrictEqual({ results: [], appends, events: [], errors: [] });
			await value.host.runtime.session.prompt("/artefacts list");
			expect(value.results.at(-1)).toStrictEqual(result([summary(value.host, created, "Old origin data")]));
			value.unsubscribe();
		},
	);

	it.each(["tree", "reload", "new"] as const)(
		"dismisses an open detail stage on real %s revocation without reopening it",
		async (transition) => {
			const value = await fixture();
			const { session } = value.host.runtime;
			const anchor = session.sessionManager.appendCustomEntry("Detail origin anchor", {});
			await create(value.host, "Example");
			value.events.length = 0;
			const before = session.sessionManager.getBranch();
			const appends = [...value.host.appendCalls];
			const entered = Promise.withResolvers<void>();
			const closed = Promise.withResolvers<string>();
			releases.push(() => {
				closed.resolve("Close");
			});
			const notifications: unknown[] = [];
			const signals: ReadonlyDeep<AbortSignal>[] = [];
			const titles: string[] = [];
			const handlers = [
				() => Promise.resolve("1. Example · unpublished"),
				(_title: string, _options: readonly string[], opts: ReadonlyDeep<{ signal?: AbortSignal }> | undefined) => {
					assert.ok(opts?.signal);
					signals.push(opts.signal);
					opts.signal.addEventListener(
						"abort",
						() => {
							closed.resolve("Back");
						},
						{ once: true },
					);
					entered.resolve();
					return closed.promise;
				},
			];
			assert.ok(value.state.ui);
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...value.state.ui,
					select: (title, options, opts) => {
						titles.push(title);
						const handler = handlers.shift();
						assert.ok(handler);
						return handler(title, options, opts);
					},
					notify: (message, type) => {
						notifications.push({ message, type });
					},
				},
			});
			const command = session.prompt("/artefacts list");
			await entered.promise;
			expect({
				branch: session.sessionManager.getBranch(),
				aborted: signals.map((signal) => signal.aborted),
			}).toStrictEqual({ branch: before, aborted: [false] });
			const transitions = {
				tree: () => session.navigateTree(anchor),
				reload: () => session.reload(),
				new: () => value.host.runtime.newSession(),
			};
			await transitions[transition]();
			const destination = value.host.runtime.session.sessionManager.getBranch();
			await command;
			expect({
				titles,
				notifications: notifications.length,
				aborted: signals.map((signal) => signal.aborted),
				results: value.results,
				events: value.events,
				appends: value.host.appendCalls,
				branch: value.host.runtime.session.sessionManager.getBranch(),
				errors: value.host.errors,
			}).toStrictEqual({
				titles: [
					"Library · Created in this session\nSee branch selections in /artefacts\nChoose a draft to see how to resume.",
					"Details · PgUp/PgDn to scroll\nAsk Pi to continue this draft on its branch. Use /tree to find the branch or /resume to reopen a saved session.",
				],
				notifications: 1,
				aborted: [true],
				results: [],
				events: [],
				appends,
				branch: destination,
				errors: [],
			});
			value.unsubscribe();
		},
	);

	it.each(
		(
			[
				{ outcome: "page", mode: "json" },
				{ outcome: "failure", mode: "json" },
				{ outcome: "page", mode: "tui" },
				{ outcome: "failure", mode: "tui" },
			] as const
		).flatMap((test) =>
			(
				[
					{ direction: "ancestor", phase: "tree" },
					{ direction: "descendant", phase: "tree" },
					{ direction: "descendant", phase: "beforeTree" },
				] as const
			).map(({ direction, phase }) => ({ outcome: test.outcome, mode: test.mode, direction, phase })),
		),
	)(
		"discards an old $outcome in $mode during $direction navigation before an earlier $phase handler releases with a live signal",
		async ({ outcome, mode, direction, phase }) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const treeEntered = Promise.withResolvers<void>();
			const treeRelease = Promise.withResolvers<void>();
			releases.push(() => {
				release.resolve();
				treeRelease.resolve();
			});
			class DelayedCatalogue extends AuthoringService {
				override async list(...args: ReadonlyDeep<Parameters<AuthoringService["list"]>>) {
					const page = await super.list(...args);
					entered.resolve();
					await release.promise;
					return completedCatalogue(outcome, page);
				}

				override async readGallery(...args: ReadonlyDeep<Parameters<AuthoringService["readGallery"]>>) {
					const page = await super.readGallery(...args);
					entered.resolve();
					await release.promise;
					return completedCatalogue(outcome, page);
				}
			}
			const value = await fixture("json", {
				composition: {
					createService: (root, options) =>
						new DelayedCatalogue(root, { loadLibraries: loadOfflineLibraries, ...options }),
				},
			});
			const { session } = value.host.runtime;
			const uiCalls: unknown[] = [];
			await bindCatalogueUi(mode, async () => {
				assert.ok(value.state.ui);
				await session.bindExtensions({
					mode: "tui",
					uiContext: {
						...value.state.ui,
						select: (title, options) => {
							uiCalls.push({ title, options });
							return Promise.resolve("Close");
						},
						notify: (message, type) => {
							uiCalls.push({ message, type });
						},
					},
				});
			});
			const anchor = session.sessionManager.appendCustomEntry("Earlier anchor", {});
			await create(value.host, "Old origin data");
			const liveClient = value.host.active().connect("live-signal-witness");
			const origin = session.sessionManager.getLeafId();
			assert.ok(origin !== null);
			const ancestry = session.sessionManager.getBranch();
			const descendant = session.sessionManager.appendCustomEntry("Existing descendant", {});
			session.sessionManager.branch(origin);
			assert.ok(value.state.context);
			value.host.controls[phase] = async () => {
				treeEntered.resolve();
				await treeRelease.promise;
			};
			const command = session.prompt("/artefacts list");
			await entered.promise;
			const targets = { ancestor: anchor, descendant };
			const navigation = session.navigateTree(targets[direction]);
			await treeEntered.promise;
			expect({
				changed: session.sessionManager.getLeafId() !== origin,
				originPrefix: ancestry.every((entry, index) => session.sessionManager.getBranch()[index]?.id === entry.id),
				aborted: liveClient.signal.aborted,
				idle: value.state.context.isIdle(),
				signal: value.state.context.signal,
			}).toStrictEqual({
				changed: phase === "tree",
				originPrefix: direction === "descendant",
				aborted: false,
				idle: phase === "tree",
				signal: undefined,
			});
			const destination = session.sessionManager.getBranch();
			release.resolve();
			await command;
			expect({
				results: value.results,
				uiCalls,
				branch: session.sessionManager.getBranch(),
				errors: value.host.errors,
			}).toStrictEqual({ results: [], uiCalls: [], branch: destination, errors: [] });
			treeRelease.resolve();
			await navigation;
			liveClient.dispose();
			value.unsubscribe();
		},
	);

	it("does not present selected TUI metadata after the branch changes ahead of lifecycle revocation", async () => {
		const value = await fixture();
		const { session } = value.host.runtime;
		const anchor = session.sessionManager.appendCustomEntry("Earlier TUI anchor", {});
		await create(value.host, "Example");
		const witness = value.host.active().connect("live-tui-signal-witness");
		const entered = Promise.withResolvers<void>();
		const selected = Promise.withResolvers<string>();
		const treeEntered = Promise.withResolvers<void>();
		const treeRelease = Promise.withResolvers<void>();
		releases.push(() => {
			selected.resolve("Close");
			treeRelease.resolve();
		});
		const notifications: unknown[] = [];
		assert.ok(value.state.ui);
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...value.state.ui,
				select: () => {
					entered.resolve();
					return selected.promise;
				},
				notify: (message, type) => {
					notifications.push({ message, type });
				},
			},
		});
		value.host.controls.tree = async () => {
			treeEntered.resolve();
			await treeRelease.promise;
		};
		const command = session.prompt("/artefacts list");
		await entered.promise;
		const navigation = session.navigateTree(anchor);
		await treeEntered.promise;
		expect({ aborted: witness.signal.aborted, leaf: session.sessionManager.getLeafId() }).toStrictEqual({
			aborted: false,
			leaf: anchor,
		});
		const destination = session.sessionManager.getBranch();
		selected.resolve("1. Example · unpublished");
		await command;
		expect({
			results: value.results,
			notifications,
			branch: session.sessionManager.getBranch(),
			errors: value.host.errors,
		}).toStrictEqual({ results: [], notifications: [], branch: destination, errors: [] });
		treeRelease.resolve();
		await navigation;
		witness.dispose();
		value.unsubscribe();
	});

	it("allows ordinary leaf advancement while a catalogue read is pending in the same session and lifetime", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		releases.push(() => {
			release.resolve();
		});
		class DelayedCatalogue extends AuthoringService {
			override async list(...args: ReadonlyDeep<Parameters<AuthoringService["list"]>>) {
				const page = await super.list(...args);
				entered.resolve();
				await release.promise;
				return page;
			}
		}
		const value = await fixture("json", {
			composition: {
				createService: (root, options) =>
					new DelayedCatalogue(root, { loadLibraries: loadOfflineLibraries, ...options }),
			},
		});
		const { session } = value.host.runtime;
		const command = session.prompt("/artefacts list");
		await entered.promise;
		session.sessionManager.appendCustomEntry("Ordinary leaf advancement", {});
		const advanced = session.sessionManager.getBranch();
		release.resolve();
		await command;
		expect({ results: value.results, errors: value.host.errors }).toStrictEqual({ results: [result([])], errors: [] });
		expect(session.sessionManager.getBranch().slice(0, advanced.length)).toStrictEqual(advanced);
		value.unsubscribe();
	});

	it.each(["beforeTree", "tree"] as const)(
		"refuses catalogue admission during %s without reading or reporting into the destination",
		async (phase) => {
			const reads: unknown[] = [];
			class ObservedCatalogue extends AuthoringService {
				override list(...args: ReadonlyDeep<Parameters<AuthoringService["list"]>>) {
					reads.push(args);
					return super.list(...args);
				}
			}
			const value = await fixture("json", {
				composition: {
					createService: (root, options) =>
						new ObservedCatalogue(root, { loadLibraries: loadOfflineLibraries, ...options }),
				},
			});
			const { session } = value.host.runtime;
			const origin = session.sessionManager.appendCustomEntry("Admission origin", {});
			const descendant = session.sessionManager.appendCustomEntry("Admission descendant", {});
			session.sessionManager.branch(origin);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			releases.push(() => {
				release.resolve();
			});
			value.host.controls[phase] = async () => {
				entered.resolve();
				await release.promise;
			};
			const navigation = session.navigateTree(descendant);
			await entered.promise;
			assert.ok(value.state.context);
			expect({ idle: value.state.context.isIdle(), signal: value.state.context.signal }).toStrictEqual({
				idle: phase === "tree",
				signal: undefined,
			});
			const branch = session.sessionManager.getBranch();
			await session.prompt("/artefacts list");
			await session.prompt('/artefacts list {"scope":"invalid"}');
			expect({
				reads,
				results: value.results,
				events: value.events,
				branch: session.sessionManager.getBranch(),
				errors: value.host.errors,
			}).toStrictEqual({ reads: [], results: [], events: [], branch, errors: [] });
			release.resolve();
			await navigation;
			value.unsubscribe();
		},
	);

	it("allows catalogue admission and completion during an active Pi run with a live signal", async () => {
		const value = await fixture();
		const { session } = value.host.runtime;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		releases.push(() => {
			release.resolve();
		});
		value.host.controls.beforeAgent = async () => {
			entered.resolve();
			await release.promise;
		};
		vi.useFakeTimers();
		const run = Promise.allSettled([session.prompt("Active catalogue run")]);
		await entered.promise;
		assert.ok(value.state.context);
		expect({ idle: value.state.context.isIdle(), signalAborted: value.state.context.signal?.aborted }).toStrictEqual({
			idle: false,
			signalAborted: false,
		});
		await session.prompt("/artefacts list");
		const stopping = session.abort();
		release.resolve();
		await stopping;
		await run;
		expect({ results: value.results, errors: value.host.errors }).toStrictEqual({ results: [result([])], errors: [] });
		value.unsubscribe();
	});

	it.each(["page", "details", "search", "scope"] as const)(
		"dismisses the pending %s dialogue when its captured active run is aborted, then admits fresh browsing",
		async (stage) => {
			vi.useFakeTimers();
			const value = await fixture();
			await create(value.host, "Example");
			const { session } = value.host.runtime;
			const runEntered = Promise.withResolvers<void>();
			const runRelease = Promise.withResolvers<void>();
			const dialogueEntered = Promise.withResolvers<Readonly<AbortSignal>>();
			const dialogueClosed = Promise.withResolvers<string>();
			releases.push(() => {
				runRelease.resolve();
				dialogueClosed.resolve("Close");
			});
			value.host.controls.beforeAgent = async () => {
				runEntered.resolve();
				await runRelease.promise;
			};
			let dismissed = false;
			const notifications: unknown[] = [];
			const titles: string[] = [];
			const waitForAbort = (opts: ReadonlyDeep<{ signal?: AbortSignal }> | undefined) => {
				assert.ok(opts?.signal);
				opts.signal.addEventListener(
					"abort",
					() => {
						dismissed = true;
						dialogueClosed.resolve("Close");
					},
					{ once: true },
				);
				dialogueEntered.resolve(opts.signal);
				return dialogueClosed.promise;
			};
			const selectPending: ExtensionUIContext["select"] = (_title, _options, opts) => waitForAbort(opts);
			const handlers = {
				page: [selectPending, closeCatalogueDialogue],
				details: [() => Promise.resolve("1. Example · unpublished"), selectPending, closeCatalogueDialogue],
				search: [() => Promise.resolve("Search"), closeCatalogueDialogue],
				scope: [() => Promise.resolve("Change scope"), selectPending, closeCatalogueDialogue],
			}[stage];
			assert.ok(value.state.ui);
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...value.state.ui,
					select: (title, options, opts) => {
						titles.push(title);
						const handler = handlers.shift();
						assert.ok(handler);
						return handler(title, options, opts);
					},
					input: (_title, _placeholder, opts) => waitForAbort(opts),
					notify: (message, type) => {
						notifications.push({ message, type });
					},
				},
			});
			const run = Promise.allSettled([session.prompt("Run owning catalogue dialogue")]);
			await runEntered.promise;
			assert.ok(value.state.context?.signal);
			const runSignal = value.state.context.signal;
			const witness = value.host.active().connect("dialogue-runtime-witness");
			const appends = [...value.host.appendCalls];
			const command = session.prompt("/artefacts list");
			const signal = await dialogueEntered.promise;
			const before = { titles: [...titles], notifications: [...notifications] };
			try {
				expect({ run: runSignal.aborted, dialogue: signal.aborted }).toStrictEqual({ run: false, dialogue: false });
				const stopping = session.abort();
				runRelease.resolve();
				await stopping;
				await run;
				expect({
					run: runSignal.aborted,
					dialogue: signal.aborted,
					dismissed,
					runtime: witness.signal.aborted,
				}).toStrictEqual({ run: true, dialogue: true, dismissed: true, runtime: false });
				await command;
				expect({
					titles,
					notifications,
					results: value.results,
					appends: value.host.appendCalls,
					errors: value.host.errors,
				}).toStrictEqual({ ...before, results: [], appends, errors: [] });
				await session.prompt("/artefacts list");
				expect({
					titles: titles.length,
					notifications,
					results: value.results,
					errors: value.host.errors,
				}).toStrictEqual({
					titles: before.titles.length + 1,
					notifications: before.notifications,
					results: [],
					errors: [],
				});
			} finally {
				runRelease.resolve();
				dialogueClosed.resolve("Close");
				await session.abort();
				await run;
				await command;
				witness.dispose();
				value.unsubscribe();
			}
		},
	);

	it.each(["list", "usage"] as const)(
		"cancels /artefacts %s on active-run abort and stays busy until the read drains",
		async (action) => {
			vi.useFakeTimers();
			const runEntered = Promise.withResolvers<void>();
			const runRelease = Promise.withResolvers<void>();
			const readEntered = Promise.withResolvers<Readonly<AbortSignal>>();
			const readRelease = Promise.withResolvers<void>();
			releases.push(() => {
				runRelease.resolve();
				readRelease.resolve();
			});
			const readState = { hold: false, closed: false };
			const readError = Promise.withResolvers<unknown>();
			let operationsLock = "";
			class ObservedCatalogue extends AuthoringService {
				override list(...args: ReadonlyDeep<Parameters<AuthoringService["list"]>>) {
					return this.#observe(super.list(...args));
				}

				override publishedContentUsage(...args: ReadonlyDeep<Parameters<AuthoringService["publishedContentUsage"]>>) {
					return this.#observe(super.publishedContentUsage(...args));
				}

				async #observe<Value>(read: Promise<Value>): Promise<Value> {
					try {
						return await read;
					} catch (error) {
						readError.resolve(error);
						throw error;
					}
				}
			}
			const value = await fixture("json", {
				storeOptions: {
					locks: heldCatalogueLocks(
						{
							hold: () => {
								const held = readState.hold;
								readState.hold = false;
								return held;
							},
							close: () => {
								readState.closed = true;
							},
						},
						(signal) => {
							readEntered.resolve(signal);
						},
						readRelease.promise,
					),
				},
				composition: {
					createService: (root, options) => {
						operationsLock = join(root.paths.locks, "operations.lock");
						return new ObservedCatalogue(root, { loadLibraries: loadOfflineLibraries, ...options });
					},
				},
			});
			const created = await create(value.host, "Example");
			const appends = [...value.host.appendCalls];
			const { session } = value.host.runtime;
			value.host.controls.beforeAgent = async () => {
				runEntered.resolve();
				await runRelease.promise;
			};
			const run = Promise.allSettled([session.prompt("Run owning checked catalogue inventory")]);
			await runEntered.promise;
			assert.ok(value.state.context?.signal);
			const runSignal = value.state.context.signal;
			const witness = value.host.active().connect("inventory-runtime-witness");
			readState.hold = true;
			let settled = false;
			const command = observeCompletion(session.prompt(`/artefacts ${action}`), () => {
				settled = true;
			});
			try {
				const signal = await readEntered.promise;
				assert.equal(runSignal.aborted, false);
				assert.equal(signal.aborted, false);
				const stopping = session.abort();
				runRelease.resolve();
				await stopping;
				await run;
				expect({ run: runSignal.aborted, read: signal.aborted, runtime: witness.signal.aborted }).toStrictEqual({
					run: true,
					read: true,
					runtime: false,
				});
				expect({
					closed: readState.closed,
					settled,
					lock: await new KernelLocks().probe(operationsLock),
					results: value.results,
				}).toStrictEqual({ closed: false, settled: false, lock: "held", results: [] });
				await session.prompt("/artefacts list");
				const busy = {
					schemaVersion: 1,
					ok: false,
					error: { code: "session_busy", message: "A catalogue command is already open. Close it before reopening." },
				};
				expect(value.results).toStrictEqual([busy]);
				const branch = session.sessionManager.getBranch();
				readRelease.resolve();
				await command;
				assert.ok((await readError.promise) instanceof LockCancelledError);
				expect({
					closed: readState.closed,
					settled,
					lock: await new KernelLocks().probe(operationsLock),
					results: value.results,
					branch: session.sessionManager.getBranch(),
					appends: value.host.appendCalls,
					errors: value.host.errors,
				}).toStrictEqual({ closed: true, settled: true, lock: "free", results: [busy], branch, appends, errors: [] });
				await session.prompt("/artefacts list");
				expect({ results: value.results, errors: value.host.errors }).toStrictEqual({
					results: [busy, result([summary(value.host, created, "Example")])],
					errors: [],
				});
			} finally {
				runRelease.resolve();
				readRelease.resolve();
				await session.abort();
				await run;
				await command;
				witness.dispose();
				value.unsubscribe();
			}
		},
	);

	it("bounds concurrent catalogue work and clears the busy state on completion", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		releases.push(() => {
			release.resolve();
		});
		class DelayedCatalogue extends AuthoringService {
			override async list(...args: ReadonlyDeep<Parameters<AuthoringService["list"]>>) {
				const page = await super.list(...args);
				entered.resolve();
				await release.promise;
				return page;
			}
		}
		const value = await fixture("json", {
			composition: {
				createService: (root, options) =>
					new DelayedCatalogue(root, { loadLibraries: loadOfflineLibraries, ...options }),
			},
		});
		const first = value.host.runtime.session.prompt("/artefacts list");
		await entered.promise;
		await value.host.runtime.session.prompt("/artefacts usage");
		release.resolve();
		await first;
		await value.host.runtime.session.prompt("/artefacts list");
		expect(value.results).toStrictEqual([
			{
				schemaVersion: 1,
				ok: false,
				error: { code: "session_busy", message: "A catalogue command is already open. Close it before reopening." },
			},
			result([]),
			result([]),
		]);
		expect({
			appends: value.host.appendCalls,
			events: value.events.map((event) => event.type),
			errors: value.host.errors,
		}).toStrictEqual({
			appends: [],
			events: Array.from({ length: 3 }, () => ["message_start", "message_end"]).flat(),
			errors: [],
		});
		value.unsubscribe();
	});

	it.each([
		{
			command: "/artefacts",
			version: 2,
			title: "Eclipse",
			choices: ["Search workspace", "1. Eclipse", "Open v2 read-only"],
		},
		{
			command: "/artefacts open",
			version: 2,
			title: "Eclipse",
			choices: ["Search workspace", "1. Eclipse", "Open v2 read-only"],
		},
		{
			command: "/artefacts list solar corona",
			version: 2,
			title: "Eclipse",
			choices: ["1. Eclipse", "Open v2 read-only"],
		},
		{
			command: "/artefacts open solar corona",
			version: 1,
			title: "Title 1",
			choices: ["1. Eclipse", "Version history", "v1 ", "Open v1 read-only"],
		},
	])(
		"opens workspace result v$version from $command without changing this conversation",
		async ({ command, version, title, choices }) => {
			const source = await fixture();
			const created = await create(source.host, "Eclipse");
			const author = source.host.active().connect("catalogue-fixture");
			const first = await publishHistoryVersion(author, created.binding, 1);
			await author.publish(
				{
					bindingId: first.binding.id,
					expectedBindingGeneration: first.binding.generation,
					base_version: 1,
					title: "Eclipse",
					versionDescription: "Add the corona",
					source: {
						kind: "files",
						files: [{ path: "index.html", content: { kind: "utf8", text: "<p>The solar corona</p>" } }],
					},
				},
				{ operationId: newOperationId() },
			);
			assert.ok(source.state.storageRoot !== undefined);
			const launches: string[] = [];
			const target = await fixture("json", {
				storageRoot: source.state.storageRoot,
				composition: {
					staticPreview: {
						prepareLaunch: () => (url) => {
							launches.push(url);
							return { completion: Promise.resolve() };
						},
					},
				},
			});
			const own = await create(target.host, "Local");
			const client = target.host.active().connect("catalogue-fixture");
			await publishHistoryVersion(client, own.binding, 1);
			const { session } = target.host.runtime;
			const branch = session.sessionManager.getBranch();
			const bindings = await client.bindings();
			const operations = await client.operations();
			const remaining = [...choices];
			const notifications: string[] = [];
			assert.ok(target.state.ui);
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...target.state.ui,
					input: () => Promise.resolve("solar corona"),
					select: (_title, options) => {
						const prefix = remaining.shift();
						assert.ok(prefix !== undefined);
						const choice = options.find((option) => option.startsWith(prefix));
						assert.ok(choice !== undefined);
						return Promise.resolve(choice);
					},
					notify: (message) => {
						notifications.push(message);
					},
				},
			});
			await session.prompt(command);
			const [url] = launches;
			expect({
				remaining,
				result: notifications.at(-1),
				passage: notifications[0]?.includes("The solar corona"),
				errors: target.host.errors,
			}).toStrictEqual({
				remaining: [],
				passage: true,
				result: `Sent to your browser · ${title} · v${version} · read-only`,
				errors: [],
			});
			assert.ok(url !== undefined);
			const response = await fetchLoopback(url);
			const html = await response.text();
			expect({
				launches,
				status: response.status,
				exact: html.includes(`>Version ${version}</span>`),
				comments: html.includes(">Comments</summary>"),
				branch: session.sessionManager.getBranch(),
				bindings: await client.bindings(),
				operations: await client.operations(),
				messages: target.messages,
			}).toStrictEqual({
				launches: [url],
				status: 200,
				exact: true,
				comments: false,
				branch,
				bindings,
				operations,
				messages: [],
			});
			source.unsubscribe();
			target.unsubscribe();
		},
	);

	it("revokes a pending catalogue launch if the branch moves during desktop lookup", async () => {
		const launched: string[] = [];
		const target = await fixture("json", {
			composition: {
				staticPreview: {
					prepareLaunch: () => {
						session.sessionManager.appendCustomEntry("advance");
						return (url) => {
							launched.push(url);
							return { completion: Promise.resolve() };
						};
					},
				},
			},
		});
		const { session } = target.host.runtime;
		const created = await create(target.host, "Search");
		await publishHistoryVersion(target.host.active().connect("catalogue-fixture"), created.binding, 1);
		const choices = ["1. Title 1", "Open v1 read-only"];
		const notices: string[] = [];
		assert.ok(target.state.ui);
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...target.state.ui,
				select: (_title, options) => {
					const prefix = choices.shift();
					assert.ok(prefix !== undefined);
					const action = options.find((option) => option.startsWith(prefix));
					assert.ok(action !== undefined);
					return Promise.resolve(action);
				},
				notify: (message) => {
					notices.push(message);
				},
			},
		});
		await session.prompt("/artefacts list");
		expect({ choices, launched, errors: target.host.errors, afterChange: notices.slice(1) }).toStrictEqual({
			choices: [],
			afterChange: [],
			launched: [],
			errors: [],
		});
		target.unsubscribe();
	});

	it("browses immutable version history across real pages without selecting a binding or recording anything", async () => {
		const timestamp = "2026-01-02T03:04:05.000Z";
		const value = await fixture("json", { createOptions: { publication: { now: () => new Date(timestamp) } } });
		const client = value.host.active().connect("history-fixture");
		const created = await create(value.host, "Original lineage");
		const first = await publishHistoryVersion(client, created.binding, 1);
		const latest = await Array.from({ length: 10 }, (_, index) => index + 2).reduce(async (previous, number) => {
			const { binding } = await previous;
			return publishHistoryVersion(client, binding, number);
		}, Promise.resolve(first));
		const reference = await client.attach(
			{ mode: "reference", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const { session } = value.host.runtime;
		const appends = [...value.host.appendCalls];
		const branch = session.sessionManager.getBranch();
		const bindings = await client.bindings();
		const operations = await client.operations();
		value.events.length = 0;
		const notifications: unknown[] = [];
		const selections: (readonly string[])[] = [];
		const choices = [
			(options: readonly string[]) => options[0],
			...[
				"Version history",
				historyLabel(11),
				"Back",
				"Older versions",
				historyLabel(1),
				"Back",
				"Newer versions",
				"Back",
				"Back",
				"Close",
			].map((action) => () => action),
		];
		assert.ok(value.state.ui);
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...value.state.ui,
				select: (_title, options, opts) => {
					assert.ok(opts?.signal);
					assert.equal(opts.signal.aborted, false);
					selections.push(options);
					const choose = choices.shift();
					assert.ok(choose);
					const action = choose(options);
					assert.ok(action !== undefined);
					assert.equal(options.includes(action), true);
					return Promise.resolve(action);
				},
				notify: (message, type) => {
					notifications.push({ message, type });
				},
			},
		});
		await session.prompt("/artefacts list");
		const detail = ["Back", "Version history", "Close"];
		const history = [
			...Array.from({ length: 10 }, (_, index) => historyLabel(11 - index)),
			"Older versions",
			"Back",
			"Close",
		];
		const lastPage = [historyLabel(1), "Newer versions", "Back", "Close"];
		expect(selections.slice(1, -1)).toStrictEqual([
			detail,
			history,
			["Back", "Close"],
			history,
			lastPage,
			["Back", "Close"],
			lastPage,
			history,
			detail,
		]);
		expect(selections.at(-1)).toStrictEqual(selections[0]);
		const catalogueDetail = {
			type: "info",
			message: "Title 11 · v11\nDescription\n11 published versions · 2026-01-02 03:04:05 UTC",
		};
		const versionDetails = [latest.version, first.version].map((version) => ({
			type: "info",
			message: `${version.title} · v${version.ref.version}\n${version.versionDescription}\n2026-01-02 03:04:05 UTC · 2 files · ${version.files.reduce((sum, file) => sum + file.bytes, 0)} bytes`,
		}));
		expect(notifications).toStrictEqual([catalogueDetail, ...versionDetails, catalogueDetail]);
		expect(reference.binding.selectedVersion).toStrictEqual(first.version.ref);
		expect({
			choices,
			bindings: await client.bindings(),
			operations: await client.operations(),
			branch: session.sessionManager.getBranch(),
			appends: value.host.appendCalls,
			events: value.events,
			results: value.results,
			errors: value.host.errors,
		}).toStrictEqual({ choices: [], bindings, operations, branch, appends, events: [], results: [], errors: [] });
		value.unsubscribe();
	});

	it("discards pending version history before Pi completes tree lifecycle revocation", async () => {
		const entered = Promise.withResolvers<Readonly<AbortSignal>>();
		const release = Promise.withResolvers<void>();
		const treeEntered = Promise.withResolvers<void>();
		const treeRelease = Promise.withResolvers<void>();
		releases.push(() => {
			release.resolve();
			treeRelease.resolve();
		});
		const reads = [
			() => Promise.resolve(),
			(signal: Readonly<AbortSignal>) => {
				entered.resolve(signal);
				return release.promise;
			},
		];
		class DelayedVersions extends AuthoringService {
			override async readGallery(...args: ReadonlyDeep<Parameters<AuthoringService["readGallery"]>>) {
				const page = await super.readGallery(...args);
				const wait = reads.shift();
				assert.ok(wait);
				await wait(args[0].signal);
				return page;
			}
		}
		const value = await fixture("json", {
			composition: {
				createService: (root, options) =>
					new DelayedVersions(root, { loadLibraries: loadOfflineLibraries, ...options }),
			},
		});
		const { session } = value.host.runtime;
		const anchor = session.sessionManager.appendCustomEntry("Earlier history anchor", {});
		const created = await create(value.host, "Original lineage");
		const client = value.host.active().connect("history-fixture");
		await publishHistoryVersion(client, created.binding, 1);
		const notifications: unknown[] = [];
		const selections: (readonly string[])[] = [];
		const handlers = [
			(options: readonly string[]) => Promise.resolve(options[0]),
			() => Promise.resolve("Version history"),
		];
		assert.ok(value.state.ui);
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...value.state.ui,
				select: (_title, options) => {
					selections.push(options);
					const choose = handlers.shift();
					assert.ok(choose);
					return choose(options);
				},
				notify: (message, type) => {
					notifications.push({ message, type });
				},
			},
		});
		value.host.controls.tree = async () => {
			treeEntered.resolve();
			await treeRelease.promise;
		};
		const command = session.prompt("/artefacts list");
		const signal = await Promise.race([entered.promise, command]);
		assert.ok(signal, "the command must reach the versions read");
		const navigation = session.navigateTree(anchor);
		await treeEntered.promise;
		expect({ aborted: signal.aborted, leaf: session.sessionManager.getLeafId() }).toStrictEqual({
			aborted: false,
			leaf: anchor,
		});
		const appends = [...value.host.appendCalls];
		const destination = session.sessionManager.getBranch();
		const detail = [...notifications];
		release.resolve();
		await command;
		expect({
			selections: selections.length,
			notifications,
			appends: value.host.appendCalls,
			results: value.results,
			branch: session.sessionManager.getBranch(),
			errors: value.host.errors,
		}).toStrictEqual({ selections: 2, notifications: detail, appends, results: [], branch: destination, errors: [] });
		treeRelease.resolve();
		await navigation;
		value.unsubscribe();
	});

	it.each([
		{
			command: "list",
			message: "/artefacts list does not support plain print mode. Use the artefact list tool, TUI, JSON or RPC.",
		},
		{ command: "usage", message: "/artefacts usage does not support plain print mode. Use TUI, JSON or RPC." },
	])("rejects plain print $command commands without a turn, append or message", async ({ command, message }) => {
		const value = await fixture("print");
		const before = value.host.runtime.session.sessionManager.getBranch();
		await value.host.runtime.session.prompt(`/artefacts ${command}`);
		expect({
			results: value.results,
			events: value.events,
			appends: value.host.appendCalls,
			branch: value.host.runtime.session.sessionManager.getBranch(),
			errors: value.host.errors,
		}).toStrictEqual({
			results: [],
			events: [],
			appends: [],
			branch: before,
			errors: [
				{
					extensionPath: "command:artefacts",
					event: "command",
					error: message,
				},
			],
		});
		value.unsubscribe();
	});
});
