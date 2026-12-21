import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot } from "../../src/api/types.ts";
import { decodeCopyAttachmentRecord, DraftAlreadyPublishedError } from "../../src/domain/copy-attachment.ts";
import { DraftSourceChangedError } from "../../src/domain/draft.ts";
import type { PiAuthoringComposition } from "../../src/pi/authoring-runtime.ts";
import { UNPUBLISHED_INHERITANCE_CONSUMER } from "../../src/pi/binding-inheritance.ts";
import { AuthoringService } from "../../src/service/authoring-service.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { CaptureEvidenceError } from "../../src/storage/sealed-captures.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { loadFixtureLibraries } from "../service/fixture-libraries.ts";
import { attachmentEvidence } from "../storage/attachment-evidence.ts";
import { attachmentSource } from "../storage/reference-attachment-fixtures.ts";
import { authoringRuntimeFixture, withAttachmentHooks } from "./authoring-runtime-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];
const releases: (() => void)[] = [];
async function fixture(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const host = await authoringRuntimeFixture(options);
	fixtures.push(host);
	return host;
}

async function sourceFixture(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const host = await fixture({ ...options, persistent: true });
	const [root] = host.roots;
	assert.ok(root);
	const manager = host.runtime.session.sessionManager;
	manager.appendMessage({ role: "user", content: "Persist conversation", timestamp: 0 });
	const target = manager.appendCustomEntry("Label target", {});
	const label = manager.appendLabelChange(target, "Unpublished authoring");
	const client = host.active().connect("companion");
	const created = await client.create(
		{ format: "html", title: "Unpublished source", description: "Dirty copy", feedback: "consumer" },
		{ operationId: newOperationId() },
	);
	assert.ok(created.binding.draft);
	await mkdir(join(created.binding.draft.directory, "assets"));
	await writeFile(join(created.binding.draft.directory, "index.html"), "<h1>Dirty unpublished entry</h1>");
	await writeFile(join(created.binding.draft.directory, "assets/dirty.bin"), new Uint8Array([0, 255, 7]));
	const leaf = manager.getLeafId();
	assert.ok(leaf !== null);
	manager.appendMessage({ role: "user", content: "Flush conversation", timestamp: 0 });
	const path = manager.getSessionFile();
	assert.ok(path !== undefined);
	return { host, root, created, label, leaf, path };
}

async function historicalFork(mode: string, composition: PiAuthoringComposition = {}) {
	const source = await sourceFixture({ composition });
	const { binding } = source.created;
	assert.ok(binding.draft);
	await source.host
		.active()
		.connect("companion")
		.publish(
			{
				bindingId: binding.id,
				expectedBindingGeneration: binding.generation,
				versionDescription: "First publication",
				source: { kind: "draft", draftId: binding.draft.id },
			},
			{ operationId: newOperationId() },
		);
	const entry = join(binding.draft.directory, "index.html");
	await writeFile(entry, "Private edits after publication");

	const original = observePass(source.host);
	await vi.advanceTimersByTimeAsync(0);
	await expect(original).resolves.toBe(false);
	const destination = await destinationFor(mode, source);
	return { destination, entry };
}

async function inherited(host: ReadonlyDeep<Fixture>, original: ReadonlyDeep<BindingSnapshot>) {
	assert.ok(original.draft);
	const bindings = await host.active().connect("companion").bindings();
	expect(bindings).toHaveLength(1);
	const [binding] = bindings;
	assert.ok(binding?.draft);
	expect({
		independent: [
			binding.id !== original.id,
			binding.generation !== original.generation,
			binding.artefactId !== original.artefactId,
			binding.draft.id !== original.draft.id,
		],
		selected: binding.selectedVersion,
		source: binding.draft.sourceVersion,
		feedback: binding.feedback,
		entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
		asset: await readFile(join(binding.draft.directory, "assets/dirty.bin")),
		originalEntry: await readFile(join(original.draft.directory, "index.html"), "utf8"),
		originalAsset: await readFile(join(original.draft.directory, "assets/dirty.bin")),
	}).toStrictEqual({
		independent: [true, true, true, true],
		selected: undefined,
		source: undefined,
		feedback: { kind: "pi", sessionId: host.runtime.session.sessionManager.getSessionId(), bindingId: binding.id },
		entry: "<h1>Dirty unpublished entry</h1>",
		asset: Buffer.from([0, 255, 7]),
		originalEntry: "<h1>Dirty unpublished entry</h1>",
		originalAsset: Buffer.from([0, 255, 7]),
	});
	return { ...binding, draft: binding.draft };
}

async function destinationFor(mode: string, source: ReadonlyDeep<Awaited<ReturnType<typeof sourceFixture>>>) {
	if (mode === "live fork") {
		await source.host.runtime.fork(source.leaf, { position: "at" });
		return source.host;
	}
	if (mode === "clone") {
		return fixture({
			storageRoot: source.root.path,
			initialManager: (cwd, sessionDir) => SessionManager.forkFrom(source.path, cwd, sessionDir),
		});
	}
	const path = source.host.runtime.session.sessionManager.createBranchedSession(source.leaf);
	assert.ok(path !== undefined);
	return fixture({
		storageRoot: source.root.path,
		initialManager: (cwd, sessionDir) => SessionManager.open(path, sessionDir, cwd),
	});
}

async function adoption(host: ReadonlyDeep<Omit<Fixture, "roots">> & { readonly roots: readonly StoreRoot[] }) {
	const recovery = host.active().connect(UNPUBLISHED_INHERITANCE_CONSUMER);
	const [inspection] = await recovery.operations();
	assert.ok(inspection !== undefined);
	const [root] = host.roots;
	assert.ok(root);
	const operation = {
		storageId: root.identity.storageId,
		sessionId: host.runtime.session.sessionManager.getSessionId(),
		consumerId: UNPUBLISHED_INHERITANCE_CONSUMER,
		operationId: inspection.operationId,
	};
	const record = decodeCopyAttachmentRecord(attachmentEvidence(root, operation), operation);
	return { recovery, inspection, record, operation };
}

function observePass(host: ReadonlyDeep<Fixture>) {
	const complete = Promise.withResolvers<boolean>();
	const service = host.service();
	const reconcile = service.reconcilePending.bind(service);
	const spy = vi.spyOn(service, "reconcilePending");
	spy.mockImplementationOnce(async (context) => {
		spy.mockRestore();
		const result = await reconcile(context);
		complete.resolve(result);
		return result;
	});
	return complete.promise;
}

function observeRetryDelay() {
	const scheduled = Promise.withResolvers<number>();
	const schedule = globalThis.setTimeout;
	const spy = vi.spyOn(globalThis, "setTimeout");
	spy.mockImplementationOnce((callback, delay, ...args) => {
		spy.mockRestore();
		const timer = schedule(callback, delay, ...args);
		scheduled.resolve(delay ?? 0);
		return timer;
	});
	return scheduled.promise;
}

function clientBindings(host: ReadonlyDeep<Fixture>) {
	return host.active().connect("companion").bindings();
}

function assertChangeDetected(mode: string, diagnostics: readonly Readonly<Error>[]) {
	expect(diagnostics.some((error) => causeOf(error, "changed"))).toBe(mode === "changed");
}

function causeOf(error: Readonly<Error>, type: "changed" | "capture"): boolean {
	const matches = type === "changed" ? error instanceof DraftSourceChangedError : error instanceof CaptureEvidenceError;
	return matches || (Error.isError(error.cause) && causeOf(error.cause, type));
}

function captureBarrier(mode: string) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	releases.push(() => {
		release.resolve();
	});
	const target: { directory?: string } = {};
	let reads = 0;
	return {
		target,
		entered: entered.promise,
		release: () => {
			release.resolve();
		},
		reads: () => reads,
		io: {
			...nodeDraftSourceIo,
			openRead: async (path: string) => {
				if (target.directory !== undefined && path.startsWith(target.directory)) {
					reads += 1;
					entered.resolve();
					await release.promise;
					if (mode === "interrupted") {
						throw new Error("Capture interrupted");
					}
				}
				return nodeDraftSourceIo.openRead(path);
			},
		},
	};
}

async function pendingAdoption(mode: string) {
	const beforeCommit = vi.fn<(operationId: string) => void>();
	const source = await sourceFixture({ composition: withAttachmentHooks({ beforeCommit }) });
	if (mode === "reserved") {
		beforeCommit.mockImplementationOnce(() => {
			throw new Error("Destination commit interrupted");
		});
	} else {
		source.host.controls.appendFailure = new Error("Destination reference interrupted");
	}
	await source.host.runtime.fork(source.leaf, { position: "at" });
	const admitted = await adoption(source.host);
	const admission = source.host.runtime.session.sessionManager.getLeafId();
	assert.ok(admission !== null);
	return { ...source, ...admitted, admission };
}

function sealedInterruptions(): PiAuthoringComposition {
	return withAttachmentHooks({
		beforeCapture: vi.fn<() => void>().mockImplementationOnce(() => {
			throw new Error("Captured journal replacement interrupted");
		}),
		beforeCommit: vi.fn<() => void>().mockImplementationOnce(() => {
			throw new Error("Destination commit interrupted");
		}),
	});
}

describe("live Pi unpublished-binding inheritance", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it.each(["live fork", "startup fork", "clone"])(
		"copies checked dirty bytes on %s without publishing",
		async (mode) => {
			const source = await sourceFixture();
			const destination = await destinationFor(mode, source);
			const binding = await inherited(destination, source.created.binding);
			expect(destination.runtime.session.sessionManager.getBranch().some((entry) => entry.id === source.label)).toBe(
				mode === "clone",
			);
			await writeFile(join(binding.draft.directory, "index.html"), "Destination edit");
			await destination.runtime.session.reload();
			await expect(destination.active().connect("companion").bindings()).resolves.toStrictEqual([binding]);
			await expect(readFile(join(binding.draft.directory, "index.html"), "utf8")).resolves.toBe("Destination edit");
			expect({ errors: destination.errors, diagnostics: destination.diagnostics }).toStrictEqual({
				errors: [],
				diagnostics: [],
			});
		},
	);

	it.each(["live fork", "startup fork"])(
		"leaves later edits in the source when a %s predates the first publication",
		async (mode) => {
			const { destination, entry } = await historicalFork(mode);
			const copies = vi.spyOn(destination.service(), "attachDraft");
			const pass = observePass(destination);
			await vi.advanceTimersByTimeAsync(0);
			await expect(pass).resolves.toBe(false);
			const recovery = destination.active().connect(UNPUBLISHED_INHERITANCE_CONSUMER);
			expect({
				bindings: await clientBindings(destination),
				operations: await recovery.operations(),
				source: await readFile(entry, "utf8"),
				errors: destination.errors,
				diagnostics: destination.diagnostics,
				copies: copies.mock.calls,
				timers: vi.getTimerCount(),
			}).toStrictEqual({
				bindings: [],
				operations: [],
				source: "Private edits after publication",
				errors: [],
				diagnostics: [new DraftAlreadyPublishedError()],
				copies: [],
				timers: 0,
			});
		},
	);

	it("discards a delayed draft warning after leaving the fork point", async () => {
		const failure = new Error("Defer the first copy");
		const { destination } = await historicalFork("live fork", {
			createService: (root, options) => {
				const service = new AuthoringService(root, { loadLibraries: loadFixtureLibraries, ...options });
				vi.spyOn(service, "attachDraft").mockRejectedValueOnce(failure);
				return service;
			},
		});
		const { session } = destination.runtime;
		const [start] = session.sessionManager.getBranch();
		assert.ok(start);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		releases.push(() => {
			release.resolve();
		});
		const service = destination.service();
		const attach = service.attachDraft.bind(service);
		vi.spyOn(service, "attachDraft").mockImplementationOnce(async (...args) => {
			try {
				return await attach(...args);
			} catch (error) {
				entered.resolve();
				await release.promise;
				throw error;
			}
		});
		await vi.advanceTimersByTimeAsync(0);
		await entered.promise;
		await session.navigateTree(start.id);
		const next = observeRetryDelay();
		release.resolve();
		await expect(next).resolves.toBe(0);
		expect({ bindings: await clientBindings(destination), diagnostics: destination.diagnostics }).toStrictEqual({
			bindings: [],
			diagnostics: [failure],
		});
	});

	it("adopts published and unpublished sources once across reload and multiple generations", async () => {
		const { host, root, created } = await sourceFixture();
		const published = await attachmentSource(root);
		const client = host.active().connect("companion");
		const reference = await client.attach(
			{ mode: "reference", ref: published.first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const leaf = host.runtime.session.sessionManager.getLeafId();
		assert.ok(leaf !== null);
		await host.runtime.fork(leaf, { position: "at" });
		const firstGeneration = await clientBindings(host);
		const unpublished = firstGeneration.find((binding) => binding.selectedVersion === undefined);
		const selected = firstGeneration.find((binding) => binding.selectedVersion !== undefined);
		assert.ok(unpublished?.draft);
		assert.ok(selected?.draft);
		expect({
			count: firstGeneration.length,
			unpublished: unpublished.artefactId !== created.binding.artefactId,
			published: selected.artefactId,
			selected: selected.selectedVersion,
			newBinding: selected.id !== reference.binding.id,
			feedback: firstGeneration.map((binding) => binding.feedback),
		}).toStrictEqual({
			count: 2,
			unpublished: true,
			published: reference.binding.artefactId,
			selected: published.first.version.ref,
			newBinding: true,
			feedback: firstGeneration.map((binding) => ({
				kind: "pi",
				sessionId: host.runtime.session.sessionManager.getSessionId(),
				bindingId: binding.id,
			})),
		});
		await writeFile(join(unpublished.draft.directory, "index.html"), "Second generation source edit");
		host.runtime.session.sessionManager.appendMessage({
			role: "user",
			content: "Flush inherited conversation",
			timestamp: 0,
		});
		const path = host.runtime.session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		const clone = await fixture({
			storageRoot: root.path,
			initialManager: (cwd, sessionDir) => SessionManager.forkFrom(path, cwd, sessionDir),
		});
		const secondGeneration = await clientBindings(clone);
		const copied = secondGeneration.find((binding) => binding.selectedVersion === undefined);
		const reselected = secondGeneration.find((binding) => binding.selectedVersion !== undefined);
		assert.ok(copied?.draft);
		assert.ok(reselected?.draft);
		expect({
			count: secondGeneration.length,
			independent: copied.artefactId !== unpublished.artefactId,
			published: reselected.artefactId,
			selected: reselected.selectedVersion,
			entry: await readFile(join(copied.draft.directory, "index.html"), "utf8"),
		}).toStrictEqual({
			count: 2,
			independent: true,
			published: selected.artefactId,
			selected: selected.selectedVersion,
			entry: "Second generation source edit",
		});
		const appends = clone.appendCalls.length;
		await clone.runtime.session.reload();
		await expect(clientBindings(clone)).resolves.toStrictEqual(secondGeneration);
		expect(clone.appendCalls).toHaveLength(appends);
	});

	it.each(["changed", "interrupted"])(
		"journals before a %s capture and never recollects its unavailable evidence",
		async (mode) => {
			const capture = captureBarrier(mode);
			const source = await sourceFixture({ create: { drafts: { sourceIo: capture.io } } });
			assert.ok(source.created.binding.draft);
			const sourceDirectory = source.created.binding.draft.directory;
			capture.target.directory = sourceDirectory;
			const forking = source.host.runtime.fork(source.leaf, { position: "at" });
			await capture.entered;
			const before = await adoption(source.host);
			expect({
				state: before.record.state,
				capture: before.record.capture,
				status: before.inspection.status,
			}).toStrictEqual({ state: "reserved", capture: undefined, status: "pending" });
			await writeFile(join(sourceDirectory, "index.html"), "Source changed during capture");
			capture.release();
			await forking;
			const calls = capture.reads();
			const pass = observePass(source.host);
			await vi.advanceTimersByTimeAsync(0);
			await expect(pass).resolves.toBe(false);
			const after = await adoption(source.host);
			expect({
				state: after.record.state,
				capture: after.record.capture,
				reads: capture.reads(),
				bindings: await clientBindings(source.host),
				missing: source.host.diagnostics.some((error) => causeOf(error, "capture")),
			}).toStrictEqual({ state: "reserved", capture: undefined, reads: calls, bindings: [], missing: true });
			await expect(readFile(join(after.record.result.binding.draft.directory, "index.html"))).rejects.toMatchObject({
				code: "ENOENT",
			});
			assertChangeDetected(mode, source.host.diagnostics);
		},
	);

	it.each(["reserved", "committed"])("keeps %s adoption within actual destination ancestry", async (mode) => {
		const { host, leaf, record, operation, admission } = await pendingAdoption(mode);
		const { binding } = record.result;
		await writeFile(join(binding.draft.directory, "index.html"), "Destination edit on admitted branch");
		const appends = host.appendCalls.length;
		const attach = vi.spyOn(host.service(), "attachDraft");
		await host.runtime.session.navigateTree(leaf);
		const pass = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		await pass;
		const inactive = await adoption(host);
		expect({
			bindings: await clientBindings(host),
			appends: host.appendCalls.length,
			calls: attach.mock.calls.length,
			record: inactive.record,
		}).toStrictEqual({ bindings: [], appends, calls: 0, record });
		attach.mockRestore();
		await host.runtime.session.navigateTree(admission);
		const valid = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		await valid;
		const recovered = await adoption(host);
		expect({
			bindings: await clientBindings(host),
			state: recovered.record.state,
			origin: recovered.record.origin,
			entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
		}).toStrictEqual({
			bindings: [binding],
			state: "committed",
			origin: {
				sessionId: operation.sessionId,
				consumerId: UNPUBLISHED_INHERITANCE_CONSUMER,
				anchorEntryId: admission,
			},
			entry: "Destination edit on admitted branch",
		});
	});

	it("isolates a failed unpublished capture from published adoption and ordinary pending recording", async () => {
		const capture = captureBarrier("interrupted");
		capture.release();
		const { host, root, created } = await sourceFixture({ create: { drafts: { sourceIo: capture.io } } });
		assert.ok(created.binding.draft);
		capture.target.directory = created.binding.draft.directory;
		const published = await attachmentSource(root);
		await host
			.active()
			.connect("companion")
			.attach(
				{ mode: "reference", ref: published.first.version.ref, feedback: "pi" },
				{ operationId: newOperationId() },
			);
		const leaf = host.runtime.session.sessionManager.getLeafId();
		assert.ok(leaf !== null);
		host.controls.persistentAppendFailure = new Error("Delay reference recording");
		await host.runtime.fork(leaf, { position: "at" });
		const ordinary = host.active().connect("companion");
		const separate = await ordinary.create(
			{ format: "html", title: "Separate", description: "Pending", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const calls = capture.reads();
		const pass = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		const delay = observeRetryDelay();
		expect({ pending: await pass, delay: await delay }).toStrictEqual({ pending: true, delay: 25 });
		delete host.controls.persistentAppendFailure;
		const next = observePass(host);
		await vi.advanceTimersByTimeAsync(25);
		const nextDelay = observeRetryDelay();
		expect({ pending: await next, delay: await nextDelay }).toStrictEqual({ pending: false, delay: 50 });
		const recovered = await ordinary.operation(separate.operationId);
		assert.ok(recovered.status === "committed");
		assert.ok(recovered.kind === "create");
		const bindings = await ordinary.bindings();
		const selected = bindings.find((binding) => binding.selectedVersion !== undefined);
		assert.ok(selected);
		const unpublished = await adoption(host);
		expect({
			count: bindings.length,
			selected: selected.selectedVersion,
			reads: capture.reads(),
			ordinaryRegistry: recovered.receipt.registry,
			unpublished: unpublished.record.state,
		}).toStrictEqual({
			count: 2,
			selected: published.first.version.ref,
			reads: calls,
			ordinaryRegistry: { status: "recorded", recordId: separate.registry.recordId, persistence: "session-managed" },
			unpublished: "reserved",
		});
	});

	it("has no head until its independent first explicit publication", async () => {
		const source = await sourceFixture();
		await source.host.runtime.fork(source.leaf, { position: "at" });
		const binding = await inherited(source.host, source.created.binding);
		const publication = await source.host
			.active()
			.connect("companion")
			.publish(
				{
					bindingId: binding.id,
					expectedBindingGeneration: binding.generation,
					versionDescription: "First publication",
					source: { kind: "draft", draftId: binding.draft.id },
				},
				{ operationId: newOperationId() },
			);
		expect({
			ref: publication.version.ref,
			selected: publication.binding.selectedVersion,
			original: source.created.binding.selectedVersion,
		}).toStrictEqual({
			ref: { artefactId: binding.artefactId, version: 1 },
			selected: { artefactId: binding.artefactId, version: 1 },
			original: undefined,
		});
	});

	it("reuses sealed bytes after capture journalling interruption, then preserves installed destination edits", async () => {
		const source = await sourceFixture({ composition: sealedInterruptions() });
		assert.ok(source.created.binding.draft);
		await source.host.runtime.fork(source.leaf, { position: "at" });
		const pending = await adoption(source.host);
		expect({ state: pending.record.state, capture: pending.record.capture }).toStrictEqual({
			state: "reserved",
			capture: undefined,
		});
		await rm(source.created.binding.draft.directory, { recursive: true });
		const pass = observePass(source.host);
		await vi.advanceTimersByTimeAsync(0);
		const delay = observeRetryDelay();
		expect({ pending: await pass, delay: await delay }).toStrictEqual({ pending: false, delay: 25 });
		const sealed = await adoption(source.host);
		assert.ok(sealed.record.capture);
		const { binding } = sealed.record.result;
		expect({
			state: sealed.record.state,
			sameIds: binding,
			entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
		}).toStrictEqual({
			state: "reserved",
			sameIds: pending.record.result.binding,
			entry: "<h1>Dirty unpublished entry</h1>",
		});
		await writeFile(join(binding.draft.directory, "index.html"), "Edited reserved destination");
		await source.host.runtime.session.reload();
		const committed = await adoption(source.host);
		const replay = await committed.recovery.reconcile(committed.operation.operationId);
		expect({
			state: committed.record.state,
			bindings: await clientBindings(source.host),
			replay,
			entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
			asset: await readFile(join(binding.draft.directory, "assets/dirty.bin")),
		}).toStrictEqual({
			state: "committed",
			bindings: [binding],
			replay: committed.inspection,
			entry: "Edited reserved destination",
			asset: Buffer.from([0, 255, 7]),
		});
	});
});
