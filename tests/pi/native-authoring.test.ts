import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { constants } from "node:fs";
import { access, chmod, open, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";

import { InteractiveMode, SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, AgentSessionEvent, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import pMap from "p-map";
import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { JsonObject, ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, expectTypeOf, it, onTestFinished, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationId, VersionRef } from "../../src/api/types.ts";
import { appDataBackupName } from "../../src/domain/app-data-backup.ts";
import { parseAppDataMutation } from "../../src/domain/app-data.ts";
import type { AppDataReceipt, AppDataRemovalReceipt } from "../../src/domain/app-data.ts";
import { dataFields } from "../../src/domain/input-errors.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { createStandaloneArtefacts } from "../../src/extension.ts";
import { PiActiveBranchBindingProjection } from "../../src/pi/active-branch-binding-projection.ts";
import { galleryCommand } from "../../src/pi/artefact-gallery-command.ts";
import type {
	AppDataRemovalPresentation,
	AuthoringClient,
	GalleryLaunchResult,
} from "../../src/pi/authoring-runtime.ts";
import { handoffDesktopUrl } from "../../src/pi/desktop-url-handoff.ts";
import type { DesktopHandoffDependencies } from "../../src/pi/desktop-url-handoff.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import type { NativePiAuthoringOptions } from "../../src/pi/native-authoring.ts";
import { PiRegistryAttemptError } from "../../src/pi/registry-append.ts";
import { PUBLICATION_REFERENCE_TYPE } from "../../src/pi/registry-reference.ts";
import { nodePiSavedPointIo } from "../../src/pi/saved-point-io.ts";
import { resolveToolOperationKey } from "../../src/pi/tool-operation-identity.ts";
import type { AppDataGrantApprovalPresenter } from "../../src/server/app-data-grant-approval.ts";
import { InertPreviewError } from "../../src/server/inert-preview.ts";
import { startNodeGallery, startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { presentRemovalApproval } from "../../src/server/removal-approval.ts";
import { AppDataAuthorityError } from "../../src/service/app-data-service.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { nodeAppDataBackupRename } from "../../src/storage/app-data-backup-rename.ts";
import type { AppDataBackupRename } from "../../src/storage/app-data-backup-rename.ts";
import { AppDataStore } from "../../src/storage/app-data-store.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { errorCause, LockCancelledError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider, LockScope, LockState } from "../../src/storage/kernel-lock.ts";
import { nodeManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import { Publications } from "../../src/storage/publications.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { appDataEvidence } from "../storage/app-data-evidence.ts";
import { reviewRecords } from "../storage/review-queries.ts";
import { loadSdkPublicExport } from "./artefact-tool-fixture.ts";
import { pauseVersionPage } from "./authoring-read-failure-fixture.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";
import { captureTerminal } from "./interactive-terminal-fixture.ts";

type Stream = Awaited<ReturnType<AgentSession["agent"]["streamFunction"]>>;
type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];

async function fixture(
	options: Pick<
		NonNullable<Parameters<typeof authoringRuntimeFixture>[0]>,
		"create" | "mode" | "persistent" | "initialManager" | "storageRoot"
	> &
		Pick<
			NativePiAuthoringOptions,
			"composition" | "presentAppDataGrant" | "presentAppDataRemoval" | "storeOptions" | "viewerCommentTiming"
		> & {
			readonly agentDirectory?: (directory: string) => string;
			readonly standalone?: boolean;
			readonly beforeCompact?: () => Promise<void>;
		} = {},
) {
	const {
		agentDirectory = (directory: string) => directory,
		standalone = false,
		beforeCompact,
		composition: { appDataBackup, appDataInspection, appDataRemoval, nativeReview, staticPreview, ...composition } = {},
		presentAppDataRemoval,
		presentAppDataGrant,
		storeOptions,
		viewerCommentTiming,
		...runtime
	} = options;
	const roots: StoreRoot[] = [];
	const state: { ui?: ExtensionUIContext } = {};
	const host = await authoringRuntimeFixture({
		mode: "json",
		...runtime,
		composition,
		extensionTools: true,
		register: (pi, lifecycle, paths) => {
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
	fixtures.push(host);
	return {
		host,
		roots,
		...observeConfiguration(host.runtime.session),
		readAgentData: (id: string, binding: BindingSnapshot, key = "private-key") => {
			const { session } = host.runtime;
			return invokeTool(
				session,
				(stream) => {
					const previous = session.agent.streamFunction;
					session.agent.streamFunction = stream;
					return () => {
						session.agent.streamFunction = previous;
					};
				},
				id,
				{ action: "get", key, selection: grantSelection(binding) },
				"artefact_data",
			);
		},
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
	const value = await fixture({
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

interface ViewerStartActions {
	readonly advanceLeaf: () => void;
	readonly rebindUi: () => void;
	readonly advanceBinding: () => Promise<void>;
	readonly start: () => Promise<Response>;
	readonly startWhileBindingAdvances: () => Promise<Response>;
	readonly startReplacementAfterBindingAdvance: () => Promise<Response>;
	readonly continueAfterBindingAdvance: () => Promise<Response>;
}

interface ViewerConfirmationActions {
	readonly advanceBinding: () => Promise<void>;
	readonly reply: unknown;
	readonly terminal: ReturnType<typeof captureTerminal>;
	readonly promptClosed: Promise<void>;
	readonly pair: () => Promise<Response>;
}

async function confirmViewerAfterBindingAdvance({
	advanceBinding,
	reply,
	terminal,
	promptClosed,
	pair,
}: ReadonlyDeep<ViewerConfirmationActions>) {
	assert.ok(typeof reply === "object" && reply !== null && "code" in reply && typeof reply.code === "string");
	await advanceBinding();
	const fullCode = terminal.frame((frame) => frame.includes("8 of 8 characters entered"));
	for (const key of reply.code) {
		terminal.input(key);
	}
	await fullCode;
	const success = terminal.frame((frame) => frame.includes("Browser paired."));
	terminal.input("\r");
	const completion = await Promise.race([promptClosed.then(() => "closed"), success.then(() => "paired")]);
	const response = await pair();
	const result: unknown = await response.json();
	return { completion, status: response.status, result };
}

function pauseViewerSavedPoint() {
	const closing = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let pauseNext = false;
	const pointIo: typeof nodePiSavedPointIo = {
		...nodePiSavedPointIo,
		open: async (path) => {
			const descriptor = await nodePiSavedPointIo.open(path);
			if (!pauseNext) {
				return descriptor;
			}
			pauseNext = false;
			return {
				...descriptor,
				close: async () => {
					await descriptor.close();
					closing.resolve();
					await resume.promise;
				},
			};
		},
	};
	return {
		pointIo,
		startWhileBindingAdvances: async (start: () => Promise<Response>, advance: () => Promise<void>) => {
			pauseNext = true;
			const starting = start();
			try {
				await Promise.race([closing.promise, starting.then(() => assert.fail("Start did not check the Pi point"))]);
				await advance();
			} finally {
				resume.resolve();
				await starting;
			}
			return starting;
		},
	};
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
	const { host, ui, unsubscribe } = await fixture({
		create: { catalogueTextReadIo: { openRead: payload.openRead } },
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
		replaceTui: (select?: ExtensionUIContext["select"]) => {
			session.extensionRunner.setUIContext({ ...origin, ...(select === undefined ? {} : { select }) }, "tui");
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
	toolName = "artefact",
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

function inspectionCommand(binding: BindingSnapshot) {
	const ref = binding.selectedVersion;
	assert.ok(ref);
	return `/artefacts data ${JSON.stringify({ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref })}`;
}

function backupContentDigest(text: string) {
	const payload = text.slice(0, text.lastIndexOf("\n") + 1);
	return createHash("sha256").update(payload).digest("hex");
}

function backupCommand(binding: BindingSnapshot, operationId?: OperationId) {
	const ref = binding.selectedVersion;
	assert.ok(ref);
	return `/artefacts data-backup ${JSON.stringify({ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref, operationId })}`;
}

function removalCommand(binding: BindingSnapshot, operationId?: string) {
	const ref = binding.selectedVersion;
	assert.ok(ref);
	return `/artefacts data-remove ${JSON.stringify({ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref, operationId })}`;
}

function grantSelection(binding: BindingSnapshot) {
	const ref = binding.selectedVersion;
	assert.ok(ref);
	return { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: { ...ref } };
}

function grantCommand(binding: BindingSnapshot): string {
	return `/artefacts data-grant ${JSON.stringify(grantSelection(binding))}`;
}

const dataDenied = [
	{
		isError: true,
		structuredContent: {
			schemaVersion: 1,
			ok: false,
			error: {
				code: "not_authorised",
				message: "Application data is not authorised for the exact version and binding.",
				retryable: false,
			},
		},
	},
];

const dataIo = [
	{
		isError: true,
		structuredContent: {
			schemaVersion: 1,
			ok: false,
			error: { code: "io", message: "Application data could not be read.", retryable: true },
		},
	},
];

function dataReadResult({ incarnation, key, revision }: AppDataReceipt) {
	return [
		{
			isError: false,
			structuredContent: {
				schemaVersion: 1,
				ok: true,
				action: "get",
				value: { incarnation, document: { key, revision, value: "private-value" } },
			},
		},
	];
}

const admitGrantForm = (request: Readonly<Parameters<AppDataGrantApprovalPresenter>[0]>) =>
	request.admitForm(() => {}, request.signal);

const approveGrant: AppDataGrantApprovalPresenter = async (request) => {
	await admitGrantForm(request);
	return "approved";
};

function whenGrantSignalAborts(signal: Readonly<AbortSignal>): Promise<undefined> {
	if (signal.aborted) {
		return Promise.resolve(void 0);
	}
	const dismissed = Promise.withResolvers<undefined>();
	signal.addEventListener(
		"abort",
		() => {
			dismissed.resolve(void 0);
		},
		{ once: true },
	);
	return dismissed.promise;
}

const waitForGrantDismissal: ExtensionUIContext["select"] = (_title, choices, options) => {
	expect({ choices, kind: options?.blockedKind }).toStrictEqual({ choices: ["Cancel grant"], kind: "permission" });
	const signal = options?.signal;
	assert.ok(signal);
	return whenGrantSignalAborts(signal);
};

function dataToolTranscript(entries: ReadonlyDeep<ReturnType<SessionManager["getEntries"]>>, toolCallId: string) {
	return entries.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId
			? [entry.message.content]
			: [],
	);
}

function pauseGrantRead(stage: "data release" | "final authority release") {
	const native = new KernelLocks();
	const reading = new AsyncLocalStorage<boolean>();
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<Error | undefined>();
	let reached = false;
	let sawData = false;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			if (reading.getStore() !== true || reached) {
				return lock;
			}
			const isData = basename(path).startsWith("app-data-");
			if (isData) {
				sawData = true;
			}
			if (!(stage === "data release" ? isData : sawData && basename(path) === "operations.lock")) {
				return lock;
			}
			reached = true;
			return {
				...(lock.ownedFileIdentity === undefined ? {} : { ownedFileIdentity: lock.ownedFileIdentity }),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					paused.resolve();
					const failure = await resume.promise;
					if (failure !== undefined) {
						throw failure;
					}
				},
			};
		},
	};
	return {
		locks,
		paused: paused.promise,
		resume: resume.resolve,
		invoke: <Value>(use: () => Value) => reading.run(true, use),
	};
}

async function disableGrantHead(storageRoot: string, binding: BindingSnapshot): Promise<void> {
	const { ref } = grantSelection(binding);
	const other = await fixture({ storageRoot });
	try {
		const writer = other.host.active().connect("artefact-tool");
		const { binding: reference } = await writer.attach(
			{ mode: "reference", ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const next = await writer.publish(
			{
				bindingId: reference.id,
				expectedBindingGeneration: reference.generation,
				base_version: ref.version,
				appData: false,
				versionDescription: "Disable application data",
				source: {
					kind: "files",
					files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Disabled</h1>" } }],
				},
			},
			{ operationId: newOperationId() },
		);
		expect(next.version.appData).toBe(false);
	} finally {
		other.unsubscribe();
	}
}

function removalReceiptNotice(message: string, receipt: AppDataRemovalReceipt) {
	const { operationId, documentCount, incarnation, revision } = receipt;
	return {
		message: `${message}\nOperation: ${operationId}\nDocuments: ${documentCount}\nIncarnation: ${incarnation}\nRevision: ${revision}`,
		type: "info",
	};
}

async function publishForInspection(host: Readonly<Pick<Fixture, "active">>, appData?: boolean) {
	const client = host.active().connect("artefact-tool");
	const { binding: draft } = await client.create(
		{ format: "html", title: "Local tracker", description: "Native application data inspection", feedback: "pi" },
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

function seedInspectionData(root: StoreRoot, binding: BindingSnapshot) {
	return new AppDataStore(root).mutate(
		binding.artefactId,
		"offline-fixture",
		parseAppDataMutation("create", { key: "private-key", value: "private-value", operationId: newOperationId() }),
		() => {},
	);
}

const inspectionDataStates = [
	{ data: "present", prepare: seedInspectionData },
	{
		data: "corrupt",
		prepare: async (root: StoreRoot, binding: BindingSnapshot) => {
			await seedInspectionData(root, binding);
			appDataEvidence(root, binding.artefactId).damage();
		},
	},
];

function controlledReferenceLocks() {
	const native = new KernelLocks();
	let failNext = false;
	const locks: KernelLockProvider = {
		acquire: (path, options) => {
			if (failNext && path.endsWith("/references.lock")) {
				failNext = false;
				return Promise.reject(new Error(path));
			}
			return native.acquire(path, options);
		},
		probeExisting: native.probeExisting.bind(native),
		probe: (path) => native.probe(path),
	};
	return {
		locks,
		failNextAcquisition: () => {
			failNext = true;
		},
	};
}

function viewerCleanupFailures() {
	const { locks, failNextAcquisition } = controlledReferenceLocks();
	const start: typeof startNodeInertPreview = async (ref, reader, previous) => {
		const viewer = await startNodeInertPreview(ref, reader, previous);
		let failed = false;
		return {
			...viewer,
			close: async () => {
				if (!failed) {
					failed = true;
					throw new InertPreviewError("Listener close failed");
				}
				await viewer.close();
				failNextAcquisition();
			},
		};
	};
	return { storeOptions: { locks }, composition: { staticPreview: { start } } };
}

function viewerPicker(onConfirm: () => string) {
	const prompts: { readonly title: string; readonly options: readonly string[] }[] = [];
	const select: ExtensionUIContext["select"] = (title, options) => {
		prompts.push({ title, options });
		return Promise.resolve(options[0] === "Keep open" ? onConfirm() : options[0]);
	};
	return { prompts, select };
}

function viewerConfirmation(label: string) {
	return {
		title: `Close this viewer?\n${label}\nAll tabs using this URL will lose access. Save or copy any unfinished comments first.`,
		options: ["Keep open", "Close viewer"],
	};
}

async function observeTui(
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

function controlStandaloneRemovalFence(pause?: "before commit" | "after commit") {
	const native = new KernelLocks();
	const entered = Promise.withResolvers<Readonly<AbortSignal>>();
	const resume = Promise.withResolvers<void>();
	const hold = async (signal: Readonly<AbortSignal> | undefined) => {
		assert.ok(signal);
		entered.resolve(signal);
		await resume.promise;
	};
	let releaseFailure: Error | undefined = void 0;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			if (options?.waitMs !== 0) {
				return lock;
			}
			const failure = releaseFailure;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						if (pause === "before commit") {
							await hold(scope.signal);
						}
						return use(scope);
					}, signal),
				close: async () => {
					if (pause === "after commit") {
						await hold(options.signal);
					}
					await lock.close();
					if (failure !== undefined) {
						throw failure;
					}
				},
			};
		},
	};
	return {
		locks,
		entered: entered.promise,
		resume: resume.resolve,
		failRelease: (failure: Readonly<Error>) => {
			releaseFailure = errorCause(failure);
		},
	};
}

async function approveStandaloneRemoval(target: string, form: string): Promise<void> {
	const decisionPath = /<form method="post" action="(?<path>\/decision\/[^"]+)"/u.exec(form)?.groups?.["path"];
	assert.ok(decisionPath !== undefined);
	const { origin } = new URL(target);
	const url = new URL(decisionPath, origin);
	assert.equal(url.origin, origin);
	const reply = await fetch(url, {
		method: "POST",
		redirect: "error",
		headers: { origin, "content-type": "application/x-www-form-urlencoded" },
		body: "decision=remove",
	});
	assert.equal(reply.status, 200);
	await reply.text();
}

interface StandaloneRemovalReview {
	readonly cancel: () => void;
	readonly approve: () => Promise<void>;
	readonly cancelAtFence: () => Promise<void>;
	readonly replay: () => Promise<void>;
	readonly failRelease: () => void;
}

type RemovalSelector = Readonly<Pick<PromiseWithResolvers<string | undefined>, "resolve" | "reject">>;

function dismissRemovalSelector(selector: RemovalSelector): void {
	selector.resolve(void 0);
}

const standaloneRemovalReviewOutcomes = [
	{
		name: "Pi cancellation while waiting for browser approval",
		pause: undefined,
		dismissSelector: dismissRemovalSelector,
		decide: ({ cancel }: StandaloneRemovalReview) => {
			cancel();
		},
		expected: { stateUnchanged: true, active: true, diagnostics: [], notifications: [] },
	},
	{
		name: "Pi cancellation after browser approval, before commit",
		pause: "before commit",
		dismissSelector: dismissRemovalSelector,
		decide: async ({ approve, cancelAtFence }: StandaloneRemovalReview) => {
			await approve();
			await cancelAtFence();
		},
		expected: { stateUnchanged: true, active: true, diagnostics: [], notifications: [] },
	},
	{
		name: "Pi cancellation before commit with independent release failure",
		pause: "before commit",
		dismissSelector: dismissRemovalSelector,
		decide: async ({ approve, cancelAtFence, failRelease }: StandaloneRemovalReview) => {
			failRelease();
			await approve();
			await cancelAtFence();
		},
		expected: {
			stateUnchanged: true,
			active: true,
			diagnostics: ["Application data removal reported an internal diagnostic."],
			notifications: [],
		},
	},
	{
		name: "Pi cancellation after commit",
		pause: "after commit",
		dismissSelector: dismissRemovalSelector,
		decide: async ({ approve, cancelAtFence, replay }: StandaloneRemovalReview) => {
			await approve();
			await cancelAtFence();
			await replay();
		},
		expected: {
			stateUnchanged: false,
			active: false,
			diagnostics: [],
			notifications: [
				{ message: "Application data removed.", type: "info" },
				{ message: "Application data removal already committed for this operation.", type: "info" },
			],
		},
	},
	{
		name: "commit with independent release failure",
		pause: undefined,
		dismissSelector: dismissRemovalSelector,
		decide: ({ approve, failRelease }: StandaloneRemovalReview) => {
			failRelease();
			return approve();
		},
		expected: {
			stateUnchanged: false,
			active: false,
			diagnostics: ["Application data removal reported an internal diagnostic."],
			notifications: [{ message: "Application data removed.", type: "info" }],
		},
	},
	...[
		{
			name: "commit with exact selector dismissal abort",
			rejectOnDismissal: (reason: unknown) => reason,
			diagnostics: [],
		},
		{
			name: "commit with independent selector dismissal failure",
			rejectOnDismissal: () => new Error("Private selector dismissal failure: private-value"),
			diagnostics: ["Application data removal reported an internal diagnostic."],
		},
	].map(({ name, rejectOnDismissal, diagnostics }) => ({
		name,
		pause: undefined,
		dismissSelector: (selector: RemovalSelector, signal: Readonly<AbortSignal>) => {
			selector.reject(rejectOnDismissal(signal.reason));
		},
		decide: async ({ approve, replay }: StandaloneRemovalReview) => {
			await approve();
			await replay();
		},
		expected: {
			stateUnchanged: false,
			active: false,
			diagnostics,
			notifications: [
				{ message: "Application data removed.", type: "info" },
				{ message: "Application data removal already committed for this operation.", type: "info" },
			],
		},
	})),
] as const;

function pauseAppDataFence(phase: "read" | "release") {
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const native = new KernelLocks();
	let holdPath = "";
	const wait = async (path: string) => {
		if (path === holdPath) {
			paused.resolve();
			await resume.promise;
		}
	};
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						try {
							return await use(scope);
						} finally {
							if (phase === "read") {
								await wait(path);
							}
						}
					}, signal),
				close: async () => {
					await lock.close();
					if (phase === "release") {
						await wait(path);
					}
				},
			};
		},
	};
	return {
		locks,
		pause: (path: string) => {
			holdPath = path;
		},
		paused: paused.promise,
		resume: resume.resolve,
	};
}

function pauseBackupStage() {
	const staged = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			if (!basename(path).startsWith(".atomic-") || (flags & constants.O_CREAT) !== 0) {
				return handle;
			}
			return {
				...handle,
				close: async () => {
					await handle.close();
					staged.resolve();
					await resume.promise;
				},
			};
		},
	};
	return { io, staged: staged.promise, resume: resume.resolve };
}

function mismatchedBackupStageRead(field: "dev" | "ino") {
	let reads = 0;
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			if (!basename(path).startsWith(".atomic-") || (flags & constants.O_CREAT) !== 0) {
				return handle;
			}
			return {
				...handle,
				statBigInt: async () => {
					const info = await handle.statBigInt();
					return Object.assign(info, { [field]: info[field] + info.nlink });
				},
				read: (...args) => {
					reads += 1;
					return handle.read(...args);
				},
			};
		},
	};
	return { io, reads: () => reads };
}

function observeAuthorityQueries(
	root: StoreRoot,
	hooks: {
		readonly projection?: (scope: LockScope, kinds: readonly string[]) => Promise<void> | void;
		readonly selected?: () => Promise<void> | void;
		readonly advances?: (scope: LockScope) => Promise<void> | void;
	},
) {
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const database = publications(scope);
		const projection = database.readBatch.bind(database);
		const selected = database.publishedReference.bind(database);
		const advances = database.committedPredecessors.bind(database);
		database.readBatch = async (...args) => {
			const result = await projection(...args);
			await hooks.projection?.(
				scope,
				result.map((record) => record.kind),
			);
			return result;
		};
		database.publishedReference = async (...args) => {
			const result = await selected(...args);
			await hooks.selected?.();
			return result;
		};
		database.committedPredecessors = async (...args) => {
			const result = await advances(...args);
			await hooks.advances?.(scope);
			return result;
		};
		return database;
	});
	onTestFinished(() => {
		spy.mockRestore();
	});
}

function pauseSelectionProof(root: StoreRoot, proof: "projection" | "pre-read scan") {
	const checking = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let scan = false;
	const proofs: string[] = [];
	observeAuthorityQueries(root, {
		advances: () => {
			scan = true;
		},
		selected: async () => {
			const phase = scan ? "pre-read scan" : "projection";
			proofs.push(phase);
			if (phase === proof) {
				checking.resolve();
				await resume.promise;
			}
		},
	});
	return { checking: checking.promise, proofs, resume: resume.resolve };
}

function pauseBindingDirectoryAdmission() {
	const inspection = new AsyncLocalStorage<boolean>();
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const reads: string[] = [];
	let drained = false;
	const artefactDirectoryIo = {
		...nodeManagedDirectoryIo,
		lstat: async (path: string) => {
			if (inspection.getStore() !== true) {
				return nodeManagedDirectoryIo.lstat(path);
			}
			reads.push(path);
			const first = reads.length === 1;
			const result = await nodeManagedDirectoryIo.lstat(path);
			if (first) {
				paused.resolve();
				await resume.promise;
				drained = true;
			}
			return result;
		},
	};
	return { inspection, paused, resume, reads, drained: () => drained, artefactDirectoryIo };
}

function pauseBindingRead(root: StoreRoot, kind: "projection" | "advances") {
	const inspection = new AsyncLocalStorage<boolean>();
	const reading = Promise.withResolvers<void>();
	const resumeRead = Promise.withResolvers<void>();
	const closing = Promise.withResolvers<void>();
	const resumeClose = Promise.withResolvers<void>();
	type Query = "selected" | "advances" | readonly string[];
	const reads: Query[] = [];
	const drained: Query[] = [];
	const pause = async (scope: LockScope, query: Query) => {
		if (inspection.getStore() !== true) {
			return;
		}
		reads.push(query);
		reading.resolve();
		await resumeRead.promise;
		void root.track(scope, async () => {
			closing.resolve();
			await resumeClose.promise;
			drained.push(query);
		});
	};
	if (kind === "projection") {
		const record = (query: "selected" | "advances") => () => {
			if (inspection.getStore() === true) {
				reads.push(query);
			}
		};
		observeAuthorityQueries(root, {
			projection: pause,
			selected: record("selected"),
			advances: record("advances"),
		});
	} else {
		observeAuthorityQueries(root, { advances: (scope) => pause(scope, "advances") });
	}
	return { inspection, reading, resumeRead, closing, resumeClose, reads, drained };
}

function pauseFailingAuthorityScan() {
	const reading = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<Error>();
	let phase: "idle" | "app-data" | "final-scan" = "idle";
	const native = new KernelLocks();
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			if (phase !== "app-data" || !basename(path).startsWith("app-data-")) {
				return lock;
			}
			return {
				run: lock.run.bind(lock),
				...(lock.ownedFileIdentity === undefined ? {} : { ownedFileIdentity: lock.ownedFileIdentity.bind(lock) }),
				close: async () => {
					await lock.close();
					phase = "final-scan";
				},
			};
		},
	};
	return {
		locks,
		watchInspection: (root: StoreRoot) => {
			phase = "app-data";
			observeAuthorityQueries(root, {
				advances: async () => {
					if (phase === "final-scan") {
						phase = "idle";
						reading.resolve();
						throw await resume.promise;
					}
				},
			});
		},
		reading: reading.promise,
		fail: resume.resolve,
	};
}

function bindingProjector(root: StoreRoot): PiActiveBranchBindingProjection {
	const publications = new Publications(root, {
		eligible: () => false,
		validate: (): undefined => {},
		consume: () => {},
	});
	return new PiActiveBranchBindingProjection(root, new BindingOperationReads(root, publications));
}

function pauseInspectionProjection() {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<Error | undefined>();
	const revoked = Promise.withResolvers<void>();
	const createProjector = (root: StoreRoot) => {
		const projector = bindingProjector(root);
		const pause: typeof projector.project = async (branch, scope, selection) => {
			const projection = await projector.project(branch, scope, selection);
			if (selection !== undefined) {
				selection.signal.addEventListener(
					"abort",
					() => {
						revoked.resolve();
					},
					{ once: true },
				);
				entered.resolve();
				const failure = await resume.promise;
				if (failure !== undefined) {
					throw failure;
				}
			}
			return projection;
		};
		return { project: pause };
	};
	return { createProjector, entered: entered.promise, revoked: revoked.promise, resume: resume.resolve };
}

async function closeNativePiFixtures(): Promise<void> {
	try {
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	} finally {
		vi.useRealTimers();
	}
}

const keepGrantState = () => Promise.resolve();
const normalGrantDismissal = () => waitForGrantDismissal;

describe("native Pi agent application data grant", () => {
	afterEach(closeNativePiFixtures);

	it("requires the enabled originating binding and keeps the grant in memory across ordinary Pi turns only", async () => {
		const reviews: Parameters<AppDataGrantApprovalPresenter>[0]["display"][] = [];
		const { host, roots, ui, readAgentData } = await fixture({
			presentAppDataGrant: async (request) => {
				await request.admitForm(() => {
					reviews.push(request.display);
				}, request.signal);
				return "approved";
			},
		});
		const { session } = host.runtime;
		const notices = await observeTui(session, ui, waitForGrantDismissal);
		const off = await publishForInspection(host);
		await session.prompt(grantCommand(off.binding));
		const { binding, client, version } = await publishForInspection(host, true);
		const receipt = await seedInspectionData(lastRoot(roots), binding);
		const { binding: reference } = await client.attach(
			{ mode: "reference", ref: version.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		await session.prompt(grantCommand(reference));
		const noGrant = await readAgentData("without-grant", binding);
		const anchor = session.sessionManager.getLeafId();
		assert.ok(typeof anchor === "string");
		const priorBranch = structuredClone(session.sessionManager.getBranch());
		await session.prompt(grantCommand(binding));
		expect(session.sessionManager.getBranch()).toStrictEqual(priorBranch);
		const activeReads = {
			first: await readAgentData("first-granted-read", binding),
			otherBinding: await readAgentData("another-binding", reference),
			second: await readAgentData("second-granted-read", binding),
			missingKey: await readAgentData("missing-key", binding, "missing"),
		};
		await session.navigateTree(anchor);
		const afterNavigation = await readAgentData("after-navigation", binding);
		await session.prompt(grantCommand(binding));
		await session.reload();
		const afterReload = await readAgentData("after-reload", binding);
		await observeTui(session, ui, waitForGrantDismissal);
		await session.prompt(grantCommand(binding));
		const afterRegrant = await readAgentData("after-regrant", binding);
		const selection = grantSelection(binding);
		expect({ noGrant, activeReads, afterNavigation, afterReload, afterRegrant }).toStrictEqual({
			noGrant: dataDenied,
			activeReads: {
				first: dataReadResult(receipt),
				otherBinding: dataDenied,
				second: dataReadResult(receipt),
				missingKey: [
					{
						isError: false,
						structuredContent: {
							schemaVersion: 1,
							ok: true,
							action: "get",
							value: { incarnation: receipt.incarnation },
						},
					},
				],
			},
			afterNavigation: dataDenied,
			afterReload: dataDenied,
			afterRegrant: dataReadResult(receipt),
		});
		expect({ reviews, notices }).toStrictEqual({
			reviews: [{ selection }, { selection }, { selection }],
			notices: [
				{ message: "Application data is not authorised for the exact version and binding", type: "error" },
				{ message: "Application data is not authorised for the exact version and binding", type: "error" },
				{ message: "Agent read access to application data granted for this version and binding.", type: "info" },
				{ message: "Agent read access to application data granted for this version and binding.", type: "info" },
			],
		});
	});

	it("replaces the previous agent grant and does not follow a binding to a new generation", async () => {
		const { host, roots, ui, readAgentData } = await fixture({ presentAppDataGrant: approveGrant });
		const { session } = host.runtime;
		await observeTui(session, ui, waitForGrantDismissal);
		const { binding: first } = await publishForInspection(host, true);
		const { binding: second, client, version } = await publishForInspection(host, true);
		const root = lastRoot(roots);
		const firstReceipt = await seedInspectionData(root, first);
		const secondReceipt = await seedInspectionData(root, second);
		await session.prompt(grantCommand(first));
		const firstRead = await readAgentData("first-grant", first);
		await session.prompt(grantCommand(second));
		const replacedRead = await readAgentData("replaced-grant", first);
		const secondRead = await readAgentData("second-grant", second);
		const { binding: checkedOut } = await client.checkout(
			{ bindingId: second.id, expectedBindingGeneration: second.generation, ref: version.ref },
			{ operationId: newOperationId() },
		);
		const staleGeneration = await readAgentData("stale-generation", second);
		const ungrantedGeneration = await readAgentData("ungranted-generation", checkedOut);
		await session.prompt(grantCommand(checkedOut));
		const newGeneration = await readAgentData("granted-generation", checkedOut);
		expect({ firstRead, replacedRead, secondRead, staleGeneration, ungrantedGeneration, newGeneration }).toStrictEqual({
			firstRead: dataReadResult(firstReceipt),
			replacedRead: dataDenied,
			secondRead: dataReadResult(secondReceipt),
			staleGeneration: dataDenied,
			ungrantedGeneration: dataDenied,
			newGeneration: dataReadResult(secondReceipt),
		});
	});

	const grantFailureNotice = [
		{ message: "Application data is not authorised for the exact version and binding", type: "error" },
	];

	it.each([
		{
			scenario: "no admitted form",
			admit: keepGrantState,
			selector: normalGrantDismissal,
			during: keepGrantState,
			expected: grantFailureNotice,
		},
		{
			scenario: "terminal Cancel",
			admit: admitGrantForm,
			selector:
				(cancel: Promise<undefined>): ExtensionUIContext["select"] =>
				() =>
					cancel,
			during: async ({ signal, cancel }: { readonly signal: Readonly<AbortSignal>; readonly cancel: () => void }) => {
				const aborted = whenGrantSignalAborts(signal);
				cancel();
				await aborted;
			},
			expected: [],
		},
		{
			scenario: "head advanced during browser drain",
			admit: admitGrantForm,
			selector: normalGrantDismissal,
			during: ({ storageRoot, binding }: { readonly storageRoot: string; readonly binding: BindingSnapshot }) =>
				disableGrantHead(storageRoot, binding),
			expected: grantFailureNotice,
		},
	])(
		"does not disclose data when a grant review loses authority: $scenario",
		async ({ admit, selector, during, expected }) => {
			const reviewing = Promise.withResolvers<Readonly<AbortSignal>>();
			const release = Promise.withResolvers<void>();
			const cancel = Promise.withResolvers<undefined>();
			const { host, roots, ui, readAgentData } = await fixture({
				presentAppDataGrant: async (request) => {
					await admit(request);
					reviewing.resolve(request.signal);
					await release.promise;
					return "approved";
				},
			});
			const { session } = host.runtime;
			const notices = await observeTui(session, ui, selector(cancel.promise));
			const { binding } = await publishForInspection(host, true);
			const pending = session.prompt(grantCommand(binding));
			try {
				const signal = await Promise.race([
					reviewing.promise,
					pending.then(() => assert.fail("Grant review did not start")),
				]);
				await during({
					signal,
					cancel: () => {
						cancel.resolve(void 0);
					},
					storageRoot: lastRoot(roots).path,
					binding,
				});
			} finally {
				cancel.resolve(void 0);
				release.resolve();
				await pending;
			}
			expect({ read: await readAgentData("unapproved-read", binding), notices }).toStrictEqual({
				read: dataDenied,
				notices: expected,
			});
		},
	);

	it.each([
		{
			name: "head before final check",
			stage: "data release",
			advance: disableGrantHead,
			revoke: keepGrantState,
			closeFailure: undefined,
			outcome: () => dataDenied,
			nextOutcome: () => dataDenied,
		},
		{
			name: "head after final check",
			stage: "final authority release",
			advance: disableGrantHead,
			revoke: keepGrantState,
			closeFailure: undefined,
			outcome: dataReadResult,
			nextOutcome: () => dataDenied,
		},
		{
			name: "release failure",
			stage: "final authority release",
			advance: keepGrantState,
			revoke: keepGrantState,
			closeFailure: new Error("Independent operations fence close failure"),
			outcome: () => dataIo,
			nextOutcome: dataReadResult,
		},
		{
			name: "recipient revoked",
			stage: "final authority release",
			advance: keepGrantState,
			revoke: (close: () => Promise<void>) => close(),
			closeFailure: undefined,
			outcome: () => dataDenied,
			nextOutcome: () => dataDenied,
		},
	] as const)(
		"delivers only to the original Pi run after $stage ($name)",
		async ({ stage, advance, revoke, closeFailure, outcome, nextOutcome }) => {
			const fence = pauseGrantRead(stage);
			const { host, roots, ui, readAgentData } = await fixture({
				storeOptions: { locks: fence.locks },
				presentAppDataGrant: approveGrant,
			});
			const { session } = host.runtime;
			await observeTui(session, ui, waitForGrantDismissal);
			const { binding } = await publishForInspection(host, true);
			const root = lastRoot(roots);
			const receipt = await seedInspectionData(root, binding);
			await session.prompt(grantCommand(binding));
			const id = "fenced-data-read";
			const running = fence.invoke(() => readAgentData(id, binding));
			let close = Promise.resolve();
			try {
				await Promise.race([fence.paused, running.then(() => assert.fail("Read did not reach the selected fence"))]);
				await advance(root.path, binding);
				close = revoke(() => host.active().close());
			} finally {
				fence.resume(closeFailure);
				await Promise.all([running, close]);
			}
			const result = outcome(receipt);
			expect({
				read: await running,
				persisted: dataToolTranscript(session.sessionManager.getEntries(), id),
				next: await readAgentData("after-fence", binding),
			}).toStrictEqual({
				read: result,
				persisted: [[{ type: "text", text: JSON.stringify(result[0]?.structuredContent, undefined, 2) }]],
				next: nextOutcome(receipt),
			});
		},
	);
});

describe("native Pi authoring", () => {
	afterEach(closeNativePiFixtures);

	it("makes both tool signatures discoverable through Pi", async () => {
		const value = await fixture();
		const { session } = value.host.runtime;
		const tools = session.getAllTools().filter((tool) => tool.name.startsWith("artefact"));
		const expected = ["artefact", "artefact_data"].map((name) => {
			const definition = session.extensionRunner.getToolDefinition(name);
			assert.ok(definition?.outputSchema);
			return { name, parameters: definition.parameters, outputSchema: definition.outputSchema };
		});
		expect(tools.map(({ name, parameters, outputSchema }) => ({ name, parameters, outputSchema }))).toStrictEqual(
			expected,
		);
		expect(tools.map(({ annotations }) => annotations)).toStrictEqual([
			undefined,
			{ readOnlyHint: true, openWorldHint: false },
		]);
		value.unsubscribe();
	});

	it.each([
		{ standalone: false, expected: (_directory: string) => "embedded:workspace/../unchanged" },
		{ standalone: true, expected: (directory: string) => join(directory, "work") },
	])("records workspace provenance for standalone=$standalone", async ({ standalone, expected }) => {
		const { host, unsubscribe } = await fixture({ standalone });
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

	it.each([
		{
			sessionKind: "--no-session",
			persistent: false,
			checkSessionFile: (path: string | undefined): Promise<void> => {
				assert.equal(path, undefined);
				return Promise.resolve();
			},
		},
		{
			sessionKind: "a persistent session not yet on disk",
			persistent: true,
			checkSessionFile: async (path: string | undefined): Promise<void> => {
				assert.ok(path !== undefined);
				await assert.rejects(access(path), { code: "ENOENT" });
			},
		},
	])(
		"offers static binding review only with a session file target: $sessionKind",
		async ({ persistent, checkSessionFile }) => {
			const { host, ui, unsubscribe } = await fixture({
				persistent,
				composition: { nativeReview: { pointIo: nodePiSavedPointIo } },
				viewerCommentTiming: { monotonicNow: () => 0, scheduleExpiry: () => () => {} },
			});
			const { session } = host.runtime;
			await session.bindExtensions({ mode: "tui", uiContext: ui() });
			const client = host.active().connect("static-binding-review");
			const { binding } = await client.create(
				{ format: "html", title: "Static review", description: "Benign source", feedback: "pi" },
				{ operationId: newOperationId() },
			);
			await client.publish(
				{
					bindingId: binding.id,
					expectedBindingGeneration: binding.generation,
					versionDescription: "First",
					source: {
						kind: "files",
						files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Static review source</h1>" } }],
					},
				},
				{ operationId: newOperationId() },
			);
			await checkSessionFile(session.sessionManager.getSessionFile());
			const { url, execution } = await client.open({
				target: { kind: "binding", bindingId: binding.id },
				viewer: "static",
			});
			const response = await fetchLoopback(url);
			const page = await response.text();
			expect({
				status: response.status,
				execution: execution.status,
				source: page.includes("Static review source"),
				preview: page.includes(">Limited source-derived preview</button>"),
				wholeArtefact: page.includes(">Whole artefact</button>"),
				pickElement: page.includes(">Pick element</button>"),
				comments: page.includes(">Comments</summary>"),
			}).toStrictEqual({
				status: 200,
				execution: "inert",
				source: true,
				preview: true,
				wholeArtefact: persistent,
				pickElement: persistent,
				comments: persistent,
			});
			unsubscribe();
		},
	);

	it.each([
		{
			change: "same-leaf UI rebind",
			apply: ({ rebindUi, start }: ViewerStartActions) => {
				rebindUi();
				return start();
			},
			sameLeaf: true,
			sameUi: false,
			status: 404,
			reply: { kind: "error", reason: "unavailable" },
			prompted: [],
		},
		{
			change: "leaf advance without a UI rebind",
			apply: ({ advanceLeaf, start }: ViewerStartActions) => {
				advanceLeaf();
				return start();
			},
			sameLeaf: false,
			sameUi: true,
			status: 200,
			reply: {
				kind: "pair",
				code: expect.stringMatching(/^[a-f0-9]{8}$/u) as unknown,
				ticket: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown,
			},
			prompted: ["original"],
		},
		{
			change: "unrecorded binding advance in another Pi runtime before Start",
			apply: async ({ advanceBinding, start }: ViewerStartActions) => {
				await advanceBinding();
				return start();
			},
			sameLeaf: true,
			sameUi: true,
			status: 409,
			reply: { kind: "error", reason: "binding-changed" },
			prompted: [],
		},
		{
			change: "unrecorded binding advance in another Pi runtime during Start",
			apply: ({ startWhileBindingAdvances }: ViewerStartActions) => startWhileBindingAdvances(),
			sameLeaf: true,
			sameUi: true,
			status: 409,
			reply: { kind: "error", reason: "binding-changed" },
			prompted: [],
		},
		{
			change: "unrecorded binding advance in another Pi runtime after Start",
			apply: ({ start }: ViewerStartActions) => start(),
			confirm: confirmViewerAfterBindingAdvance,
			confirmation: { completion: "closed", status: 409, result: { kind: "error", reason: "binding-changed" } },
			sameLeaf: true,
			sameUi: true,
			status: 200,
			reply: {
				kind: "pair",
				code: expect.stringMatching(/^[a-f0-9]{8}$/u) as unknown,
				ticket: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown,
			},
			prompted: ["original"],
		},
		{
			change: "unrecorded binding advance in another Pi runtime before a second tab starts",
			apply: ({ startReplacementAfterBindingAdvance }: ViewerStartActions) => startReplacementAfterBindingAdvance(),
			sameLeaf: true,
			sameUi: true,
			status: 409,
			reply: { kind: "error", reason: "binding-changed" },
			prompted: ["original"],
		},
		{
			change: "unrecorded binding advance in another Pi runtime before a pending tab continues",
			apply: ({ continueAfterBindingAdvance }: ViewerStartActions) => continueAfterBindingAdvance(),
			sameLeaf: true,
			sameUi: true,
			status: 409,
			reply: { kind: "error", reason: "binding-changed" },
			prompted: ["original"],
		},
	])("starts static viewer review only for its current binding and original Pi UI: $change", async (scenario) => {
		// Keep automatic reconciliation from appending the other runtime's committed operation.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const gate = pauseViewerSavedPoint();
		const { host, roots, unsubscribe } = await fixture({
			persistent: true,
			composition: { nativeReview: { pointIo: gate.pointIo } },
			viewerCommentTiming: { monotonicNow: () => 0, scheduleExpiry: () => () => {} },
		});
		const { session } = host.runtime;
		const { extensionRunner, sessionManager } = session;
		const terminal = captureTerminal(100, 45);
		const mode = new InteractiveMode(host.runtime, {
			terminal: terminal.terminal,
			tuiMode: "regular",
			initialThemeSetting: "dark",
		});
		try {
			// Answer Pi's terminal attribute query rather than advancing the reconciliation clock.
			const attributes = terminal.frame((data) => data.includes("\u001B[c"), { raw: true });
			const ready = mode.init();
			await attributes;
			terminal.input("\u001B[?1;2c");
			await ready;
			const ui = extensionRunner.getUIContext();
			const prompted: ("original" | "replacement")[] = [];
			const promptClosed = Promise.withResolvers<void>();
			const bindUi = (recipient: "original" | "replacement") => {
				extensionRunner.setUIContext(
					{
						...ui,
						custom: (factory, options) => {
							prompted.push(recipient);
							return ui.custom(factory, options).finally(() => {
								promptClosed.resolve();
							});
						},
					},
					"tui",
				);
			};
			bindUi("original");
			sessionManager.appendMessage({ role: "user", content: "Persist the review branch", timestamp: 1 });
			const { binding, client, version } = await publishForInspection(host);
			const { url } = await client.open({ target: { kind: "binding", bindingId: binding.id }, viewer: "static" });
			const response = await fetchLoopback(url);
			assert.equal(response.status, 200);
			const page = await response.text();
			const path = /\bdata-url="(?<path>[^"]+)"/u.exec(page)?.groups?.["path"];
			assert.ok(path !== undefined);
			const endpoint = new URL(path, url);
			assert.equal(endpoint.origin, new URL(url).origin);
			const origin = extensionRunner.getUIContext();
			const leaf = sessionManager.getLeafId();
			const sessionId = sessionManager.getSessionId();
			const root = lastRoot(roots);
			const advanceBinding = async () => {
				const file = sessionManager.getSessionFile();
				assert.ok(file !== undefined);
				const transcript = await readFile(file, "utf8");
				const other = await fixture({ storageRoot: root.path, initialManager: () => SessionManager.open(file) });
				try {
					other.host.controls.persistentAppendFailure = new Error("Leave the second runtime's checkout unrecorded");
					const writer = other.host.active().connect("static-binding-review");
					const checkedOut = await writer.checkout(
						{ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
						{ operationId: newOperationId() },
					);
					expect(checkedOut.registry).toStrictEqual({
						status: "pending",
						recordId: checkedOut.registry.recordId,
						reason: "append-failed",
					});
					await expect(readFile(file, "utf8")).resolves.toBe(transcript);
					assert.notEqual(checkedOut.binding.generation, binding.generation);
				} finally {
					other.unsubscribe();
				}
			};
			const post = (fields: Readonly<Record<string, string>>) =>
				fetch(endpoint, {
					method: "POST",
					redirect: "error",
					headers: { Origin: endpoint.origin, "Content-Type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams(fields),
				});
			const prepareTab = async () => {
				const prepare = await post({ action: "prepare" });
				const prepared: unknown = await prepare.json();
				assert.ok(typeof prepared === "object");
				assert.ok(prepared !== null);
				assert.ok("ticket" in prepared);
				const { ticket } = prepared;
				assert.ok(typeof ticket === "string");
				assert.match(ticket, /^[a-f0-9]{64}$/u);
				expect({ status: prepare.status, prepared }).toStrictEqual({
					status: 200,
					prepared: { kind: "prepared", ticket },
				});
				return ticket;
			};
			const ticket = await prepareTab();
			assert.deepEqual(prompted, []);
			const begin = () => post({ action: "start", ticket });
			const admitFirstTab = async () => {
				const first = await begin();
				const reply: unknown = await first.json();
				expect({ status: first.status, reply }).toStrictEqual({
					status: 200,
					reply: { kind: "pair", ticket, code: expect.stringMatching(/^[a-f0-9]{8}$/u) as unknown },
				});
			};
			const start = await scenario.apply({
				advanceLeaf: () => {
					sessionManager.appendCustomEntry("Advance the review branch before Start");
				},
				rebindUi: () => {
					bindUi("replacement");
				},
				advanceBinding,
				start: begin,
				startWhileBindingAdvances: () => gate.startWhileBindingAdvances(begin, advanceBinding),
				startReplacementAfterBindingAdvance: async () => {
					await admitFirstTab();
					const replacement = await prepareTab();
					await advanceBinding();
					return post({ action: "start", ticket: replacement });
				},
				continueAfterBindingAdvance: async () => {
					await admitFirstTab();
					await advanceBinding();
					return post({ action: "pair", ticket });
				},
			});
			const reply: unknown = await start.json();
			const confirmation = await scenario.confirm?.({
				advanceBinding,
				reply,
				terminal,
				promptClosed: promptClosed.promise,
				pair: () => post({ action: "pair", ticket }),
			});
			expect({
				sameSession: sessionManager.getSessionId() === sessionId,
				sameLeaf: sessionManager.getLeafId() === leaf,
				sameUi: extensionRunner.getUIContext() === origin,
			}).toStrictEqual({ sameSession: true, sameLeaf: scenario.sameLeaf, sameUi: scenario.sameUi });
			const stillOpen = await fetchLoopback(url);
			expect({
				status: start.status,
				reply,
				confirmation,
				prompted,
				viewerStatus: stillOpen.status,
				viewerUnchanged: (await stillOpen.text()) === page,
				reviewJournals: reviewRecords(root),
			}).toStrictEqual({
				status: scenario.status,
				reply: scenario.reply,
				confirmation: scenario.confirmation,
				prompted: scenario.prompted,
				viewerStatus: 200,
				viewerUnchanged: true,
				reviewJournals: { commits: [], drafts: [] },
			});
		} finally {
			try {
				await host.active().close();
			} finally {
				mode.stop();
				unsubscribe();
			}
		}
	});

	it("closes only the selected viewer and releases its pin without showing private URLs", async () => {
		const { host, roots, ui, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const { prompts, select } = viewerPicker(() => "Close viewer");
		const notices = await observeTui(session, ui, select);
		const client = host.active().connect("artefact-tool");
		const created = await client.create(
			{ format: "html", title: "Open viewers", description: "", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const published = await publishGalleryDispatch(client, created.binding, "First version");
		const preview = await client.open({
			viewer: "static",
			target: { kind: "binding", bindingId: published.binding.id },
		});
		const gallery = await client.open({ viewer: "static", target: { kind: "gallery", scope: "session" } });
		const previewLabel = `1. Port ${new URL(preview.url).port} · Version 1`;
		const galleryLabel = `Port ${new URL(gallery.url).port} · Gallery (session)`;
		const entries = session.sessionManager.getEntries();
		await session.prompt("/artefacts close");
		const root = lastRoot(roots);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect(pins.records).toStrictEqual([]);
		await expect(fetchLoopback(preview.url)).rejects.toBeInstanceOf(TypeError);
		const response = await fetchLoopback(gallery.url);
		expect(response.status).toBe(200);
		await response.text();
		await session.prompt("/artefacts close");
		await expect(fetchLoopback(gallery.url)).rejects.toBeInstanceOf(TypeError);
		await session.prompt("/artefacts close");
		expect({ prompts, notices, entries: session.sessionManager.getEntries() }).toStrictEqual({
			prompts: [
				{ title: "Choose a viewer to close", options: [previewLabel, `2. ${galleryLabel}`] },
				viewerConfirmation(previewLabel),
				{ title: "Choose a viewer to close", options: [`1. ${galleryLabel}`] },
				viewerConfirmation(`1. ${galleryLabel}`),
			],
			notices: [
				{ message: "Viewer closed.", type: "info" },
				{ message: "Viewer closed.", type: "info" },
				{ message: "No viewers available to close.", type: "info" },
			],
			entries,
		});
		unsubscribe();
	});

	it("reports a shutdown retry if the viewer owner disconnects while Close fails", async () => {
		const closing = Promise.withResolvers<void>();
		const attempt = Promise.withResolvers<void>();
		const { host, ui, unsubscribe } = await fixture({
			composition: {
				staticPreview: {
					startGallery: async (...args) => {
						const gallery = await startNodeGallery(...args);
						const close = vi.fn<typeof gallery.close>(gallery.close).mockImplementationOnce(() => {
							closing.resolve();
							return attempt.promise;
						});
						return { ...gallery, close };
					},
				},
			},
		});
		const { session } = host.runtime;
		const { select } = viewerPicker(() => "Close viewer");
		const notices = await observeTui(session, ui, select);
		const client = host.active().connect("artefact-tool");
		const { url } = await client.open({ viewer: "static", target: { kind: "gallery", scope: "session" } });
		const pending = session.prompt("/artefacts close");
		await expect(Promise.race([closing.promise.then(() => "closing"), pending])).resolves.toBe("closing");
		client.dispose();
		attempt.reject(new InertPreviewError("Listener close failed"));
		await pending;
		await session.prompt("/artefacts close");
		expect(notices).toStrictEqual([
			{ message: "Could not close the viewer. Pi will retry during shutdown.", type: "error" },
			{ message: "No viewers available to close.", type: "info" },
		]);
		await host.runtime.newSession();
		await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
		unsubscribe();
	});

	it("reports a failed startup pin check without disclosing the store path", async () => {
		const { locks, failNextAcquisition } = controlledReferenceLocks();
		const diagnostics: string[] = [];
		const host = await authoringRuntimeFixture({
			mode: "json",
			register: (pi, _lifecycle, paths) =>
				createStandaloneArtefacts(
					{
						platform: "linux",
						nodeExecutable: "/host/bin/node",
						bootstrapPath: () => "/package/dist/node/pi/desktop-url-exec.js",
						childProcessDebugEnabled: () => false,
						environment: () => ({}),
						realpath: (path) => Promise.resolve(path),
						isDirectory: () => Promise.resolve(false),
						isExecutableFile: () => Promise.resolve(false),
						spawn: () => assert.fail("Unexpected viewer launch"),
					},
					() => paths.agentDir,
					{
						storeOptions: { locks },
						writeDiagnostic: (message) => {
							diagnostics.push(message);
						},
					},
				)(pi),
		});
		fixtures.push(host);
		const { client, version } = await publishForInspection(host);
		await client.open({ viewer: "static", target: { kind: "version", ref: version.ref } });
		await host.runtime.newSession();
		failNextAcquisition();
		await host.runtime.newSession();
		expect({ diagnostics, errors: host.errors }).toStrictEqual({
			diagnostics: ["Could not check for abandoned artefact viewers. Pi will try again next session."],
			errors: [],
		});
	});

	it("offers Close again for a failed listener and reports failed pin removal after the retry", async () => {
		const { host, roots, ui, unsubscribe } = await fixture(viewerCleanupFailures());
		const { session } = host.runtime;
		const { select } = viewerPicker(() => "Close viewer");
		const notices = await observeTui(session, ui, select);
		const client = host.active().connect("artefact-tool");
		const draft = await client.create(
			{ format: "html", title: "Viewer cleanup", description: "", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const { version } = await publishGalleryDispatch(client, draft.binding, "First version");
		const { url } = await client.open({ viewer: "static", target: { kind: "version", ref: version.ref } });
		await session.prompt("/artefacts close");
		const response = await fetchLoopback(url);
		await response.text();
		expect({ status: response.status, notices }).toStrictEqual({
			status: 200,
			notices: [{ message: "Could not close the viewer. Retry /artefacts close.", type: "error" }],
		});
		await session.prompt("/artefacts close");
		await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
		await session.prompt("/artefacts close");
		const root = lastRoot(roots);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect({ notices, refs: pins.records.map((pin) => pin.ref) }).toStrictEqual({
			notices: [
				{ message: "Could not close the viewer. Retry /artefacts close.", type: "error" },
				{
					message: "Viewer closed, but cleanup failed. Restart Pi to release any remaining file locks.",
					type: "error",
				},
				{ message: "No viewers available to close.", type: "info" },
			],
			refs: [version.ref],
		});
		await host.runtime.newSession();
		const next = lastRoot(roots);
		const remaining = await next.run((scope) => new ActiveUses(next).fenced(scope, (fence) => fence.inspect()));
		expect(remaining.records).toStrictEqual([]);
		unsubscribe();
	});

	it.each([false, true])("cancels and drains the accepted gallery search on Close with launch %s", async (launch) => {
		const startup = await pendingGalleryStartupFixture();
		const { client, session, payload } = startup;
		const { select } = viewerPicker(() => "Close viewer");
		startup.replaceTui(select);
		startup.finishOpener.resolve();
		const { url } = await client.open({ viewer: "static", target: { kind: "gallery", scope: "session" }, launch });
		const request = Promise.allSettled([fetchLoopback(`${url}?query=Quokka`)]);
		try {
			await expect(Promise.race([payload.entered.then(() => "reading"), request])).resolves.toBe("reading");
			const closing = session.prompt("/artefacts close");
			await expect(Promise.race([startup.closing.then(() => "closing"), closing])).resolves.toBe("closing");
			expect({ closed: startup.closed(), notices: startup.notices }).toStrictEqual({ closed: false, notices: [] });
			payload.resume();
			await closing;
			const [read] = await startup.catalogue;
			assert.ok(read?.status === "rejected");
			expect(read.reason).toBeInstanceOf(LockCancelledError);
			expect({
				payloadReads: payload.payloadReads(),
				closed: startup.closed(),
				notices: startup.notices,
				clientAborted: client.signal.aborted,
			}).toStrictEqual({
				payloadReads: 1,
				closed: true,
				notices: [{ message: "Viewer closed.", type: "info" }],
				clientAborted: false,
			});
		} finally {
			payload.resume();
			await request;
			startup.unsubscribe();
		}
	});

	it("keeps a gallery open if the Pi branch changes during confirmation", async () => {
		const { host, ui, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const { prompts, select } = viewerPicker(() => {
			session.sessionManager.appendMessage({ role: "user", content: "Advance the branch", timestamp: 2 });
			return "Close viewer";
		});
		const notices = await observeTui(session, ui, select);
		const client = host.active().connect("artefact-tool");
		const { url } = await client.open({ viewer: "static", target: { kind: "gallery", scope: "global" } });
		await session.prompt("/artefacts close");
		const response = await fetchLoopback(url);
		await response.text();
		const label = `1. Port ${new URL(url).port} · Gallery (global)`;
		expect({ prompts, notices, status: response.status }).toStrictEqual({
			prompts: [{ title: "Choose a viewer to close", options: [label] }, viewerConfirmation(label)],
			notices: [],
			status: 200,
		});
		unsubscribe();
	});

	it("paginates open viewers and keeps the selected gallery on cancellation", async () => {
		const { host, ui, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const pages: string[][] = [];
		const selections = [
			() => "Next page",
			() => "Previous page",
			() => "Next page",
			(options: readonly string[]) => options[0],
			() => "Keep open",
		];
		const notices = await observeTui(session, ui, (_title, options) => {
			pages.push(options);
			const select = selections.shift();
			assert.ok(select);
			return Promise.resolve(select(options));
		});
		const client = host.active().connect("artefact-tool");
		const galleries = await pMap(
			Array.from({ length: 11 }, (_, index) => index),
			() => client.open({ viewer: "static", target: { kind: "gallery", scope: "session" } }),
			{ concurrency: 1 },
		);
		await session.prompt("/artefacts close");
		const labels = galleries.map(({ url }, index) => `${index + 1}. Port ${new URL(url).port} · Gallery (session)`);
		const first = [...labels.slice(0, 10), "Next page"];
		const second = [...labels.slice(10), "Previous page"];
		const last = galleries.at(-1);
		assert.ok(last);
		const response = await fetchLoopback(last.url);
		await response.text();
		expect({ pages, notices, status: response.status }).toStrictEqual({
			pages: [first, second, first, second, ["Keep open", "Close viewer"]],
			notices: [],
			status: 200,
		});
		unsubscribe();
	});

	it("does not close the next viewer when the selected client disconnects during confirmation", async () => {
		const { host, ui, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const selected = host.active().connect("first-client");
		const { select } = viewerPicker(() => {
			selected.dispose();
			return "Close viewer";
		});
		const notices = await observeTui(session, ui, select);
		const request = { viewer: "static", target: { kind: "gallery", scope: "session" } };
		await selected.open(request);
		const { url } = await host.active().connect("second-client").open(request);
		await session.prompt("/artefacts close");
		const response = await fetchLoopback(url);
		await response.text();
		expect({ notices, status: response.status }).toStrictEqual({
			notices: [{ message: "This viewer is no longer open.", type: "info" }],
			status: 200,
		});
		unsubscribe();
	});

	it("hands off a gallery through the released Pi slash command without persisting a bearer", async () => {
		const started: string[] = [];
		const launched: string[] = [];
		const { host, ui, events, messages, unsubscribe } = await fixture({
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
		const { host, ui, unsubscribe } = await fixture({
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
			const { host, unsubscribe } = await fixture({
				create: { catalogueTextReadIo: { openRead: payload.openRead } },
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
		const { host, ui, events, unsubscribe } = await fixture({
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
			const { host, events, unsubscribe } = await fixture({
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
		const { host, ui, events, unsubscribe } = await fixture({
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
		const { host, events, unsubscribe } = await fixture({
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
		const { host, unsubscribe } = await fixture(options);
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

	it("reads bindings and operations while another connection reserves the SQLite writer", async () => {
		const { host, roots, unsubscribe } = await fixture();
		const client = host.active().connect("record-query");
		const operationId = newOperationId();
		const receipt = await client.create(
			{ format: "html", title: "Record query", description: "Canonical query reads", feedback: "pi" },
			{ operationId },
		);
		const operation = await client.operation(operationId);
		const operationsPage = await client.operationsPage();
		const bindingsPage = await client.bindingsPage();
		const appends = structuredClone(host.appendCalls);
		using writer = new DatabaseSync(join(lastRoot(roots).paths.database, "artefacts.sqlite"));
		writer.exec("BEGIN IMMEDIATE");
		const queries = await Promise.allSettled([
			client.bindings(),
			client.operations(),
			client.operationsPage(),
			client.bindingsPage(),
			client.operation(operationId),
		]);
		writer.exec("ROLLBACK");
		expect(queries).toStrictEqual(
			[[receipt.binding], [operation], operationsPage, bindingsPage, operation].map((value) => ({
				status: "fulfilled",
				value,
			})),
		);
		expect(host.appendCalls).toStrictEqual(appends);
		unsubscribe();
	});

	it("shows only app data metadata for the explicit checked binding in native UI", async () => {
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { client, binding, draft, version } = await publishForInspection(host);
		const root = lastRoot(roots);
		const dataFile = appDataEvidence(root, binding.artefactId);
		await session.prompt(inspectionCommand(binding));
		expect(dataFile.read()).toBe("");
		const { incarnation } = await seedInspectionData(root, binding);
		const { binding: reference } = await client.attach(
			{ mode: "reference", ref: version.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const before = {
			branch: structuredClone(session.sessionManager.getBranch()),
			appends: structuredClone(host.appendCalls),
			state: dataFile.read(),
		};
		await session.prompt(inspectionCommand(binding));
		await session.prompt(inspectionCommand({ ...binding, generation: draft.generation }));
		await session.prompt(inspectionCommand({ ...binding, selectedVersion: { ...version.ref, version: 2 } }));
		await session.prompt(inspectionCommand(reference));
		const denied = { message: "Application data is not authorised for the exact version and binding", type: "error" };
		expect(notifications).toStrictEqual([
			{ message: "Application data: missing", type: "info" },
			{
				message: `Application data: present\nDocuments: 1\nIncarnation: ${incarnation}\nRevision: 1`,
				type: "info",
			},
			denied,
			denied,
			denied,
		]);
		expect({
			branch: session.sessionManager.getBranch(),
			appends: host.appendCalls,
			state: dataFile.read(),
			messages: value.messages,
			errors: host.errors,
		}).toStrictEqual({ ...before, messages: [], errors: [] });
		dataFile.damage();
		await session.prompt(inspectionCommand(binding));
		expect({ notification: notifications.at(-1), messages: value.messages }).toStrictEqual({
			notification: { message: "Application data could not be inspected.", type: "error" },
			messages: [],
		});
		value.unsubscribe();
	});

	it("backs up checked application data without mutating the source or publishing it to Pi history", async () => {
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client, draft, version } = await publishForInspection(host);
		const root = lastRoot(roots);
		const directory = join(root.paths.appData, "backups");
		const operationId = newOperationId();
		await session.prompt(backupCommand(binding, operationId));
		await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
		const { incarnation } = await seedInspectionData(root, binding);
		const data = new AppDataStore(root);
		await data.mutate(
			binding.artefactId,
			"offline-fixture",
			parseAppDataMutation("create", {
				key: "Z",
				value: { z: [true], a: 1 },
				incarnation,
				operationId: newOperationId(),
			}),
			() => {},
		);
		const { binding: reference } = await client.attach(
			{ mode: "reference", ref: version.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const source = appDataEvidence(root, binding.artefactId);
		const before = {
			state: source.read(),
			branch: structuredClone(session.sessionManager.getBranch()),
			appends: structuredClone(host.appendCalls),
		};
		await session.prompt(backupCommand({ ...binding, generation: draft.generation }, operationId));
		await session.prompt(backupCommand({ ...binding, selectedVersion: { ...version.ref, version: 2 } }, operationId));
		await session.prompt(backupCommand(reference, operationId));
		await assert.rejects(access(directory), { code: "ENOENT" });
		await session.prompt(backupCommand(binding, operationId));
		const names = await readdir(directory);
		assert.equal(names.length, 1);
		const [name] = names;
		assert.ok(name !== undefined);
		const path = join(directory, name);
		const text = await readFile(path, "utf8");
		expect(JSON.parse(text)).toStrictEqual({
			schemaVersion: 1,
			storageId: root.identity.storageId,
			operationId,
			selection: { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
			incarnation,
			revision: 2,
			documentCount: 2,
			contentSha256: backupContentDigest(text),
			documents: [
				{ key: "Z", revision: 2, value: { a: 1, z: [true] } },
				{ key: "private-key", revision: 1, value: "private-value" },
			],
		});
		const digest = createHash("sha256").update(text).digest("hex");
		const notice = {
			message: `Application data backup: ${path}\nOperation: ${operationId}\nDocuments: 2\nIncarnation: ${incarnation}\nRevision: 2\nBytes: ${Buffer.byteLength(text)}\nSHA-256: ${digest}`,
			type: "info",
		};
		const denied = { message: "Application data is not authorised for the exact version and binding", type: "error" };
		expect(notifications).toStrictEqual([
			{ message: "Application data: missing; no backup created", type: "info" },
			denied,
			denied,
			denied,
			notice,
		]);
		const directoryStat = await stat(directory);
		const backupStat = await stat(path);
		expect({
			state: source.read(),
			branch: session.sessionManager.getBranch(),
			appends: host.appendCalls,
			modes: [directoryStat.mode & 0o777, backupStat.mode & 0o777],
			messages: value.messages,
			errors: host.errors,
		}).toStrictEqual({ ...before, modes: [0o700, 0o600], messages: [], errors: [] });
		// A checked receipt is sufficient even when the live state cannot be decoded.
		source.damage();
		await session.prompt(backupCommand(binding, operationId));
		expect({
			notification: notifications.at(-1),
			files: await readdir(directory),
			bytes: await readFile(path, "utf8"),
		}).toStrictEqual({ notification: notice, files: names, bytes: text });
		value.unsubscribe();
	});

	it("backs up a point-in-time snapshot while allowing live writes and retaining the publication fence", async () => {
		const stage = pauseBackupStage();
		const operationId = newOperationId();
		const value = await fixture({
			composition: { appDataBackup: { io: stage.io, newOperationId: () => operationId } },
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const { incarnation, revision, key } = await seedInspectionData(root, binding);
		const directory = join(root.paths.appData, "backups");
		const running = session.prompt(backupCommand(binding));
		try {
			await Promise.race([stage.staged, running.then(() => assert.fail("Backup did not stage"))]);
			const locks = new KernelLocks();
			const lockPaths = [`app-data-${binding.artefactId}.lock`, "operations.lock"];
			await expect(
				Promise.all(lockPaths.map((name) => locks.probe(join(root.paths.locks, name)))),
			).resolves.toStrictEqual(["free", "held"]);
			await new AppDataStore(root).mutate(
				binding.artefactId,
				"offline-fixture",
				parseAppDataMutation("update", {
					key,
					incarnation,
					revision,
					value: "after snapshot",
					operationId: newOperationId(),
				}),
				() => {},
			);
		} finally {
			stage.resume();
			await running;
		}
		const [name] = await readdir(directory);
		assert.ok(name !== undefined);
		const text = await readFile(join(directory, name), "utf8");
		const record: unknown = JSON.parse(text);
		const sourceBytes = Buffer.byteLength(appDataEvidence(root, binding.artefactId).read());
		const usage = await client.publishedContentUsage({ scope: "global" });
		expect({
			backup: Object.fromEntries(dataFields(record)),
			usageBytes: usage.checkedAppDataStateBytes,
			messages: value.messages,
		}).toStrictEqual({
			backup: {
				schemaVersion: 1,
				storageId: root.identity.storageId,
				operationId,
				selection: {
					bindingId: binding.id,
					expectedBindingGeneration: binding.generation,
					ref: binding.selectedVersion,
				},
				incarnation,
				revision,
				documentCount: 1,
				contentSha256: backupContentDigest(text),
				documents: [{ key, revision, value: "private-value" }],
			},
			usageBytes: sourceBytes,
			messages: [],
		});
		expect(notifications.at(-1)?.type).toBe("info");
		value.unsubscribe();
	});

	it.each([
		{
			transition: "idle branch change",
			revoke: (branch: () => void) => {
				branch();
				return Promise.resolve();
			},
		},
		{ transition: "UI replacement", revoke: (_branch: () => void, replace: () => Promise<void>) => replace() },
		{
			transition: "rebuild cancellation",
			revoke: (_branch: () => void, _replace: () => Promise<void>, rebuild: () => void) => {
				rebuild();
				return Promise.resolve();
			},
		},
	])("does not install staged backup after $transition", async ({ revoke }) => {
		const stage = pauseBackupStage();
		const value = await fixture({ composition: { appDataBackup: { io: stage.io } } });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const anchor = session.sessionManager.appendCustomEntry("Before backup authoring", {});
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const running = session.prompt(backupCommand(binding));
		let replacement: Awaited<ReturnType<typeof observeTui>> = [];
		let rebuilding = Promise.resolve();
		try {
			await Promise.race([stage.staged, running.then(() => assert.fail("Backup did not stage"))]);
			await revoke(
				() => {
					session.sessionManager.branch(anchor);
				},
				async () => {
					replacement = await observeTui(session, value.ui);
				},
				() => {
					rebuilding = host.active().rebuild();
				},
			);
		} finally {
			stage.resume();
			await Promise.all([running, rebuilding]);
		}
		expect({
			files: await readdir(join(root.paths.appData, "backups")),
			notifications,
			replacement,
			messages: value.messages,
		}).toStrictEqual({ files: [], notifications: [], replacement: [], messages: [] });
		value.unsubscribe();
	});

	it.each([
		{ mismatch: "device", field: "dev" },
		{ mismatch: "inode", field: "ino" },
	] as const)(
		"rejects a stage read descriptor with a different $mismatch before reading backup bytes",
		async ({ field }) => {
			const stage = mismatchedBackupStageRead(field);
			const rename = vi.fn<AppDataBackupRename>(nodeAppDataBackupRename);
			const value = await fixture({ composition: { appDataBackup: { io: stage.io, rename } } });
			const { host, roots } = value;
			const { session } = host.runtime;
			const notifications = await observeTui(session, value.ui);
			const { binding } = await publishForInspection(host);
			const root = lastRoot(roots);
			await seedInspectionData(root, binding);
			await session.prompt(backupCommand(binding));
			expect({
				reads: stage.reads(),
				renames: rename.mock.calls.length,
				files: await readdir(join(root.paths.appData, "backups")),
				notifications,
			}).toStrictEqual({
				reads: 0,
				renames: 0,
				files: [],
				notifications: [{ message: "Application data could not be backed up.", type: "error" }],
			});
			value.unsubscribe();
		},
	);

	it("requires the injected backup rename to finish synchronously", () => {
		expectTypeOf<() => Promise<undefined>>().not.toExtend<AppDataBackupRename>();
	});

	it.each([
		{
			outcome: "collision",
			install: (stage: string, destination: string, competing: string): undefined => {
				nodeAtomicMetadataIo.rename(competing, destination);
				nodeAppDataBackupRename(stage, destination);
			},
			type: "error",
			prefix: "Application data could not be backed up.",
			readExpected: (text: string) => text,
		},
		{
			outcome: "ambiguous commit",
			install: (stage: string, destination: string): undefined => {
				nodeAppDataBackupRename(stage, destination);
				throw new Error("Result of an installed stage was lost");
			},
			type: "info",
			prefix: "Application data backup:",
			readExpected: (_text: string, installed: string) => installed,
		},
	])("checks exclusive native backup installation after $outcome", async ({ install, type, prefix, readExpected }) => {
		const competingBytes = "An unrelated destination must never be replaced";
		let competingPath = "";
		let renameCalls = 0;
		const value = await fixture({
			composition: {
				appDataBackup: {
					rename: (stage, destination): undefined => {
						renameCalls += 1;
						install(stage, destination, competingPath);
					},
				},
			},
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		competingPath = join(root.paths.appData, ".competing-backup-test");
		await writeFile(competingPath, competingBytes, { mode: 0o600, flag: "wx" });
		const operationId = newOperationId();
		await session.prompt(backupCommand(binding, operationId));
		const directory = join(root.paths.appData, "backups");
		const names = await readdir(directory);
		assert.equal(names.length, 1);
		const [name] = names;
		assert.ok(name !== undefined);
		const path = join(directory, name);
		const text = await readFile(path, "utf8");
		await session.prompt(backupCommand(binding, operationId));
		const file = await stat(path);
		expect({
			calls: renameCalls,
			links: file.nlink,
			names: await readdir(directory),
			text: await readFile(path, "utf8"),
		}).toStrictEqual({ calls: 1, links: 1, names, text: readExpected(competingBytes, text) });
		expect(
			notifications.map((notice) => ({ type: notice.type, prefix: notice.message.slice(0, prefix.length) })),
		).toStrictEqual([
			{ type, prefix },
			{ type, prefix },
		]);
		expect(notifications[0]).toStrictEqual(notifications[1]);
		value.unsubscribe();
	});

	it("reserves an ID for the installed backup's exact selection even with stranded stages", async () => {
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding } = await publishForInspection(host);
		const { binding: other } = await publishForInspection(host);
		const root = lastRoot(roots);
		const { incarnation, key, revision } = await seedInspectionData(root, binding);
		await new AppDataStore(root).mutate(
			binding.artefactId,
			"offline-fixture",
			parseAppDataMutation("delete", {
				key,
				incarnation,
				revision,
				operationId: newOperationId(),
			}),
			() => {},
		);
		const operationId = newOperationId();
		await session.prompt(backupCommand(other, operationId));
		expect(notifications).toStrictEqual([{ message: "Application data: missing; no backup created", type: "info" }]);
		await session.prompt(backupCommand(binding, operationId));
		const [, notice] = notifications;
		assert.ok(notice?.type === "info");
		expect(notice.message).toContain("Documents: 0\n");
		const directory = join(root.paths.appData, "backups");
		await Promise.all(
			Array.from({ length: 31 }, async () => {
				await writeFile(join(directory, `.atomic-${randomUUID()}.tmp`), "stranded stage", { mode: 0o600 });
			}),
		);
		const entries = await readdir(directory);
		const nextOperation = newOperationId();
		await session.prompt(backupCommand(other, operationId));
		await session.prompt(backupCommand(binding, nextOperation));
		await session.prompt(backupCommand(binding, operationId));
		const after = await readdir(directory);
		const nextBackup = join(directory, appDataBackupName(root.identity.storageId, nextOperation));
		const nextBytes = await readFile(nextBackup);
		const digest = createHash("sha256").update(nextBytes).digest("hex");
		expect({ entries: after.toSorted(), notices: notifications.slice(2), messages: value.messages }).toStrictEqual({
			entries: [...entries, appDataBackupName(root.identity.storageId, nextOperation)].toSorted(),
			notices: [
				{
					message: "An installed application data backup already uses this operation ID for a different selection.",
					type: "error",
				},
				{
					message: `Application data backup: ${nextBackup}\nOperation: ${nextOperation}\nDocuments: 0\nIncarnation: ${incarnation}\nRevision: 2\nBytes: ${nextBytes.byteLength}\nSHA-256: ${digest}`,
					type: "info",
				},
				notice,
			],
			messages: [],
		});
		value.unsubscribe();
	});

	it("rechecks the selected publication after releasing the application data lock", async () => {
		const fence = pauseAppDataFence("release");
		const value = await fixture({ storeOptions: { locks: fence.locks } });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, version } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const installed = join(root.versionPath(version.ref), "installed.json");
		fence.pause(join(root.paths.locks, `app-data-${binding.artefactId}.lock`));
		const running = session.prompt(backupCommand(binding));
		try {
			await Promise.race([fence.paused, running.then(() => assert.fail("Backup did not read the application data"))]);
			await chmod(installed, 0o644);
			fence.resume();
			await running;
			await expect(access(join(root.paths.appData, "backups"))).rejects.toMatchObject({ code: "ENOENT" });
			expect(notifications).toStrictEqual([{ message: "Application data could not be backed up.", type: "error" }]);
		} finally {
			fence.resume();
			await running;
			await chmod(installed, 0o600);
		}
		value.unsubscribe();
	});

	it("denies backup after a second-runtime checkout commits against the chosen generation", async () => {
		const fence = pauseAppDataFence("release");
		const value = await fixture({ storeOptions: { locks: fence.locks }, persistent: true });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, version } = await publishForInspection(host);
		session.sessionManager.appendMessage({ role: "user", content: "Persist the backup branch", timestamp: 0 });
		const path = session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const other = await fixture({
			storageRoot: root.path,
			initialManager: (cwd, sessionDir) => SessionManager.open(path, sessionDir, cwd),
		});
		other.host.controls.persistentAppendFailure = new Error("Leave the second runtime's checkout unrecorded");
		const client = other.host.active().connect("artefact-tool");
		fence.pause(join(root.paths.locks, `app-data-${binding.artefactId}.lock`));
		const running = session.prompt(backupCommand(binding));
		try {
			await Promise.race([fence.paused, running.then(() => assert.fail("Backup did not read the application data"))]);
			const checkout = await client.checkout(
				{ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
				{ operationId: newOperationId() },
			);
			expect(checkout.registry.status).toBe("pending");
		} finally {
			fence.resume();
			await running;
		}
		await expect(access(join(root.paths.appData, "backups"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(notifications).toStrictEqual([
			{ message: "Application data is not authorised for the exact version and binding", type: "error" },
		]);
		other.unsubscribe();
		value.unsubscribe();
	});

	it("does not call the shared bindings query for authorised or denied app data inspection", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, draft } = await publishForInspection(host);
		const bindings = vi.spyOn(host.service(), "bindings");
		try {
			await session.prompt(inspectionCommand(binding));
			await session.prompt(inspectionCommand({ ...binding, generation: draft.generation }));
			expect({ bindingsCalls: bindings.mock.calls.length, notifications }).toStrictEqual({
				bindingsCalls: 0,
				notifications: [
					{ message: "Application data: missing", type: "info" },
					{ message: "Application data is not authorised for the exact version and binding", type: "error" },
				],
			});
		} finally {
			bindings.mockRestore();
			value.unsubscribe();
		}
	});

	it.each([
		{ registry: "recorded", appendFailure: undefined },
		{ registry: "pending", appendFailure: new Error("Leave the unrelated publication unrecorded") },
	])(
		"inspects the selected binding without proving an unrelated $registry publication",
		async ({ registry, appendFailure }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const value = await fixture();
			const { host, roots } = value;
			const { session } = host.runtime;
			const notifications = await observeTui(session, value.ui);
			const { client, binding } = await publishForInspection(host);
			const { binding: unrelated } = await client.create(
				{ format: "html", title: "Unrelated draft", description: "Independent publication", feedback: "pi" },
				{ operationId: newOperationId() },
			);
			Object.assign(host.controls, { appendFailure });
			const publication = await publishGalleryDispatch(client, unrelated, "Unrelated version");
			expect(publication.registry.status).toBe(registry);
			const installed = join(lastRoot(roots).versionPath(publication.version.ref), "installed.json");
			await chmod(installed, 0o644);
			try {
				await session.prompt(inspectionCommand(binding));
				expect(notifications).toStrictEqual([{ message: "Application data: missing", type: "info" }]);
			} finally {
				await chmod(installed, 0o600);
				value.unsubscribe();
			}
		},
	);

	it.each([
		{
			origin: "current",
			change: () => {},
			diagnosticCount: 1,
			notices: [{ message: "Application data could not be inspected.", type: "error" }],
		},
		{
			origin: "revoked",
			change: (manager: Readonly<Pick<SessionManager, "branch">>, anchor: string) => {
				manager.branch(anchor);
			},
			diagnosticCount: 0,
			notices: [],
		},
	])(
		"keeps paired app data and final scan failures private ($origin origin)",
		async ({ change, diagnosticCount, notices }) => {
			const scanIoFailure = new Error("Private final scan failure");
			const { locks, watchInspection, reading, fail } = pauseFailingAuthorityScan();
			const value = await fixture({
				storeOptions: { locks },
			});
			const { host, roots } = value;
			const { session } = host.runtime;
			const notifications = await observeTui(session, value.ui);
			const anchor = session.sessionManager.appendCustomEntry("Before application data authoring", {});
			const { binding } = await publishForInspection(host);
			const root = lastRoot(roots);
			await seedInspectionData(root, binding);
			appDataEvidence(root, binding.artefactId).damage();
			const [failed] = await Promise.allSettled([new AppDataStore(root).inspect(binding.artefactId, () => {})]);
			assert.equal(failed.status, "rejected");
			assert.ok(failed.reason instanceof StorageRecordError);
			const readFailure: StorageRecordError = failed.reason;
			watchInspection(root);
			const running = session.prompt(inspectionCommand(binding));

			try {
				await Promise.race([reading, running.then(() => assert.fail("The final scan did not pause"))]);
				await expect(root.locks.probe(join(root.paths.locks, "operations.lock"))).resolves.toBe("held");
				change(session.sessionManager, anchor);
			} finally {
				fail(scanIoFailure);
				await running;
			}

			expect({
				notifications,
				messages: value.messages,
				errors: host.errors,
				diagnostics: host.diagnostics.map((error) => ({
					type: error.constructor,
					cause: error.cause,
					failures: Object.getOwnPropertyDescriptor(error, "errors")?.value as unknown,
				})),
			}).toStrictEqual({
				notifications: notices,
				messages: [],
				errors: [],
				diagnostics: Array.from({ length: diagnosticCount }, () => ({
					type: AggregateError,
					cause: readFailure,
					failures: [readFailure, scanIoFailure],
				})),
			});
			value.unsubscribe();
		},
	);

	it("rejects app data inspection of both generations while a committed checkout is unrecorded after reload", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host, roots } = value;
		const { client, binding, version } = await publishForInspection(host);
		const { incarnation } = await seedInspectionData(lastRoot(roots), binding);
		host.controls.appendFailure = new Error("Leave the committed checkout unrecorded");
		const checkout = await client.checkout(
			{ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
			{ operationId: newOperationId() },
		);
		expect(checkout.registry).toStrictEqual({
			status: "pending",
			recordId: checkout.registry.recordId,
			reason: "append-failed",
		});
		await host.runtime.session.reload();
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const before = {
			branch: structuredClone(session.sessionManager.getBranch()),
			appends: structuredClone(host.appendCalls),
		};
		await session.prompt(inspectionCommand(binding));
		await session.prompt(inspectionCommand(checkout.binding));
		const denied = { message: "Application data is not authorised for the exact version and binding", type: "error" };
		expect({ notifications, branch: session.sessionManager.getBranch(), appends: host.appendCalls }).toStrictEqual({
			notifications: [denied, denied],
			...before,
		});
		await host.active().connect("artefact-tool").reconcile(checkout.operationId);
		await session.prompt(inspectionCommand(checkout.binding));
		expect(notifications).toStrictEqual([
			denied,
			denied,
			{
				message: `Application data: present\nDocuments: 1\nIncarnation: ${incarnation}\nRevision: 1`,
				type: "info",
			},
		]);
		value.unsubscribe();
	});

	it.each(["projection", "pre-read scan"] as const)(
		"inspects the still-selected version during publication through a second binding (%s proof)",
		async (proof) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const fence = pauseAppDataFence("read");
			const value = await fixture({ storeOptions: { locks: fence.locks } });
			const { host, roots } = value;
			const { session } = host.runtime;
			const notifications = await observeTui(session, value.ui);
			const { binding, version } = await publishForInspection(host);
			const root = lastRoot(roots);
			const { incarnation } = await seedInspectionData(root, binding);
			const other = await fixture({ storageRoot: root.path });
			const client = other.host.active().connect("artefact-tool");
			const { binding: attached } = await client.attach(
				{ mode: "reference", ref: version.ref, feedback: "pi" },
				{ operationId: newOperationId() },
			);
			const branch = structuredClone(session.sessionManager.getBranch());
			const data = appDataEvidence(root, binding.artefactId);
			const before = data.read();
			const selection = pauseSelectionProof(root, proof);
			fence.pause(join(root.paths.locks, `app-data-${binding.artefactId}.lock`));
			const running = session.prompt(inspectionCommand(binding));
			const work: { publishing?: ReturnType<typeof publishGalleryDispatch> } = {};
			const observed: { selectionFence?: LockState; appDataRead?: string } = {};
			try {
				await expect(
					Promise.race([
						selection.checking.then(() => "checking"),
						fence.paused.then(() => "app data reached before the selected version check"),
						running.then(() => "finished"),
					]),
				).resolves.toBe("checking");
				const selectionFence = await root.locks.probe(join(root.paths.locks, "operations.lock"));
				observed.selectionFence = selectionFence;
				const publishing = publishGalleryDispatch(client, attached, "Cooperative successor");
				work.publishing = publishing;
				void Promise.allSettled([publishing]);
				const beforeSelectionResume = { free: publishing, held: Promise.resolve() };
				await beforeSelectionResume[selectionFence];
				selection.resume();
				observed.appDataRead = await Promise.race([fence.paused.then(() => "paused"), running.then(() => "finished")]);
				const latest = await publishing;
				expect({ ref: latest.version.ref, registry: latest.registry.status }).toStrictEqual({
					ref: { ...version.ref, version: 2 },
					registry: "recorded",
				});
			} finally {
				selection.resume();
				fence.resume();
				await Promise.all([running, work.publishing]);
			}
			expect({
				...observed,
				notifications,
				branch: session.sessionManager.getBranch(),
				state: data.read(),
				messages: value.messages,
				errors: host.errors,
			}).toStrictEqual({
				selectionFence: "held",
				appDataRead: "paused",
				notifications: [
					{
						message: `Application data: present\nDocuments: 1\nIncarnation: ${incarnation}\nRevision: 1`,
						type: "info",
					},
				],
				branch,
				state: before,
				messages: [],
				errors: [],
			});
			other.unsubscribe();
			value.unsubscribe();
		},
	);

	it.each(inspectionDataStates)("denies app data after second-runtime checkout ($data)", async ({ prepare }) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const fence = pauseAppDataFence("read");
		const value = await fixture({ storeOptions: { locks: fence.locks }, persistent: true });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, version } = await publishForInspection(host);
		// Pi flushes the file at the first conversation message.
		session.sessionManager.appendMessage({ role: "user", content: "Persist the inspection branch", timestamp: 0 });
		const path = session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		const root = lastRoot(roots);
		await prepare(root, binding);
		const other = await fixture({
			storageRoot: root.path,
			initialManager: (cwd, sessionDir) => SessionManager.open(path, sessionDir, cwd),
		});
		other.host.controls.persistentAppendFailure = new Error("Leave the second runtime's checkout unrecorded");
		const otherClient = other.host.active().connect("artefact-tool");
		const branch = structuredClone(session.sessionManager.getBranch());
		fence.pause(join(root.paths.locks, `app-data-${binding.artefactId}.lock`));
		const running = session.prompt(inspectionCommand(binding));
		try {
			await expect(Promise.race([fence.paused.then(() => "paused"), running.then(() => "finished")])).resolves.toBe(
				"paused",
			);
			const checkout = await otherClient.checkout(
				{ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
				{ operationId: newOperationId() },
			);
			expect(checkout.binding.generation).not.toBe(binding.generation);
			expect(checkout.registry).toStrictEqual({
				status: "pending",
				recordId: checkout.registry.recordId,
				reason: "append-failed",
			});
		} finally {
			fence.resume();
			await running;
		}
		expect({
			notifications,
			branch: session.sessionManager.getBranch(),
			messages: value.messages,
			errors: host.errors,
		}).toStrictEqual({
			notifications: [
				{ message: "Application data is not authorised for the exact version and binding", type: "error" },
			],
			branch,
			messages: [],
			errors: [],
		});
		other.unsubscribe();
		value.unsubscribe();
	});

	it.each([
		{ outcome: "resolved", failure: undefined },
		{ outcome: "rejected", failure: new Error("Late storage failure") },
	])("silently settles a $outcome app data projection after Pi reload", async ({ failure }) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { createProjector, entered, revoked, resume } = pauseInspectionProjection();
		const value = await fixture({ composition: { createProjector } });
		const { host } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding } = await publishForInspection(host);
		const running = session.prompt(inspectionCommand(binding));
		let reload: Promise<unknown> = Promise.resolve();
		try {
			await expect(Promise.race([entered.then(() => "paused"), running.then(() => "finished")])).resolves.toBe(
				"paused",
			);
			reload = session.reload();
			await expect(Promise.race([revoked.then(() => "revoked"), reload.then(() => "reloaded")])).resolves.toBe(
				"revoked",
			);
		} finally {
			resume(failure);
			await Promise.all([running, reload]);
		}
		expect({ notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("drains artefact directory admission when app data inspection is revoked", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { inspection, artefactDirectoryIo, paused, resume, reads, drained } = pauseBindingDirectoryAdmission();
		const value = await fixture({ composition: { appDataInspection: { directoryIo: artefactDirectoryIo } } });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const fence = join(root.paths.locks, "operations.lock");
		const running = inspection.run(true, () => session.prompt(inspectionCommand(binding)));
		let rebuilt = Promise.resolve();
		try {
			await expect(Promise.race([paused.promise.then(() => "paused"), running.then(() => "finished")])).resolves.toBe(
				"paused",
			);
			rebuilt = host.active().rebuild();
			expect(client.signal.aborted).toBe(false);
			expect(drained()).toBe(false);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
		} finally {
			resume.resolve();
			await Promise.all([running, rebuilt]);
		}
		await expect(root.locks.probe(fence)).resolves.toBe("free");
		expect({ reads, drained: drained(), notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			reads: [root.path, root.paths.artefacts],
			drained: true,
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("drains the binding advance query before releasing the fence on app data revocation", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const { inspection, reading, resumeRead, closing, resumeClose, reads, drained } = pauseBindingRead(
			root,
			"advances",
		);
		const fence = join(root.paths.locks, "operations.lock");
		const running = inspection.run(true, () => session.prompt(inspectionCommand(binding)));
		let rebuilt = Promise.resolve();
		try {
			await expect(Promise.race([reading.promise.then(() => "reading"), running.then(() => "finished")])).resolves.toBe(
				"reading",
			);
			rebuilt = host.active().rebuild(true);
			expect(client.signal.aborted).toBe(true);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
			resumeRead.resolve();
			await expect(Promise.race([closing.promise.then(() => "closing"), running.then(() => "finished")])).resolves.toBe(
				"closing",
			);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
		} finally {
			resumeRead.resolve();
			resumeClose.resolve();
			await Promise.all([running, rebuilt]);
		}
		expect({ reads, drained }).toStrictEqual({ reads: ["advances"], drained: ["advances"] });
		await expect(root.locks.probe(fence)).resolves.toBe("free");
		expect({ notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("drains the initial projection version check under its fence on app data inspection revocation", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const fence = join(root.paths.locks, "operations.lock");
		const selection = pauseSelectionProof(root, "projection");
		const running = session.prompt(inspectionCommand(binding));
		let rebuilt = Promise.resolve();
		try {
			await expect(
				Promise.race([selection.checking.then(() => "checking"), running.then(() => "finished")]),
			).resolves.toBe("checking");
			rebuilt = host.active().rebuild();
			expect(client.signal.aborted).toBe(false);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
		} finally {
			selection.resume();
			await Promise.all([running, rebuilt]);
		}
		await expect(root.locks.probe(fence)).resolves.toBe("free");
		expect({ proofs: selection.proofs, notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			proofs: ["projection"],
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("drains the initial projection receipt batch on app data inspection revocation", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const { inspection, reading, resumeRead, closing, resumeClose, reads, drained } = pauseBindingRead(
			root,
			"projection",
		);
		const fence = join(root.paths.locks, "operations.lock");
		const running = inspection.run(true, () => session.prompt(inspectionCommand(binding)));
		let rebuilt = Promise.resolve();
		try {
			await expect(Promise.race([reading.promise.then(() => "reading"), running.then(() => "finished")])).resolves.toBe(
				"reading",
			);
			rebuilt = host.active().rebuild();
			expect(client.signal.aborted).toBe(false);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
			resumeRead.resolve();
			await expect(Promise.race([closing.promise.then(() => "closing"), running.then(() => "finished")])).resolves.toBe(
				"closing",
			);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
		} finally {
			resumeRead.resolve();
			resumeClose.resolve();
			await Promise.all([running, rebuilt]);
		}
		await expect(root.locks.probe(fence)).resolves.toBe("free");
		expect({ reads, drained, notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			reads: [["create", "publish"]],
			drained: [["create", "publish"]],
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("cancels a queued app data inspection on same-branch rebuild without aborting an in-flight client read", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const native = new KernelLocks();
		const beforeAcquire = new Map<string, (signal?: Readonly<AbortSignal>) => void | Promise<void>>();
		const locks: KernelLockProvider = {
			probe: (path) => native.probe(path),
			acquire: async (path, options) => {
				const pause = beforeAcquire.get(path);
				beforeAcquire.delete(path);
				await pause?.(options?.signal);
				return native.acquire(path, options);
			},
		};
		const value = await fixture({ storeOptions: { locks } });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, version, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const { artefactId } = binding;
		const dataPath = join(root.paths.locks, `app-data-${artefactId}.lock`);
		const held = await native.acquire(dataPath);
		const inspectionWait = Promise.withResolvers<Readonly<AbortSignal> | undefined>();
		const query = pauseVersionPage(root);
		beforeAcquire.set(dataPath, inspectionWait.resolve);
		const clientRead = client.versions({ artefactId });
		const clientOutcome = Promise.allSettled([clientRead]);
		const running = session.prompt(inspectionCommand(binding));
		try {
			await expect(Promise.race([query.entered.then(() => "waiting"), clientOutcome])).resolves.toBe("waiting");
			await expect(
				Promise.race([inspectionWait.promise.then(() => "waiting"), running.then(() => "finished")]),
			).resolves.toBe("waiting");
			const signal = await inspectionWait.promise;
			expect(signal?.aborted).toBe(false);
			await host.active().rebuild();
			expect({ inspection: signal?.aborted, client: client.signal.aborted }).toStrictEqual({
				inspection: true,
				client: false,
			});
			await running;
			await expect(native.probe(dataPath)).resolves.toBe("held");
		} finally {
			query.resume();
			await held.close();
			await Promise.all([running, clientOutcome]);
		}
		await expect(clientOutcome).resolves.toStrictEqual([{ status: "fulfilled", value: { items: [version] } }]);
		expect({ notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("silently settles rejected app data pre-read work after a same-branch rebuild", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { createProjector, entered, resume } = pauseInspectionProjection();
		const value = await fixture({ composition: { createProjector } });
		const { host } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client } = await publishForInspection(host);
		const branch = structuredClone(session.sessionManager.getBranch());
		const running = session.prompt(inspectionCommand(binding));
		try {
			await expect(Promise.race([entered.then(() => "paused"), running.then(() => "finished")])).resolves.toBe(
				"paused",
			);
			await host.active().rebuild();
		} finally {
			resume(new Error("Late binding read failure"));
			await running;
		}
		expect({
			notifications,
			branch: session.sessionManager.getBranch(),
			aborted: client.signal.aborted,
			messages: value.messages,
			errors: host.errors,
		}).toStrictEqual({ notifications: [], branch, aborted: false, messages: [], errors: [] });
		value.unsubscribe();
	});

	it("reports a same-branch app data projection error as storage failure, not command usage", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding } = await publishForInspection(host);
		session.sessionManager.appendCustomEntry(PUBLICATION_REFERENCE_TYPE, {});
		await session.prompt(inspectionCommand(binding));
		expect({ notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			notifications: [{ message: "Application data could not be inspected.", type: "error" }],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("shows local app data usage for a malformed selection immediately after a publication append", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		await publishForInspection(host);
		const before = {
			branch: structuredClone(session.sessionManager.getBranch()),
			appends: structuredClone(host.appendCalls),
		};
		await session.prompt("/artefacts data {}");
		expect({ notifications, branch: session.sessionManager.getBranch(), appends: host.appendCalls }).toStrictEqual({
			notifications: [
				{
					message:
						"Use /artefacts data <JSON object with bindingId, expectedBindingGeneration and ref {artefactId, version}>.",
					type: "error",
				},
			],
			...before,
		});
		value.unsubscribe();
	});

	it("opens a data removal review only when consent is needed", async () => {
		const operationId = newOperationId();
		const reviews: Parameters<AppDataRemovalPresentation["confirm"]>[0]["display"][] = [];
		const dialogChoices: { choices: string[]; kind: string | undefined }[] = [];
		const value = await fixture({
			composition: { appDataRemoval: { newOperationId: () => operationId } },
			presentAppDataRemoval: async (request) => {
				request.requireCurrent();
				await request.admitForm(() => {
					reviews.push(request.display);
				}, request.signal);
				return "approved";
			},
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui, (_title, choices, options) => {
			dialogChoices.push({ choices, kind: options?.blockedKind });
			const closed = Promise.withResolvers<string>();
			assert.ok(options?.signal);
			options.signal.addEventListener(
				"abort",
				() => {
					closed.resolve("dialog dismissed");
				},
				{ once: true },
			);
			return closed.promise;
		});
		const { binding, draft, version } = await publishForInspection(host);
		const root = lastRoot(roots);
		const evidence = appDataEvidence(root, binding.artefactId);
		await session.prompt(removalCommand(binding));
		const { incarnation, revision } = await seedInspectionData(root, binding);
		const receipt = { operationId, incarnation, revision, documentCount: 1 };
		const before = {
			state: evidence.read(),
			branch: structuredClone(session.sessionManager.getBranch()),
			appends: structuredClone(host.appendCalls),
		};
		await session.prompt(removalCommand(binding, "invalid"));
		await session.prompt(removalCommand({ ...binding, generation: draft.generation }, operationId));
		expect(evidence.read()).toBe(before.state);
		expect({ reviews, dialogChoices }).toStrictEqual({ reviews: [], dialogChoices: [] });
		await session.prompt(removalCommand(binding));
		const next = await seedInspectionData(root, binding);
		const secondId = newOperationId();
		const recreated = evidence.read();
		expect(recreated).not.toBe(before.state);
		await session.prompt(removalCommand(binding, operationId));
		expect(evidence.read()).toBe(recreated);
		await session.prompt(removalCommand(binding, secondId));
		expect({
			retainedValue: evidence.read().includes("private-value"),
			state: await new AppDataStore(root).inspect(binding.artefactId, () => {}),
			branch: session.sessionManager.getBranch(),
			appends: host.appendCalls,
			errors: host.errors,
			messages: value.messages,
			dialogChoices,
			reviews,
			notifications,
		}).toStrictEqual({
			...before,
			state: undefined,
			retainedValue: false,
			errors: [],
			messages: [],
			dialogChoices: [operationId, secondId].map(() => ({ choices: ["Cancel removal"], kind: "permission" })),
			reviews: [operationId, secondId].map((id) => ({
				operationId: id,
				selection: { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
			})),
			notifications: [
				{ message: "Application data: missing; nothing removed", type: "info" },
				{
					message:
						"Use /artefacts data-remove <JSON object with bindingId, expectedBindingGeneration, ref {artefactId, version}, and optional operationId>.",
					type: "error",
				},
				{ message: "Application data is not authorised for the exact version and binding", type: "error" },
				removalReceiptNotice("Application data removed.", receipt),
				removalReceiptNotice("Application data removal already committed for this operation.", receipt),
				removalReceiptNotice("Application data removed.", {
					operationId: secondId,
					incarnation: next.incarnation,
					revision: next.revision,
					documentCount: 1,
				}),
			],
		});
		value.unsubscribe();
	});

	it.each([
		{
			source: "browser opener",
			open: (failure: Readonly<Error>) => Promise.reject(failure),
			close: () => Promise.resolve(),
			beforeCancel: (closing: Promise<void>) => closing,
		},
		{
			source: "listener close",
			open: () => Promise.resolve(),
			close: (failure: Readonly<Error>) => Promise.reject(failure),
			beforeCancel: () => Promise.resolve(),
		},
	])(
		"reports a removal presenter failure from the $source despite Pi cancellation",
		async ({ open: openBrowser, close, beforeCancel }) => {
			const opened = Promise.withResolvers<Readonly<AbortSignal>>();
			const closing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const selector = Promise.withResolvers<string>();
			const failure = new AppDataAuthorityError();
			let capability = 0;
			const value = await fixture({
				presentAppDataRemoval: (request) =>
					presentRemovalApproval(request, {
						capability: () => String(++capability).padStart(64, "0"),
						monotonicNow: () => 0,
						scheduleExpiry: () => () => {},
						listen: () =>
							Promise.resolve({
								origin: "http://127.0.0.1:54321",
								close: async () => {
									closing.resolve();
									await release.promise;
									await close(failure);
								},
							}),
						open: () => {
							opened.resolve(request.signal);
							return openBrowser(failure);
						},
					}),
			});
			const { host, roots } = value;
			const { session } = host.runtime;
			const notifications = await observeTui(session, value.ui, () => selector.promise);
			const { binding } = await publishForInspection(host);
			const root = lastRoot(roots);
			await seedInspectionData(root, binding);
			const evidence = appDataEvidence(root, binding.artefactId);
			const before = evidence.read();
			const pending = session.prompt(removalCommand(binding));
			try {
				const ended = (async () => {
					await pending;
					assert.fail("Removal ended before the presenter finished draining");
				})();
				const signal = await Promise.race([opened.promise, ended]);
				await Promise.race([beforeCancel(closing.promise), ended]);
				const cancelled = Promise.withResolvers<void>();
				const listener = addAbortListener(signal, () => {
					cancelled.resolve();
				});
				try {
					selector.resolve("Cancel removal");
					await Promise.race([cancelled.promise, ended]);
				} finally {
					listener[Symbol.dispose]();
				}
				await Promise.race([closing.promise, ended]);
				release.resolve();
				await pending;
				expect({ notifications, state: evidence.read(), errors: host.errors }).toStrictEqual({
					notifications: [{ message: failure.message, type: "error" }],
					state: before,
					errors: [],
				});
			} finally {
				selector.resolve("Cancel removal");
				release.resolve();
				await pending;
				value.unsubscribe();
			}
		},
	);

	it("delivers a real presenter expiry after selector failure and diagnoses a detached opener after delivery", async () => {
		const opened = Promise.withResolvers<Readonly<AbortSignal>>();
		const handoff = Promise.withResolvers<void>();
		const expiry = Promise.withResolvers<() => void>();
		const closing = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const selector = Promise.withResolvers<string>();
		let capability = 0;
		let now = 0;
		const value = await fixture({
			presentAppDataRemoval: (request) =>
				presentRemovalApproval(request, {
					capability: () => String(++capability).padStart(64, "0"),
					monotonicNow: () => now,
					scheduleExpiry: (expire, delayMs) => {
						expiry.resolve(() => {
							now += delayMs;
							expire();
						});
						return () => {};
					},
					listen: () =>
						Promise.resolve({
							origin: "http://127.0.0.1:54321",
							close: () => {
								closing.resolve();
								return closed.promise;
							},
						}),
					open: () => {
						opened.resolve(request.signal);
						return handoff.promise;
					},
				}),
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const notices = await observeTui(session, value.ui, () => selector.promise);
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const evidence = appDataEvidence(root, binding.artefactId);
		const before = evidence.read();
		const pending = session.prompt(removalCommand(binding));
		try {
			const ended = (async () => {
				await pending;
				assert.fail("Removal ended before listener disposal");
			})();
			const signal = await Promise.race([opened.promise, ended]);
			(await expiry.promise)();
			await Promise.race([closing.promise, ended]);
			const aborted = Promise.withResolvers<void>();
			const failure = new Error("Private selector failure after expiry");
			const listener = addAbortListener(signal, () => {
				aborted.resolve();
			});
			try {
				selector.reject(failure);
				await Promise.race([aborted.promise, ended]);
			} finally {
				listener[Symbol.dispose]();
			}
			closed.resolve();
			await pending;
			const replacement = await observeTui(session, value.ui);
			const opener = new Error("Private opener failure after delivery");
			handoff.reject(opener);
			await Promise.allSettled([handoff.promise]);
			expect({
				notices,
				replacement,
				diagnostics: host.diagnostics,
				errors: host.errors,
				state: evidence.read(),
			}).toStrictEqual({
				notices: [{ message: "Application data removal review expired; nothing removed.", type: "info" }],
				replacement: [],
				diagnostics: [failure, opener],
				errors: [],
				state: before,
			});
		} finally {
			selector.resolve("Cancel removal");
			handoff.resolve();
			closed.resolve();
			await pending;
			value.unsubscribe();
		}
	});

	it.each([
		{
			ui: "current",
			switchUi: () => {},
			notices: [{ message: "Application data could not be removed.", type: "error" }],
		},
		{
			ui: "replaced",
			switchUi: (replace: () => void) => {
				replace();
			},
			notices: [],
		},
	])("diagnoses the real presenter opener and disposal aggregate with a $ui TUI", async ({ switchUi, notices }) => {
		const opener = new Error("Private opener failure");
		const disposal = new Error("Private disposal failure");
		const closing = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const selector = Promise.withResolvers<string>();
		const redactedDiagnostics: string[] = [];
		let capability = 0;
		const value = await fixture({
			composition: {
				appDataRemoval: {
					onDiagnostic: () => {
						redactedDiagnostics.push("internal removal diagnostic");
					},
				},
			},
			presentAppDataRemoval: (request) =>
				presentRemovalApproval(request, {
					capability: () => String(++capability).padStart(64, "0"),
					monotonicNow: () => 0,
					scheduleExpiry: () => () => {},
					listen: () =>
						Promise.resolve({
							origin: "http://127.0.0.1:54321",
							close: async () => {
								closing.resolve();
								await closed.promise;
								throw disposal;
							},
						}),
					open: () => Promise.reject(opener),
				}),
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const dismissing = Promise.withResolvers<void>();
		const original = await observeTui(session, value.ui, (_title, _choices, options) => {
			assert.ok(options?.signal);
			const listener = addAbortListener(options.signal, () => {
				dismissing.resolve();
			});
			return selector.promise.finally(() => {
				listener[Symbol.dispose]();
			});
		});
		const replacement: string[] = [];
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const evidence = appDataEvidence(root, binding.artefactId);
		const before = evidence.read();
		const pending = session.prompt(removalCommand(binding));
		try {
			await Promise.race([closing.promise, pending.then(() => assert.fail("Removal ended before listener disposal"))]);
			switchUi(() => {
				session.extensionRunner.setUIContext(
					{
						...value.ui(),
						select: () => assert.fail("Unexpected second selector"),
						notify: (message) => {
							replacement.push(message);
						},
					},
					"tui",
				);
			});
			closed.resolve();
			await Promise.race([dismissing.promise, pending.then(() => assert.fail("Removal ended before dismissal"))]);
			expect({ original, replacement }).toStrictEqual({ original: [], replacement: [] });
			selector.resolve("Cancel removal");
			await pending;
			const [aggregate] = host.diagnostics;
			assert.ok(aggregate instanceof AggregateError);
			expect({
				original,
				replacement,
				count: host.diagnostics.length,
				causes: aggregate.errors,
				cause: aggregate.cause,
				redactedDiagnostics,
				errors: host.errors,
				state: evidence.read(),
			}).toStrictEqual({
				original: notices,
				replacement: [],
				count: 1,
				causes: [opener, disposal],
				cause: opener,
				redactedDiagnostics: ["internal removal diagnostic"],
				errors: [],
				state: before,
			});
		} finally {
			selector.resolve("Cancel removal");
			closed.resolve();
			await pending;
			value.unsubscribe();
		}
	});

	const browserDrainFailure = new AppDataAuthorityError();

	it.each([
		{ outcome: "cancelled", finish: () => "cancelled" as const, expectedNotices: [] },
		{
			outcome: "expired",
			finish: () => "expired" as const,
			expectedNotices: [{ message: "Application data removal review expired; nothing removed.", type: "info" }],
		},
		{
			outcome: "failed",
			finish: () => {
				throw browserDrainFailure;
			},
			expectedNotices: [{ message: browserDrainFailure.message, type: "error" }],
		},
	])(
		"diagnoses an independent selector rejection without replacing browser outcome $outcome",
		async ({ finish, expectedNotices }) => {
			const closing = Promise.withResolvers<Readonly<AbortSignal>>();
			const release = Promise.withResolvers<void>();
			const selector = Promise.withResolvers<string>();
			const redactedDiagnostics: string[] = [];
			const value = await fixture({
				composition: {
					appDataRemoval: {
						onDiagnostic: () => {
							redactedDiagnostics.push("internal removal diagnostic");
						},
					},
				},
				presentAppDataRemoval: async (request) => {
					closing.resolve(request.signal);
					await release.promise;
					return finish();
				},
			});
			const { host, roots } = value;
			const { session } = host.runtime;
			const notices = await observeTui(session, value.ui, () => selector.promise);
			const { binding } = await publishForInspection(host);
			const root = lastRoot(roots);
			await seedInspectionData(root, binding);
			const evidence = appDataEvidence(root, binding.artefactId);
			const before = evidence.read();
			const pending = session.prompt(removalCommand(binding));
			try {
				const ended = (async () => {
					await pending;
					assert.fail("Removal ended before the browser drained");
				})();
				const signal = await Promise.race([closing.promise, ended]);
				const cancelled = Promise.withResolvers<void>();
				const listener = addAbortListener(signal, () => {
					cancelled.resolve();
				});
				const failure = new Error("Private selector failure during browser drainage");
				try {
					selector.reject(failure);
					await Promise.race([cancelled.promise, ended]);
				} finally {
					listener[Symbol.dispose]();
				}
				release.resolve();
				await pending;
				expect({
					notices,
					typed: host.diagnostics,
					redactedDiagnostics,
					state: evidence.read(),
					errors: host.errors,
				}).toStrictEqual({
					notices: expectedNotices,
					typed: [failure],
					redactedDiagnostics: ["internal removal diagnostic"],
					state: before,
					errors: [],
				});
			} finally {
				selector.resolve("Cancel removal");
				release.resolve();
				await pending;
				value.unsubscribe();
			}
		},
	);

	it.each([
		{
			phase: "before browser approval",
			committed: false,
			advance: (reviewing: Promise<Readonly<AbortSignal>>) => reviewing,
			retry: () => Promise.resolve(),
			retryNotices: [],
		},
		{
			phase: "while the proven commit drains",
			committed: true,
			advance: async (
				reviewing: Promise<Readonly<AbortSignal>>,
				approve: () => void,
				fence: Promise<Readonly<AbortSignal>>,
			) => {
				await reviewing;
				approve();
				return fence;
			},
			retry: (invoke: () => Promise<void>) => invoke(),
			retryNotices: [{ message: "Application data removal already committed for this operation.", type: "info" }],
		},
	])(
		"diagnoses the original removal selector rejection once $phase",
		async ({ committed, advance, retry, retryNotices }) => {
			const fence = controlStandaloneRemovalFence("after commit");
			const reviewing = Promise.withResolvers<Readonly<AbortSignal>>();
			const approve = Promise.withResolvers<void>();
			const selector = Promise.withResolvers<string>();
			const redactedDiagnostics: string[] = [];
			const value = await fixture({
				storeOptions: { locks: fence.locks },
				composition: {
					appDataRemoval: {
						onDiagnostic: () => {
							redactedDiagnostics.push("internal removal diagnostic");
						},
					},
				},
				presentAppDataRemoval: async (request) => {
					await request.admitForm(() => {}, request.signal);
					reviewing.resolve(request.signal);
					await approve.promise;
					return "approved";
				},
			});
			const { host, roots } = value;
			const { session } = host.runtime;
			const original = await observeTui(session, value.ui, () => selector.promise);
			const { binding } = await publishForInspection(host);
			const root = lastRoot(roots);
			const { incarnation, revision } = await seedInspectionData(root, binding);
			const operationId = newOperationId();
			const receipt = { operationId, incarnation, revision, documentCount: 1 };
			const evidence = appDataEvidence(root, binding.artefactId);
			const state = evidence.read();
			const plan = removalCommand(binding, operationId);
			const pending = session.prompt(plan);
			try {
				const ended = (async () => {
					await pending;
					assert.fail("Removal did not reach the controlled phase");
				})();
				const signal = await Promise.race([advance(reviewing.promise, approve.resolve, fence.entered), ended]);
				expect(evidence.read() === state).toBe(!committed);
				const replacement: { readonly message: string; readonly type: string | undefined }[] = [];
				session.extensionRunner.setUIContext(
					{
						...value.ui(),
						select: () => assert.fail("Unexpected second selector"),
						notify: (message, type) => {
							replacement.push({ message, type });
						},
					},
					"tui",
				);
				const failure = new Error("The original Pi removal selector failed");
				const cancelled = Promise.withResolvers<void>();
				const listener = addAbortListener(signal, () => {
					cancelled.resolve();
				});
				try {
					selector.reject(failure);
					await Promise.race([cancelled.promise, ended]);
				} finally {
					listener[Symbol.dispose]();
				}
				approve.resolve();
				fence.resume();
				await pending;
				expect({
					original,
					replacement,
					typed: host.diagnostics,
					redactedDiagnostics,
					errors: host.errors,
				}).toStrictEqual({
					original: [],
					replacement: [],
					typed: [failure],
					redactedDiagnostics: ["internal removal diagnostic"],
					errors: [],
				});
				await retry(() => session.prompt(plan));
				expect(replacement).toStrictEqual(retryNotices.map(({ message }) => removalReceiptNotice(message, receipt)));
				expect(evidence.read() === state).toBe(!committed);
			} finally {
				selector.resolve("Cancel removal");
				approve.resolve();
				fence.resume();
				await pending;
				value.unsubscribe();
			}
		},
	);

	it("reports and replays the exact removal receipt after publication through another binding advances the head", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const fence = controlStandaloneRemovalFence();
		const dismissing = Promise.withResolvers<void>();
		const selector = Promise.withResolvers<string>();
		const reviewIds: OperationId[] = [];
		const value = await fixture({
			persistent: true,
			storeOptions: { locks: fence.locks },
			presentAppDataRemoval: async (request) => {
				await request.admitForm(() => {
					reviewIds.push(request.display.operationId);
				}, request.signal);
				return "approved";
			},
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const notices = await observeTui(session, value.ui, (_title, _choices, options) => {
			assert.ok(options?.signal);
			const listener = addAbortListener(options.signal, () => {
				dismissing.resolve();
			});
			return selector.promise.finally(() => {
				listener[Symbol.dispose]();
			});
		});
		const { client, binding, version } = await publishForInspection(host);
		const root = lastRoot(roots);
		session.sessionManager.appendMessage({
			role: "user",
			content: "Persist the original removal session",
			timestamp: 0,
		});
		const sessionFile = session.sessionManager.getSessionFile();
		assert.ok(sessionFile !== undefined);
		const inherited = await fixture({
			storageRoot: root.path,
			initialManager: (cwd, sessionDir) => SessionManager.forkFrom(sessionFile, cwd, sessionDir),
		});
		const inheritedNotices = await observeTui(inherited.host.runtime.session, inherited.ui);
		const [adopted] = await inherited.host.active().connect("artefact-tool").bindings();
		assert.ok(adopted);
		assert.notEqual(adopted.id, binding.id);
		const other = await fixture({ storageRoot: root.path });
		const foreignNotices = await observeTui(other.host.runtime.session, other.ui);
		const publisher = other.host.active().connect("artefact-tool");
		const { binding: attached } = await publisher.attach(
			{ mode: "reference", ref: version.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const { incarnation, revision } = await seedInspectionData(root, binding);
		const evidence = appDataEvidence(root, binding.artefactId);
		const operationId = newOperationId();
		const plan = removalCommand(binding, operationId);
		const releaseFailure = new Error("Data fence close failed after committed removal");
		fence.failRelease(releaseFailure);
		const pending = session.prompt(plan);
		try {
			await Promise.race([dismissing.promise, pending.then(() => assert.fail("Pi did not reach terminal drainage"))]);
			const appendFailure = new Error("Leave the successor publication unrecorded");
			other.host.controls.persistentAppendFailure = appendFailure;
			const latest = await publishGalleryDispatch(publisher, attached, "Successor during removal delivery");
			expect({
				ref: latest.version.ref,
				registry: latest.registry,
				notices,
				originDiagnostics: host.diagnostics,
				publisherDiagnostics: other.host.diagnostics,
			}).toStrictEqual({
				ref: { ...version.ref, version: 2 },
				registry: { status: "pending", recordId: latest.registry.recordId, reason: "append-failed" },
				notices: [],
				originDiagnostics: [releaseFailure],
				publisherDiagnostics: [new PiRegistryAttemptError("append", appendFailure)],
			});
			await seedInspectionData(root, binding);
			const recreated = evidence.read();
			selector.resolve("dialog dismissed");
			await pending;
			await session.prompt(plan);
			await session.prompt(removalCommand(binding, newOperationId()));
			await session.prompt(removalCommand(binding));
			await inherited.host.runtime.session.prompt(plan);
			await inherited.host.runtime.session.prompt(removalCommand(adopted, operationId));
			await other.host.runtime.session.prompt(plan);
			await client.checkout(
				{ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: latest.version.ref },
				{ operationId: newOperationId() },
			);
			await session.prompt(plan);
			const receipt = { operationId, incarnation, revision, documentCount: 1 };
			const denied = { message: new AppDataAuthorityError().message, type: "error" };
			expect({
				notices,
				reviewIds,
				inheritedNotices,
				foreignNotices,
				state: evidence.read(),
				messages: value.messages,
				errors: host.errors,
			}).toStrictEqual({
				notices: [
					removalReceiptNotice("Application data removed.", receipt),
					removalReceiptNotice("Application data removal already committed for this operation.", receipt),
					denied,
					denied,
					denied,
				],
				reviewIds: [operationId],
				inheritedNotices: [denied, denied],
				foreignNotices: [denied],
				state: recreated,
				messages: [],
				errors: [],
			});
		} finally {
			selector.resolve("dialog dismissed");
			await pending;
			inherited.unsubscribe();
			other.unsubscribe();
			value.unsubscribe();
		}
	});

	it.each(standaloneRemovalReviewOutcomes)("standalone removal: $name", async (outcome) => {
		const { decide, dismissSelector, expected, pause } = outcome;
		const launch = Promise.withResolvers<unknown>();
		const selector = Promise.withResolvers<string | undefined>();
		const dialog = Promise.withResolvers<{ readonly choices: readonly string[]; readonly signal: AbortSignal }>();
		let dialogs = 0;
		const cancel = () => {
			selector.resolve("Cancel removal");
		};
		const calls: Parameters<DesktopHandoffDependencies["spawn"]>[] = [];
		const diagnostics: string[] = [];
		const origin: { ui?: ExtensionUIContext; root?: string } = {};
		const { locks, failRelease, entered, resume } = controlStandaloneRemovalFence(pause);
		const host = await authoringRuntimeFixture({
			mode: "json",
			extensionTools: true,
			register: (pi, _lifecycle, paths) => {
				pi.on("session_start", (_event, ctx) => {
					origin.ui = ctx.ui;
				});
				origin.root = join(paths.agentDir, "artefacts");
				return createStandaloneArtefacts(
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
								launch.resolve(JSON.parse(chunk));
							});
							const child = Object.assign(new ChildProcess(), { stdin });
							queueMicrotask(() => {
								child.emit("exit", 0);
							});
							return child;
						},
					},
					() => paths.agentDir,
					{
						storeOptions: { locks },
						writeDiagnostic: (message: string) => {
							diagnostics.push(message);
						},
					},
				)(pi);
			},
		});
		fixtures.push(host);
		const { session } = host.runtime;
		host.controls.appendFailure = new Error("Leave the ordinary create operation pending for reconciliation");
		const ordinary = await invokeTool(
			session,
			(stream) => {
				const previous = session.agent.streamFunction;
				session.agent.streamFunction = stream;
				return () => {
					session.agent.streamFunction = previous;
				};
			},
			"standalone/create",
		);
		expect({
			ordinary: ordinary.map(({ isError, structuredContent }) => {
				const output = dataFields(structuredContent);
				const registry = dataFields(dataFields(output.get("value")).get("registry"));
				return { isError, ok: output.get("ok"), status: registry.get("status"), reason: registry.get("reason") };
			}),
			diagnostics,
			errors: host.errors,
		}).toStrictEqual({
			ordinary: [{ isError: false, ok: true, status: "pending", reason: "append-failed" }],
			diagnostics: [],
			errors: [],
		});
		const notifications = await observeTui(
			session,
			() => {
				assert.ok(origin.ui);
				return origin.ui;
			},
			(_title, choices, options) => {
				dialogs += 1;
				assert.ok(options?.signal);
				dialog.resolve({ choices, signal: options.signal });
				const { signal } = options;
				const dismissal = addAbortListener(signal, () => {
					dismissSelector(selector, signal);
				});
				return selector.promise.finally(() => {
					dismissal[Symbol.dispose]();
				});
			},
		);
		const { binding } = await publishForInspection(host);
		assert.ok(origin.root !== undefined);
		const root = await StoreRoot.open(origin.root);
		try {
			const { incarnation, revision } = await seedInspectionData(root, binding);
			const operationId = newOperationId();
			const receipt = { operationId, incarnation, revision, documentCount: 1 };
			const plan = removalCommand(binding, operationId);
			const evidence = appDataEvidence(root, binding.artefactId);
			const state = evidence.read();
			const entries = structuredClone(session.sessionManager.getEntries());
			const pending = session.prompt(plan);
			try {
				const request = await Promise.race([launch.promise, pending]);
				assert.ok(Array.isArray(request));
				const target: unknown = request[2];
				assert.ok(typeof target === "string");
				const response = await fetchLoopback(target);
				const form = await response.text();
				expect({
					status: response.status,
					artefact: form.includes(binding.artefactId),
					data: form.includes("private-value"),
				}).toStrictEqual({ status: 200, artefact: true, data: false });
				await decide({
					cancel,
					approve: () => approveStandaloneRemoval(target, form),
					failRelease: () => {
						failRelease(new Error(`Private close failure: private-value at ${target}`));
					},
					cancelAtFence: async () => {
						const signal = await Promise.race([
							entered,
							pending.then(() => assert.fail("Removal did not reach the fence")),
						]);
						await expect(fetchLoopback(target)).rejects.toBeInstanceOf(TypeError);
						const control = await dialog.promise;
						expect({
							choices: control.choices,
							dismissed: control.signal.aborted,
							cancelled: signal.aborted,
						}).toStrictEqual({
							choices: ["Cancel removal"],
							dismissed: false,
							cancelled: false,
						});
						expect(evidence.read() === state).toBe(pause === "before commit");
						const cancelled = Promise.withResolvers<void>();
						const listener = addAbortListener(signal, () => {
							cancelled.resolve();
						});
						try {
							cancel();
							await cancelled.promise;
						} finally {
							listener[Symbol.dispose]();
						}
						resume();
					},
					replay: async () => {
						await pending;
						await session.prompt(plan);
					},
				});
				await pending;
				await expect(fetchLoopback(target)).rejects.toBeInstanceOf(TypeError);
				const active = (await new AppDataStore(root).inspect(binding.artefactId, () => {})) !== undefined;
				expect({
					stateUnchanged: evidence.read() === state,
					active,
					entries: session.sessionManager.getEntries(),
					errors: host.errors,
					diagnostics,
					notifications,
					calls,
					dialogs,
					request,
				}).toStrictEqual({
					...expected,
					notifications: expected.notifications.map(({ message }) => removalReceiptNotice(message, receipt)),
					entries,
					dialogs: 1,
					errors: [],
					calls: [
						[
							"/host/bin/node",
							["/package/dist/node/pi/desktop-url-exec.js"],
							{ cwd: "/", detached: true, shell: false, stdio: ["pipe", "ignore", "ignore"], env: {} },
						],
					],
					request: ["/host/bin/gio", "open", target, ["PATH=/host/bin"]],
				});
			} finally {
				cancel();
				resume();
				await pending;
			}
		} finally {
			await root.close();
		}
	});

	it.each(["json", "rpc", "print"] as const)("keeps app data commands out of %s output", async (mode) => {
		const value = await fixture({ mode });
		const { host } = value;
		const { session } = host.runtime;
		await session.prompt("/artefacts data {}");
		await session.prompt("/artefacts data-backup {}");
		await session.prompt("/artefacts data-remove {}");
		expect({ messages: value.messages, events: value.events, errors: host.errors }).toStrictEqual({
			messages: [],
			events: [],
			errors: [
				{ extensionPath: "command:artefacts", event: "command", error: "/artefacts data requires the native TUI." },
				{
					extensionPath: "command:artefacts",
					event: "command",
					error: "/artefacts data-backup requires the native TUI.",
				},
				{
					extensionPath: "command:artefacts",
					event: "command",
					error: "/artefacts data-remove requires the native TUI.",
				},
			],
		});
		value.unsubscribe();
	});

	it.each(inspectionDataStates)("hides app data after a branch change during release ($data)", async ({ prepare }) => {
		const fence = pauseAppDataFence("release");
		const value = await fixture({ storeOptions: { locks: fence.locks } });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const anchor = session.sessionManager.appendCustomEntry("Before application data authoring", {});
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await prepare(root, binding);
		fence.pause(join(root.paths.locks, `app-data-${binding.artefactId}.lock`));
		const eventsBeforeInspection = value.events.length;
		const running = session.prompt(inspectionCommand(binding));
		try {
			const state = await Promise.race([fence.paused.then(() => "released"), running.then(() => "finished")]);
			expect(state).toBe("released");
			session.sessionManager.branch(anchor);
		} finally {
			fence.resume();
			await running;
		}
		expect({
			notifications,
			messages: value.messages,
			events: value.events.slice(eventsBeforeInspection),
			errors: host.errors,
		}).toStrictEqual({ notifications: [], messages: [], events: [], errors: [] });
		value.unsubscribe();
	});

	it.each(["json", "rpc"] as const)(
		"returns structured configuration results in %s without a model turn",
		async (mode) => {
			const value = await fixture({ mode });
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
		const value = await fixture({ agentDirectory: (directory) => relative(resolve("."), directory) });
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
		const value = await fixture({ mode: "print" });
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
