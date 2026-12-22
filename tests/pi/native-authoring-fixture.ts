import assert from "node:assert/strict";

import type { AgentSession, AgentSessionEvent, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { JsonObject, ReadonlyDeep } from "type-fest";
import { vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot } from "../../src/api/types.ts";
import { dataFields } from "../../src/domain/input-errors.ts";
import type { AuthoringClient } from "../../src/pi/authoring-runtime.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import type { NativePiAuthoringOptions } from "../../src/pi/native-authoring.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { loadFixtureLibraries } from "../service/fixture-libraries.ts";
import { loadSdkPublicExport } from "./artefact-tool-fixture.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

type Stream = Awaited<ReturnType<AgentSession["agent"]["streamFunction"]>>;
type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];

export async function nativeHost(options: Parameters<typeof authoringRuntimeFixture>[0]) {
	const host = await authoringRuntimeFixture(options);
	fixtures.push(host);
	return host;
}

export async function fixture(
	options: Pick<
		NonNullable<Parameters<typeof authoringRuntimeFixture>[0]>,
		"create" | "mode" | "persistent" | "initialManager" | "storageRoot"
	> &
		Pick<
			NativePiAuthoringOptions,
			| "composition"
			| "backupUi"
			| "columns"
			| "presentAppDataGrant"
			| "presentAppDataRemoval"
			| "storeOptions"
			| "viewerCommentTiming"
		> & {
			readonly agentDirectory?: (directory: string) => string;
			readonly standalone?: boolean;
			readonly beforeCompact?: () => Promise<void>;
			readonly loadAuthoring?: () => boolean;
		} = {},
) {
	const {
		agentDirectory = (directory: string) => directory,
		standalone = false,
		columns = () => 80,
		backupUi = { hyperlinks: () => false, copyPath: () => assert.fail("Unexpected clipboard request") },
		beforeCompact,
		loadAuthoring = () => true,
		composition: { appDataBackup, appDataInspection, appDataRemoval, nativeReview, staticPreview, ...composition } = {},
		presentAppDataRemoval,
		presentAppDataGrant,
		storeOptions,
		viewerCommentTiming,
		...runtime
	} = options;
	const roots: StoreRoot[] = [];
	const state: { ui?: ExtensionUIContext } = {};
	const host = await nativeHost({
		mode: "json",
		...runtime,
		create: { loadLibraries: loadFixtureLibraries, ...runtime.create },
		composition,
		extensionTools: true,
		register: (pi, lifecycle, paths) => {
			if (!loadAuthoring()) {
				return { current: () => assert.fail("The authoring extension is disabled") };
			}

			pi.on("session_start", (_event, ctx) => {
				state.ui = ctx.ui;
			});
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
				columns,
				backupUi,
				...lifecycleOptions,
				composition: {
					...lifecycleOptions.composition,
					...(appDataBackup === undefined ? {} : { appDataBackup }),
					...(appDataInspection === undefined ? {} : { appDataInspection }),
					...(appDataRemoval === undefined ? {} : { appDataRemoval }),
					...(nativeReview === undefined ? {} : { nativeReview }),
					...(staticPreview === undefined ? {} : { staticPreview }),
				},
				...(presentAppDataRemoval === undefined ? {} : { presentAppDataRemoval }),
				...(presentAppDataGrant === undefined ? {} : { presentAppDataGrant }),
				...(viewerCommentTiming === undefined ? {} : { viewerCommentTiming }),
				...(standalone ? {} : { workspaceId: "embedded:workspace/../unchanged" }),
				...(runtime.storageRoot === undefined ? {} : { storageRoot: runtime.storageRoot }),
				getAgentDir: () => agentDirectory(paths.agentDir),
				openStore: async (path) => {
					const root = await StoreRoot.open(path, storeOptions);
					roots.push(root);
					return root;
				},
			});
		},
	});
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

export function fetchLoopback(value: string): Promise<Response> {
	const url = new URL(value);
	assert.equal(url.protocol, "http:");
	assert.equal(url.hostname, "127.0.0.1");
	return fetch(url, { redirect: "error" });
}

export function publishGalleryDispatch(client: AuthoringClient, binding: BindingSnapshot, versionDescription: string) {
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

export function observeConfiguration(session: Readonly<Pick<AgentSession, "subscribe">>) {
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

export function lastRoot(roots: readonly StoreRoot[]): StoreRoot {
	const root = roots.at(-1);
	assert.ok(root);
	return root;
}

export function hasStreamFactory(
	value: unknown,
): value is { readonly createAssistantMessageEventStream: () => Stream } {
	return (
		typeof value === "object" &&
		value !== null &&
		"createAssistantMessageEventStream" in value &&
		typeof value.createAssistantMessageEventStream === "function"
	);
}

const nativeCreateInput = { action: "create", format: "html", title: "Native tool", description: "Editable HTML" };

export async function invokeTool(
	session: Readonly<Pick<AgentSession, "prompt" | "subscribe">>,
	installStream: (stream: AgentSession["agent"]["streamFunction"]) => () => void,
	toolCallId: string,
	input: ReadonlyDeep<JsonObject> = nativeCreateInput,
	toolName = "artefact",
	start: () => Promise<void> = () => session.prompt("Exercise the native artefact tool"),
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
								name: toolName,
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
		await start();
		return outcomes;
	} finally {
		restoreStream();
		unsubscribe();
	}
}

export async function publishForInspection(
	host: Readonly<Pick<Fixture, "active">>,
	appData?: boolean,
	title = "Local tracker",
) {
	const client = host.active().connect("artefact-tool");
	const { binding: draft } = await client.create(
		{ format: "html", title, description: "Native application data inspection", feedback: "pi" },
		{ operationId: newOperationId() },
	);
	const publication = await client.publish(
		{
			bindingId: draft.id,
			expectedBindingGeneration: draft.generation,
			versionDescription: "First",
			...(appData === undefined ? {} : { appData }),
			source: {
				kind: "files",
				files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Local tracker</h1>" } }],
			},
		},
		{ operationId: newOperationId() },
	);
	return { client, draft, ...publication };
}

export async function observeTui(
	session: Readonly<Pick<AgentSession, "bindExtensions">>,
	ui: () => ExtensionUIContext,
	select?: ExtensionUIContext["select"],
) {
	const notifications: { readonly message: string; readonly type: string | undefined }[] = [];
	await session.bindExtensions({
		mode: "tui",
		uiContext: {
			...ui(),
			...(select === undefined ? {} : { select }),
			notify: (message, type) => {
				notifications.push({ message, type });
			},
		},
	});
	return notifications;
}

export async function closeNativePiFixtures(): Promise<void> {
	try {
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	} finally {
		vi.useRealTimers();
	}
}
