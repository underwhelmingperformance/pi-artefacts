import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, open, readFile, realpath, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";

import { InteractiveMode, SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, AgentSessionEvent, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import pMap from "p-map";
import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { ReplyReceipt, VersionRef } from "../../src/api/types.ts";
import { dataFields } from "../../src/domain/input-errors.ts";
import { ReviewConflictError } from "../../src/domain/review-journal.ts";
import { createStandaloneArtefacts } from "../../src/extension.ts";
import { galleryCommand } from "../../src/pi/artefact-gallery-command.ts";
import type { GalleryLaunchResult } from "../../src/pi/authoring-runtime.ts";
import { prepareDesktopPreview } from "../../src/pi/desktop-url-handoff.ts";
import type { DesktopHandoffDependencies } from "../../src/pi/desktop-url-handoff.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import type { NativePiAuthoringOptions } from "../../src/pi/native-authoring.ts";
import { nativeReviewCommands } from "../../src/pi/private-review-commands.ts";
import { nodePiSavedPointIo } from "../../src/pi/saved-point-io.ts";
import { resolveToolOperationKey } from "../../src/pi/tool-operation-identity.ts";
import type { OpenFollowing } from "../../src/server/following.ts";
import { InertPreviewError } from "../../src/server/inert-preview.ts";
import { startNodeGallery, startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { AuthoringAdmissionError } from "../../src/service/authoring-service.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { LockCancelledError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { elements } from "../render/fixtures.ts";
import { reviewRecords } from "../storage/review-queries.ts";
import { loadSdkPublicExport } from "./artefact-tool-fixture.ts";
import { captureTerminal } from "./interactive-terminal-fixture.ts";
import {
	closeNativePiFixtures,
	fetchLoopback,
	fixture,
	hasStreamFactory,
	invokeTool,
	lastRoot,
	nativeHost,
	observeConfiguration,
	observeTui,
	publishForInspection,
	publishGalleryDispatch,
} from "./native-authoring-fixture.ts";

async function searchFixture(persistent: boolean, columns = 80) {
	const launches: string[] = [];
	const { host, ui, roots, unsubscribe } = await fixture({
		persistent,
		columns: () => columns,
		composition: {
			nativeReview: { pointIo: nodePiSavedPointIo },
			staticPreview: {
				prepareLaunch: () => (url) => {
					launches.push(url);
					return { completion: Promise.resolve() };
				},
			},
		},
		viewerCommentTiming: { monotonicNow: () => 0, scheduleExpiry: () => () => {} },
	});
	const { session } = host.runtime;
	session.sessionManager.appendMessage({ role: "user", content: "Open the tracker", timestamp: 1 });
	const { client, binding, version } = await publishForInspection(host);
	const search = async (choose: (options: readonly string[]) => string | undefined | Promise<string | undefined>) => {
		const pages: string[][] = [];
		const titles: string[] = [];
		const notices = await observeTui(session, ui, (title, options) => {
			titles.push(title);
			pages.push(options);
			return Promise.resolve(pages.length === 1 ? options[0] : choose(options));
		});
		await session.prompt("/artefacts open tracker");
		return { results: pages[0], actions: pages[1], heading: titles[1], notice: notices.at(-1) };
	};
	return { host, ui, roots, search, unsubscribe, launches, session, client, binding, version };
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
							prepareLaunch: () => (url) => {
								launches.push(url);
								return { completion: Promise.reject(new Error(`Opener refused ${url}`)) };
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
				prepareLaunch: (signal) => (url) => {
					handoff.resolve({ url, signal });
					return { completion: finishOpener.promise };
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

function noDesktopLaunch(): DesktopHandoffDependencies {
	return {
		platform: "linux",
		nodeExecutable: "/host/bin/node",
		bootstrapPath: () => "/package/dist/node/pi/desktop-url-exec.js",
		childProcessDebugEnabled: () => false,
		environment: () => ({}),
		realpath: (path) => Promise.resolve(path),
		isDirectory: () => Promise.resolve(false),
		isExecutableFile: () => Promise.resolve(false),
		spawn: () => assert.fail("Unexpected viewer launch"),
	};
}

async function historicalFork(mode: "tui" | "json" | "rpc") {
	const diagnostics: string[] = [];
	const host = await nativeHost({
		mode: "json",
		persistent: true,
		register: (pi, _lifecycle, paths) =>
			createStandaloneArtefacts(noDesktopLaunch(), () => paths.agentDir, {
				writeDiagnostic: (message) => {
					diagnostics.push(message);
				},
			})(pi),
	});
	const manager = host.runtime.session.sessionManager;
	manager.appendMessage({ role: "user", content: "Create a draft", timestamp: 0 });
	const client = host.active().connect("artefact-tool");
	const drafts = await pMap(
		["Map", "Chart"],
		(title) =>
			client.create({ format: "html", title, description: "", feedback: "pi" }, { operationId: newOperationId() }),
		{ concurrency: 1 },
	);
	const leaf = manager.getLeafId();
	assert.ok(leaf !== null);
	await pMap(drafts, ({ binding }) => publishGalleryDispatch(client, binding, "First publication"), { concurrency: 1 });
	const notices: Awaited<ReturnType<typeof observeTui>> = [];
	const widgets: (readonly string[] | undefined)[] = [];
	if (mode !== "json") {
		host.runtime.setRebindSession(async (session) => {
			await session.bindExtensions({
				mode,
				uiContext: {
					...session.extensionRunner.getUIContext(),
					notify: (message, type) => {
						notices.push({ message, type });
					},
					setWidget: (_key, content) => {
						assert.ok(typeof content !== "function");
						widgets.push(content);
					},
				},
			});
		});
	}
	const published = manager.getLeafId();
	assert.ok(published !== null);
	await host.runtime.fork(published, { position: "at" });
	const { session } = host.runtime;
	const destination = session.sessionManager.getLeafId();
	assert.ok(destination !== null);
	await session.navigateTree(leaf);
	await session.navigateTree(destination);
	return { diagnostics, notices, widgets, errors: host.errors };
}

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
		title: `Close this viewer?\n${label}\nAll tabs using this URL will lose access. Loaded pages may stay visible.\nSave or copy unfinished comments first.`,
		options: ["Keep open", "Close viewer"],
	};
}

function replyOutcome(value: ReplyReceipt) {
	return [{ isError: false, structuredContent: { schemaVersion: 1, ok: true, action: "answer", value } }];
}

function replyConflict(id: string) {
	return [
		{
			isError: true,
			structuredContent: {
				schemaVersion: 1,
				ok: false,
				error: {
					code: "conflict",
					message: "Artefact operation conflicts with current state.",
					retryable: false,
					operationId: id,
				},
			},
		},
	];
}

async function reloadIfRequested(session: Readonly<Pick<AgentSession, "reload">>, reload: boolean) {
	if (reload) {
		await session.reload();
	}
}

describe("native Pi authoring", () => {
	afterEach(closeNativePiFixtures);

	it.each([
		{ action: "stay", before: false, after: false, unload: false },
		{ action: "reload before", before: true, after: false, unload: false },
		{ action: "reload after", before: false, after: true, unload: false },
		{ action: "unload", before: false, after: true, unload: true },
	])("never starts a deferred request on a different branch ($action)", async ({ before, after, unload }) => {
		let enabled = true;
		const { host, unsubscribe } = await fixture({
			loadAuthoring: () => enabled,
			persistent: true,
			composition: { nativeReview: { pointIo: nodePiSavedPointIo } },
		});
		const { session } = host.runtime;
		session.sessionManager.appendMessage({ role: "user", content: "Review the tracker", timestamp: 1 });
		const { binding, version, client } = await publishForInspection(host);
		await session.prompt("/artefacts help");
		const selection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref };
		const openReview = () =>
			nativeReviewCommands(host.active()).admit(session.extensionRunner.createCommandContext(), selection);
		const authority = { signal: new AbortController().signal, requireCurrent: () => {} };

		const original = session.sessionManager.getLeafId();
		assert.ok(original !== null);
		const sibling = session.sessionManager.appendCustomEntry("other");
		session.sessionManager.branch(original);
		const paused = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		host.pi().on("agent_settled", async () => {
			paused.resolve();
			await resume.promise;
		});
		let calls = 0;
		try {
			await invokeTool(
				session,
				(stream) => {
					const previous = session.agent.streamFunction;
					session.agent.streamFunction = (...args) => {
						calls += 1;
						return stream(...args);
					};
					return () => {
						session.agent.streamFunction = previous;
					};
				},
				"initial",
				{ action: "bindings" },
				"artefact",
				async () => {
					const previousTurn = session.prompt("List my publications");
					try {
						await paused.promise;
						await expect(session.compact()).rejects.toThrow("Nothing to compact (session too small)");
						await reloadIfRequested(session, before);
						const review = await openReview();
						const { annotationId } = await review.submitDocument(
							{ operationId: newOperationId(), expectedRevision: 0, userComment: "Tell me about the title." },
							authority,
						);
						assert.ok(annotationId);
						const ask = {
							action: "ask",
							batchId: "batch_11111111-1111-4111-8111-111111111111",
							expectedRevision: 1,
							annotationIds: [annotationId],
						};
						await expect(review.feedback(ask, authority)).resolves.toStrictEqual({
							status: "sent",
							reply: "not-started",
						});
						await session.navigateTree(sibling);
						enabled = !unload;
						await reloadIfRequested(session, after);
					} finally {
						resume.resolve();
						await previousTurn;
					}
				},
			);
			expect({ calls, leaf: session.sessionManager.getLeafId() }).toStrictEqual({ calls: 2, leaf: sibling });
		} finally {
			client.dispose();
			unsubscribe();
		}
	});

	it("asks Pi once about the selected comment and keeps another note private", async () => {
		const { host, unsubscribe } = await fixture({
			persistent: true,
			composition: { nativeReview: { pointIo: nodePiSavedPointIo } },
		});
		const { session } = host.runtime;
		session.sessionManager.appendMessage({ role: "user", content: "Review the tracker", timestamp: 1 });
		const { binding, version, client } = await publishForInspection(host);
		await session.prompt("/artefacts help");
		const selection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref };
		const openReview = () =>
			nativeReviewCommands(host.active()).admit(session.extensionRunner.createCommandContext(), selection);
		const authority = { signal: new AbortController().signal, requireCurrent: () => {} };
		const review = await openReview();
		const { annotationId } = await review.submitDocument(
			{ operationId: newOperationId(), expectedRevision: 0, userComment: "Change the title." },
			authority,
		);
		assert.ok(annotationId);

		const privateNote = "Keep this aside until tomorrow.";
		await review.submitDocument(
			{ operationId: newOperationId(), expectedRevision: 1, userComment: privateNote },
			authority,
		);
		const batchId = "batch_11111111-1111-4111-8111-111111111111";
		const ask = { action: "ask", batchId, annotationIds: [annotationId], expectedRevision: 2 };
		const text = "I will change the title.";
		const inputs: string[] = [];
		const done = Promise.withResolvers<void>();
		host.pi().on("agent_settled", () => {
			done.resolve();
		});
		try {
			await invokeTool(
				session,
				(stream) => {
					const previous = session.agent.streamFunction;
					session.agent.streamFunction = (model, context, options) => {
						inputs.push(JSON.stringify(context.messages));
						return stream(model, context, options);
					};
					return () => {
						session.agent.streamFunction = previous;
					};
				},
				"direct-answer",
				{ action: "answer", batchId, annotationId, text, operation_id: newOperationId() },
				"artefact",
				async () => {
					await expect(review.feedback(ask, authority)).resolves.toStrictEqual({ status: "sent", reply: "started" });
					await done.promise;
				},
			);
			const reopened = await openReview();
			const replies = await reopened.replies(annotationId, undefined, 10, authority, () => {});
			expect({
				asked: inputs[0]?.includes("Change the title."),
				private: inputs.some((input) => input.includes(privateNote)),
				replies: replies.items.map((item) => item.text),
			}).toStrictEqual({ asked: true, private: false, replies: [text] });
			await expect(reopened.feedback({ action: "check-send", batchId }, authority)).resolves.toStrictEqual({
				status: "sent",
			});
			await session.prompt("/artefacts help");
			expect(
				session.sessionManager
					.getBranch()
					.filter((entry) => entry.type === "custom_message")
					.filter((entry) => entry.customType === "pi-artefacts:ask")
					.map((entry) => entry.type),
			).toStrictEqual(["custom_message"]);
		} finally {
			client.dispose();
			unsubscribe();
		}
	});

	it("records and retries replies before and after publication only on the receiving branch", async () => {
		const { host, unsubscribe } = await fixture({
			persistent: true,
			composition: { nativeReview: { pointIo: nodePiSavedPointIo } },
		});
		const { session } = host.runtime;
		session.sessionManager.appendMessage({ role: "user", content: "Review the tracker", timestamp: 1 });
		const { binding, version, client } = await publishForInspection(host);
		const selection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref };
		const openReview = () =>
			nativeReviewCommands(host.active()).admit(session.extensionRunner.createCommandContext(), selection);
		const authority = { signal: new AbortController().signal, requireCurrent: () => {} };
		const review = await openReview();
		const { annotationId } = await review.submitDocument(
			{ operationId: newOperationId(), expectedRevision: 0, userComment: "Change the title." },
			authority,
		);
		assert.ok(annotationId);
		const originalLeaf = session.sessionManager.getLeafId();
		assert.ok(originalLeaf !== null);
		const batch = parseIdentifier("batch", "batch_11111111-1111-4111-8111-111111111111");
		assert.ok(batch.ok);
		const batchId = batch.value;
		await expect(
			review.feedback({ action: "send", batchId, annotationIds: [annotationId], expectedRevision: 1 }, authority),
		).resolves.toStrictEqual({ status: "sent" });
		const operationId = newOperationId();
		const input = {
			action: "answer",
			batchId,
			annotationId,
			text: "I will update the heading.",
			operation_id: operationId,
		};
		const answer = (id: string, request = input) =>
			invokeTool(
				session,
				(stream) => {
					const previous = session.agent.streamFunction;
					session.agent.streamFunction = stream;
					return () => {
						session.agent.streamFunction = previous;
					};
				},
				id,
				request,
			);
		const initial = await answer("answer-1");
		const revised = await publishGalleryDispatch(client, binding, "Revised heading");
		await expect(openReview()).rejects.toStrictEqual(new ReviewConflictError("binding"));
		const update = { ...input, operation_id: newOperationId(), text: "The heading now matches the title." };
		const followUp = await answer("answer-2", update);
		const nextReview = await nativeReviewCommands(host.active()).admit(session.extensionRunner.createCommandContext(), {
			bindingId: revised.binding.id,
			expectedBindingGeneration: revised.binding.generation,
			ref: revised.version.ref,
		});
		await nextReview.documentAnnotations({}, authority);
		const { items } = await nextReview.earlierAnnotations({}, authority, new Map(), () => {});
		const [original] = items;
		assert.ok(original);
		const history = await nextReview.replies(original, undefined, 10, authority, () => {});
		await expect(nextReview.replies({ ...original }, undefined, 10, authority, () => {})).rejects.toStrictEqual(
			new ReviewConflictError("authority"),
		);
		const latest = await publishGalleryDispatch(client, revised.binding, "Revised title");
		await expect(nextReview.replies(original, undefined, 10, authority, () => {})).rejects.toStrictEqual(
			new AuthoringAdmissionError("stale_runtime"),
		);
		const repeated = await answer("retry-1");
		const repeatedFollowUp = await answer("retry-2", update);
		await client.checkout(
			{ bindingId: binding.id, expectedBindingGeneration: latest.binding.generation, ref: version.ref },
			{ operationId: newOperationId() },
		);
		const checkedOut = await answer("answer-checkout");
		await session.navigateTree(originalLeaf);
		const siblingId = newOperationId();
		const sibling = await answer("answer-3", { ...input, operation_id: siblingId, text: "On another branch" });
		const siblingRetry = await answer("retry-sibling", update);

		const reopened = await openReview();
		const page = await reopened.replies(annotationId, undefined, 10, authority, () => {});
		const [last, first] = page.items;
		assert.ok(first);
		assert.ok(last);
		const receipt = {
			replyId: first.replyId,
			bindingId: binding.id,
			batchId,
			annotationId,
			text: input.text,
			operationId,
		};
		const second = { ...receipt, replyId: last.replyId, operationId: update.operation_id, text: update.text };
		expect({
			initial,
			followUp,
			repeated,
			repeatedFollowUp,
			checkedOut,
			sibling,
			siblingRetry,
			history,
			page,
		}).toStrictEqual({
			initial: replyOutcome(receipt),
			followUp: replyOutcome(second),
			repeated: replyOutcome(receipt),
			repeatedFollowUp: replyOutcome(second),
			checkedOut: replyConflict(operationId),
			sibling: replyConflict(siblingId),
			siblingRetry: replyConflict(update.operation_id),
			history: { items: [second, receipt] },
			page: { items: [second, receipt] },
		});
		unsubscribe();
	});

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
		const recovery =
			"If a draft or publication response is lost, inspect `bindings` and `operations` before repeating a mutation.";
		const answering =
			"Use `answer` with the batchId and annotationId from sent feedback and plain text. Stay on the receiving branch. You can reply after publishing a revision. Retry with the same operation_id and text. Finish replies and retries before checkout.";
		const hostGuidance = "Show file paths clearly when working with files";
		session.setActiveToolsByName(["artefact"]);
		const active = session.systemPrompt;
		session.setActiveToolsByName([]);
		const inactive = session.systemPrompt;
		expect({
			active: [authoring, recovery, answering, hostGuidance].map((guideline) => active.includes(guideline)),
			inactive: [authoring, recovery, answering, hostGuidance].map((guideline) => inactive.includes(guideline)),
		}).toStrictEqual({ active: [true, true, true, true], inactive: [false, false, false, true] });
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

	it("offers creation, workspace search, the library, settings and help on an empty branch", async () => {
		const { host, ui, unsubscribe, messages } = await fixture();
		const { session } = host.runtime;
		const prompts: { title: string; options: string[] }[] = [];
		const choices = ["Settings", "Help"];
		const notices = await observeTui(session, ui, (title, options) => {
			prompts.push({ title, options });
			return Promise.resolve(choices.shift());
		});
		await session.prompt("/artefacts");
		await session.prompt("/artefacts");
		await session.prompt("/artefacts help");
		await session.prompt("/artefacts opne");
		const prompt = {
			title:
				"No published artefacts on this branch.\nAsk Pi to create one, for example “Make an artefact to explain a solar eclipse”.",
			options: [
				"Insert example prompt",
				"Search workspace",
				"Browse history",
				"Library in browser · this workspace",
				"Close a viewer",
				"Settings",
				"Help",
			],
		};
		const help = {
			title:
				"Artefact help · Choose a task for instructions and examples\nPgUp/PgDn scroll the conversation in fullscreen mode.",
			options: [
				"Open or search for an artefact · /artefacts",
				"Browse versions and the library · /artefacts list",
				"Comment or use the separate form · /artefacts-review",
				"Manage local documents and access · /artefacts data",
				"Check storage and remove temporary files · /artefacts usage",
				"Switch branches or copy work · /clone",
			],
		};
		expect({ prompts, notices, messages }).toStrictEqual({
			prompts: [prompt, prompt, help, help],
			notices: [
				{
					message: `Artefact storage (default)\n${join(host.directory, "agent/artefacts")}\nChange with /artefacts config storageRoot <absolute path>.`,
					type: "info",
				},
				{ message: "Unknown action. Try /artefacts open or /artefacts help.", type: "error" },
			],
			messages: [],
		});
		unsubscribe();
	});

	it.each([
		{ topic: "open", example: /open solar corona[\s\S]*open \{example\} searches for the literal text \{example\}/u },
		{ topic: "list", example: /opens saved versions read-only[\s\S]*gallery workspace/u },
		{ topic: "data", example: /data-grant lets you grant or revoke agent read access/u },
		{ topic: "usage", example: /usage workspace[\s\S]*cleanup publications/u },
		{ topic: "clone", example: /Save private comments[\s\S]*revoke viewer URLs and data permissions[\s\S]*\/clone/u },
	])("shows instructions for $topic directly from its help command", async ({ topic, example }) => {
		const { host, ui, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const pages: string[] = [];
		await observeTui(session, ui, (title) => {
			pages.push(title);
			return Promise.resolve("Close help");
		});
		await session.prompt(`/artefacts help ${topic}`);
		expect(pages).toStrictEqual([expect.stringMatching(example)]);
		unsubscribe();
	});

	it("explains private review and returns to the tasks without adding a message to Pi", async () => {
		const { host, ui, unsubscribe, messages } = await fixture();
		const { session } = host.runtime;
		const task = "Comment or use the separate form · /artefacts-review";
		const choices = [task, "Back to tasks"];
		const prompts: { title: string; options: string[] }[] = [];
		const notices = await observeTui(session, ui, (title, options) => {
			prompts.push({ title, options });
			return Promise.resolve(choices.shift());
		});
		await session.prompt("/artefacts help");
		await session.prompt("/artefacts help review");
		const [menu] = prompts;
		assert.ok(menu);
		expect(menu.options).toContain(task);
		const detail = {
			title: [
				task,
				"Use /artefacts to open a version that allows comments on this branch.",
				"To pair the script-free form, type the code from your browser in Pi.",
				"/artefacts-review edits a private draft.",
				"/artefacts-review discard asks before discarding a private draft.",
				"/artefacts-review annotate adds a private comment on the whole page.",
				"Ask Pi requests a reply. Send for later shares without asking for a reply.",
			].join("\n"),
			options: ["Back to tasks", "Close help"],
		};
		expect({ prompts, notices, messages }).toStrictEqual({
			prompts: [menu, detail, menu, detail],
			notices: [],
			messages: [],
		});
		unsubscribe();
	});

	it("completes actions and their arguments through Pi", async () => {
		const { host, unsubscribe } = await fixture();
		const command = host.runtime.session.extensionRunner.getCommand("artefacts");
		assert.ok(command?.getArgumentCompletions);
		const complete = command.getArgumentCompletions;
		expect({
			description: command.description,
			actions: await complete("op"),
			scopes: await complete("gallery w"),
			usage: await complete("usage w"),
			options: await complete("config s"),
			help: await complete("help re"),
			unknown: await complete("open w"),
		}).toStrictEqual({
			description: "Find and open local artefacts",
			actions: [
				{ value: "open", label: "open", description: "Open recent work or search this workspace with literal text" },
			],
			scopes: [{ value: "gallery workspace", label: "gallery workspace", description: "Browse this workspace" }],
			usage: [{ value: "usage workspace", label: "usage workspace", description: "Show usage for this workspace" }],
			options: [
				{
					value: "config storageRoot",
					label: "config storageRoot",
					description: "Set the storage directory for the next reload",
				},
			],
			help: [{ value: "help review", label: "help review", description: "Comment or use the separate form" }],
			unknown: [],
		});
		unsubscribe();
	});

	it.each(["json", "rpc"] as const)("explains how to browse without a picker in %s", async (mode) => {
		const { host, unsubscribe, messages, events } = await fixture({ mode });
		await host.runtime.session.prompt("/artefacts");
		const message =
			"The interactive picker requires the Pi terminal. Use /artefacts list, config or help in this mode.";
		expect({ messages, events: events.map((event) => event.type) }).toStrictEqual({
			messages: [
				{
					customType: "pi-artefacts:help",
					content: message,
					display: true,
					details: { schemaVersion: 1, ok: true, action: "help", message },
				},
			],
			events: ["message_start", "message_end"],
		});
		unsubscribe();
	});

	it.each(["json", "rpc"] as const)("shows usable help and a working workspace search in %s", async (mode) => {
		const { host, unsubscribe, results } = await fixture({ mode });
		const { session } = host.runtime;
		await session.prompt("/artefacts help");
		const example = '/artefacts list {"scope":"workspace","query":"solar corona"}';
		const message = [
			"The picker, browser, cleanup, data and /artefacts-review commands require the Pi terminal.",
			"/artefacts list · List artefacts in this session",
			`${example} · Search this workspace`,
			"If value.nextCursor is present, keep the same scope and query.",
			'Replace "<cursor>" including its quotes with JSON.stringify(value.nextCursor).',
			'/artefacts list {"scope":"workspace","query":"solar corona","cursor":"<cursor>"}',
			"/artefacts usage · Show artefact storage usage",
			'/artefacts usage {"scope":"workspace"} · Show usage for this workspace',
			"/artefacts config · Check the storage directory",
			"/artefacts config storageRoot <absolute path> · Set the storage directory for the next reload",
		].join("\n");
		await session.prompt(example);
		expect({ results, errors: host.errors }).toStrictEqual({
			results: [
				{ schemaVersion: 1, ok: true, action: "help", message },
				{
					schemaVersion: 1,
					ok: true,
					action: "list",
					selection: { scope: "workspace", query: "solar corona" },
					value: { items: [] },
				},
			],
			errors: [],
		});
		unsubscribe();
	});

	it("explains how to recover when the configured store fails to open on reload", async () => {
		const { host, ui, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const file = join(host.directory, "regular-file");
		await writeFile(file, "Keep this file");
		await session.prompt(`/artefacts config storageRoot ${file}`);
		await session.reload();
		const notices = await observeTui(session, ui);
		const commands = [
			"/artefacts",
			"/artefacts data",
			"/artefacts data-backup",
			"/artefacts data-remove",
			"/artefacts data-grant",
		];
		await pMap(commands, (command) => session.prompt(command), { concurrency: 1 });
		await session.prompt("/artefacts config");
		expect({ notices, text: await readFile(file, "utf8") }).toStrictEqual({
			notices: [
				...commands.map(() => ({
					type: "error",
					message:
						"Artefact storage is unavailable. Check /artefacts config, correct the storage directory and run /reload. Use /artefacts help for commands.",
				})),
				{
					type: "info",
					message: `Artefact storage (agent)\n${file}\nNo store is open. Set a directory with /artefacts config storageRoot <absolute path> and run /reload.`,
				},
			],
			text: "Keep this file",
		});
		const next = join(host.directory, "repaired");
		await session.prompt(`/artefacts config storageRoot ${next}`);
		expect(notices.at(-1)).toStrictEqual({
			type: "info",
			message: `Artefact storage (agent)\n${next}\nRun /reload to open this directory.`,
		});
		await session.reload();
		await expect(host.active().connect("repaired-store").bindings()).resolves.toStrictEqual([]);
		unsubscribe();
	});

	it("keeps reference numbers in attachment order when a checkout changes recency", async () => {
		const { host, ui, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const { client, version } = await publishForInspection(host);
		const attach = () =>
			client.attach({ mode: "reference", ref: version.ref, feedback: "pi" }, { operationId: newOperationId() });
		const first = await attach();
		await attach();
		const pages: string[][] = [];
		const notices = await observeTui(session, ui, (_title, options) => {
			pages.push(options);
			return Promise.resolve(void 0);
		});
		await session.prompt("/artefacts open");
		await client.checkout(
			{ bindingId: first.binding.id, expectedBindingGeneration: first.binding.generation, ref: version.ref },
			{ operationId: newOperationId() },
		);
		await session.prompt("/artefacts open");
		const label = `Local tracker · v1 · Read-only · ${version.createdAt.slice(0, 10)}`;
		const original = `${label} ${version.createdAt.slice(11, -1)} UTC · Original`;
		expect({ pages, notices }).toStrictEqual({
			pages: [
				[`1. ${label} · Reference 2`, `2. ${label} · Reference 1`, `3. ${original}`, "Search workspace"],
				[`1. ${label} · Reference 1`, `2. ${label} · Reference 2`, `3. ${original}`, "Search workspace"],
			],
			notices: [],
		});
		unsubscribe();
	});

	it("fits recent titles, precise publication times and reference labels in 90 columns", async () => {
		const { host, ui } = await fixture({
			columns: () => 90,
			create: { publication: { now: () => new Date("2026-12-10T14:15:16.234Z") } },
		});
		const { session } = host.runtime;
		const { client, version } = await publishForInspection(host, true, `Start ${"a".repeat(100)} end`);
		await client.attach({ mode: "reference", ref: version.ref, feedback: "pi" }, { operationId: newOperationId() });
		const pages: string[][] = [];
		await observeTui(session, ui, (_heading, rows) => {
			pages.push(rows);
			return Promise.resolve(void 0);
		});
		await session.prompt("/artefacts open");
		expect(pages).toStrictEqual([
			[
				`1. Start ${"a".repeat(4)}…${"a".repeat(7)} end · v1 · Read-only · 2026-12-10 14:15:16.234 UTC · Reference 1`,
				`2. Start ${"a".repeat(6)}…${"a".repeat(8)} end · v1 · Read-only · 2026-12-10 14:15:16.234 UTC · Original`,
				"Search workspace",
			],
		]);
	});

	it("keeps five long data choices on one row each across terminal widths", async () => {
		let width = 80;
		const { host, ui } = await fixture({
			columns: () => width,
			create: { publication: { now: () => new Date("2026-12-10T14:15:16.234Z") } },
		});
		const { session } = host.runtime;
		const title = `始${"界".repeat(1000)}${"e\u0301".repeat(1000)}末`;
		await pMap(Array.from({ length: 5 }), () => publishForInspection(host, true, title), { concurrency: 1 });
		const pages: string[][] = [];
		const notices = await observeTui(session, ui, (_heading, rows) => {
			pages.push(rows);
			return Promise.resolve(void 0);
		});
		await session.prompt("/artefacts data-grant");
		width = 50;
		await session.prompt("/artefacts data-grant");
		expect({ pages, notices, errors: host.errors }).toStrictEqual({
			pages: [
				[1, 2, 3, 4, 5].map(
					(ordinal) => `${ordinal}. 始${"界".repeat(8)}…${"e\u0301".repeat(17)}末 · v1 · 2026-12-10 14:15:16.234 UTC`,
				),
				[1, 2, 3, 4, 5].map((ordinal) => `${ordinal}. 始${"界".repeat(5)}…${"e\u0301".repeat(10)}末 · v1 · 2026-12-10`),
			],
			notices: [],
			errors: [],
		});
	});

	it("distinguishes same-day publications and numbers identical choices across pages", async () => {
		let timestamp = "2026-12-10T14:15:16.000Z";
		const { host, ui, unsubscribe } = await fixture({
			columns: () => 50,
			create: { publication: { now: () => new Date(timestamp) } },
		});
		const { session } = host.runtime;
		await pMap(Array.from({ length: 5 }), () => publishForInspection(host, true, "Eclipse"), { concurrency: 1 });
		timestamp = "2026-12-10T14:15:17.000Z";
		await publishForInspection(host, true, "Eclipse");
		const actions = ["Next page"];
		const pages: { title: string; options: string[] }[] = [];
		await observeTui(session, ui, (title, options) => {
			pages.push({ title, options });
			return Promise.resolve(actions.shift());
		});
		await session.prompt("/artefacts open");
		const label = "Eclipse · v1 · 2026-12-10 14:15:16.000 UTC";
		expect(pages).toStrictEqual([
			{
				title: "Selected on this branch\nAll entries · Read-only",
				options: [
					"1. Eclipse · v1 · 2026-12-10 14:15:17.000 UTC",
					...[2, 3, 4, 5].map((number) => `${number}. ${label}`),
					"Next page",
					"Search workspace",
				],
			},
			{
				title: "Selected on this branch",
				options: ["6. Eclipse · v1 · Read-only · 2026-12-10", "Previous page", "Search workspace"],
			},
		]);
		unsubscribe();
	});

	it("reopens the most recent selection from the picker without a conversation entry", async () => {
		const launches: string[] = [];
		const { host, ui, unsubscribe } = await fixture({
			composition: {
				staticPreview: {
					prepareLaunch: () => (url) => {
						launches.push(url);
						return { completion: Promise.resolve() };
					},
				},
			},
		});
		const { session } = host.runtime;
		const first = await publishForInspection(host);
		const second = await publishForInspection(host);
		const latest = await publishGalleryDispatch(first.client, first.binding, "Update");
		const before = structuredClone(session.sessionManager.getEntries());
		const pages: string[][] = [];
		const notices = await observeTui(session, ui, (_title, options) => {
			pages.push(options);
			return Promise.resolve(options[0]);
		});
		await session.prompt("/artefacts");
		const [url] = launches;
		assert.ok(url !== undefined);
		const response = await fetchLoopback(url);
		const source = await response.text();
		expect({
			pages,
			notices,
			entries: session.sessionManager.getEntries(),
			launches,
			correctVersion: source.includes(">Version 2</span>"),
		}).toStrictEqual({
			pages: [
				[
					`1. Local tracker · v2 · Read-only · ${latest.version.createdAt.slice(0, -1).replace("T", " ")} UTC`,
					`2. Local tracker · v1 · Read-only · ${second.version.createdAt.slice(0, -1).replace("T", " ")} UTC`,
					"Search workspace",
					"Browse history",
					"Library in browser · this workspace",
					"Close a viewer",
					"Settings",
					"Help",
				],
			],
			notices: [{ message: "Sent to your browser · Local tracker · v2 · read-only", type: "info" }],
			entries: before,
			launches: [url],
			correctVersion: true,
		});
		unsubscribe();
	});

	it.each([
		{ persistent: true, mode: "comment controls", choose: 0, comments: true, review: ["Open for review · v1"] },
		{ persistent: true, mode: "read-only", choose: 1, comments: false, review: ["Open for review · v1"] },
		{ persistent: false, mode: "read-only", choose: 0, comments: false, review: [] },
	])(
		"opens an exact search result $mode without changing the branch (persistent: $persistent)",
		async ({ persistent, mode, choose, comments, review }) => {
			const { host, session, search, launches, unsubscribe } = await searchFixture(persistent);
			const before = structuredClone(session.sessionManager.getEntries());
			const { actions, notice } = await search((choices) => choices[choose]);
			const [url] = launches;
			assert.ok(url !== undefined);
			const response = await fetchLoopback(url);
			const html = await response.text();
			expect({
				actions,
				launches,
				notice,
				comments: html.includes(">Comments</summary>"),
				version: html.includes(">Version 1</span>"),
				entries: session.sessionManager.getEntries(),
				errors: host.errors,
			}).toStrictEqual({
				actions: [...review, "Open v1 read-only", "Back", "Version history", "Close"],
				launches: [url],
				notice: { message: `Sent to your browser · Local tracker · v1 · ${mode}`, type: "info" },
				comments,
				version: true,
				entries: before,
				errors: [],
			});
			unsubscribe();
		},
	);

	it("labels comment access for two v1 results and the branch selection in 40 columns", async () => {
		const { ui, session, version, roots, unsubscribe } = await searchFixture(true, 40);
		const other = await fixture({ storageRoot: lastRoot(roots).path });
		const published = await publishForInspection(other.host, undefined, "Other tracker");
		const pages: { title: string; options: string[] }[] = [];
		const notices = await observeTui(session, ui, (title, options) => {
			pages.push({ title, options });
			return Promise.resolve(void 0);
		});
		await session.prompt("/artefacts open");
		await session.prompt("/artefacts open tracker");
		const results = [
			{ id: version.ref.artefactId, label: "Local tracker · v1 · Can comment" },
			{ id: published.version.ref.artefactId, label: "Other tracker · v1 · Read-only" },
		].toSorted((left, right) => left.id.localeCompare(right.id));
		expect({ pages, notices }).toStrictEqual({
			pages: [
				{ title: "Selected on this branch", options: ["1. Local tracker · v1 · Can comment", "Search workspace"] },
				{
					title:
						"Library · Created in this workspace\nSee branch selections in /artefacts\nSearch · tracker\nOpen · Review where shown · History",
					options: [
						...results.map(({ label }, index) => `${index + 1}. ${label}`),
						"Search",
						"Change scope",
						"Refresh",
						"Close",
					],
				},
			],
			notices: [],
		});
		unsubscribe();
		other.unsubscribe();
	});

	it.each([
		{ command: "/artefacts open", steps: [] },
		{ command: "/artefacts open tracker", steps: [() => Promise.resolve()] },
	])("rechecks comment access at launch from $command", async ({ command, steps }) => {
		const { session, ui, launches, unsubscribe } = await searchFixture(true);
		const file = session.sessionManager.getSessionFile();
		assert.ok(file !== undefined);
		const navigate = [...steps, () => writeFile(file, "")];
		const notices = await observeTui(session, ui, async (_title, options) => {
			const advance = navigate.shift();
			assert.ok(advance);
			await advance();
			return options[0];
		});
		await session.prompt(command);
		expect({ launches, notice: notices.at(-1) }).toStrictEqual({
			launches: [],
			notice: { message: "Comment access changed. Reopen /artefacts to check this version.", type: "warning" },
		});
		unsubscribe();
	});

	it("leaves the choice between two selections of the same version to the branch picker", async () => {
		const { search, client, version, unsubscribe } = await searchFixture(true);
		await client.attach({ mode: "reference", ref: version.ref, feedback: "pi" }, { operationId: newOperationId() });
		const { results, actions, heading, notice } = await search(() => "Close");
		expect(results?.[0]).toContain(" · v1 · Multiple entries");
		expect({ actions, heading, title: notice?.message.split("\n")[0] }).toStrictEqual({
			actions: ["Open v1 read-only", "Back", "Version history", "Close"],
			heading: "Details · PgUp/PgDn to scroll\nMultiple entries for v1. Check comment access in /artefacts.",
			title: "Local tracker · v1",
		});
		unsubscribe();
	});

	it("offers comments on the selected version in history and opens the newer result read-only", async () => {
		const { search, binding, client, version, session, launches, unsubscribe } = await searchFixture(true);
		const latest = await publishGalleryDispatch(client, binding, "Next");
		await client.checkout(
			{ bindingId: binding.id, expectedBindingGeneration: latest.binding.generation, ref: version.ref },
			{ operationId: newOperationId() },
		);
		const before = structuredClone(session.sessionManager.getEntries());
		const steps = ["Version history", "v1 ", "Open for review"];
		const { actions, notice } = await search((choices) => {
			const step = steps.shift();
			assert.ok(step !== undefined);
			return choices.find((choice) => choice.startsWith(step));
		});
		const [url] = launches;
		assert.ok(url !== undefined);
		const response = await fetchLoopback(url);
		const html = await response.text();
		expect({
			actions,
			notice,
			entries: session.sessionManager.getEntries(),
			comments: html.includes(">Comments</summary>"),
			version: html.includes(">Version 1</span>"),
		}).toStrictEqual({
			actions: ["Open v2 read-only", "Back", "Version history", "Close"],
			notice: { message: "Sent to your browser · Local tracker · v1 · comment controls", type: "info" },
			entries: before,
			comments: true,
			version: true,
		});
		unsubscribe();
	});

	it("does not launch a replacement publication after offering review in search", async () => {
		const { host, search, binding, client, launches, unsubscribe } = await searchFixture(true);
		const { actions } = await search(async (choices) => {
			await publishGalleryDispatch(client, binding, "Next");
			return choices[0];
		});
		expect({ actions, launches, errors: host.errors }).toStrictEqual({
			actions: ["Open for review · v1", "Open v1 read-only", "Back", "Version history", "Close"],
			launches: [],
			errors: [],
		});
		unsubscribe();
	});

	it("keeps /artefacts open pages stable across publication and opens the chosen version for private comments", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const launches: string[] = [];
		const { host, roots, ui, unsubscribe } = await fixture({
			persistent: true,
			composition: {
				nativeReview: { pointIo: nodePiSavedPointIo },
				staticPreview: {
					prepareLaunch: () => (url) => {
						launches.push(url);
						return { completion: Promise.resolve() };
					},
				},
			},
			viewerCommentTiming: { monotonicNow: () => 0, scheduleExpiry: () => () => {} },
		});
		const { session } = host.runtime;
		session.sessionManager.appendMessage({ role: "user", content: "Open the tracker", timestamp: 1 });
		const { client, binding, version } = await publishForInspection(host);
		const { binding: unpublished } = await client.create(
			{ format: "html", title: "Unpublished", description: "", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const references = await pMap(
			Array.from({ length: 5 }, (_, index) => index),
			() => client.attach({ mode: "reference", ref: version.ref, feedback: "pi" }, { operationId: newOperationId() }),
			{ concurrency: 1 },
		);
		const updated = await client.publish(
			{
				bindingId: binding.id,
				expectedBindingGeneration: binding.generation,
				base_version: version.ref.version,
				title: "Updated\n\u202Etracker",
				versionDescription: "Later version",
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "Updated details" } }] },
			},
			{ operationId: newOperationId() },
		);
		const file = session.sessionManager.getSessionFile();
		assert.ok(file !== undefined);
		const other = await fixture({
			storageRoot: lastRoot(roots).path,
			initialManager: () => SessionManager.open(file),
		});
		other.host.controls.persistentAppendFailure = new Error("Leave the publication unrecorded");
		const before = structuredClone(session.sessionManager.getEntries());
		const pages: string[][] = [];
		const navigate = [
			async () => {
				const { registry } = await publishGalleryDispatch(
					other.host.active().connect("artefact-tool"),
					unpublished,
					"First",
				);
				expect(registry).toStrictEqual({ status: "pending", recordId: registry.recordId, reason: "append-failed" });
				return "Next page";
			},
			() => "Previous page",
			() => "Next page",
			(choices: readonly string[]) => choices[0],
		];
		const notices = await observeTui(session, ui, (_title, options) => {
			pages.push(options);
			const choose = navigate.shift();
			assert.ok(choose);
			return Promise.resolve(choose(options));
		});
		await session.prompt("/artefacts open");
		const publishedAt = version.createdAt.slice(0, 10);

		const first = [
			`1. Updated tracker · v2 · Can comment · ${updated.version.createdAt.slice(0, 10)} · Original`,
			...references
				.slice(0, 4)
				.map((_, index) => `${index + 2}. Local tracker · v1 · Can comment · ${publishedAt} · Reference ${5 - index}`),
			"Next page",
			"Search workspace",
		];
		const second = [
			`6. Local tracker · v1 · Can comment · ${publishedAt} · Reference 1`,
			"Previous page",
			"Search workspace",
		];
		expect({ pages, notices, entries: session.sessionManager.getEntries() }).toStrictEqual({
			pages: [first, second, first, second],
			notices: [{ message: "Sent to your browser · Local tracker · v1 · comment controls", type: "info" }],
			entries: before,
		});
		const [url] = launches;
		assert.ok(url !== undefined);
		const response = await fetchLoopback(url);
		const source = await response.text();
		expect({
			launches,
			comments: source.includes(">Comments</summary>"),
			original: source.includes(">Version 1</span>"),
		}).toStrictEqual({
			launches: [url],
			comments: true,
			original: true,
		});
		other.unsubscribe();
		unsubscribe();
	});

	it.each([
		{
			change: "cancellation",
			choose: () => Promise.resolve(void 0),
			beforeTransfer: () => {},
			events: ["choose"],
			failures: [],
		},
		{
			change: "publication during selection",
			choose: async (options: readonly string[], publish: () => Promise<unknown>) => {
				await publish();
				return options[0];
			},
			beforeTransfer: () => {},
			events: ["choose", "pending", "same leaf"],
			failures: [],
		},
		{
			change: "a late branch change",
			choose: (options: readonly string[]) => Promise.resolve(options[0]),
			beforeTransfer: (advance: () => void) => {
				advance();
			},
			events: ["choose", "launch"],
			failures: [],
		},
		{
			change: "opener failure",
			choose: (options: readonly string[]) => Promise.resolve(options[0]),
			beforeTransfer: () => {},
			events: ["choose", "launch", "transfer"],
			failures: [{ message: "Could not open the artefact in your browser.", type: "error" }],
		},
	])(
		"does not retain an /artefacts open viewer after $change",
		async ({ choose, beforeTransfer, events, failures }) => {
			const launches: string[] = [];
			const observed: string[] = [];
			const { host, ui, unsubscribe } = await fixture({
				composition: {
					staticPreview: {
						prepareLaunch: () => (url, requireCurrent) => {
							launches.push(url);
							observed.push("launch");
							beforeTransfer(() => {
								session.sessionManager.appendCustomEntry("advance");
							});
							requireCurrent();
							observed.push("transfer");
							return { completion: Promise.reject(new Error(`Failed to launch ${url}`)) };
						},
					},
				},
			});
			const { session } = host.runtime;
			const { client, binding } = await publishForInspection(host);
			const notices = await observeTui(session, ui, (_title, options) => {
				observed.push("choose");
				return choose(options, async () => {
					const leaf = session.sessionManager.getLeafId();
					host.controls.persistentAppendFailure = new Error("Keep the committed publication unrecorded");
					const { registry } = await publishGalleryDispatch(client, binding, "Superseded");
					observed.push(registry.status);
					assert.equal(session.sessionManager.getLeafId(), leaf);
					observed.push("same leaf");
				});
			});
			await session.prompt("/artefacts open");
			await session.prompt("/artefacts close");
			expect({ observed, notices }).toStrictEqual({
				observed: events,
				notices: [...failures, { message: "No viewers available to close.", type: "info" }],
			});
			await Promise.all(launches.map((url) => expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError)));
			unsubscribe();
		},
	);

	it.each([0, 1])(
		"rechecks unrecorded publications before opening a followed version after %i more entries",
		async (entries) => {
			const viewers: OpenFollowing[] = [];
			const { host, roots, unsubscribe } = await fixture({
				persistent: true,
				composition: {
					staticPreview: {
						start(ref, reader) {
							assert.ok(reader.openFollowing);
							viewers.push(reader.openFollowing);
							return startNodeInertPreview(ref, reader);
						},
					},
				},
			});
			const { session } = host.runtime;
			session.sessionManager.appendMessage({ role: "user", content: "Open the tracker", timestamp: 1 });
			const { binding } = await publishForInspection(host);
			const file = session.sessionManager.getSessionFile();
			assert.ok(file !== undefined);
			const other = await fixture({
				storageRoot: lastRoot(roots).path,
				initialManager: () => SessionManager.open(file),
			});
			const client = host.active().connect("artefact-tool");
			await client.open({ target: { kind: "binding", bindingId: binding.id }, viewer: "static" });
			const [openVersion] = viewers;
			assert.ok(openVersion);
			for (let index = 0; index < entries; index++) {
				session.sessionManager.appendCustomEntry("Continue the conversation", {});
			}
			const pending = await openVersion(1, new AbortController().signal);
			try {
				other.host.controls.persistentAppendFailure = new Error("Leave the publication unrecorded");
				const { registry } = await publishGalleryDispatch(
					other.host.active().connect("artefact-tool"),
					binding,
					"Next",
				);
				expect(registry.status).toBe("pending");
				await expect(pending.deliver(() => Promise.resolve())).rejects.toStrictEqual(
					new AuthoringAdmissionError("stale_runtime"),
				);
			} finally {
				await pending.revoke();
				other.unsubscribe();
				unsubscribe();
			}
		},
	);

	it.each([
		{
			phase: "listing",
			version: 2,
			events: ["start v2", "launch"],
			expectedNotices: [{ message: "Sent to your browser · Local tracker · v2 · read-only", type: "info" }],
		},
		{ phase: "selection", version: 1, events: [], expectedNotices: [] },
		{ phase: "startup", version: 1, events: ["start v1"], expectedNotices: [] },
		{ phase: "lookup", version: 1, events: ["start v1"], expectedNotices: [] },
		{ phase: "handoff", version: 1, events: ["start v1", "launch"], expectedNotices: [] },
	] as const)(
		"checks unrecorded publications from another Pi runtime during /artefacts open $phase",
		async ({ phase, version, events, expectedNotices }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const observed: string[] = [];
			const { host, roots, ui, unsubscribe } = await fixture({
				persistent: true,
				composition: {
					staticPreview: {
						start: async (ref, reader) => {
							observed.push(`start v${ref.version}`);
							await advance.startup?.();
							return startNodeInertPreview(ref, reader);
						},
						prepareLaunch: async () => {
							await advance.lookup?.();
							return () => {
								observed.push("launch");
								return { completion: Promise.resolve(advance.handoff?.()) };
							};
						},
					},
				},
			});
			const { session } = host.runtime;
			session.sessionManager.appendMessage({ role: "user", content: "Open the tracker", timestamp: 1 });
			const { binding } = await publishForInspection(host);
			const file = session.sessionManager.getSessionFile();
			assert.ok(file !== undefined);
			const other = await fixture({
				storageRoot: lastRoot(roots).path,
				initialManager: () => SessionManager.open(file),
			});
			other.host.controls.persistentAppendFailure = new Error("Leave the publication unrecorded");
			const transcript = await readFile(file, "utf8");
			const advance: Partial<Record<typeof phase, () => Promise<void>>> = {
				[phase]: async () => {
					const { registry } = await publishGalleryDispatch(
						other.host.active().connect("artefact-tool"),
						binding,
						"Next",
					);
					expect(registry).toStrictEqual({ status: "pending", recordId: registry.recordId, reason: "append-failed" });
					await expect(readFile(file, "utf8")).resolves.toBe(transcript);
				},
			};
			const pages: string[][] = [];
			const notices = await observeTui(session, ui, async (_title, options) => {
				pages.push(options);
				await advance.selection?.();
				return options[0];
			});
			await advance.listing?.();
			await session.prompt("/artefacts open");
			expect({ pages, observed, notices }).toStrictEqual({
				pages: [
					[
						expect.stringMatching(
							new RegExp(`^1[.] Local tracker · v${version} · Read-only · [0-9: -]+[.][0-9]{3} UTC$`, "u"),
						),
						"Search workspace",
					],
				],
				observed: events,
				notices: expectedNotices,
			});
			other.unsubscribe();
			unsubscribe();
		},
	);

	it("checks the /artefacts open binding after desktop lookup and before transferring the URL", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const lookup = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<boolean>();
		const events: string[] = [];
		const handoff: DesktopHandoffDependencies = {
			platform: "linux",
			nodeExecutable: "/host/bin/node",
			bootstrapPath: () => "/package/dist/node/pi/desktop-url-exec.js",
			childProcessDebugEnabled: () => false,
			environment: () => ({ PATH: "/host/bin" }),
			realpath: (path) => Promise.resolve(path),
			isDirectory: (path) => Promise.resolve(path === "/host/bin"),
			isExecutableFile: () => {
				events.push("lookup");
				lookup.resolve();
				return resume.promise;
			},
			spawn: () => {
				const stdin = new PassThrough();
				stdin.on("data", () => {
					events.push("transfer");
				});
				const child = Object.assign(new ChildProcess(), { stdin });
				queueMicrotask(() => {
					child.emit("exit", 0);
				});
				return child;
			},
		};
		const host = await nativeHost({
			persistent: true,
			register: (pi, _lifecycle, paths) => createStandaloneArtefacts(handoff, () => paths.agentDir)(pi),
		});
		const { session } = host.runtime;
		session.sessionManager.appendMessage({ role: "user", content: "Open the tracker", timestamp: 1 });
		const { binding } = await publishForInspection(host);
		const file = session.sessionManager.getSessionFile();
		assert.ok(file !== undefined);
		const other = await nativeHost({
			storageRoot: join(host.directory, "agent", "artefacts"),
			workspaceId: join(host.directory, "work"),
			initialManager: () => SessionManager.open(file),
		});
		other.controls.persistentAppendFailure = new Error("Leave the publication unrecorded");
		const rows: string[][] = [];
		const notices = await observeTui(
			session,
			() => session.extensionRunner.getUIContext(),
			(_title, options) => {
				rows.push(options);
				return Promise.resolve(options[0]);
			},
		);
		const opening = session.prompt("/artefacts open");
		try {
			await expect(Promise.race([lookup.promise.then(() => "lookup"), opening])).resolves.toBe("lookup");
			const { registry } = await publishGalleryDispatch(other.active().connect("artefact-tool"), binding, "Next");
			expect(registry).toStrictEqual({ status: "pending", recordId: registry.recordId, reason: "append-failed" });
		} finally {
			resume.resolve(true);
			await opening;
		}
		expect({ events, notices }).toStrictEqual({ events: ["lookup"], notices: [] });
		await session.prompt("/artefacts open");
		expect(rows).toStrictEqual([
			[expect.stringMatching(/^1\. Local tracker · v1 · Can comment · /u), "Search workspace"],
			[expect.stringMatching(/^1\. Local tracker · v2 · Access unknown · /u), "Search workspace"],
		]);
		expect({ events, notices }).toStrictEqual({
			events: ["lookup", "lookup", "transfer"],
			notices: [{ message: "Sent to your browser · Local tracker · v2 · comment controls", type: "info" }],
		});
	});

	it.each(["/artefacts", "/artefacts open"])(
		"inserts the example prompt from %s without submitting",
		async (command) => {
			const { host, ui, unsubscribe } = await fixture();
			const { session } = host.runtime;
			const before = structuredClone(session.sessionManager.getEntries());
			let editor = "Use short sentences. ";
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...ui(),
					select: (_title, options) => Promise.resolve(options.find((option) => option === "Insert example prompt")),
					getEditorText: () => editor,
					setEditorText: (text) => {
						editor = text;
					},
					pasteToEditor: (text) => {
						editor += text;
					},
				},
			});
			await session.prompt(command);
			expect({ editor, entries: session.sessionManager.getEntries(), errors: host.errors }).toStrictEqual({
				editor: "Use short sentences. Make an artefact to explain a solar eclipse",
				entries: before,
				errors: [],
			});
			unsubscribe();
		},
	);

	it("opens this session's catalogue from Browse history on the picker", async () => {
		const { host, ui, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const titles: string[] = [];
		const notices = await observeTui(session, ui, (title, options) => {
			titles.push(title);
			return Promise.resolve(options.find((option) => option === "Browse history"));
		});
		await session.prompt("/artefacts");
		expect({ titles: titles.slice(1), notices }).toStrictEqual({
			titles: ["Library · Created in this session\nSee branch selections in /artefacts\nNo artefacts yet."],
			notices: [],
		});
		unsubscribe();
	});

	it.each([
		{ command: '/artefacts open {"scope":"global"}', scope: "this workspace", query: '{"scope":"global"}' },
		{ command: "/artefacts open {", scope: "this workspace", query: "{" },
		{ command: '/artefacts list {"scope":"global","query":"{"}', scope: "any workspace", query: "{" },
	])("distinguishes literal text from structured queries in $command", async ({ command, scope, query }) => {
		const { host, ui, unsubscribe } = await fixture();
		const { session } = host.runtime;
		const titles: string[] = [];
		const notices = await observeTui(session, ui, (title) => {
			titles.push(title);
			return Promise.resolve(void 0);
		});
		await session.prompt(command);
		expect({ titles, notices }).toStrictEqual({
			titles: [
				`Library · Created in ${scope}\nSee branch selections in /artefacts\nSearch · ${query}\nNo matches. Try another search.`,
			],
			notices: [],
		});
		unsubscribe();
	});

	it.each([
		{ persistent: false, viewerAccess: "read-only", comments: false },
		{ persistent: true, viewerAccess: "comment-controls", comments: true },
	])("opens checked static source with $viewerAccess", async ({ persistent, viewerAccess, comments }) => {
		const launches: string[] = [];
		const { host, roots, ui, unsubscribe } = await fixture({
			persistent,
			viewerCommentTiming: { monotonicNow: () => 0, scheduleExpiry: () => () => {} },
			composition: {
				nativeReview: { pointIo: nodePiSavedPointIo },
				staticPreview: {
					viewerId: () => "private-viewer-id",
					prepareLaunch: () => (url) => {
						launches.push(url);
						return { completion: Promise.resolve() };
					},
				},
			},
		});
		const { session } = host.runtime;
		await session.bindExtensions({ mode: "tui", uiContext: ui() });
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
		const [url] = launches;
		assert.ok(url !== undefined);
		const transcript = JSON.stringify(session.sessionManager.getEntries());
		expect([url, "private-viewer-id"].filter((detail) => transcript.includes(detail))).toStrictEqual([]);
		expect(results).toStrictEqual([
			{
				isError: false,
				structuredContent: {
					schemaVersion: 1,
					ok: true,
					action: "open",
					value: {
						kind: "binding",
						ref: published.version.ref,
						title: published.version.title,
						access: viewerAccess,
						launch: "opened",
						execution: { status: "inert" },
					},
				},
			},
		]);
		const response = await fetch(url);
		const source = await response.text();
		const run = elements(source, ["button"]).find((button) => button.attributes["id"] === "run-artefact");
		const interactiveUrl = run?.attributes["data-url"];
		assert.ok(interactiveUrl !== undefined);
		assert.notEqual(new URL(interactiveUrl, url).origin, new URL(url).origin);
		expect({
			status: response.status,
			source: source.includes("Native tool source"),
			comments: source.includes(">Comments</summary>"),
			appends: host.appendCalls,
			operations: await client.operations(),
		}).toStrictEqual({ status: 200, source: true, comments, ...before });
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
				preview: page.includes(">Preview</button>"),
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

	it("asks the original Pi UI for native page data access on each run", async () => {
		const { host, ui, unsubscribe } = await fixture({
			persistent: true,
			composition: { nativeReview: { pointIo: nodePiSavedPointIo } },
			viewerCommentTiming: { monotonicNow: () => 0, scheduleExpiry: () => () => {} },
		});
		const { session } = host.runtime;
		const select = vi
			.fn<ExtensionUIContext["select"]>(() => Promise.resolve("Allow for this run"))
			.mockResolvedValueOnce("Don’t allow");
		const replacement = vi.fn<ExtensionUIContext["select"]>(() => Promise.resolve("Allow for this run"));
		await session.bindExtensions({ mode: "tui", uiContext: { ...ui(), select } });
		const { binding, client, version } = await publishForInspection(
			host,
			true,
			"Household accounts and expenditure 2026: personal",
		);
		const { url } = await client.open({ target: { kind: "binding", bindingId: binding.id }, viewer: "static" });
		const viewer = await fetchLoopback(url);
		const page = await viewer.text();
		const run = elements(page, ["button"]).find(({ attributes }) => attributes["id"] === "run-with-data");
		const path = run?.attributes["data-endpoint"];
		assert.ok(path !== undefined);
		const endpoint = new URL(path, url);
		assert.equal(endpoint.origin, new URL(url).origin);
		const post = async (request: unknown) => {
			const response = await fetch(endpoint, {
				method: "POST",
				headers: { Origin: endpoint.origin, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ request: JSON.stringify(request) }),
				redirect: "error",
			});
			const body: unknown = await response.json();
			return { status: response.status, body };
		};
		const denied = { status: 403, body: { ok: false, code: "denied" } };
		const grant = { action: "grant" };
		await expect(post(grant)).resolves.toStrictEqual(denied);
		const approved = await post(grant);
		const token = dataFields(dataFields(approved.body).get("value")).get("token");
		expect(approved).toStrictEqual({ status: 200, body: { ok: true, value: { token } } });
		const get = { action: "get", token, input: { key: "notes" } };
		await expect(post(get)).resolves.toStrictEqual({ status: 200, body: { ok: true, value: {} } });
		session.extensionRunner.setUIContext({ ...ui(), select: replacement }, "tui");
		const stale = await post(get);
		const refused = await post(grant);
		const original = select.mock.calls.map(([title, choices, options]) => ({
			title,
			choices,
			kind: options?.blockedKind,
			cancellable: options?.signal instanceof AbortSignal,
		}));
		const prompt = {
			title: `${version.title} · v${version.ref.version} · ${version.createdAt.slice(0, -1).replace("T", " ")} UTC\nAllow this page to read, change and delete its local documents?\nClosing this run, changing branch or reloading Pi ends access. Save before publishing an update or selecting a version for this copy. Saved changes persist. The agent gets no access from this choice.`,
			choices: ["Don’t allow", "Allow for this run"],
			kind: "permission",
			cancellable: true,
		};
		expect({ stale, refused, original, replacement: replacement.mock.calls }).toStrictEqual({
			stale: denied,
			refused: denied,
			original: [prompt, prompt],
			replacement: [],
		});
		unsubscribe();
	});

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
			const comments = elements(page, ["div"]).find((div) => div.attributes["id"] === "viewer-comments");
			const path = comments?.attributes["data-url"];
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
		const { host, roots, ui, unsubscribe } = await fixture({
			composition: { staticPreview: { now: () => new Date("2026-12-10T14:15:16Z") } },
		});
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
		const previewLabel = "1. Open viewers · v1 · opened 2026-12-10 14:15:16 UTC";
		const galleryLabel = "Library (this session) · opened 2026-12-10 14:15:16 UTC";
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

	const forkWarning =
		"One or more artefacts were published after this point. Their drafts stayed in the original session. Fork after publication to edit a saved version.";

	it.each([
		{ mode: "tui", diagnostics: [], notices: [], widgets: [[forkWarning], undefined] },
		{ mode: "rpc", diagnostics: [], notices: [{ message: forkWarning, type: "warning" }], widgets: [] },
		{ mode: "json", diagnostics: [forkWarning], notices: [], widgets: [] },
	] as const)(
		"explains a missing draft when navigating to an earlier branch in $mode mode",
		async ({ mode, diagnostics, notices, widgets }) => {
			await expect(historicalFork(mode)).resolves.toStrictEqual({ diagnostics, notices, widgets, errors: [] });
		},
	);

	it("reports a failed startup pin check without disclosing the store path", async () => {
		const { locks, failNextAcquisition } = controlledReferenceLocks();
		const diagnostics: string[] = [];
		const host = await nativeHost({
			mode: "json",
			register: (pi, _lifecycle, paths) =>
				createStandaloneArtefacts(noDesktopLaunch(), () => paths.agentDir, {
					storeOptions: { locks },
					writeDiagnostic: (message) => {
						diagnostics.push(message);
					},
				})(pi),
		});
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
		const { host, ui, unsubscribe } = await fixture({
			composition: { staticPreview: { now: () => new Date("2026-12-10T14:15:16Z") } },
		});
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
		const label = "1. Library (all workspaces) · opened 2026-12-10 14:15:16 UTC";
		expect({ prompts, notices, status: response.status }).toStrictEqual({
			prompts: [{ title: "Choose a viewer to close", options: [label] }, viewerConfirmation(label)],
			notices: [],
			status: 200,
		});
		unsubscribe();
	});

	it("paginates open viewers and keeps the selected gallery on cancellation", async () => {
		const { host, ui, unsubscribe } = await fixture({
			composition: { staticPreview: { now: () => new Date("2026-12-10T14:15:16Z") } },
		});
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
		const labels = galleries.map((_, index) => `${index + 1}. Library (this session) · opened 2026-12-10 14:15:16 UTC`);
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
					prepareLaunch: () => (url) => {
						launched.push(url);
						return { completion: Promise.resolve() };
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
			notices: [{ message: "Sent the library for this workspace to your browser.", type: "info" }],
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
			provenance: [false, false],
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
					prepareLaunch: () => (url) => {
						launched.push(url);
						return { completion: Promise.resolve() };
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
				notices: [retry, { message: "Sent the library for this session to your browser.", type: "info" }],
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
			const host = await nativeHost({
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
		const host = await nativeHost({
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
							prepareLaunch: (signal) => prepareDesktopPreview(signal, handoff, paths.cwd),
						},
					},
				}),
		});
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
						prepareLaunch: () => (url, requireCurrent) => {
							requireCurrent();
							launches.push(url);
							return { completion: Promise.resolve() };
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
		const host = await nativeHost({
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
							prepareLaunch: (signal) => prepareDesktopPreview(signal, handoff, paths.cwd),
							scheduleLaunchTimeout: () => () => {},
						},
					},
				}),
		});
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
			notices: [
				{
					message: "Pi could not send the library to your browser. Use /artefacts list to browse in Pi.",
					type: "error",
				},
			],
			trigger: ({ finishOpener }) => {
				finishOpener.reject(new Error("Helper refused the URL"));
			},
		},
		{
			outcome: "handoff deadline",
			openerAborted: true,
			notices: [
				{
					message: "Pi could not send the library to your browser. Use /artefacts list to browse in Pi.",
					type: "error",
				},
			],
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
				notices: [{ message: "Sent the library for this session to your browser.", type: "info" }],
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
					prepareLaunch: (signal) => (url) => {
						entered.resolve({ url, signal });
						return { completion: finish.promise };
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
				notices: [
					{
						message: "Pi could not send the library to your browser. Use /artefacts list to browse in Pi.",
						type: "error",
					},
				],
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
						prepareLaunch: () => () => ({ completion: Promise.resolve() }),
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
			notice: "No browser opener is configured. Use /artefacts list to browse the library in Pi.",
		},
		{
			command: "/artefacts gallery",
			withOpener: true,
			scopes: ["session"],
			notice: "Pi could not send the library to your browser. Use /artefacts list to browse in Pi.",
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
					prepareLaunch: () => () => {
						calls.push("launch");
						return { completion: Promise.resolve() };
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
					prepareLaunch: (signal) => (url) => {
						launches.push({ url, aborted: signal.aborted });
						return { completion: Promise.resolve() };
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
			toolValue: (ref: VersionRef) => ({
				kind: "version",
				ref,
				title: "Local handoff",
				access: "read-only",
				launch: "opened",
				execution: { status: "inert" },
			}),
		},
		{
			kind: "gallery",
			target: () => ({ kind: "gallery", scope: "session" }) as const,
			toolValue: () => ({ kind: "gallery", launch: "opened" }),
		},
	])("hands off only an explicitly launched standalone $kind Open", async ({ target, toolValue }) => {
		const calls: Parameters<DesktopHandoffDependencies["spawn"]>[] = [];
		const requests: unknown[] = [];
		const host = await nativeHost({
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
		expect(outcomes).toStrictEqual([
			{
				isError: false,
				structuredContent: {
					schemaVersion: 1,
					ok: true,
					action: "open",
					value: toolValue(published.version.ref),
				},
			},
		]);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(url);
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
		await host.runtime.session.prompt("/artefacts config");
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
		const root = join(value.host.directory, "agent/artefacts");
		const next = join(value.host.directory, "local artefacts");
		await value.host.runtime.session.prompt(`/artefacts config storageRoot ${next}`);
		expect(notifications).toStrictEqual([
			{
				message: `Artefact storage (default)\n${root}\nChange with /artefacts config storageRoot <absolute path>.`,
				type: "info",
			},
			{
				message: `Artefact storage (agent)\n${next}\nCurrently using ${root}\nRun /reload to switch stores. Existing files stay in place.\nSave private comments first. Reloading revokes viewer URLs and data permissions.`,
				type: "info",
			},
		]);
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

	it.each(["/artefacts", "/artefacts help", "/artefacts opne"])(
		"explains how to list artefacts in plain print mode for %s",
		async (command) => {
			const value = await fixture({ mode: "print" });
			await value.host.runtime.session.prompt(command);
			expect({ results: value.results, errors: value.host.errors }).toStrictEqual({
				results: [],
				errors: [
					{
						extensionPath: "command:artefacts",
						event: "command",
						error: "Use the artefact list tool in plain print mode. Open the Pi terminal for the interactive picker.",
					},
				],
			});
			value.unsubscribe();
		},
	);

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
