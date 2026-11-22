import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, open, readFile, realpath, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { PassThrough } from "node:stream";

import type { AgentSession, AgentSessionEvent, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import pMap from "p-map";
import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { JsonObject, ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, VersionRef } from "../../src/api/types.ts";
import { dataFields } from "../../src/domain/input-errors.ts";
import { createStandaloneArtefacts } from "../../src/extension.ts";
import { galleryCommand } from "../../src/pi/artefact-gallery-command.ts";
import type { AuthoringClient, GalleryLaunchResult } from "../../src/pi/authoring-runtime.ts";
import { handoffDesktopUrl } from "../../src/pi/desktop-url-handoff.ts";
import type { DesktopHandoffDependencies } from "../../src/pi/desktop-url-handoff.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import type { NativePiAuthoringOptions } from "../../src/pi/native-authoring.ts";
import { resolveToolOperationKey } from "../../src/pi/tool-operation-identity.ts";
import { InertPreviewError } from "../../src/server/inert-preview.ts";
import { startNodeGallery, startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { LockCancelledError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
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
	options: Pick<NativePiAuthoringOptions, "composition" | "createOptions" | "storeOptions"> & {
		readonly beforeCompact?: () => Promise<void>;
		readonly persistent?: boolean;
	} = {},
) {
	const roots: StoreRoot[] = [];
	const state: { ui?: ExtensionUIContext } = {};
	const host = await authoringRuntimeFixture({
		mode,
		extensionTools: true,
		...(options.persistent === true ? { persistent: true } : {}),
		register: (pi, lifecycle, paths) => {
			pi.on("session_start", (_event, ctx) => {
				state.ui = ctx.ui;
			});
			const { beforeCompact } = options;
			if (beforeCompact !== undefined) {
				pi.on("session_before_compact", async ({ preparation }) => {
					await beforeCompact();
					const { firstKeptEntryId, tokensBefore } = preparation;
					assert.ok(firstKeptEntryId !== undefined);
					return { compaction: { summary: "Offline compaction fixture", firstKeptEntryId, tokensBefore } };
				});
			}
			const { workspaceId, ...lifecycleOptions } = lifecycle;
			assert.equal(typeof workspaceId, "string");
			return registerNativePiAuthoring(pi, {
				...lifecycleOptions,
				...(options.createOptions === undefined ? {} : { createOptions: options.createOptions }),
				composition: { ...lifecycleOptions.composition, ...options.composition },
				...(standalone ? {} : { workspaceId: "embedded:workspace/../unchanged" }),
				getAgentDir: () => agentDirectory(paths.agentDir),
				openStore: async (path) => {
					const root = await StoreRoot.open(path, options.storeOptions);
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

async function galleryLaunchRefusalFixture(withOpener: boolean) {
	const started: { readonly scope: string; readonly url: string }[] = [];
	const launches: string[] = [];
	const closed: string[] = [];
	const value = await fixture("json", undefined, false, {
		composition: {
			staticPreview: {
				startGallery: async (scope, read) => {
					const gallery = await startNodeGallery(scope, read);
					started.push({ scope, url: gallery.url });
					return {
						...gallery,
						close: async () => {
							await gallery.close();
							closed.push(gallery.url);
						},
					};
				},
				...(withOpener
					? {
							launch: (url: string) => {
								launches.push(url);
								return Promise.reject(new Error(`Opener refused ${url}`));
							},
						}
					: {}),
			},
		},
	});
	return { ...value, started, launches, closed };
}

function fetchLoopback(value: string): Promise<Response> {
	const url = new URL(value);
	assert.equal(url.protocol, "http:");
	assert.equal(url.hostname, "127.0.0.1");
	return fetch(url, { redirect: "error" });
}

function assertGalleryStylesheet(response: Readonly<Response>, html: string): void {
	const stylesheets = html.split("<style>");
	assert.equal(stylesheets.length, 2);
	const stylesheet = stylesheets[1]?.split("</style>");
	assert.equal(stylesheet?.length, 2);
	const css = stylesheet?.[0];
	assert.ok(css !== undefined && css.includes(":focus-visible"));
	const hash = createHash("sha256").update(css).digest("base64");
	assert.equal(
		response.headers.get("content-security-policy"),
		`default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none';`,
	);
}

function elementText(element: ReadonlyDeep<DefaultTreeAdapterTypes.Element>): string {
	return element.childNodes
		.map((child) => ("value" in child ? child.value : ""))
		.join("")
		.trim();
}

function publishedVersionCount(node: ReadonlyDeep<DefaultTreeAdapterTypes.Node>): string | undefined {
	if (!("childNodes" in node)) {
		return undefined;
	}
	const { childNodes } = node;
	const label = childNodes.findIndex(
		(child) => "tagName" in child && child.tagName === "dt" && elementText(child) === "Published versions",
	);
	if (label !== -1) {
		const definition = childNodes.slice(label + 1).find((child) => "tagName" in child);
		return definition?.tagName === "dd" ? elementText(definition) : undefined;
	}
	return childNodes.map((child) => publishedVersionCount(child)).find((count) => count !== undefined);
}

function galleryCatalogueBarrier(fenceCount: number) {
	const galleryRequest = new AsyncLocalStorage<boolean>();
	const released = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const locks = new KernelLocks();
	let fencesUntilBarrier = fenceCount;
	const options: Pick<NativePiAuthoringOptions, "composition" | "storeOptions"> = {
		composition: {
			staticPreview: {
				start: startNodeInertPreview,
				startGallery: (scope, read) =>
					startNodeGallery(scope, (input, setResponseGuard) =>
						galleryRequest.run(input.artefactId !== undefined, () => read(input, setResponseGuard)),
					),
				viewerId: randomUUID,
			},
		},
		storeOptions: {
			locks: {
				probe: (path) => locks.probe(path),
				acquire: async (path, lockOptions) => {
					const lock = await locks.acquire(path, lockOptions);
					if (galleryRequest.getStore() !== true || !path.endsWith("/operations.lock") || --fencesUntilBarrier !== 0) {
						return lock;
					}
					return {
						run: lock.run.bind(lock),
						close: async () => {
							await lock.close();
							released.resolve();
							await resume.promise;
						},
					};
				},
			},
		},
	};
	return { options, released, resume };
}

function holdFirstGalleryPayloadRead() {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let payloadReads = 0;
	return {
		entered: entered.promise,
		resume: resume.resolve,
		payloadReads: () => payloadReads,
		openRead: async (path: string) => {
			const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			if (path.endsWith("/files/index.html") && ++payloadReads === 1) {
				entered.resolve();
				await resume.promise;
			}
			return handle;
		},
	};
}

function publishGalleryDispatch(client: AuthoringClient, binding: BindingSnapshot, versionDescription: string) {
	return client.publish(
		{
			bindingId: binding.id,
			expectedBindingGeneration: binding.generation,
			...(binding.selectedVersion === undefined ? {} : { base_version: binding.selectedVersion.version }),
			versionDescription,
			source: {
				kind: "files",
				files: [{ path: "index.html", content: { kind: "utf8", text: "<p>Quokka field report</p>" } }],
			},
		},
		{ operationId: newOperationId() },
	);
}

async function pendingGalleryStartupFixture() {
	const handoff = Promise.withResolvers<{ readonly url: string; readonly signal: Readonly<AbortSignal> }>();
	const finishOpener = Promise.withResolvers<void>();
	const deadline = Promise.withResolvers<() => void>();
	const payload = holdFirstGalleryPayloadRead();
	const catalogue = Promise.withResolvers<readonly PromiseSettledResult<unknown>[]>();
	const closing = Promise.withResolvers<void>();
	let closed = false;
	const { host, ui, unsubscribe } = await fixture("json", undefined, false, {
		createOptions: { catalogueTextReadIo: { openRead: payload.openRead } },
		composition: {
			staticPreview: {
				launch: (url, signal) => {
					handoff.resolve({ url, signal });
					return finishOpener.promise;
				},
				scheduleLaunchTimeout: (expire) => {
					deadline.resolve(expire);
					return () => {};
				},
				startGallery: async (scope, read, isRequestActive) => {
					const gallery = await startNodeGallery(
						scope,
						(query, setResponseGuard) => {
							const work = read(query, setResponseGuard);
							catalogue.resolve(Promise.allSettled([work]));
							return work;
						},
						isRequestActive,
					);
					return {
						...gallery,
						close: async () => {
							const drained = gallery.close();
							closing.resolve();
							await drained;
							closed = true;
						},
					};
				},
			},
		},
	});
	const { session } = host.runtime;
	const notices: { readonly message: string; readonly type: string | undefined }[] = [];
	const origin = {
		...ui(),
		notify: (message: string, type?: string) => {
			notices.push({ message, type });
		},
	};
	await session.bindExtensions({ mode: "tui", uiContext: origin });
	const runtime = host.active();
	const client = runtime.connect("gallery-admission-observer");
	await pMap(
		["First dispatch", "Second dispatch"],
		async (title) => {
			const draft = await client.create(
				{ format: "html", title, description: "Pending gallery handoff", feedback: "consumer" },
				{ operationId: newOperationId() },
			);
			await publishGalleryDispatch(client, draft.binding, title);
		},
		{ concurrency: 1 },
	);
	return {
		host,
		session,
		runtime,
		client,
		notices,
		handoff: handoff.promise,
		finishOpener,
		deadline: deadline.promise,
		payload,
		catalogue: catalogue.promise,
		closing: closing.promise,
		closed: () => closed,
		replaceTui: () => {
			session.extensionRunner.setUIContext({ ...origin }, "tui");
		},
		unsubscribe,
	};
}

type PendingGalleryStartup = Awaited<ReturnType<typeof pendingGalleryStartupFixture>>;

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

function assertGalleryToolResult(
	session: ReadonlyDeep<Pick<AgentSession, "sessionManager">>,
	events: ReadonlyDeep<AgentSessionEvent[]>,
	toolCallId: string,
	value: {
		readonly kind: "gallery";
		readonly launch: "not-requested" | "opened" | "failed" | "unavailable";
		readonly instruction?: string;
	},
	url?: string,
) {
	const expected = { schemaVersion: 1, ok: true, action: "open", value };
	const execution = events.find((event) => event.type === "tool_execution_end" && event.toolCallId === toolCallId);
	assert.ok(execution?.type === "tool_execution_end");
	const result: unknown = execution.result;
	const fields = dataFields(result);
	const content = fields.get("content");
	const details = fields.get("details");
	const entries = session.sessionManager.getEntries();
	const persisted = entries.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId
			? [{ content: entry.message.content, details: entry.message.details }]
			: [],
	);
	expect({
		content,
		result: dataFields(details).get("result"),
		structuredContent: fields.get("structuredContent"),
		isError: execution.isError,
	}).toStrictEqual({
		content: [{ type: "text", text: JSON.stringify(expected, undefined, 2) }],
		result: expected,
		structuredContent: expected,
		isError: false,
	});
	expect(persisted).toStrictEqual([{ content, details }]);
	expect(url === undefined || !JSON.stringify({ result, entries }).includes(url)).toBe(true);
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

	it("hands off a gallery through the released Pi slash command without persisting a bearer", async () => {
		const started: string[] = [];
		const launched: string[] = [];
		const { host, ui, events, messages, unsubscribe } = await fixture("json", undefined, false, {
			persistent: true,
			beforeCompact: () => Promise.resolve(),
			composition: {
				staticPreview: {
					startGallery: async (scope, read, isRequestActive) => {
						const gallery = await startNodeGallery(scope, read, isRequestActive);
						started.push(gallery.url);
						return gallery;
					},
					launch: (url) => {
						launched.push(url);
						return Promise.resolve();
					},
				},
			},
		});
		const { session } = host.runtime;
		const notices: unknown[] = [];
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...ui(),
				notify: (message, type) => {
					notices.push({ message, type });
				},
			},
		});
		const client = host.active().connect("artefact-tool");
		const toolCallId = "native/static/gallery";
		await invokeTool(
			session,
			(stream) => {
				const previous = session.agent.streamFunction;
				session.agent.streamFunction = stream;
				return () => {
					session.agent.streamFunction = previous;
				};
			},
			toolCallId,
			{ action: "open", viewer: "static", target: { kind: "gallery", scope: "workspace" } },
		);
		assertGalleryToolResult(session, events, toolCallId, {
			kind: "gallery",
			launch: "not-requested",
			instruction: "In the Pi TUI, type /artefacts gallery workspace. A browser opener must be available.",
		});
		expect({ started, launched, notices, messages }).toStrictEqual({
			started: [],
			launched: [],
			notices: [],
			messages: [],
		});
		const entries = structuredClone(session.sessionManager.getEntries());
		const path = session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		const persisted = await readFile(path, "utf8");
		await session.prompt("/artefacts gallery workspace");
		const [url] = launched;
		assert.ok(url !== undefined);
		expect({ started, launched, notices, messages, entries: session.sessionManager.getEntries() }).toStrictEqual({
			started: [url],
			launched: [url],
			notices: [{ message: "Artefact gallery handoff succeeded.", type: "info" }],
			messages: [],
			entries,
		});
		const after = await readFile(path, "utf8");
		assert.equal(after, persisted);
		expect(JSON.stringify({ notices, events, entries, persisted })).not.toContain(url);
		session.extensionRunner.setUIContext(ui(), "json");
		const initial = await fetchLoopback(url);
		const initialPage = await initial.text();
		assertGalleryStylesheet(initial, initialPage);
		const oversizedQuery = new URLSearchParams({ scope: "global", query: "é".repeat(513) });
		const invalid = await fetchLoopback(`${url}?${oversizedQuery.toString()}`);
		const invalidPage = await invalid.text();
		assert.equal(invalid.status, 400);
		const restart = `${new URL(url).pathname}?scope=global&amp;query=`;
		assert.ok(
			invalidPage.includes(`<a href="${restart}">Start search again</a>`),
			"Restart must clear the invalid query",
		);
		const created = await client.create(
			{ format: "html", title: "Release notes", description: "Native gallery", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const published = await client.publish(
			{
				bindingId: created.binding.id,
				expectedBindingGeneration: created.binding.generation,
				versionDescription: "A real published version",
				source: {
					kind: "files",
					files: [
						{
							path: "index.html",
							content: {
								kind: "utf8",
								text: "<p>Quokka field report</p><script>Secret authored script</script>",
							},
						},
					],
				},
			},
			{ operationId: newOperationId() },
		);
		const before = {
			bindings: await client.bindings(),
			operations: await client.operations(),
			appends: structuredClone(host.appendCalls),
		};
		const search = await fetch(`${url}?scope=session&query=Quokka`);
		const searchPage = await search.text();
		const detail = await fetch(`${url}?scope=session&query=Quokka&artefactId=${published.version.ref.artefactId}`);
		const detailPage = await detail.text();
		const omitted = await fetch(`${url}?scope=session&query=Secret+authored`);
		const omittedPage = await omitted.text();
		expect({
			statuses: [initial.status, search.status, detail.status, omitted.status],
			empty: initialPage.includes("No matching artefacts."),
			workspaceSelected: initialPage.includes('<option value="workspace" selected>'),
			live: searchPage.includes("Release notes"),
			provenance: [session.sessionManager.getSessionId(), "embedded:workspace/../unchanged"].map((value) =>
				detailPage.includes(value),
			),
			version: detailPage.includes("A real published version"),
			source: detailPage.includes("Quokka field report"),
			scriptOmitted: omittedPage.includes("No matching artefacts."),
			bindings: await client.bindings(),
			operations: await client.operations(),
			appends: host.appendCalls,
		}).toStrictEqual({
			statuses: [200, 200, 200, 200],
			empty: true,
			workspaceSelected: true,
			live: true,
			provenance: [true, true],
			version: true,
			source: false,
			scriptOmitted: true,
			...before,
		});
		const { sessionManager } = session;
		sessionManager.appendMessage({ role: "user", content: "Earlier turn", timestamp: 1 });
		sessionManager.appendMessage({ role: "user", content: "Recent text. ".repeat(8000), timestamp: 2 });
		await session.compact();
		const compacted = await fetchLoopback(url);
		assert.deepStrictEqual(
			{ leafType: sessionManager.getBranch().at(-1)?.type, status: compacted.status },
			{
				leafType: "compaction",
				status: 200,
			},
		);
		await compacted.text();
		await host.active().close();
		await expect(fetch(url)).rejects.toBeInstanceOf(TypeError);
		unsubscribe();
	});

	it("offers a retry during manual compaction without starting or handing off a stale gallery", async () => {
		const compacting = Promise.withResolvers<void>();
		const finishCompacting = Promise.withResolvers<void>();
		const starting = Promise.withResolvers<void>();
		const finishStarting = Promise.withResolvers<void>();
		const startGates = [finishStarting.promise];
		let startCount = 0;
		const started: string[] = [];
		const closed: string[] = [];
		const launched: string[] = [];
		const { host, ui, unsubscribe } = await fixture("json", undefined, false, {
			beforeCompact: async () => {
				compacting.resolve();
				await finishCompacting.promise;
			},
			composition: {
				staticPreview: {
					startGallery: async (scope, read) => {
						startCount += 1;
						starting.resolve();
						await Promise.all(startGates.splice(0));
						const gallery = await startNodeGallery(scope, read);
						started.push(gallery.url);
						return {
							...gallery,
							close: async () => {
								await gallery.close();
								closed.push(gallery.url);
							},
						};
					},
					launch: (url) => {
						launched.push(url);
						return Promise.resolve();
					},
				},
			},
		});
		const { session } = host.runtime;
		const notices: unknown[] = [];
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...ui(),
				notify: (message, type) => {
					notices.push({ message, type });
				},
			},
		});
		session.sessionManager.appendMessage({ role: "user", content: "Earlier turn", timestamp: 1 });
		session.sessionManager.appendMessage({ role: "user", content: "Recent text. ".repeat(8000), timestamp: 2 });
		const command = "/artefacts gallery";
		const pending = session.prompt(command);
		let compact: Promise<unknown> = Promise.resolve();
		try {
			await expect(Promise.race([starting.promise.then(() => "starting"), pending])).resolves.toBe("starting");
			compact = session.compact();
			await expect(Promise.race([compacting.promise.then(() => "compacting"), compact])).resolves.toBe("compacting");
			const branch = session.sessionManager.getBranch();
			const retry = { message: "Pi is busy. Retry /artefacts gallery when Pi is idle.", type: "error" };
			await session.prompt(command);
			finishStarting.resolve();
			await pending;
			expect({
				startCount,
				drained: closed[0] === started[0],
				closeCount: closed.length,
				launchCount: launched.length,
				notices,
				branch: session.sessionManager.getBranch(),
				errors: host.errors,
			}).toStrictEqual({
				startCount: 1,
				drained: true,
				closeCount: 1,
				launchCount: 0,
				notices: [retry],
				branch,
				errors: [],
			});
			finishCompacting.resolve();
			await compact;
			await session.prompt(command);
			expect({
				startCount,
				handedOff: launched[0] === started[1],
				launchCount: launched.length,
				notices,
			}).toStrictEqual({
				startCount: 2,
				handedOff: true,
				launchCount: 1,
				notices: [retry, { message: "Artefact gallery handoff succeeded.", type: "info" }],
			});
		} finally {
			finishStarting.resolve();
			finishCompacting.resolve();
			await Promise.allSettled([pending, compact]);
			unsubscribe();
		}
	});

	it.each([
		{
			phase: "helper lookup",
			duringLookup: (becomeBusy: () => void, preparing: Promise<unknown>) => {
				becomeBusy();
				return preparing;
			},
			duringSpawn: () => {},
			admitRun: () => {},
			unrefs: 0,
			pipesClosed: [],
		},
		{
			phase: "helper lookup with an established run",
			duringLookup: (becomeBusy: () => void, preparing: Promise<unknown>) => {
				becomeBusy();
				return preparing;
			},
			duringSpawn: () => {},
			admitRun: async (resume: () => void, active: Promise<Readonly<AbortSignal> | void>) => {
				resume();
				const signal = await active;
				assert.ok(signal);
				assert.equal(signal.aborted, false);
				return signal;
			},
			unrefs: 0,
			pipesClosed: [],
		},
		{
			phase: "bootstrap spawn",
			duringLookup: () => Promise.resolve(),
			duringSpawn: (becomeBusy: () => void) => {
				becomeBusy();
			},
			admitRun: () => {},
			unrefs: 1,
			pipesClosed: [true],
		},
	])(
		"does not transfer the standalone gallery bearer when Pi becomes busy during $phase",
		async ({ duringLookup, duringSpawn, admitRun, unrefs: expectedUnrefs, pipesClosed }) => {
			const lookup = Promise.withResolvers<void>();
			const finishLookup = Promise.withResolvers<boolean>();
			const preparing = Promise.withResolvers<{ idle: boolean; signal: Readonly<AbortSignal> | undefined }>();
			const finishPreparing = Promise.withResolvers<void>();
			const run = Promise.withResolvers<Readonly<AbortSignal> | undefined>();
			const finishRun = Promise.withResolvers<void>();
			const pipes: PassThrough[] = [];
			let writes = 0;
			let unrefs = 0;
			const controls: { becomeBusy?: () => void } = {};
			const uiContext = Promise.withResolvers<ExtensionUIContext>();
			const host = await authoringRuntimeFixture({
				mode: "json",
				register: (pi, _lifecycle, paths) => {
					pi.on("session_start", (_event, ctx) => {
						uiContext.resolve(ctx.ui);
					});
					pi.on("before_agent_start", async (_event, ctx) => {
						preparing.resolve({ idle: ctx.isIdle(), signal: ctx.signal });
						await finishPreparing.promise;
					});
					return createStandaloneArtefacts(
						{
							platform: "linux",
							nodeExecutable: "/host/bin/node",
							bootstrapPath: () => "/package/dist/node/pi/desktop-url-exec.js",
							childProcessDebugEnabled: () => false,
							environment: () => ({ PATH: "/host/bin" }),
							realpath: (path) => Promise.resolve(path),
							isDirectory: (path) => Promise.resolve(path === "/host/bin"),
							isExecutableFile: (path) => {
								assert.equal(path, "/host/bin/gio");
								lookup.resolve();
								return finishLookup.promise;
							},
							spawn: () => {
								controls.becomeBusy?.();
								const stdin = new PassThrough();
								stdin.on("data", () => {
									writes += 1;
								});
								pipes.push(stdin);
								const child = Object.assign(new ChildProcess(), {
									stdin,
									unref: () => {
										unrefs += 1;
									},
								});
								queueMicrotask(() => {
									child.emit("exit", 0);
								});
								return child;
							},
						},
						() => paths.agentDir,
					)(pi);
				},
			});
			fixtures.push(host);
			const { session } = host.runtime;
			const notices: unknown[] = [];
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...(await uiContext.promise),
					notify: (message, type) => {
						notices.push({ message, type });
					},
				},
			});
			const sdk = await loadSdkPublicExport("@earendil-works/pi-ai");
			assert.ok(hasStreamFactory(sdk));
			const stream = session.agent.streamFunction;
			session.agent.streamFunction = async (model) => {
				const result = sdk.createAssistantMessageEventStream();
				run.resolve(session.extensionRunner.createCommandContext().signal);
				await finishRun.promise;
				result.push({
					type: "done",
					reason: "stop",
					message: {
						role: "assistant",
						api: model.api,
						provider: model.provider,
						model: model.id,
						content: [{ type: "text", text: "Finished" }],
						stopReason: "stop",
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
				return result;
			};
			let turn = Promise.resolve();
			const becomeBusy = (): void => {
				turn = session.sendCustomMessage(
					{ customType: "gallery-transition", content: "Go busy", display: false },
					{ triggerTurn: true },
				);
			};
			controls.becomeBusy = () => {
				duringSpawn(becomeBusy);
			};
			const pending = session.prompt("/artefacts gallery");
			try {
				await expect(Promise.race([lookup.promise.then(() => "lookup"), pending])).resolves.toBe("lookup");
				const ctx = session.extensionRunner.createCommandContext();
				expect({ idle: ctx.isIdle(), signal: ctx.signal }).toStrictEqual({ idle: true, signal: undefined });
				await duringLookup(becomeBusy, preparing.promise);
				const signal = await admitRun(finishPreparing.resolve, Promise.race([run.promise, turn]));
				finishLookup.resolve(true);
				await expect(Promise.race([preparing.promise, pending])).resolves.toStrictEqual({
					idle: false,
					signal: undefined,
				});
				await pending;
				expect({
					idle: ctx.isIdle(),
					matchesHeldRun: ctx.signal === signal,
					writes,
					unrefs,
					closed: pipes.map((pipe) => pipe.destroyed),
					notices,
				}).toStrictEqual({
					idle: false,
					matchesHeldRun: true,
					writes: 0,
					unrefs: expectedUnrefs,
					closed: pipesClosed,
					notices: [],
				});
			} finally {
				finishLookup.resolve(true);
				finishPreparing.resolve();
				finishRun.resolve();
				await Promise.allSettled([pending, turn]);
				session.agent.streamFunction = stream;
			}
		},
	);

	it.each<{
		readonly transition: string;
		readonly change: (replaceUI: (mode: "tui" | "json") => void, append: () => void) => void;
		readonly mode: "tui" | "json";
		readonly originalUI: boolean;
		readonly leafChanged: boolean;
	}>([
		{
			transition: "TUI context replacement",
			change: (replaceUI) => {
				replaceUI("tui");
			},
			mode: "tui",
			originalUI: false,
			leafChanged: false,
		},
		{
			transition: "switch to JSON mode",
			change: (replaceUI) => {
				replaceUI("json");
			},
			mode: "json",
			originalUI: false,
			leafChanged: false,
		},
		{
			transition: "a leaf append without a turn",
			change: (_replaceUI, append) => {
				append();
			},
			mode: "tui",
			originalUI: true,
			leafChanged: true,
		},
	])("revokes and drains a gallery command during helper lookup on $transition", async (expected) => {
		const lookup = Promise.withResolvers<void>();
		const finishLookup = Promise.withResolvers<boolean>();
		const started = Promise.withResolvers<string>();
		const closed: string[] = [];
		let writes = 0;
		let spawns = 0;
		const handoff: DesktopHandoffDependencies = {
			platform: "linux",
			nodeExecutable: "/host/bin/node",
			bootstrapPath: () => "/package/dist/node/pi/desktop-url-exec.js",
			childProcessDebugEnabled: () => false,
			environment: () => ({ PATH: "/host/bin" }),
			realpath: (path) => Promise.resolve(path),
			isDirectory: (path) => Promise.resolve(path === "/host/bin"),
			isExecutableFile: (path) => {
				assert.equal(path, "/host/bin/gio");
				lookup.resolve();
				return finishLookup.promise;
			},
			spawn: () => {
				spawns += 1;
				const stdin = new PassThrough();
				stdin.on("data", () => {
					writes += 1;
				});
				const child = Object.assign(new ChildProcess(), { stdin });
				queueMicrotask(() => {
					child.emit("exit", 0);
				});
				return child;
			},
		};
		const host = await authoringRuntimeFixture({
			mode: "json",
			register: (pi, _lifecycle, paths) =>
				registerNativePiAuthoring(pi, {
					getAgentDir: () => paths.agentDir,
					composition: {
						staticPreview: {
							startGallery: async (scope, read) => {
								const gallery = await startNodeGallery(scope, read);
								started.resolve(gallery.url);
								return {
									...gallery,
									close: async () => {
										await gallery.close();
										closed.push(gallery.url);
									},
								};
							},
							launch: (url, signal, requireCurrent) =>
								handoffDesktopUrl(url, signal, handoff, paths.cwd, requireCurrent),
						},
					},
				}),
		});
		fixtures.push(host);
		const { session } = host.runtime;
		const { extensionRunner, sessionManager } = session;
		const originalNotices: unknown[] = [];
		const replacementNotices: unknown[] = [];
		const ui = extensionRunner.getUIContext();
		extensionRunner.setUIContext(
			{
				...ui,
				notify: (message, type) => {
					originalNotices.push({ message, type });
				},
			},
			"tui",
		);
		const origin = extensionRunner.getUIContext();
		sessionManager.appendMessage({ role: "user", content: "Keep the live branch", timestamp: 1 });
		const branch = sessionManager.getBranch();
		const runtime = host.active();
		const client = runtime.connect("native-gallery-ui-transition");
		const pending = session.prompt("/artefacts gallery");
		try {
			await expect(Promise.race([lookup.promise.then(() => "lookup"), pending])).resolves.toBe("lookup");
			const url = await started.promise;
			const response = await fetchLoopback(url);
			assert.equal(response.status, 200);
			await response.text();
			const leaf = sessionManager.getLeafId();
			expected.change(
				(mode) => {
					extensionRunner.setUIContext(
						{
							...ui,
							notify: (message, type) => {
								replacementNotices.push({ message, type });
							},
						},
						mode,
					);
				},
				() => {
					sessionManager.appendMessage({
						role: "user",
						content: "Advance the same branch without a turn",
						timestamp: 2,
					});
				},
			);
			const ctx = extensionRunner.createCommandContext();
			expect({
				mode: ctx.mode,
				hasUI: ctx.hasUI,
				originalUI: ctx.ui === origin,
				signal: ctx.signal,
				leafChanged: sessionManager.getLeafId() !== leaf,
			}).toStrictEqual({
				mode: expected.mode,
				hasUI: true,
				originalUI: expected.originalUI,
				signal: undefined,
				leafChanged: expected.leafChanged,
			});
			const expectedBranch = sessionManager.getBranch();
			expect(expectedBranch.slice(0, branch.length)).toStrictEqual(branch);
			finishLookup.resolve(true);
			await pending;
			expect({
				spawns,
				writes,
				closed: closed.map((closedUrl) => closedUrl === url),
				originalNotices,
				replacementNotices,
				branch: sessionManager.getBranch(),
				idle: session.isIdle,
				sameRuntime: host.active() === runtime,
				aborted: client.signal.aborted,
				errors: host.errors,
			}).toStrictEqual({
				spawns: 0,
				writes: 0,
				closed: [true],
				originalNotices: [],
				replacementNotices: [],
				branch: expectedBranch,
				idle: true,
				sameRuntime: true,
				aborted: false,
				errors: [],
			});
			await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
		} finally {
			finishLookup.resolve(true);
			await pending;
		}
	});

	it.each<{
		readonly transition: string;
		readonly change: (replaceUi: (mode: "tui" | "json") => void, rebuild: () => Promise<void>) => void | Promise<void>;
		readonly mode: "tui" | "json";
		readonly sameUi: boolean;
		readonly closeFailures: (url: string) => readonly Error[];
		readonly completedCloses: number;
		readonly drainOrder: readonly ["listener", "catalogue"] | readonly ["catalogue", "listener"];
	}>([
		{
			transition: "a replaced UI in TUI mode",
			change: (replaceUi) => {
				replaceUi("tui");
			},
			mode: "tui",
			sameUi: false,
			closeFailures: () => [],
			completedCloses: 1,
			drainOrder: ["catalogue", "listener"],
		},
		{
			transition: "a replaced UI in JSON mode",
			change: (replaceUi) => {
				replaceUi("json");
			},
			mode: "json",
			sameUi: false,
			closeFailures: () => [],
			completedCloses: 1,
			drainOrder: ["catalogue", "listener"],
		},
		{
			transition: "a replaced TUI with a failed late close",
			change: (replaceUi) => {
				replaceUi("tui");
			},
			mode: "tui",
			sameUi: false,
			closeFailures: (url) => [new InertPreviewError(`Close failed for ${url}`)],
			completedCloses: 0,
			drainOrder: ["listener", "catalogue"],
		},
		{
			transition: "a same-branch rebuild",
			change: (_replaceUi, rebuild) => rebuild(),
			mode: "tui",
			sameUi: true,
			closeFailures: () => [],
			completedCloses: 1,
			drainOrder: ["listener", "catalogue"],
		},
	])(
		"drains an opened gallery when the command resumes after $transition",
		async ({ change, mode, sameUi, drainOrder, closeFailures, completedCloses }) => {
			const expectedDiagnostics: Error[] = [];
			const promoted = Promise.withResolvers<GalleryLaunchResult>();
			const resumeCommand = Promise.withResolvers<void>();
			const closeStarted = Promise.withResolvers<void>();
			const releaseClose = Promise.withResolvers<void>();
			const closeReleased = Promise.withResolvers<void>();
			const payload = holdFirstGalleryPayloadRead();
			const catalogue = Promise.withResolvers<readonly PromiseSettledResult<unknown>[]>();
			const launches: string[] = [];
			const closed: string[] = [];
			const { host, unsubscribe } = await fixture("json", undefined, false, {
				createOptions: { catalogueTextReadIo: { openRead: payload.openRead } },
				composition: {
					staticPreview: {
						startGallery: async (scope, read, isRequestActive) => {
							const gallery = await startNodeGallery(
								scope,
								(query, setResponseGuard) => {
									const work = read(query, setResponseGuard);
									catalogue.resolve(Promise.allSettled([work]));
									return work;
								},
								isRequestActive,
							);
							const faults = [...closeFailures(gallery.url)];
							expectedDiagnostics.push(...faults);
							return {
								...gallery,
								close: async () => {
									const drained = gallery.close();
									closeStarted.resolve();
									await releaseClose.promise;
									closeReleased.resolve();
									await drained;
									for (const fault of faults.splice(0, 1)) {
										throw fault;
									}
									closed.push(gallery.url);
								},
							};
						},
						launch: (url, _signal, requireCurrent) => {
							requireCurrent();
							launches.push(url);
							return Promise.resolve();
						},
					},
				},
			});
			const { extensionRunner, sessionManager } = host.runtime.session;
			const ui = extensionRunner.getUIContext();
			const notices: unknown[] = [];
			const bind = (name: string, bindingMode: "tui" | "json"): void => {
				extensionRunner.setUIContext(
					{
						...ui,
						notify: (message, type) => {
							notices.push({ name, message, type });
						},
					},
					bindingMode,
				);
			};
			bind("original", "tui");
			const ctx = extensionRunner.createCommandContext();
			const origin = ctx.ui;
			const runtime = host.active();
			const client = runtime.connect("artefact-gallery-command");
			const draft = await client.create(
				{ format: "html", title: "Drain fixture", description: "Promoted gallery handoff", feedback: "consumer" },
				{ operationId: newOperationId() },
			);
			const publication = await publishGalleryDispatch(client, draft.binding, "Published drain fixture");
			const { url: independentUrl } = await client.open({
				target: { kind: "version", ref: publication.version.ref },
				viewer: "static",
			});
			const command = galleryCommand("", ctx, () => ({
				...client,
				admitGalleryLaunch: (...args) => {
					const admission = client.admitGalleryLaunch(...args);
					return {
						...admission,
						launch: async () => {
							const launch = await admission.launch();
							promoted.resolve(launch);
							await resumeCommand.promise;
							return launch;
						},
					};
				},
			}));
			const pending = (async () => {
				await command;
				return "command finished";
			})();
			const checkIndependentViewer = async (): Promise<string> => {
				const response = await fetchLoopback(independentUrl);
				expect(response.status).toBe(200);
				await response.text();
				return "independent viewer responded";
			};
			try {
				assert.equal(await Promise.race([promoted.promise, pending]), "opened");
				const [url] = launches;
				assert.ok(url !== undefined);
				const inFlight = Promise.allSettled([fetchLoopback(`${url}?query=Quokka`)]);
				assert.equal(await Promise.race([payload.entered.then(() => "reading"), inFlight]), "reading");
				const branch = sessionManager.getBranch();
				await change(
					(replacementMode) => {
						bind("replacement", replacementMode);
					},
					() => runtime.rebuild(),
				);
				expect({
					mode: ctx.mode,
					hasUI: ctx.hasUI,
					sameUi: ctx.ui === origin,
					branch: sessionManager.getBranch(),
					sameRuntime: host.active() === runtime,
					aborted: client.signal.aborted,
				}).toStrictEqual({ mode, hasUI: true, sameUi, branch, sameRuntime: true, aborted: false });
				resumeCommand.resolve();
				assert.equal(await Promise.race([closeStarted.promise.then(() => "closing"), pending]), "closing");
				const [response] = await inFlight;
				assert.ok(response?.status === "rejected");
				assert.ok(response.reason instanceof TypeError);
				await assert.rejects(fetchLoopback(url), TypeError);
				await expect(Promise.race([pending, checkIndependentViewer()])).resolves.toBe("independent viewer responded");
				const drains = {
					listener: { release: releaseClose.resolve, released: closeReleased.promise },
					catalogue: { release: payload.resume, released: catalogue.promise },
				};
				const [first, last] = drainOrder;
				drains[first].release();
				await drains[first].released;
				await expect(Promise.race([pending, checkIndependentViewer()])).resolves.toBe("independent viewer responded");
				drains[last].release();
				await pending;
				const [read] = await catalogue.promise;
				assert.ok(read?.status === "rejected");
				assert.ok(read.reason instanceof LockCancelledError);
				await checkIndependentViewer();
				expect({
					aborted: client.signal.aborted,
					notices,
					diagnostics: host.diagnostics,
					errors: host.errors,
					closed,
				}).toStrictEqual({
					aborted: false,
					notices: [],
					diagnostics: expectedDiagnostics,
					errors: [],
					closed: [url].slice(0, completedCloses),
				});
				await runtime.close();
				expect(closed).toStrictEqual([url]);
			} finally {
				resumeCommand.resolve();
				releaseClose.resolve();
				payload.resume();
				await pending;
				client.dispose();
				unsubscribe();
			}
		},
	);

	it.each(["tui", "json"] as const)("revokes a transferred gallery during pending helper exit (%s)", async (mode) => {
		const transferred = Promise.withResolvers<string>();
		const closed = Promise.withResolvers<void>();
		let reads = 0;
		const stdin = new PassThrough();
		const child = Object.assign(new ChildProcess(), { stdin, unref: () => {} });
		stdin.setEncoding("utf8").on("data", (chunk: string) => {
			const request: unknown = JSON.parse(chunk);
			assert.ok(Array.isArray(request));
			const url: unknown = request[2];
			assert.ok(typeof url === "string");
			expect(request).toStrictEqual(["/host/bin/gio", "open", url, ["PATH=/host/bin"]]);
			transferred.resolve(url);
		});
		const handoff: DesktopHandoffDependencies = {
			platform: "linux",
			nodeExecutable: "/host/bin/node",
			bootstrapPath: () => "/package/dist/node/pi/desktop-url-exec.js",
			childProcessDebugEnabled: () => false,
			environment: () => ({ PATH: "/host/bin" }),
			realpath: (path) => Promise.resolve(path),
			isDirectory: (path) => Promise.resolve(path === "/host/bin"),
			isExecutableFile: (path) => Promise.resolve(path === "/host/bin/gio"),
			spawn: () => child,
		};
		const host = await authoringRuntimeFixture({
			mode: "json",
			register: (pi, _lifecycle, paths) =>
				registerNativePiAuthoring(pi, {
					getAgentDir: () => paths.agentDir,
					composition: {
						staticPreview: {
							startGallery: async (scope, read, isRequestActive) => {
								const gallery = await startNodeGallery(
									scope,
									(query, setResponseGuard) => {
										reads += 1;
										return read(query, setResponseGuard);
									},
									isRequestActive,
								);
								return {
									...gallery,
									close: async () => {
										await gallery.close();
										closed.resolve();
									},
								};
							},
							launch: (url, signal, requireCurrent) =>
								handoffDesktopUrl(url, signal, handoff, paths.cwd, requireCurrent),
							scheduleLaunchTimeout: () => () => {},
						},
					},
				}),
		});
		fixtures.push(host);
		const { session } = host.runtime;
		const { extensionRunner } = session;
		const ui = extensionRunner.getUIContext();
		const notices: unknown[] = [];
		const bind = (name: string, bindingMode: typeof mode): void => {
			extensionRunner.setUIContext(
				{
					...ui,
					notify: (message, type) => {
						notices.push({ name, message, type });
					},
				},
				bindingMode,
			);
		};
		bind("original", "tui");
		const runtime = host.active();
		const client = runtime.connect("gallery-origin-observer");
		await client.create(
			{
				format: "html",
				title: "Private handoff fixture",
				description: "Pending gallery handoff",
				feedback: "consumer",
			},
			{ operationId: newOperationId() },
		);
		const pending = session.prompt("/artefacts gallery");
		try {
			const url = await Promise.race([transferred.promise, pending]);
			assert.ok(url !== undefined);
			const allowed = await fetchLoopback(url);
			expect(allowed.status).toBe(200);
			await expect(allowed.text()).resolves.toContain("Private handoff fixture");
			bind("replacement", mode);
			await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
			// The listener must finish draining before the helper reports exit.
			await closed.promise;
			await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
			child.emit("exit", 0);
			await pending;
			expect({
				reads,
				notices,
				sameRuntime: host.active() === runtime,
				aborted: client.signal.aborted,
				errors: host.errors,
			}).toStrictEqual({
				reads: 1,
				notices: [],
				sameRuntime: true,
				aborted: false,
				errors: [],
			});
		} finally {
			child.emit("exit", 0);
			await pending;
		}
	});

	it.each<{
		readonly outcome: string;
		readonly openerAborted: boolean;
		readonly notices: PendingGalleryStartup["notices"];
		readonly trigger: (
			startup: ReadonlyDeep<Pick<PendingGalleryStartup, "runtime" | "replaceTui" | "finishOpener" | "deadline">>,
			url: string,
		) => void | Promise<void>;
	}>([
		{
			outcome: "same-branch rebuild detected by another request",
			openerAborted: true,
			notices: [],
			trigger: async ({ runtime }, url) => {
				await runtime.rebuild();
				await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
			},
		},
		{
			outcome: "TUI replacement detected by another request",
			openerAborted: true,
			notices: [],
			trigger: async ({ replaceTui }, url) => {
				replaceTui();
				await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
			},
		},
		{
			outcome: "helper failure",
			openerAborted: false,
			notices: [{ message: "Artefact gallery handoff failed.", type: "error" }],
			trigger: ({ finishOpener }) => {
				finishOpener.reject(new Error("Helper refused the URL"));
			},
		},
		{
			outcome: "handoff deadline",
			openerAborted: true,
			notices: [{ message: "Artefact gallery handoff failed.", type: "error" }],
			trigger: async ({ deadline }) => {
				(await deadline)();
			},
		},
		{
			outcome: "stale final authority",
			openerAborted: false,
			notices: [],
			trigger: ({ replaceTui, finishOpener }) => {
				replaceTui();
				finishOpener.resolve();
			},
		},
	])("cancels and drains a pending catalogue read after $outcome", async ({ trigger, openerAborted, notices }) => {
		const startup = await pendingGalleryStartupFixture();
		const { host, session, runtime, client, payload } = startup;
		const branch = session.sessionManager.getBranch();
		const pending = session.prompt("/artefacts gallery");
		try {
			const launched = await Promise.race([startup.handoff, pending]);
			assert.ok(launched !== undefined);
			const { url, signal } = launched;
			const first = Promise.allSettled([fetchLoopback(`${url}?query=Quokka`)]);
			try {
				await expect(Promise.race([payload.entered.then(() => "reading"), first])).resolves.toBe("reading");
				await trigger(startup, url);
				await expect(Promise.race([startup.closing.then(() => "closing"), pending])).resolves.toBe("closing");
				expect({ aborted: signal.aborted, closed: startup.closed() }).toStrictEqual({
					aborted: openerAborted,
					closed: false,
				});
			} finally {
				payload.resume();
				await first;
			}
			const [result] = await startup.catalogue;
			const [response] = await first;
			assert.ok(result?.status === "rejected");
			assert.ok(response?.status === "rejected");
			expect(result.reason).toBeInstanceOf(LockCancelledError);
			expect(response.reason).toBeInstanceOf(TypeError);
			await pending;
			expect({
				payloadReads: payload.payloadReads(),
				closed: startup.closed(),
				notices: startup.notices,
				branch: session.sessionManager.getBranch(),
				sameRuntime: host.active() === runtime,
				clientAborted: client.signal.aborted,
				errors: host.errors,
			}).toStrictEqual({
				payloadReads: 1,
				closed: true,
				notices,
				branch,
				sameRuntime: true,
				clientAborted: false,
				errors: [],
			});
		} finally {
			startup.finishOpener.resolve();
			await pending;
			startup.unsubscribe();
		}
	});

	it("keeps the pending catalogue read and later navigation active after a successful handoff", async () => {
		const startup = await pendingGalleryStartupFixture();
		const { session, payload } = startup;
		const pending = session.prompt("/artefacts gallery");
		try {
			const launched = await Promise.race([startup.handoff, pending]);
			assert.ok(launched !== undefined);
			const { url, signal } = launched;
			const first = Promise.allSettled([fetchLoopback(`${url}?query=Quokka`)]);
			try {
				await expect(Promise.race([payload.entered.then(() => "reading"), first])).resolves.toBe("reading");
				startup.finishOpener.resolve();
				await expect(Promise.race([pending, startup.closing.then(() => "closing")])).resolves.toBeUndefined();
			} finally {
				payload.resume();
				await first;
			}
			const [result] = await startup.catalogue;
			const [response] = await first;
			assert.ok(result?.status === "fulfilled");
			assert.ok(response?.status === "fulfilled");
			expect(response.value.status).toBe(200);
			await expect(response.value.text()).resolves.toContain("Second dispatch");
			startup.replaceTui();
			await startup.runtime.rebuild();
			const next = await fetchLoopback(url);
			expect(next.status).toBe(200);
			await expect(next.text()).resolves.toContain("First dispatch");
			expect({
				payloadReads: payload.payloadReads(),
				closed: startup.closed(),
				openerAborted: signal.aborted,
				notices: startup.notices,
			}).toStrictEqual({
				payloadReads: 2,
				closed: false,
				openerAborted: false,
				notices: [{ message: "Artefact gallery handoff succeeded.", type: "info" }],
			});
		} finally {
			startup.finishOpener.resolve();
			await pending;
			startup.unsubscribe();
		}
	});

	it("drains a pending gallery command when the runtime closes without notifying the stale origin", async () => {
		const entered = Promise.withResolvers<{ readonly url: string; readonly signal: Readonly<AbortSignal> }>();
		const finish = Promise.withResolvers<void>();
		const { host, ui, events, unsubscribe } = await fixture("json", undefined, false, {
			composition: {
				staticPreview: {
					launch: (url, signal) => {
						entered.resolve({ url, signal });
						return finish.promise;
					},
				},
			},
		});
		const { session } = host.runtime;
		const notices: unknown[] = [];
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...ui(),
				notify: (message, type) => {
					notices.push({ message, type });
				},
			},
		});
		const runtime = host.active();
		const pending = session.prompt("/artefacts gallery");
		try {
			const handoff = await Promise.race([entered.promise, pending]);
			assert.ok(handoff !== undefined);
			await runtime.close();
			await pending;
			await expect(fetchLoopback(handoff.url)).rejects.toBeInstanceOf(TypeError);
			expect({ aborted: handoff.signal.aborted, notices, events }).toStrictEqual({
				aborted: true,
				notices: [],
				events: [],
			});
		} finally {
			finish.resolve();
			await pending;
			unsubscribe();
		}
	});

	it("reports a generic failure to the current TUI when the gallery runtime is unavailable", async () => {
		const { host, ui, events, started, launches, unsubscribe } = await galleryLaunchRefusalFixture(true);
		const { session } = host.runtime;
		const notices: unknown[] = [];
		const errors: unknown[] = [];
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...ui(),
				notify: (message, type) => {
					notices.push({ message, type });
				},
			},
			onError: (error) => {
				errors.push(error);
			},
		});
		await host.active().close();
		const entries = structuredClone(session.sessionManager.getEntries());
		try {
			await session.prompt("/artefacts gallery");
			expect({
				notices,
				errors,
				started,
				launches,
				events,
				entries: session.sessionManager.getEntries(),
			}).toStrictEqual({
				notices: [{ message: "Artefact gallery handoff failed.", type: "error" }],
				errors: [],
				started: [],
				launches: [],
				events: [],
				entries,
			});
		} finally {
			unsubscribe();
		}
	});

	it("does not notify either TUI if the original TUI is replaced during gallery runtime resolution", async () => {
		const { host, ui, events, unsubscribe } = await fixture();
		const { extensionRunner, sessionManager } = host.runtime.session;
		const notices: unknown[] = [];
		const bind = (origin: string): void => {
			extensionRunner.setUIContext(
				{
					...ui(),
					notify: (message, type) => {
						notices.push({ origin, message, type });
					},
				},
				"tui",
			);
		};
		bind("original");
		const entries = structuredClone(sessionManager.getEntries());
		try {
			await galleryCommand("", extensionRunner.createCommandContext(), () => {
				bind("replacement");
				throw new Error("Resolution failed: http://127.0.0.1:1234/gallery/private-bearer/");
			});
			expect({ notices, events, entries: sessionManager.getEntries() }).toStrictEqual({
				notices: [],
				events: [],
				entries,
			});
		} finally {
			unsubscribe();
		}
	});

	it.each(["json", "rpc", "print", "tui"] as const)(
		"refuses the gallery command without a local UI (%s)",
		async (mode) => {
			const scopes: string[] = [];
			const { host, events, unsubscribe } = await fixture("json", undefined, false, {
				composition: {
					staticPreview: {
						startGallery: (scope, read) => {
							scopes.push(scope);
							return startNodeGallery(scope, read);
						},
						launch: () => Promise.resolve(),
					},
				},
			});
			const { session } = host.runtime;
			const errors: unknown[] = [];
			await session.bindExtensions({
				mode,
				onError: (error) => {
					errors.push(error);
				},
			});
			const entries = structuredClone(session.sessionManager.getEntries());
			await session.prompt("/artefacts gallery global");
			expect({ scopes, errors, events, entries: session.sessionManager.getEntries() }).toStrictEqual({
				scopes: [],
				errors: [
					{
						extensionPath: "command:artefacts",
						event: "command",
						error: "/artefacts gallery requires the local Pi TUI.",
					},
				],
				events: [],
				entries,
			});
			unsubscribe();
		},
	);

	it.each([
		{
			command: "/artefacts gallery workspace extra",
			withOpener: true,
			scopes: [],
			notice: "Use /artefacts gallery [session|workspace|global].",
		},
		{
			command: "/artefacts gallery global",
			withOpener: false,
			scopes: [],
			notice: "Artefact gallery handoff unavailable: no browser opener is configured.",
		},
		{
			command: "/artefacts gallery",
			withOpener: true,
			scopes: ["session"],
			notice: "Artefact gallery handoff failed.",
		},
	])(
		"reports a bearer-free refusal for $command (opener=$withOpener)",
		async ({ command, withOpener, scopes, notice }) => {
			const { host, ui, events, started, launches, closed, unsubscribe } =
				await galleryLaunchRefusalFixture(withOpener);
			const { session } = host.runtime;
			const notices: unknown[] = [];
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...ui(),
					notify: (message, type) => {
						notices.push({ message, type });
					},
				},
			});
			const entries = structuredClone(session.sessionManager.getEntries());
			await session.prompt(command);
			const urls = started.map(({ url }) => url);
			expect({
				scopes: started.map(({ scope }) => scope),
				closed,
				launches,
				notices,
				events,
				entries: session.sessionManager.getEntries(),
			}).toStrictEqual({
				scopes,
				closed: urls,
				launches: urls,
				notices: [{ message: notice, type: "error" }],
				events: [],
				entries,
			});
			unsubscribe();
		},
	);

	it.each([
		{ withOpener: false, launch: "unavailable" },
		{ withOpener: true, launch: "failed" },
	] as const)(
		"reports a non-launch in JSON (opener=$withOpener) and does not retain a gallery viewer",
		async ({ withOpener, launch }) => {
			const { host, events, started, closed, unsubscribe } = await galleryLaunchRefusalFixture(withOpener);
			const { session } = host.runtime;
			const toolCallId = "native/static/gallery/failed-handoff";
			await invokeTool(
				session,
				(stream) => {
					const previous = session.agent.streamFunction;
					session.agent.streamFunction = stream;
					return () => {
						session.agent.streamFunction = previous;
					};
				},
				toolCallId,
				{ action: "open", viewer: "static", target: { kind: "gallery", scope: "global" }, launch: true },
			);
			const url = started[0]?.url;
			assert.equal(url !== undefined, withOpener);
			assertGalleryToolResult(
				session,
				events,
				toolCallId,
				{
					kind: "gallery",
					launch,
					instruction: "In the Pi TUI, type /artefacts gallery global. A browser opener must be available.",
				},
				url,
			);
			expect(closed).toStrictEqual(started.map(({ url: value }) => value));
			unsubscribe();
		},
	);

	it.each([
		{ authority: "localhost:12345", suffix: "" },
		{ authority: "127.0.0.1:65536", suffix: "" },
		{ authority: "127.0.0.1:80", suffix: "" },
		{ authority: "127.0.0.1:01234", suffix: "" },
		{ authority: "127.0.0.1:12345", suffix: "?scope=global" },
		{ authority: "127.0.0.1:12345", suffix: "\n" },
	])("drains an invalid embedded gallery URL before returning a tool failure %#", async ({ authority, suffix }) => {
		const url = `http://${authority}/p/${"c".repeat(64)}/gallery${suffix}`;
		const draining = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const calls: string[] = [];
		const { host, ui, events, unsubscribe } = await fixture("json", undefined, false, {
			composition: {
				staticPreview: {
					startGallery: () =>
						Promise.resolve({
							url,
							execution: { status: "inert", reason: "Embedded test gallery" },
							close: async () => {
								calls.push("close");
								draining.resolve();
								await finish.promise;
								calls.push("drained");
							},
						}),
					launch: () => {
						calls.push("launch");
						return Promise.resolve();
					},
				},
			},
		});
		const { session } = host.runtime;
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...ui(),
				notify: () => {
					calls.push("notify");
				},
			},
		});
		const toolCallId = "native/static/gallery/invalid-url";
		const pending = invokeTool(
			session,
			(stream) => {
				const previous = session.agent.streamFunction;
				session.agent.streamFunction = stream;
				return () => {
					session.agent.streamFunction = previous;
				};
			},
			toolCallId,
			{ action: "open", target: { kind: "gallery", scope: "session" }, viewer: "static", launch: true },
		);
		try {
			await expect(Promise.race([draining.promise.then(() => "draining"), pending])).resolves.toBe("draining");
			expect(calls).toStrictEqual(["close"]);
		} finally {
			finish.resolve();
			await pending;
		}
		await expect(pending).resolves.toStrictEqual([
			{
				isError: true,
				structuredContent: {
					schemaVersion: 1,
					ok: false,
					error: {
						code: "unavailable",
						message:
							"Artefact gallery could not be opened. In the Pi TUI, type /artefacts gallery session. A browser opener must be available.",
						retryable: true,
					},
				},
			},
		]);
		expect(calls).toStrictEqual(["close", "drained"]);
		expect(host.diagnostics).toStrictEqual([expect.any(InertPreviewError)]);
		expect(JSON.stringify({ events, entries: session.sessionManager.getEntries() })).not.toContain(url.trim());
		unsubscribe();
	});

	it("hands the native gallery to an embedded host opener without returning the URL in a tool result", async () => {
		const launches: { readonly url: string; readonly aborted: boolean }[] = [];
		const { host, events, unsubscribe } = await fixture("json", undefined, false, {
			composition: {
				staticPreview: {
					launch: (url, signal) => {
						launches.push({ url, aborted: signal.aborted });
						return Promise.resolve();
					},
				},
			},
		});
		const client = host.active().connect("embedded-gallery");
		const target = { kind: "gallery", scope: "session" } as const;
		const unlaunched = await client.open({ target, viewer: "static" });
		expect({ launch: unlaunched.launch, launches }).toStrictEqual({ launch: "not-requested", launches: [] });
		const caller = new AbortController();
		const launched = await client.open({ target, viewer: "static", launch: true }, { signal: caller.signal });
		caller.abort();
		const response = await fetchLoopback(launched.url);
		const page = await response.text();
		expect({
			launch: launched.launch,
			launches,
			status: response.status,
			listing: page.includes("No matching artefacts."),
		}).toStrictEqual({
			launch: "opened",
			launches: [{ url: launched.url, aborted: false }],
			status: 200,
			listing: true,
		});
		const { session } = host.runtime;
		const toolCallId = "native/static/gallery/launch";
		await invokeTool(
			session,
			(stream) => {
				const previous = session.agent.streamFunction;
				session.agent.streamFunction = stream;
				return () => {
					session.agent.streamFunction = previous;
				};
			},
			toolCallId,
			{ action: "open", target, viewer: "static", launch: true },
		);
		const [, toolLaunch] = launches;
		assert.ok(toolLaunch !== undefined);
		assert.equal(toolLaunch.aborted, false);
		assertGalleryToolResult(session, events, toolCallId, { kind: "gallery", launch: "opened" }, toolLaunch.url);
		unsubscribe();
	});

	it.each([
		{
			kind: "version",
			target: (ref: VersionRef) => ({ kind: "version", ref: { ...ref } }) as const,
			toolValue: (viewerId: unknown, url: string) => ({
				viewerId,
				url,
				launch: "opened",
				execution: {
					status: "inert",
					reason: "Exact source and limited source-derived preview; no authored execution.",
				},
			}),
			persistsUrl: true,
		},
		{
			kind: "gallery",
			target: () => ({ kind: "gallery", scope: "session" }) as const,
			toolValue: () => ({ kind: "gallery", launch: "opened" }),
			persistsUrl: false,
		},
	])("hands off only an explicitly launched standalone $kind Open", async ({ target, toolValue, persistsUrl }) => {
		const calls: Parameters<DesktopHandoffDependencies["spawn"]>[] = [];
		const requests: unknown[] = [];
		const host = await authoringRuntimeFixture({
			mode: "json",
			extensionTools: true,
			register: (pi, _lifecycle, paths) =>
				createStandaloneArtefacts(
					{
						platform: "linux",
						nodeExecutable: "/host/bin/node",
						bootstrapPath: () => "/package/dist/node/pi/desktop-url-exec.js",
						childProcessDebugEnabled: () => false,
						environment: () => ({ PATH: "/host/bin" }),
						realpath: (path) => Promise.resolve(path),
						isDirectory: (path) => Promise.resolve(path === "/host/bin"),
						isExecutableFile: (path) => Promise.resolve(path === "/host/bin/gio"),
						spawn: (command, argv, options) => {
							calls.push([command, argv, options]);
							const stdin = new PassThrough();
							stdin.setEncoding("utf8").on("data", (chunk: string) => {
								requests.push(JSON.parse(chunk));
							});
							const child = Object.assign(new ChildProcess(), { stdin });
							queueMicrotask(() => {
								child.emit("exit", 0);
							});
							return child;
						},
					},
					() => paths.agentDir,
				)(pi),
		});
		fixtures.push(host);
		const { session } = host.runtime;
		const client = host.active().connect("standalone-open-fixture");
		const created = await client.create(
			{ format: "html", title: "Local handoff", description: "Inert publication", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const published = await publishGalleryDispatch(client, created.binding, "Standalone handoff fixture");
		const input = { viewer: "static", target: target(published.version.ref) } as const;
		const omitted = await client.open(input);
		const disabled = await client.open({ ...input, launch: false });
		expect({ launches: [omitted.launch, disabled.launch], calls }).toStrictEqual({
			launches: ["not-requested", "not-requested"],
			calls: [],
		});
		const outcomes = await invokeTool(
			session,
			(stream) => {
				const previous = session.agent.streamFunction;
				session.agent.streamFunction = stream;
				return () => {
					session.agent.streamFunction = previous;
				};
			},
			"standalone/static/open",
			{ ...input, action: "open", launch: true },
		);
		const [request] = requests;
		assert.ok(Array.isArray(request));
		const url: unknown = request[2];
		assert.ok(typeof url === "string");
		const receipt = dataFields(dataFields(outcomes[0]?.structuredContent).get("value"));
		expect(outcomes).toStrictEqual([
			{
				isError: false,
				structuredContent: {
					schemaVersion: 1,
					ok: true,
					action: "open",
					value: toolValue(receipt.get("viewerId"), url),
				},
			},
		]);
		expect(JSON.stringify(session.sessionManager.getEntries()).includes(url)).toBe(persistsUrl);
		const response = await fetchLoopback(url);
		await response.text();
		expect({ calls, requests, status: response.status, errors: host.errors }).toStrictEqual({
			calls: [
				[
					"/host/bin/node",
					["/package/dist/node/pi/desktop-url-exec.js"],
					{ cwd: "/", detached: true, shell: false, stdio: ["pipe", "ignore", "ignore"], env: {} },
				],
			],
			requests: [["/host/bin/gio", "open", url, ["PATH=/host/bin"]]],
			status: 200,
			errors: [],
		});
	});

	it.each([
		{ query: "", fences: 1 },
		// A text search fences both its initial snapshot and its final inventory check.
		{ query: "Quokka field report", fences: 2 },
	])("keeps a gallery detail coherent across publication with query '$query'", async ({ query, fences }) => {
		const { options, released, resume } = galleryCatalogueBarrier(fences);
		const { host, unsubscribe } = await fixture("json", undefined, false, options);
		const client = host.active().connect("gallery-publication-race");
		const created = await client.create(
			{ format: "html", title: "Dispatch", description: "Gallery publication race", feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const first = await publishGalleryDispatch(client, created.binding, "First dispatch");
		const { url } = await client.open({ target: { kind: "gallery", scope: "session" }, viewer: "static" });
		const detail = new URL(url);
		detail.search = new URLSearchParams({ query, artefactId: first.version.ref.artefactId }).toString();
		const read = async () => {
			const response = await fetchLoopback(detail.href);
			const page = await response.text();
			return {
				status: response.status,
				count: publishedVersionCount(parse(page)),
				first: page.includes("First dispatch"),
				second: page.includes("Second dispatch"),
			};
		};
		const pending = read();
		try {
			const barrier = await Promise.race([released.promise.then(() => "released"), pending]);
			assert.equal(barrier, "released");
			await publishGalleryDispatch(client, first.binding, "Second dispatch");
		} finally {
			resume.resolve();
			await pending;
		}
		expect({ raced: await pending, fresh: await read() }).toStrictEqual({
			raced: { status: 200, count: "1", first: true, second: false },
			fresh: { status: 200, count: "2", first: true, second: true },
		});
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
