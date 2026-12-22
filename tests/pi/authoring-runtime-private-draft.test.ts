import assert from "node:assert/strict";
import { appendFile, copyFile, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setImmediate } from "node:timers/promises";

import { InteractiveMode, SessionManager } from "@earendil-works/pi-coding-agent";
import pMap from "p-map";
import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type {
	DraftRequestAuthority,
	ExactReviewDraftSelection,
	ExactReviewDraftState,
} from "../../src/domain/exact-review-draft.ts";
import { ReviewConflictError } from "../../src/domain/review-journal.ts";
import { registerPiAuthoringLifecycle } from "../../src/pi/authoring-runtime.ts";
import type { AuthoringClient } from "../../src/pi/authoring-runtime.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import type { NativePiAuthoringOptions } from "../../src/pi/native-authoring.ts";
import { withBrowserReviewDialog } from "../../src/pi/native-review-draft-command.ts";
import { bindPrivateReviewPresenter, nativeReviewCommands } from "../../src/pi/private-review-commands.ts";
import { nodePiSavedPointIo } from "../../src/pi/saved-point-io.ts";
import type { PiSavedPointIo } from "../../src/pi/saved-point-io.ts";
import { createNodePrivateReviewFormPresenter } from "../../src/server/node-private-review-form.ts";
import type { PrivateReviewFormPresenter, PrivateReviewFormRequest } from "../../src/server/private-review-form.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { VersionEnvelopeError } from "../../src/storage/version-envelopes.ts";
import { loadFixtureLibraries } from "../service/fixture-libraries.ts";
import { loadSdkPublicExport } from "./artefact-tool-fixture.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";
import { captureTerminal } from "./interactive-terminal-fixture.ts";

type Host = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const hosts: Host[] = [];

async function host(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const fixture = await authoringRuntimeFixture({
		persistent: true,
		create: { loadLibraries: loadFixtureLibraries },
		register: (pi, lifecycle) =>
			registerPiAuthoringLifecycle(pi, {
				...lifecycle,
				composition: {
					...lifecycle.composition,
					nativeReview: { pointIo: nodePiSavedPointIo },
				},
			}),
		...options,
	});
	hosts.push(fixture);
	return fixture;
}

interface NativeDraftHostOptions extends Pick<NativePiAuthoringOptions, "storeOptions"> {
	readonly mode?: "print" | "json" | "rpc";
	readonly presentPrivateReviewForm?: PrivateReviewFormPresenter;
	readonly pointIo?: PiSavedPointIo;
	readonly beforeShutdown?: () => Promise<void>;
}

async function nativeHost({
	mode = "print",
	pointIo = nodePiSavedPointIo,
	beforeShutdown,
	presentPrivateReviewForm,
	...options
}: NativeDraftHostOptions = {}) {
	const fixture = await host({
		mode,
		register: (pi, _lifecycle, paths) => {
			if (beforeShutdown !== undefined) {
				pi.on("session_shutdown", beforeShutdown);
			}
			if (presentPrivateReviewForm !== undefined) {
				bindPrivateReviewPresenter(pi, presentPrivateReviewForm);
			}
			return registerNativePiAuthoring(pi, {
				...options,
				createOptions: { loadLibraries: loadFixtureLibraries },
				getAgentDir: () => paths.agentDir,
				composition: { nativeReview: { pointIo } },
			});
		},
	});
	return { fixture, session: fixture.runtime.session };
}

async function publish(fixture: ReadonlyDeep<Host>, feedback: "pi" | "consumer" = "consumer") {
	const manager = fixture.runtime.session.sessionManager;
	manager.appendMessage({ role: "user", content: "Original conversation", timestamp: 1 });
	const client = fixture.active().connect("private-draft-test");
	const { binding } = await client.create(
		{ format: "html", title: "Draft target", description: "Native draft fixture", feedback },
		{ operationId: newOperationId() },
	);
	const result = await client.publish(
		{
			bindingId: binding.id,
			expectedBindingGeneration: binding.generation,
			versionDescription: "First version",
			source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "<p>Target</p>" } }] },
		},
		{ operationId: newOperationId() },
	);
	const file = manager.getSessionFile();
	assert.ok(file !== undefined);
	const selection: ExactReviewDraftSelection = {
		bindingId: result.binding.id,
		expectedBindingGeneration: result.binding.generation,
		ref: result.version.ref,
	};
	return { manager, selection, file };
}

function advance(client: ReadonlyDeep<AuthoringClient>, selection: ExactReviewDraftSelection) {
	return client.publish(
		{
			bindingId: selection.bindingId,
			expectedBindingGeneration: selection.expectedBindingGeneration,
			base_version: selection.ref.version,
			versionDescription: "New version",
			source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "<p>Next</p>" } }] },
		},
		{ operationId: newOperationId() },
	);
}

function admit(fixture: ReadonlyDeep<Host>, selection: ExactReviewDraftSelection) {
	return nativeReviewCommands(fixture.active()).admit(fixture.context(), selection);
}

const userComment = "Private review draft 🦊\nSecond line";

function firstSave(selection: ExactReviewDraftSelection) {
	const { ref, expectedBindingGeneration } = selection;
	return {
		action: "save",
		input: { ref, expectedBindingGeneration, operationId: newOperationId(), expectedRevision: 0, userComment },
	} as const;
}

async function saveInitial(fixture: ReadonlyDeep<Host>, selection: ExactReviewDraftSelection) {
	const review = await admit(fixture, selection);
	const mutation = firstSave(selection);
	await review.mutate(mutation);
	return { review, mutation };
}

function interruptedRelease() {
	const kernel = new KernelLocks();
	const closing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let interrupt = true;
	const locks: KernelLockProvider = {
		probe: (path) => kernel.probe(path),
		acquire: async (path, options) => {
			const lock = await kernel.acquire(path, options);
			if (!basename(path).startsWith("review-") || !interrupt) {
				return lock;
			}
			interrupt = false;
			return {
				run: (operation, signal) => lock.run(operation, signal),
				close: async () => {
					closing.resolve();
					await release.promise;
					await lock.close();
					throw new Error("Review lock cleanup failed after release");
				},
			};
		},
	};
	return { locks, closing: closing.promise, release: release.resolve };
}

function holdOperationSettlement() {
	const kernel = new KernelLocks();
	const unlocked = Promise.withResolvers<void>();
	const settle = Promise.withResolvers<void>();
	let holdNext = false;
	const locks: KernelLockProvider = {
		probe: (path) => kernel.probe(path),
		acquire: async (path, options) => {
			const lock = await kernel.acquire(path, options);
			const { ownedFileIdentity } = lock;
			if (!holdNext || basename(path) !== "operations.lock" || ownedFileIdentity === undefined) {
				return lock;
			}
			holdNext = false;
			return {
				ownedFileIdentity: () => ownedFileIdentity.call(lock),
				run: (operation, signal) => lock.run(operation, signal),
				close: async () => {
					await lock.close();
					unlocked.resolve();
					await settle.promise;
				},
			};
		},
	};
	return {
		locks,
		unlocked: unlocked.promise,
		settle: settle.resolve,
		hold: () => {
			holdNext = true;
		},
	};
}

function localReviewForm() {
	const opened = Promise.withResolvers<URL>();
	const present = createNodePrivateReviewFormPresenter({
		monotonicNow: () => 0,
		scheduleExpiry: () => () => {},
		open: (url, _signal, requireCurrent) => {
			requireCurrent();
			opened.resolve(new URL(url));
			return Promise.resolve();
		},
	});
	return { opened: opened.promise, present };
}

function holdSavedPointClose() {
	const kernel = new KernelLocks();
	const descriptorClosing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const closed: { resource: "descriptor" | "lease"; active: boolean }[] = [];
	let hold = false;
	let running = 0;
	const pointIo: PiSavedPointIo = {
		...nodePiSavedPointIo,
		open: async (path) => {
			const descriptor = await nodePiSavedPointIo.open(path);
			return {
				...descriptor,
				close: async () => {
					if (hold) {
						descriptorClosing.resolve();
						await release.promise;
					}
					await descriptor.close();
					if (hold) {
						closed.push({ resource: "descriptor", active: running > 0 });
					}
				},
			};
		},
	};
	const locks: KernelLockProvider = {
		probe: (path) => kernel.probe(path),
		acquire: async (path, options) => {
			const lock = await kernel.acquire(path, options);
			const { ownedFileIdentity } = lock;
			if (!basename(path).startsWith("runtime-") || ownedFileIdentity === undefined) {
				return lock;
			}
			return {
				ownedFileIdentity: () => ownedFileIdentity.call(lock),
				run: async (operation, signal) => {
					running += 1;
					try {
						return await lock.run(operation, signal);
					} finally {
						running -= 1;
					}
				},
				close: async () => {
					await lock.close();
					closed.push({ resource: "lease", active: running > 0 });
				},
			};
		},
	};
	return {
		pointIo,
		locks,
		descriptorClosing: descriptorClosing.promise,
		closed,
		hold: () => {
			hold = true;
		},
		release: release.resolve,
	};
}

function captureBrowserForm() {
	const opened = Promise.withResolvers<PrivateReviewFormRequest>();
	const finish = Promise.withResolvers<void>();
	return {
		opened: opened.promise,
		finish: finish.resolve,
		present: async (request: PrivateReviewFormRequest) => {
			const closed = Promise.withResolvers<void>();
			const abort = () => {
				closed.resolve();
			};
			request.signal.addEventListener("abort", abort, { once: true });
			try {
				request.signal.throwIfAborted();
				opened.resolve(request);
				await Promise.race([closed.promise, finish.promise]);
			} finally {
				request.signal.removeEventListener("abort", abort);
			}
		},
	};
}

const browserAuthority: DraftRequestAuthority = { signal: new AbortController().signal, requireCurrent: () => {} };

async function browserDraft(
	form: Readonly<Pick<PrivateReviewFormRequest, "presentDraft">>,
): Promise<ExactReviewDraftState> {
	const shown = Promise.withResolvers<ExactReviewDraftState>();
	await form.presentDraft((state) => {
		shown.resolve(state);
	}, browserAuthority);
	return shown.promise;
}

function pauseDraftAdmission() {
	const kernel = new KernelLocks();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let pause = false;
	const locks: KernelLockProvider = {
		probe: (path) => kernel.probe(path),
		acquire: async (path, options) => {
			const lock = await kernel.acquire(path, options);
			if (!pause || !basename(path).startsWith("review-")) {
				return lock;
			}
			pause = false;
			return {
				run: (use, signal) =>
					lock.run(async (scope) => {
						entered.resolve();
						await release.promise;
						return use(scope);
					}, signal),
				close: () => lock.close(),
			};
		},
	};
	return {
		locks,
		pause: () => {
			pause = true;
		},
		entered: entered.promise,
		release: release.resolve,
	};
}

function unexpectedCompletion(message: string): () => never {
	return () => {
		throw new Error(message);
	};
}

async function closeHosts(): Promise<void> {
	await pMap(hosts.splice(0).toReversed(), (fixture) => fixture.close(), { concurrency: 1 });
}

type Session = Host["runtime"]["session"];
type StreamFunction = Session["agent"]["streamFunction"];
type AssistantStream = Awaited<ReturnType<StreamFunction>>;

function hasAssistantStreamFactory(
	value: unknown,
): value is { createAssistantMessageEventStream: () => AssistantStream } {
	return (
		typeof value === "object" &&
		value !== null &&
		"createAssistantMessageEventStream" in value &&
		typeof value.createAssistantMessageEventStream === "function"
	);
}

async function continueConversation(
	session: Readonly<Pick<Session, "prompt">>,
	installStream: (stream: StreamFunction) => () => void,
): Promise<void> {
	const sdk = await loadSdkPublicExport("@earendil-works/pi-ai");
	assert.ok(hasAssistantStreamFactory(sdk));
	const restore = installStream((model) => {
		const stream = sdk.createAssistantMessageEventStream();
		stream.push({
			type: "done",
			reason: "stop",
			message: {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content: [{ type: "text", text: "The conversation continues." }],
				stopReason: "stop",
				timestamp: 2,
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
		return stream;
	});
	try {
		await session.prompt("Continue the original conversation");
	} finally {
		restore();
	}
}

async function assertAnnotationRoundTrip(
	review: Readonly<Awaited<ReturnType<typeof admit>>>,
	{ ref }: ExactReviewDraftSelection,
): Promise<void> {
	const input = { operationId: newOperationId(), expectedRevision: 0, userComment: "Persisted annotation" };
	const receipt = await review.submitDocument(input, browserAuthority);
	assert.ok(receipt.annotationId !== undefined);
	await expect(review.submitDocument(input, browserAuthority)).resolves.toStrictEqual(receipt);
	await expect(review.documentAnnotations({}, browserAuthority)).resolves.toStrictEqual({
		revision: 1,
		items: [
			{
				id: receipt.annotationId,
				ref,
				kind: "document",
				userComment: input.userComment,
				submittedFrom: "trusted-shell",
			},
		],
	});
}

describe("whole-document annotations", () => {
	afterEach(closeHosts);

	it.each(["pi", "consumer"] as const)(
		"respects the %s recipient when sharing a private comment",
		async (recipient) => {
			const fixture = await host();
			const { selection, manager, file } = await publish(fixture, recipient);
			const review = await admit(fixture, selection);
			const input = { operationId: newOperationId(), expectedRevision: 0, userComment: "Revise the heading" };
			const { annotationId } = await review.submitDocument(input, browserAuthority);
			assert.ok(annotationId);
			const parsed = parseIdentifier("batch", "batch_11111111-1111-4111-8111-111111111111");
			assert.ok(parsed.ok);
			const batchId = parsed.value;
			const messages = () =>
				SessionManager.open(file)
					.getEntries()
					.filter((entry) => entry.type === "custom_message")
					.map((entry) => entry.customType);
			const originalLeaf = manager.getLeafId();
			const result = await Promise.allSettled([
				review.feedback(
					{ action: "send", batchId, expectedRevision: 1, annotationIds: [annotationId] },
					browserAuthority,
				),
			]);
			const reopened = await admit(fixture, selection);
			const page = await reopened.documentAnnotations({}, browserAuthority);
			const outcomes = {
				pi: {
					status: "fulfilled",
					delivered: ["pi-artefacts:feedback"],
					advanced: true,
					feedback: { batchId, status: "sent" },
				},
				consumer: { status: "rejected", delivered: [], advanced: false, feedback: undefined },
			};
			expect({
				status: result[0].status,
				delivered: messages(),
				advanced: manager.getLeafId() !== originalLeaf,
				feedback: page.items[0]?.feedback,
			}).toStrictEqual(outcomes[recipient]);
		},
	);

	it("replays a committed Add after its request disconnects without renewing the Pi session", async () => {
		const fixture = await host();
		const { selection } = await publish(fixture);
		const review = await admit(fixture, selection);
		const request = new AbortController();
		const firstAccess: DraftRequestAuthority = {
			signal: request.signal,
			requireCurrent: () => {
				request.signal.throwIfAborted();
			},
		};
		const input = { operationId: newOperationId(), expectedRevision: 0, userComment: "Recover the original comment" };
		const receipt = await review.submitDocument(input, firstAccess);
		const disconnected = new Error("Browser disconnected before receiving the Add response");
		request.abort(disconnected);
		expect(() => {
			review.requireDelivery(firstAccess);
		}).toThrow(disconnected);
		const replay = await review.submitDocument(input, browserAuthority);
		const page = await review.documentAnnotations({}, browserAuthority);
		expect({ replay, page }).toStrictEqual({
			replay: receipt,
			page: {
				revision: 1,
				items: [
					{
						id: receipt.annotationId,
						ref: selection.ref,
						kind: "document",
						userComment: input.userComment,
						submittedFrom: "trusted-shell",
					},
				],
			},
		});
	});

	it("submits and replays a comment without using or changing the private draft", async () => {
		const fixture = await host();
		const { selection, file, manager } = await publish(fixture);
		const transcript = await readFile(file, "utf8");
		const review = await admit(fixture, selection);
		await review.mutate(firstSave(selection));
		const input = { operationId: newOperationId(), expectedRevision: 0, userComment: "Submitted comment 🦊" };
		const authority: DraftRequestAuthority = { signal: new AbortController().signal, requireCurrent: () => {} };
		const first = await review.submitDocument(input, authority);
		const second = await review.submitDocument(input, authority);
		assert.ok(first.annotationId !== undefined);
		await expect(
			review.submitDocument({ ...input, userComment: "Different comment" }, authority),
		).rejects.toMatchObject({
			name: "ReviewConflictError",
			kind: "operation",
		});
		const reopened = await admit(fixture, selection);
		const submitted = await reopened.documentAnnotations({}, authority);
		expect({
			first,
			second,
			submitted,
			draft: await reopened.read(),
			transcript: await readFile(file, "utf8"),
		}).toStrictEqual({
			first: { operationId: input.operationId, revision: 1, annotationId: first.annotationId },
			second: { operationId: input.operationId, revision: 1, annotationId: first.annotationId },
			submitted: {
				revision: 1,
				items: [
					{
						id: first.annotationId,
						ref: selection.ref,
						kind: "document",
						userComment: input.userComment,
						submittedFrom: "trusted-shell",
					},
				],
			},
			draft: { status: "saved", target: { kind: "document" }, revision: 1, userComment },
			transcript,
		});
		const originalLeaf = manager.getLeafId();
		const { session } = fixture.runtime;
		await continueConversation(session, (stream) => {
			const previous = session.agent.streamFunction;
			session.agent.streamFunction = stream;
			return () => {
				session.agent.streamFunction = previous;
			};
		});
		assert.notEqual(manager.getLeafId(), originalLeaf);
		await expect(review.documentAnnotations({}, authority)).rejects.toMatchObject({ name: "AuthoringAdmissionError" });
		const descendant = await admit(fixture, selection);
		const offers: (ExactReviewDraftState | undefined)[] = [];
		await descendant.earlierDraft(authority, (state) => {
			offers.push(state);
		});
		expect({
			page: await descendant.documentAnnotations({}, authority),
			draft: await descendant.read(),
			offers,
		}).toStrictEqual({
			page: submitted,
			draft: { status: "empty", revision: 0 },
			offers: [{ status: "saved", target: { kind: "document" }, revision: 1, userComment }],
		});
		await expect(descendant.submitDocument(input, authority)).rejects.toMatchObject({
			name: "ReviewConflictError",
			kind: "operation",
		});
	});

	it("uses the full workspace identity without imposing the journal owner text limit", async () => {
		const fixture = await host({ workspaceId: `/${"w".repeat(1023)}` });
		const { selection } = await publish(fixture);
		const review = await admit(fixture, selection);
		const input = { operationId: newOperationId(), expectedRevision: 0, userComment: "A comment in a long workspace" };
		const invalid = review.submitDocument({ ...input, userComment: "Not allowed\u001B" }, browserAuthority);
		await expect(invalid).rejects.toMatchObject({ name: "InputValidationError" });
		const submitted = await review.submitDocument(input, browserAuthority);
		assert.ok(submitted.annotationId !== undefined);
		await expect(review.documentAnnotations({}, browserAuthority)).resolves.toStrictEqual({
			revision: 1,
			items: [
				{
					id: submitted.annotationId,
					ref: selection.ref,
					kind: "document",
					userComment: input.userComment,
					submittedFrom: "trusted-shell",
				},
			],
		});
	});

	it("opens and submits annotations in a persisted Pi session with a long ID", async () => {
		const sessionId = "s".repeat(257);
		const fixture = await host({
			initialManager: async (cwd) => {
				const path = join(cwd, "explicit-session.jsonl");
				await writeFile(
					path,
					`${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00Z", cwd })}\n`,
				);
				return SessionManager.open(path);
			},
		});
		const { manager, selection } = await publish(fixture);
		expect(manager.getSessionId()).toBe(sessionId);
		const review = await admit(fixture, selection);
		await expect(review.documentAnnotations({}, browserAuthority)).resolves.toStrictEqual({ revision: 0, items: [] });
		await assertAnnotationRoundTrip(review, selection);
	});

	it("submits from a persisted Pi point with a long leaf ID", async () => {
		const fixture = await host();
		const { manager, selection, file } = await publish(fixture);
		const parentId = manager.getLeafId();
		const [root] = fixture.roots;
		assert.ok(parentId !== null);
		assert.ok(root !== undefined);
		await fixture.runtime.dispose();
		const leafId = "leaf-".padEnd(300, "l");
		await appendFile(
			file,
			`${JSON.stringify({ type: "session_info", id: leafId, parentId, timestamp: "2026-01-01T00:00:00Z", name: "Saved point" })}\n`,
		);
		const reopened = await host({ storageRoot: root.path, initialManager: () => SessionManager.open(file) });
		expect(reopened.runtime.session.sessionManager.getLeafId()).toBe(leafId);
		await assertAnnotationRoundTrip(await admit(reopened, selection), selection);
	});

	it("reads only the exact version selected by the checked binding", async () => {
		const fixture = await host();
		const { selection } = await publish(fixture);
		const authority: DraftRequestAuthority = { signal: new AbortController().signal, requireCurrent: () => {} };
		const original = await admit(fixture, selection);
		await original.submitDocument(
			{ operationId: newOperationId(), expectedRevision: 0, userComment: "Version one" },
			authority,
		);
		const client = fixture.active().connect("private-draft-test");
		const { version, binding } = await advance(client, selection);
		await expect(admit(fixture, selection)).rejects.toMatchObject({ name: "ReviewConflictError", kind: "binding" });
		const nextSelection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref };
		const current = await admit(fixture, nextSelection);
		await expect(current.documentAnnotations({}, authority)).resolves.toStrictEqual({ revision: 0, items: [] });
		const obsolete = await admit(fixture, { ...nextSelection, ref: selection.ref });
		await expect(obsolete.documentAnnotations({}, authority)).rejects.toMatchObject({
			name: "ReviewConflictError",
			kind: "authority",
		});
		await expect(obsolete.earlierDraft(authority, () => {})).rejects.toMatchObject({
			name: "ReviewConflictError",
			kind: "authority",
		});
	});

	it("refuses an admitted review after an unrecorded binding advance in another Pi runtime", async () => {
		const fixture = await host();
		const { selection, file, manager } = await publish(fixture);
		const [root] = fixture.roots;
		assert.ok(root !== undefined);
		const other = await host({ storageRoot: root.path, initialManager: () => SessionManager.open(file) });
		other.controls.persistentAppendFailure = new Error("Leave the publication unrecorded");
		const review = await admit(fixture, selection);
		await expect(review.documentAnnotations({}, browserAuthority)).resolves.toStrictEqual({ revision: 0, items: [] });
		const leaf = manager.getLeafId();
		const transcript = await readFile(file, "utf8");
		const { registry, binding } = await advance(other.active().connect("private-draft-test"), selection);
		expect({ registry, leaf: manager.getLeafId(), transcript: await readFile(file, "utf8") }).toStrictEqual({
			registry: { status: "pending", recordId: registry.recordId, reason: "append-failed" },
			leaf,
			transcript,
		});

		// The review can still prove its Pi point; only the binding fence knows about the advance.
		review.requireDelivery(browserAuthority);
		await expect(review.earlierDraft(browserAuthority, () => {})).rejects.toMatchObject({
			name: "ReviewConflictError",
			kind: "binding",
		});
		await expect(review.documentAnnotations({}, browserAuthority)).rejects.toMatchObject({
			name: "ReviewConflictError",
			kind: "binding",
		});

		await expect(fixture.active().connect("private-draft-test").bindings()).resolves.toStrictEqual([binding]);
		assert.throws(
			() => {
				review.requireDelivery(browserAuthority);
			},
			{ name: "ReviewConflictError", kind: "binding" },
		);
	});

	it("compares annotation revisions and replays an older submission without adding a second comment", async () => {
		const fixture = await host();
		const { selection } = await publish(fixture);
		const review = await admit(fixture, selection);
		const authority: DraftRequestAuthority = { signal: new AbortController().signal, requireCurrent: () => {} };
		const first = { operationId: newOperationId(), expectedRevision: 0, userComment: "First comment" };
		const second = { operationId: newOperationId(), expectedRevision: 1, userComment: "Second comment" };
		const firstReceipt = await review.submitDocument(first, authority);
		await expect(review.submitDocument({ ...second, expectedRevision: 0 }, authority)).rejects.toMatchObject({
			name: "ReviewConflictError",
			kind: "revision",
		});
		const secondReceipt = await review.submitDocument(second, authority);
		const newest = await review.documentAnnotations({ limit: 1 }, authority);
		assert.ok(newest.nextCursor !== undefined);
		const older = await review.documentAnnotations({ limit: 1, cursor: newest.nextCursor }, authority);
		const expected = (annotationId: typeof firstReceipt.annotationId, text: string) => ({
			id: annotationId,
			ref: selection.ref,
			kind: "document",
			userComment: text,
			submittedFrom: "trusted-shell",
		});
		expect({ newest, older, replay: await review.submitDocument(first, authority) }).toStrictEqual({
			newest: {
				revision: 2,
				items: [expected(secondReceipt.annotationId, second.userComment)],
				nextCursor: newest.nextCursor,
			},
			older: { revision: 2, items: [expected(firstReceipt.annotationId, first.userComment)] },
			replay: firstReceipt,
		});
	});
});

describe("exact-point private draft runtime", () => {
	afterEach(closeHosts);

	it("keeps manual entry when the comparison would not fit", async () => {
		const fixture = await host();
		const terminal = captureTerminal(42, 5);
		const mode = new InteractiveMode(fixture.runtime, {
			terminal: terminal.terminal,
			initialThemeSetting: "dark",
		});
		try {
			await mode.init();
			const { ui } = fixture.runtime.session.extensionRunner.createCommandContext();
			const confirm = vi.fn<(code: string) => boolean>(() => true);
			const shortcut = "\u001B[19~";
			const prompt = terminal.frame((frame) => frame.includes("Private review in browser"));
			await withBrowserReviewDialog(
				ui,
				new AbortController().signal,
				async (_signal, onPairing, onOffer) => {
					const remove = onPairing(confirm);
					await prompt;
					const offered = terminal.frame(() => true);
					onOffer("defa0001");
					await expect(offered).resolves.not.toContain("F8");
					terminal.input(shortcut);
					terminal.input("\r");
					expect(confirm.mock.calls).toStrictEqual([]);
					remove();
				},
				"renewable",
			);
		} finally {
			mode.stop();
		}
	});

	it.each([
		{ interruption: "another offer", offers: [undefined, "defa0001"], tuiMode: "regular", theme: "dark" },
		{ interruption: "manual entry", offers: [], tuiMode: "fullscreen", theme: "light" },
	] as const)("shows the comparison alone and cancels it on $interruption", async ({ offers, tuiMode, theme }) => {
		const fixture = await host();
		fixture.runtime.session.sessionManager.appendMessage({
			role: "user",
			content: "Artefact ".repeat(600),
			timestamp: 1,
		});
		const terminal = captureTerminal(100, 45);
		const mode = new InteractiveMode(fixture.runtime, {
			terminal: terminal.terminal,
			tuiMode,
			initialThemeSetting: theme,
		});
		try {
			await mode.init();
			const { ui } = fixture.runtime.session.extensionRunner.createCommandContext();
			const confirm = vi.fn<(code: string) => boolean>(() => true);
			const shortcut = "\u001B[19~";
			const prompt = terminal.frame((frame) => frame.includes("Private review in browser"));
			await withBrowserReviewDialog(
				ui,
				new AbortController().signal,
				async (_signal, onPairing, onOffer) => {
					const remove = onPairing(confirm);
					await prompt;
					const offered = terminal.frame((frame) => frame.includes("F8"));
					onOffer("defa0001");
					terminal.input(shortcut);
					await expect(offered).resolves.not.toContain("defa0001");
					terminal.input("\r");
					const compared = terminal.frame((frame) => frame.includes("defa0001"));
					terminal.input(shortcut);
					terminal.input("\r");
					const comparison = await compared;
					const rows = comparison.split("\n").map((row) => row.trim());
					const start = rows.findIndex((row) => row.includes("defa0001"));
					expect(rows.slice(start, start + 2)).toStrictEqual([
						"Press Enter only if your tab shows defa0001.",
						"If the codes differ, press Escape.",
					]);
					terminal.input("\u001B[13;1:2u");
					for (const candidate of offers) {
						onOffer(candidate);
						terminal.input(shortcut);
						terminal.input("\r");
					}
					const manual = terminal.frame((frame) => frame.includes("1 of 8 characters entered"));
					terminal.input("b");
					terminal.input(shortcut);
					await expect(manual).resolves.not.toContain("F8");
					for (const character of "cde0002") {
						terminal.input(character);
					}
					terminal.input(shortcut);
					expect(confirm.mock.calls).toStrictEqual([]);
					terminal.input("\r");
					expect(confirm.mock.calls).toStrictEqual([["bcde0002"]]);
					remove();
				},
				"renewable",
			);
		} finally {
			mode.stop();
		}
	});

	it.each([
		{ pairingMode: "once", columns: 80, rows: 5 },
		{ pairingMode: "renewable", columns: 90, rows: 30 },
	] as const)(
		"accepts a complete paste in the $pairingMode pairing prompt only after Enter",
		async ({ pairingMode, columns, rows }) => {
			const fixture = await host();
			const terminal = captureTerminal(columns, rows);
			const mode = new InteractiveMode(fixture.runtime, {
				terminal: terminal.terminal,
				initialThemeSetting: "dark",
			});
			try {
				await mode.init();
				const { ui } = fixture.runtime.session.extensionRunner.createCommandContext();
				const prompt = terminal.frame((frame) => frame.includes("Pairing code:"));
				const confirm = vi.fn<(code: string) => boolean>(() => true);
				const paste = (text: string) => {
					terminal.input(`\u001B[200~${text}\u001B[201~`);
				};
				await withBrowserReviewDialog(
					ui,
					new AbortController().signal,
					async (_signal, onPairing) => {
						const remove = onPairing(confirm);
						await expect(prompt).resolves.toContain("Esc or Ctrl+C to close");
						paste("01234567");
						paste("abcd1234\r");
						terminal.input("\r");
						paste("abcd123");
						terminal.input("\r");
						terminal.input("0");
						paste("AbCd1234");
						expect(confirm.mock.calls).toStrictEqual([]);
						terminal.input("\r");
						expect(confirm.mock.calls).toStrictEqual([["abcd1234"]]);
						remove();
					},
					pairingMode,
				);
			} finally {
				mode.stop();
			}
		},
	);

	it.each([
		{ tuiMode: "regular", firstDrain: "native" },
		{ tuiMode: "fullscreen", firstDrain: "confirmation" },
	] as const)(
		"dismisses the withdrawn viewer overlay before native work drains in $tuiMode mode",
		async ({ tuiMode, firstDrain }) => {
			const fixture = await host();
			const { session } = fixture.runtime;
			session.sessionManager.appendMessage({ role: "user", content: "Original conversation", timestamp: 1 });
			const terminal = captureTerminal(100, 45);
			const mode = new InteractiveMode(fixture.runtime, {
				terminal: terminal.terminal,
				tuiMode,
				initialThemeSetting: "dark",
			});
			try {
				await mode.init();
				const { ui: releasedUi } = session.extensionRunner.createCommandContext();
				const render = Promise.withResolvers<() => void>();
				let dismissals = 0;
				const ui: typeof releasedUi = {
					...releasedUi,
					custom: (factory, options) =>
						releasedUi.custom((tui, theme, keys, done) => {
							render.resolve(() => {
								tui.renderNow(true);
							});
							return factory(tui, theme, keys, (result) => {
								dismissals += 1;
								done(result);
							});
						}, options),
				};
				const tree = terminal.frame((text) => text.includes("Session Tree"));
				for (const key of "/tree\r") {
					terminal.input(key);
				}
				await tree;
				const search = terminal.frame((text) => text.includes("Type to search: tree-"));
				terminal.input("tree-");
				await search;

				const origin = new AbortController();
				const pairingCode = "f83a91de";
				const release = {
					native: Promise.withResolvers<void>(),
					confirmation: Promise.withResolvers<void>(),
				};
				const isCurrent = vi.fn<() => boolean>(() => true);
				const confirm = vi.fn<(code: string) => Promise<{ isCurrent: () => boolean }>>(async () => {
					await release.confirmation.promise;
					return { isCurrent };
				});
				const listening = Promise.withResolvers<void>();
				const aborted = Promise.withResolvers<void>();
				const shown = terminal.frame((text) => text.includes("Private review in browser"));
				const dialog = withBrowserReviewDialog(
					ui,
					origin.signal,
					async (signal, onPairing) => {
						signal.addEventListener(
							"abort",
							() => {
								aborted.resolve();
							},
							{ once: true },
						);
						const remove = onPairing(confirm);
						listening.resolve();
						await aborted.promise;
						await release.native.promise;
						remove();
					},
					"renewable",
				);
				try {
					await Promise.race([
						Promise.all([shown, listening.promise]),
						dialog.then(unexpectedCompletion("Pi did not show viewer pairing")),
					]);
					const renderNow = await render.promise;
					const masked = terminal.frame(() => true);
					terminal.input("\u001B[27;2;70~");
					terminal.input("\u001B[27;5;65~");
					for (const key of pairingCode.slice(1)) {
						terminal.input(key);
					}
					renderNow();
					const entered = await masked;
					expect(entered).toContain("8 of 8 characters entered");
					expect(entered).not.toContain(pairingCode);
					terminal.input("\r");
					expect(confirm.mock.calls).toStrictEqual([[pairingCode]]);
					origin.abort(new ReviewConflictError("authority"));
					await aborted.promise;
					const probe = "focus-probe";
					for (const key of probe) {
						terminal.input(key);
					}
					const frame = terminal.frame(() => true);
					renderNow();
					const restored = await frame;
					expect({
						overlayVisible: restored.includes("Private review in browser"),
						selectorFocused: restored.includes(`Type to search: tree-${probe}`),
					}).toStrictEqual({ overlayVisible: false, selectorFocused: true });

					const reopen = vi.fn<() => Promise<void>>(() => Promise.resolve());
					const openAnotherReview = () =>
						withBrowserReviewDialog(ui, new AbortController().signal, reopen, "renewable");
					const expectOwned = () =>
						expect(openAnotherReview()).rejects.toMatchObject({
							name: "ReviewConflictError",
							kind: "authority",
						});
					await expectOwned();
					release[firstDrain].resolve();
					await setImmediate();
					await expectOwned();

					release.native.resolve();
					release.confirmation.resolve();
					await dialog;
					await openAnotherReview();
					expect({
						dismissals,
						reopened: reopen.mock.calls.length,
						lateConfirmation: isCurrent.mock.calls.length,
					}).toStrictEqual({ dismissals: 2, reopened: 1, lateConfirmation: 0 });
				} finally {
					origin.abort();
					release.native.resolve();
					release.confirmation.resolve();
					await dialog;
				}
			} finally {
				mode.stop();
			}
		},
	);

	it.each(["before factory", "before mount"] as const)(
		"does not mount the renewable viewer overlay after cancellation %s",
		async (cancelAt) => {
			const fixture = await host();
			const mode = new InteractiveMode(fixture.runtime, {
				terminal: captureTerminal(100, 45).terminal,
				tuiMode: "regular",
				initialThemeSetting: "dark",
			});
			try {
				await mode.init();
				const { ui: releasedUi } = fixture.runtime.session.extensionRunner.createCommandContext();
				const origin = new AbortController();
				const cancel: Partial<Record<typeof cancelAt, () => void>> = {
					[cancelAt]: () => {
						origin.abort();
					},
				};
				const open = vi.fn<() => Promise<void>>(() => Promise.resolve());
				let mounted = false;
				const ui: typeof releasedUi = {
					...releasedUi,
					custom: (factory, options) =>
						releasedUi.custom(
							(tui, theme, keys, done) => {
								cancel["before factory"]?.();
								const component = factory(tui, theme, keys, done);
								cancel["before mount"]?.();
								return component;
							},
							{
								...options,
								onHandle: () => {
									mounted = true;
								},
							},
						),
				};
				await withBrowserReviewDialog(ui, origin.signal, open, "renewable");
				expect({ mounted, opened: open.mock.calls.length }).toStrictEqual({ mounted: false, opened: 0 });
			} finally {
				mode.stop();
			}
		},
	);

	it.each(["print", "json", "rpc"] as const)(
		"explains the separate form’s terminal requirement in %s",
		async (mode) => {
			const present = vi.fn<PrivateReviewFormPresenter>();
			const { fixture, session } = await nativeHost({ mode, presentPrivateReviewForm: present });
			await session.prompt("/artefacts-review");
			expect({ errors: fixture.errors, forms: present.mock.calls }).toStrictEqual({
				errors: [
					{
						extensionPath: "command:artefacts-review",
						event: "command",
						error: "Open the Pi terminal and run /artefacts-review to pair the separate browser form.",
					},
				],
				forms: [],
			});
		},
	);

	it("completes separate review actions through Pi", async () => {
		const { session } = await nativeHost({ presentPrivateReviewForm: vi.fn<PrivateReviewFormPresenter>() });
		const command = session.extensionRunner.getCommand("artefacts-review");
		assert.ok(command?.getArgumentCompletions);
		await expect(Promise.resolve(command.getArgumentCompletions("an"))).resolves.toStrictEqual([
			{ value: "annotate", label: "annotate", description: "Add a private comment on the whole page" },
		]);
	});

	it.each([
		{ command: "/artefacts-review", initial: "edit", heading: "Choose an artefact to edit a private draft" },
		{
			command: "/artefacts-review discard",
			initial: "discard",
			heading: "Choose an artefact to discard a private draft",
		},
		{
			command: "/artefacts-review annotate",
			initial: "annotate",
			heading: "Choose a version to comment on the whole artefact",
		},
	])(
		"selects the exact branch reference for $command without running the page",
		async ({ command, initial, heading }) => {
			const present = vi.fn<PrivateReviewFormPresenter>(() => Promise.resolve());
			const { fixture, session } = await nativeHost({ presentPrivateReviewForm: present });
			const { selection, manager } = await publish(fixture);
			const client = fixture.active().connect("private-draft-test");
			const { binding } = await client.attach(
				{ mode: "reference", ref: selection.ref, feedback: "pi" },
				{ operationId: newOperationId() },
			);
			await advance(client, selection);
			const before = structuredClone(manager.getEntries());
			const terminal = captureTerminal(100, 45);
			const mode = new InteractiveMode(fixture.runtime, {
				terminal: terminal.terminal,
				tuiMode: "regular",
				initialThemeSetting: "dark",
			});
			try {
				await mode.init();
				const picker = terminal.frame((text) => text.includes("Draft target"));
				const review = session.prompt(command);
				const frame = await Promise.race([picker, review.then(unexpectedCompletion("Pi did not offer a publication"))]);
				terminal.input("\u001B[B");
				terminal.input("\r");
				await review;
				const forms = present.mock.calls.map(([request]) => ({
					initial: request.initial,
					selection: request.selection,
				}));
				expect(frame).toContain(heading);
				expect(frame).toMatch(/Draft target · v2 .*Original[\s\S]*Draft target · v1 .*Reference 1/u);
				expect(frame).not.toContain("Search workspace");
				expect({ forms, entries: manager.getEntries() }).toStrictEqual({
					forms: [
						{
							initial,
							selection: {
								bindingId: binding.id,
								expectedBindingGeneration: binding.generation,
								ref: selection.ref,
							},
						},
					],
					entries: before,
				});
			} finally {
				mode.stop();
			}
		},
	);

	it.each([
		{ change: "cancellation", choose: () => void 0 },
		{
			change: "a new conversation point",
			choose: (options: readonly string[], move: () => void) => {
				move();
				return options[0];
			},
		},
		{
			change: "a replacement UI",
			choose: (options: readonly string[], _move: () => void, rebind: () => void) => {
				rebind();
				return options[0];
			},
		},
	])("abandons the private review picker after $change", async ({ choose }) => {
		const present = vi.fn<PrivateReviewFormPresenter>(() => Promise.resolve());
		const { fixture, session } = await nativeHost({ presentPrivateReviewForm: present });
		const { manager } = await publish(fixture);
		const { ui } = session.extensionRunner.createCommandContext();
		const notify = vi.fn<typeof ui.notify>();
		const select = vi.fn<typeof ui.select>((_title, options) =>
			Promise.resolve(
				choose(
					options,
					() => {
						manager.appendCustomEntry("fixture:another-point");
					},
					() => {
						session.extensionRunner.setUIContext(ui, "tui");
					},
				),
			),
		);
		session.extensionRunner.setUIContext({ ...ui, select, notify }, "tui");
		await session.prompt("/artefacts-review");
		expect({
			prompts: select.mock.calls.length,
			forms: present.mock.calls,
			notices: notify.mock.calls,
		}).toStrictEqual({
			prompts: 1,
			forms: [],
			notices: [],
		});
	});

	it("explains how to reopen the session when the private review picker encounters a symbolic link", async () => {
		const present = vi.fn<PrivateReviewFormPresenter>(() => Promise.resolve());
		const { fixture, session } = await nativeHost({
			presentPrivateReviewForm: present,
			pointIo: {
				...nodePiSavedPointIo,
				inspectAtFence: (path) => ({ ...nodePiSavedPointIo.inspectAtFence(path), canonicalPath: `${path}.real` }),
			},
		});
		await publish(fixture);
		const { ui } = session.extensionRunner.createCommandContext();
		const notify = vi.fn<typeof ui.notify>();
		session.extensionRunner.setUIContext(
			{ ...ui, select: (_title, options) => Promise.resolve(options[0]), notify },
			"tui",
		);
		await session.prompt("/artefacts-review annotate");
		expect({ forms: present.mock.calls, notices: notify.mock.calls }).toStrictEqual({
			forms: [],
			notices: [
				[
					"Reopen the Pi session using an absolute path without symbolic links. Then retry /artefacts-review annotate.",
					"error",
				],
			],
		});
	});

	it("explains how to choose a private review after an invalid request or on an empty branch", async () => {
		const present = vi.fn<PrivateReviewFormPresenter>(() => Promise.resolve());
		const { session } = await nativeHost({ presentPrivateReviewForm: present });
		const { ui } = session.extensionRunner.createCommandContext();
		const notify = vi.fn<typeof ui.notify>();
		const select = vi.fn<typeof ui.select>();
		session.extensionRunner.setUIContext({ ...ui, select, notify }, "tui");
		await session.prompt("/artefacts-review discard {}");
		await session.prompt("/artefacts-review annotate");
		expect({ prompts: select.mock.calls, forms: present.mock.calls, notices: notify.mock.calls }).toStrictEqual({
			prompts: [],
			forms: [],
			notices: [
				[
					"Use /artefacts-review, /artefacts-review discard or /artefacts-review annotate to choose a published artefact.",
					"error",
				],
				[
					"No published artefacts on this branch. Return to the branch with the publication or ask Pi to publish an artefact.",
					"info",
				],
			],
		});
	});

	it.each(["regular", "fullscreen"] as const)(
		"reuses an exact browser Save without writing its text to Pi in %s mode",
		async (tuiMode) => {
			const browser = captureBrowserForm();
			const { fixture, session } = await nativeHost({ presentPrivateReviewForm: browser.present });
			const { selection, file } = await publish(fixture);
			const transcript = await readFile(file, "utf8");
			const terminal = captureTerminal(100, 45);
			const frames: string[] = [];
			const mode = new InteractiveMode(fixture.runtime, {
				terminal: {
					...terminal.terminal,
					write: (frame) => {
						frames.push(frame);
						terminal.terminal.write(frame);
					},
				},
				tuiMode,
				initialThemeSetting: "dark",
			});
			try {
				await mode.init();
				const command = session.prompt(`/artefacts-review ${JSON.stringify(selection)}`);
				const frame = terminal.frame((text) => text.includes("Private review in browser"));
				try {
					const form = await Promise.race([
						browser.opened,
						command.then(unexpectedCompletion("Pi did not open the form")),
					]);
					await Promise.race([frame, command.then(unexpectedCompletion("Pi did not show the close control"))]);
					const before = await browserDraft(form);
					const action = { kind: "save", userComment } as const;
					await form.commit(action, before.revision, browserAuthority);
					await form.commit(action, before.revision, browserAuthority);
					const after = await browserDraft(form);
					terminal.input("\u001B");
					await command;
					expect({
						before,
						after,
						terminal: frames.join("").includes("Private review draft 🦊"),
						transcript: await readFile(file, "utf8"),
					}).toStrictEqual({
						before: { status: "empty", revision: 0 },
						after: { status: "saved", target: { kind: "document" }, revision: 1, userComment },
						terminal: false,
						transcript,
					});
					await expect(form.commit(action, before.revision, browserAuthority)).rejects.toMatchObject({
						name: "ReviewConflictError",
						kind: "authority",
					});
				} finally {
					browser.finish();
					await command;
				}
			} finally {
				mode.stop();
			}
		},
	);

	it("does not present a form after a same-leaf Pi UI rebind during admission", async () => {
		const gate = holdSavedPointClose();
		const browser = captureBrowserForm();
		const { fixture, session } = await nativeHost({ pointIo: gate.pointIo, presentPrivateReviewForm: browser.present });
		const { selection } = await publish(fixture);
		const terminal = captureTerminal(100, 45);
		const mode = new InteractiveMode(fixture.runtime, {
			terminal: terminal.terminal,
			tuiMode: "regular",
			initialThemeSetting: "dark",
		});
		try {
			await mode.init();
			const { ui } = session.extensionRunner.createCommandContext();
			gate.hold();
			const command = session.prompt(`/artefacts-review ${JSON.stringify(selection)}`);
			try {
				await Promise.race([
					gate.descriptorClosing,
					command.then(unexpectedCompletion("Pi did not read the saved point")),
				]);
				session.extensionRunner.setUIContext({ ...ui }, "tui");
				gate.release();
				await expect(Promise.race([browser.opened, command])).resolves.toBeUndefined();
			} finally {
				gate.release();
				browser.finish();
				await command;
			}
		} finally {
			mode.stop();
		}
	});

	it("revokes a pending browser Save when Pi disposes the status dialog for reload", async () => {
		const gate = pauseDraftAdmission();
		const browser = captureBrowserForm();
		const shuttingDown = Promise.withResolvers<void>();
		const finishShutdown = Promise.withResolvers<void>();
		const { fixture, session } = await nativeHost({
			storeOptions: { locks: gate.locks },
			presentPrivateReviewForm: browser.present,
			beforeShutdown: async () => {
				shuttingDown.resolve();
				await finishShutdown.promise;
			},
		});
		const { selection } = await publish(fixture);
		const terminal = captureTerminal(100, 45);
		const mode = new InteractiveMode(fixture.runtime, {
			terminal: terminal.terminal,
			tuiMode: "regular",
			initialThemeSetting: "dark",
		});
		try {
			await mode.init();
			const command = session.prompt(`/artefacts-review ${JSON.stringify(selection)}`);
			try {
				const form = await Promise.race([
					browser.opened,
					command.then(unexpectedCompletion("Pi did not open the form")),
				]);
				const before = await browserDraft(form);
				gate.pause();
				const attempt = Promise.allSettled([
					form.commit({ kind: "save", userComment }, before.revision, browserAuthority),
				]);
				await Promise.race([gate.entered, attempt.then(unexpectedCompletion("Save finished before draft admission"))]);
				const reload = session.extensionRunner.createCommandContext().reload();
				try {
					await Promise.race([shuttingDown.promise, reload.then(unexpectedCompletion("Reload bypassed shutdown"))]);
					gate.release();
					const [result] = await attempt;
					expect(result).toMatchObject({
						status: "rejected",
						reason: { name: "ReviewConflictError" },
					});
				} finally {
					finishShutdown.resolve();
					await reload;
				}
			} finally {
				gate.release();
				finishShutdown.resolve();
				browser.finish();
				await command;
			}
			const review = await nativeReviewCommands(fixture.active()).admit(
				session.extensionRunner.createCommandContext(),
				selection,
			);
			await expect(review.read()).resolves.toStrictEqual({ status: "empty", revision: 0 });
		} finally {
			mode.stop();
		}
	});

	it("reports a revision conflict after Discard while the first browser Save is still settling", async () => {
		const gate = holdOperationSettlement();
		const browser = localReviewForm();
		const { fixture, session } = await nativeHost({
			storeOptions: { locks: gate.locks },
			presentPrivateReviewForm: browser.present,
		});
		const { selection, file } = await publish(fixture);
		const contender = await host({
			storageRoot: join(fixture.directory, "agent", "artefacts"),
			initialManager: () => SessionManager.open(file),
		});
		const review = await admit(contender, selection);
		const terminal = captureTerminal(100, 45);
		const mode = new InteractiveMode(fixture.runtime, {
			terminal: terminal.terminal,
			tuiMode: "regular",
			initialThemeSetting: "dark",
		});
		const posts: Promise<number>[] = [];
		try {
			await mode.init();
			const command = session.prompt(`/artefacts-review ${JSON.stringify(selection)}`);
			try {
				const url = await Promise.race([
					browser.opened,
					command.then(unexpectedCompletion("Pi did not open the form")),
				]);
				assert.equal(url.href, `${url.origin}/review`);
				const pairing = await fetch(url);
				const offer = await pairing.text();
				const code = /id="pairing-code">(?<code>[a-f0-9]{8})</u.exec(offer)?.groups?.["code"];
				const ticket = /name="pairing" value="(?<ticket>[a-f0-9]{64})"/u.exec(offer)?.groups?.["ticket"];
				assert.ok(code !== undefined);
				assert.ok(ticket !== undefined);
				for (const character of code) {
					terminal.input(character);
				}
				terminal.input("\r");
				const headers = { "Content-Type": "application/x-www-form-urlencoded", Origin: url.origin };
				const opened = await fetch(url, { method: "POST", headers, body: `pairing=${ticket}` });
				const html = await opened.text();
				const action = /<form method="post" action="(?<action>[^" ]+)"/u.exec(html)?.groups?.["action"];
				const capability = /name="capability" value="(?<key>[a-f0-9]{64})"/u.exec(html)?.groups?.["key"];
				assert.equal(action, "/decision");
				assert.ok(capability !== undefined);
				const post = async (body: string) => {
					const response = await fetch(new URL(action, url), {
						method: "POST",
						headers,
						body: `capability=${capability}&${body}`,
					});
					await response.text();
					return response.status;
				};
				const body = new URLSearchParams({ decision: "save", userComment }).toString();
				gate.hold();
				const first = post(body);
				posts.push(first);
				await Promise.race([
					gate.unlocked,
					first.then(unexpectedCompletion("The first Save did not drain through the gate")),
				]);
				const { ref, expectedBindingGeneration } = selection;
				await review.mutate({
					action: "discard",
					input: { ref, expectedBindingGeneration, expectedRevision: 1, operationId: newOperationId() },
				});
				const retry = post(body);
				posts.push(retry);
				await expect(retry).resolves.toBe(409);
				gate.settle();
				await expect(first).resolves.toBe(200);
				await expect(review.read()).resolves.toStrictEqual({ status: "empty", revision: 2 });
				await expect(post("decision=close")).resolves.toBe(200);
				await command;
			} finally {
				gate.settle();
				terminal.input("\u001B");
				await Promise.allSettled(posts);
				await command;
			}
		} finally {
			mode.stop();
		}
	});

	it("rejects a pending Save when the form expires during the final saved-point check", async () => {
		const gate = pauseDraftAdmission();
		const browser = captureBrowserForm();
		let afterProof = browserAuthority.requireCurrent;
		const pointIo: PiSavedPointIo = {
			...nodePiSavedPointIo,
			inspectAtFence: (path) => {
				const proof = nodePiSavedPointIo.inspectAtFence(path);
				afterProof();
				return proof;
			},
		};
		const { fixture, session } = await nativeHost({
			pointIo,
			storeOptions: { locks: gate.locks },
			presentPrivateReviewForm: browser.present,
		});
		const { selection } = await publish(fixture);
		const terminal = captureTerminal(100, 45);
		const mode = new InteractiveMode(fixture.runtime, {
			terminal: terminal.terminal,
			tuiMode: "regular",
			initialThemeSetting: "dark",
		});
		try {
			await mode.init();
			const command = session.prompt(`/artefacts-review ${JSON.stringify(selection)}`);
			try {
				const form = await Promise.race([
					browser.opened,
					command.then(unexpectedCompletion("Pi did not open the form")),
				]);
				const { revision } = await browserDraft(form);
				const expired = new ReviewConflictError("authority");
				let { requireCurrent } = browserAuthority;
				const access: DraftRequestAuthority = {
					signal: browserAuthority.signal,
					requireCurrent: () => {
						requireCurrent();
					},
				};
				gate.pause();
				const attempt = Promise.allSettled([form.commit({ kind: "save", userComment }, revision, access)]);
				await Promise.race([gate.entered, attempt.then(unexpectedCompletion("Save finished before draft admission"))]);
				afterProof = () => {
					requireCurrent = () => {
						throw expired;
					};
				};
				gate.release();
				const [result] = await attempt;
				expect(result).toStrictEqual({ status: "rejected", reason: expired });
				await expect(browserDraft(form)).resolves.toStrictEqual({ status: "empty", revision: 0 });
			} finally {
				gate.release();
				browser.finish();
				await command;
			}
		} finally {
			mode.stop();
		}
	});

	it.each(["shutdown", "navigation"] as const)(
		"drains the form and dialog before Pi completes %s",
		async (transition) => {
			const opened = Promise.withResolvers<void>();
			const closing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const events: string[] = [];
			const { fixture, session } = await nativeHost({
				presentPrivateReviewForm: async ({ signal }) => {
					const revoked = Promise.withResolvers<void>();
					const abort = () => {
						revoked.resolve();
					};
					signal.addEventListener("abort", abort, { once: true });
					try {
						signal.throwIfAborted();
						opened.resolve();
						await revoked.promise;
						closing.resolve();
						await release.promise;
						events.push("form closed");
					} finally {
						signal.removeEventListener("abort", abort);
					}
				},
			});
			const { selection } = await publish(fixture);
			const [earlier] = session.sessionManager.getBranch();
			assert.ok(earlier !== undefined);
			const terminal = captureTerminal(100, 45);
			const mode = new InteractiveMode(fixture.runtime, {
				terminal: terminal.terminal,
				tuiMode: "regular",
				initialThemeSetting: "dark",
			});
			try {
				await mode.init();
				const command = session.prompt(`/artefacts-review ${JSON.stringify(selection)}`);
				try {
					await Promise.race([opened.promise, command.then(unexpectedCompletion("Pi did not open the form"))]);
					const transitions = {
						shutdown: () => fixture.runtime.dispose(),
						navigation: () => session.navigateTree(earlier.id),
					};
					const completed = (async () => {
						await transitions[transition]();
						events.push("Pi transition complete");
					})();
					try {
						await Promise.race([closing.promise, completed.then(unexpectedCompletion("Pi did not revoke the form"))]);
						expect(events).toStrictEqual([]);
					} finally {
						release.resolve();
						await completed;
					}
					await command;
					expect(events).toStrictEqual(["form closed", "Pi transition complete"]);
				} finally {
					release.resolve();
					terminal.input("\u001B");
					await command;
				}
			} finally {
				mode.stop();
			}
		},
	);

	it.each([
		{ kind: "binding", expectedConflict: "binding" },
		{ kind: "point", expectedConflict: "authority" },
	] as const)(
		"closes the idle form after a $kind change without a browser request",
		async ({ kind, expectedConflict }) => {
			const browser = captureBrowserForm();
			const { fixture, session } = await nativeHost({ presentPrivateReviewForm: browser.present });
			const { selection } = await publish(fixture);
			const mode = new InteractiveMode(fixture.runtime, {
				terminal: captureTerminal(100, 45).terminal,
				tuiMode: "regular",
				initialThemeSetting: "dark",
			});
			try {
				await mode.init();
				const command = session.prompt(`/artefacts-review ${JSON.stringify(selection)}`);
				try {
					const form = await Promise.race([
						browser.opened,
						command.then(unexpectedCompletion("Pi did not open the form")),
					]);
					const client = fixture.active().connect("private-draft-test");
					const changes = {
						binding: () =>
							client.publish(
								{
									bindingId: selection.bindingId,
									expectedBindingGeneration: selection.expectedBindingGeneration,
									base_version: selection.ref.version,
									versionDescription: "Advance the binding",
									source: {
										kind: "files",
										files: [{ path: "index.html", content: { kind: "utf8", text: "<p>Updated</p>" } }],
									},
								},
								{ operationId: newOperationId() },
							),
						point: () =>
							client.create(
								{ format: "html", title: "Another binding", description: "Advance the point", feedback: "consumer" },
								{ operationId: newOperationId() },
							),
					};
					const before = session.sessionManager.getLeafId();
					const result = await changes[kind]();
					expect({
						status: result.registry.status,
						leafChanged: session.sessionManager.getLeafId() !== before,
						aborted: form.signal.aborted,
					}).toStrictEqual({
						status: "recorded",
						leafChanged: true,
						aborted: true,
					});
					const reason: unknown = form.signal.reason;
					assert.ok(reason instanceof ReviewConflictError);
					expect(reason.kind).toBe(expectedConflict);
				} finally {
					browser.finish();
					await command;
				}
			} finally {
				mode.stop();
			}
		},
	);

	it("does not start a private result after the selected version becomes unavailable", async () => {
		const browser = captureBrowserForm();
		const { fixture, session } = await nativeHost({ presentPrivateReviewForm: browser.present });
		const { selection } = await publish(fixture);
		const { artefactId, version } = selection.ref;
		const versions = join(fixture.directory, "agent", "artefacts", "artefacts", artefactId, "versions");
		const envelope = join(versions, String(version));
		const displaced = join(fixture.directory, "unavailable-version");
		const terminal = captureTerminal(100, 45);
		const mode = new InteractiveMode(fixture.runtime, {
			terminal: terminal.terminal,
			tuiMode: "regular",
			initialThemeSetting: "dark",
		});
		try {
			await mode.init();
			const command = session.prompt(`/artefacts-review ${JSON.stringify(selection)}`);
			try {
				const form = await Promise.race([
					browser.opened,
					command.then(unexpectedCompletion("Pi did not open the form")),
				]);
				const { revision } = await browserDraft(form);
				await form.commit({ kind: "save", userComment }, revision, browserAuthority);
				await rename(envelope, displaced);
				try {
					let delivered = false;
					const [result] = await Promise.allSettled([
						form.present(() => {
							delivered = true;
						}, browserAuthority),
					]);
					expect({ delivered, result }).toStrictEqual({
						delivered: false,
						result: { status: "rejected", reason: new VersionEnvelopeError("ambiguous", envelope) },
					});
				} finally {
					await rename(displaced, envelope);
				}
				await expect(browserDraft(form)).resolves.toStrictEqual({
					status: "saved",
					target: { kind: "document" },
					revision: 1,
					userComment,
				});
			} finally {
				browser.finish();
				await command;
			}
		} finally {
			mode.stop();
		}
	});

	it("revokes only stale review recipients when Pi rechecks the session file", async () => {
		const fixture = await host();
		const { selection } = await publish(fixture);
		const runtime = fixture.active();
		const commands = nativeReviewCommands(runtime);
		const run = commands.run.bind(commands, fixture.context(), selection);
		const recipients = new Set(["first", "second"]);
		const firstIsCurrent = () => recipients.has("first");
		const secondIsCurrent = () => recipients.has("second");
		await run(firstIsCurrent, (first) =>
			run(secondIsCurrent, (second) => {
				recipients.delete("first");
				runtime.pinReviewFile();
				const reason: unknown = first.signal.reason;
				assert.ok(reason instanceof ReviewConflictError);
				expect({ first: reason.kind, second: second.signal.aborted }).toStrictEqual({
					first: "authority",
					second: false,
				});
				return Promise.resolve();
			}),
		);
	});

	it("cancels viewer review admission while the saved-point descriptor drains", async () => {
		const gate = holdSavedPointClose();
		const { fixture, session } = await nativeHost({ pointIo: gate.pointIo });
		const { selection } = await publish(fixture);
		const controller = new AbortController();
		const use = vi.fn<() => Promise<void>>(() => Promise.resolve());
		gate.hold();
		const review = nativeReviewCommands(fixture.active()).run(
			session.extensionRunner.createCommandContext(),
			selection,
			() => true,
			use,
			controller.signal,
		);
		const outcome = Promise.allSettled([review]);
		try {
			await Promise.race([
				gate.descriptorClosing,
				review.then(unexpectedCompletion("Pi did not read the saved point")),
			]);
			controller.abort(new ReviewConflictError("authority"));
		} finally {
			gate.release();
			await outcome;
		}
		expect(use).not.toHaveBeenCalled();
	});

	it.each(["initial admission", "draft read"] as const)(
		"drains saved-point descriptor close during %s before releasing the store lease",
		async (phase) => {
			const gate = holdSavedPointClose();
			const { fixture, session } = await nativeHost({ pointIo: gate.pointIo, storeOptions: { locks: gate.locks } });
			const { selection } = await publish(fixture);
			const current = fixture.active();
			const { signal } = current.connect("private-draft-test");
			const getReview = () =>
				nativeReviewCommands(current).admit(session.extensionRunner.createCommandContext(), selection);
			const operations = {
				"initial admission": () => {
					gate.hold();
					return getReview();
				},
				"draft read": async () => {
					const review = await getReview();
					gate.hold();
					return review.read();
				},
			};
			const outcome = Promise.allSettled([operations[phase]()]);
			let closing = Promise.resolve();
			try {
				await Promise.race([
					gate.descriptorClosing,
					outcome.then(() => {
						throw new Error("Observation finished before descriptor close");
					}),
				]);
				closing = current.close();
				expect(signal.aborted).toBe(true);
			} finally {
				gate.release();
				await outcome;
				await closing;
			}
			expect(gate.closed).toStrictEqual([
				{ resource: "descriptor", active: true },
				{ resource: "lease", active: false },
			]);
		},
	);

	it("rejects a cycle in the live ancestry before projecting bindings", async () => {
		const fixture = await host();
		const { selection } = await publish(fixture);
		const context = fixture.context();
		const sessionManager: typeof context.sessionManager = {
			...context.sessionManager,
			getSessionId: () => context.sessionManager.getSessionId(),
			getLeafId: () => "cycle",
			getBranch: () => {
				throw new Error("Native admission must detect parent cycles");
			},
			getEntry: (id) => ({
				id,
				parentId: id,
				type: "custom",
				customType: "fixture",
				data: {},
				timestamp: "2026-01-01T00:00:00.000Z",
			}),
		};
		await expect(
			nativeReviewCommands(fixture.active()).admit({ ...context, sessionManager }, selection),
		).rejects.toMatchObject({
			name: "ReviewSavedPointUnavailableError",
			cause: { name: "PiSavedPointError", kind: "malformed" },
		});
	});

	it("keeps drafts for two immutable versions at the same session point separate", async () => {
		const fixture = await host();
		const { selection } = await publish(fixture);
		const client = fixture.active().connect("another-version");
		const second = await advance(client, selection);
		const versionOne = { ...selection, expectedBindingGeneration: second.binding.generation };
		const versionTwo = { ...versionOne, ref: second.version.ref };
		const { review: older } = await saveInitial(fixture, versionOne);
		const newer = await admit(fixture, versionTwo);
		const request = firstSave(versionTwo);
		const newerComment = "Different private comment";
		await newer.mutate({ ...request, input: { ...request.input, userComment: newerComment } });
		expect({ old: await older.read(), new: await newer.read() }).toStrictEqual({
			old: { status: "saved", target: { kind: "document" }, userComment, revision: 1 },
			new: { status: "saved", target: { kind: "document" }, userComment: newerComment, revision: 1 },
		});
	});

	it("does not allocate shared retention for an exact private draft", async () => {
		const fixture = await host();
		const { selection } = await publish(fixture);
		const root = fixture.roots.at(-1);
		assert.ok(root !== undefined);
		const inspect = () => root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect()));
		const before = await inspect();
		await saveInitial(fixture, selection);
		await expect(inspect()).resolves.toStrictEqual(before);
	});

	it("reopens and discards at the original persisted point after a runtime restart without changing the transcript", async () => {
		const original = await host();
		const { selection, file } = await publish(original);
		const before = await readFile(file, "utf8");
		const { mutation } = await saveInitial(original, selection);
		await original.runtime.dispose();
		const restored = await host({
			storageRoot: join(original.directory, "store"),
			initialManager: () => SessionManager.open(file),
		});
		const review = await admit(restored, selection);
		const current = await review.read();
		const { ref, expectedBindingGeneration } = selection;
		const operationId = newOperationId();
		const discarded = await review.mutate({
			action: "discard",
			input: { ref, operationId, expectedBindingGeneration, expectedRevision: 1 },
		});
		await expect(review.mutate(mutation)).rejects.toMatchObject({ name: "ReviewConflictError", kind: "revision" });
		expect({
			current,
			discarded,
			cleared: await review.read(),
			transcript: await readFile(file, "utf8"),
			errors: restored.errors,
			appended: restored.appendCalls,
		}).toStrictEqual({
			current: { status: "saved", target: { kind: "document" }, revision: 1, userComment },
			discarded: { operationId, revision: 2 },
			cleared: { status: "empty", revision: 2 },
			transcript: before,
			errors: [],
			appended: [],
		});
	});

	it("refuses private draft operations at a point that Pi cannot reopen", async () => {
		const fixture = await host();
		const { manager, selection } = await publish(fixture);
		await saveInitial(fixture, selection);
		manager.appendMessage({ role: "user", content: "Next question", timestamp: 2 });
		const review = await admit(fixture, selection);
		const conflict = new ReviewConflictError("authority");
		const save = firstSave(selection);
		const { ref, expectedBindingGeneration } = selection;
		const discard = { ref, expectedBindingGeneration, operationId: newOperationId(), expectedRevision: 0 };
		await expect(review.read()).rejects.toStrictEqual(conflict);
		await expect(review.earlierDraft(browserAuthority, () => {})).rejects.toStrictEqual(conflict);
		await expect(review.mutate(save)).rejects.toStrictEqual(conflict);
		await expect(review.mutate({ action: "discard", input: discard })).rejects.toStrictEqual(conflict);
	});

	it("requires an annotation without a draft revision at a point that Pi cannot reopen", async () => {
		const fixture = await host();
		const { manager, selection } = await publish(fixture);
		manager.appendMessage({ role: "user", content: "Next question", timestamp: 2 });
		const review = await admit(fixture, selection);
		const conflict = new ReviewConflictError("authority");
		const input = { operationId: newOperationId(), expectedRevision: 0, userComment };
		const add = { ...input, draftRevision: 1 };
		await expect(review.submitDocument(add, browserAuthority)).rejects.toStrictEqual(conflict);
		await expect(review.replayDocument(add, browserAuthority)).rejects.toStrictEqual(conflict);
		const receipt = await review.submitDocument(input, browserAuthority);
		await expect(review.replayDocument(input, browserAuthority)).resolves.toStrictEqual(receipt);
	});

	it("does not offer Save at a hidden usage leaf before Pi persists a sibling", async () => {
		const present = vi.fn<PrivateReviewFormPresenter>(() => Promise.resolve());
		const { fixture, session } = await nativeHost({ presentPrivateReviewForm: present });
		const { manager, selection, file } = await publish(fixture);
		const anchor = manager.getLeafId();
		assert.ok(anchor !== null);
		const usage = manager.appendUsage("fixture", "fixture", "fixture", {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		const mode = new InteractiveMode(fixture.runtime, {
			terminal: captureTerminal(100, 45).terminal,
			tuiMode: "regular",
			initialThemeSetting: "dark",
		});
		try {
			await mode.init();
			await session.prompt(`/artefacts-review ${JSON.stringify(selection)}`);
			await session.navigateTree(anchor);
			const sibling = manager.appendCustomEntry("fixture:sibling-after-usage");
			const reopened = SessionManager.open(file);
			expect({
				browserOpens: present.mock.calls.length,
				previousLeaf: reopened.getEntry(usage.id)?.type,
				lastLeaf: reopened.getLeafId(),
			}).toStrictEqual({ browserOpens: 0, previousLeaf: "usage", lastLeaf: sibling });
		} finally {
			mode.stop();
		}
	});

	it("offers no earlier draft after a save or discard at the current point, or on a sibling", async () => {
		const fixture = await host();
		const { manager, selection } = await publish(fixture);
		const fork = manager.getLeafId();
		assert.ok(fork !== null);
		manager.appendCustomEntry("fixture:earlier");
		await saveInitial(fixture, selection);
		manager.appendCustomEntry("fixture:current");
		const { review } = await saveInitial(fixture, selection);
		const offers: (ExactReviewDraftState | undefined)[] = [];
		const present = (state: ExactReviewDraftState | undefined): undefined => {
			offers.push(state);
		};
		await review.earlierDraft(browserAuthority, present);
		const { expectedBindingGeneration, ref } = selection;
		await review.mutate({
			action: "discard",
			input: { operationId: newOperationId(), expectedRevision: 1, expectedBindingGeneration, ref },
		});
		await review.earlierDraft(browserAuthority, present);
		manager.appendCustomEntry("fixture:progress");
		await expect(review.earlierDraft(browserAuthority, present)).rejects.toMatchObject({
			name: "AuthoringAdmissionError",
		});
		await fixture.runtime.session.navigateTree(fork);
		manager.appendCustomEntry("fixture:sibling");
		const sibling = await admit(fixture, selection);
		await sibling.earlierDraft(browserAuthority, present);
		expect(offers).toStrictEqual([undefined, undefined, undefined]);
	});

	it("keeps a descendant and its sibling separate and refuses a stale attempt after navigation", async () => {
		const original = await host();
		const { manager, selection } = await publish(original);
		const point = manager.getLeafId();
		assert.ok(point !== null);
		const { review, mutation } = await saveInitial(original, selection);
		const later = manager.appendCustomEntry("fixture:later-point");
		const laterReview = await admit(original, selection);
		await expect(laterReview.read()).resolves.toStrictEqual({ status: "empty", revision: 0 });
		await expect(review.mutate(mutation)).rejects.toMatchObject({ name: "AuthoringAdmissionError" });
		const { session } = original.runtime;
		await session.navigateTree(point);
		manager.appendCustomEntry("fixture:sibling-point");
		const sibling = await admit(original, selection);
		await expect(sibling.read()).resolves.toStrictEqual({ status: "empty", revision: 0 });
		await session.navigateTree(later);
		await session.navigateTree(point);
		const returned = await admit(original, selection);
		await expect(returned.read()).resolves.toStrictEqual({
			status: "saved",
			target: { kind: "document" },
			revision: 1,
			userComment,
		});
	});

	it.each([
		["copied", (copy: string) => Promise.resolve(copy)],
		[
			"replaced",
			async (copy: string, file: string) => {
				await rename(copy, file);
				return file;
			},
		],
	] as const)("does not restore private text from a %s session", async (_kind, prepare) => {
		const original = await host();
		const { selection, file } = await publish(original);
		await saveInitial(original, selection);
		const copy = join(await realpath(original.directory), "copy.jsonl");
		await copyFile(file, copy);
		const resumePath = await prepare(copy, file);
		const resumed = await host({
			storageRoot: join(original.directory, "store"),
			initialManager: () => SessionManager.open(resumePath),
		});
		const review = await admit(resumed, selection);
		await expect(review.read()).resolves.toStrictEqual({ status: "empty", revision: 0 });
	});

	it("does not inherit the original binding's private draft in a fork", async () => {
		const fixture = await host();
		const { manager, selection } = await publish(fixture);
		const leaf = manager.getLeafId();
		assert.ok(leaf !== null);
		await saveInitial(fixture, selection);
		await fixture.runtime.fork(leaf, { position: "at" });
		await expect(admit(fixture, selection)).rejects.toMatchObject({ name: "ReviewConflictError", kind: "authority" });
		const client = fixture.active().connect("forked-draft-test");
		const [binding] = await client.bindings();
		assert.ok(binding !== undefined);
		const review = await admit(fixture, {
			bindingId: binding.id,
			expectedBindingGeneration: binding.generation,
			ref: selection.ref,
		});
		await expect(review.read()).resolves.toStrictEqual({ status: "empty", revision: 0 });
	});

	it("returns the committed receipt after the review lock drains despite a release error", async () => {
		const release = interruptedRelease();
		const fixture = await host({ store: { locks: release.locks } });
		const { selection } = await publish(fixture);
		const review = await admit(fixture, selection);
		const request = firstSave(selection);
		let settled = false;
		const save = async () => {
			try {
				return await review.mutate(request);
			} finally {
				settled = true;
			}
		};
		const result = Promise.allSettled([save()]);
		let settledBeforeRelease = false;
		try {
			await Promise.race([
				release.closing,
				result.then(() => {
					throw new Error("Save settled before releasing its lock");
				}),
			]);
			settledBeforeRelease = settled;
		} finally {
			release.release();
		}
		expect({ settledBeforeRelease, result: await result, state: await review.read() }).toStrictEqual({
			settledBeforeRelease: false,
			result: [{ status: "fulfilled", value: { operationId: request.input.operationId, revision: 1 } }],
			state: { status: "saved", target: { kind: "document" }, userComment, revision: 1 },
		});
	});

	it("rejects a pending Save after the active leaf changes", async () => {
		const gate = pauseDraftAdmission();
		const original = await host({ store: { locks: gate.locks } });
		const { manager, selection } = await publish(original);
		const point = manager.getLeafId();
		assert.ok(point !== null);
		const review = await admit(original, selection);
		gate.pause();
		const attempt = Promise.allSettled([review.mutate(firstSave(selection))]);
		try {
			await Promise.race([gate.entered, attempt.then(unexpectedCompletion("Save finished before draft admission"))]);
			manager.appendCustomEntry("fixture:other-point");
		} finally {
			gate.release();
		}
		const [result] = await attempt;
		expect(result).toMatchObject({
			status: "rejected",
			reason: { name: "AuthoringAdmissionError" },
		});
		manager.branch(point);
		const originalPoint = await admit(original, selection);
		await expect(originalPoint.read()).resolves.toStrictEqual({ status: "empty", revision: 0 });
	});
});
