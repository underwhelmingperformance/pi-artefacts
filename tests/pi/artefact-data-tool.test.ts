import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import {
	createEventBus,
	DefaultResourceLoader,
	initTheme,
	ToolExecutionComponent,
	ExtensionRunner,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession, ToolDefinition, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { TuiMainScreen } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { APP_DATA_LIMITS } from "../../src/domain/app-data.ts";
import { dataFields, InputValidationError } from "../../src/domain/input-errors.ts";
import { PiActiveBranchBindingProjection } from "../../src/pi/active-branch-binding-projection.ts";
import { registerArtefactDataTool } from "../../src/pi/artefact-data-tool.ts";
import { PiAuthoringRuntime, registerPiAuthoringLifecycle } from "../../src/pi/authoring-runtime.ts";
import type { PiAuthoringProjector } from "../../src/pi/authoring-runtime.ts";
import { AppDataService } from "../../src/service/app-data-service.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import { AppDataStore } from "../../src/storage/app-data-store.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { errorCause, LockCancelledError, StorageIoError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { artefactToolFixture, loadSdkPublicExport } from "./artefact-tool-fixture.ts";
import { captureTerminal } from "./interactive-terminal-fixture.ts";

const cancellation = { code: "cancelled", message: "Application data read was cancelled.", retryable: true };
const io = { code: "io", message: "Application data could not be read.", retryable: true };
const denied = {
	code: "not_authorised",
	message: "Application data is not authorised for the exact version and binding.",
	retryable: false,
};
const probe = () => Promise.resolve({ platform: "linux", filesystem: "tmpfs" });
const cancelledAtomic = (cause: unknown) => new AtomicFileError("cancelled", "record", { cause });
function abortReason(signal: Readonly<AbortSignal>): Error {
	const reason: unknown = signal.reason;
	assert.ok(Error.isError(reason));
	return reason;
}

function failure(error: Readonly<typeof io>) {
	const structuredContent = { schemaVersion: 1, ok: false, error };
	return {
		content: [{ type: "text", text: JSON.stringify(structuredContent, undefined, 2) }],
		structuredContent,
		details: {},
		isError: true,
	};
}

function listSuccess(value: unknown) {
	const structuredContent = { schemaVersion: 1, ok: true, action: "list", value };
	return {
		content: [{ type: "text", text: JSON.stringify(structuredContent, undefined, 2) }],
		structuredContent,
		details: {},
	};
}

async function fixture(
	use: (
		fixture: Readonly<{
			readonly renderer: ToolRenderers;
			readonly read: (caller?: Readonly<AbortSignal>, action?: "get" | "list") => ReturnType<ToolDefinition["execute"]>;
			readonly list: (input: Readonly<Record<string, unknown>>) => ReturnType<ToolDefinition["execute"]>;
			readonly seed: (keys: readonly string[]) => Promise<string>;
			readonly grant: () => Promise<boolean>;
			readonly abortRun: (reason: unknown) => void;
			readonly replaceRun: () => void;
			readonly project: (project: PiAuthoringProjector["project"]) => void;
			readonly refresh: () => Promise<void>;
			readonly revoke: () => Promise<void>;
		}>,
	) => Promise<void>,
	wrapLocks?: (locks: Readonly<KernelLockProvider>) => KernelLockProvider,
	initialGrant = true,
): Promise<void> {
	const path = await mkdtemp(join(tmpdir(), "artefacts-data-tool-"));
	try {
		const locks = new KernelLocks(probe, { tryLock: () => true });
		const root = await StoreRoot.open(join(path, "store"), { probe, locks: wrapLocks?.(locks) ?? locks });
		const sessionManager = SessionManager.inMemory(path);
		const run = new AbortController();
		let currentSignal = run.signal;
		let idle = true;
		let readProjection: PiAuthoringProjector["project"] | undefined = undefined;
		const runtime = new PiAuthoringRuntime(
			{
				events: createEventBus(),
				sendMessage: () => {},
				appendEntry: (type, data) => {
					sessionManager.appendCustomEntry(type, data);
				},
				on: () => () => {},
			},
			{
				sessionManager,
				get signal() {
					return idle ? undefined : currentSignal;
				},
				isIdle: () => idle,
			},
			Promise.resolve(root),
			"workspace",
			{},
			undefined,
			{
				createProjector: (store) => {
					const publications = new Publications(store, {
						eligible: () => false,
						validate: (): undefined => {},
						consume: () => {},
					});
					const projector = new PiActiveBranchBindingProjection(store, new BindingOperationReads(store, publications));
					return {
						project: (branch, scope, selection) =>
							(selection === undefined ? undefined : readProjection)?.(branch, scope, selection) ??
							projector.project(branch, scope, selection),
					};
				},
			},
		);
		try {
			await runtime.rebuild();
			const client = runtime.connect("artefact-tool");
			const { binding: draft } = await client.create(
				{ format: "html", title: "Tracker", description: "Local state", feedback: "pi" },
				{ operationId: newOperationId() },
			);
			const { binding, version } = await client.publish(
				{
					bindingId: draft.id,
					expectedBindingGeneration: draft.generation,
					versionDescription: "First",
					appData: true,
					source: {
						kind: "files",
						files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Tracker</h1>" } }],
					},
				},
				{ operationId: newOperationId() },
			);
			const selection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref };
			const grant = async () => {
				idle = true;
				try {
					return await runtime.grantAgentAppData({ sessionManager, signal: undefined, isIdle: () => true }, selection, {
						cancellation: new AbortController().signal,
						isCurrentUi: () => true,
						confirm: async (request) => {
							await request.admitForm(() => {}, request.signal);
							return "approved";
						},
					});
				} finally {
					idle = false;
				}
			};
			if (initialGrant) {
				assert.ok(await grant());
			}
			const models = await ModelRuntime.create({
				authPath: join(path, "auth.json"),
				modelsPath: join(path, "models.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			const resources = new DefaultResourceLoader({
				cwd: path,
				agentDir: path,
				settingsManager: SettingsManager.inMemory(),
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [
					(pi) => {
						registerArtefactDataTool(pi, () => runtime);
					},
				],
			});
			await resources.reload();
			const extensions = resources.getExtensions();
			const extension = { ...extensions.runtime, getThinkingLevel: () => "off" as const };
			const runner = new ExtensionRunner(
				extensions.extensions,
				extension,
				path,
				sessionManager,
				new ModelRegistry(models),
			);
			idle = false;
			const ctx = { ...runner.createToolContext("read", run.signal), signal: run.signal, isIdle: () => false };
			const tool = runner.getToolDefinition("artefact_data");
			assert.ok(tool);
			await use({
				renderer: tool,
				read: (caller, action = "get") =>
					tool.execute(
						"read",
						action === "get"
							? { action, selection, key: "tracker" }
							: { action, selection, limit: 1, keyPrefix: "Track" },
						caller,
						undefined,
						ctx,
					),
				list: (input) => tool.execute("list", { action: "list", selection, ...input }, undefined, undefined, ctx),
				seed: async (keys) => {
					const store = new AppDataService(new AppDataStore(root), {
						admit: () =>
							Promise.resolve({
								ref: version.ref,
								bindingId: binding.id,
								bindingGeneration: binding.generation,
								authority: "fixture-writer",
								recheck: () => true,
							}),
					});
					const [first, ...rest] = keys;
					assert.ok(first !== undefined);
					const { incarnation } = await store.create({ key: first, value: true, operationId: newOperationId() });
					await rest.reduce(async (pending, key) => {
						await pending;
						await store.create({ key, value: true, operationId: newOperationId(), incarnation });
					}, Promise.resolve());
					return incarnation;
				},
				grant,
				abortRun: (reason) => {
					run.abort(reason);
				},
				replaceRun: () => {
					currentSignal = new AbortController().signal;
				},
				project: (value) => {
					readProjection = value;
				},
				refresh: () => runtime.rebuild(),
				revoke: () => runtime.rebuild(true),
			});
		} finally {
			await runtime.close();
		}
	} finally {
		await rm(path, { recursive: true, force: true });
	}
}

function controlledProjection(thrown: (signal: Readonly<AbortSignal>) => Error, sibling: Readonly<Error> | undefined) {
	const entering = Promise.withResolvers<Readonly<AbortSignal>>();
	const drain = Promise.withResolvers<void>();
	const rejected = Promise.withResolvers<void>();
	const timeline: string[] = [];
	const project: PiAuthoringProjector["project"] = async (_branch, scope, selection) => {
		assert.ok(selection);
		void scope.track(async () => {
			await drain.promise;
			timeline.push("drained");
			if (sibling !== undefined) {
				throw errorCause(sibling);
			}
		});
		const aborted = Promise.withResolvers<void>();
		selection.signal.addEventListener(
			"abort",
			() => {
				aborted.resolve();
			},
			{ once: true },
		);
		entering.resolve(selection.signal);
		await aborted.promise;
		rejected.resolve();
		throw thrown(selection.signal);
	};
	return { entering, project, timeline, drain, rejected };
}

function pauseOperationsRelease(
	releaseFailure: Readonly<Error> | undefined,
	stage: "projection" | "final" = "projection",
) {
	const read = new AsyncLocalStorage<boolean>();
	const closing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const timeline: string[] = [];
	let paused = false;
	let dataDrained = false;
	const wrapLocks = (locks: Readonly<KernelLockProvider>): KernelLockProvider => ({
		probe: (path) => locks.probe(path),
		acquire: async (path, options) => {
			const lock = await locks.acquire(path, options);
			const name = basename(path);
			if (read.getStore() !== true || paused) {
				return lock;
			}
			if (stage === "final" && name.startsWith("app-data-")) {
				return {
					...(lock.ownedFileIdentity === undefined ? {} : { ownedFileIdentity: lock.ownedFileIdentity.bind(lock) }),
					run: (use, signal) => lock.run(use, signal),
					close: async () => {
						await lock.close();
						dataDrained = true;
						timeline.push("data lock closed");
					},
				};
			}
			if (name !== "operations.lock" || (stage === "final" && !dataDrained)) {
				return lock;
			}
			paused = true;
			return {
				...(lock.ownedFileIdentity === undefined ? {} : { ownedFileIdentity: lock.ownedFileIdentity.bind(lock) }),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					closing.resolve();
					await release.promise;
					await lock.close();
					timeline.push("operations lock closed");
					if (releaseFailure !== undefined) {
						throw errorCause(releaseFailure);
					}
				},
			};
		},
	});
	return {
		closing: closing.promise,
		release: release.resolve,
		timeline,
		wrapLocks,
		invoke: <Value>(use: () => Value) => read.run(true, use),
	};
}

function dataTool() {
	const state: { definition?: Pick<ToolDefinition, "prepareArguments" | "description"> } = {};
	registerArtefactDataTool(
		{
			registerTool: (definition) => {
				state.definition = definition;
			},
		},
		() => assert.fail("Preparing arguments must not resolve the runtime"),
	);
	assert.ok(state.definition);
	return state.definition;
}

function prepareArguments(input: unknown): unknown {
	const prepare = dataTool().prepareArguments;
	assert.ok(prepare);
	return prepare(input);
}

function jsonNull() {
	const value: unknown = JSON.parse("null");
	assert.ok(value === null);
	return value;
}

const nullArgument = jsonNull();
const listOnlyGetCases = [
	{ id: "get-with-limit", fields: { limit: 1 } },
	{ id: "get-with-prefix", fields: { keyPrefix: "synthetic" } },
	{ id: "get-with-cursor", fields: { cursor: "synthetic" } },
	{ id: "get-with-null-limit", fields: { limit: nullArgument } },
	{ id: "get-with-null-prefix", fields: { keyPrefix: nullArgument } },
	{ id: "get-with-null-cursor", fields: { cursor: nullArgument } },
];

describe("artefact_data prepareArguments", () => {
	const selection = {
		bindingId: "binding_00000000-0000-4000-8000-000000000001",
		expectedBindingGeneration: "generation_00000000-0000-4000-8000-000000000002",
		ref: { artefactId: "artefact_00000000-0000-4000-8000-000000000003", version: 1 },
	};
	const list = { action: "list", selection, limit: 1 };
	const get = {
		action: "get",
		selection: { ...selection, ref: { ...selection.ref, version: "1" } },
		key: "synthetic-key",
	};

	it.each([
		{ keyPrefix: nullArgument },
		{ cursor: nullArgument },
		{ limit: 1.5 },
		{ limit: "1" },
		{ selection: { ...selection, ref: { ...selection.ref, version: 1.5 } } },
		{ key: "synthetic-key" },
	])("rejects a malformed list argument with %j", (fields) => {
		expect(() => prepareArguments({ ...list, ...fields })).toThrow(InputValidationError);
	});

	it.each(listOnlyGetCases)("rejects raw $id before coercion", ({ fields }) => {
		expect(() => prepareArguments({ ...get, ...fields })).toThrow(InputValidationError);
	});

	it("passes valid list and raw get arguments through unchanged", () => {
		expect(prepareArguments(list)).toBe(list);
		expect(prepareArguments(get)).toBe(get);
	});
});

type Stream = Awaited<ReturnType<AgentSession["agent"]["streamFunction"]>>;

function hasStreamFactory(value: unknown): value is { readonly createAssistantMessageEventStream: () => Stream } {
	return (
		typeof value === "object" &&
		value !== null &&
		"createAssistantMessageEventStream" in value &&
		typeof value.createAssistantMessageEventStream === "function"
	);
}

const invalidatedListId = "list-invalidated-by-hook";

async function observeAppDataThroughPi() {
	const sdk = await loadSdkPublicExport("@earendil-works/pi-ai");
	assert.ok(hasStreamFactory(sdk));
	const hookCalls: { readonly id: string; readonly input: unknown }[] = [];
	let runtimeResolutions = 0;
	const host = await artefactToolFixture((pi, options) => {
		const lifecycle = registerPiAuthoringLifecycle(pi, options);
		registerArtefactDataTool(pi, () => {
			runtimeResolutions += 1;
			const runtime = lifecycle.current();
			assert.ok(runtime);
			return runtime;
		});
		pi.on("tool_call", (event) => {
			if (event.toolName !== "artefact_data") {
				return;
			}
			hookCalls.push({ id: event.toolCallId, input: structuredClone(event.input) });
			if (event.toolCallId === invalidatedListId) {
				Object.assign(event.input, { limit: 0 });
			}
		});
		return lifecycle;
	});
	try {
		const client = host.active().connect("artefact-tool");
		const { binding: draft } = await client.create(
			{ format: "html", title: "Synthetic tracker", description: "Empty application data", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const { binding, version } = await client.publish(
			{
				bindingId: draft.id,
				expectedBindingGeneration: draft.generation,
				versionDescription: "First",
				appData: true,
				source: {
					kind: "files",
					files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Synthetic tracker</h1>" } }],
				},
			},
			{ operationId: newOperationId() },
		);
		const selection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: { ...version.ref } };
		const get = { action: "get", key: "synthetic-key", selection };
		const rawGet = {
			...get,
			selection: { ...selection, ref: { ...selection.ref, version: String(selection.ref.version) } },
		};
		const controlId = "get-without-cross-action-fields";
		const calls = [
			...listOnlyGetCases.map(({ id, fields }) => ({ id, arguments: { ...rawGet, ...fields } })),
			{ id: controlId, arguments: rawGet },
			{ id: invalidatedListId, arguments: { action: "list", selection, limit: 1 } },
		].map(({ id, arguments: input }) => ({ type: "toolCall" as const, name: "artefact_data", id, arguments: input }));
		const { session } = host.runtime;
		session.setActiveToolsByName(["artefact_data"]);
		let pending = true;
		session.agent.streamFunction = (model) => {
			const stream = sdk.createAssistantMessageEventStream();
			const reason = pending ? "toolUse" : "stop";
			stream.push({
				type: "done",
				reason,
				message: {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: pending ? calls : [{ type: "text", text: "Finished" }],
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
			pending = false;
			return stream;
		};
		const outputs: {
			readonly id: string;
			readonly isError: boolean;
			readonly details: unknown;
			readonly content: unknown;
			readonly structuredContent: unknown;
		}[] = [];
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "tool_execution_end" && event.toolName === "artefact_data") {
				const fields = dataFields(event.result);
				outputs.push({
					id: event.toolCallId,
					isError: event.isError,
					details: fields.get("details"),
					content: fields.get("content"),
					structuredContent: fields.get("structuredContent"),
				});
			}
		});
		try {
			await session.prompt("Check synthetic application data arguments");
		} finally {
			unsubscribe();
		}
		return { hookCalls, outputs, controlId, get, runtimeResolutions, errors: host.errors };
	} finally {
		await host.close();
	}
}

describe("artefact_data in released Pi", () => {
	it("rejects mixed get arguments before hooks and rechecks list arguments after hooks", async () => {
		const { hookCalls, outputs, controlId, get, runtimeResolutions, errors } = await observeAppDataThroughPi();
		expect(hookCalls).toStrictEqual([
			{ id: controlId, input: get },
			{ id: invalidatedListId, input: { action: "list", selection: get.selection, limit: 1 } },
		]);
		expect(outputs).toStrictEqual([
			...listOnlyGetCases.map(({ id }) => ({
				id,
				isError: true,
				details: {},
				content: [{ type: "text", text: "Invalid application data tool arguments" }],
				structuredContent: undefined,
			})),
			{ id: controlId, ...failure(denied) },
			{
				id: invalidatedListId,
				...failure({ code: "invalid_input", message: "Invalid application data tool input.", retryable: false }),
			},
		]);
		expect({ runtimeResolutions, errors }).toStrictEqual({ runtimeResolutions: 1, errors: [] });
	});
});

describe("artefact_data list", () => {
	it("tells Pi when to request another page", () => {
		const { description } = dataTool();
		expect(description).toContain(`1 to ${APP_DATA_LIMITS.pageItems}`);
		expect(description).toContain(`${APP_DATA_LIMITS.pageBytes / 1024} KiB`);
		expect(description).toContain("nextCursor");
	});

	it("keeps a grant on refresh and revokes it when Pi replaces the branch", async () => {
		await fixture(async ({ list, seed, refresh, revoke }) => {
			const incarnation = await seed(["Row_A"]);
			const query = { limit: 1, keyPrefix: "Row_" };
			await refresh();
			const refreshed = await list(query);
			await revoke();
			const replaced = await list(query);
			expect({ refreshed, replaced }).toStrictEqual({
				refreshed: listSuccess({ incarnation, revision: 1, items: [{ key: "Row_A", revision: 1, value: true }] }),
				replaced: failure(denied),
			});
		});
	});

	it("pages a literal prefix with an exact read grant and rejects mismatched queries and fields", async () => {
		await fixture(
			async ({ list, seed, grant }) => {
				const keyPrefix = `Row_${"x".repeat(APP_DATA_LIMITS.keyLength - 5)}`;
				const query = { limit: 1, keyPrefix };
				const earlier = { key: `${keyPrefix}Z`, revision: 3, value: true };
				const later = { key: `${keyPrefix}a`, revision: 2, value: true };
				const incarnation = await seed([keyPrefix.toLowerCase(), later.key, earlier.key]);
				await expect(list(query)).resolves.toStrictEqual(failure(denied));
				assert.ok(await grant());

				const first = await list(query);
				const cursor = dataFields(dataFields(first.structuredContent).get("value")).get("nextCursor");
				assert.ok(typeof cursor === "string");
				expect(first).toStrictEqual(listSuccess({ incarnation, revision: 3, items: [earlier], nextCursor: cursor }));
				await expect(list({ ...query, cursor })).resolves.toStrictEqual(
					listSuccess({ incarnation, revision: 3, items: [later] }),
				);
				await expect(list({ ...query, cursor, keyPrefix: "Row_" })).resolves.toStrictEqual(
					failure({
						code: "conflict",
						message: "Application data cursor is stale; restart listing without it.",
						retryable: false,
					}),
				);
				const invalid = failure({
					code: "invalid_input",
					message: "Invalid application data tool input.",
					retryable: false,
				});
				await expect(
					Promise.all([
						list({ ...query, keyPrefix: "" }),
						list({ ...query, cursor: "{" }),
						list({ ...query, key: earlier.key }),
						list({ ...query, action: "create", value: true }),
					]),
				).resolves.toStrictEqual([invalid, invalid, invalid, invalid]);
			},
			undefined,
			false,
		);
	});

	it.each([
		{ outcome: "page", keyPrefix: "Row_" },
		{ outcome: "cursor conflict", keyPrefix: "Row" },
	])("does not disclose a $outcome if the Pi run changes before final fence release", async ({ keyPrefix }) => {
		const fence = pauseOperationsRelease(undefined, "final");
		await fixture(async ({ list, seed, replaceRun }) => {
			await seed(["Row_A", "Row_Z"]);
			const query = { limit: 1, keyPrefix: "Row_" };
			const first = await list(query);
			const cursor = dataFields(dataFields(first.structuredContent).get("value")).get("nextCursor");
			assert.ok(typeof cursor === "string");
			const pending = Promise.resolve(fence.invoke(() => list({ ...query, cursor, keyPrefix }))).then((result) => {
				fence.timeline.push("tool result");
				return result;
			});
			try {
				await Promise.race([fence.closing, pending.then(() => assert.fail("The query did not reach the final fence"))]);
				replaceRun();
				expect(fence.timeline).toStrictEqual(["data lock closed"]);
			} finally {
				fence.release();
				await pending;
			}
			expect({ result: await pending, timeline: fence.timeline }).toStrictEqual({
				result: failure(denied),
				timeline: ["data lock closed", "operations lock closed", "tool result"],
			});
		}, fence.wrapLocks);
	});
});

describe.each(["get", "list"] as const)("artefact_data %s cancellation", (action) => {
	const reason = new Error("Stop the admitted read");
	const unrelated = new Error("Stop the admitted read");
	const native = new StorageIoError("record", reason);
	const rawReason = "Stop after the operation read";

	it.each([
		{ name: "without a release failure", releaseFailure: undefined, expected: cancellation },
		{
			name: "with a release failure",
			releaseFailure: new Error("Operations lock release failed", { cause: rawReason }),
			expected: io,
		},
	])("classifies a non-Error abort after a production projection read $name", async ({ releaseFailure, expected }) => {
		const projection = pauseOperationsRelease(releaseFailure);
		await fixture(async ({ read }) => {
			const caller = new AbortController();
			const result = Promise.resolve(projection.invoke(() => read(caller.signal, action))).then((value) => {
				projection.timeline.push("tool result");
				return value;
			});
			try {
				await Promise.race([
					projection.closing,
					result.then(() => assert.fail("Projection did not read an operation")),
				]);
				caller.abort(rawReason);
				expect(projection.timeline).toStrictEqual([]);
			} finally {
				projection.release();
				await result;
			}
			expect({ result: await result, timeline: projection.timeline }).toStrictEqual({
				result: failure(expected),
				timeline: ["operations lock closed", "tool result"],
			});
		}, projection.wrapLocks);
	});

	it.each<{
		readonly name: string;
		readonly source: "caller" | "run" | "branch";
		readonly thrown: (signal: Readonly<AbortSignal>) => Error;
		readonly sibling?: Error;
		readonly reason?: unknown;
		readonly expected: Readonly<typeof io>;
	}>([
		{ name: "caller reason", source: "caller", thrown: () => reason, expected: cancellation },
		{ name: "run atomic cancellation", source: "run", thrown: () => cancelledAtomic(reason), expected: cancellation },
		{
			name: "branch admission cancellation",
			source: "branch",
			thrown: abortReason,
			expected: cancellation,
		},
		{
			name: "matching lock cancellation",
			source: "run",
			thrown: (signal: Readonly<AbortSignal>) => new LockCancelledError("record", signal),
			expected: cancellation,
		},
		{
			name: "atomic cancellation with a non-Error reason",
			source: "caller",
			reason: "caller cancelled",
			thrown: (signal) => cancelledAtomic(signal.reason),
			expected: cancellation,
		},
		{
			name: "lock cancellation with a non-Error reason",
			source: "run",
			reason: "run cancelled",
			thrown: (signal) => new LockCancelledError("record", signal),
			expected: cancellation,
		},
		{ name: "wrong raw reason", source: "caller", thrown: () => unrelated, expected: io },
		{ name: "wrong atomic cause", source: "run", thrown: () => cancelledAtomic(unrelated), expected: io },
		{
			name: "atomic I/O failure with the same cause",
			source: "run",
			thrown: () => new AtomicFileError("io", "record", { cause: reason }),
			expected: io,
		},
		{
			name: "wrong lock reason",
			source: "run",
			thrown: () => new LockCancelledError("record", AbortSignal.abort(unrelated)),
			expected: io,
		},
		{ name: "independent native error with the same cause", source: "caller", thrown: () => native, expected: io },
		{
			name: "atomic cancellation with a release failure",
			source: "run",
			thrown: () =>
				new AtomicFileError("cancelled", "record", {
					cause: new AggregateError([reason, native], "Read and release failed", { cause: reason }),
				}),
			expected: io,
		},
		{
			name: "independent tracked sibling after cancellation",
			source: "run",
			thrown: abortReason,
			sibling: native,
			expected: io,
		},
		{
			name: "tracked sibling cancelled by the same run",
			source: "run",
			thrown: abortReason,
			sibling: cancelledAtomic(reason),
			expected: cancellation,
		},
	])(
		"classifies $name only after the owned projection drains",
		async ({ source, thrown, sibling, expected, reason: abortWith = reason }) => {
			await fixture(async ({ read, abortRun, project, revoke }) => {
				const caller = new AbortController();
				const waiting = controlledProjection(thrown, sibling);
				project(waiting.project);
				const abort = {
					caller: () => {
						caller.abort(abortWith);
						return Promise.resolve();
					},
					run: () => {
						abortRun(abortWith);
						return Promise.resolve();
					},
					branch: revoke,
				};
				const result = Promise.resolve(read(caller.signal, action)).then((value) => {
					waiting.timeline.push("tool result");
					return value;
				});
				let revoked = Promise.resolve();
				try {
					const admitted = await Promise.race([
						waiting.entering.promise,
						result.then(() => assert.fail("Read did not reach projection")),
					]);
					revoked = abort[source]();
					await waiting.rejected.promise;
					expect({ aborted: admitted.aborted, timeline: waiting.timeline }).toStrictEqual({
						aborted: true,
						timeline: [],
					});
				} finally {
					caller.abort(abortWith);
					waiting.drain.resolve();
					await Promise.all([result, revoked]);
				}
				expect({ result: await result, timeline: waiting.timeline }).toStrictEqual({
					result: failure(expected),
					timeline: ["drained", "tool result"],
				});
			});
		},
	);
});

describe("document tool display", () => {
	it.each([
		{ action: "get", keys: ["tracker"], approved: true, display: "Read 1 document" },
		{ action: "get", keys: ["Other"], approved: true, display: "Document not found" },
		{ action: "list", keys: ["TrackA", "TrackB"], approved: true, display: "Read 1 document · More available" },
		{
			action: "get",
			keys: ["tracker"],
			approved: false,
			display: "Access denied · Review permissions with /artefacts data-grant.",
		},
	] as const)(
		"renders saved document results without disclosing values or keys %#",
		({ action, keys, approved, display }) =>
			fixture(
				async ({ renderer, read, seed }) => {
					await seed(keys);
					const result = await read(undefined, action);
					initTheme("dark");
					const ui = new TuiMainScreen(captureTerminal(120, 24).terminal);
					const component = new ToolExecutionComponent(
						"artefact_data",
						"data",
						{ action, key: "private" },
						{},
						renderer,
						ui,
						"/fixture",
					);
					component.updateResult({
						isError: result.isError === true,
						content: result.content,
						details: result.details,
					});
					const lines = () =>
						component
							.render(120)
							.map((line) => stripVTControlCharacters(line).trim())
							.filter(Boolean);
					expect(lines()).toStrictEqual([`Artefact data  ${display}`]);
					component.setExpanded(true);
					expect(lines()).toStrictEqual([`Artefact data  ${display}`]);
				},
				undefined,
				approved,
			),
	);
});
