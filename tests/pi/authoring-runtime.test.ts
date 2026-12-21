import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingReceipt, BindingSnapshot, CreateInput } from "../../src/api/types.ts";
import { BindingCreateConflictError, decodeBindingCreateRecord } from "../../src/domain/binding-create.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { PiActiveBranchBindingProjection } from "../../src/pi/active-branch-binding-projection.ts";
import { PiAuthoringRuntime } from "../../src/pi/authoring-runtime.ts";
import type { AuthoringClient, PiAuthoringComposition } from "../../src/pi/authoring-runtime.ts";
import { UNPUBLISHED_INHERITANCE_CONSUMER } from "../../src/pi/binding-inheritance.ts";
import { bindingMutationRecordId, BINDING_MUTATION_REFERENCE_TYPE } from "../../src/pi/binding-mutation-registry.ts";
import { AuthoringAdmissionError, AuthoringService } from "../../src/service/authoring-service.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import { Publications } from "../../src/storage/publications.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { observeCreates } from "../storage/binding-create-fixtures.ts";
import { CatalogueReceipt } from "../storage/catalogue-receipt-fixture.ts";
import { authoringRuntimeFixture, committedCreateDrain } from "./authoring-runtime-fixture.ts";

const request = { format: "html", title: "Title", description: "Description", feedback: "consumer" } as const;
type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;

function rootOf(value: ReadonlyDeep<Fixture>) {
	const root = value.roots.at(-1);
	assert.ok(root);
	return root;
}

function activeManager(value: ReadonlyDeep<Fixture>) {
	return value.runtime.session.sessionManager;
}

function referenceEntries(value: ReadonlyDeep<Fixture>) {
	return activeManager(value)
		.getBranch()
		.filter((entry) => entry.type === "custom")
		.filter((entry) => entry.customType === BINDING_MUTATION_REFERENCE_TYPE);
}

function orderedBindings(bindings: readonly BindingSnapshot[]) {
	return bindings.toSorted((left, right) => left.id.localeCompare(right.id));
}

function recorded(receipt: Readonly<BindingReceipt>) {
	return {
		...receipt,
		registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
	};
}

function canonical(host: ReadonlyDeep<Fixture>, receipt: Readonly<BindingReceipt>, consumerId = "companion") {
	const root = rootOf(host);
	const key = {
		storageId: root.identity.storageId,
		sessionId: activeManager(host).getSessionId(),
		consumerId,
		operationId: receipt.operationId,
	};
	const value = new CatalogueReceipt(root, key).read();
	return decodeBindingCreateRecord(value, key);
}

async function canonicalRuntimeCreate(value: ReadonlyDeep<Fixture>, runtime: Readonly<PiAuthoringRuntime>) {
	await runtime.rebuild();
	const client = runtime.connect("companion");
	const operationId = newOperationId();
	const receipt = await client.create(request, { operationId });
	const record = canonical(value, receipt);
	const entries = referenceEntries(value);
	const manager = activeManager(value);
	const branch = { sessionId: manager.getSessionId(), leafId: manager.getLeafId(), entries: manager.getBranch() };
	await runtime.rebuild();
	const expectedReceipt = {
		operationId,
		binding: record.result.binding,
		registry: {
			status: "recorded",
			recordId: bindingMutationRecordId("create", record.operation),
			persistence: "session-managed",
		},
	};
	const inspection = {
		operationId,
		origin: record.origin,
		requestDigest: record.requestDigest,
		status: "committed",
		kind: "create",
		receipt: expectedReceipt,
	};
	return {
		branch,
		actual: {
			state: record.state,
			receipt,
			referenceData: entries.map((entry) => entry.data),
			entries: referenceEntries(value),
			bindings: await client.bindings(),
			operation: await client.operation(operationId),
			operations: await client.operations(),
			errors: value.errors,
			diagnostics: value.diagnostics,
		},
		expected: {
			state: "committed",
			receipt: expectedReceipt,
			referenceData: [
				{ schemaVersion: 1, kind: "create", operation: record.operation, recordId: expectedReceipt.registry.recordId },
			],
			entries,
			bindings: [record.result.binding],
			operation: inspection,
			operations: [inspection],
			errors: [],
			diagnostics: [],
		},
	};
}

function observePass(value: ReadonlyDeep<Fixture>) {
	const complete = Promise.withResolvers<boolean>();
	const service = value.service();
	const reconcilePending = service.reconcilePending.bind(service);
	const spy = vi.spyOn(service, "reconcilePending");
	spy.mockImplementationOnce(async (context) => {
		const retry = await reconcilePending(context);
		complete.resolve(retry);
		return retry;
	});
	return complete.promise.finally(() => {
		spy.mockRestore();
	});
}

const releases: (() => void)[] = [];

function releaseBarrier() {
	const release = Promise.withResolvers<void>();
	releases.push(() => {
		release.resolve();
	});
	return release;
}

const fixtures: Fixture[] = [];
async function fixture(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const value = await authoringRuntimeFixture(options);
	fixtures.push(value);
	return value;
}

describe("live Pi CREATE authoring", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		await Promise.all(fixtures.splice(0).map((value) => value.close()));
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("retains isolated supplied collaborators through lifecycle rebuilds", async () => {
		vi.useFakeTimers();
		const failure = new Error("Only the supplied inventory fails");
		const createService = vi.fn<NonNullable<PiAuthoringComposition["createService"]>>((root, options) => {
			const service = new AuthoringService(root, options);
			vi.spyOn(service, "bindings").mockRejectedValue(failure);
			return service;
		});
		const projectionFailure = new Error("Only the supplied projection fails");
		const createProjector = vi.fn<NonNullable<PiAuthoringComposition["createProjector"]>>((root) => {
			const publications = new Publications(root, {
				eligible: () => false,
				validate: (): undefined => {},
				consume: () => {},
			});
			return new PiActiveBranchBindingProjection(root, new BindingOperationReads(root, publications));
		});
		const createOptions = {};
		const value = await fixture({ create: createOptions, composition: { createService, createProjector } });
		const independent = await fixture();
		const manager = activeManager(value);
		const anchor = manager.appendCustomEntry("Retained collaborator anchor", {});
		manager.appendCustomEntry("Retained collaborator tail", {});
		await value.active().rebuild();
		await value.bind();
		await value.runtime.session.navigateTree(anchor);
		await expect(value.active().connect("companion").bindings()).rejects.toBe(failure);
		vi.spyOn(value.projector(), "project").mockRejectedValueOnce(projectionFailure);
		await expect(value.active().rebuild()).rejects.toBe(projectionFailure);
		await value.active().rebuild();
		await expect(independent.active().connect("companion").bindings()).resolves.toStrictEqual([]);
		const root = rootOf(value);
		expect({
			serviceCalls: createService.mock.calls,
			projectorCalls: createProjector.mock.calls,
			serviceRootIsActiveRoot: createService.mock.calls[0]?.[0] === root,
			serviceOptionsIsCreateOptions: createService.mock.calls[0]?.[1] === createOptions,
			projectorRootIsActiveRoot: createProjector.mock.calls[0]?.[0] === root,
			errors: value.errors,
			independentErrors: independent.errors,
		}).toStrictEqual({
			serviceCalls: [[root, createOptions]],
			projectorCalls: [[root]],
			serviceRootIsActiveRoot: true,
			serviceOptionsIsCreateOptions: true,
			projectorRootIsActiveRoot: true,
			errors: [],
			independentErrors: [],
		});
	});

	it("constructs supplied collaborators only after the first rebuild obtains its root", async () => {
		const value = await fixture();
		const root = await StoreRoot.open(join(value.directory, "lazy-store"));
		const pendingRoot = Promise.withResolvers<StoreRoot>();
		const createService = vi.fn<NonNullable<PiAuthoringComposition["createService"]>>(
			(store, options) => new AuthoringService(store, options),
		);
		const runtime = new PiAuthoringRuntime(
			{ appendEntry: () => {}, events: value.pi().events, on: () => () => {}, sendMessage: () => {} },
			{ sessionManager: activeManager(value), isIdle: () => true, signal: undefined },
			pendingRoot.promise,
			"workspace",
			{},
			undefined,
			{ createService },
		);
		try {
			expect(createService.mock.calls).toStrictEqual([]);
			const rebuilding = runtime.rebuild();
			expect(createService.mock.calls).toStrictEqual([]);
			pendingRoot.resolve(root);
			await rebuilding;
			await runtime.rebuild();
			await expect(runtime.connect("companion").bindings()).resolves.toStrictEqual([]);
			expect(createService).toHaveBeenCalledExactlyOnceWith(root, {});
		} finally {
			pendingRoot.resolve(root);
			await runtime.close();
		}
	});

	it("resumes a throwing projector factory without recreating its retained service and reconciles CREATE", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const initialPass = observePass(value);
		await vi.advanceTimersByTimeAsync(0);
		await initialPass;
		const [root] = value.roots;
		assert.ok(root);
		const service = value.service();
		const projector = value.projector();
		const createService = vi.fn<NonNullable<PiAuthoringComposition["createService"]>>(() => service);
		const factoryFailure = new Error("Projector construction temporarily unavailable");
		const createProjector = vi.fn<NonNullable<PiAuthoringComposition["createProjector"]>>(() => projector);
		createProjector.mockImplementationOnce(() => {
			throw factoryFailure;
		});
		const diagnostics: Readonly<Error>[] = [];
		const createOptions = {};
		const runtime = new PiAuthoringRuntime(
			value.pi(),
			value.context(),
			Promise.resolve(root),
			"workspace",
			createOptions,
			(error) => {
				diagnostics.push(error);
			},
			{ createService, createProjector },
		);
		try {
			await expect(runtime.rebuild()).rejects.toBe(factoryFailure);
			await expect(runtime.rebuild()).resolves.toBeUndefined();
			const client = runtime.connect("companion");
			const create = vi.spyOn(service, "create");
			const appendFailure = new Error("Leave CREATE pending for the recovered scheduler");
			vi.spyOn(activeManager(value), "appendCustomEntry").mockImplementationOnce(() => {
				throw appendFailure;
			});
			const operationId = newOperationId();
			const pending = await client.create(request, { operationId });
			const record = canonical(value, pending);
			const recordId = bindingMutationRecordId("create", record.operation);
			const pass = observePass(value);
			runtime.requestReconciliation();
			await vi.advanceTimersByTimeAsync(0);
			const retry = await pass;
			const receipt = {
				operationId,
				binding: record.result.binding,
				registry: { status: "recorded", recordId, persistence: "session-managed" },
			};
			expect({
				createCalls: create.mock.calls,
				serviceCalls: createService.mock.calls,
				serviceRetained: createService.mock.results[0]?.value === service,
				serviceRootRetained: createService.mock.calls[0]?.[0] === root,
				createOptionsRetained: createService.mock.calls[0]?.[1] === createOptions,
				projectorCalls: createProjector.mock.calls,
				projectorRetained: createProjector.mock.results[1]?.value === projector,
				projectorRootsRetained: createProjector.mock.calls.map(([selectedRoot]) => selectedRoot === root),
			}).toStrictEqual({
				createCalls: [[expect.any(Object), request, { operationId }]],
				serviceCalls: [[root, createOptions]],
				serviceRetained: true,
				serviceRootRetained: true,
				createOptionsRetained: true,
				projectorCalls: [[root], [root]],
				projectorRetained: true,
				projectorRootsRetained: [true, true],
			});
			expect({
				pending,
				retry,
				bindings: await client.bindings(),
				operation: await client.operation(operationId),
				references: referenceEntries(value).map((entry) => entry.data),
				causes: diagnostics.map((error) => error.cause),
				errors: value.errors,
			}).toStrictEqual({
				pending: {
					operationId,
					binding: record.result.binding,
					registry: { status: "pending", recordId, reason: "append-failed" },
				},
				retry: false,
				bindings: [record.result.binding],
				operation: {
					operationId,
					origin: record.origin,
					requestDigest: record.requestDigest,
					status: "committed",
					kind: "create",
					receipt,
				},
				references: [{ schemaVersion: 1, kind: "create", operation: record.operation, recordId }],
				causes: [appendFailure],
				errors: [],
			});
			expect(diagnostics[0]?.cause).toBe(appendFailure);
		} finally {
			await Promise.all([runtime.close(), value.active().close()]);
		}
	});

	it("records and rebuilds canonical CREATE with production composition fully omitted", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const [root] = value.roots;
		assert.ok(root);
		const runtime = new PiAuthoringRuntime(value.pi(), value.context(), Promise.resolve(root), "workspace");
		try {
			const { actual, expected } = await canonicalRuntimeCreate(value, runtime);
			expect(actual).toStrictEqual(expected);
		} finally {
			await Promise.all([runtime.close(), value.active().close()]);
		}
	});

	it("records and rebuilds canonical CREATE with only a selected projector and the production default service", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const [root] = value.roots;
		assert.ok(root);
		const projector = value.projector();
		const project = vi.spyOn(projector, "project");
		const createProjector = vi.fn<NonNullable<PiAuthoringComposition["createProjector"]>>(() => projector);
		const runtime = new PiAuthoringRuntime(
			value.pi(),
			value.context(),
			Promise.resolve(root),
			"workspace",
			{},
			undefined,
			{ createProjector },
		);
		try {
			const { actual, expected, branch } = await canonicalRuntimeCreate(value, runtime);
			expect(actual).toStrictEqual(expected);
			expect(createProjector).toHaveBeenCalledExactlyOnceWith(root);
			expect({
				rootRetained: createProjector.mock.calls[0]?.[0] === root,
				projectorRetained: createProjector.mock.results[0]?.value === projector,
			}).toStrictEqual({ rootRetained: true, projectorRetained: true });
			expect(project).toHaveBeenCalledWith(branch, expect.any(Object));
		} finally {
			await Promise.all([runtime.close(), value.active().close()]);
		}
	});

	it("enters the shared service, returns canonical CREATE and real branch acknowledgement without forcing a flush", async () => {
		const value = await fixture({ persistent: true });
		const client = value.active().connect("companion");
		const create = vi.spyOn(value.service(), "create");
		const operationId = newOperationId();
		const receipt = await client.create(request, { operationId });
		const record = canonical(value, receipt);
		const entries = referenceEntries(value);
		const file = activeManager(value).getSessionFile();
		assert.ok(file !== undefined);
		await expect(access(file)).rejects.toMatchObject({ code: "ENOENT" });
		expect({ receipt, entries: entries.map((entry) => entry.data), bindings: await client.bindings() }).toStrictEqual({
			receipt: {
				operationId,
				binding: record.result.binding,
				registry: {
					status: "recorded",
					recordId: bindingMutationRecordId("create", record.operation),
					persistence: "session-managed",
				},
			},
			entries: [{ schemaVersion: 1, kind: "create", operation: record.operation, recordId: receipt.registry.recordId }],
			bindings: [record.result.binding],
		});
		expect(create).toHaveBeenCalledExactlyOnceWith(expect.any(Object), request, { operationId });
		await expect(client.create(request, { operationId })).resolves.toStrictEqual(receipt);
		const inspection = {
			operationId,
			origin: record.origin,
			requestDigest: record.requestDigest,
			status: "committed",
			kind: "create",
			receipt,
		};
		expect({
			operation: await client.operation(operationId),
			operations: await client.operations(),
			entries: referenceEntries(value),
			errors: value.errors,
		}).toStrictEqual({ operation: inspection, operations: [inspection], entries, errors: [] });
	});

	it.each(["reload", "resume"])(
		"preserves dirty drafts and canonical identities on %s and revokes the cached client",
		async (mode) => {
			const value = await fixture({ persistent: true });
			const client = value.active().connect("companion");
			const receipt = await client.create(request, { operationId: newOperationId() });
			assert.ok(receipt.binding.draft);
			const entry = join(receipt.binding.draft.directory, "index.html");
			await writeFile(entry, "<h1>Dirty</h1>");
			activeManager(value).appendMessage({ role: "user", content: "Flush", timestamp: 0 });
			await replaceSession(value, mode);
			expect(client.signal.aborted).toBe(true);
			expect(() => client.bindings()).toThrow(AuthoringAdmissionError);
			const resumed = value.active().connect("companion");
			expect({
				bindings: await resumed.bindings(),
				content: await readFile(entry, "utf8"),
				operation: await resumed.operation(receipt.operationId),
			}).toStrictEqual({
				bindings: [receipt.binding],
				content: "<h1>Dirty</h1>",
				operation: { ...clientInspection(value, receipt), receipt },
			});
			expect(value.errors).toStrictEqual([]);
		},
	);

	it.each(["tree", "new", "switch", "fork"])("retains clients after cancelled before_%s", async (mode) => {
		const value = await fixture({ persistent: true });
		const manager = activeManager(value);
		const anchor = manager.appendCustomEntry("anchor", {});
		manager.appendCustomEntry("tail", {});
		const client = value.active().connect("companion");
		value.controls.cancel = true;
		const cancelled = await navigate(value, mode, anchor);
		expect(cancelled.cancelled).toBe(true);
		expect(client.signal.aborted).toBe(false);
		const receipt = await client.create(request, { operationId: newOperationId() });
		await expect(client.bindings()).resolves.toStrictEqual([receipt.binding]);
		expect(receipt).toStrictEqual(recorded(receipt));
	});

	it("retries unfinished reconciliation on the new branch without reporting navigation as a failure", async () => {
		const value = await fixture();
		const manager = activeManager(value);
		const target = manager.appendCustomEntry("target", {});
		manager.appendCustomEntry("tail", {});
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const retried = Promise.withResolvers<void>();
		vi.spyOn(value.service(), "reconcilePending")
			.mockImplementationOnce(async (context) => {
				entered.resolve();
				await release.promise;
				context.requireAdmission?.();
				return false;
			})
			.mockImplementationOnce(() => {
				retried.resolve();
				return Promise.resolve(false);
			});
		value.active().requestReconciliation();
		await entered.promise;
		await value.runtime.session.navigateTree(target);
		release.resolve();
		await retried.promise;
		expect(value.diagnostics).toStrictEqual([]);
	});

	it("keeps new appends usable when a later extension cancels descendant navigation", async () => {
		const value = await fixture();
		const manager = activeManager(value);
		const origin = manager.appendCustomEntry("original", {});
		const descendant = manager.appendCustomEntry("descendant", {});
		manager.branch(origin);
		const client = value.active().connect("companion");
		value.pi().on("session_before_tree", () => ({ cancel: true }));
		await expect(value.runtime.session.navigateTree(descendant)).resolves.toStrictEqual({ cancelled: true });
		manager.appendLabelChange(descendant, "bookmark");
		manager.appendCustomEntry("new entry", {});
		const receipt = await client.create(request, { operationId: newOperationId() });
		await expect(client.bindings()).resolves.toStrictEqual([receipt.binding]);
	});

	it.each([
		{ kind: "user", options: { label: "edited" } },
		{ kind: "custom", options: {} },
	] as const)(
		"rejects old authority while Pi reopens a direct $kind message in its editor",
		async ({ kind, options }) => {
			const value = await fixture();
			const manager = activeManager(value);
			const origin = manager.appendCustomEntry("origin", {});
			const user = manager.appendMessage({ role: "user", content: "Edit me", timestamp: 1 });
			manager.branch(origin);
			const custom = manager.appendCustomMessageEntry("example", "Edit me", true);
			manager.branch(origin);
			const client = value.active().connect("companion");
			const entered = Promise.withResolvers<void>();
			const release = releaseBarrier();
			value.controls.tree = async () => {
				entered.resolve();
				await release.promise;
			};
			const navigation = value.runtime.session.navigateTree({ user, custom }[kind], options);
			await entered.promise;
			expect(() => client.create(request, { operationId: newOperationId() })).toThrow(AuthoringAdmissionError);
			release.resolve();
			await expect(navigation).resolves.toMatchObject({ cancelled: false, editorText: "Edit me" });
			manager.appendLabelChange({ user, custom }[kind], "bookmark");
			await expect(value.active().connect("companion").bindings()).resolves.toStrictEqual([]);
		},
	);

	it("allows a fresh client when another extension cancels reopening a message", async () => {
		const value = await fixture();
		const manager = activeManager(value);
		const origin = manager.appendCustomEntry("original", {});
		const message = manager.appendMessage({ role: "user", content: "Edit me", timestamp: 1 });
		manager.branch(origin);
		value.pi().on("session_before_tree", () => ({ cancel: true }));
		await expect(value.runtime.session.navigateTree(message)).resolves.toStrictEqual({ cancelled: true });
		const client = value.active().connect("companion");
		const receipt = await client.create(request, { operationId: newOperationId() });
		await expect(client.bindings()).resolves.toStrictEqual([receipt.binding]);
	});

	it.each(["cancelled", "pending"] as const)(
		"blocks the original client while a nested navigation is %s",
		async (nested) => {
			const value = await fixture();
			const manager = activeManager(value);
			const origin = manager.appendCustomEntry("original", {});
			const descendant = manager.appendCustomEntry("descendant", {});
			manager.branch(origin);
			const sibling = manager.appendCustomEntry("sibling", {});
			manager.branch(origin);
			const client = value.active().connect("companion");
			const entered = Promise.withResolvers<void>();
			const second = Promise.withResolvers<void>();
			const release = releaseBarrier();
			value.controls.tree = async () => {
				entered.resolve();
				await release.promise;
			};
			const { session } = value.runtime;
			const navigation = session.navigateTree(descendant);
			await entered.promise;
			value.controls.tree = async () => {
				second.resolve();
				await release.promise;
			};
			value.pi().on("session_before_tree", () => ({ cancel: nested === "cancelled" }));
			const next = session.navigateTree(sibling);
			await { cancelled: next, pending: second.promise }[nested];
			expect(() => client.create(request, { operationId: newOperationId() })).toThrow(AuthoringAdmissionError);
			release.resolve();
			const [, result] = await Promise.all([navigation, next]);
			expect(result.cancelled).toBe(nested === "cancelled");
			expect(client.signal.aborted).toBe(true);
		},
	);

	it("keeps the nested client through a cancelled navigation and the return of the outer handler", async () => {
		const value = await fixture();
		const manager = activeManager(value);
		const origin = manager.appendCustomEntry("original", {});
		const first = manager.appendCustomEntry("first", {});
		const second = manager.appendCustomEntry("second", {});
		manager.branch(origin);
		const { session } = value.runtime;
		const client = Promise.withResolvers<AuthoringClient>();
		value.controls.tree = async () => {
			delete value.controls.tree;
			await session.navigateTree(second);
			client.resolve(value.active().connect("companion"));
			value.pi().on("session_before_tree", () => ({ cancel: true }));
			await session.navigateTree(origin);
		};
		await session.navigateTree(first);
		const connected = await client.promise;
		await expect(connected.bindings()).resolves.toStrictEqual([]);
	});

	it("admits fresh clients when a tree handler starts an agent turn", async () => {
		const value = await fixture();
		const manager = activeManager(value);
		const origin = manager.appendCustomEntry("origin", {});
		const target = manager.appendCustomEntry("target", {});
		manager.branch(origin);
		const { session } = value.runtime;
		const entered = Promise.withResolvers<void>();
		const releaseTree = releaseBarrier();
		value.controls.tree = async () => {
			entered.resolve();
			await releaseTree.promise;
		};
		const navigating = session.navigateTree(target);
		await entered.promise;
		const running = Promise.withResolvers<void>();
		const releaseAgent = releaseBarrier();
		value.controls.beforeAgent = async () => {
			running.resolve();
			await releaseAgent.promise;
		};
		const run = Promise.allSettled([session.prompt("Offline authoring admission")]);
		await running.promise;
		releaseTree.resolve();
		await navigating;
		const stopped = session.abort();
		releaseAgent.resolve();
		await Promise.all([run, stopped]);
		await expect(value.active().connect("companion").bindings()).resolves.toStrictEqual([]);
	});

	it.each(["descendant", "ancestor", "editor"] as const)(
		"keeps a pending %s navigation when an earlier tree event arrives",
		async (direction) => {
			const value = await fixture();
			const manager = activeManager(value);
			const ancestor = manager.appendCustomEntry("ancestor", {});
			const origin = manager.appendCustomEntry("origin", {});
			const message = () => manager.appendMessage({ role: "user", content: "Edit me", timestamp: 1 });
			const reopen = message();
			manager.branch(origin);
			const child = manager.appendCustomEntry("first", {});
			const descendant = manager.appendCustomEntry("second", {});
			manager.branch(child);
			const editor = message();
			const first = { ancestor: reopen, descendant: child, editor: child }[direction];
			manager.branch(origin);
			const { session } = value.runtime;
			const entered = Promise.withResolvers<void>();
			const finishFirst = releaseBarrier();
			value.controls.tree = async () => {
				entered.resolve();
				await finishFirst.promise;
			};
			const navigation = session.navigateTree(first);
			await entered.promise;

			const prepared = Promise.withResolvers<void>();
			const proceed = releaseBarrier();
			value.pi().on("session_before_tree", async () => {
				value.pi().appendEntry("note", {});
				prepared.resolve();
				await proceed.promise;
			});
			const moved = Promise.withResolvers<void>();
			const finishSecond = releaseBarrier();
			value.controls.tree = async () => {
				moved.resolve();
				await finishSecond.promise;
			};
			const next = session.navigateTree({ ancestor, descendant, editor }[direction]);
			await prepared.promise;
			finishFirst.resolve();
			await navigation;

			const client = value.active().connect("companion");
			proceed.resolve();
			await moved.promise;
			expect(() => client.create(request, { operationId: newOperationId() })).toThrow(AuthoringAdmissionError);
			finishSecond.resolve();
			await next;
			expect(client.signal.aborted).toBe(true);
			await expect(value.active().connect("companion").bindings()).resolves.toStrictEqual([]);
		},
	);

	it.each(["sibling", "descendant"] as const)(
		"rejects old authority while an earlier extension delays the tree event for a %s",
		async (direction) => {
			const value = await fixture();
			const manager = activeManager(value);
			const common = manager.appendCustomEntry("common", {});
			const other = manager.appendCustomEntry("other", {});
			manager.branch(common);
			const original = manager.appendCustomEntry("original", {});
			const descendant = manager.appendCustomEntry("descendant", {});
			manager.branch(original);
			const target = { sibling: other, descendant }[direction];
			const client = value.active().connect("companion");
			const entered = Promise.withResolvers<void>();
			const release = releaseBarrier();
			value.controls.tree = async () => {
				entered.resolve();
				await release.promise;
			};
			const navigation = value.runtime.session.navigateTree(target);
			await entered.promise;
			expect(manager.getLeafId()).toBe(target);
			expect(() => client.create(request, { operationId: newOperationId() })).toThrow(AuthoringAdmissionError);
			release.resolve();
			await navigation;
			expect(client.signal.aborted).toBe(true);
			await expect(value.active().connect("companion").bindings()).resolves.toStrictEqual([]);
		},
	);

	it("does not install an earlier delayed projection after a newer actual tree rebuild", async () => {
		const value = await fixture();
		const manager = activeManager(value);
		const common = manager.appendCustomEntry("common", {});
		const client = value.active().connect("companion");
		const receipt = await client.create(request, { operationId: newOperationId() });
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const projector = value.projector();
		const project = projector.project.bind(projector);
		const spy = vi.spyOn(projector, "project");
		spy.mockImplementationOnce(async (branch, scope) => {
			const result = await project(branch, scope);
			entered.resolve();
			await release.promise;
			return result;
		});
		const earlier = value.active().rebuild();
		await entered.promise;
		await value.runtime.session.navigateTree(common);
		release.resolve();
		await earlier;
		const current = value.active().connect("companion");
		await expect(current.bindings()).resolves.toStrictEqual([]);
		expect(client.signal.aborted).toBe(true);
		await expect(current.operation(receipt.operationId)).resolves.toStrictEqual({
			...clientInspection(value, receipt),
			receipt: {
				...receipt,
				registry: { status: "pending", recordId: receipt.registry.recordId, reason: "unrecorded" },
			},
		});
		await expect(current.reconcile(receipt.operationId)).rejects.toBeInstanceOf(AuthoringAdmissionError);
	});

	it.each(["success", "cancel", "abandon", "reload"])(
		"retries canonical pending CREATE after %s navigation with no agent turn",
		async (mode) => {
			const navigationStart: { begin?: () => void } = {};
			const value = await fixture();
			const creationStore = value.roots.at(-1);
			assert.ok(creationStore);
			observeCreates(creationStore, {
				afterCommit: () => {
					navigationStart.begin?.();
				},
			});
			const manager = activeManager(value);
			const common = manager.appendCustomEntry("common", {});
			const target = manager.appendCustomEntry("target", {});
			manager.branch(common);
			const anchor = pendingAnchor(value, mode, common);
			const client = value.active().connect("companion");
			const entered = Promise.withResolvers<void>();
			const release = releaseBarrier();
			value.controls.cancel = ["cancel", "reload"].includes(mode);
			value.controls.beforeTree = async () => {
				entered.resolve();
				await release.promise;
			};
			let navigation: Promise<unknown> = Promise.resolve();
			navigationStart.begin = () => {
				navigation = value.runtime.session.navigateTree(target);
			};
			vi.useFakeTimers();
			const receipt = await client.create(request, { operationId: newOperationId() });
			await entered.promise;
			expect(receipt.registry).toStrictEqual({
				status: "pending",
				recordId: receipt.registry.recordId,
				reason: "transition",
			});
			const record = canonical(value, receipt);
			expect({ state: record.state, origin: record.origin, binding: record.result.binding }).toStrictEqual({
				state: "committed",
				origin: { sessionId: manager.getSessionId(), consumerId: "companion", anchorEntryId: anchor },
				binding: receipt.binding,
			});
			await vi.advanceTimersByTimeAsync(0);
			release.resolve();
			await navigation;
			await reloadPending(value, mode);
			const pass = observePass(value);
			await vi.advanceTimersByTimeAsync(25);
			await pass;
			const current = value.active().connect("companion");
			const inspection = await current.operation(receipt.operationId);
			expect(inspection).toStrictEqual({
				operationId: receipt.operationId,
				origin: record.origin,
				requestDigest: record.requestDigest,
				status: "committed",
				kind: "create",
				receipt: pendingReceipt(receipt, mode),
			});
			expect({
				bindings: await current.bindings(),
				references: referenceEntries(value).length,
				errors: value.errors,
			}).toStrictEqual(pendingState(receipt, mode));
		},
	);

	it("checks the actual session again at commit before a lifecycle handler can revoke the client", async () => {
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const value = await fixture();
		const creationStore = value.roots.at(-1);
		assert.ok(creationStore);
		observeCreates(creationStore, {
			beforeCommit: () => {
				entered.resolve();
				return release.promise;
			},
		});
		const client = value.active().connect("companion");
		const call = client.create(request, { operationId: newOperationId() });
		const settled = Promise.allSettled([call]);
		await entered.promise;
		activeManager(value).newSession();
		expect(client.signal.aborted).toBe(false);
		release.resolve();
		const [stopped] = await settled;
		assert.ok(stopped?.status === "rejected");
		const failure: unknown = stopped.reason;
		expect(failure).toBeInstanceOf(BindingCreateConflictError);
		expect(() => client.bindings()).toThrow(AuthoringAdmissionError);
		expect(referenceEntries(value)).toStrictEqual([]);
	});

	it("retains a committed receipt but stops automatic retry after the original real agent signal aborts", async () => {
		vi.useFakeTimers();
		const committed = Promise.withResolvers<void>();
		const drain = releaseBarrier();
		const value = await fixture({
			store: { locks: committedCreateDrain(committed.resolve, drain.promise) },
		});
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		value.controls.beforeAgent = async () => {
			entered.resolve();
			await release.promise;
		};
		const client = value.active().connect("companion");
		const run = Promise.allSettled([value.runtime.session.prompt("Offline authoring admission")]);
		await entered.promise;
		const pending = client.create(request, { operationId: newOperationId() });
		await committed.promise;
		const admitted = value.context().signal;
		assert.ok(admitted);
		const stopping = value.runtime.session.abort();
		expect(admitted.aborted).toBe(true);
		release.resolve();
		await stopping;
		await run;
		drain.resolve();
		const receipt = await pending;
		const record = canonical(value, receipt);
		expect(receipt).toStrictEqual({
			operationId: receipt.operationId,
			binding: record.result.binding,
			registry: { status: "pending", recordId: receipt.registry.recordId, reason: "stale-branch" },
		});
		const pass = observePass(value);
		await vi.advanceTimersByTimeAsync(0);
		await expect(pass).resolves.toBe(false);
		expect({
			timers: vi.getTimerCount(),
			revoked: client.signal.aborted,
			bindings: await client.bindings(),
			entries: referenceEntries(value),
		}).toStrictEqual({ timers: 0, revoked: false, bindings: [receipt.binding], entries: [] });
	});

	it("keeps cancellation specific to each pending CREATE across a compatible rebuild", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const client = value.active().connect("companion");
		const caller = new AbortController();
		value.controls.persistentAppendFailure = new Error("Registry unavailable");
		const cancelled = await client.create(request, { operationId: newOperationId(), signal: caller.signal });
		const active = await client.create(request, { operationId: newOperationId() });
		caller.abort();
		delete value.controls.persistentAppendFailure;
		await value.active().rebuild();

		const pass = observePass(value);
		await vi.advanceTimersByTimeAsync(0);
		await expect(pass).resolves.toBe(false);
		await expect(client.operation(cancelled.operationId)).resolves.toStrictEqual({
			...clientInspection(value, cancelled),
			receipt: {
				...cancelled,
				registry: { status: "pending", recordId: cancelled.registry.recordId, reason: "unrecorded" },
			},
		});
		await expect(client.operation(active.operationId)).resolves.toStrictEqual({
			...clientInspection(value, active),
			receipt: recorded(active),
		});
	});

	it("skips the scan until a sibling appears and excludes its operations", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const manager = activeManager(value);
		const anchor = manager.appendCustomEntry("anchor", {});
		const client = value.active().connect("companion");
		value.controls.persistentAppendFailure = new Error("Append unavailable");
		const first = await client.create(request, { operationId: newOperationId() });
		const second = await client.create(request, { operationId: newOperationId() });
		const third = await client.create(request, { operationId: newOperationId() });
		const entries = vi.spyOn(manager, "getEntries");
		const read = async () => {
			entries.mockClear();
			const bindings = await client.bindings();
			return { bindings: orderedBindings(bindings), scans: entries.mock.calls.length };
		};
		await expect(read()).resolves.toStrictEqual({
			bindings: orderedBindings([first.binding, second.binding, third.binding]),
			scans: 0,
		});

		const [reference] = value.appendCalls;
		assert.ok(reference);
		manager.appendCustomEntry(...reference);
		manager.branch(anchor);
		await expect(read()).resolves.toStrictEqual({
			bindings: orderedBindings([second.binding, third.binding]),
			scans: 2,
		});
	});

	it("records every canonical pending CREATE on reload without another agent turn", async () => {
		const value = await fixture();
		const client = value.active().connect("companion");
		vi.useFakeTimers();
		const append = vi.spyOn(activeManager(value), "appendCustomEntry");
		append.mockImplementationOnce(() => {
			throw new Error("First append unavailable");
		});
		append.mockImplementationOnce(() => {
			throw new Error("Second append unavailable");
		});
		const first = await client.create(request, { operationId: newOperationId() });
		const second = await client.create(request, { operationId: newOperationId() });
		expect([first.registry, second.registry]).toStrictEqual([
			{ status: "pending", recordId: first.registry.recordId, reason: "append-failed" },
			{ status: "pending", recordId: second.registry.recordId, reason: "append-failed" },
		]);
		await value.runtime.session.reload();
		const pass = observePass(value);
		await vi.advanceTimersByTimeAsync(0);
		await pass;
		const current = value.active().connect("companion");
		const operations = await current.operations();
		expect(new Map(operations.map((operation) => [operation.operationId, operation]))).toStrictEqual(
			new Map([
				[first.operationId, { ...clientInspection(value, first), receipt: recorded(first) }],
				[second.operationId, { ...clientInspection(value, second), receipt: recorded(second) }],
			]),
		);
		expect({
			entries: referenceEntries(value).length,
			operations: operations.length,
			errors: value.errors,
		}).toStrictEqual({ entries: 2, operations: 2, errors: [] });
	});

	it("revokes synchronously and drains entered native CREATE before releasing the runtime lease", async () => {
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const value = await fixture();
		const creationStore = value.roots.at(-1);
		assert.ok(creationStore);
		observeCreates(creationStore, {
			beforeCommit: () => {
				entered.resolve();
				return release.promise;
			},
		});
		const client = value.active().connect("companion");
		const root = rootOf(value);
		const call = client.create(request, { operationId: newOperationId() });
		const settled = Promise.allSettled([call]);
		await entered.promise;
		const revoked = Promise.withResolvers<void>();
		client.signal.addEventListener(
			"abort",
			() => {
				revoked.resolve();
			},
			{ once: true },
		);
		const closing = value.runtime.dispose();
		await revoked.promise;
		expect(client.signal.aborted).toBe(true);
		expect(() => client.create(request, { operationId: newOperationId() })).toThrow(AuthoringAdmissionError);
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
		release.resolve();
		const [stopped] = await settled;
		assert.ok(stopped?.status === "rejected");
		const failure: unknown = stopped.reason;
		expect(failure).toStrictEqual(new AuthoringAdmissionError("stale_runtime"));
		await closing;
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("returns the committed receipt while real SDK shutdown drains the native operation fence", async () => {
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const value = await fixture({
			store: {
				locks: committedCreateDrain(() => {
					entered.resolve();
				}, release.promise),
			},
		});
		const client = value.active().connect("companion");
		const root = rootOf(value);
		const operationId = newOperationId();
		const call = client.create(request, { operationId });
		const settled = Promise.allSettled([call]);
		await entered.promise;
		const revoked = Promise.withResolvers<void>();
		client.signal.addEventListener(
			"abort",
			() => {
				revoked.resolve();
			},
			{ once: true },
		);
		const closing = value.runtime.dispose();
		await revoked.promise;
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
		release.resolve();
		const result = await settled;
		await closing;
		const [finished] = result;
		assert.ok(finished?.status === "fulfilled");
		const record = canonical(value, finished.value);
		expect({
			receipt: finished.value,
			revoked: client.signal.aborted,
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({
			receipt: {
				operationId,
				binding: record.result.binding,
				registry: {
					status: "pending",
					recordId: bindingMutationRecordId("create", record.operation),
					reason: "stale-branch",
				},
			},
			revoked: true,
			lease: "free",
		});
	});

	it("recovers an interrupted reservation through the same canonical CREATE path", async () => {
		const value = await fixture();
		const interrupted = new Error("Interrupted after reservation");
		const creationStore = value.roots.at(-1);
		assert.ok(creationStore);
		observeCreates(creationStore, {
			afterReserve: () => {
				throw interrupted;
			},
		});
		const client = value.active().connect("companion");
		const origin = admissionOrigin(value);
		const operationId = newOperationId();
		await expect(client.create(request, { operationId })).rejects.toBe(interrupted);
		const [pending] = await client.operations();
		assert.ok(pending?.status === "pending");
		expect(pending).toStrictEqual({
			operationId,
			origin,
			requestDigest: pending.requestDigest,
			status: "pending",
			kind: "create",
			phase: "recovering",
		});
		const committed = await client.reconcile(operationId);
		assert.ok(committed.status === "committed");
		assert.ok(committed.kind === "create");
		const record = canonical(value, committed.receipt);
		expect(committed).toStrictEqual({
			operationId,
			origin: record.origin,
			requestDigest: record.requestDigest,
			status: "committed",
			kind: "create",
			receipt: recorded(committed.receipt),
		});
		await expect(client.bindings()).resolves.toStrictEqual([record.result.binding]);
	});

	it("keeps ordinary appends and compaction within the same client identity", async () => {
		const value = await fixture();
		const client = value.active().connect("companion");
		const receipt = await client.create(request, { operationId: newOperationId() });
		const manager = activeManager(value);
		const kept = manager.appendCustomEntry("ordinary", {});
		manager.appendCompaction("Summary", kept, 100);
		expect({ bindings: await client.bindings(), revoked: client.signal.aborted }).toStrictEqual({
			bindings: [receipt.binding],
			revoked: false,
		});
		const next = await client.create(request, { operationId: newOperationId() });
		await expect(client.bindings()).resolves.toStrictEqual([receipt.binding, next.binding]);
	});

	it("adopts a labelled foreign draft into independent authority without changing the source", async () => {
		const value = await fixture({ persistent: true });
		const manager = activeManager(value);
		const target = manager.appendCustomEntry("target", {});
		const label = manager.appendLabelChange(target, "Authoring");
		const client = value.active().connect("companion");
		const receipt = await client.create(request, { operationId: newOperationId() });
		const record = canonical(value, receipt);
		assert.ok(receipt.binding.draft);
		const entryFile = join(receipt.binding.draft.directory, "index.html");
		await writeFile(entryFile, "Original dirty draft");
		const selected = manager.getLeafId();
		assert.ok(selected !== null);
		manager.appendMessage({ role: "user", content: "Flush", timestamp: 0 });
		await value.runtime.fork(selected, { position: "at" });
		const forked = value.active().connect("companion");
		const [adoption] = await value.active().connect(UNPUBLISHED_INHERITANCE_CONSUMER).operations();
		assert.ok(adoption?.status === "committed");
		assert.ok(adoption.kind === "attach");
		const inherited = adoption.receipt.binding;
		assert.ok(inherited.draft);
		expect({
			bindings: await forked.bindings(),
			sameBinding: inherited.id === receipt.binding.id,
			sameArtefact: inherited.artefactId === receipt.binding.artefactId,
			copiedContent: await readFile(join(inherited.draft.directory, "index.html"), "utf8"),
			feedback: inherited.feedback,
			operations: await forked.operations(),
			oldRevoked: client.signal.aborted,
			missingLabel: activeManager(value)
				.getBranch()
				.some((entry) => entry.id === label),
			reference: referenceEntries(value).map((entry) => entry.data),
		}).toStrictEqual({
			bindings: [inherited],
			sameBinding: false,
			sameArtefact: false,
			copiedContent: "Original dirty draft",
			feedback: { kind: "pi", sessionId: activeManager(value).getSessionId(), bindingId: inherited.id },
			operations: [],
			oldRevoked: true,
			missingLabel: false,
			reference: [
				{ schemaVersion: 1, kind: "create", operation: record.operation, recordId: receipt.registry.recordId },
				{
					schemaVersion: 1,
					kind: "attach",
					operation: {
						storageId: record.operation.storageId,
						sessionId: adoption.origin.sessionId,
						consumerId: UNPUBLISHED_INHERITANCE_CONSUMER,
						operationId: adoption.operationId,
					},
					recordId: adoption.receipt.registry.recordId,
				},
			],
		});
		const independent = await forked.create(request, { operationId: newOperationId() });
		expect(independent.binding.feedback).toStrictEqual({
			kind: "consumer",
			sessionId: activeManager(value).getSessionId(),
			bindingId: independent.binding.id,
			consumerId: "companion",
		});
		expect({
			sameBinding: independent.binding.id === receipt.binding.id,
			sameArtefact: independent.binding.artefactId === receipt.binding.artefactId,
			oldContent: await readFile(entryFile, "utf8"),
		}).toStrictEqual({ sameBinding: false, sameArtefact: false, oldContent: "Original dirty draft" });
	});

	it("revokes clients and closes the outgoing lease on an actual new-session replacement", async () => {
		const value = await fixture();
		const previous = value.active();
		const old = previous.connect("companion");
		const receipt = await old.create(request, { operationId: newOperationId() });
		const root = rootOf(value);
		await expect(value.runtime.newSession()).resolves.toStrictEqual({ cancelled: false });
		const current = value.active().connect("companion");
		expect({
			oldRevoked: old.signal.aborted,
			bindings: await current.bindings(),
			operations: await current.operations(),
			oldLease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({ oldRevoked: true, bindings: [], operations: [], oldLease: "free" });
		expect(() => old.reconcile(receipt.operationId)).toThrow(AuthoringAdmissionError);
		expect(() => previous.connect("companion")).toThrow(AuthoringAdmissionError);
	});

	it("owns untrusted CREATE semantics before asynchronous projection", async () => {
		const value = await fixture();
		const client = value.active().connect("companion");
		const input: CreateInput = { ...request };
		const result = client.create(input, { operationId: newOperationId() });
		Object.assign(input, { title: "Changed" });
		const receipt = await result;
		const record = canonical(value, receipt);
		expect(record.result.initialArtefact.title).toBe("Title");
		expect(() => client.create({ ...request, extra: true }, { operationId: newOperationId() })).toThrow(
			InputValidationError,
		);
	});
});

function admissionOrigin(value: ReadonlyDeep<Fixture>) {
	const manager = activeManager(value);
	const anchor = manager.getLeafId();
	return {
		sessionId: manager.getSessionId(),
		consumerId: "companion",
		...(anchor === null ? {} : { anchorEntryId: anchor }),
	};
}

async function reloadPending(value: ReadonlyDeep<Fixture>, mode: string): Promise<void> {
	if (mode === "reload") {
		await value.runtime.session.reload();
	}
}

function pendingAnchor(value: ReadonlyDeep<Fixture>, mode: string, common: string): string {
	return mode === "abandon" ? activeManager(value).appendCustomEntry("original", {}) : common;
}

function pendingReceipt(receipt: Readonly<BindingReceipt>, mode: string) {
	return mode === "abandon"
		? { ...receipt, registry: { status: "pending", recordId: receipt.registry.recordId, reason: "stale-branch" } }
		: recorded(receipt);
}

function pendingState(receipt: Readonly<BindingReceipt>, mode: string) {
	return { bindings: mode === "abandon" ? [] : [receipt.binding], references: mode === "abandon" ? 0 : 1, errors: [] };
}

async function replaceSession(value: ReadonlyDeep<Fixture>, mode: string): Promise<void> {
	if (mode === "reload") {
		await value.runtime.session.reload();
		return;
	}
	const file = activeManager(value).getSessionFile();
	assert.ok(file !== undefined);
	await value.runtime.switchSession(file);
}

function navigate(
	value: ReadonlyDeep<Fixture>,
	mode: string,
	anchor: string,
): Promise<{ readonly cancelled: boolean }> {
	if (mode === "tree") {
		return value.runtime.session.navigateTree(anchor);
	}
	if (mode === "new") {
		return value.runtime.newSession();
	}
	if (mode === "fork") {
		return value.runtime.fork(anchor, { position: "at" });
	}
	return value.runtime.switchSession("/not-opened-after-cancellation.jsonl");
}

function clientInspection(value: ReadonlyDeep<Fixture>, receipt: Readonly<BindingReceipt>) {
	const record = canonical(value, receipt);
	return {
		operationId: receipt.operationId,
		origin: record.origin,
		requestDigest: record.requestDigest,
		status: "committed",
		kind: "create",
	};
}
