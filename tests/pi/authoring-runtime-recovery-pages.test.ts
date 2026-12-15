import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import pMap from "p-map";
import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationReceipt } from "../../src/api/types.ts";
import { DraftSourceChangedError } from "../../src/domain/draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import type { AuthoringClient } from "../../src/pi/authoring-runtime.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../../src/service/authoring-service.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { corruptCreateRecord, observeCreates } from "../storage/binding-create-fixtures.ts";
import { observePublications } from "../storage/publication-evidence.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";
import {
	publicationEvidenceCancellation,
	recoveryPageCloseBarrier,
} from "./authoring-runtime-recovery-cancellation-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];
const releases: (() => void)[] = [];

async function fixture(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const host = await authoringRuntimeFixture(options);
	fixtures.push(host);
	host.runtime.session.sessionManager.appendCustomEntry("Recovery anchor", {});
	return host;
}

function create(client: Readonly<AuthoringClient>) {
	return client.create(
		{ format: "html", title: "Recovery", description: "Paged", feedback: "consumer" },
		{ operationId: newOperationId() },
	);
}

function createMany(client: Readonly<AuthoringClient>, count: number) {
	return pMap(Array.from({ length: count }), () => create(client), { concurrency: 1 });
}

async function pendingCreates() {
	const host = await fixture();
	const [root] = host.roots;
	assert.ok(root);
	const interrupted = new Error("Interrupted after reservation");
	observeCreates(root, {
		afterReserve: () => {
			throw interrupted;
		},
	});
	const client = host.active().connect("recovery");
	const reserve = (target: Readonly<AuthoringClient>) => expect(create(target)).rejects.toBe(interrupted);
	await reserve(client);
	await reserve(client);
	const [first, second] = await client.operations();
	assert.ok(first?.status === "pending" && second?.status === "pending");
	return { host, root, client, reserve, first, second };
}

async function committedCreates() {
	const host = await fixture();
	const [root] = host.roots;
	assert.ok(root);
	const client = host.active().connect("recovery");
	await createMany(client, 2);
	const [first, second] = await client.operations();
	assert.ok(first?.status === "committed" && second?.status === "committed");
	return { host, root, client, first, second };
}

function sorted(bindings: readonly BindingSnapshot[]) {
	return bindings.toSorted((left, right) => left.id.localeCompare(right.id));
}

function pendingRegistry(operation: ReadonlyDeep<OperationReceipt>, reason: "unrecorded" | "stale-branch") {
	assert.ok(operation.status === "committed" && operation.kind === "create");
	return {
		...operation,
		receipt: {
			...operation.receipt,
			registry: { status: "pending", recordId: operation.receipt.registry.recordId, reason },
		},
	};
}

function inspectPage(
	client: Readonly<AuthoringClient>,
	action: "bindings" | "operations",
	signal: Readonly<AbortSignal>,
) {
	return action === "bindings" ? client.bindingsPage({}, { signal }) : client.operationsPage({}, { signal });
}

function changedSource() {
	let changed = false;
	return {
		...nodeDraftSourceIo,
		openRead: async (path: string) => {
			if (!changed) {
				changed = true;
				await writeFile(path, "Changed source with a different length");
			}
			return nodeDraftSourceIo.openRead(path);
		},
	};
}

function namespaceBarrier() {
	const namespace = recoveryPageCloseBarrier();
	releases.push(() => {
		namespace.release.resolve();
	});
	return namespace;
}

describe("released Pi bounded recovery pages", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		vi.useRealTimers();
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it("recovers only changes outside the checked branch projection", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const host = await fixture();
		const [root] = host.roots;
		assert.ok(root);
		const client = host.active().connect("recovery");
		const recorded = await create(client);
		host.controls.persistentAppendFailure = new Error("Keep the second binding unrecorded");
		const pending = await create(client);
		const recovered: BindingSnapshot[] = [];
		const publications = root.publications.bind(root);
		const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
			const queries = publications(scope);
			const changes = queries.bindingChanges.bind(queries);
			queries.bindingChanges = async (...args) => {
				const page = await changes(...args);
				recovered.push(...page.items.map(({ binding }) => binding));
				return page;
			};
			return queries;
		});
		try {
			const page = await client.bindingsPage();
			expect({ page, recovered }).toStrictEqual({
				page: { items: sorted([recorded.binding, pending.binding]) },
				recovered: [pending.binding],
			});
		} finally {
			spy.mockRestore();
		}
	});

	it("reads an empty operation history without scanning Pi references", async () => {
		const host = await fixture();
		const client = host.active().connect("recovery");
		const service = host.service();
		const read = service.operationsPage.bind(service);
		const spy = vi
			.spyOn(service, "operationsPage")
			.mockImplementation((context, input) =>
				read({ ...context, registrySnapshot: () => assert.fail("Unexpected Pi reference scan") }, input),
			);
		try {
			await expect(client.operationsPage()).resolves.toStrictEqual({ items: [] });
			await expect(client.operationsPage({ status: "committed" })).resolves.toStrictEqual({ items: [] });
		} finally {
			spy.mockRestore();
		}
	});

	it("pages detached active bindings and canonical operations without appending", async () => {
		const host = await fixture();
		const client = host.active().connect("recovery");
		const created = await createMany(client, 3);
		const appends = structuredClone(host.appendCalls);
		const bindings = sorted(created.map((receipt) => receipt.binding));
		const first = await client.bindingsPage({ limit: 2 });
		const operations = await client.operations();
		const page = await client.operationsPage({ limit: 2, status: "committed" });
		assert.ok(first.nextCursor !== undefined);
		assert.ok(page.nextCursor !== undefined);
		expect({ first, page }).toStrictEqual({
			first: { items: bindings.slice(0, 2), nextCursor: first.nextCursor },
			page: { items: operations.slice(0, 2), nextCursor: page.nextCursor },
		});
		expect({
			bindings: await client.bindingsPage({ limit: 2, cursor: first.nextCursor }),
			operations: await client.operationsPage({ limit: 2, status: "committed", cursor: page.nextCursor }),
			pending: await client.operationsPage({ status: "pending" }),
			failed: await client.operationsPage({ status: "failed" }),
		}).toStrictEqual({
			bindings: { items: bindings.slice(2) },
			operations: { items: operations.slice(2) },
			pending: { items: [] },
			failed: { items: [] },
		});
		const [firstBinding] = first.items;
		const [firstOperation] = page.items;
		assert.ok(firstBinding !== undefined);
		assert.ok(firstOperation !== undefined);
		Reflect.set(firstBinding, "generation", "mutated");
		Reflect.set(firstOperation.origin, "sessionId", "mutated");
		expect({
			bindings: await client.bindingsPage(),
			operations: await client.operationsPage(),
			appends: host.appendCalls,
		}).toStrictEqual({ bindings: { items: bindings }, operations: { items: operations }, appends });
	});

	it("rejects foreign query/client cursors and changed generations", async () => {
		const host = await fixture();
		const client = host.active().connect("recovery");
		await createMany(client, 2);
		const first = await client.bindingsPage({ limit: 1 });
		const operations = await client.operationsPage({ limit: 1 });
		assert.ok(first.nextCursor !== undefined);
		assert.ok(operations.nextCursor !== undefined);
		const inputs = [
			{ limit: 1, cursor: first.nextCursor },
			{ limit: 1, cursor: operations.nextCursor, status: "committed" },
			{ limit: 2, cursor: operations.nextCursor },
		];
		await pMap(
			inputs,
			async (input) => {
				await expect(Promise.try(() => client.operationsPage(input))).rejects.toBeInstanceOf(InputValidationError);
			},
			{ concurrency: 1 },
		);
		await expect(
			host.active().connect("recovery").bindingsPage({ limit: 1, cursor: first.nextCursor }),
		).rejects.toBeInstanceOf(InputValidationError);
		await create(client);
		await expect(client.bindingsPage({ limit: 1, cursor: first.nextCursor })).rejects.toBeInstanceOf(
			InputValidationError,
		);
		await expect(client.operationsPage({ limit: 1, cursor: operations.nextCursor })).rejects.toBeInstanceOf(
			InputValidationError,
		);
	});

	it.each([
		{ input: JSON.parse("null") as unknown },
		{ input: [] },
		{ input: { limit: 0 } },
		{ input: { limit: 101 } },
		{ input: { limit: 1.5 } },
		{ input: { limit: undefined } },
		{ input: { cursor: "x".repeat(257) } },
		{ input: { cursor: "" } },
		{ input: { status: "unknown" } },
		{ input: { extra: true } },
	])("checks closed page input: $input", async ({ input }) => {
		const host = await fixture();
		const client = host.active().connect("recovery");
		await expect(Promise.try(() => client.operationsPage(input))).rejects.toBeInstanceOf(InputValidationError);
	});

	it("defaults native pages to 50 and accepts the maximum page size", async () => {
		const host = await fixture();
		const client = host.active().connect("recovery");
		const created = await createMany(client, 51);
		const bindings = sorted(created.map((receipt) => receipt.binding));
		const operations = await client.operations();
		const bindingPage = await client.bindingsPage();
		const operationPage = await client.operationsPage();
		expect({ bindingPage, operationPage }).toStrictEqual({
			bindingPage: { items: bindings.slice(0, 50), nextCursor: bindingPage.nextCursor },
			operationPage: { items: operations.slice(0, 50), nextCursor: operationPage.nextCursor },
		});
		expect({
			bindings: await client.bindingsPage({ cursor: bindingPage.nextCursor }),
			operations: await client.operationsPage({ cursor: operationPage.nextCursor }),
			maxBindings: await client.bindingsPage({ limit: 100 }),
			maxOperations: await client.operationsPage({ limit: 100 }),
		}).toStrictEqual({
			bindings: { items: bindings.slice(50) },
			operations: { items: operations.slice(50) },
			maxBindings: { items: bindings },
			maxOperations: { items: operations },
		});
	});

	it("keeps the pending cursor valid across another consumer's reservation", async () => {
		const { host, client, reserve, first, second } = await pendingCreates();
		const page = await client.operationsPage({ status: "pending", limit: 1 });
		assert.ok(page.nextCursor !== undefined);
		const continuation = { status: "pending", limit: 1, cursor: page.nextCursor };
		await reserve(host.active().connect("other"));
		expect([page, await client.operationsPage(continuation)]).toStrictEqual([
			{ items: [first], nextCursor: page.nextCursor },
			{ items: [second] },
		]);
		await expect(host.active().connect("recovery").operationsPage(continuation)).rejects.toBeInstanceOf(
			InputValidationError,
		);
		await expect(client.operationsPage({ ...continuation, limit: 2 })).rejects.toBeInstanceOf(InputValidationError);
		await expect(client.operationsPage({ ...continuation, status: "failed" })).rejects.toBeInstanceOf(
			InputValidationError,
		);
		await reserve(client);
		await expect(client.operationsPage(continuation)).rejects.toBeInstanceOf(InputValidationError);
	});

	it.each([
		{ input: { status: "pending", limit: 1 }, setup: pendingCreates },
		{ input: { status: "committed", limit: 1 }, setup: committedCreates },
		{ input: { limit: 1 }, setup: committedCreates },
	])("checks only the requested receipts for $input", async ({ input, setup }) => {
		const { root, client, first, second } = await setup();
		corruptCreateRecord(root, {
			storageId: root.identity.storageId,
			sessionId: second.origin.sessionId,
			consumerId: second.origin.consumerId,
			operationId: second.operationId,
		});
		const bounded = await client.operationsPage(input);
		assert.ok(bounded.nextCursor !== undefined);
		expect(bounded).toStrictEqual({ items: [first], nextCursor: bounded.nextCursor });
		await expect(client.operationsPage({ ...input, cursor: bounded.nextCursor })).rejects.toBeInstanceOf(
			StorageRecordError,
		);
	});

	it.each([{ status: "committed", limit: 1 }, { limit: 1 }])(
		"rejects the cursor for %o when the consumer's registry changes",
		async (input) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const host = await fixture();
			const client = host.active().connect("recovery");
			host.controls.persistentAppendFailure = new Error("Defer registry recording");
			await createMany(client, 2);
			const [first, second] = await client.operations();
			assert.ok(first?.status === "committed");
			assert.ok(first.kind === "create");
			assert.ok(second);
			const page = await client.operationsPage(input);
			assert.ok(page.nextCursor !== undefined);
			const continuation = { ...input, cursor: page.nextCursor };
			host.runtime.session.sessionManager.appendCustomEntry("Unrelated entry", {});
			delete host.controls.persistentAppendFailure;
			await create(host.active().connect("other"));
			expect([page, await client.operationsPage(continuation)]).toStrictEqual([
				{ items: [first], nextCursor: page.nextCursor },
				{ items: [second] },
			]);
			const recorded = await client.reconcile(first.operationId);
			expect(recorded).toStrictEqual({
				...first,
				receipt: {
					...first.receipt,
					registry: { status: "recorded", recordId: first.receipt.registry.recordId, persistence: "session-managed" },
				},
			});
			await expect(client.operationsPage(continuation)).rejects.toBeInstanceOf(InputValidationError);
		},
	);

	it("finishes the captured page when chat grows during every anchor query", async () => {
		const { host, root, client, second } = await committedCreates();
		const page = await client.operationsPage({ limit: 1 });
		assert.ok(page.nextCursor !== undefined);
		const manager = host.runtime.session.sessionManager;
		for (let index = 0; index < 101; index++) {
			manager.appendCustomEntry("Unrelated entry", {});
		}
		const publications = root.publications.bind(root);
		let batches = 0;
		const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
			const queries = publications(scope);
			const anchors = queries.recoveryAnchors.bind(queries);
			queries.recoveryAnchors = async (...args) => {
				batches++;
				assert.ok(batches <= 2, "Anchor query restarted after unrelated chat");
				const matches = await anchors(...args);
				manager.appendCustomEntry("Chat during query", {});
				return matches;
			};
			return queries;
		});
		try {
			const result = await client.operationsPage({ limit: 1, cursor: page.nextCursor });
			expect({ result, batches }).toStrictEqual({ result: { items: [second] }, batches: 2 });
		} finally {
			spy.mockRestore();
		}
	});

	it.each([
		["bindingsPage", "receipts"],
		["bindingsPage", "projection"],
		["operationsPage", "receipts"],
		["operationsPage", "anchors"],
	] as const)("%s preserves a non-Error abort reason while querying %s", async (method, phase) => {
		const barrier = publicationEvidenceCancellation();
		releases.push(() => {
			barrier.release.resolve();
		});
		const host = await fixture({ composition: barrier.composition });
		const [root] = host.roots;
		assert.ok(root);
		const writer = host.active().connect("recovery");
		await createMany(writer, 2);
		const client = host.active().connect("recovery");
		for (let index = 0; index < 101; index++) {
			host.runtime.session.sessionManager.appendCustomEntry("Unrelated entry", {});
		}
		const caller = new AbortController();
		barrier.arm(root, phase);
		const pending = Promise.allSettled([client[method]({ limit: 1 }, { signal: caller.signal })]);
		await expect(Promise.race([barrier.entered.promise.then(() => "entered"), pending])).resolves.toBe("entered");
		caller.abort("cancel");
		barrier.release.resolve();
		const [outcome] = await pending;
		assert.ok(outcome.status === "rejected");
		expect(outcome.reason).toBeInstanceOf(AuthoringCallCancelledError);
		assert.ok(outcome.reason instanceof AuthoringCallCancelledError);
		expect(outcome.reason.cause.cause).toBe("cancel");
	});

	it.each(["receipts", "anchors"] as const)("checks the branch again after querying %s", async (phase) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const barrier = publicationEvidenceCancellation();
		releases.push(() => {
			barrier.release.resolve();
		});
		const host = await fixture({ composition: barrier.composition });
		const [root] = host.roots;
		assert.ok(root);
		const client = host.active().connect("recovery");
		host.controls.persistentAppendFailure = new Error("Defer registry recording");
		await createMany(client, 2);
		const [reference] = host.appendCalls;
		assert.ok(reference);
		const page = await client.operationsPage({ limit: 1 });
		assert.ok(page.nextCursor !== undefined);
		host.runtime.session.sessionManager.appendCustomEntry("Unrelated entry", {});
		barrier.arm(root, phase);
		const continuation = client.operationsPage({ limit: 1, cursor: page.nextCursor });
		await expect(Promise.race([barrier.entered.promise.then(() => "entered"), continuation])).resolves.toBe("entered");
		host.runtime.session.sessionManager.appendCustomEntry(...reference);
		barrier.release.resolve();
		await expect(continuation).rejects.toBeInstanceOf(InputValidationError);
	});

	it("reports an unrecorded operation as stale after leaving its origin branch", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const host = await fixture();
		const manager = host.runtime.session.sessionManager;
		const ancestor = manager.appendCustomEntry("Common ancestor", {});
		manager.appendCustomEntry("Operation origin", {});
		host.controls.persistentAppendFailure = new Error("Defer registry recording");
		const client = host.active().connect("recovery");
		const created = await create(client);
		const operation = await client.operation(created.operationId);
		expect(operation).toStrictEqual(pendingRegistry(operation, "unrecorded"));
		await host.runtime.session.navigateTree(ancestor, { summarize: false });
		await expect(Promise.try(() => client.operationsPage())).rejects.toBeInstanceOf(AuthoringAdmissionError);
		const active = host.active().connect("recovery");
		const stale = pendingRegistry(operation, "stale-branch");
		expect([
			await active.operation(created.operationId),
			await active.operationsPage({ status: "committed" }),
		]).toStrictEqual([stale, { items: [stale] }]);
	});

	it.each([{ status: "committed", limit: 1 }, { limit: 1 }])(
		"rejects the cursor for %o when the branch regains an unrecorded operation's anchor",
		async (input) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const host = await fixture();
			const manager = host.runtime.session.sessionManager;
			const ancestor = manager.appendCustomEntry("Common ancestor", {});
			const origin = manager.appendCustomEntry("Operation origin", {});
			host.controls.persistentAppendFailure = new Error("Defer registry recording");
			const client = host.active().connect("recovery");
			await createMany(client, 2);
			const [first, second] = await client.operations();
			assert.ok(first);
			assert.ok(second);
			await host.runtime.session.navigateTree(ancestor, { summarize: false });
			const active = host.active().connect("recovery");
			const stale = await active.operationsPage(input);
			assert.ok(stale.nextCursor !== undefined);
			expect(stale).toStrictEqual({ items: [pendingRegistry(first, "stale-branch")], nextCursor: stale.nextCursor });
			manager.branch(origin);
			await expect(active.operationsPage()).resolves.toStrictEqual({ items: [first, second] });
			await expect(active.operationsPage({ ...input, cursor: stale.nextCursor })).rejects.toBeInstanceOf(
				InputValidationError,
			);
		},
	);

	it("filters reserved work and committed pending registry receipts without recording", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const host = await fixture();
		const [root] = host.roots;
		assert.ok(root);
		const interrupted = new Error("Interrupted after reservation");
		observeCreates(root, {
			afterReserve: () => {
				throw interrupted;
			},
		});
		const client = host.active().connect("recovery");
		await expect(create(client)).rejects.toBe(interrupted);
		const pending = await client.operations();
		const [reserved] = pending;
		assert.ok(reserved?.status === "pending");
		expect({
			pending: await client.operationsPage({ status: "pending" }),
			committed: await client.operationsPage({ status: "committed" }),
		}).toStrictEqual({ pending: { items: pending }, committed: { items: [] } });
		host.controls.persistentAppendFailure = new Error("Keep registry reference pending");
		const receipt = await client.reconcile(reserved.operationId);
		const appends = structuredClone(host.appendCalls);
		expect({
			committed: await client.operationsPage({ status: "committed" }),
			pending: await client.operationsPage({ status: "pending" }),
			appends: host.appendCalls,
		}).toStrictEqual({
			committed: { items: [pendingRegistry(receipt, "unrecorded")] },
			pending: { items: [] },
			appends,
		});
	});

	it("filters canonical failed publications without appending", async () => {
		const host = await fixture({ create: { publication: { drafts: { sourceIo: changedSource() } } } });
		const client = host.active().connect("recovery");
		const created = await create(client);
		assert.ok(created.binding.draft !== undefined);
		await writeFile(join(created.binding.draft.directory, "index.html"), "Original");
		const operationId = newOperationId();
		await expect(
			client.publish(
				{
					bindingId: created.binding.id,
					expectedBindingGeneration: created.binding.generation,
					versionDescription: "Changed source",
					source: { kind: "draft", draftId: created.binding.draft.id },
				},
				{ operationId },
			),
		).rejects.toBeInstanceOf(DraftSourceChangedError);
		const failed = await client.operation(operationId);
		assert.ok(failed.status === "failed");
		const appends = structuredClone(host.appendCalls);
		expect({
			failed: await client.operationsPage({ status: "failed" }),
			pending: await client.operationsPage({ status: "pending" }),
			appends: host.appendCalls,
		}).toStrictEqual({ failed: { items: [failed] }, pending: { items: [] }, appends });
	});

	it("inspects a committed publication after losing the worker response without repeating the commit", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const host = await fixture();
		const client = host.active().connect("recovery");
		const created = await create(client);
		const createdOperations = await client.operations();
		const operationId = newOperationId();
		const [root] = host.roots;
		assert.ok(root);
		let commits = 0;
		observePublications(root, {
			afterCommit: () => {
				commits++;
				throw new Error("Lost commit acknowledgement");
			},
		});
		const receipt = await client.publish(
			{
				bindingId: created.binding.id,
				expectedBindingGeneration: created.binding.generation,
				versionDescription: "Published",
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "Committed" } }] },
			},
			{ operationId },
		);
		const key = {
			storageId: root.identity.storageId,
			sessionId: host.runtime.session.sessionManager.getSessionId(),
			consumerId: "recovery",
			operationId,
		};
		const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
		const record = await root.run((scope) => namespace.read(key, scope));
		assert.ok(record?.kind === "publish");
		expect(record.state).toBe("committed");
		expect(commits).toBe(1);
		const snapshot = () => ({ appends: structuredClone(host.appendCalls), commits });
		const before = snapshot();
		const page = await client.operationsPage({ status: "committed" });
		expect({
			...page,
			items: page.items.toSorted((left, right) => left.operationId.localeCompare(right.operationId)),
		}).toStrictEqual({
			items: [
				...createdOperations,
				{
					operationId,
					origin: record.origin,
					requestDigest: record.requestDigest,
					kind: "publish",
					status: "committed",
					receipt,
				},
			].toSorted((left, right) => left.operationId.localeCompare(right.operationId)),
		});
		await expect(client.operationsPage({ status: "pending" })).resolves.toStrictEqual({ items: [] });
		expect({ snapshot: snapshot(), record: await root.run((scope) => namespace.read(key, scope)) }).toStrictEqual({
			snapshot: before,
			record,
		});
	});

	it("drains an admitted native page before releasing the runtime lease", async () => {
		const namespace = namespaceBarrier();
		const host = await fixture({ store: { locks: namespace.locks }, composition: namespace.composition });
		const client = host.active().connect("recovery");
		await create(client);
		const [root] = host.roots;
		assert.ok(root !== undefined);
		namespace.arm();
		const pending = Promise.allSettled([client.operationsPage()]);
		await namespace.entered.promise;
		const closing = host.active().close();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
		namespace.release.resolve();
		await expect(pending).resolves.toStrictEqual([
			{ status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") },
		]);
		await closing;
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it.each(["bindings", "operations"] as const)(
		"preserves caller cancellation after native %s scan drainage",
		async (action) => {
			const namespace = namespaceBarrier();
			const host = await fixture({ store: { locks: namespace.locks }, composition: namespace.composition });
			const client = host.active().connect("recovery");
			await create(client);
			const caller = new AbortController();
			namespace.arm();
			const pending = Promise.allSettled([inspectPage(client, action, caller.signal)]);
			await namespace.entered.promise;
			const reason = new Error("Cancel only the draining page");
			caller.abort(reason);
			namespace.release.resolve();
			await expect(pending).resolves.toStrictEqual([
				{ status: "rejected", reason: new AuthoringCallCancelledError(reason) },
			]);
			expect({ revoked: client.signal.aborted, page: await client.operationsPage() }).toStrictEqual({
				revoked: false,
				page: { items: await client.operations() },
			});
		},
	);

	it("keeps canonical inspection in the originating consumer and session", async () => {
		const host = await fixture();
		const manager = host.runtime.session.sessionManager;
		const client = host.active().connect("recovery");
		const created = await create(client);
		const operations = await client.operations();
		await expect(host.active().connect("other").operationsPage()).resolves.toStrictEqual({ items: [] });
		manager.appendCustomEntry("Other branch", {});
		const [anchor] = manager.getBranch();
		assert.ok(anchor !== undefined);
		await host.runtime.session.navigateTree(anchor.id, { summarize: false });
		const active = host.active().connect("recovery");
		expect({
			bindings: await active.bindingsPage(),
			operations: await active.operationsPage(),
			session: created.binding.feedback.sessionId,
		}).toStrictEqual({
			bindings: { items: [] },
			operations: { items: operations.map((operation) => pendingRegistry(operation, "stale-branch")) },
			session: manager.getSessionId(),
		});
		await expect(Promise.try(() => client.bindingsPage())).rejects.toBeInstanceOf(AuthoringAdmissionError);
		await expect(host.runtime.newSession()).resolves.toStrictEqual({ cancelled: false });
		const nextSession = host.active().connect("recovery");
		expect({
			bindings: await nextSession.bindingsPage(),
			operations: await nextSession.operationsPage(),
		}).toStrictEqual({ bindings: { items: [] }, operations: { items: [] } });
	});
});
