import assert from "node:assert/strict";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationReceipt } from "../../src/api/types.ts";
import { BindingCheckoutConflictError } from "../../src/domain/binding-checkout.ts";
import { decodeReferenceAttachmentRecord } from "../../src/domain/reference-attachment.ts";
import { registerPiAuthoringLifecycle } from "../../src/pi/authoring-runtime.ts";
import { PUBLISHED_INHERITANCE_CONSUMER } from "../../src/pi/binding-inheritance.ts";
import { AuthoringAdmissionError } from "../../src/service/authoring-service.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLock } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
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
	const seed = await StoreRoot.open(root.path);
	const source = await attachmentSource(seed);
	await seed.close();
	const manager = host.runtime.session.sessionManager;
	manager.appendMessage({ role: "user", content: "Persisted source conversation", timestamp: 0 });
	const target = manager.appendCustomEntry("Label target", {});
	const label = manager.appendLabelChange(target, "Published authoring");
	const client = host.active().connect("companion");
	const attached = await client.attach(
		{ mode: "reference", ref: source.second.version.ref, feedback: "consumer" },
		{ operationId: newOperationId() },
	);
	const selected = await client.checkout(
		{
			bindingId: attached.binding.id,
			expectedBindingGeneration: attached.binding.generation,
			ref: source.first.version.ref,
		},
		{ operationId: newOperationId() },
	);
	assert.ok(selected.binding.draft);
	await writeFile(join(selected.binding.draft.directory, "index.html"), "Original private dirty entry");
	await writeFile(join(selected.binding.draft.directory, "private.bin"), new Uint8Array([7, 8, 9]));
	const leaf = manager.getLeafId();
	assert.ok(leaf !== null);
	manager.appendMessage({ role: "user", content: "Flush source session", timestamp: 0 });
	const path = manager.getSessionFile();
	assert.ok(path !== undefined);
	return { host, root, source, selected, attached, label, leaf, path, client };
}

async function liveClone(
	choice: "copy" | "retry" | "lookup" | "published" | "escape" | "historical" | "clean" | "blank",
) {
	const beforeReserve = vi.fn<() => void>();
	const failure = new Error("Interrupted attachment");
	const retry = choice === "retry" || choice === "lookup";
	const { createService } = withAttachmentHooks({ beforeReserve });
	assert.ok(createService);
	let failLookup = false;
	const { host, selected, leaf } = await sourceFixture({
		composition: {
			createService: (root, options) => {
				const service = createService(root, options);
				if (failLookup) {
					vi.spyOn(service, "operation").mockRejectedValueOnce(failure);
					failLookup = false;
				}
				return service;
			},
		},
		register: (pi, lifecycle) =>
			registerPiAuthoringLifecycle(pi, {
				...lifecycle,
				readCloneParent: (file) => readFile(file, "utf8"),
			}),
	});
	const { binding: original } = selected;
	const { draft } = original;
	assert.ok(draft);
	if (choice === "clean") {
		await writeFile(join(draft.directory, "index.html"), "<h1>Original immutable version</h1>");
		await unlink(join(draft.directory, "private.bin"));
	}
	if (choice === "blank") {
		await writeFile(join(draft.directory, "index.html"), "");
		await unlink(join(draft.directory, "private.bin"));
		await unlink(join(draft.directory, "assets/binary.bin"));
	}
	const prompts: { title: string; options: string[] }[] = [];
	const warnings: string[] = [];
	host.runtime.setRebindSession(async (session) => {
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...session.extensionRunner.getUIContext(),
				notify: (message) => {
					warnings.push(message);
				},
				select: async (title, options) => {
					prompts.push({ title, options });
					if (choice === "copy") {
						const pass = observePass(host);
						host.active().requestReconciliation();
						await vi.advanceTimersByTimeAsync(0);
						await pass;
					}
					await writeFile(join(draft.directory, "index.html"), "Later private edit");
					return choice === "escape" ? undefined : options[choice === "published" ? 0 : 1];
				},
			},
		});
	});
	const tip = host.runtime.session.sessionManager.getLeafId();
	assert.ok(tip !== null);
	if (choice === "retry") {
		beforeReserve.mockImplementationOnce(() => {
			throw failure;
		});
	}
	failLookup = choice === "lookup";
	await host.runtime.fork(choice === "historical" ? leaf : tip, { position: "at" });
	if (retry) {
		const pass = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		await pass;
	}
	const [binding] = await host.active().connect("companion").bindings();
	assert.ok(binding?.draft);

	const { directory } = binding.draft;
	const files = await readdir(directory);
	const result = {
		prompts,
		warnings,
		selected: binding.selectedVersion,
		base: binding.draft.sourceVersion,
		independent: binding.draft.id !== draft.id && binding.id !== original.id,
		entry: await readFile(join(directory, "index.html"), "utf8"),
		files: files.toSorted(),
		errors: host.errors,
		diagnostics: host.diagnostics,
	};
	const expectedPrompt = {
		title: `Clone Title · ${original.id.slice(-8)}`,
		options: ["Start from version 1", "Copy the working draft with unpublished changes (3 files)"],
	};
	const expected = {
		warnings:
			choice === "retry"
				? [
						"Pi could not confirm the draft copy for Title. Check the clone before editing. If you reload now, the clone may use the published version.",
					]
				: [],
		selected: original.selectedVersion,
		base: original.selectedVersion,
		independent: true,
		errors: [],
		diagnostics: retry ? [failure] : [],
	};
	return { result, expected, expectedPrompt, directory, draft, binding, host };
}

function startupCopy(mode: string, original: ReadonlyDeep<Fixture>, storageRoot: string, path: string, leaf: string) {
	if (mode === "clone") {
		return fixture({
			storageRoot,
			initialManager: (cwd, sessionDir) => SessionManager.forkFrom(path, cwd, sessionDir),
		});
	}
	const forkedPath = original.runtime.session.sessionManager.createBranchedSession(leaf);
	assert.ok(forkedPath !== undefined);
	return fixture({
		storageRoot,
		initialManager: (cwd, sessionDir) => SessionManager.open(forkedPath, sessionDir, cwd),
	});
}

function assertAttachment(
	operation: OperationReceipt | undefined,
): asserts operation is Extract<OperationReceipt, { status: "committed"; kind: "attach" }> {
	assert.ok(operation?.status === "committed" && operation.kind === "attach");
}

function assertCreate(
	operation: OperationReceipt,
): asserts operation is Extract<OperationReceipt, { status: "committed"; kind: "create" }> {
	assert.ok(operation.status === "committed" && operation.kind === "create");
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

function failFirstCommit(failure: Readonly<Error>) {
	const target: { operationId?: string } = {};
	let active = true;
	let attempts = 0;
	return {
		beforeCommit: (operationId: string) => {
			target.operationId ??= operationId;
			if (active && target.operationId === operationId) {
				attempts += 1;
				throw errorCause(failure);
			}
		},
		release: () => {
			active = false;
		},
		attempts: () => attempts,
	};
}

function causedBy(error: Readonly<Error>, cause: Readonly<Error>): boolean {
	return error === cause || (Error.isError(error.cause) && causedBy(error.cause, cause));
}

async function failingAdoption() {
	const diagnose = vi.fn<(error: Readonly<Error>) => Promise<void>>().mockResolvedValue();
	const beforeCommit = vi.fn<(operationId: string) => void>();
	const source = await sourceFixture({ composition: withAttachmentHooks({ beforeCommit }), onDiagnostic: diagnose });
	const fault = failFirstCommit(new Error("Inherited commit remains unavailable"));
	beforeCommit.mockImplementation(fault.beforeCommit);
	await source.host.runtime.fork(source.leaf, { position: "at" });
	return { ...source, diagnose };
}

function holdFailureRefresh(
	host: ReadonlyDeep<Fixture>,
	diagnose: Readonly<Pick<Awaited<ReturnType<typeof failingAdoption>>["diagnose"], "mockImplementationOnce">>,
) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	releases.push(() => {
		release.resolve();
	});
	const projector = host.projector();
	const project = projector.project.bind(projector);
	diagnose.mockImplementationOnce(() => {
		const spy = vi.spyOn(projector, "project");
		spy.mockImplementationOnce(async (branch, scope) => {
			spy.mockRestore();
			entered.resolve();
			await release.promise;
			return project(branch, scope);
		});
		return Promise.resolve();
	});
	return {
		entered: entered.promise,
		release: () => {
			release.resolve();
		},
	};
}

async function pendingAdoption(mode: string) {
	const beforeCommit = vi.fn<(operationId: string) => void>();
	const source = await sourceFixture({ composition: withAttachmentHooks({ beforeCommit }) });
	if (mode === "reserved") {
		beforeCommit.mockImplementationOnce(() => {
			throw new Error("Keep inherited attachment reserved");
		});
	} else {
		source.host.controls.appendFailure = new Error("Keep committed inheritance unrecorded");
	}
	await source.host.runtime.fork(source.leaf, { position: "at" });
	const { host } = source;
	const admission = host.runtime.session.sessionManager.getLeafId();
	assert.ok(admission !== null);
	const recovery = host.active().connect(PUBLISHED_INHERITANCE_CONSUMER);
	const [inspection] = await recovery.operations();
	assert.ok(inspection !== undefined);
	const operation = {
		storageId: source.root.identity.storageId,
		sessionId: host.runtime.session.sessionManager.getSessionId(),
		consumerId: PUBLISHED_INHERITANCE_CONSUMER,
		operationId: inspection.operationId,
	};
	const record = decodeReferenceAttachmentRecord(attachmentEvidence(source.root, operation), operation);
	return { ...source, admission, operation, binding: record.result.binding, state: record.state };
}

function singleBinding(bindings: readonly BindingSnapshot[]) {
	expect(bindings).toHaveLength(1);
	const [binding] = bindings;
	assert.ok(binding?.draft);
	return { ...binding, draft: binding.draft };
}

async function assertInherited(
	host: ReadonlyDeep<Omit<Fixture, "roots">> & { readonly roots: readonly StoreRoot[] },
	original: ReadonlyDeep<BindingSnapshot>,
) {
	assert.ok(original.draft);
	const binding = singleBinding(await host.active().connect("companion").bindings());
	const root = [...host.roots].pop();
	assert.ok(root);
	const metadata = await root.run((scope) => new Drafts(root).inspect({ id: original.draft?.id }, scope));
	expect({
		metadata,
		selected: binding.selectedVersion,
		source: binding.draft.sourceVersion,
		artefact: binding.artefactId,
		independentBinding: binding.id !== original.id,
		independentGeneration: binding.generation !== original.generation,
		independentDraft: binding.draft.id !== original.draft.id,
		feedback: binding.feedback,
		entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
		asset: await readFile(join(binding.draft.directory, "assets/binary.bin")),
		originalEntry: await readFile(join(original.draft.directory, "index.html"), "utf8"),
		originalAsset: await readFile(join(original.draft.directory, "private.bin")),
	}).toStrictEqual({
		metadata: {
			draft: original.draft,
			birthOwner: {
				artefactId: original.artefactId,
				bindingId: original.id,
				generation: original.generation,
				sessionId: original.feedback.sessionId,
				workspaceId: "workspace",
			},
			format: "html",
		},
		selected: original.selectedVersion,
		source: original.selectedVersion,
		artefact: original.artefactId,
		independentBinding: true,
		independentGeneration: true,
		independentDraft: true,
		feedback: { kind: "pi", sessionId: host.runtime.session.sessionManager.getSessionId(), bindingId: binding.id },
		entry: "<h1>Original immutable version</h1>",
		asset: Buffer.from([0, 255, 1, 128]),
		originalEntry: "Original private dirty entry",
		originalAsset: Buffer.from([7, 8, 9]),
	});
	return binding;
}

describe("live Pi published-binding inheritance", () => {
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

	it.each(["copy", "retry", "lookup"] as const)(
		"copies only the approved files and keeps subsequent edits independent on reload (%s)",
		async (choice) => {
			const { result, expected, expectedPrompt, directory, draft, binding, host } = await liveClone(choice);
			expect(result).toStrictEqual({
				...expected,
				prompts: [expectedPrompt],
				entry: "Original private dirty entry",
				files: ["assets", "index.html", "private.bin"],
			});
			await expect(readFile(join(directory, "private.bin"))).resolves.toStrictEqual(Buffer.from([7, 8, 9]));
			await writeFile(join(directory, "index.html"), "Destination edit");
			await host.runtime.session.reload();
			await expect(host.active().connect("companion").bindings()).resolves.toStrictEqual([binding]);
			await expect(readFile(join(directory, "index.html"), "utf8")).resolves.toBe("Destination edit");
			await expect(readFile(join(draft.directory, "index.html"), "utf8")).resolves.toBe("Later private edit");
		},
	);

	it.each(["published", "escape"] as const)(
		"starts from the published version without approval (%s)",
		async (choice) => {
			const { result, expected, expectedPrompt } = await liveClone(choice);
			expect(result).toStrictEqual({
				...expected,
				prompts: [expectedPrompt],
				entry: "<h1>Original immutable version</h1>",
				files: ["assets", "index.html"],
			});
		},
	);

	it.each(["historical", "clean"] as const)(
		"starts from the published version without a prompt (%s)",
		async (choice) => {
			const { result, expected } = await liveClone(choice);
			expect(result).toStrictEqual({
				...expected,
				prompts: [],
				entry: "<h1>Original immutable version</h1>",
				files: ["assets", "index.html"],
			});
		},
	);

	it("identifies an empty working draft explicitly", async () => {
		const { result, expected, expectedPrompt } = await liveClone("blank");
		expect(result).toStrictEqual({
			...expected,
			prompts: [
				{
					title: expectedPrompt.title,
					options: ["Start from version 1", "Copy the empty working draft (blank index.html)"],
				},
			],
			entry: "",
			files: ["index.html"],
		});
	});

	it("adopts the exact historical checkout on a labelled released-runtime fork and preserves replay edits", async () => {
		const { host, selected, label, leaf, client } = await sourceFixture();
		await expect(host.runtime.fork(leaf, { position: "at" })).resolves.toStrictEqual({
			cancelled: false,
			selectedText: undefined,
		});
		const binding = await assertInherited(host, selected.binding);
		expect({
			revoked: client.signal.aborted,
			oldLabelPresent: host.runtime.session.sessionManager.getBranch().some((entry) => entry.id === label),
		}).toStrictEqual({ revoked: true, oldLabelPresent: false });
		await writeFile(join(binding.draft.directory, "index.html"), "Destination dirty entry");
		const appends = host.appendCalls.length;
		await host.active().rebuild();
		await host.runtime.session.reload();
		await expect(host.active().connect("companion").bindings()).resolves.toStrictEqual([binding]);
		expect({
			entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
			appends: host.appendCalls.length,
			errors: host.errors,
			diagnostics: host.diagnostics,
		}).toStrictEqual({ entry: "Destination dirty entry", appends, errors: [], diagnostics: [] });
	});

	it.each(["fork", "clone"])("reconstructs a pre-existing %s on startup, independently of its reason", async (mode) => {
		const { host: original, root, selected, path, leaf } = await sourceFixture();
		const host = await startupCopy(mode, original, root.path, path, leaf);
		const binding = await assertInherited(host, selected.binding);
		await writeFile(join(binding.draft.directory, "index.html"), "Startup destination edit");
		await host.runtime.session.reload();
		await expect(host.active().connect("companion").bindings()).resolves.toStrictEqual([binding]);
		await expect(readFile(join(binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
			"Startup destination edit",
		);
		expect({ errors: host.errors, diagnostics: host.diagnostics }).toStrictEqual({ errors: [], diagnostics: [] });
	});

	it("does not multiply adopted ancestors on a second-generation clone", async () => {
		const { host, root, selected, leaf } = await sourceFixture();
		await host.runtime.fork(leaf, { position: "at" });
		const inherited = await assertInherited(host, selected.binding);
		host.runtime.session.sessionManager.appendMessage({
			role: "user",
			content: "Flush inherited session",
			timestamp: 0,
		});
		const path = host.runtime.session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		const clone = await fixture({
			storageRoot: root.path,
			initialManager: (cwd, sessionDir) => SessionManager.forkFrom(path, cwd, sessionDir),
		});
		const binding = singleBinding(await clone.active().connect("companion").bindings());
		expect({ selected: binding.selectedVersion, independent: binding.id !== inherited.id }).toStrictEqual({
			selected: inherited.selectedVersion,
			independent: true,
		});
	});

	it("recovers an append-failed inheritance receipt without recapturing destination edits", async () => {
		const { host, selected, leaf } = await sourceFixture();
		const failure = new Error("Inheritance reference append interrupted");
		host.controls.appendFailure = failure;
		await host.runtime.fork(leaf, { position: "at" });
		const binding = await assertInherited(host, selected.binding);
		let recovery = host.active().connect(PUBLISHED_INHERITANCE_CONSUMER);
		const [operation] = await recovery.operations();
		assertAttachment(operation);
		expect(operation.receipt).toStrictEqual({
			operationId: operation.operationId,
			binding,
			registry: { status: "pending", recordId: operation.receipt.registry.recordId, reason: "unrecorded" },
		});
		await writeFile(join(binding.draft.directory, "index.html"), "Pending destination edit");
		const reloadFailure = new Error("Keep inherited reference pending across reload");
		host.controls.appendFailure = reloadFailure;
		await host.runtime.session.reload();
		recovery = host.active().connect(PUBLISHED_INHERITANCE_CONSUMER);
		await expect(recovery.operations()).resolves.toStrictEqual([operation]);
		const pass = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		await expect(pass).resolves.toBe(false);
		await expect(recovery.operation(operation.operationId)).resolves.toStrictEqual({
			...operation,
			receipt: {
				...operation.receipt,
				registry: { status: "recorded", recordId: operation.receipt.registry.recordId, persistence: "session-managed" },
			},
		});
		await host.active().rebuild();
		expect({
			bindings: await recovery.bindings(),
			entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
			diagnosticCauses: host.diagnostics.map((error) => error.cause),
		}).toStrictEqual({
			bindings: [binding],
			entry: "Pending destination edit",
			diagnosticCauses: [failure, reloadFailure],
		});
	});

	it("backs off persistent inheritance append failures and recovers without an agent turn", async () => {
		const { host, selected, leaf } = await sourceFixture();
		host.controls.persistentAppendFailure = new Error("Persistent inherited-reference append failure");
		await host.runtime.fork(leaf, { position: "at" });
		const binding = await assertInherited(host, selected.binding);
		await writeFile(join(binding.draft.directory, "index.html"), "Dirty while recording is unavailable");
		const recovery = host.active().connect(PUBLISHED_INHERITANCE_CONSUMER);
		const [operation] = await recovery.operations();
		assertAttachment(operation);
		const appends = host.appendCalls.length;
		const pass = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		const firstDelay = observeRetryDelay();
		expect({ pending: await pass, delay: await firstDelay, appends: host.appendCalls.length }).toStrictEqual({
			pending: true,
			delay: 25,
			appends: appends + 1,
		});
		const project = vi.spyOn(host.projector(), "project");
		await vi.advanceTimersByTimeAsync(24);
		expect(project).not.toHaveBeenCalled();
		project.mockRestore();
		const retry = observePass(host);
		await vi.advanceTimersByTimeAsync(1);
		const nextDelay = observeRetryDelay();
		expect({ pending: await retry, delay: await nextDelay, appends: host.appendCalls.length }).toStrictEqual({
			pending: true,
			delay: 50,
			appends: appends + 2,
		});
		delete host.controls.persistentAppendFailure;
		const recovered = observePass(host);
		await vi.advanceTimersByTimeAsync(50);
		await expect(recovered).resolves.toBe(false);
		expect({
			bindings: await recovery.bindings(),
			operation: await recovery.operation(operation.operationId),
			entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
		}).toStrictEqual({
			bindings: [binding],
			operation: {
				...operation,
				receipt: {
					...operation.receipt,
					registry: {
						status: "recorded",
						recordId: operation.receipt.registry.recordId,
						persistence: "session-managed",
					},
				},
			},
			entry: "Dirty while recording is unavailable",
		});
	});

	it("preserves an external wakeup and reconciles separately eligible work during an inherited pass", async () => {
		const { host, selected, leaf } = await sourceFixture();
		host.controls.persistentAppendFailure = new Error("Hold both references pending");
		await host.runtime.fork(leaf, { position: "at" });
		const binding = await assertInherited(host, selected.binding);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const completed = Promise.withResolvers<boolean>();
		releases.push(() => {
			release.resolve();
		});
		const service = host.service();
		const reconcile = service.reconcilePending.bind(service);
		const spy = vi.spyOn(service, "reconcilePending");
		spy.mockImplementationOnce(async (context) => {
			spy.mockRestore();
			entered.resolve();
			await release.promise;
			const result = await reconcile(context);
			completed.resolve(result);
			return result;
		});
		await vi.advanceTimersByTimeAsync(0);
		await entered.promise;
		const client = host.active().connect("companion");
		const independent = await client.create(
			{ format: "html", title: "Independent", description: "Separate pending work", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const independentOperation = await client.operation(independent.operationId);
		assertCreate(independentOperation);
		const nextDelay = observeRetryDelay();
		delete host.controls.persistentAppendFailure;
		release.resolve();
		expect({ pending: await completed.promise, delay: await nextDelay }).toStrictEqual({ pending: false, delay: 0 });
		const inherited = host.active().connect(PUBLISHED_INHERITANCE_CONSUMER);
		const [operation] = await inherited.operations();
		assertAttachment(operation);
		expect({
			binding: operation.receipt.binding,
			inheritedRegistry: operation.receipt.registry.status,
			independent: await client.operation(independent.operationId),
		}).toStrictEqual({
			binding,
			inheritedRegistry: "recorded",
			independent: {
				...independentOperation,
				receipt: {
					...independent,
					registry: { status: "recorded", recordId: independent.registry.recordId, persistence: "session-managed" },
				},
			},
		});
		const followup = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		await expect(followup).resolves.toBe(false);
	});

	it("recovers an incomplete inherited attachment and backs off without replacing its reserved draft", async () => {
		const failure = new Error("Interrupt inherited attachment before its canonical commit");
		const beforeCommit = vi.fn<(operationId: string) => void>();
		const { host, leaf } = await sourceFixture({ composition: withAttachmentHooks({ beforeCommit }) });
		beforeCommit.mockImplementationOnce(() => {
			throw failure;
		});
		await host.runtime.fork(leaf, { position: "at" });
		const recovery = host.active().connect(PUBLISHED_INHERITANCE_CONSUMER);
		const [pending] = await recovery.operations();
		assert.ok(pending !== undefined);
		const [root] = host.roots;
		assert.ok(root);
		const operation = {
			storageId: root.identity.storageId,
			sessionId: host.runtime.session.sessionManager.getSessionId(),
			consumerId: PUBLISHED_INHERITANCE_CONSUMER,
			operationId: pending.operationId,
		};
		const reserved = decodeReferenceAttachmentRecord(attachmentEvidence(root, operation), operation);
		expect({ status: pending.status, state: reserved.state }).toStrictEqual({ status: "pending", state: "reserved" });
		const { binding } = reserved.result;
		await writeFile(join(binding.draft.directory, "index.html"), "Edited reserved destination");
		host.controls.persistentAppendFailure = new Error("Recovered commit is still unrecordable");
		const pass = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		const delay = observeRetryDelay();
		expect({ pending: await pass, delay: await delay }).toStrictEqual({ pending: true, delay: 25 });
		delete host.controls.persistentAppendFailure;
		const retry = observePass(host);
		await vi.advanceTimersByTimeAsync(25);
		await expect(retry).resolves.toBe(false);
		expect({
			bindings: await recovery.bindings(),
			entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
			feedback: binding.feedback,
		}).toStrictEqual({
			bindings: [binding],
			entry: "Edited reserved destination",
			feedback: { kind: "pi", sessionId: operation.sessionId, bindingId: binding.id },
		});
	});

	it.each(["committed", "reserved"])(
		"keeps a %s adoption inside its original labelled destination ancestry",
		async (mode) => {
			const { host, root, admission, operation, binding, state, leaf } = await pendingAdoption(mode);
			await writeFile(join(binding.draft.directory, "index.html"), "Destination edits before navigation");
			const appends = host.appendCalls.length;
			const attach = vi.spyOn(host.service(), "attach");
			await host.runtime.session.navigateTree(leaf);
			const wrongBranch = observePass(host);
			await vi.advanceTimersByTimeAsync(0);
			await expect(wrongBranch).resolves.toBe(false);
			const unchanged = decodeReferenceAttachmentRecord(attachmentEvidence(root, operation), operation);
			expect({
				bindings: await host.active().connect("companion").bindings(),
				appends: host.appendCalls.length,
				attachments: attach.mock.calls.length,
				state: unchanged.state,
				entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
			}).toStrictEqual({ bindings: [], appends, attachments: 0, state, entry: "Destination edits before navigation" });
			attach.mockRestore();
			await host.runtime.session.navigateTree(admission);
			const validBranch = observePass(host);
			await vi.advanceTimersByTimeAsync(0);
			await expect(validBranch).resolves.toBe(false);
			const recovered = decodeReferenceAttachmentRecord(attachmentEvidence(root, operation), operation);
			expect({
				bindings: await host.active().connect("companion").bindings(),
				origin: recovered.origin,
				state: recovered.state,
				entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
			}).toStrictEqual({
				bindings: [binding],
				origin: {
					sessionId: operation.sessionId,
					consumerId: PUBLISHED_INHERITANCE_CONSUMER,
					anchorEntryId: admission,
				},
				state: "committed",
				entry: "Destination edits before navigation",
			});
		},
	);

	it("isolates persistent inherited commit failure from later sources and ordinary pending work", async () => {
		const beforeCommit = vi.fn<(operationId: string) => void>();
		const diagnosticRelease = Promise.withResolvers<void>();
		releases.push(() => {
			diagnosticRelease.resolve();
		});
		const { host, source, client } = await sourceFixture({
			composition: withAttachmentHooks({ beforeCommit }),
			onDiagnostic: () => diagnosticRelease.promise,
		});
		await client.attach(
			{ mode: "reference", ref: source.second.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const leaf = host.runtime.session.sessionManager.getLeafId();
		assert.ok(leaf !== null);
		const failure = new Error("First inherited attachment cannot commit");
		const fault = failFirstCommit(failure);
		beforeCommit.mockImplementation(fault.beforeCommit);
		host.controls.persistentAppendFailure = new Error("Keep independently committed references pending");
		await host.runtime.fork(leaf, { position: "at" });
		const inherited = host.active().connect(PUBLISHED_INHERITANCE_CONSUMER);
		const operations = await inherited.operations();
		const pending = operations.find((record) => record.status === "pending");
		assert.ok(pending !== undefined);
		const [root] = host.roots;
		assert.ok(root);
		const operation = {
			storageId: root.identity.storageId,
			sessionId: host.runtime.session.sessionManager.getSessionId(),
			consumerId: PUBLISHED_INHERITANCE_CONSUMER,
			operationId: pending.operationId,
		};
		const reserved = decodeReferenceAttachmentRecord(attachmentEvidence(root, operation), operation);
		const { binding: first } = reserved.result;
		await writeFile(join(first.draft.directory, "index.html"), "Dirty failed inheritance destination");
		const ordinary = host.active().connect("companion");
		const created = await ordinary.create(
			{ format: "html", title: "Independent", description: "Must not starve", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		delete host.controls.persistentAppendFailure;
		await vi.advanceTimersByTimeAsync(0);
		const firstDelay = observeRetryDelay();
		const delay = await firstDelay;
		const ordinaryOperation = await ordinary.operation(created.operationId);
		assertCreate(ordinaryOperation);
		expect({ delay, registry: ordinaryOperation.receipt.registry }).toStrictEqual({
			delay: 25,
			registry: { status: "recorded", recordId: created.registry.recordId, persistence: "session-managed" },
		});
		const bindings = await ordinary.bindings();
		const later = singleBinding(bindings.filter((binding) => binding.selectedVersion !== undefined));
		expect(later.selectedVersion).toStrictEqual(source.second.version.ref);
		await vi.advanceTimersByTimeAsync(25);
		const nextDelay = observeRetryDelay();
		await expect(nextDelay).resolves.toBe(50);
		expect({
			attempts: fault.attempts(),
			causes: host.diagnostics.filter((error) => causedBy(error, failure)).length,
		}).toStrictEqual({ attempts: 3, causes: 3 });
		diagnosticRelease.resolve();
		fault.release();
		const recovery = observePass(host);
		await vi.advanceTimersByTimeAsync(50);
		const remaining = await recovery;
		const recovered = await ordinary.bindings();
		expect({
			pending: remaining,
			bindings: recovered.toSorted((left, right) => left.id.localeCompare(right.id)),
			entry: await readFile(join(first.draft.directory, "index.html"), "utf8"),
		}).toStrictEqual({
			pending: false,
			bindings: [first, later, created.binding].toSorted((left, right) => left.id.localeCompare(right.id)),
			entry: "Dirty failed inheritance destination",
		});
	});

	const unrelated = new AuthoringAdmissionError("stale_runtime", { cause: new Error("Independent revocation") });

	it.each([
		{ cancellation: "runtime", acquire: (resume: () => Promise<KernelLock>) => resume(), reports: [] },
		{ cancellation: "unrelated", acquire: () => Promise.reject(unrelated), reports: [unrelated] },
	])(
		"diagnoses only independent failures during scheduled attachment shutdown ($cancellation)",
		async ({ acquire, reports }) => {
			const { host } = await pendingAdoption("reserved");
			const root = host.roots.at(-1);
			assert.ok(root);
			const diagnostics = [...host.diagnostics];
			const service = host.service();
			const attach = service.attach.bind(service);
			const native = root.locks.acquire.bind(root.locks);
			const closing = Promise.withResolvers<void>();
			vi.spyOn(service, "attach").mockImplementationOnce((...request) => {
				vi.spyOn(root.locks, "acquire").mockImplementationOnce((...args) => {
					closing.resolve(host.active().close());
					return acquire(() => native(...args));
				});
				return attach(...request);
			});
			await vi.advanceTimersByTimeAsync(0);
			await closing.promise;
			expect(host.diagnostics).toStrictEqual([...diagnostics, ...reports]);
		},
	);

	it("revokes a failing inherited pass on actual labelled tree navigation", async () => {
		const { host, leaf, diagnose } = await failingAdoption();
		const held = holdFailureRefresh(host, diagnose);
		const client = host.active().connect("companion");
		const reconcile = vi.spyOn(host.service(), "reconcilePending");
		await vi.advanceTimersByTimeAsync(0);
		await held.entered;
		await host.runtime.session.navigateTree(leaf);
		const nextDelay = observeRetryDelay();
		held.release();
		await expect(nextDelay).resolves.toBe(0);
		expect({ revoked: client.signal.aborted, reconciliations: reconcile.mock.calls.length }).toStrictEqual({
			revoked: true,
			reconciliations: 0,
		});
		reconcile.mockRestore();
		const current = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		await expect(current).resolves.toBe(false);
		await expect(host.active().connect("companion").bindings()).resolves.toStrictEqual([]);
	});

	it("drains a revoked inherited pass before releasing the outgoing native lease on session replacement", async () => {
		const { host, diagnose } = await failingAdoption();
		const root = [...host.roots].pop();
		assert.ok(root);
		const held = holdFailureRefresh(host, diagnose);
		const client = host.active().connect("companion");
		const reconcile = vi.spyOn(host.service(), "reconcilePending");
		await vi.advanceTimersByTimeAsync(0);
		await held.entered;
		const revoked = Promise.withResolvers<void>();
		client.signal.addEventListener(
			"abort",
			() => {
				revoked.resolve();
			},
			{ once: true },
		);
		const replacing = host.runtime.newSession();
		await revoked.promise;
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
		held.release();
		await expect(replacing).resolves.toStrictEqual({ cancelled: false });
		expect({
			reconciliations: reconcile.mock.calls.length,
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			bindings: await host.active().connect("companion").bindings(),
		}).toStrictEqual({ reconciliations: 0, lease: "free", bindings: [] });
	});

	it("does not reattach an adoption from an inactive sibling and restores it only on its actual branch", async () => {
		const { host, leaf, selected } = await sourceFixture();
		await host.runtime.fork(leaf, { position: "at" });
		const binding = await assertInherited(host, selected.binding);
		const manager = host.runtime.session.sessionManager;
		const adoptedLeaf = manager.getLeafId();
		assert.ok(adoptedLeaf !== null);
		const appends = host.appendCalls.length;
		await host.runtime.session.navigateTree(leaf);
		await expect(host.active().connect("companion").bindings()).resolves.toStrictEqual([]);
		const pass = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		await expect(pass).resolves.toBe(false);
		expect(host.appendCalls).toHaveLength(appends);
		await host.runtime.session.navigateTree(adoptedLeaf);
		await expect(host.active().connect("companion").bindings()).resolves.toStrictEqual([binding]);
		expect({ appends: host.appendCalls.length, errors: host.errors, diagnostics: host.diagnostics }).toStrictEqual({
			appends,
			errors: [],
			diagnostics: [],
		});
	});

	it("never permits a new session to mutate its foreign original binding", async () => {
		const { host, selected, leaf } = await sourceFixture();
		await host.runtime.fork(leaf, { position: "at" });
		await assertInherited(host, selected.binding);
		const client = host.active().connect("companion");
		await expect(
			client.checkout(
				{
					bindingId: selected.binding.id,
					expectedBindingGeneration: selected.binding.generation,
					ref: selected.binding.selectedVersion,
				},
				{ operationId: newOperationId() },
			),
		).rejects.toThrow(BindingCheckoutConflictError);
		expect(() => {
			client.dispose();
			return client.bindings();
		}).toThrow(AuthoringAdmissionError);
	});
});
