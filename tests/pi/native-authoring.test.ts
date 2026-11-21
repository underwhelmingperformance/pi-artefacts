import assert from "node:assert/strict";
import { access, readFile, realpath, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

import type { AgentSession, AgentSessionEvent, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import pMap from "p-map";
import type { JsonObject, ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { dataFields } from "../../src/domain/input-errors.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import { resolveToolOperationKey } from "../../src/pi/tool-operation-identity.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { loadSdkPublicExport } from "./artefact-tool-fixture.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

type Stream = Awaited<ReturnType<AgentSession["agent"]["streamFunction"]>>;
type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];

async function fixture(
	mode: "json" | "rpc" | "print" = "json",
	agentDirectory: (directory: string) => string = (directory) => directory,
	standalone = false,
) {
	const roots: StoreRoot[] = [];
	const state: { ui?: ExtensionUIContext } = {};
	const host = await authoringRuntimeFixture({
		mode,
		extensionTools: true,
		register: (pi, lifecycle, paths) => {
			pi.on("session_start", (_event, ctx) => {
				state.ui = ctx.ui;
			});
			const { workspaceId, ...lifecycleOptions } = lifecycle;
			assert.equal(typeof workspaceId, "string");
			return registerNativePiAuthoring(pi, {
				...lifecycleOptions,
				...(standalone ? {} : { workspaceId: "embedded:workspace/../unchanged" }),
				getAgentDir: () => agentDirectory(paths.agentDir),
				openStore: async (path) => {
					const root = await StoreRoot.open(path);
					roots.push(root);
					return root;
				},
			});
		},
	});
	fixtures.push(host);
	return {
		host,
		roots,
		...observeConfiguration(host.runtime.session),
		ui: () => {
			assert.ok(state.ui);
			return state.ui;
		},
	};
}

function observeConfiguration(session: Readonly<Pick<AgentSession, "subscribe">>) {
	const results: unknown[] = [];
	const events: AgentSessionEvent[] = [];
	const messages: unknown[] = [];
	const unsubscribe = session.subscribe((event) => {
		events.push(event);
		if (event.type === "message_end" && event.message.role === "custom") {
			results.push(event.message.details);
			const { customType, content, display, details } = event.message;
			messages.push({ customType, content, display, details });
		}
	});
	return { results, events, messages, unsubscribe };
}

function lastRoot(roots: readonly StoreRoot[]): StoreRoot {
	const root = roots.at(-1);
	assert.ok(root);
	return root;
}

function configurationResult(
	directory: string,
	activeRoot: string,
	agent: { readonly schemaVersion: 1; readonly storageRoot?: string },
	action = "view",
) {
	const storageRoot = agent.storageRoot ?? join(directory, "agent/artefacts");
	return {
		schemaVersion: 1,
		ok: true,
		action,
		configuration: {
			agentFile: join(directory, "agent/artefacts.json"),
			agent,
			effective: { storageRoot, source: agent.storageRoot === undefined ? "default" : "agent" },
			activeStorageRoot: activeRoot,
			reloadRequired: activeRoot !== storageRoot,
		},
	};
}

function hasStreamFactory(value: unknown): value is { readonly createAssistantMessageEventStream: () => Stream } {
	return (
		typeof value === "object" &&
		value !== null &&
		"createAssistantMessageEventStream" in value &&
		typeof value.createAssistantMessageEventStream === "function"
	);
}

const nativeCreateInput = { action: "create", format: "html", title: "Native tool", description: "Editable HTML" };

async function invokeTool(
	session: Readonly<Pick<AgentSession, "prompt" | "subscribe">>,
	installStream: (stream: AgentSession["agent"]["streamFunction"]) => () => void,
	toolCallId: string,
	input: ReadonlyDeep<JsonObject> = nativeCreateInput,
) {
	const sdk = await loadSdkPublicExport("@earendil-works/pi-ai");
	assert.ok(hasStreamFactory(sdk));
	const outcomes: { readonly isError: boolean; readonly structuredContent: unknown }[] = [];
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "tool_execution_end" && event.toolCallId === toolCallId) {
			outcomes.push({ isError: event.isError, structuredContent: dataFields(event.result).get("structuredContent") });
		}
	});
	let called = false;
	const restoreStream = installStream((model) => {
		const stream = sdk.createAssistantMessageEventStream();
		const reason = called ? "stop" : "toolUse";
		stream.push({
			type: "done",
			reason,
			message: {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content: called
					? [{ type: "text", text: "Finished" }]
					: [
							{
								type: "toolCall",
								id: toolCallId,
								name: "artefact",
								arguments: input,
							},
						],
				stopReason: reason,
				timestamp: 1,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		});
		called = true;
		return stream;
	});
	try {
		await session.prompt("Exercise the native artefact tool");
		return outcomes;
	} finally {
		restoreStream();
		unsubscribe();
	}
}

describe("native Pi authoring", () => {
	afterEach(async () => {
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it.each([
		{ standalone: false, expected: (_directory: string) => "embedded:workspace/../unchanged" },
		{ standalone: true, expected: (directory: string) => join(directory, "work") },
	])("records workspace provenance for standalone=$standalone", async ({ standalone, expected }) => {
		const { host, unsubscribe } = await fixture("json", (directory) => directory, standalone);
		const client = host.active().connect("artefact-tool");
		await client.create(
			{ format: "html", title: "Workspace", description: "Session provenance", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const page = await client.list({ scope: "session" });
		expect({ workspaces: page.items.map((item) => item.workspaceId), errors: host.errors }).toStrictEqual({
			workspaces: [expected(host.directory)],
			errors: [],
		});
		unsubscribe();
	});

	it("adds HTML authoring guidance only while the artefact tool is active", async () => {
		const { host, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const authoring = "Author artefacts as HTML with `index.html` at the root of the draft.";
		const recovery = "If a tool response is lost, inspect `bindings` and `operations` before repeating a mutation.";
		const hostGuidance = "Show file paths clearly when working with files";
		session.setActiveToolsByName(["artefact"]);
		const active = session.systemPrompt;
		session.setActiveToolsByName([]);
		const inactive = session.systemPrompt;
		expect({
			active: [authoring, recovery, hostGuidance].map((guideline) => active.includes(guideline)),
			inactive: [authoring, recovery, hostGuidance].map((guideline) => inactive.includes(guideline)),
		}).toStrictEqual({ active: [true, true, true], inactive: [false, false, true] });
		unsubscribe();
	});

	it("registers the tool against the admitted store and replays the same operation after reload", async () => {
		const { host, roots, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const toolCallId = "native/opaque|create";
		const sessionId = session.sessionManager.getSessionId();
		const scope = { storageId: lastRoot(roots).identity.storageId, sessionId, consumerId: "artefact-tool" };
		const { operationId } = resolveToolOperationKey(scope, { toolCallId });
		const invoke = () =>
			invokeTool(
				session,
				(stream) => {
					const previous = session.agent.streamFunction;
					session.agent.streamFunction = stream;
					return () => {
						session.agent.streamFunction = previous;
					};
				},
				toolCallId,
			);
		const first = await invoke();
		assert.deepEqual(
			first.map(({ isError }) => isError),
			[false],
			JSON.stringify(first),
		);
		const client = host.active().connect(scope.consumerId);
		const operation = await client.operation(operationId);
		assert.equal(operation.kind, "create");
		assert.equal(operation.status, "committed");
		const expected = [
			{
				isError: false,
				structuredContent: { schemaVersion: 1, ok: true, action: "create", value: operation.receipt },
			},
		];
		expect(first).toStrictEqual(expected);
		await session.reload();
		const replay = await invoke();
		expect({
			replay,
			revoked: client.signal.aborted,
			operations: await host.active().connect(scope.consumerId).operations(),
			errors: host.errors,
		}).toStrictEqual({
			replay: expected,
			revoked: true,
			operations: [operation],
			errors: [],
		});
		unsubscribe();
	});

	it("opens checked static source through the released Pi tool without an operation or registry write", async () => {
		const { host, roots, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const client = host.active().connect("artefact-tool");
		const created = await client.create(
			{ format: "html", title: "Static source", description: "Benign source", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const published = await client.publish(
			{
				bindingId: created.binding.id,
				expectedBindingGeneration: created.binding.generation,
				versionDescription: "First",
				source: {
					kind: "files",
					files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Native tool source</h1>" } }],
				},
			},
			{ operationId: newOperationId() },
		);
		const before = { appends: structuredClone(host.appendCalls), operations: await client.operations() };
		const results = await invokeTool(
			session,
			(stream) => {
				const previous = session.agent.streamFunction;
				session.agent.streamFunction = stream;
				return () => {
					session.agent.streamFunction = previous;
				};
			},
			"native/static/open",
			{
				action: "open",
				target: { kind: "binding", bindingId: published.binding.id },
				viewer: "static",
				launch: true,
			},
		);
		const result = dataFields(results[0]?.structuredContent);
		const receipt = dataFields(result.get("value"));
		const url = receipt.get("url");
		assert.ok(typeof url === "string");
		expect(results).toStrictEqual([
			{
				isError: false,
				structuredContent: {
					schemaVersion: 1,
					ok: true,
					action: "open",
					value: {
						viewerId: receipt.get("viewerId"),
						url,
						launch: "failed",
						execution: {
							status: "inert",
							reason: "Exact source and limited source-derived preview; no authored execution.",
						},
					},
				},
			},
		]);
		const response = await fetch(url);
		const source = await response.text();
		expect({
			status: response.status,
			source: source.includes("Native tool source"),
			appends: host.appendCalls,
			operations: await client.operations(),
		}).toStrictEqual({ status: 200, source: true, ...before });
		await host.active().close();
		await expect(fetch(url)).rejects.toBeInstanceOf(TypeError);
		await expect(probeRuntimeLease(lastRoot(roots).paths.leases, lastRoot(roots).leaseId)).resolves.toBe("free");
		unsubscribe();
	});

	it("continues bounded tool recovery pages across turns with the admitted client", async () => {
		const { host, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const client = host.active().connect("artefact-tool");
		const created = await pMap(
			Array.from({ length: 3 }),
			() =>
				client.create(
					{ format: "html", title: "Recovery", description: "Native page", feedback: "pi" },
					{ operationId: newOperationId() },
				),
			{ concurrency: 1 },
		);
		const appends = structuredClone(host.appendCalls);
		const bindings = created
			.map((receipt) => receipt.binding)
			.toSorted((left, right) => left.id.localeCompare(right.id, "en"));
		const operations = await client.operations();
		const invoke = (toolCallId: string, input: Readonly<Record<string, string | number>>) =>
			invokeTool(
				session,
				(stream) => {
					const previous = session.agent.streamFunction;
					session.agent.streamFunction = stream;
					return () => {
						session.agent.streamFunction = previous;
					};
				},
				toolCallId,
				input,
			);
		await pMap(
			[
				{ action: "bindings", items: bindings, query: { action: "bindings", limit: 2 } },
				{ action: "operations", items: operations, query: { action: "operations", limit: 2, status: "committed" } },
			],
			async ({ action, items, query }) => {
				const first = await invoke(`${action}-first`, query);
				const [outcome] = first;
				assert.ok(outcome !== undefined);
				const page = dataFields(dataFields(outcome.structuredContent).get("value"));
				const cursor = page.get("nextCursor");
				assert.ok(typeof cursor === "string");
				assert.ok(cursor.length <= 256);
				expect(first).toStrictEqual([
					{
						isError: false,
						structuredContent: {
							schemaVersion: 1,
							ok: true,
							action,
							value: { items: items.slice(0, 2), nextCursor: cursor },
						},
					},
				]);
				await expect(invoke(`${action}-last`, { ...query, cursor })).resolves.toStrictEqual([
					{
						isError: false,
						structuredContent: { schemaVersion: 1, ok: true, action, value: { items: items.slice(2) } },
					},
				]);
			},
			{ concurrency: 1 },
		);
		await expect(invoke("pending-page", { action: "operations", status: "pending" })).resolves.toStrictEqual([
			{ isError: false, structuredContent: { schemaVersion: 1, ok: true, action: "operations", value: { items: [] } } },
		]);
		expect(host.appendCalls).toStrictEqual(appends);
		unsubscribe();
	});

	it.each(["json", "rpc"] as const)(
		"returns structured configuration results in %s without a model turn",
		async (mode) => {
			const value = await fixture(mode);
			const { host, results, events } = value;
			const before = host.runtime.session.sessionManager.getBranch().map((entry) => entry.type);
			await host.runtime.session.prompt("/artefacts config");
			expect(results).toStrictEqual([
				configurationResult(host.directory, join(host.directory, "agent/artefacts"), { schemaVersion: 1 }),
			]);
			expect(events.map((event) => event.type)).toStrictEqual(["message_start", "message_end"]);
			expect(host.runtime.session.sessionManager.getBranch().map((entry) => entry.type)).toStrictEqual([
				...before,
				"custom_message",
			]);
			const details = configurationResult(host.directory, join(host.directory, "agent/artefacts"), {
				schemaVersion: 1,
			});
			expect(value.messages).toStrictEqual([
				{
					customType: "pi-artefacts:configuration",
					content: JSON.stringify(details, undefined, 2),
					display: true,
					details,
				},
			]);
			expect(host.errors).toStrictEqual([]);
			value.unsubscribe();
		},
	);

	it("resolves relative host agent directories before opening storage or reading configuration", async () => {
		const value = await fixture("json", (directory) => relative(resolve("."), directory));
		const { host } = value;
		await host.runtime.session.prompt("/artefacts config");
		expect(value.results).toStrictEqual([
			configurationResult(host.directory, join(host.directory, "agent/artefacts"), { schemaVersion: 1 }),
		]);
		expect({ root: lastRoot(value.roots).path, errors: host.errors }).toStrictEqual({
			root: await realpath(join(host.directory, "agent/artefacts")),
			errors: [],
		});
		value.unsubscribe();
	});

	it("saves agent settings without switching the active root and applies them on reload without migration", async () => {
		const value = await fixture();
		const { host } = value;
		const initial = lastRoot(value.roots);
		const coreSettings = structuredClone(host.pi().getSettings());
		const anchor = host.runtime.session.sessionManager.appendCustomEntry("Configuration reload anchor", {});
		const created = await host
			.active()
			.connect("companion")
			.create(
				{ format: "html", title: "Original", description: "Retained in original storage", feedback: "consumer" },
				{ operationId: newOperationId() },
			);
		const { draft } = created.binding;
		assert.ok(draft);
		await writeFile(join(draft.directory, "index.html"), "<html>Existing draft</html>");
		// Leave the original binding on its own branch; changing roots does not resolve foreign-store references.
		await host.runtime.session.navigateTree(anchor);
		const client = host.active().connect("companion");
		const retained = join(initial.paths.exports, "retained.html");
		await writeFile(retained, "<html>Existing local artefact export</html>");
		const next = join(host.directory, "next storage");
		await host.runtime.session.prompt(`/artefacts config storageRoot ${next}`);
		const saved = { schemaVersion: 1, storageRoot: next } as const;
		const persisted: unknown = JSON.parse(await readFile(join(host.directory, "agent/artefacts.json"), "utf8"));
		expect({
			results: value.results,
			active: lastRoot(value.roots).path,
			opened: value.roots.length,
			revoked: client.signal.aborted,
			persisted,
			coreSettings: host.pi().getSettings(),
		}).toStrictEqual({
			results: [configurationResult(host.directory, join(host.directory, "agent/artefacts"), saved, "save")],
			active: initial.path,
			opened: 1,
			revoked: false,
			persisted: saved,
			coreSettings,
		});
		await expect(access(next)).rejects.toMatchObject({ code: "ENOENT" });
		await host.runtime.session.reload();
		const current = lastRoot(value.roots);
		expect({
			opened: value.roots.length,
			root: current.path,
			revoked: client.signal.aborted,
			newStorage: current.identity.storageId !== initial.identity.storageId,
			oldLease: await probeRuntimeLease(initial.paths.leases, initial.leaseId),
			retained: await readFile(retained, "utf8"),
			draft: await readFile(join(draft.directory, "index.html"), "utf8"),
			bindings: await host.active().connect("companion").bindings(),
		}).toStrictEqual({
			opened: 2,
			root: await realpath(next),
			revoked: true,
			newStorage: true,
			oldLease: "free",
			retained: "<html>Existing local artefact export</html>",
			draft: "<html>Existing draft</html>",
			bindings: [],
		});
		await expect(access(join(current.paths.exports, "retained.html"))).rejects.toMatchObject({ code: "ENOENT" });
		value.unsubscribe();
		const after = observeConfiguration(host.runtime.session);
		await host.runtime.session.prompt("/artefacts");
		after.unsubscribe();
		await host.runtime.dispose();
		expect({
			results: after.results,
			lease: await probeRuntimeLease(current.paths.leases, current.leaseId),
			errors: host.errors,
		}).toStrictEqual({ results: [configurationResult(host.directory, next, saved)], lease: "free", errors: [] });
	});

	it("preserves canonical authoring across an unchanged-root reload and releases its native lease on shutdown", async () => {
		const value = await fixture();
		const { host } = value;
		const client = host.active().connect("companion");
		const receipt = await client.create(
			{ format: "html", title: "Retained", description: "Existing artefact", feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const original = lastRoot(value.roots);
		await host.runtime.session.reload();
		const current = lastRoot(value.roots);
		expect({ path: current.path, storageId: current.identity.storageId, revoked: client.signal.aborted }).toStrictEqual(
			{ path: original.path, storageId: original.identity.storageId, revoked: true },
		);
		await expect(host.active().connect("companion").bindings()).resolves.toStrictEqual([receipt.binding]);
		await expect(probeRuntimeLease(original.paths.leases, original.leaseId)).resolves.toBe("free");
		await host.runtime.dispose();
		await expect(probeRuntimeLease(current.paths.leases, current.leaseId)).resolves.toBe("free");
		expect(host.errors).toStrictEqual([]);
		value.unsubscribe();
	});

	it("uses only native UI notifications in TUI mode", async () => {
		const value = await fixture();
		const notifications: { readonly message: string; readonly type: string | undefined }[] = [];
		await value.host.runtime.session.bindExtensions({
			mode: "tui",
			uiContext: {
				...value.ui(),
				notify: (message, type) => {
					notifications.push({ message, type });
				},
			},
		});
		await value.host.runtime.session.prompt("/artefacts config");
		const expected = configurationResult(value.host.directory, join(value.host.directory, "agent/artefacts"), {
			schemaVersion: 1,
		});
		expect(notifications).toStrictEqual([{ message: JSON.stringify(expected, undefined, 2), type: "info" }]);
		expect({ messages: value.results, opened: value.roots.length }).toStrictEqual({ messages: [], opened: 1 });
		value.unsubscribe();
	});

	it("returns a checked failure without saving invalid command input", async () => {
		const value = await fixture();
		await value.host.runtime.session.prompt("/artefacts config storageRoot relative");
		expect(value.results).toStrictEqual([
			{ schemaVersion: 1, ok: false, error: { code: "invalid_input", message: "Artefact configuration is invalid." } },
		]);
		await expect(access(join(value.host.directory, "agent/artefacts.json"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(value.host.errors).toStrictEqual([]);
		value.unsubscribe();
	});

	it("rejects plain print mode before saving or sending configuration messages", async () => {
		const value = await fixture("print");
		await value.host.runtime.session.prompt(`/artefacts config storageRoot ${join(value.host.directory, "unused")}`);
		expect(value.results).toStrictEqual([]);
		await expect(access(join(value.host.directory, "agent/artefacts.json"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(value.host.errors).toStrictEqual([
			{
				extensionPath: "command:artefacts",
				event: "command",
				error: "/artefacts configuration does not support plain print mode. Use TUI, JSON or RPC.",
			},
		]);
		value.unsubscribe();
	});
});
