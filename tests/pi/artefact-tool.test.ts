import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import {
	createCodemodeExtension,
	initTheme,
	SessionManager,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession, AgentSessionEvent, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { TuiMainScreen } from "@earendil-works/pi-tui";
import type { ReadonlyDeep } from "type-fest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type {
	ArtefactSummary,
	BindingReceipt,
	OperationReceipt,
	PublishInput,
	ReadInput,
	VersionInfo,
	WirePublishInput,
} from "../../src/api/types.ts";
import { decodeWireFiles } from "../../src/api/wire-files.ts";
import { encodeWireReadSnapshot } from "../../src/api/wire-read.ts";
import { DraftDirectoryLimitError } from "../../src/domain/draft.ts";
import { dataFields, InputValidationError } from "../../src/domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS, OwnedFiles } from "../../src/domain/owned-files.ts";
import { ReferenceLimitError } from "../../src/domain/retained-reference.ts";
import { ReviewConflictError } from "../../src/domain/review-journal.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { PiActiveBranchBindingProjection } from "../../src/pi/active-branch-binding-projection.ts";
import { requireOutputShape } from "../../src/pi/artefact-tool-schema.ts";
import type { SavedSubject } from "../../src/pi/artefact-tool-schema.ts";
import { registerArtefactTool, ArtefactToolOutputError } from "../../src/pi/artefact-tool.ts";
import type { ArtefactToolOptions } from "../../src/pi/artefact-tool.ts";
import { registerPiAuthoringLifecycle } from "../../src/pi/authoring-runtime.ts";
import type { AuthoringClient, GalleryLaunchResult, PiAuthoringComposition } from "../../src/pi/authoring-runtime.ts";
import { BINDING_MUTATION_REFERENCE_TYPE } from "../../src/pi/registry-reference.ts";
import { ReviewSavedPointUnavailableError } from "../../src/pi/review-saved-points.ts";
import { resolveToolOperationKey } from "../../src/pi/tool-operation-identity.ts";
import { startNodeGallery, startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import {
	AuthoringAdmissionError,
	AuthoringCallCancelledError,
	AuthoringReadMissingError,
} from "../../src/service/authoring-service.ts";
import type { AuthoringOptions } from "../../src/service/authoring-service.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { CatalogueCursorError } from "../../src/storage/artefact-catalogue.ts";
import { HeadTextLimitError } from "../../src/storage/catalogue-head-text.ts";
import { errorCause, LockCancelledError, StorageIoError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { PublishedReferenceMissingError } from "../../src/storage/retained-reference-metadata.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import type { StoreRootOptions } from "../../src/storage/store-root.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionCursorError } from "../../src/storage/version-pages.ts";
import { loadFixtureLibraries } from "../service/fixture-libraries.ts";
import { blockedDraftClose, observeCreates } from "../storage/binding-create-fixtures.ts";
import { attachmentSource } from "../storage/reference-attachment-fixtures.ts";
import { artefactToolFixture, loadSdkPublicExport } from "./artefact-tool-fixture.ts";
import {
	absentReadTargets,
	invalidReadEvidence,
	pauseVersionPage,
	prepareReadFailure,
} from "./authoring-read-failure-fixture.ts";
import { committedCreateDrain } from "./authoring-runtime-fixture.ts";
import { namespaceCloseBarrier } from "./authoring-runtime-review-fixture.ts";
import { captureTerminal } from "./interactive-terminal-fixture.ts";

type Host = Awaited<ReturnType<typeof artefactToolFixture>>;
type Stream = Awaited<ReturnType<AgentSession["agent"]["streamFunction"]>>;
type Assistant = Awaited<ReturnType<Stream["result"]>>;
type Call = Pick<Extract<Assistant["content"][number], { type: "toolCall" }>, "id" | "name" | "arguments">;
const hosts: Host[] = [];
const cleanups: (() => Promise<void>)[] = [];
const explicitId = "operation_11800000-0000-8000-8000-000000000001";
const checkRef = { artefactId: "artefact_11800000-0000-8000-8000-000000000001", version: 3 };
const readInstructions =
	'Use paths to select files, content "all" for complete content or "base64" for binary data. Return up to 200 files and 16 MiB per read.';
const answerRequest = {
	batchId: "batch_11800000-0000-8000-8000-000000000001",
	annotationId: "annotation_11800000-0000-8000-8000-000000000001",
	text: "Done.\nThanks!",
};
const createInput = { action: "create", format: "html", title: "Tool draft", description: "Editable HTML" };
const cancellableCallCases = [
	{ action: "bindings", input: { action: "bindings" }, operationId: undefined },
	{ action: "operations", input: { action: "operations" }, operationId: undefined },
	{ action: "operation", input: { action: "operation", operation_id: explicitId }, operationId: explicitId },
	{ action: "reconcile", input: { action: "reconcile", operation_id: explicitId }, operationId: explicitId },
];
const namespaceReadCases = cancellableCallCases.filter(({ action }) => action !== "bindings");
const revokedNamespaceReadCases = namespaceReadCases.flatMap((entry) =>
	["client", "runtime", "parent"].map((mode) => ({
		action: entry.action,
		input: entry.input,
		operationId: entry.operationId,
		mode,
		parentAborted: mode === "parent",
	})),
);

// Load the SDK's own released public stream factory without adding a direct application dependency.
function hasStreamFactory(value: unknown): value is { readonly createAssistantMessageEventStream: () => Stream } {
	return (
		typeof value === "object" &&
		value !== null &&
		"createAssistantMessageEventStream" in value &&
		typeof value.createAssistantMessageEventStream === "function"
	);
}
function fetchViewer(value: string): Promise<Response> {
	const url = new URL(value);
	assert.equal(url.protocol, "http:");
	assert.equal(url.hostname, "127.0.0.1");
	return fetch(url, { redirect: "error" });
}

async function sdkStreamFactory() {
	const sdkAi = await loadSdkPublicExport("@earendil-works/pi-ai");
	assert.ok(hasStreamFactory(sdkAi));
	return sdkAi.createAssistantMessageEventStream;
}

// Only provider responses are scripted; the stream and complete dispatch pipeline are released SDK implementations.
function scriptedStream(
	model: ReadonlyDeep<Parameters<AgentSession["agent"]["streamFunction"]>[0]>,
	calls: readonly ReadonlyDeep<Call>[],
	createAssistantMessageEventStream: () => Stream,
): Stream {
	const message: Assistant = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content:
			calls.length === 0
				? [{ type: "text", text: "Finished" }]
				: calls.map((call) => ({
						type: "toolCall",
						id: call.id,
						name: call.name,
						arguments: structuredClone(call.arguments),
					})),
		stopReason: calls.length === 0 ? "stop" : "toolUse",
		timestamp: 1,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const stream = createAssistantMessageEventStream();
	stream.push({ type: "done", reason: calls.length === 0 ? "stop" : "toolUse", message });
	return stream;
}

interface ObservedOutput {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly isError: boolean;
	readonly result: { readonly content: unknown; readonly details: unknown; readonly structuredContent: unknown };
}
function observedOutput(event: Readonly<Extract<AgentSessionEvent, { type: "tool_execution_end" }>>): ObservedOutput {
	const result: unknown = event.result;
	const fields = dataFields(result);
	return {
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		isError: event.isError,
		result: {
			content: fields.get("content"),
			details: fields.get("details"),
			structuredContent: fields.get("structuredContent"),
		},
	};
}

async function fixture(
	options: {
		readonly answer?: ArtefactToolOptions["answer"];
		readonly check?: ArtefactToolOptions["check"];
		readonly hook?: (event: ReadonlyDeep<ToolCallEvent>) => void;
		readonly client?: (client: Readonly<AuthoringClient>) => AuthoringClient;
		readonly diagnostic?: () => void;
		readonly create?: AuthoringOptions;
		readonly store?: StoreRootOptions;
		readonly nestedSignal?: Readonly<AbortSignal>;
		readonly projector?: PiAuthoringComposition["createProjector"];
		readonly staticPreview?: PiAuthoringComposition["staticPreview"];
	} = {},
) {
	const createStream = await sdkStreamFactory();
	const diagnostics: Readonly<Error>[] = [];
	const calls: { readonly id: string; readonly parent?: string; readonly input: unknown }[] = [];
	const outputs: ObservedOutput[] = [];
	const parentAborted: boolean[] = [];
	const host = await artefactToolFixture((pi, lifecycleOptions) => {
		const state: { root?: StoreRoot } = {};
		const lifecycle = registerPiAuthoringLifecycle(pi, {
			...lifecycleOptions,
			createOptions: { loadLibraries: loadFixtureLibraries, ...lifecycleOptions.createOptions },
			composition: {
				...lifecycleOptions.composition,
				...(options.staticPreview === undefined ? {} : { staticPreview: options.staticPreview }),
			},
			openStore: async (ctx) => {
				state.root = await lifecycleOptions.openStore(ctx);
				return state.root;
			},
		});
		registerArtefactTool(pi, {
			check:
				options.check ??
				(() => {
					throw new Error("Unexpected artefact check");
				}),
			answer:
				options.answer ??
				(() => {
					throw new Error("Unexpected feedback answer");
				}),
			resolve: (ctx) => {
				const runtime = lifecycle.current();
				const { root } = state;
				assert.ok(runtime && root);
				const client = runtime.connect("artefact-tool");
				return {
					client: options.client?.(client) ?? client,
					scope: {
						storageId: root.identity.storageId,
						sessionId: ctx.sessionManager.getSessionId(),
						consumerId: "artefact-tool",
					},
				};
			},
			onDiagnostic: (error) => {
				diagnostics.push(error);
				options.diagnostic?.();
			},
		});
		void createCodemodeExtension({ models: false })(pi);
		pi.registerTool({
			name: "nested_authoring",
			label: "Nested authoring",
			description: "Exercise released nested dispatch",
			parameters: { type: "object", properties: { input: { type: "object" } }, required: ["input"] },
			execute: async (_id, params: Readonly<{ input: unknown }>, _signal, _update, ctx) => {
				const outcome = await ctx.executeTool(
					"artefact",
					params.input,
					options.nestedSignal === undefined ? {} : { signal: options.nestedSignal },
				);
				parentAborted.push(ctx.signal?.aborted === true);
				return { ...outcome.result, isError: outcome.isError };
			},
		});
		pi.on("tool_call", (event) => {
			if (event.toolName === "artefact") {
				calls.push({
					id: event.toolCallId,
					...(event.parentToolCallId === undefined ? {} : { parent: event.parentToolCallId }),
					input: structuredClone(event.input),
				});
				options.hook?.(event);
			}
		});
		return lifecycle;
	}, options);
	hosts.push(host);
	host.runtime.session.subscribe((event) => {
		if (event.type === "tool_execution_end") {
			outputs.push(observedOutput(event));
		}
	});
	let providerCalls = 0;
	async function dispatch(call: ReadonlyDeep<Call>) {
		let pending = true;
		host.runtime.session.agent.streamFunction = (model) => {
			providerCalls += 1;
			const selected = pending ? [call] : [];
			pending = false;
			return scriptedStream(model, selected, createStream);
		};
		await host.runtime.session.prompt("Exercise the requested fixture call");
		const output = outputs.findLast((event) => event.toolCallId === call.id);
		assert.ok(output);
		return output;
	}
	async function row(id: string, args: ReadonlyDeep<Call["arguments"]>) {
		const { session } = host.runtime;
		const definition = session.extensionRunner.getToolDefinition("artefact");
		assert.ok(definition);
		initTheme("dark");
		const ui = new TuiMainScreen(captureTerminal(160, 24).terminal);
		await dispatch({ id, name: "artefact", arguments: args });
		const message = session.messages.findLast((item) => item.role === "toolResult");
		assert.ok(message?.role === "toolResult");
		assert.equal(message.toolCallId, id);
		const component = new ToolExecutionComponent("artefact", id, args, {}, definition, ui, host.directory);
		const lines = () =>
			component
				.render(160)
				.map((line) => stripVTControlCharacters(line).trim())
				.filter(Boolean);
		const pending = lines();
		component.updateResult(message);
		const live = lines();
		const path = session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		const saved = SessionManager.open(path)
			.buildSessionContext()
			.messages.findLast((item) => item.role === "toolResult");
		assert.ok(saved?.role === "toolResult");
		component.updateResult(saved);
		expect(lines()).toStrictEqual(live);
		return { pending, lines, component };
	}
	function scope() {
		const root = host.roots.at(-1);
		assert.ok(root);
		return {
			storageId: root.identity.storageId,
			sessionId: host.runtime.session.sessionManager.getSessionId(),
			consumerId: "artefact-tool",
		};
	}
	return { host, diagnostics, calls, outputs, dispatch, row, scope, parentAborted, providerCalls: () => providerCalls };
}

async function publishedVersions(value: ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>) {
	const client = value.host.active().connect("artefact-tool");
	const created = await client.create(
		{ format: "html", title: "Version inventory", description: "Published versions", feedback: "pi" },
		{ operationId: newOperationId() },
	);
	const publish = (binding = created.binding, base_version?: number) =>
		client.publish(
			{
				bindingId: binding.id,
				expectedBindingGeneration: binding.generation,
				...(base_version === undefined ? {} : { base_version }),
				versionDescription: `Version after ${base_version ?? 0}`,
				source: {
					kind: "files",
					files: [{ path: "index.html", content: { kind: "bytes", data: Buffer.from("<h1>Version</h1>") } }],
				},
			},
			{ operationId: newOperationId() },
		);
	const first = await publish();
	const second = await publish(first.binding, first.version.ref.version);
	return { client, first, second, publish, artefactId: created.binding.artefactId };
}
async function invalidatedVersionCursor(
	versions: ReadonlyDeep<Awaited<ReturnType<typeof publishedVersions>>>,
	kind: string,
): Promise<string> {
	if (kind === "invalid") {
		return "not-json";
	}
	const page = await versions.client.versions({ artefactId: versions.artefactId, limit: 1 });
	assert.ok(page.nextCursor !== undefined);
	await versions.publish(versions.second.binding, versions.second.version.ref.version);
	return page.nextCursor;
}
function selectedVersionsClient(
	state: { readonly client?: Readonly<AuthoringClient> },
	client: Readonly<AuthoringClient>,
) {
	return state.client ?? client;
}
function toolPublicationBinding(value: ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>) {
	return value.host
		.active()
		.connect("artefact-tool")
		.create(
			{ format: "html", title: "Wire publication", description: "", feedback: "pi" },
			{ operationId: resolveToolOperationKey(value.scope(), { toolCallId: "publication-binding" }).operationId },
		);
}
function wirePublication(binding: ReadonlyDeep<BindingReceipt["binding"]>) {
	return {
		bindingId: binding.id,
		expectedBindingGeneration: binding.generation,
		versionDescription: "Exact bytes £ 😀",
		source: {
			kind: "files",
			files: [
				{ path: "./index.html", content: { kind: "base64", data: Buffer.from("<h1>£ 😀</h1>").toString("base64") } },
				{ path: "data.bin", content: { kind: "base64", data: "AP+AAQ==" } },
				{ path: "note.txt", content: { kind: "utf8", text: "n".repeat(70_000) } },
			],
		},
	} satisfies WirePublishInput;
}
function nativePublication(input: ReadonlyDeep<WirePublishInput>): PublishInput {
	assert.ok(input.source.kind === "files");
	return {
		...input,
		source: {
			kind: "files",
			files: OwnedFiles.filesOf(decodeWireFiles(input.source.files)).map(({ info, data }) => ({
				path: info.path,
				content: { kind: "bytes", data },
			})),
		},
	};
}

function success(action: string, value: unknown) {
	return { schemaVersion: 1, ok: true, action, value };
}
function failure(code: string, message: string, retryable: boolean, operationId?: string) {
	return {
		schemaVersion: 1,
		ok: false,
		error: { code, message, retryable, ...(operationId === undefined ? {} : { operationId }) },
	};
}
async function receiptFor(
	value: ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>,
	toolCallId: string,
): Promise<BindingReceipt> {
	const { operationId } = resolveToolOperationKey(value.scope(), { toolCallId });
	const operation = await value.host.active().connect("artefact-tool").operation(operationId);
	assert.ok(
		operation.status === "committed" &&
			(operation.kind === "create" || operation.kind === "attach" || operation.kind === "checkout"),
	);
	return operation.receipt;
}
async function seedSource(root: StoreRoot) {
	try {
		return await attachmentSource(root);
	} finally {
		await root.close();
	}
}
function reconcileWaitLocks(entered: () => void) {
	const state: { path?: string; signal: Readonly<AbortSignal> | undefined } = { signal: undefined };
	const native = new KernelLocks();
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: (path, options) => {
			if (path === state.path) {
				state.signal = options?.signal;
				entered();
			}
			return native.acquire(path, options);
		},
	};
	return {
		locks,
		cancelled: () => state.signal?.aborted === true,
		arm: (path: string) => {
			state.path = path;
		},
	};
}
async function reserveCreate(value: ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>) {
	const root = value.host.roots.at(-1);
	assert.ok(root instanceof StoreRoot);
	const interrupted = new Error("Creation reservation acknowledgement failed");
	observeCreates(root, {
		afterReserve: () => {
			throw interrupted;
		},
	});
	await expect(
		value.host
			.active()
			.connect("artefact-tool")
			.create({ format: "html", title: "Reserved", description: "", feedback: "pi" }, { operationId: explicitId }),
	).rejects.toBe(interrupted);
	const pending = await value.host.active().connect("artefact-tool").operation(explicitId);
	expect(pending.status).toBe("pending");
}
function cancelledCommittedOutcome(operation: ReadonlyDeep<OperationReceipt>) {
	assert.ok(operation.status === "committed" && operation.kind === "create");
	expect(operation.receipt.registry).toStrictEqual({
		status: "pending",
		recordId: operation.receipt.registry.recordId,
		reason: "unrecorded",
	});
	return success("reconcile", {
		...operation,
		receipt: {
			...operation.receipt,
			registry: { status: "pending", recordId: operation.receipt.registry.recordId, reason: "stale-branch" },
		},
	});
}
function projectionBarrier() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let armed = false;
	const state: { error: Error | undefined } = { error: undefined };
	cleanups.push(() => {
		release.resolve();
		return Promise.resolve();
	});
	const create: NonNullable<PiAuthoringComposition["createProjector"]> = (root) => {
		const publications = new Publications(root, {
			eligible: () => false,
			validate: (): undefined => {},
			consume: () => {},
		});
		const native = new PiActiveBranchBindingProjection(root, new BindingOperationReads(root, publications));
		return {
			project: async (branch, scope) => {
				const projected = await native.project(branch, scope);
				if (armed) {
					armed = false;
					entered.resolve();
					await release.promise;
					if (state.error !== undefined) {
						throw state.error;
					}
				}
				return projected;
			},
		};
	};
	return {
		create,
		entered: entered.promise,
		release: () => {
			release.resolve();
		},
		arm(error?: Readonly<Error>) {
			state.error = error;
			armed = true;
		},
	};
}
function nestedFailureOutput(value: ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>, id: string, expected: unknown) {
	const [call] = value.calls;
	assert.ok(call);
	return {
		toolCallId: id,
		toolName: "nested_authoring",
		isError: true,
		result: {
			content: [{ type: "text", text: JSON.stringify(expected, undefined, 2) }],
			structuredContent: expected,
			details: { schemaVersion: 1, tool: "artefact", toolCallId: call.id, scope: value.scope(), result: expected },
		},
	};
}
async function seedProjectionCall(value: ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>, action: string) {
	if (action !== "reconcile") {
		return [];
	}
	const receipt = await value.host
		.active()
		.connect("artefact-tool")
		.create({ format: "html", title: "Projection", description: "", feedback: "pi" }, { operationId: explicitId });
	return [receipt.binding];
}
function revokeProjectionAdmission(mode: string, host: ReadonlyDeep<Host>, client: Readonly<AuthoringClient>) {
	if (mode === "client") {
		client.dispose();
		return Promise.resolve();
	}
	return host.active().rebuild();
}
function namespaceDrain() {
	const namespace = namespaceCloseBarrier();
	cleanups.push(() => {
		namespace.release.resolve();
		return Promise.resolve();
	});
	return namespace;
}
async function seedUnrecorded(value: ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>) {
	const client = value.host.active().connect("artefact-tool");
	const append = vi.spyOn(value.host.runtime.session.sessionManager, "appendCustomEntry");
	append.mockImplementationOnce(() => {
		throw new Error("Initial registry append unavailable");
	});
	try {
		await client.create(
			{ format: "html", title: "Namespace read", description: "", feedback: "pi" },
			{ operationId: explicitId },
		);
	} finally {
		append.mockRestore();
	}
	const operation = committedBindingOperation(await client.operation(explicitId));
	return { client, operation, bindings: [operation.receipt.binding] };
}
function revokeServiceAdmission(mode: string, host: ReadonlyDeep<Host>, client: Readonly<AuthoringClient>) {
	if (mode === "parent") {
		host.runtime.session.agent.abort();
		return Promise.resolve();
	}
	return revokeProjectionAdmission(mode, host, client);
}
function referenceEntries(host: ReadonlyDeep<Host>) {
	return host.runtime.session.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === BINDING_MUTATION_REFERENCE_TYPE);
}
function observeAutomaticPass(host: ReadonlyDeep<Host>) {
	const complete = Promise.withResolvers<boolean>();
	const service = host.service();
	const reconcilePending = service.reconcilePending.bind(service);
	const spy = vi.spyOn(service, "reconcilePending");
	spy.mockImplementationOnce(async (context) => {
		try {
			const retry = await reconcilePending(context);
			complete.resolve(retry);
			return retry;
		} catch (error) {
			complete.reject(error);
			throw error;
		}
	});
	return complete.promise.finally(() => {
		spy.mockRestore();
	});
}
async function committedCallInput(value: ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>, mode: string) {
	if (mode === "reconcile") {
		await reserveCreate(value);
		return { action: "reconcile", operation_id: explicitId };
	}
	if (mode === "create") {
		return { ...createInput, operation_id: explicitId };
	}
	const source = await seedSource(await StoreRoot.open(join(value.host.directory, "store")));
	return {
		action: "attach",
		mode: mode === "attach-reference" ? "reference" : "copy",
		ref: { ...source.first.version.ref },
		operation_id: explicitId,
	};
}
function committedBindingOperation(operation: ReadonlyDeep<OperationReceipt>) {
	assert.ok(operation.status === "committed" && (operation.kind === "create" || operation.kind === "attach"));
	return operation;
}
function inspectAuthoring(client: Readonly<AuthoringClient>, action: string, options: unknown): unknown {
	switch (action) {
		case "bindings": {
			return Reflect.apply(client.bindings, client, [options]);
		}
		case "operations": {
			return Reflect.apply(client.operations, client, [options]);
		}
		case "operation": {
			return Reflect.apply(client.operation, client, [explicitId, options]);
		}
		default: {
			return Reflect.apply(client.reconcile, client, [explicitId, options]);
		}
	}
}
function cancelledDrainOutcome(operation: ReadonlyDeep<OperationReceipt>, action: string) {
	const { receipt: committed } = committedBindingOperation(operation);
	const receipt = {
		...committed,
		registry: { status: "pending", recordId: committed.registry.recordId, reason: "stale-branch" },
	};
	return success(action, action === "reconcile" ? { ...operation, receipt } : receipt);
}
function observeVersionRead(host: ReadonlyDeep<Host>, before: () => void) {
	const root = host.roots.at(-1);
	assert.ok(root);
	const publications = root.publications.bind(root);
	vi.spyOn(root, "publications").mockImplementation((scope) => {
		const database = publications(scope);
		const version = database.version.bind(database);
		database.version = (ref) => {
			before();
			return version(ref);
		};
		return database;
	});
}
function pauseCreate(root: StoreRoot, stage: "reservation" | "commit", entered: () => void, release: Promise<void>) {
	const publications = root.publications.bind(root);
	vi.spyOn(root, "publications").mockImplementation((scope) => {
		const db = publications(scope);
		const reserve = db.reserveCreate.bind(db);
		const commit = db.commitCreate.bind(db);
		if (stage === "reservation") {
			db.reserveCreate = async (...args) => {
				const record = await reserve(...args);
				entered();
				await release;
				return record;
			};
		} else {
			db.commitCreate = async (...args) => {
				entered();
				await release;
				return commit(...args);
			};
		}
		return db;
	});
}
function parityCall(mode: string, input: ReadonlyDeep<Call["arguments"]>, toolCallId = "parent/opaque|118"): Call {
	if (mode === "direct") {
		return { id: toolCallId, name: "artefact", arguments: structuredClone(input) };
	}
	if (mode === "nested") {
		return { id: toolCallId, name: "nested_authoring", arguments: { input: structuredClone(input) } };
	}
	return {
		id: toolCallId,
		name: "codemode",
		arguments: { code: `const result = await tools.artefact(${JSON.stringify(input)}); text(JSON.stringify(result));` },
	};
}
function expectedCall(mode: string, input: ReadonlyDeep<Call["arguments"]>, toolCallId = "parent/opaque|118") {
	return mode === "direct" ? { id: toolCallId, input } : { id: `${toolCallId}/1`, parent: toolCallId, input };
}
async function assertParitySuccess<Value>(
	value: ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>,
	mode: string,
	toolCallId: string,
	input: ReadonlyDeep<Call["arguments"]> & { readonly action: string },
	companion: () => Promise<Value>,
	subject?: SavedSubject,
): Promise<Value> {
	const observed = await value.dispatch(parityCall(mode, input, toolCallId));
	const output = value.outputs.findLast((event) => event.toolName === "artefact");
	const call = value.calls.at(-1);
	assert.ok(output && call, JSON.stringify(observed));
	const references = referenceEntries(value.host);
	const canonical = await companion();
	const result = success(input.action, canonical);
	expect({ isError: observed.isError, output, call, references: referenceEntries(value.host) }).toStrictEqual({
		isError: false,
		output: {
			toolCallId: call.id,
			toolName: "artefact",
			isError: false,
			result: {
				content: [{ type: "text", text: JSON.stringify(result, undefined, 2) }],
				structuredContent: result,
				details: {
					schemaVersion: 1,
					tool: "artefact",
					toolCallId: call.id,
					scope: value.scope(),
					result,
					...(subject === undefined ? {} : { subject }),
				},
			},
		},
		call: expectedCall(mode, input, toolCallId),
		references,
	});
	assert.ok(Array.isArray(observed.result.content));
	const outerContent = mode === "codemode" ? observed.result.content.slice(1) : observed.result.content;
	expect(outerContent).toStrictEqual([
		{ type: "text", text: JSON.stringify(result, undefined, mode === "codemode" ? undefined : 2) },
	]);
	const path = value.host.runtime.session.sessionManager.getSessionFile();
	assert.ok(path !== undefined);
	assertWireTranscript(path, observed, toolCallId);
	return canonical;
}
async function assertRecovery(
	value: ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>,
	receipt: ReadonlyDeep<BindingReceipt>,
	mode = "direct",
	selected?: Pick<VersionInfo, "ref" | "title" | "versionDescription">,
) {
	const client = value.host.active().connect("artefact-tool");
	const cases = [
		{ action: "bindings", companion: () => client.bindingsPage() },
		{ action: "operations", companion: () => client.operationsPage() },
		{ action: "operation", companion: () => client.operation(receipt.operationId) },
	];
	// A single real session serialises requests; chaining makes the ordering explicit without timing assumptions.
	await cases.reduce(async (previous, entry) => {
		await previous;
		const references = referenceEntries(value.host);
		await assertParitySuccess<unknown>(
			value,
			mode,
			`inspect-${receipt.operationId}-${entry.action}`,
			{
				action: entry.action,
				...(entry.action === "operation" ? { operation_id: receipt.operationId } : {}),
			},
			entry.companion,
			entry.action === "bindings" && selected !== undefined
				? {
						selections: [{ ref: selected.ref, title: selected.title, versionDescription: selected.versionDescription }],
					}
				: undefined,
		);
		expect(referenceEntries(value.host)).toStrictEqual(references);
	}, Promise.resolve());
	await assertParitySuccess(
		value,
		mode,
		`inspect-${receipt.operationId}-reconcile`,
		{ action: "reconcile", operation_id: receipt.operationId },
		() => client.reconcile(receipt.operationId),
	);
}
function assertTranscript(session: ReadonlyDeep<AgentSession>, created: Readonly<ObservedOutput>) {
	const path = session.sessionManager.getSessionFile();
	assert.ok(path !== undefined);
	const reconstructed = SessionManager.open(path)
		.buildSessionContext()
		.messages.filter((message) => message.role === "toolResult");
	const [first] = reconstructed;
	assert.ok(first?.role === "toolResult");
	expect({
		count: reconstructed.length,
		structured: Object.hasOwn(first, "structuredContent"),
		details: first.details,
		content: first.content,
	}).toStrictEqual({ count: 5, structured: false, details: created.result.details, content: created.result.content });
}

async function observeWireCompletion(pending: Promise<ObservedOutput>, complete: () => void): Promise<ObservedOutput> {
	try {
		return await pending;
	} finally {
		complete();
	}
}

function assertWireTranscript(
	path: string,
	toolOutput: ReadonlyDeep<ObservedOutput>,
	toolCallId = "parent/opaque|118",
) {
	const messages = SessionManager.open(path)
		.buildSessionContext()
		.messages.filter((message) => message.role === "toolResult");
	const persisted = messages.find((message) => message.role === "toolResult" && message.toolCallId === toolCallId);
	assert.ok(persisted?.role === "toolResult");
	expect({
		details: persisted.details,
		content: persisted.content,
		structured: Object.hasOwn(persisted, "structuredContent"),
	}).toStrictEqual({
		details: toolOutput.result.details,
		content: toolOutput.result.content,
		structured: false,
	});
}

async function verifyWirePublication({ mode, explicit }: { readonly mode: string; readonly explicit: boolean }) {
	const value = await fixture();
	const { binding } = await toolPublicationBinding(value);
	const request = wirePublication(binding);
	const input = { action: "publish", ...request, ...(explicit ? { operation_id: explicitId } : {}) };
	const observed = await value.dispatch(parityCall(mode, input));
	const call = value.calls.at(-1);
	assert.ok(call);
	const { operationId } = resolveToolOperationKey(value.scope(), {
		toolCallId: call.id,
		...(explicit ? { operation_id: explicitId } : {}),
	});
	const client = value.host.active().connect("artefact-tool");
	const receipt = await client.publish(nativePublication(request), { operationId });
	const result = success("publish", receipt);
	const toolOutput = value.outputs.find((event) => event.toolName === "artefact");
	assert.ok(toolOutput);
	expect({ isError: observed.isError, result: toolOutput.result, calls: value.calls }).toStrictEqual({
		isError: false,
		result: {
			content: [{ type: "text", text: JSON.stringify(result, undefined, 2) }],
			structuredContent: result,
			details: { schemaVersion: 1, tool: "artefact", toolCallId: call.id, scope: value.scope(), result },
		},
		calls: [expectedCall(mode, input)],
	});
	const readInput = { target: { kind: "binding", bindingId: binding.id } } satisfies ReadInput;
	const readCall = parityCall(mode, { action: "read", content: "all", ...readInput });
	const readObserved = await value.dispatch({ ...readCall, id: "read-parent/opaque|125" });
	const snapshot = await client.read(readInput);
	expect(snapshot.files.map(({ info, data }) => ({ path: info.path, data }))).toStrictEqual([
		{ path: "data.bin", data: new Uint8Array([0, 255, 128, 1]) },
		{ path: "index.html", data: new TextEncoder().encode("<h1>£ 😀</h1>") },
		{ path: "note.txt", data: new TextEncoder().encode("n".repeat(70_000)) },
	]);
	const encoded = encodeWireReadSnapshot(snapshot);
	const readOutput = value.outputs.findLast((event) => event.toolName === "artefact");
	assert.ok(readOutput);
	expect({ isError: readObserved.isError, structured: readOutput.result.structuredContent }).toStrictEqual({
		isError: false,
		structured: success("read", encoded),
	});
	expect(encoded.files.map(({ info, content }) => ({ path: info.path, kind: content.kind }))).toStrictEqual([
		{ path: "data.bin", kind: "base64" },
		{ path: "index.html", kind: "utf8" },
		{ path: "note.txt", kind: "utf8" },
	]);
	const wireFiles = encoded.files.map(({ info, content }) => ({ path: info.path, content }));
	const owned = decodeWireFiles(wireFiles);
	expect(OwnedFiles.filesOf(owned)).toStrictEqual(
		snapshot.files.map(({ info, data }) => ({
			info: { path: info.path, bytes: info.bytes, sha256: info.sha256 },
			data,
		})),
	);
	const path = value.host.runtime.session.sessionManager.getSessionFile();
	assert.ok(path !== undefined);
	if (mode !== "codemode") {
		assertWireTranscript(path, toolOutput);
	}
}

async function verifyMalformedWireBase64(data: string) {
	let nativeCalls = 0;
	const value = await fixture({
		hook: (event) => {
			if (dataFields(event.input).get("action") === "publish") {
				Object.assign(event.input, {
					source: {
						kind: "files",
						files: [{ path: "index.html", content: { kind: "base64", data } }],
					},
				});
			}
		},
		client: (client) => ({
			...client,
			publish: (input, options) => {
				nativeCalls += 1;
				return client.publish(input, options);
			},
		}),
	});
	const { binding } = await toolPublicationBinding(value);
	const observed = await value.dispatch({
		id: "malformed-encoding",
		name: "artefact",
		arguments: { action: "publish", ...wirePublication(binding) },
	});
	expect({ isError: observed.isError, output: observed.result.structuredContent, nativeCalls }).toStrictEqual({
		isError: true,
		output: failure("invalid_input", "Invalid artefact tool input.", false),
		nativeCalls: 0,
	});
}

async function verifyMalformedWirePublication(replacement: Readonly<Record<string, unknown>>) {
	const value = await fixture({
		hook: (event) => {
			if (dataFields(event.input).get("action") === "publish") {
				Object.assign(event.input, replacement);
			}
		},
	});
	const { binding } = await toolPublicationBinding(value);
	const observed = await value.dispatch({
		id: "invalid-publish",
		name: "artefact",
		arguments: { action: "publish", ...wirePublication(binding) },
	});
	expect({ isError: observed.isError, result: observed.result.structuredContent }).toStrictEqual({
		isError: true,
		result: failure("invalid_input", "Invalid artefact tool input.", false),
	});
}

async function verifyWirePublicationOverflow() {
	let nativeCalls = 0;
	const value = await fixture({
		hook: (event) => {
			if (dataFields(event.input).get("action") === "publish") {
				Object.assign(event.input, {
					source: {
						kind: "files",
						files: [
							{ path: "index.html", content: { kind: "utf8", text: "a".repeat(8 * 1024 * 1024 + 1) } },
							{ path: "other.txt", content: { kind: "utf8", text: "b".repeat(8 * 1024 * 1024) } },
						],
					},
				});
			}
		},
		client: (client) => ({
			...client,
			publish: (input, options) => {
				nativeCalls += 1;
				return client.publish(input, options);
			},
		}),
	});
	const { binding } = await toolPublicationBinding(value);
	const observed = await value.dispatch({
		id: "overflow",
		name: "artefact",
		arguments: { action: "publish", ...wirePublication(binding) },
	});
	expect({ isError: observed.isError, result: observed.result.structuredContent, nativeCalls }).toStrictEqual({
		isError: true,
		result: failure("limit_exceeded", "Artefact operation exceeds a limit.", false),
		nativeCalls: 0,
	});
}

async function verifyWireReadDrainage(mode: string) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	cleanups.push(() => {
		release.resolve();
		return Promise.resolve();
	});
	const native = new KernelLocks();
	let locks: KernelLockProvider = native;
	const nested = new AbortController();
	const nativeError = new StorageIoError("/published-read", new Error("Native pin completion failed"));
	const value = await fixture({
		nestedSignal: nested.signal,
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: (path, options) => locks.acquire(path, options),
			},
		},
	});
	const { binding } = await toolPublicationBinding(value);
	const client = value.host.active().connect("artefact-tool");
	const published = await client.publish(nativePublication(wirePublication(binding)), { operationId: explicitId });
	let held = false;
	locks = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (!held && path.endsWith("/references.lock")) {
							held = true;
							entered.resolve();
							await release.promise;
							if (mode === "io") {
								throw nativeError;
							}
						}
						return result;
					}, signal),
				close: () => lock.close(),
			};
		},
	};
	let settled = false;
	const pending = observeWireCompletion(
		value.dispatch({
			id: "draining-read",
			name: "nested_authoring",
			arguments: { input: { action: "read", target: { kind: "version", ref: { ...published.version.ref } } } },
		}),
		() => {
			settled = true;
		},
	);
	await entered.promise;
	nested.abort(new Error("Cancel only this read"));
	const root = value.host.roots.at(-1);
	assert.ok(root);
	expect(settled).toBe(false);
	await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
	release.resolve();
	const output = await pending;
	expect({
		isError: output.isError,
		result: output.result.structuredContent,
		parentAborted: value.parentAborted,
	}).toStrictEqual({
		isError: true,
		result:
			mode === "cancel"
				? failure("cancelled", "Artefact operation was cancelled.", true)
				: failure("io", "Artefact storage is unavailable.", true),
		parentAborted: [false],
	});
	const cancelledDiagnostic: unknown = expect.any(LockCancelledError);
	expect(value.diagnostics).toStrictEqual([mode === "io" ? nativeError : cancelledDiagnostic]);
	await expect(client.read({ target: { kind: "version", ref: { ...published.version.ref } } })).resolves.toStrictEqual(
		await client.read({ target: { kind: "binding", bindingId: binding.id } }),
	);
}

async function seedCatalogue(value: ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>) {
	const client = value.host.active().connect("catalogue-companion");
	const created = await client.create(
		{ format: "html", title: "Before publication", description: "Catalogue description", feedback: "consumer" },
		{ operationId: explicitId },
	);
	const published = await client.publish(
		{
			bindingId: created.binding.id,
			expectedBindingGeneration: created.binding.generation,
			title: "Catalogue Needle",
			versionDescription: "Published metadata",
			source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Content</h1>" } }] },
		},
		{ operationId: resolveToolOperationKey(value.scope(), { toolCallId: "seed-publication" }).operationId },
	);
	const copy = await client.attach(
		{ mode: "copy", ref: published.version.ref, feedback: "consumer" },
		{ operationId: resolveToolOperationKey(value.scope(), { toolCallId: "seed-copy" }).operationId },
	);
	const provenance = { workspaceId: "workspace", sessionId: value.scope().sessionId };
	const items: ArtefactSummary[] = [
		{
			id: created.binding.artefactId,
			format: "html",
			title: "Catalogue Needle",
			description: "Catalogue description",
			head: published.version.ref,
			...provenance,
			versionCount: 1,
		},
		{
			id: copy.binding.artefactId,
			format: "html",
			title: "Catalogue Needle",
			description: "Catalogue description",
			...provenance,
			versionCount: 0,
		},
	];
	return { client, items: items.toSorted((first, second) => first.id.localeCompare(second.id)) };
}

describe("artefact tool registration in Pi 1.10.0", () => {
	beforeEach(() => {
		assert.equal(vi.isFakeTimers(), false, "Artefact tool cases must start with real timers");
	});

	afterEach(async () => {
		try {
			const released = await Promise.allSettled(cleanups.splice(0).map((cleanup) => Promise.try(cleanup)));
			const closed = await Promise.allSettled(hosts.splice(0).map((host) => host.close()));
			const failures = [...released, ...closed].filter((result) => result.status === "rejected");
			if (failures.length > 0) {
				throw new AggregateError(
					failures.map((result) => errorCause(result.reason)),
					"Artefact tool test cleanup failed",
				);
			}
		} finally {
			vi.restoreAllMocks();
			vi.useRealTimers();
		}
	});

	it("describes the artefact tool to Codemode without invoking it", async () => {
		const value = await fixture();
		const output = await value.dispatch({
			id: "describe-artefact",
			name: "codemode",
			arguments: { code: 'text(await api("artefact"));' },
		});
		assert.ok(Array.isArray(output.result.content));
		const signature = dataFields(output.result.content.at(-1));
		expect({ isError: output.isError, type: signature.get("type"), calls: value.calls }).toStrictEqual({
			isError: false,
			type: "text",
			calls: [],
		});
		expect(signature.get("text")).toMatch(/artefact[\s\S]*publish[\s\S]*schemaVersion/u);
		expect(signature.get("text")).toMatch(/200 files[\s\S]*16 MiB/u);
		expect(signature.get("text")).toMatch(/check[\s\S]*scroll[\s\S]*CSS pixels[\s\S]*50 diagnostics[\s\S]*1024/u);
	});

	it.each([{}, { scroll: 360 }])("checks an exact version with the caller's signal %#", async (offset) => {
		const requests: unknown[] = [];
		const reason = "No browser installed.";
		const value = await fixture({
			check: (ctx, request, signal) => {
				requests.push({ sessionId: ctx.sessionManager.getSessionId(), request, aborted: signal?.aborted });
				return Promise.resolve({ status: "unavailable", ref: request.ref, reason });
			},
		});
		const toolCallId = "check-version";
		const request = { ref: checkRef, ...offset };
		const output = await value.dispatch({
			id: toolCallId,
			name: "artefact",
			arguments: { action: "check", ...request },
		});
		const scope = value.scope();
		const result = success("check", { status: "unavailable", ref: checkRef, reason });
		expect(requests).toStrictEqual([{ sessionId: scope.sessionId, request, aborted: false }]);
		expect(output).toStrictEqual({
			toolCallId,
			toolName: "artefact",
			isError: false,
			result: {
				content: [{ type: "text", text: JSON.stringify(result, undefined, 2) }],
				structuredContent: result,
				details: { schemaVersion: 1, tool: "artefact", toolCallId, scope, result },
			},
		});
	});

	it.each([{}, { operation_id: explicitId }])(
		"answers a feedback item with the scoped operation key %#",
		async (identity) => {
			const binding = parseIdentifier("binding", "binding_11800000-0000-8000-8000-000000000001");
			const reply = parseIdentifier("reply", "reply_11800000-0000-8000-8000-000000000001");
			assert.ok(binding.ok);
			assert.ok(reply.ok);
			const toolCallId = "feedback-answer";
			const subject = { version: 3, text: "Can you clarify?" };
			const requests: unknown[] = [];
			const value = await fixture({
				answer: (ctx, operation, request, signal) => {
					requests.push({ sessionId: ctx.sessionManager.getSessionId(), operation, request, aborted: signal?.aborted });
					return Promise.resolve({
						operationId: operation.operationId,
						bindingId: binding.value,
						replyId: reply.value,
						subject,
						...request,
					});
				},
			});
			const output = await value.dispatch({
				id: toolCallId,
				name: "artefact",
				arguments: { action: "answer", ...answerRequest, ...identity },
			});
			const scope = value.scope();
			const operation = resolveToolOperationKey(scope, { toolCallId, ...identity });
			expect(requests).toStrictEqual([
				{ sessionId: scope.sessionId, operation, request: answerRequest, aborted: false },
			]);
			const result = success("answer", {
				operationId: operation.operationId,
				bindingId: binding.value,
				replyId: reply.value,
				...answerRequest,
			});
			expect(output).toStrictEqual({
				toolCallId,
				toolName: "artefact",
				isError: false,
				result: {
					content: [{ type: "text", text: JSON.stringify(result, undefined, 2) }],
					structuredContent: result,
					details: { schemaVersion: 1, tool: "artefact", toolCallId, scope, result, subject },
				},
			});
		},
	);

	it.each([
		{
			error: new ReviewConflictError("authority"),
			result: failure("conflict", "Artefact operation conflicts with current state.", false, explicitId),
		},
		{
			error: new ReviewSavedPointUnavailableError(),
			result: failure("unavailable", "Pi could not verify the saved feedback destination.", true, explicitId),
		},
	])("reports a rejected feedback answer with its operation ID %#", async ({ error, result }) => {
		const value = await fixture({ answer: () => Promise.reject(error) });
		const output = await value.dispatch({
			id: "rejected-answer",
			name: "artefact",
			arguments: { action: "answer", ...answerRequest, operation_id: explicitId },
		});
		expect({
			isError: output.isError,
			result: output.result.structuredContent,
			diagnostics: value.diagnostics,
		}).toStrictEqual({
			isError: true,
			result,
			diagnostics: [error],
		});
	});

	it("closes an exact preview and releases its pin if Pi cannot return its receipt", async () => {
		const opened: string[] = [];
		const value = await fixture({
			staticPreview: {
				start: async (ref, reader, previous) => {
					const preview = await startNodeInertPreview(ref, reader, previous);
					opened.push(preview.url);
					return preview;
				},
				viewerId: () => "v".repeat(4097),
			},
		});
		const { first } = await publishedVersions(value);
		const output = await value.dispatch({
			id: "invalid-viewer-receipt",
			name: "artefact",
			arguments: { action: "open", viewer: "static", target: { kind: "version", ref: { ...first.version.ref } } },
		});
		const [url] = opened;
		const [root] = value.host.roots;
		assert.ok(url !== undefined);
		assert.ok(root);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect({
			isError: output.isError,
			diagnostics: value.diagnostics,
			pins: pins.records,
		}).toStrictEqual({ isError: true, diagnostics: [expect.any(ArtefactToolOutputError)], pins: [] });
		await expect(fetchViewer(url)).rejects.toBeInstanceOf(TypeError);
	});

	it.each([
		{ launch: true, outcome: "failed" },
		{ launch: false, outcome: "not-requested" },
	])("releases a preview after a $outcome launch and keeps its receipt private", async ({ launch, outcome }) => {
		const opened: string[] = [];
		const value = await fixture({
			staticPreview: {
				start: async (ref, reader, previous) => {
					const preview = await startNodeInertPreview(ref, reader, previous);
					opened.push(preview.url);
					return preview;
				},
				viewerId: () => "private-viewer-id",
			},
		});
		const { first } = await publishedVersions(value);
		const ref = { ...first.version.ref };
		const output = await value.dispatch({
			id: "unlaunched",
			name: "artefact",
			arguments: { action: "open", viewer: "static", target: { kind: "version", ref }, launch },
		});
		const [url] = opened;
		assert.ok(url !== undefined);
		const expected = success("open", {
			ref,
			title: first.version.title,
			access: "read-only",
			execution: { status: "inert" },
			kind: "version",
			launch: outcome,
			instruction: 'Use /artefacts list {"scope":"global"} and choose Version history.',
		});
		expect(output.result).toStrictEqual({
			content: [{ type: "text", text: JSON.stringify(expected, undefined, 2) }],
			structuredContent: expected,
			details: { schemaVersion: 1, tool: "artefact", toolCallId: "unlaunched", scope: value.scope(), result: expected },
		});
		await expect(fetchViewer(url)).rejects.toBeInstanceOf(TypeError);
	});

	it("gives native gallery instructions without allocating a viewer when launch is false", async () => {
		const unexpectedOpen = vi.fn<() => never>().mockImplementation(() => {
			throw new Error("A gallery viewer must not be opened");
		});
		const value = await fixture({
			client: (client) => ({ ...client, admitPreview: unexpectedOpen, admitGalleryLaunch: unexpectedOpen }),
		});
		const output = await value.dispatch({
			id: "gallery-no-launch",
			name: "artefact",
			arguments: { action: "open", viewer: "static", target: { kind: "gallery", scope: "session" }, launch: false },
		});
		expect(unexpectedOpen).not.toHaveBeenCalled();
		expect({ isError: output.isError, structured: output.result.structuredContent }).toStrictEqual({
			isError: false,
			structured: success("open", {
				kind: "gallery",
				launch: "not-requested",
				instruction: "In the Pi TUI, type /artefacts gallery session. A browser opener must be available.",
			}),
		});
	});

	it.each<{
		readonly transition: string;
		readonly change: (cancel: () => void, append: () => void) => void;
		readonly code: "cancelled" | "stale_runtime";
	}>([
		{
			transition: "caller cancellation",
			change: (cancel) => {
				cancel();
			},
			code: "cancelled",
		},
		{
			transition: "a same-run leaf append",
			change: (_cancel, append) => {
				append();
			},
			code: "stale_runtime",
		},
	])("drains the staged gallery before model output on $transition after its receipt", async ({ change, code }) => {
		const caller = new AbortController();
		const opened = Promise.withResolvers<GalleryLaunchResult>();
		const resumeTool = Promise.withResolvers<void>();
		const closing = Promise.withResolvers<void>();
		const finishClose = Promise.withResolvers<void>();
		const launches: string[] = [];
		const closed: string[] = [];
		const holdReceipt = async (receipt: Promise<GalleryLaunchResult>): Promise<GalleryLaunchResult> => {
			const launch = await receipt;
			opened.resolve(launch);
			await resumeTool.promise;
			return launch;
		};
		const state: { client?: AuthoringClient } = {};
		const value = await fixture({
			nestedSignal: caller.signal,
			client: () => {
				const { client } = state;
				assert.ok(client);
				return {
					...client,
					admitGalleryLaunch: (...args) => {
						const admission = client.admitGalleryLaunch(...args);
						return { ...admission, launch: () => holdReceipt(admission.launch()) };
					},
				};
			},
			staticPreview: {
				start: startNodeInertPreview,
				startGallery: async (scope, read, isRequestActive) => {
					const gallery = await startNodeGallery(scope, read, isRequestActive);
					return {
						...gallery,
						close: async () => {
							await gallery.close();
							closing.resolve();
							await finishClose.promise;
							closed.push(gallery.url);
						},
					};
				},
				prepareLaunch: () => (url, requireCurrent) => {
					requireCurrent();
					launches.push(url);
					return { completion: Promise.resolve() };
				},
				viewerId: () => "staged-gallery",
			},
		});
		const sharedClient = value.host.active().connect("artefact-tool");
		state.client = sharedClient;
		const { session } = value.host.runtime;
		const independent = await sharedClient.open({ viewer: "static", target: { kind: "gallery", scope: "global" } });
		const target = { kind: "gallery", scope: "session" };
		const pending = value.dispatch({
			id: "staged-gallery",
			name: "nested_authoring",
			arguments: { input: { action: "open", viewer: "static", target, launch: true } },
		});
		try {
			assert.equal(await Promise.race([opened.promise, pending]), "opened");
			const [url] = launches;
			assert.ok(url !== undefined);
			const response = await fetchViewer(url);
			assert.equal(response.status, 200);
			await response.text();
			change(
				() => {
					caller.abort(new Error(`Cancelled ${url}`));
				},
				() => {
					session.sessionManager.appendMessage({ role: "user", content: "Advance without a turn", timestamp: 2 });
				},
			);
			resumeTool.resolve();
			await expect(Promise.race([closing.promise.then(() => "closing"), pending])).resolves.toBe("closing");
			await assert.rejects(fetchViewer(url), TypeError);
			const other = await fetchViewer(independent.url);
			assert.equal(other.status, 200);
			await other.text();
			expect({ results: value.outputs, closed, aborted: sharedClient.signal.aborted }).toStrictEqual({
				results: [],
				closed: [],
				aborted: false,
			});
			finishClose.resolve();
			const output = await pending;
			const expected = {
				schemaVersion: 1,
				ok: false,
				error: {
					code,
					retryable: true,
					message:
						"Artefact gallery could not be opened. In the Pi TUI, type /artefacts gallery session. A browser opener must be available.",
				},
			};
			const tool = value.outputs.find(({ toolName }) => toolName === "artefact");
			expect({
				isError: output.isError,
				result: output.result.structuredContent,
				parentAborted: value.parentAborted,
				closed,
			}).toStrictEqual({
				isError: true,
				result: expected,
				parentAborted: [false],
				closed: [url],
			});
			assert.ok(tool);
			expect(tool.result).toStrictEqual({
				content: [{ type: "text", text: JSON.stringify(expected, undefined, 2) }],
				structuredContent: expected,
				details: {
					schemaVersion: 1,
					tool: "artefact",
					toolCallId: tool.toolCallId,
					scope: value.scope(),
					result: expected,
				},
			});
			expect(JSON.stringify({ output, entries: session.sessionManager.getEntries() })).not.toContain(url);
		} finally {
			resumeTool.resolve();
			finishClose.resolve();
			await pending;
		}
	});

	it("summarises saved tool calls in Pi without exposing the preview URL or request on expansion", async () => {
		const replacements = new Map<string, Readonly<Call["arguments"]>>([
			["create", { title: "Night\nSky" }],
			["global", { scope: "global" }],
		]);
		const value = await fixture({
			staticPreview: { start: startNodeInertPreview, viewerId: () => "viewer" },
			hook: (event) => {
				Object.assign(event.input, replacements.get(event.toolCallId));
			},
		});
		const { row } = value;
		const create = await row("create", createInput);
		const { binding } = await receiptFor(value, "create");
		const request = { action: "publish", ...wirePublication(binding) };
		const publish = await row("publish", request);
		const open = await row("open", {
			action: "open",
			viewer: "static",
			target: { kind: "binding", bindingId: binding.id },
		});
		const conflict = await row("conflict", request);
		expect([create.pending, create.lines(), publish.lines(), open.lines(), conflict.lines()]).toStrictEqual([
			["Artefact  Creating draft…"],
			["Artefact  Created draft · Night Sky"],
			["Artefact  Published locally · Night Sky · v1 · Open with /artefacts"],
			[
				"Artefact  Night Sky · v1 · Read-only · Browser launch not requested · Use /artefacts and choose the publication on this branch.",
			],
			["Artefact  Conflict · Check the current version and recent operations before retrying."],
		]);
		open.component.setExpanded(true);
		expect(open.lines()).toStrictEqual([
			"Artefact  Night Sky · v1 · Read-only · Browser launch not requested · Use /artefacts and choose the publication on this branch.",
			"Scripts are off.",
		]);
		open.component.setExpanded(false);
		expect(open.lines()).toStrictEqual([
			"Artefact  Night Sky · v1 · Read-only · Browser launch not requested · Use /artefacts and choose the publication on this branch.",
		]);
		const publication = await value.host.active().connect("artefact-tool").versions({ artefactId: binding.artefactId });
		const [source] = publication.items;
		assert.ok(source);
		const ref = { ...source.ref };
		replacements.set("exact", { target: { kind: "version", ref } });
		const exact = await row("exact", {
			action: "open",
			viewer: "static",
			target: { kind: "binding", bindingId: binding.id },
		});
		expect(exact.lines()).toStrictEqual([
			"Artefact  Night Sky · v1 · Read-only · Browser launch not requested · Ask Pi to open this exact version.",
		]);
		const copy = await row("copy", { action: "attach", mode: "copy", ref });
		const reference = await row("reference", { action: "attach", mode: "reference", ref });
		const { binding: attached } = await receiptFor(value, "reference");
		const checkout = await row("checkout", {
			action: "checkout",
			bindingId: attached.id,
			expectedBindingGeneration: attached.generation,
			ref,
		});
		const catalogue = await row("catalogue", { action: "list", scope: "workspace" });
		const global = await row("global", { action: "list", scope: "session" });
		expect([copy.lines(), reference.lines(), checkout.lines(), catalogue.lines(), global.lines()]).toStrictEqual([
			["Artefact  Made an editable copy of Night Sky · v1"],
			["Artefact  Attached a reference to Night Sky · v1"],
			["Artefact  Selected Night Sky · v1"],
			["Artefact  Workspace · 2 artefacts · Use /artefacts list and choose Change scope"],
			["Artefact  All workspaces · 2 artefacts · Use /artefacts list and choose Change scope"],
		]);
	});

	it.each([
		{
			lookup: "succeeds",
			before: () => {},
			expected: [
				"Moonrise · Selected v3 · Added labels",
				"Selected v4 · Blank title",
				"Version inventory · Selected v1 · Version after 0",
				"Version inventory · Selected v2 · Version after 1",
			],
		},
		{
			lookup: "fails",
			before: () => {
				throw new Error("Unavailable");
			},
			expected: ["Selected v1", "Selected v2", "Selected v3", "Selected v4"],
		},
	])("shows saved descriptions and selected versions when title lookup $lookup", async ({ before, expected }) => {
		const value = await fixture();
		const { row } = value;
		const { client, first, second, artefactId } = await publishedVersions(value);
		await client.attach(
			{ mode: "reference", ref: first.version.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		await row("revision", {
			action: "publish",
			...wirePublication(second.binding),
			base_version: 2,
			title: "Moonrise",
			versionDescription: "Added\nlabels",
		});
		const catalogue = await row("catalogue", { action: "list", scope: "workspace" });
		const history = await row("history", { action: "versions", artefactId });
		const versions = await client.versions({ artefactId });
		const third = versions.items.at(-1);
		assert.ok(third);
		await client.attach(
			{ mode: "reference", ref: second.version.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const reference = await client.attach(
			{ mode: "reference", ref: third.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		await row("blank", {
			action: "publish",
			...wirePublication(reference.binding),
			base_version: 3,
			title: "  ",
			versionDescription: "Blank title",
		});
		observeVersionRead(value.host, before);
		const bindings = await row("bindings", { action: "bindings" });
		catalogue.component.setExpanded(true);
		history.component.setExpanded(true);
		bindings.component.setExpanded(true);
		expect({
			catalogue: catalogue.lines(),
			history: history.lines(),
			bindings: bindings.lines().slice(1).toSorted(),
		}).toStrictEqual({
			catalogue: [
				"Artefact  Workspace · 1 artefact · Use /artefacts list and choose Change scope",
				"Moonrise · v3 · Published versions",
			],
			history: [
				"Artefact  Publication history · 3 versions · Ask Pi to read a version",
				"Version inventory · v1 · Version after 0",
				"Version inventory · v2 · Version after 1",
				"Moonrise · v3 · Added labels",
			],
			bindings: expected,
		});
	});

	it.each([
		{
			branch: "current",
			change: () => {},
			expected: failure("cancelled", "Artefact operation was cancelled.", true),
		},
		{
			branch: "replaced",
			change: (manager: Readonly<Pick<SessionManager, "branch">>, anchor: string) => {
				manager.branch(anchor);
			},
			expected: failure("stale_runtime", "Authoring admission is unavailable.", true),
		},
	])("checks the $branch branch before cancellation during a binding title lookup", async ({ change, expected }) => {
		const nested = new AbortController();
		const value = await fixture({ nestedSignal: nested.signal });
		await publishedVersions(value);
		const manager = value.host.runtime.session.sessionManager;
		const anchor = manager.appendCustomEntry("Before title lookup", {});
		manager.appendCustomEntry("Selected branch", {});
		observeVersionRead(value.host, () => {
			change(manager, anchor);
			nested.abort(new Error("Cancelled during title lookup"));
		});
		const output = await value.dispatch(parityCall("nested", { action: "bindings" }, "cancel-titles"));
		expect(output).toStrictEqual(nestedFailureOutput(value, "cancel-titles", expected));
	});

	it("keeps saved binding titles associated with the original version after a structured result edit", async () => {
		const value = await fixture();
		const { second } = await publishedVersions(value);
		const { result } = await value.dispatch({ id: "titles", name: "artefact", arguments: { action: "bindings" } });
		const output = result.structuredContent;
		requireOutputShape(output);
		assert.ok(output.ok);
		assert.equal(output.action, "bindings");
		const [binding] = output.value.items;
		assert.ok(binding?.selectedVersion);
		Object.assign(binding.selectedVersion, { version: 1 });
		expect(result.details).toStrictEqual({
			schemaVersion: 1,
			tool: "artefact",
			toolCallId: "titles",
			scope: value.scope(),
			subject: {
				selections: [
					{
						ref: second.version.ref,
						title: second.version.title,
						versionDescription: second.version.versionDescription,
					},
				],
			},
			result: success("bindings", { items: [second.binding] }),
		});
	});

	it.each([
		{ situation: "fails", versionTitle: () => Promise.reject(new Error("Title unavailable")) },
		{ situation: "returns no title", versionTitle: () => Promise.resolve(void 0) },
	])("shows the copied version when the title lookup $situation", async ({ versionTitle }) => {
		const value = await fixture({
			client: (client) => ({ ...client, versionTitle }),
			hook: (event) => {
				Object.assign(event.input, { ref: { ...second.version.ref } });
			},
		});
		const { first, second } = await publishedVersions(value);
		const args = { action: "attach", mode: "copy", ref: { ...first.version.ref } };
		await value.dispatch({ id: "copy", name: "artefact", arguments: args });
		const { session } = value.host.runtime;
		const path = session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		const message = SessionManager.open(path)
			.buildSessionContext()
			.messages.findLast((entry) => entry.role === "toolResult");
		assert.ok(message?.role === "toolResult");
		const definition = session.extensionRunner.getToolDefinition("artefact");
		assert.ok(definition);
		initTheme("dark");
		const ui = new TuiMainScreen(captureTerminal(160, 24).terminal);
		const component = new ToolExecutionComponent("artefact", "copy", args, {}, definition, ui, value.host.directory);
		component.updateResult(message);
		expect(
			component
				.render(160)
				.map((line) => stripVTControlCharacters(line).trim())
				.filter(Boolean),
		).toStrictEqual(["Artefact  Made an editable copy of v2"]);
	});

	it("dispatches create and recovery through the SDK, with durable metadata and no automatic turn", async () => {
		const value = await fixture();
		expect(value.providerCalls()).toBe(0);
		const created = await value.dispatch({ id: "opaque/direct|118", name: "artefact", arguments: createInput });
		const receipt = await receiptFor(value, "opaque/direct|118");
		const { operationId } = resolveToolOperationKey(value.scope(), { toolCallId: "opaque/direct|118" });
		expect({
			operationId: receipt.operationId,
			isError: created.isError,
			feedback: receipt.binding.feedback,
		}).toStrictEqual({
			operationId,
			isError: false,
			feedback: { kind: "pi", sessionId: value.scope().sessionId, bindingId: receipt.binding.id },
		});
		expect(created.result).toStrictEqual({
			content: [{ type: "text", text: JSON.stringify(success("create", receipt), undefined, 2) }],
			structuredContent: success("create", receipt),
			details: {
				schemaVersion: 1,
				tool: "artefact",
				toolCallId: "opaque/direct|118",
				scope: value.scope(),
				subject: { title: createInput.title },
				result: success("create", receipt),
			},
		});
		assert.ok(receipt.binding.draft);
		await expect(readFile(join(receipt.binding.draft.directory, "index.html"), "utf8")).resolves.toBe("");
		await assertRecovery(value, receipt);
		assertTranscript(value.host.runtime.session, created);
		expect({ providerCalls: value.providerCalls(), errors: value.host.errors }).toStrictEqual({
			providerCalls: 10,
			errors: [],
		});
	});

	it.each(["direct", "nested", "codemode"])(
		"pages native versions via %s without mutation identity and persists the full result",
		async (mode) => {
			const value = await fixture();
			const { client, first, second, artefactId } = await publishedVersions(value);
			const operations = await client.operations();
			const native = await client.versions({ artefactId, limit: 1 });
			assert.ok(native.nextCursor !== undefined);
			const input = { action: "versions", artefactId, limit: 1 };
			const output = await value.dispatch(parityCall(mode, input));
			const toolOutput = value.outputs.find((event) => event.toolName === "artefact");
			assert.ok(toolOutput);
			const expected = success("versions", native);
			expect({ native, calls: value.calls, isError: output.isError, result: toolOutput.result }).toStrictEqual({
				native: { items: [first.version], nextCursor: native.nextCursor },
				calls: [expectedCall(mode, input)],
				isError: false,
				result: {
					content: [{ type: "text", text: JSON.stringify(expected, undefined, 2) }],
					structuredContent: expected,
					details: {
						schemaVersion: 1,
						tool: "artefact",
						toolCallId: expectedCall(mode, input).id,
						scope: value.scope(),
						result: expected,
					},
				},
			});
			const next = await value.dispatch({
				id: "versions-next",
				name: "artefact",
				arguments: { action: "versions", artefactId, cursor: native.nextCursor, limit: 2 },
			});
			expect(next.result.structuredContent).toStrictEqual(success("versions", { items: [second.version] }));
			const missing = await value.dispatch({
				id: "versions-absent",
				name: "artefact",
				arguments: { action: "versions", artefactId: "artefact_11800000-0000-8000-8000-000000000099" },
			});
			expect({ isError: missing.isError, output: missing.result.structuredContent }).toStrictEqual({
				isError: false,
				output: success("versions", { items: [] }),
			});
			await expect(client.operations()).resolves.toStrictEqual(operations);
			const path = value.host.runtime.session.sessionManager.getSessionFile();
			assert.ok(path !== undefined);
			const persisted = SessionManager.open(path)
				.buildSessionContext()
				.messages.filter((message) => message.role === "toolResult");
			const nextMessage = persisted.find((message) => message.toolCallId === "versions-next");
			assert.ok(nextMessage?.role === "toolResult");
			expect({
				structured: Object.hasOwn(nextMessage, "structuredContent"),
				content: nextMessage.content,
				details: nextMessage.details,
			}).toStrictEqual({ structured: false, content: next.result.content, details: next.result.details });
		},
	);

	it.each(
		["direct", "nested", "codemode"].flatMap((mode) =>
			["invalid", "stale"].map((cursorKind) => ({ mode, cursorKind })),
		),
	)("returns actionable non-retryable $cursorKind cursor failures via $mode", async ({ mode, cursorKind }) => {
		const value = await fixture();
		const versions = await publishedVersions(value);
		const { client, artefactId } = versions;
		const cursor = await invalidatedVersionCursor(versions, cursorKind);
		const operations = await client.operations();
		await value.dispatch(
			parityCall(mode, {
				action: "versions",
				artefactId,
				cursor,
			}),
		);
		const observed = value.outputs.find((event) => event.toolName === "artefact");
		assert.ok(observed);
		expect({ isError: observed.isError, output: observed.result.structuredContent }).toStrictEqual({
			isError: true,
			output: failure("invalid_input", "Version cursor is invalid or stale; restart versions without cursor.", false),
		});
		expect(value.diagnostics).toHaveLength(1);
		expect(value.diagnostics[0]).toBeInstanceOf(VersionCursorError);
		await expect(client.operations()).resolves.toStrictEqual(operations);
	});

	it("keeps versions independent of branch admission for an already admitted native client", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const state: { client?: Readonly<AuthoringClient> } = {};
		const value = await fixture({ client: (client) => selectedVersionsClient(state, client) });
		const manager = value.host.runtime.session.sessionManager;
		manager.appendCustomEntry("Versions branch anchor", {});
		const anchor = manager.getLeafId();
		assert.ok(anchor !== null);
		const { client, first, second, artefactId } = await publishedVersions(value);
		state.client = client;
		manager.branch(anchor);
		const bindings = vi.spyOn(value.host.service(), "bindings");
		const output = await value.dispatch({
			id: "versions-branch",
			name: "artefact",
			arguments: { action: "versions", artefactId },
		});
		expect({ isError: output.isError, output: output.result.structuredContent }).toStrictEqual({
			isError: false,
			output: success("versions", { items: [first.version, second.version] }),
		});
		expect(bindings).not.toHaveBeenCalled();
	});

	it.each(["direct", "nested", "codemode"])("validates successful versions output via %s", async (mode) => {
		const value = await fixture({
			client: (client) => ({ ...client, versions: () => Promise.resolve({ items: [], unexpected: true }) }),
		});
		await value.dispatch(
			parityCall(mode, { action: "versions", artefactId: "artefact_11800000-0000-8000-8000-000000000099" }),
		);
		const output = value.outputs.find((event) => event.toolName === "artefact");
		assert.ok(output);
		expect({ isError: output.isError, output: output.result.structuredContent }).toStrictEqual({
			isError: true,
			output: failure("unavailable", "Artefact tool result is unavailable; inspect operations before retrying.", true),
		});
		expect(value.diagnostics).toHaveLength(1);
		expect(value.diagnostics[0]).toBeInstanceOf(ArtefactToolOutputError);
		expect(value.diagnostics[0]?.cause).toBeInstanceOf(InputValidationError);
	});

	it("cancels a nested versions query without aborting its parent or native client", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const nested = new AbortController();
		const state: { client?: Readonly<AuthoringClient> } = {};
		const value = await fixture({
			nestedSignal: nested.signal,

			client: (client) => {
				state.client = client;
				return client;
			},
		});
		const { client, artefactId, first, second } = await publishedVersions(value);
		const root = value.host.roots.at(-1);
		assert.ok(root);
		const query = pauseVersionPage(root);
		const pending = value.dispatch({
			id: "cancel-versions",
			name: "nested_authoring",
			arguments: { input: { action: "versions", artefactId } },
		});
		try {
			const signal = await Promise.race([
				query.entered,
				pending.then(() => assert.fail("Version query did not pause")),
			]);
			const reason = new Error("Only the nested versions query was cancelled");
			nested.abort(reason);
			expect(signal?.aborted).toBe(true);
			query.resume();
			const output = await pending;
			const [error] = value.diagnostics;
			assert.ok(error instanceof AuthoringCallCancelledError);
			expect(error.cause).toBe(reason);
			expect({
				isError: output.isError,
				output: output.result.structuredContent,
				parentAborted: value.parentAborted,
				revoked: state.client?.signal.aborted,
			}).toStrictEqual({
				isError: true,
				output: failure("cancelled", "Artefact operation was cancelled.", true),
				parentAborted: [false],
				revoked: false,
			});
		} finally {
			query.resume();
			await pending;
		}
		await expect(client.versions({ artefactId })).resolves.toStrictEqual({ items: [first.version, second.version] });
	});

	it.each(["direct", "nested", "codemode"])(
		"lists bounded canonical metadata with companion parity and durable provenance via %s dispatch",
		async (mode) => {
			const value = await fixture();
			const { client, items } = await seedCatalogue(value);
			const before = {
				branch: value.host.runtime.session.sessionManager.getBranch(),
				operations: await client.operations(),
			};
			await ["session", "workspace", "global"].reduce(async (previous, scope) => {
				await previous;
				const input = { action: "list", scope, query: "NEEDLE", limit: 1 };
				const output = await value.dispatch(parityCall(mode, input));
				const native = await client.list({ scope, query: "NEEDLE", limit: 1 });
				assert.ok(native.nextCursor !== undefined);
				expect(native).toStrictEqual({ items: items.slice(0, 1), nextCursor: native.nextCursor });
				const tool = value.outputs.findLast((event) => event.toolName === "artefact");
				assert.ok(tool);
				const expected = success("list", native);
				expect({ isError: output.isError, result: tool.result }).toStrictEqual({
					isError: false,
					result: {
						content: [{ type: "text", text: JSON.stringify(expected, undefined, 2) }],
						structuredContent: expected,
						details: {
							schemaVersion: 1,
							tool: "artefact",
							toolCallId: tool.toolCallId,
							scope: value.scope(),
							subject: { scope },
							result: expected,
						},
					},
				});
				const continuation = await value.dispatch(
					parityCall(mode, { action: "list", scope, query: "NEEDLE", cursor: native.nextCursor, limit: 100 }),
				);
				const continued = value.outputs.findLast((event) => event.toolName === "artefact");
				assert.ok(continued);
				expect({ isError: continuation.isError, output: continued.result.structuredContent }).toStrictEqual({
					isError: false,
					output: success("list", { items: items.slice(1) }),
				});
			}, Promise.resolve());
			await expect(client.operations()).resolves.toStrictEqual(before.operations);
			const custom = value.host.runtime.session.sessionManager.getBranch().filter((entry) => entry.type === "custom");
			expect(custom).toStrictEqual(before.branch.filter((entry) => entry.type === "custom"));
			expect(value.diagnostics).toStrictEqual([]);
		},
	);

	it("persists catalogue identifiers, provenance and continuation after transcript reload without structuredContent", async () => {
		const value = await fixture();
		await seedCatalogue(value);
		const output = await value.dispatch({
			id: "durable-list",
			name: "artefact",
			arguments: { action: "list", scope: "global", limit: 1 },
		});
		const path = value.host.runtime.session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		const message = SessionManager.open(path)
			.buildSessionContext()
			.messages.find((entry) => entry.role === "toolResult");
		assert.ok(message?.role === "toolResult");
		expect({
			structured: Object.hasOwn(message, "structuredContent"),
			details: message.details,
			content: message.content,
		}).toStrictEqual({ structured: false, details: output.result.details, content: output.result.content });
	});

	it("returns typed invalid-input failures for malformed, mismatched and stale catalogue cursors without an operation ID", async () => {
		const value = await fixture();
		const { client } = await seedCatalogue(value);
		const page = await client.list({ scope: "session", limit: 1 });
		assert.ok(page.nextCursor !== undefined);
		const inputs = [
			{ action: "list", scope: "session", cursor: "invalid" },
			{ action: "list", scope: "workspace", cursor: page.nextCursor },
			{ action: "list", scope: "session", query: "changed", cursor: page.nextCursor },
		];
		await client.create(
			{ format: "html", title: "Changed inventory", description: "", feedback: "consumer" },
			{ operationId: resolveToolOperationKey(value.scope(), { toolCallId: "invalidate-list" }).operationId },
		);
		inputs.push({ action: "list", scope: "session", cursor: page.nextCursor });
		await inputs.reduce(async (previous, input, index) => {
			await previous;
			const output = await value.dispatch({ id: `cursor-${index}`, name: "artefact", arguments: input });
			expect({ isError: output.isError, output: output.result.structuredContent }).toStrictEqual({
				isError: true,
				output: failure(
					"invalid_input",
					"Catalogue cursor is invalid or stale; restart listing without a cursor.",
					false,
				),
			});
		}, Promise.resolve());
		expect(value.diagnostics.map((error) => error instanceof CatalogueCursorError)).toStrictEqual([
			true,
			true,
			true,
			true,
		]);
	});

	it.each([
		{ scope: "global", operation_id: explicitId },
		{ scope: "branch" },
		{ scope: "global", limit: 101 },
		{ scope: "global", query: "😀".repeat(300) },
		{ scope: "global", query: undefined },
		{ scope: "global", signal: {} },
	])("rejects closed or byte-oversized list input replaced by a Pi hook %#", async (fields) => {
		const value = await fixture({
			hook: (event) => {
				Object.assign(event.input, fields);
			},
		});
		const output = await value.dispatch({
			id: "list-hook",
			name: "artefact",
			arguments: { action: "list", scope: "global" },
		});
		expect({ isError: output.isError, output: output.result.structuredContent }).toStrictEqual({
			isError: true,
			output: failure("invalid_input", "Invalid artefact tool input.", false),
		});
		expect(value.diagnostics).toHaveLength(1);
		expect(value.diagnostics[0]).toBeInstanceOf(InputValidationError);
		await expect(value.host.active().connect("artefact-tool").operations()).resolves.toStrictEqual([]);
	});

	it("reports catalogue text work limits without a mutation identity or a misleading retry", async () => {
		const error = new HeadTextLimitError();
		const value = await fixture({ client: (client) => ({ ...client, list: () => Promise.reject(error) }) });
		const output = await value.dispatch({
			id: "text-limit",
			name: "artefact",
			arguments: { action: "list", scope: "global", query: "body" },
		});
		expect({ isError: output.isError, output: output.result.structuredContent }).toStrictEqual({
			isError: true,
			output: failure("unavailable", error.message, false),
		});
		expect(value.diagnostics).toStrictEqual([error]);
	});

	it("returns the same catalogue fields in text, details and structured content for a disguised Map", async () => {
		const page = { items: [], nextCursor: "next" };
		const disguised = Object.assign(new Map(), page);
		Object.setPrototypeOf(disguised, Object.prototype);
		const value = await fixture({
			client: (client) => ({ ...client, list: () => Promise.resolve(disguised) }),
		});
		const id = "list-disguised";
		const output = await value.dispatch({ id, name: "artefact", arguments: { action: "list", scope: "session" } });
		const expected = success("list", page);
		expect(output.result).toStrictEqual({
			content: [{ type: "text", text: JSON.stringify(expected, undefined, 2) }],
			structuredContent: expected,
			details: {
				schemaVersion: 1,
				tool: "artefact",
				toolCallId: id,
				scope: value.scope(),
				subject: { scope: "session" },
				result: expected,
			},
		});
	});

	it("rejects malformed catalogue output with a typed diagnostic and no fabricated mutation identity", async () => {
		const value = await fixture({
			client: (client) => ({ ...client, list: () => Promise.resolve({ items: [], nextCursor: "x".repeat(1025) }) }),
		});
		const output = await value.dispatch({
			id: "list-output",
			name: "artefact",
			arguments: { action: "list", scope: "global" },
		});
		expect({ isError: output.isError, output: output.result.structuredContent }).toStrictEqual({
			isError: true,
			output: failure("unavailable", "Artefact tool result is unavailable; inspect operations before retrying.", true),
		});
		const [diagnostic] = value.diagnostics;
		assert.ok(diagnostic instanceof ArtefactToolOutputError);
		expect(diagnostic.cause).toBeInstanceOf(InputValidationError);
	});

	it("rejects a list client revoked at admission without rerouting to a fresh client", async () => {
		const value = await fixture({
			client: (client) => {
				client.dispose();
				return client;
			},
		});
		const output = await value.dispatch({
			id: "list-stale",
			name: "artefact",
			arguments: { action: "list", scope: "global" },
		});
		expect({ isError: output.isError, output: output.result.structuredContent }).toStrictEqual({
			isError: true,
			output: failure("stale_runtime", "Authoring admission is unavailable.", true),
		});
	});

	it("cancels list at service admission when only the nested caller aborts", async () => {
		const nested = new AbortController();
		const value = await fixture({
			nestedSignal: nested.signal,
			client: (client) => {
				nested.abort();
				return client;
			},
		});
		const output = await value.dispatch({
			id: "list-pre-aborted",
			name: "nested_authoring",
			arguments: { input: { action: "list", scope: "global" } },
		});
		expect({
			isError: output.isError,
			output: output.result.structuredContent,
			parentAborted: value.parentAborted,
		}).toStrictEqual({
			isError: true,
			output: failure("cancelled", "Artefact operation was cancelled.", true),
			parentAborted: [false],
		});
	});

	it("cancels a nested catalogue's real kernel-lock wait without aborting its parent or creating a mutation", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const entered = Promise.withResolvers<void>();
		const waiting = reconcileWaitLocks(entered.resolve);
		const nested = new AbortController();
		const value = await fixture({ nestedSignal: nested.signal, store: { locks: waiting.locks } });
		const root = value.host.roots.at(-1);
		assert.ok(root);
		const path = join(root.paths.locks, "operations.lock");
		const held = await root.locks.acquire(path);
		cleanups.push(() => held.close());
		waiting.arm(path);
		const pending = value.dispatch({
			id: "list-wait",
			name: "nested_authoring",
			arguments: { input: { action: "list", scope: "global" } },
		});
		try {
			await entered.promise;
			nested.abort();

			const output = await pending;
			expect({
				isError: output.isError,
				output: output.result.structuredContent,
				parentAborted: value.parentAborted,
			}).toStrictEqual({
				isError: true,
				output: failure("cancelled", "Artefact operation was cancelled.", true),
				parentAborted: [false],
			});
			await expect(root.locks.probe(path)).resolves.toBe("held");
		} finally {
			await held.close();
			await pending;
		}
		await expect(value.host.active().connect("artefact-tool").operations()).resolves.toStrictEqual([]);
	});

	it.each(["direct", "nested", "codemode"])(
		"returns canonical publication receipts through each recovery action via %s",
		async (mode) => {
			const value = await fixture();
			const client = value.host.active().connect("artefact-tool");
			const createdId = resolveToolOperationKey(value.scope(), { toolCallId: "create-for-publication" }).operationId;
			const { binding } = await client.create(
				{ format: "html", title: "Published tool draft", description: "Recovery fixture", feedback: "pi" },
				{ operationId: createdId },
			);
			const { operationId } = resolveToolOperationKey(value.scope(), { toolCallId: "native-publication" });
			const receipt = await client.publish(
				{
					bindingId: binding.id,
					expectedBindingGeneration: binding.generation,
					versionDescription: "First published version",
					source: {
						kind: "files",
						files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Published</h1>" } }],
					},
				},
				{ operationId },
			);
			const operation = await client.operation(operationId);
			assert.equal(operation.kind, "publish");
			assert.equal(operation.status, "committed");
			assert.deepEqual(operation.receipt, receipt);
			await assertRecovery(value, receipt, mode, receipt.version);
		},
	);

	it.each(["direct", "nested", "codemode"])(
		"recovers committed-but-unrecorded operations with companion parity via %s",
		async (mode) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => {
				release.resolve();
				return Promise.resolve();
			});
			const value = await fixture({ store: { locks: committedCreateDrain(entered.resolve, release.promise) } });
			const client = value.host.active().connect("artefact-tool");
			const cancelled = new AbortController();
			const pending = client.create(
				{ format: "html", title: "Unrecorded recovery", description: "", feedback: "pi" },
				{ operationId: explicitId, signal: cancelled.signal },
			);
			await entered.promise;
			cancelled.abort();
			release.resolve();
			await pending;
			const operation = committedBindingOperation(await client.operation(explicitId));
			expect({ registry: operation.receipt.registry, references: referenceEntries(value.host) }).toStrictEqual({
				registry: { status: "pending", recordId: operation.receipt.registry.recordId, reason: "unrecorded" },
				references: [],
			});
			const { draft } = operation.receipt.binding;
			assert.ok(draft);
			await writeFile(join(draft.directory, "index.html"), "Dirty unrecorded draft");
			await assertRecovery(value, operation.receipt, mode);
			const recorded = {
				...operation,
				receipt: {
					...operation.receipt,
					registry: {
						status: "recorded",
						recordId: operation.receipt.registry.recordId,
						persistence: "session-managed",
					},
				},
			};
			expect({
				operation: await client.operation(explicitId),
				bindings: await client.bindings(),
				referenceCount: referenceEntries(value.host).length,
				draft: await readFile(join(draft.directory, "index.html"), "utf8"),
			}).toStrictEqual({
				operation: recorded,
				bindings: [operation.receipt.binding],
				referenceCount: 1,
				draft: "Dirty unrecorded draft",
			});
		},
	);

	it.each(["direct", "nested", "codemode"])(
		"retains explicit operation_id and native/API parity via %s dispatch",
		async (mode) => {
			const value = await fixture();
			const input = { ...createInput, operation_id: explicitId };
			const call = parityCall(mode, input);
			const output = await value.dispatch(call);
			expect(output.isError).toBe(false);
			const operation = await value.host.active().connect("artefact-tool").operation(explicitId);
			assert.ok(operation.status === "committed");
			assert.equal(operation.kind, "create");
			const expected = success("create", operation.receipt);
			const native = await value.host
				.active()
				.connect("artefact-tool")
				.create(
					{ format: "html", title: "Tool draft", description: "Editable HTML", feedback: "pi" },
					{ operationId: explicitId },
				);
			expect(native).toStrictEqual(operation.receipt);
			const toolOutput = value.outputs.find((event) => event.toolName === "artefact");
			assert.ok(toolOutput);
			expect(toolOutput.result.structuredContent).toStrictEqual(expected);
			expect(JSON.stringify(output.result.content)).toContain("schemaVersion");
			expect(value.calls).toStrictEqual([expectedCall(mode, input)]);
			await assertRecovery(value, operation.receipt, mode);
		},
	);

	it.each(["direct", "nested", "codemode"].flatMap((mode) => [false, true].map((explicit) => ({ mode, explicit }))))(
		"publishes and reads exact wire bytes with native parity via $mode (explicit=$explicit)",
		verifyWirePublication,
	);

	it("publishes a draft and treats omitted base_version as no-head CAS", async () => {
		const value = await fixture();
		const { binding } = await toolPublicationBinding(value);
		assert.ok(binding.draft);
		await writeFile(join(binding.draft.directory, "index.html"), "<h1>Draft £</h1>");
		const request = {
			bindingId: binding.id,
			expectedBindingGeneration: binding.generation,
			versionDescription: "Draft",
			source: { kind: "draft", draftId: binding.draft.id },
		} satisfies WirePublishInput;
		const first = await value.dispatch({
			id: "draft-publication",
			name: "artefact",
			arguments: { action: "publish", ...request },
		});
		const client = value.host.active().connect("artefact-tool");
		const { operationId } = resolveToolOperationKey(value.scope(), { toolCallId: "draft-publication" });
		const receipt = await client.publish(request, { operationId });
		expect(first.result.structuredContent).toStrictEqual(success("publish", receipt));
		const updated = { ...request, expectedBindingGeneration: receipt.binding.generation };
		const conflict = await value.dispatch({
			id: "omitted-base",
			name: "artefact",
			arguments: { action: "publish", ...updated },
		});
		const conflictId = resolveToolOperationKey(value.scope(), { toolCallId: "omitted-base" }).operationId;
		expect(conflict.result.structuredContent).toStrictEqual(
			failure("conflict", "Artefact operation conflicts with current state.", false, conflictId),
		);
		const second = await value.dispatch({
			id: "correct-base",
			name: "artefact",
			arguments: { action: "publish", ...updated, base_version: 1 },
		});
		const next = await client.publish(
			{ ...updated, base_version: 1 },
			{ operationId: resolveToolOperationKey(value.scope(), { toolCallId: "correct-base" }).operationId },
		);
		expect({
			isError: second.isError,
			result: second.result.structuredContent,
			version: next.version.ref.version,
		}).toStrictEqual({ isError: false, result: success("publish", next), version: 3 });
		const bounded = await value.dispatch({
			id: "bounded-read",
			name: "artefact",
			arguments: {
				action: "read",
				target: { kind: "version", ref: { ...receipt.version.ref } },
				paths: ["index.html"],
				limitBytes: 0,
			},
		});
		expect(bounded.result.structuredContent).toStrictEqual(
			success("read", {
				version: receipt.version,
				files: [],
				truncated: true,
				omitted: [{ path: "index.html", reason: "byte-limit" }],
				next: readInstructions,
			}),
		);
	});

	it.each([
		{ limit: "entries", directoryLimits: { entries: 2, depth: 1 }, directories: ["one", "two"], maximum: 2, actual: 3 },
		{ limit: "depth", directoryLimits: { entries: 10, depth: 1 }, directories: ["one/two"], maximum: 1, actual: 2 },
	] as const)(
		"returns a non-retryable draft $limit limit with the publication identity and diagnostic",
		async ({ limit, directoryLimits, directories, maximum, actual }) => {
			const value = await fixture({
				create: { publication: { drafts: { directoryLimits } } },
			});
			const { binding } = await toolPublicationBinding(value);
			const { draft } = binding;
			assert.ok(draft);
			await Promise.all(directories.map((path) => mkdir(join(draft.directory, path), { recursive: true })));
			const toolCallId = `draft-${limit}-limit`;
			const { operationId } = resolveToolOperationKey(value.scope(), { toolCallId });
			const observed = await value.dispatch({
				id: toolCallId,
				name: "artefact",
				arguments: {
					action: "publish",
					bindingId: binding.id,
					expectedBindingGeneration: binding.generation,
					versionDescription: "Bounded draft",
					source: { kind: "draft", draftId: draft.id },
				},
			});
			const result = failure("limit_exceeded", "Artefact operation exceeds a limit.", false, operationId);
			expect(observed).toStrictEqual({
				toolCallId,
				toolName: "artefact",
				isError: true,
				result: {
					content: [{ type: "text", text: JSON.stringify(result, undefined, 2) }],
					structuredContent: result,
					details: { schemaVersion: 1, tool: "artefact", toolCallId, scope: value.scope(), result },
				},
			});
			const diagnostic = new DraftDirectoryLimitError(limit, maximum, actual);
			expect(value.diagnostics).toStrictEqual([diagnostic]);
			expect(value.diagnostics[0]).toMatchObject({
				limit: diagnostic.limit,
				maximum: diagnostic.maximum,
				actual: diagnostic.actual,
			});
		},
	);

	it.each([
		...absentReadTargets.map((state) => ({
			state,
			result: failure("missing", "Artefact version was not found.", false),
			diagnostic: PublishedReferenceMissingError,
		})),
		...invalidReadEvidence.map((state) => ({
			state,
			result: failure("unavailable", "Artefact tool result is unavailable; inspect operations before retrying.", true),
			diagnostic: StorageRecordError,
		})),
	])(
		"classifies an exact read of $state without hiding publication evidence failures",
		async ({ state, result, diagnostic }) => {
			const value = await fixture();
			const { binding } = await toolPublicationBinding(value);
			const client = value.host.active().connect("artefact-tool");
			const published = await client.publish(nativePublication(wirePublication(binding)), { operationId: explicitId });
			const root = value.host.roots.at(-1);
			assert.ok(root);
			const ref = await prepareReadFailure(client, root, published.version.ref, state);
			const toolCallId = `exact-read-${state}`;
			const observed = await value.dispatch({
				id: toolCallId,
				name: "artefact",
				arguments: { action: "read", target: { kind: "version", ref: { ...ref } } },
			});
			expect(observed).toStrictEqual({
				toolCallId,
				toolName: "artefact",
				isError: true,
				result: {
					content: [{ type: "text", text: JSON.stringify(result, undefined, 2) }],
					structuredContent: result,
					details: { schemaVersion: 1, tool: "artefact", toolCallId, scope: value.scope(), result },
				},
			});
			expect(value.diagnostics).toHaveLength(1);
			expect(value.diagnostics[0]).toBeInstanceOf(diagnostic);
		},
	);

	it("publishes a second version of the same artefact", async () => {
		const value = await fixture();
		const { binding } = await toolPublicationBinding(value);
		const client = value.host.active().connect("artefact-tool");
		const published = await client.publish(nativePublication(wirePublication(binding)), { operationId: explicitId });
		const toolCallId = "second-version";
		const { operationId } = resolveToolOperationKey(value.scope(), { toolCallId });
		const input = { ...wirePublication(published.binding), base_version: published.version.ref.version };
		const observed = await value.dispatch({
			id: toolCallId,
			name: "artefact",
			arguments: { action: "publish", ...input },
		});
		const receipt = await client.publish(nativePublication(input), { operationId });
		expect({
			result: observed.result.structuredContent,
			ref: receipt.version.ref,
			diagnostics: value.diagnostics,
		}).toStrictEqual({
			result: success("publish", receipt),
			ref: { artefactId: binding.artefactId, version: 2 },
			diagnostics: [],
		});
	});

	it.each([
		{
			state: "absent",
			reason: "binding",
			message: "Artefact binding was not found.",
			bindingId: () => "binding_11800000-0000-8000-8000-000000000001",
		},
		{
			state: "unpublished",
			reason: "selected-version",
			message: "Artefact binding has no published version.",
			bindingId: (createdId: string) => createdId,
		},
	] as const)(
		"returns a non-retryable missing read for an $state binding",
		async ({ state, reason, message, bindingId }) => {
			const value = await fixture();
			const { binding } = await toolPublicationBinding(value);
			const toolCallId = `missing-read-${state}`;
			const observed = await value.dispatch({
				id: toolCallId,
				name: "artefact",
				arguments: {
					action: "read",
					target: {
						kind: "binding",
						bindingId: bindingId(binding.id),
					},
				},
			});
			const result = failure("missing", message, false);
			expect(observed).toStrictEqual({
				toolCallId,
				toolName: "artefact",
				isError: true,
				result: {
					content: [{ type: "text", text: JSON.stringify(result, undefined, 2) }],
					structuredContent: result,
					details: { schemaVersion: 1, tool: "artefact", toolCallId, scope: value.scope(), result },
				},
			});
			expect(value.diagnostics).toStrictEqual([new AuthoringReadMissingError(reason)]);
		},
	);

	it("preserves above-default version metadata in publication, recovery and zero-byte read results", async () => {
		const files = DEFAULT_FILE_INPUT_LIMITS.files + 2;
		const largeFileBytes = DEFAULT_FILE_INPUT_LIMITS.versionBytes + 1;
		const value = await fixture({
			store: { modelLimits: { files, versionBytes: largeFileBytes + files } },
		});
		const { binding } = await toolPublicationBinding(value);
		assert.ok(binding.draft);
		const { directory, id: draftId } = binding.draft;
		await writeFile(join(directory, "index.html"), "x".repeat(largeFileBytes));
		await Promise.all(
			Array.from({ length: files - 1 }, (_, index) =>
				writeFile(join(directory, `z-asset-${String(index).padStart(3, "0")}.txt`), "a"),
			),
		);
		const published = await value.dispatch({
			id: "configured-publish",
			name: "artefact",
			arguments: {
				action: "publish",
				bindingId: binding.id,
				expectedBindingGeneration: binding.generation,
				versionDescription: "Configured limits",
				source: { kind: "draft", draftId },
				operation_id: explicitId,
			},
		});
		const client = value.host.active().connect("artefact-tool");
		const operation = await client.operation(explicitId);
		assert.equal(operation.kind, "publish");
		assert.equal(operation.status, "committed");
		const { receipt } = operation;
		expect({ count: receipt.version.files.length, largeFile: receipt.version.files[0] }).toStrictEqual({
			count: files,
			largeFile: {
				path: "index.html",
				mediaType: "text/html",
				bytes: largeFileBytes,
				sha256: createHash("sha256").update("x".repeat(largeFileBytes)).digest("hex"),
			},
		});
		const cases = [
			{ action: "operation", arguments: { action: "operation", operation_id: explicitId }, value: operation },
			{ action: "operations", arguments: { action: "operations" }, value: { items: await client.operations() } },
			{
				action: "read",
				arguments: { action: "read", target: { kind: "binding", bindingId: binding.id }, limitBytes: 0 },
				value: {
					version: receipt.version,
					files: [],
					truncated: true,
					omitted: receipt.version.files.map(({ path }) => ({ path, reason: "byte-limit" })),
					next: readInstructions,
				},
			},
		];
		const outputs = await cases.reduce(
			async (previous, entry) => {
				const collected = await previous;
				const observed = await value.dispatch({
					id: `configured-${entry.action}`,
					name: "artefact",
					arguments: entry.arguments,
				});
				return [...collected, observed];
			},
			Promise.resolve([published]),
		);
		expect(outputs).toStrictEqual(
			[{ action: "publish", value: receipt }, ...cases].map((entry) => {
				const toolCallId = `configured-${entry.action}`;
				const result = success(entry.action, entry.value);
				return {
					toolCallId,
					toolName: "artefact",
					isError: false,
					result: {
						content: [{ type: "text", text: JSON.stringify(result, undefined, 2) }],
						structuredContent: result,
						details: { schemaVersion: 1, tool: "artefact", toolCallId, scope: value.scope(), result },
					},
				};
			}),
		);
		const read = await value.dispatch({
			id: "configured-full-read",
			name: "artefact",
			arguments: { action: "read", target: { kind: "binding", bindingId: binding.id } },
		});
		expect({ isError: read.isError, result: read.result.structuredContent }).toStrictEqual({
			isError: false,
			result: success("read", {
				version: receipt.version,
				files: receipt.version.files
					.slice(1, 1 + DEFAULT_FILE_INPUT_LIMITS.files)
					.map((info) => ({ info, content: { kind: "utf8", text: "a" } })),
				truncated: true,
				omitted: [
					{ path: "index.html", reason: "byte-limit" },
					{ path: "z-asset-200.txt", reason: "file-limit" },
				],
				next: readInstructions,
			}),
		});
		expect(value.diagnostics).toStrictEqual([]);
	});

	it.each(["Zh==", "Zg", "====", "-_=="])(
		"rejects malformed post-hook base64 %s without native publication",
		verifyMalformedWireBase64,
	);

	it.each([
		{ source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "\uD800" } }] } },
		{ base_version: Number.NaN },
		{ source: { kind: "files", files: [{ path: "../index.html", content: { kind: "utf8", text: "" } }] } },
		{ target: { kind: "version", ref: { artefactId: "bad", version: 1 } } },
	])("rejects malformed post-hook publish fields %#", verifyMalformedWirePublication);

	it("rejects post-hook aggregate byte overflow before native admission", verifyWirePublicationOverflow);

	it("preserves a committed publication receipt after nested cancellation and native drainage", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		cleanups.push(() => {
			release.resolve();
			return Promise.resolve();
		});
		const native = new KernelLocks();
		let locks: KernelLockProvider = native;
		const nested = new AbortController();
		const value = await fixture({
			nestedSignal: nested.signal,
			store: {
				locks: {
					probe: (path) => native.probe(path),
					acquire: (path, options) => locks.acquire(path, options),
				},
			},
		});
		const { binding } = await toolPublicationBinding(value);
		locks = committedCreateDrain(entered.resolve, release.promise, native);
		let settled = false;
		const pending = observeWireCompletion(
			value.dispatch({
				id: "draining-publication",
				name: "nested_authoring",
				arguments: { input: { action: "publish", ...wirePublication(binding), operation_id: explicitId } },
			}),
			() => {
				settled = true;
			},
		);
		await entered.promise;
		nested.abort(new Error("Cancel only this publication"));
		const root = value.host.roots.at(-1);
		assert.ok(root);
		expect(settled).toBe(false);
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
		release.resolve();
		const output = await pending;
		const operation = await value.host.active().connect("artefact-tool").operation(explicitId);
		assert.equal(operation.status, "committed");
		assert.equal(operation.kind, "publish");
		const receipt = {
			...operation.receipt,
			registry: { status: "pending", recordId: operation.receipt.registry.recordId, reason: "stale-branch" },
		};
		expect({
			isError: output.isError,
			result: output.result.structuredContent,
			parentAborted: value.parentAborted,
			diagnostics: value.diagnostics,
		}).toStrictEqual({
			isError: false,
			result: success("publish", receipt),
			parentAborted: [false],
			diagnostics: [],
		});
	});

	it.each(["cancel", "io"])("drains native read pins while preserving %s provenance", verifyWireReadDrainage);

	it("sends an inventory and the entry page without the large image, then reads the selected image as base64", async () => {
		const value = await fixture();
		const { binding } = await toolPublicationBinding(value);
		const html = "<h1>Moon</h1><img src='cover.png' alt='Moon'>";
		const image = Buffer.alloc(1024 * 1024, 255);
		const { version } = await value.host
			.active()
			.connect("artefact-tool")
			.publish(
				{
					bindingId: binding.id,
					expectedBindingGeneration: binding.generation,
					versionDescription: "Moon",
					source: {
						kind: "files",
						files: [
							{ path: "cover.png", content: { kind: "bytes", data: image } },
							{ path: "index.html", content: { kind: "utf8", text: html } },
						],
					},
				},
				{ operationId: newOperationId() },
			);
		const target = { kind: "version", ref: { ...version.ref } };
		const [cover, entry] = version.files;
		const first = await value.dispatch({ id: "text", name: "artefact", arguments: { action: "read", target } });
		const expected = success("read", {
			version,
			files: [{ info: entry, content: { kind: "utf8", text: html } }],
			truncated: true,
			omitted: [{ path: "cover.png", reason: "non-text" }],
			next: readInstructions,
		});
		expect({ content: first.result.content, structured: first.result.structuredContent }).toStrictEqual({
			content: [{ type: "text", text: JSON.stringify(expected, undefined, 2) }],
			structured: expected,
		});
		const selected = await value.dispatch({
			id: "cover",
			name: "artefact",
			arguments: { action: "read", target, paths: ["cover.png"], content: "base64" },
		});
		expect(selected.result.structuredContent).toStrictEqual(
			success("read", {
				version,
				files: [{ info: cover, content: { kind: "base64", data: image.toString("base64") } }],
				truncated: true,
				omitted: [{ path: "index.html", reason: "not-requested" }],
				next: readInstructions,
			}),
		);
	});

	it("prioritises index.html within the default text budget and skips non-text media with valid UTF-8", async () => {
		const value = await fixture();
		const { binding } = await toolPublicationBinding(value);
		const { version } = await value.host
			.active()
			.connect("artefact-tool")
			.publish(
				{
					bindingId: binding.id,
					expectedBindingGeneration: binding.generation,
					versionDescription: "Text budget",
					source: {
						kind: "files",
						files: [
							{ path: "a.css", content: { kind: "utf8", text: "a".repeat(65_536) } },
							{ path: "cover.png", content: { kind: "utf8", text: "image" } },
							{ path: "index.html", content: { kind: "utf8", text: "Hello" } },
							{ path: "z.js", content: { kind: "utf8", text: "0" } },
						],
					},
				},
				{ operationId: newOperationId() },
			);
		const target = { kind: "binding", bindingId: binding.id };
		const first = await value.dispatch({ id: "prioritise", name: "artefact", arguments: { action: "read", target } });
		const [entry, script] = version.files.slice(2);
		expect(first.result.structuredContent).toStrictEqual(
			success("read", {
				version,
				files: [
					{ info: entry, content: { kind: "utf8", text: "Hello" } },
					{ info: script, content: { kind: "utf8", text: "0" } },
				],
				truncated: true,
				omitted: [
					{ path: "a.css", reason: "byte-limit" },
					{ path: "cover.png", reason: "non-text" },
				],
				next: readInstructions,
			}),
		);
	});

	it("rejects read bytes that disagree with the reported size", async () => {
		const value = await fixture({
			client: (client) => ({
				...client,
				read: async (input, options) => {
					const snapshot = await client.read(input, options);
					const [file] = snapshot.files;
					assert.ok(file);
					return { ...snapshot, files: [{ ...file, data: new Uint8Array(16 * 1024 * 1024 + 1) }] };
				},
			}),
		});
		const { binding } = await toolPublicationBinding(value);
		const published = await value.host
			.active()
			.connect("artefact-tool")
			.publish(nativePublication(wirePublication(binding)), { operationId: explicitId });
		const output = await value.dispatch({
			id: "oversized-output",
			name: "artefact",
			arguments: { action: "read", target: { kind: "version", ref: { ...published.version.ref } } },
		});
		expect({ isError: output.isError, result: output.result.structuredContent }).toStrictEqual({
			isError: true,
			result: failure("unavailable", "Artefact tool result is unavailable; inspect operations before retrying.", true),
		});
		expect(value.diagnostics).toHaveLength(1);
		expect(value.diagnostics[0]).toBeInstanceOf(ArtefactToolOutputError);
	});

	it("hashes the entire opaque nested call ID without splitting it", async () => {
		const value = await fixture();
		await value.dispatch({ id: "already/nested|opaque", name: "nested_authoring", arguments: { input: createInput } });
		const { operationId } = resolveToolOperationKey(value.scope(), { toolCallId: "already/nested|opaque/1" });
		const operation = await value.host.active().connect("artefact-tool").operation(operationId);
		expect(operation.operationId).toBe(operationId);
		expect(value.calls).toStrictEqual([
			{ id: "already/nested|opaque/1", parent: "already/nested|opaque", input: createInput },
		]);
	});

	it.each([
		{ action: "answer", ...answerRequest, text: "😀".repeat(8193) },
		{ action: "check", ref: checkRef, scroll: -1 },
		{ action: "answer", ...answerRequest, bindingId: "binding_11800000-0000-8000-8000-000000000001" },
		{ action: "versions", artefactId: "bad" },
		{ action: "versions", artefactId: "artefact_11800000-0000-8000-8000-000000000099", operation_id: explicitId },
		{ action: "publish" },
		{ action: "read", target: { kind: "binding", bindingId: "bad" } },
		{ action: "read", target: { kind: "version", ref: {} }, limitBytes: "all" },
		{ ...createInput, feedback: "consumer" },
		{ ...createInput, format: "markdown" },
		{ action: "bindings", limit: 101 },
		{ action: "operation", operation_id: "bad-id" },
	])("rejects hook-replaced input after SDK validation %#", async (replacement) => {
		const value = await fixture({
			hook: (event) => {
				for (const key of Object.keys(event.input)) {
					Reflect.deleteProperty(event.input, key);
				}
				Object.assign(event.input, replacement);
			},
		});
		const output = await value.dispatch({ id: "hook", name: "artefact", arguments: createInput });
		expect(output.isError).toBe(true);
		expect(output.result.structuredContent).toStrictEqual(
			failure("invalid_input", "Invalid artefact tool input.", false),
		);
		await expect(value.host.active().connect("artefact-tool").operations()).resolves.toStrictEqual([]);
		expect(value.diagnostics).toHaveLength(1);
		expect(value.diagnostics[0]).toBeInstanceOf(InputValidationError);
	});

	it("rejects invalid successful output and preserves the typed diagnostic even if its observer throws", async () => {
		const value = await fixture({
			client: (client) => ({
				...client,
				create: async (input, options) => {
					const receipt = await client.create(input, options);
					return { ...receipt, unexpected: true };
				},
			}),
			diagnostic: () => {
				throw new Error("Diagnostic observer failure");
			},
		});
		const output = await value.dispatch({
			id: "invalid-output",
			name: "artefact",
			arguments: { ...createInput, operation_id: explicitId },
		});
		expect(output.isError).toBe(true);
		expect(output.result.structuredContent).toStrictEqual(
			failure(
				"unavailable",
				"Artefact tool result is unavailable; inspect operations before retrying.",
				true,
				explicitId,
			),
		);
		expect({
			length: value.diagnostics.length,
			outputError: value.diagnostics[0] instanceof ArtefactToolOutputError,
		}).toStrictEqual({ length: 1, outputError: true });
		assert.ok(value.diagnostics[0] instanceof ArtefactToolOutputError);
		expect(value.diagnostics[0].cause).toBeInstanceOf(InputValidationError);
		const operation = await value.host.active().connect("artefact-tool").operation(explicitId);
		expect(operation.status).toBe("committed");
	});

	it.each(["direct", "nested", "codemode"])(
		"dispatches reference/copy attachment and checkout with companion parity via %s",
		async (mode) => {
			const value = await fixture();
			const [root] = value.host.roots;
			assert.ok(root);
			const source = await seedSource(await StoreRoot.open(root.path));
			const client = value.host.active().connect("artefact-tool");
			const referenceId = newOperationId();
			const reference = { mode: "reference", ref: { ...source.first.version.ref } } as const;
			const receipt = await assertParitySuccess(
				value,
				mode,
				"attach-reference",
				{ action: "attach", ...reference, operation_id: referenceId },
				() => client.attach({ ...reference, feedback: "pi" }, { operationId: referenceId }),
				{ version: source.first.version.ref.version, text: source.first.version.title },
			);
			assert.ok(receipt.binding.draft);
			const referenceAsset = await readFile(join(receipt.binding.draft.directory, "assets/binary.bin"));
			expect({
				artefactId: receipt.binding.artefactId,
				selectedVersion: receipt.binding.selectedVersion,
				sourceVersion: receipt.binding.draft.sourceVersion,
				feedback: receipt.binding.feedback,
				entry: await readFile(join(receipt.binding.draft.directory, source.entry), "utf8"),
				asset: new Uint8Array(referenceAsset),
			}).toStrictEqual({
				artefactId: source.first.version.ref.artefactId,
				selectedVersion: source.first.version.ref,
				sourceVersion: source.first.version.ref,
				feedback: { kind: "pi", sessionId: value.scope().sessionId, bindingId: receipt.binding.id },
				entry: "<h1>Original immutable version</h1>",
				asset: new Uint8Array([0, 255, 1, 128]),
			});
			await assertRecovery(value, receipt, mode, source.first.version);
			await writeFile(join(receipt.binding.draft.directory, source.entry), "Dirty predecessor draft");

			const checkoutId = newOperationId();
			const checkout = {
				bindingId: receipt.binding.id,
				expectedBindingGeneration: receipt.binding.generation,
				ref: { ...source.second.version.ref },
			};
			const checked = await assertParitySuccess(
				value,
				mode,
				"checkout",
				{ action: "checkout", ...checkout, operation_id: checkoutId },
				() => client.checkout(checkout, { operationId: checkoutId }),
				{ version: source.second.version.ref.version, text: source.second.version.title },
			);
			assert.ok(checked.binding.draft);
			expect({
				bindingId: checked.binding.id,
				artefactId: checked.binding.artefactId,
				selectedVersion: checked.binding.selectedVersion,
				feedback: checked.binding.feedback,
				newGeneration: checked.binding.generation !== receipt.binding.generation,
				newDraft: checked.binding.draft.id !== receipt.binding.draft.id,
				oldEntry: await readFile(join(receipt.binding.draft.directory, source.entry), "utf8"),
				entry: await readFile(join(checked.binding.draft.directory, source.entry), "utf8"),
			}).toStrictEqual({
				bindingId: receipt.binding.id,
				artefactId: receipt.binding.artefactId,
				selectedVersion: source.second.version.ref,
				feedback: receipt.binding.feedback,
				newGeneration: true,
				newDraft: true,
				oldEntry: "Dirty predecessor draft",
				entry: "<h1>New head</h1>",
			});
			await assertRecovery(value, checked, mode, source.second.version);

			const copyId = newOperationId();
			const copy = { mode: "copy", ref: { ...source.first.version.ref } } as const;
			const copyReceipt = await assertParitySuccess(
				value,
				mode,
				"attach-copy",
				{ action: "attach", ...copy, operation_id: copyId },
				() => client.attach({ ...copy, feedback: "pi" }, { operationId: copyId }),
				{ version: source.first.version.ref.version, text: source.first.version.title },
			);
			assert.ok(copyReceipt.binding.draft);
			const copyAsset = await readFile(join(copyReceipt.binding.draft.directory, "assets/binary.bin"));
			expect({
				selected: Object.hasOwn(copyReceipt.binding, "selectedVersion"),
				sourceVersion: Object.hasOwn(copyReceipt.binding.draft, "sourceVersion"),
				newArtefact: copyReceipt.binding.artefactId !== receipt.binding.artefactId,
				newBinding: copyReceipt.binding.id !== receipt.binding.id,
				newGeneration: copyReceipt.binding.generation !== receipt.binding.generation,
				newDraft: copyReceipt.binding.draft.id !== receipt.binding.draft.id,
				feedback: copyReceipt.binding.feedback,
				versions: await client.versions({ artefactId: copyReceipt.binding.artefactId }),
				entry: await readFile(join(copyReceipt.binding.draft.directory, source.entry), "utf8"),
				asset: new Uint8Array(copyAsset),
			}).toStrictEqual({
				selected: false,
				sourceVersion: false,
				newArtefact: true,
				newBinding: true,
				newGeneration: true,
				newDraft: true,
				feedback: { kind: "pi", sessionId: value.scope().sessionId, bindingId: copyReceipt.binding.id },
				versions: { items: [] },
				entry: "<h1>Original immutable version</h1>",
				asset: new Uint8Array([0, 255, 1, 128]),
			});
			await assertRecovery(value, copyReceipt, mode, source.second.version);
			await writeFile(join(copyReceipt.binding.draft.directory, source.entry), "Dirty copy draft");
			const beforeReplay = {
				bindings: await client.bindings(),
				operations: await client.operations(),
				references: referenceEntries(value.host),
			};
			await assertParitySuccess(
				value,
				mode,
				"attach-copy-replay",
				{ action: "attach", ...copy, operation_id: copyId },
				() => client.attach({ ...copy, feedback: "pi" }, { operationId: copyId }),
				{ version: source.first.version.ref.version, text: source.first.version.title },
			);
			expect({
				bindings: await client.bindings(),
				operations: await client.operations(),
				references: referenceEntries(value.host),
			}).toStrictEqual(beforeReplay);
			expect({
				dirtyCopy: await readFile(join(copyReceipt.binding.draft.directory, source.entry), "utf8"),
				oldEntry: await readFile(join(receipt.binding.draft.directory, source.entry), "utf8"),
				sourceVersions: await client.versions({ artefactId: receipt.binding.artefactId }),
			}).toStrictEqual({
				dirtyCopy: "Dirty copy draft",
				oldEntry: "Dirty predecessor draft",
				sourceVersions: { items: [source.first.version, source.second.version] },
			});
		},
	);

	it("replays explicit mutation identities across calls and rejects conflicting reuse with a stable DTO", async () => {
		const value = await fixture();
		const input = { ...createInput, operation_id: explicitId };
		const created = await value.dispatch({ id: "first", name: "artefact", arguments: input });
		const replay = await value.dispatch({ id: "retry/different|opaque", name: "artefact", arguments: input });
		expect(replay.result.structuredContent).toStrictEqual(created.result.structuredContent);
		const conflict = await value.dispatch({
			id: "conflicting",
			name: "artefact",
			arguments: { ...input, title: "Different" },
		});
		expect({ isError: conflict.isError, output: conflict.result.structuredContent }).toStrictEqual({
			isError: true,
			output: failure("conflict", "Artefact operation conflicts with current state.", false, explicitId),
		});
		await expect(value.host.active().connect("artefact-tool").operations()).resolves.toHaveLength(1);
	});

	it("returns a recoverable missing-operation failure without earlier model context", async () => {
		const value = await fixture();
		const output = await value.dispatch({
			id: "unknown-operation",
			name: "artefact",
			arguments: { action: "operation", operation_id: explicitId },
		});
		const expected = failure("missing", "Artefact operation was not found.", false, explicitId);
		expect({
			isError: output.isError,
			output: output.result.structuredContent,
			text: output.result.content,
		}).toStrictEqual({
			isError: true,
			output: expected,
			text: [{ type: "text", text: JSON.stringify(expected, undefined, 2) }],
		});
	});

	it("rejects stale admitted clients rather than silently acquiring another authoring identity", async () => {
		const value = await fixture({
			client: (client) => {
				client.dispose();
				return client;
			},
		});
		const output = await value.dispatch({
			id: "disposed-client",
			name: "artefact",
			arguments: { ...createInput, operation_id: explicitId },
		});
		expect({ isError: output.isError, output: output.result.structuredContent }).toStrictEqual({
			isError: true,
			output: failure("stale_runtime", "Authoring admission is unavailable.", true, explicitId),
		});
		await expect(value.host.active().connect("artefact-tool").operations()).resolves.toStrictEqual([]);
	});

	it("recovers codemode mutations when the script omits their output and Pi records only nested-call summaries", async () => {
		const value = await fixture();
		const output = await value.dispatch({
			id: "silent-codemode/opaque",
			name: "codemode",
			arguments: { code: `await tools.artefact(${JSON.stringify(createInput)});` },
		});
		expect(output.isError).toBe(false);
		const path = value.host.runtime.session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		const messages = SessionManager.open(path)
			.buildSessionContext()
			.messages.filter((message) => message.role === "toolResult");
		const [message] = messages;
		assert.ok(message?.role === "toolResult");
		assert.ok(message.nestedCalls !== undefined);
		const [nested] = message.nestedCalls.calls;
		assert.ok(nested !== undefined);
		const { durationMs: _duration, ...record } = nested;
		expect({ messages: messages.length, complete: message.nestedCalls?.complete, record }).toStrictEqual({
			messages: 1,
			complete: true,
			record: { id: "silent-codemode/opaque/1", name: "artefact", arguments: createInput, status: "ok" },
		});
		const { operationId } = resolveToolOperationKey(value.scope(), { toolCallId: nested.id });
		const operation = await value.host.active().connect("artefact-tool").operation(operationId);
		const recovered = await value.dispatch({
			id: "recover-after-codemode",
			name: "artefact",
			arguments: { action: "operations" },
		});
		expect(recovered.result.structuredContent).toStrictEqual(success("operations", { items: [operation] }));
	});

	it("classifies retained-reference exhaustion as a non-retryable limit with the operation identity", async () => {
		const exhausted = new ReferenceLimitError("revision", Number.MAX_SAFE_INTEGER);
		const value = await fixture({ client: (client) => ({ ...client, attach: () => Promise.reject(exhausted) }) });
		const output = await value.dispatch({
			id: "retention-limit",
			name: "artefact",
			arguments: {
				action: "attach",
				mode: "reference",
				ref: { artefactId: "artefact_11800000-0000-8000-8000-000000000001", version: 1 },
				operation_id: explicitId,
			},
		});
		expect({ isError: output.isError, output: output.result.structuredContent }).toStrictEqual({
			isError: true,
			output: failure("limit_exceeded", "Artefact operation exceeds a limit.", false, explicitId),
		});
		expect(value.diagnostics).toStrictEqual([exhausted]);
	});

	it("cancels a reserved reconcile before commitment when only the nested signal aborts", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		cleanups.push(() => {
			release.resolve();
			return Promise.resolve();
		});
		const nested = new AbortController();
		const value = await fixture({
			nestedSignal: nested.signal,
			create: {
				drafts: {
					destinationIo: blockedDraftClose(() => {
						entered.resolve();
					}, release.promise),
				},
			},
		});
		await reserveCreate(value);
		const pending = value.dispatch({
			id: "cancel-reconcile",
			name: "nested_authoring",
			arguments: { input: { action: "reconcile", operation_id: explicitId } },
		});
		await entered.promise;
		nested.abort();
		release.resolve();
		const output = await pending;
		const operation = await value.host.active().connect("artefact-tool").operation(explicitId);
		expect({ isError: output.isError, status: operation.status, parentAborted: value.parentAborted }).toStrictEqual({
			isError: true,
			status: "pending",
			parentAborted: [false],
		});
		await expect(value.host.active().connect("artefact-tool").bindings()).resolves.toStrictEqual([]);
	});

	it("cancels the actual kernel-lock wait of a nested reconcile without cancelling the parent", async () => {
		const entered = Promise.withResolvers<void>();
		const waiting = reconcileWaitLocks(() => {
			entered.resolve();
		});
		const nested = new AbortController();
		const value = await fixture({
			nestedSignal: nested.signal,

			store: { locks: waiting.locks },
		});
		await reserveCreate(value);
		const root = value.host.roots.at(-1);
		assert.ok(root);
		const key = resolveToolOperationKey(value.scope(), { toolCallId: "reserved", operation_id: explicitId });
		const path = root.operationPaths(key).lock;
		const held = await root.locks.acquire(path);
		cleanups.push(() => held.close());
		waiting.arm(path);
		const pending = value.dispatch({
			id: "waiting-reconcile",
			name: "nested_authoring",
			arguments: { input: { action: "reconcile", operation_id: explicitId } },
		});
		await entered.promise;
		nested.abort();
		await held.close();
		const output = await pending;
		const operation = await value.host.active().connect("artefact-tool").operation(explicitId);
		expect({ isError: output.isError, status: operation.status, parentAborted: value.parentAborted }).toStrictEqual({
			isError: true,
			status: "pending",
			parentAborted: [false],
		});
	});

	it("returns the committed reconcile outcome after nested cancellation during owned native drainage", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		cleanups.push(() => {
			release.resolve();
			return Promise.resolve();
		});
		const nested = new AbortController();
		const value = await fixture({
			nestedSignal: nested.signal,

			store: {
				locks: committedCreateDrain(() => {
					entered.resolve();
				}, release.promise),
			},
		});
		await reserveCreate(value);
		const pending = value.dispatch({
			id: "committed-reconcile",
			name: "nested_authoring",
			arguments: { input: { action: "reconcile", operation_id: explicitId } },
		});
		await entered.promise;
		nested.abort();
		release.resolve();
		const output = await pending;
		const operation = await value.host.active().connect("artefact-tool").operation(explicitId);
		expect({ isError: output.isError, status: operation.status, parentAborted: value.parentAborted }).toStrictEqual({
			isError: false,
			status: "committed",
			parentAborted: [false],
		});
		expect(output.result.structuredContent).toStrictEqual(cancelledCommittedOutcome(operation));
	});

	it.each(["create", "attach-reference", "attach-copy", "reconcile"])(
		"retains revoked nested %s recording admission through an observed automatic pass",
		async (mode) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => {
				release.resolve();
				return Promise.resolve();
			});
			const nested = new AbortController();
			const value = await fixture({
				nestedSignal: nested.signal,

				store: { locks: committedCreateDrain(entered.resolve, release.promise) },
			});
			const input = await committedCallInput(value, mode);
			const pending = value.dispatch({
				id: "revoked-recording",
				name: "nested_authoring",
				arguments: { input },
			});
			await entered.promise;
			nested.abort();
			release.resolve();
			const output = await pending;
			const client = value.host.active().connect("artefact-tool");
			const operation = committedBindingOperation(await client.operation(explicitId));
			expect({
				isError: output.isError,
				parentAborted: value.parentAborted,
				output: output.result.structuredContent,
				entries: referenceEntries(value.host),
			}).toStrictEqual({
				isError: false,
				parentAborted: [false],
				output: cancelledDrainOutcome(operation, input.action),
				entries: [],
			});

			const pass = observeAutomaticPass(value.host);
			value.host.active().requestReconciliation();
			await vi.advanceTimersByTimeAsync(0);
			expect({
				retry: await pass,
				entries: referenceEntries(value.host),
				recovered: await client.operation(explicitId),
				registry: operation.receipt.registry,
			}).toStrictEqual({
				retry: false,
				entries: [],
				recovered: operation,
				registry: { status: "pending", recordId: operation.receipt.registry.recordId, reason: "unrecorded" },
			});

			const fresh = await value.dispatch({
				id: "fresh-recording",
				name: "artefact",
				arguments: { action: "reconcile", operation_id: explicitId },
			});
			const recorded = {
				...operation,
				receipt: {
					...operation.receipt,
					registry: {
						status: "recorded",
						recordId: operation.receipt.registry.recordId,
						persistence: "session-managed",
					},
				},
			};
			expect({
				isError: fresh.isError,
				output: fresh.result.structuredContent,
				operation: await client.operation(explicitId),
				entries: referenceEntries(value.host).length,
			}).toStrictEqual({
				isError: false,
				output: success("reconcile", recorded),
				operation: recorded,
				entries: 1,
			});
		},
	);

	it.each([
		{ action: "bindings", input: { action: "bindings" }, operationId: undefined },
		{ action: "operations", input: { action: "operations" }, operationId: undefined },
		{ action: "operation", input: { action: "operation", operation_id: explicitId }, operationId: explicitId },
	])(
		"cancels nested $action before releasing its real kernel lock without aborting the parent",
		async ({ input, operationId }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const entered = Promise.withResolvers<void>();
			const waiting = reconcileWaitLocks(entered.resolve);
			const nested = new AbortController();
			const value = await fixture({ nestedSignal: nested.signal, store: { locks: waiting.locks } });
			const client = value.host.active().connect("artefact-tool");
			await client.create(
				{ format: "html", title: "Inspection", description: "", feedback: "pi" },
				{ operationId: explicitId },
			);
			const seeded = await client.operation(explicitId);
			const root = value.host.roots.at(-1);
			assert.ok(root);
			const path = join(root.paths.locks, "operations.lock");
			const held = await root.locks.acquire(path);
			cleanups.push(() => held.close());
			waiting.arm(path);
			const pending = value.dispatch({ id: "cancel-inspection", name: "nested_authoring", arguments: { input } });
			try {
				await entered.promise;
				nested.abort();
				expect(waiting.cancelled()).toBe(true);
				const output = await pending;
				expect({
					isError: output.isError,
					output: output.result.structuredContent,
					parentAborted: value.parentAborted,
				}).toStrictEqual({
					isError: true,
					output: failure("cancelled", "Artefact operation was cancelled.", true, operationId),
					parentAborted: [false],
				});
				await expect(root.locks.probe(path)).resolves.toBe("held");
			} finally {
				await held.close();
				await pending;
			}
			await expect(client.operation(explicitId)).resolves.toStrictEqual(seeded);
		},
	);

	it.each(["bindings", "operations", "operation", "reconcile"])(
		"checks optional %s call options at native admission",
		async (action) => {
			const value = await fixture();
			const client = value.host.active().connect("artefact-tool");
			expect(() => inspectAuthoring(client, action, { signal: { aborted: false } })).toThrow(InputValidationError);
			expect(() => inspectAuthoring(client, action, { extra: true })).toThrow(InputValidationError);
		},
	);

	it.each(cancellableCallCases)(
		"rejects pre-aborted native $action options with the caller cause and a live client",
		async ({ action }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const value = await fixture();
			const seeded = await seedUnrecorded(value);
			const reason = new Error("Only this native call was cancelled");
			const results = await Promise.allSettled([
				Promise.try(() => inspectAuthoring(seeded.client, action, { signal: AbortSignal.abort(reason) })),
			]);
			expect(results).toStrictEqual([{ status: "rejected", reason: new AuthoringCallCancelledError(reason) }]);
			const [result] = results;
			assert.ok(result?.status === "rejected");
			assert.ok(result.reason instanceof AuthoringCallCancelledError);
			expect(result.reason.cause).toBe(reason);
			expect({
				revoked: seeded.client.signal.aborted,
				operation: await seeded.client.operation(explicitId),
				bindings: await seeded.client.bindings(),
				entries: referenceEntries(value.host),
			}).toStrictEqual({ revoked: false, operation: seeded.operation, bindings: seeded.bindings, entries: [] });
		},
	);

	it.each(namespaceReadCases)(
		"reports nested $action cancellation at service admission after namespace drainage",
		async ({ input, operationId }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const namespace = namespaceDrain();
			const nested = new AbortController();
			const state: { client?: Readonly<AuthoringClient> } = {};
			const value = await fixture({
				store: { locks: namespace.locks },
				nestedSignal: nested.signal,
				client: (client) => {
					state.client = client;
					return client;
				},
			});
			const seeded = await seedUnrecorded(value);
			namespace.arm();
			const pending = value.dispatch({ id: "namespace/opaque|118", name: "nested_authoring", arguments: { input } });
			await namespace.entered.promise;
			const reason = new Error("Only this draining namespace read was cancelled");
			nested.abort(reason);
			namespace.release.resolve();
			const output = await pending;
			assert.ok(state.client);
			expect(output).toStrictEqual(
				nestedFailureOutput(
					value,
					"namespace/opaque|118",
					failure("cancelled", "Artefact operation was cancelled.", true, operationId),
				),
			);
			expect({
				parentAborted: value.parentAborted,
				revoked: state.client.signal.aborted,
				operation: await state.client.operation(explicitId),
				bindings: await state.client.bindings(),
				entries: referenceEntries(value.host),
			}).toStrictEqual({
				parentAborted: [false],
				revoked: false,
				operation: seeded.operation,
				bindings: seeded.bindings,
				entries: [],
			});
			expect(value.diagnostics).toHaveLength(1);
			expect(value.diagnostics[0]).toBeInstanceOf(AuthoringCallCancelledError);
			expect(value.diagnostics[0]?.cause).toBe(reason);
		},
	);

	it.each(revokedNamespaceReadCases)(
		"keeps stale $mode precedence for nested $action at service admission after namespace drainage",
		async ({ input, operationId, mode, parentAborted }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const namespace = namespaceDrain();
			const nested = new AbortController();
			const state: { client?: Readonly<AuthoringClient> } = {};
			const value = await fixture({
				store: { locks: namespace.locks },
				nestedSignal: nested.signal,
				client: (client) => {
					state.client = client;
					return client;
				},
			});
			const seeded = await seedUnrecorded(value);
			namespace.arm();
			const pending = value.dispatch({ id: "stale-namespace", name: "nested_authoring", arguments: { input } });
			await namespace.entered.promise;
			assert.ok(state.client);
			await revokeServiceAdmission(mode, value.host, state.client);
			nested.abort(new Error("Caller cancellation must not replace stale admission"));
			namespace.release.resolve();
			const output = await pending;
			expect(output).toStrictEqual(
				nestedFailureOutput(
					value,
					"stale-namespace",
					failure("stale_runtime", "Authoring admission is unavailable.", true, operationId),
				),
			);
			expect({
				parentAborted: value.parentAborted,
				operation: await seeded.client.operation(explicitId),
				entries: referenceEntries(value.host),
				diagnostics: value.diagnostics,
			}).toStrictEqual({
				parentAborted: [parentAborted],
				operation: seeded.operation,
				entries: [],
				diagnostics: [new AuthoringAdmissionError("stale_runtime")],
			});
		},
	);

	it.each([
		{
			action: "bindings",
			input: { action: "bindings" },
			operationId: undefined,
			reason: new Error("This nested bindings projection was cancelled"),
		},
		{
			action: "reconcile",
			input: { action: "reconcile", operation_id: explicitId },
			operationId: explicitId,
			reason: new Error("This nested reconcile projection was cancelled"),
		},
		{
			action: "reconcile",
			input: { action: "reconcile", operation_id: explicitId },
			operationId: explicitId,
			reason: "Plain caller reason",
		},
	])(
		"reports nested $action cancellation at projection without revoking its client ($reason)",
		async ({ action, input, operationId, reason }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const projection = projectionBarrier();
			const nested = new AbortController();
			const state: { client?: Readonly<AuthoringClient> } = {};
			const value = await fixture({
				projector: projection.create,
				nestedSignal: nested.signal,
				client: (client) => {
					state.client = client;
					return client;
				},
			});
			const bindings = await seedProjectionCall(value, action);
			projection.arm();
			const pending = value.dispatch({ id: "projection/opaque|118", name: "nested_authoring", arguments: { input } });
			await projection.entered;
			nested.abort(reason);
			projection.release();
			const output = await pending;
			assert.ok(state.client);
			expect(output).toStrictEqual(
				nestedFailureOutput(
					value,
					"projection/opaque|118",
					failure("cancelled", "Artefact operation was cancelled.", true, operationId),
				),
			);
			expect({
				parentAborted: value.parentAborted,
				revoked: state.client.signal.aborted,
				bindings: await state.client.bindings(),
			}).toStrictEqual({ parentAborted: [false], revoked: false, bindings });
			expect(value.diagnostics).toHaveLength(1);
			const [diagnostic] = value.diagnostics;
			assert.ok(diagnostic instanceof AuthoringCallCancelledError);
			expect({ cause: diagnostic.cause, retainsIdentity: diagnostic.cause === reason }).toStrictEqual({
				cause: errorCause(reason),
				retainsIdentity: Error.isError(reason),
			});
		},
	);

	it.each([
		{
			branch: "current",
			change: () => {},
			outcome: failure("cancelled", "Artefact operation was cancelled.", true),
			diagnostic: (reason: Readonly<Error>) => new AuthoringCallCancelledError(reason),
			nextBindings: { status: "fulfilled", value: [] },
		},
		{
			branch: "replaced",
			change: (manager: Readonly<Pick<SessionManager, "branch">>, anchor: string) => {
				manager.branch(anchor);
			},
			outcome: failure("stale_runtime", "Authoring admission is unavailable.", true),
			diagnostic: () => new AuthoringAdmissionError("stale_runtime"),
			nextBindings: { status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") },
		},
	])(
		"checks the $branch branch before caller cancellation after native namespace drainage",
		async ({ change, outcome, diagnostic, nextBindings }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const projection = projectionBarrier();
			const namespace = namespaceCloseBarrier();
			cleanups.push(() => {
				namespace.release.resolve();
				return Promise.resolve();
			});
			const nested = new AbortController();
			const state: { client?: Readonly<AuthoringClient> } = {};
			const value = await fixture({
				projector: projection.create,
				store: { locks: namespace.locks },
				nestedSignal: nested.signal,
				client: (client) => {
					state.client = client;
					return client;
				},
			});
			const manager = value.host.runtime.session.sessionManager;
			const anchor = manager.appendCustomEntry("Before projection", {});
			manager.appendCustomEntry("Selected branch", {});
			projection.arm();
			namespace.arm();
			const pending = value.dispatch({
				id: "refresh-projection",
				name: "nested_authoring",
				arguments: { input: { action: "bindings" } },
			});
			await projection.entered;
			projection.release();
			await namespace.entered.promise;
			const reason = new Error("This projection refresh was cancelled");
			change(manager, anchor);
			nested.abort(reason);
			namespace.release.resolve();
			const output = await pending;
			const { client } = state;
			assert.ok(client);
			const expected = diagnostic(reason);
			expect(output).toStrictEqual(nestedFailureOutput(value, "refresh-projection", outcome));
			expect({
				parentAborted: value.parentAborted,
				revoked: client.signal.aborted,
				diagnostics: value.diagnostics,
			}).toStrictEqual({
				parentAborted: [false],
				revoked: false,
				diagnostics: [expected],
			});
			expect(value.diagnostics[0]?.cause).toBe(expected.cause);
			await expect(Promise.allSettled([Promise.try(() => client.bindings())])).resolves.toStrictEqual([nextBindings]);
		},
	);

	it.each(["client", "runtime"])(
		"preserves actual stale %s admission when the nested projection caller also aborts",
		async (mode) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const projection = projectionBarrier();
			const nested = new AbortController();
			const state: { client?: Readonly<AuthoringClient> } = {};
			const value = await fixture({
				projector: projection.create,
				nestedSignal: nested.signal,
				client: (client) => {
					state.client = client;
					return client;
				},
			});
			projection.arm();
			const pending = value.dispatch({
				id: "stale-projection",
				name: "nested_authoring",
				arguments: { input: { action: "bindings" } },
			});
			await projection.entered;
			assert.ok(state.client);
			await revokeProjectionAdmission(mode, value.host, state.client);
			nested.abort();
			projection.release();
			const output = await pending;
			expect(output).toStrictEqual(
				nestedFailureOutput(
					value,
					"stale-projection",
					failure("stale_runtime", "Authoring admission is unavailable.", true),
				),
			);
			expect(value.parentAborted).toStrictEqual([false]);
			expect(value.diagnostics).toHaveLength(1);
			expect(value.diagnostics[0]).toBeInstanceOf(AuthoringAdmissionError);
		},
	);

	it.each([
		{ action: "bindings", input: { action: "bindings" }, operationId: undefined },
		{ action: "reconcile", input: { action: "reconcile", operation_id: explicitId }, operationId: explicitId },
	])(
		"preserves a projector's actual I/O error for nested $action when the caller aborts before rejection",
		async ({ action, input, operationId }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const projection = projectionBarrier();
			const nested = new AbortController();
			const value = await fixture({ projector: projection.create, nestedSignal: nested.signal });
			await seedProjectionCall(value, action);
			const error = new StorageIoError("/projection", new Error("Native projection unavailable"));
			projection.arm(error);
			const pending = value.dispatch({ id: "failed-projection", name: "nested_authoring", arguments: { input } });
			await projection.entered;
			nested.abort();
			projection.release();
			const output = await pending;
			expect(output).toStrictEqual(
				nestedFailureOutput(
					value,
					"failed-projection",
					failure("io", "Artefact storage is unavailable.", true, operationId),
				),
			);
			expect(value.parentAborted).toStrictEqual([false]);
			expect(value.diagnostics).toHaveLength(1);
			expect(value.diagnostics[0]).toBe(error);
		},
	);

	it.each([
		{
			stage: "reservation",
			check: (error: unknown, reason: Readonly<Error>) => {
				assert.ok(error instanceof LockCancelledError);
				assert.ok(error.wasCancelledBy(reason));
			},
		},
		{
			stage: "commit",
			check: (error: unknown, reason: Readonly<Error>) => {
				assert.ok(error instanceof AuthoringCallCancelledError);
				assert.strictEqual(error.cause, reason);
			},
		},
	] as const)(
		"maps SQLite $stage cancellation without losing its error or scoped identity",
		async ({ stage, check }) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(() => {
				release.resolve();
				return Promise.resolve();
			});
			const nested = new AbortController();
			const original: unknown[] = [];
			const value = await fixture({
				nestedSignal: nested.signal,

				client: (client) => ({
					...client,
					create: async (input, options) => {
						try {
							return await client.create(input, options);
						} catch (error) {
							original.push(error);
							throw error;
						}
					},
				}),
			});
			const root = value.host.roots.at(-1);
			assert.ok(root);
			pauseCreate(root, stage, entered.resolve, release.promise);
			const pending = value.dispatch({
				id: "database-cancel/opaque|118",
				name: "nested_authoring",
				arguments: { input: createInput },
			});
			await entered.promise;
			const reason = new Error("Only this nested creation was cancelled");
			nested.abort(reason);
			release.resolve();
			const output = await pending;
			const [call] = value.calls;
			assert.ok(call);
			const { operationId } = resolveToolOperationKey(value.scope(), { toolCallId: call.id });
			const expected = failure("cancelled", "Artefact operation was cancelled.", true, operationId);
			expect(output).toStrictEqual({
				toolCallId: "database-cancel/opaque|118",
				toolName: "nested_authoring",
				isError: true,
				result: {
					content: [{ type: "text", text: JSON.stringify(expected, undefined, 2) }],
					structuredContent: expected,
					details: { schemaVersion: 1, tool: "artefact", toolCallId: call.id, scope: value.scope(), result: expected },
				},
			});
			const [error] = original;
			expect(value.parentAborted).toStrictEqual([false]);
			check(error, reason);
			expect(value.diagnostics).toHaveLength(1);
			expect(value.diagnostics[0]).toBe(error);
		},
	);
});
