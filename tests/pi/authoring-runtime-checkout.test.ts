import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingReceipt, BindingSnapshot, OperationReceipt } from "../../src/api/types.ts";
import { BindingCheckoutConflictError, decodeBindingCheckoutRecord } from "../../src/domain/binding-checkout.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import type { AuthoringClient } from "../../src/pi/authoring-runtime.ts";
import { bindingMutationRecordId } from "../../src/pi/binding-mutation-registry.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../../src/service/authoring-service.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { LockCancelledError } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { observeCheckouts } from "../storage/binding-checkout-fixtures.ts";
import { blockedDraftClose } from "../storage/binding-create-fixtures.ts";
import { CatalogueReceipt } from "../storage/catalogue-receipt-fixture.ts";
import { attachmentSource } from "../storage/reference-attachment-fixtures.ts";
import { authoringRuntimeFixture, committedCreateDrain } from "./authoring-runtime-fixture.ts";
import { afterBindingQuery } from "./authoring-runtime-recovery-cancellation-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];
const releases: (() => void)[] = [];
function barrier() {
	const deferred = Promise.withResolvers<void>();
	releases.push(() => {
		deferred.resolve();
	});
	return deferred;
}
function onAppend(action: () => void): Parameters<AgentSession["subscribe"]>[0] {
	return (event) => {
		if (event.type === "entry_appended") {
			action();
		}
	};
}
function observePass(host: ReadonlyDeep<Fixture>) {
	const completed = Promise.withResolvers<boolean>();
	const service = host.service();
	const reconcile = service.reconcilePending.bind(service);
	const spy = vi.spyOn(service, "reconcilePending");
	spy.mockImplementationOnce(async (context) => {
		spy.mockRestore();
		const retry = await reconcile(context);
		completed.resolve(retry);
		return retry;
	});
	return completed.promise;
}
async function fixture(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const host = await authoringRuntimeFixture(options);
	fixtures.push(host);
	const [root] = host.roots;
	assert.ok(root);
	const seed = await StoreRoot.open(root.path);
	const source = await seedSource(seed);
	host.runtime.session.sessionManager.appendCustomEntry("Source anchor", {});
	const client = host.active().connect("checkout-consumer");
	const attached = await client.attach(
		{ mode: "reference", ref: source.first.version.ref, feedback: "consumer" },
		{ operationId: newOperationId() },
	);
	const request = {
		bindingId: attached.binding.id,
		expectedBindingGeneration: attached.binding.generation,
		ref: source.second.version.ref,
	};
	return { host, root, source, client, attached, request };
}

async function reserveCheckout() {
	const { host, root, client, request } = await fixture();
	const interrupted = new Error("Checkout reservation interrupted");
	const restore = observeCheckouts(root, {
		afterReserve: () => {
			throw interrupted;
		},
	});
	const operationId = newOperationId();
	await expect(client.checkout(request, { operationId })).rejects.toBe(interrupted);
	restore();
	return { host, root, client, operationId };
}

async function navigatePending(host: ReadonlyDeep<Fixture>, mode: string) {
	const manager = host.runtime.session.sessionManager;
	const source = manager.getBranch().find((entry) => entry.type === "custom" && entry.customType === "Source anchor");
	const original = manager.getLeafId();
	assert.ok(source !== undefined && original !== null);
	if (mode === "cancelled") {
		await host.runtime.session.navigateTree(source.id);
		return;
	}
	await host.runtime.session.navigateTree(source.id);
	await host.runtime.session.navigateTree(original);
}
async function seedSource(root: StoreRoot) {
	try {
		return await attachmentSource(root);
	} finally {
		await root.close();
	}
}
async function recoverCheckout(
	mode: string,
	client: ReadonlyDeep<AuthoringClient>,
	request: unknown,
	operationId: ReturnType<typeof newOperationId>,
): Promise<BindingReceipt> {
	if (mode === "replay") {
		return client.checkout(request, { operationId });
	}
	const operation = await client.reconcile(operationId);
	assert.ok(operation.status === "committed" && operation.kind === "checkout");
	return operation.receipt;
}
function assertCheckout(
	operation: OperationReceipt,
): asserts operation is Extract<OperationReceipt, { status: "committed"; kind: "checkout" }> {
	assert.ok(operation.status === "committed" && operation.kind === "checkout");
}
async function assertPredecessorOutcome(
	branch: "active" | "inactive",
	pending: Promise<BindingReceipt>,
	client: ReadonlyDeep<AuthoringClient>,
	competitor: ReadonlyDeep<BindingSnapshot>,
) {
	const outcomes = {
		active: async () => {
			await expect(pending).rejects.toBeInstanceOf(BindingCheckoutConflictError);
			await expect(client.bindings()).resolves.toStrictEqual([competitor]);
		},
		inactive: async () => {
			const receipt = await pending;
			await expect(client.bindings()).resolves.toStrictEqual([receipt.binding]);
			expect(receipt.registry).toStrictEqual({
				status: "recorded",
				recordId: receipt.registry.recordId,
				persistence: "session-managed",
			});
		},
	};
	await outcomes[branch]();
}
async function completedCheckout(pending: Promise<BindingReceipt>, complete: () => void) {
	const receipt = await pending;
	complete();
	return receipt;
}

describe("native Pi authoring CHECKOUT", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		vi.useRealTimers();
		vi.restoreAllMocks();
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it("records the exact successor and preserves a dirty draft on replay", async () => {
		const { host, root, client, attached, request } = await fixture();
		const operationId = newOperationId();
		const receipt = await client.checkout(request, { operationId });
		assert.ok(receipt.binding.draft);
		const manager = host.runtime.session.sessionManager;
		const key = {
			storageId: root.identity.storageId,
			sessionId: manager.getSessionId(),
			consumerId: "checkout-consumer",
			operationId,
		};
		const projection = await root.run((scope) =>
			host
				.projector()
				.project(
					{ sessionId: manager.getSessionId(), leafId: manager.getLeafId(), entries: manager.getBranch() },
					scope,
				),
		);
		const binding = {
			...attached.binding,
			generation: receipt.binding.generation,
			selectedVersion: request.ref,
			draft: {
				id: receipt.binding.draft.id,
				directory: join(root.paths.drafts, receipt.binding.draft.id, "files"),
				entryFile: "index.html",
				sourceVersion: request.ref,
			},
		};
		expect({
			receipt,
			content: await readFile(join(receipt.binding.draft.directory, "index.html"), "utf8"),
			projected: projection.bindings.map((fact) => fact.binding),
		}).toStrictEqual({
			receipt: {
				operationId,
				binding,
				registry: {
					status: "recorded",
					recordId: bindingMutationRecordId("checkout", key),
					persistence: "session-managed",
				},
			},
			content: "<h1>New head</h1>",
			projected: [binding],
		});
		expect([
			receipt.binding.generation === attached.binding.generation,
			receipt.binding.draft.id === attached.binding.draft?.id,
		]).toStrictEqual([false, false]);
		await writeFile(join(receipt.binding.draft.directory, "index.html"), "dirty checkout");
		await expect(client.checkout(request, { operationId })).resolves.toStrictEqual(receipt);
		expect({
			bindings: await client.bindings(),
			content: await readFile(join(receipt.binding.draft.directory, "index.html"), "utf8"),
			appends: host.appendCalls.length,
		}).toStrictEqual({ bindings: [receipt.binding], content: "dirty checkout", appends: 2 });
	});

	it.each(["replay", "reconcile"] as const)(
		"fences a committed generation before drainage and readmits only explicit %s",
		async (mode) => {
			const entered = Promise.withResolvers<void>();
			const release = barrier();
			const native = new KernelLocks();
			const blocked = committedCreateDrain(
				() => {
					entered.resolve();
				},
				release.promise,
				native,
			);
			let locks: KernelLockProvider = native;
			const { host, client, request } = await fixture({
				store: {
					locks: {
						probe: (path) => native.probe(path),
						acquire: (path, options) => locks.acquire(path, options),
					},
				},
			});
			vi.useFakeTimers();
			locks = blocked;
			const controller = new AbortController();
			const operationId = newOperationId();
			let completed = false;
			const pending = completedCheckout(client.checkout(request, { operationId, signal: controller.signal }), () => {
				completed = true;
			});
			await entered.promise;
			expect({ completed, appends: host.appendCalls.length }).toStrictEqual({ completed: false, appends: 1 });
			const [selected] = await client.bindings();
			const attempts = Promise.allSettled([
				client.checkout(request, { operationId: newOperationId() }),
				client.checkout(
					{ ...request, expectedBindingGeneration: selected?.generation },
					{ operationId: newOperationId() },
				),
			]);
			await expect(attempts).resolves.toStrictEqual([
				{ status: "rejected", reason: new BindingCheckoutConflictError("binding") },
				{ status: "rejected", reason: new BindingCheckoutConflictError("binding") },
			]);
			controller.abort();
			release.resolve();
			const receipt = await pending;
			const pass = observePass(host);
			host.active().requestReconciliation();
			await vi.advanceTimersByTimeAsync(0);
			await pass;
			const automatic = await client.operation(operationId);
			assertCheckout(automatic);
			expect({
				completion: receipt.registry,
				automatic: automatic.receipt.registry,
				appends: host.appendCalls.length,
			}).toStrictEqual({
				completion: { status: "pending", recordId: receipt.registry.recordId, reason: "stale-branch" },
				automatic: { status: "pending", recordId: receipt.registry.recordId, reason: "unrecorded" },
				appends: 1,
			});
			const recovered = await recoverCheckout(mode, client, request, operationId);
			const inspection = await client.operation(operationId);
			const recorded = {
				...receipt,
				registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
			};
			expect({ recovered, inspection, appends: host.appendCalls.length }).toStrictEqual({
				recovered: recorded,
				inspection: { ...automatic, receipt: recorded },
				appends: 2,
			});
		},
	);

	it.each(["reconcile", "bindingsPage"] as const)(
		"%s preserves an independent error with an unreadable prototype when the caller aborts",
		async (method) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const { root, client, operationId } = await reserveCheckout();
			const caller = new AbortController();
			const independent = new Error("Independent operation failed");
			Object.setPrototypeOf(
				independent,
				new Proxy(
					{},
					{
						getPrototypeOf: () => {
							throw new Error("External prototype cannot be inspected");
						},
					},
				),
			);
			afterBindingQuery(root, () => {
				caller.abort("cancel");
				throw independent;
			});
			const options = { signal: caller.signal };
			const requests = {
				reconcile: () => client.reconcile(operationId, options),
				bindingsPage: () => client.bindingsPage({}, options),
			};
			const [result] = await Promise.allSettled([requests[method]()]);
			assert.ok(result.status === "rejected");
			expect(Object.is(result.reason, independent)).toBe(true);
		},
	);

	it.each(["create", "attach"] as const)(
		"%s preserves the caller's primitive abort reason during projection",
		async (method) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const { host, client, source } = await fixture();
			const caller = new AbortController();
			const projector = host.projector();
			const project = projector.project.bind(projector);
			vi.spyOn(projector, "project").mockImplementationOnce((...args) => {
				caller.abort("cancel");
				return project(...args);
			});
			const options = { operationId: newOperationId(), signal: caller.signal };
			const requests = {
				create: () =>
					client.create({ format: "html", title: "New", description: "Description", feedback: "consumer" }, options),
				attach: () =>
					client.attach({ mode: "reference", ref: source.second.version.ref, feedback: "consumer" }, options),
			};
			const [result] = await Promise.allSettled([requests[method]()]);
			assert.ok(result.status === "rejected");
			expect(result.reason).toBeInstanceOf(AuthoringCallCancelledError);
			assert.ok(result.reason instanceof AuthoringCallCancelledError);
			expect(result.reason.cause.cause).toBe("cancel");
		},
	);

	it("preserves an independent lock failure when the caller aborts with the same reason", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { root, client, operationId } = await reserveCheckout();
		const caller = new AbortController();
		const independent = new LockCancelledError("Independent operation", AbortSignal.abort("cancel"));
		afterBindingQuery(root, () => {
			caller.abort("cancel");
			throw independent;
		});
		await expect(client.reconcile(operationId, { signal: caller.signal })).rejects.toBe(independent);
	});

	it("preserves caller cancellation during binding recovery for a reserved checkout", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { root, client, operationId } = await reserveCheckout();
		const caller = new AbortController();
		afterBindingQuery(root, () => {
			caller.abort("cancel");
		});
		const [result] = await Promise.allSettled([client.reconcile(operationId, { signal: caller.signal })]);
		assert.ok(result.status === "rejected");
		expect(result.reason).toBeInstanceOf(AuthoringCallCancelledError);
		assert.ok(result.reason instanceof AuthoringCallCancelledError);
		expect(result.reason.cause.cause).toBe("cancel");
	});

	it("inspects and explicitly recovers the original reserved checkout without appending on inspection", async () => {
		const { host, root, client, operationId } = await reserveCheckout();
		const key = {
			storageId: root.identity.storageId,
			sessionId: host.runtime.session.sessionManager.getSessionId(),
			consumerId: "checkout-consumer",
			operationId,
		};
		const raw = new CatalogueReceipt(root, key).read();
		const reserved = decodeBindingCheckoutRecord(raw, key);
		const inspection = await client.operation(operationId);
		expect({ inspection, appends: host.appendCalls.length }).toStrictEqual({
			inspection: {
				operationId,
				origin: reserved.origin,
				requestDigest: reserved.requestDigest,
				kind: "checkout",
				status: "pending",
				phase: "recovering",
			},
			appends: 1,
		});
		const recovered = await client.reconcile(operationId);
		assertCheckout(recovered);
		expect(recovered).toStrictEqual({
			operationId,
			origin: reserved.origin,
			requestDigest: reserved.requestDigest,
			kind: "checkout",
			status: "committed",
			receipt: {
				operationId,
				binding: reserved.result.binding,
				registry: { status: "recorded", recordId: recovered.receipt.registry.recordId, persistence: "session-managed" },
			},
		});
	});

	it("rejects actual navigation before a delayed tree event can refresh authority", async () => {
		const entered = Promise.withResolvers<void>();
		const release = barrier();
		const blocked = blockedDraftClose(() => {
			entered.resolve();
		}, release.promise);
		let io = blockedDraftClose(() => {}, Promise.resolve());
		const { host, client, request } = await fixture({
			create: {
				drafts: {
					destinationIo: {
						createDirectory: blocked.createDirectory,
						openExclusive: (path) => io.openExclusive(path),
					},
				},
			},
		});
		const manager = host.runtime.session.sessionManager;
		const original = manager.getLeafId();
		assert.ok(original !== null);
		const other = manager.appendCustomEntry("other", {});
		manager.branch(original);
		manager.appendCustomEntry("checkout branch", {});
		io = blocked;
		const pending = client.checkout(request, { operationId: newOperationId() });
		await entered.promise;
		const treeEntered = Promise.withResolvers<void>();
		const treeRelease = barrier();
		host.controls.tree = async () => {
			treeEntered.resolve();
			await treeRelease.promise;
		};
		const navigation = host.runtime.session.navigateTree(other);
		await treeEntered.promise;
		release.resolve();
		await expect(pending).rejects.toStrictEqual(new BindingCheckoutConflictError("binding"));
		expect(() => client.checkout(request, { operationId: newOperationId() })).toThrow(AuthoringAdmissionError);
		treeRelease.resolve();
		await navigation;
		expect(client.signal.aborted).toBe(true);
	});

	it.each(["active", "inactive"] as const)(
		"uses the original %s predecessor branch independently of current generation authority",
		async (branch) => {
			const entered = Promise.withResolvers<void>();
			const release = barrier();
			const blocked = blockedDraftClose(() => {
				entered.resolve();
			}, release.promise);
			let io = blockedDraftClose(() => {}, Promise.resolve());
			const { host, root, client, attached, request } = await fixture({
				create: {
					drafts: {
						destinationIo: {
							createDirectory: blocked.createDirectory,
							openExclusive: (path) => io.openExclusive(path),
						},
					},
				},
			});
			const manager = host.runtime.session.sessionManager;
			const common = manager.getLeafId();
			assert.ok(common !== null);
			const inactive = manager.appendCustomEntry("inactive competitor", {});
			manager.branch(common);
			const active = manager.appendCustomEntry("current checkout", {});
			io = blocked;
			const operationId = newOperationId();
			const pending = client.checkout(request, { operationId });
			await entered.promise;
			const competitor = await root.run((scope) =>
				new BindingCheckouts(root, {
					eligible: () => false,
					validate: () => attached.binding,
					consume: () => {},
				}).checkout(
					{
						operationId: newOperationId(),
						workspaceId: "workspace",
						origin: {
							sessionId: manager.getSessionId(),
							consumerId: "competitor",
							bindingId: attached.binding.id,
							bindingGeneration: attached.binding.generation,
							anchorEntryId: { active, inactive }[branch],
						},
						request,
					},
					scope,
				),
			);
			release.resolve();
			await assertPredecessorOutcome(branch, pending, client, competitor.result.binding);
		},
	);

	it("does not resurrect an observed old generation on replay or inspection", async () => {
		const { host, client, request, source } = await fixture();
		const operationId = newOperationId();
		const first = await client.checkout(request, { operationId });
		const second = await client.checkout(
			{ ...request, expectedBindingGeneration: first.binding.generation, ref: source.first.version.ref },
			{ operationId: newOperationId() },
		);
		await expect(client.checkout(request, { operationId })).resolves.toStrictEqual(first);
		const inspected = await client.operation(operationId);
		assertCheckout(inspected);
		expect({
			receipt: inspected.receipt,
			bindings: await client.bindings(),
			appends: host.appendCalls.length,
		}).toStrictEqual({ receipt: first, bindings: [second.binding], appends: 3 });
	});

	it.each(["replay", "reconcile"] as const)(
		"keeps pending authority read-only until explicit %s records its ancestry",
		async (mode) => {
			const { host, client, request, source } = await fixture();
			vi.useFakeTimers();
			host.controls.appendFailure = new Error("Keep first checkout canonical but unrecorded");
			const first = await client.checkout(request, { operationId: newOperationId() });
			const successorRequest = {
				...request,
				expectedBindingGeneration: first.binding.generation,
				ref: source.first.version.ref,
			};
			await expect(client.checkout(request, { operationId: newOperationId() })).rejects.toStrictEqual(
				new BindingCheckoutConflictError("binding"),
			);
			await expect(client.checkout(successorRequest, { operationId: newOperationId() })).rejects.toStrictEqual(
				new BindingCheckoutConflictError("binding"),
			);
			const inspected = await client.operation(first.operationId);
			assertCheckout(inspected);
			expect({
				registry: inspected.receipt.registry,
				bindings: await client.bindings(),
				appends: host.appendCalls.length,
			}).toStrictEqual({
				registry: { status: "pending", recordId: first.registry.recordId, reason: "unrecorded" },
				bindings: [first.binding],
				appends: 2,
			});
			const recovered = await recoverCheckout(mode, client, request, first.operationId);
			const second = await client.checkout(successorRequest, { operationId: newOperationId() });
			expect({
				recovered,
				registry: second.registry,
				bindings: await client.bindings(),
				appends: host.appendCalls.length,
			}).toStrictEqual({
				recovered: {
					...first,
					registry: { status: "recorded", recordId: first.registry.recordId, persistence: "session-managed" },
				},
				registry: { status: "recorded", recordId: second.registry.recordId, persistence: "session-managed" },
				bindings: [second.binding],
				appends: 4,
			});
		},
	);

	it("recovers already-canonical successor links in ancestry order without admitting another pending mutation", async () => {
		const { host, root, client, request, source } = await fixture();
		vi.useFakeTimers();
		host.controls.appendFailure = new Error("Keep the first canonical link unrecorded");
		const first = await client.checkout(request, { operationId: newOperationId() });
		const manager = host.runtime.session.sessionManager;
		const second = await root.run((scope) =>
			new BindingCheckouts(root, {
				eligible: () => false,
				validate: () => first.binding,
				consume: () => {},
			}).checkout(
				{
					operationId: newOperationId(),
					origin: {
						sessionId: manager.getSessionId(),
						consumerId: "checkout-consumer",
						bindingId: first.binding.id,
						bindingGeneration: first.binding.generation,
						anchorEntryId: manager.getLeafId(),
					},
					workspaceId: "workspace",
					request: { ...request, expectedBindingGeneration: first.binding.generation, ref: source.first.version.ref },
				},
				scope,
			),
		);
		await expect(client.bindings()).resolves.toStrictEqual([second.result.binding]);
		await expect(
			client.checkout(
				{ ...request, expectedBindingGeneration: second.result.binding.generation },
				{ operationId: newOperationId() },
			),
		).rejects.toStrictEqual(new BindingCheckoutConflictError("binding"));
		const premature = await client.reconcile(second.operation.operationId);
		assertCheckout(premature);
		expect({ registry: premature.receipt.registry, appends: host.appendCalls.length }).toStrictEqual({
			registry: { status: "pending", recordId: premature.receipt.registry.recordId, reason: "stale-branch" },
			appends: 2,
		});
		await client.reconcile(first.operationId);
		await client.reconcile(second.operation.operationId);
		const third = await client.checkout(
			{ ...request, expectedBindingGeneration: second.result.binding.generation },
			{ operationId: newOperationId() },
		);
		expect({
			registry: third.registry,
			bindings: await client.bindings(),
			appends: host.appendCalls.length,
		}).toStrictEqual({
			registry: { status: "recorded", recordId: third.registry.recordId, persistence: "session-managed" },
			bindings: [third.binding],
			appends: 5,
		});
	});

	it("reconstructs unrecorded checkout authority on reload without appending during inspection", async () => {
		const { host, client, request } = await fixture({ persistent: true });
		vi.useFakeTimers();
		host.controls.appendFailure = new Error("Keep canonical successor pending");
		const receipt = await client.checkout(request, { operationId: newOperationId() });
		await host.runtime.session.reload();
		const current = host.active().connect("checkout-consumer");
		const inspected = await current.operation(receipt.operationId);
		assertCheckout(inspected);
		expect({ registry: inspected.receipt.registry, appends: host.appendCalls.length }).toStrictEqual({
			registry: { status: "pending", recordId: receipt.registry.recordId, reason: "unrecorded" },
			appends: 2,
		});
		await expect(current.bindings()).resolves.toStrictEqual([receipt.binding]);
		const attempts = Promise.allSettled([
			current.checkout(request, { operationId: newOperationId() }),
			current.checkout(
				{ ...request, expectedBindingGeneration: receipt.binding.generation },
				{ operationId: newOperationId() },
			),
		]);
		await expect(attempts).resolves.toStrictEqual([
			{ status: "rejected", reason: new BindingCheckoutConflictError("binding") },
			{ status: "rejected", reason: new BindingCheckoutConflictError("binding") },
		]);
	});

	it("returns a committed receipt only after shutdown has drained its native handles", async () => {
		const entered = Promise.withResolvers<void>();
		const release = barrier();
		const native = new KernelLocks();
		const blocked = committedCreateDrain(
			() => {
				entered.resolve();
			},
			release.promise,
			native,
		);
		let locks: KernelLockProvider = native;
		const { host, root, client, request } = await fixture({
			store: {
				locks: {
					probe: (path) => native.probe(path),
					acquire: (path, options) => locks.acquire(path, options),
				},
			},
		});
		locks = blocked;
		const pending = client.checkout(request, { operationId: newOperationId() });
		await entered.promise;
		const revoked = Promise.withResolvers<void>();
		client.signal.addEventListener(
			"abort",
			() => {
				revoked.resolve();
			},
			{ once: true },
		);
		const closing = host.runtime.dispose();
		await revoked.promise;
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
		expect(host.appendCalls).toHaveLength(1);
		release.resolve();
		const receipt = await pending;
		await closing;
		expect({
			revoked: client.signal.aborted,
			registry: receipt.registry,
			selected: receipt.binding.selectedVersion,
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({
			revoked: true,
			registry: { status: "pending", recordId: receipt.registry.recordId, reason: "stale-branch" },
			selected: request.ref,
			lease: "free",
		});
	});

	it.each(["cancelled", "return"] as const)(
		"reconciles pending checkout after %s navigation without an agent turn",
		async (mode) => {
			const { host, client, request } = await fixture();
			vi.useFakeTimers();
			host.controls.appendFailure = new Error("Wait for controlled navigation eligibility");
			const receipt = await client.checkout(request, { operationId: newOperationId() });
			host.controls.cancel = mode === "cancelled";
			await navigatePending(host, mode);
			const pass = observePass(host);
			await vi.advanceTimersByTimeAsync(0);
			await pass;
			const current = host.active().connect("checkout-consumer");
			const inspected = await current.operation(receipt.operationId);
			assertCheckout(inspected);
			expect({
				registry: inspected.receipt.registry,
				bindings: await current.bindings(),
				appends: host.appendCalls.length,
			}).toStrictEqual({
				registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
				bindings: [receipt.binding],
				appends: 3,
			});
		},
	);

	it("keeps an inactive receipt inspectable without rerouting it or blocking a sibling checkout", async () => {
		const { host, client, attached, request } = await fixture();
		const manager = host.runtime.session.sessionManager;
		const predecessorLeaf = manager.getLeafId();
		assert.ok(predecessorLeaf !== null);
		const receipt = await client.checkout(request, { operationId: newOperationId() });
		await host.runtime.session.navigateTree(predecessorLeaf);
		const current = host.active().connect("checkout-consumer");
		const inspected = await current.operation(receipt.operationId);
		assertCheckout(inspected);
		expect({
			binding: inspected.receipt.binding,
			registry: inspected.receipt.registry,
			bindings: await current.bindings(),
		}).toStrictEqual({
			binding: receipt.binding,
			registry: { status: "pending", recordId: receipt.registry.recordId, reason: "unrecorded" },
			bindings: [attached.binding],
		});
		await expect(current.reconcile(receipt.operationId)).rejects.toBeInstanceOf(AuthoringAdmissionError);
		const sibling = await current.checkout(request, { operationId: newOperationId() });
		expect(sibling.registry).toStrictEqual({
			status: "recorded",
			recordId: sibling.registry.recordId,
			persistence: "session-managed",
		});
	});

	it("checks an abandoned checkout only once when another binding advances during recovery", async () => {
		vi.useFakeTimers();
		const { host, client, attached, request, source } = await fixture();
		const other = await client.attach(
			{ mode: "reference", ref: source.first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const manager = host.runtime.session.sessionManager;
		const common = manager.getLeafId();
		assert.ok(common !== null);

		host.controls.appendFailure = new Error("Keep the second binding's checkout unrecorded");
		const pending = await client.checkout(
			{ ...request, bindingId: other.binding.id, expectedBindingGeneration: other.binding.generation },
			{ operationId: newOperationId() },
		);
		await client.checkout(request, { operationId: newOperationId() });
		await host.runtime.session.navigateTree(common);
		const current = host.active().connect("checkout-consumer");
		const entries = vi.spyOn(manager, "getEntries");

		await expect(current.bindings()).resolves.toStrictEqual([attached.binding, pending.binding]);
		expect(entries.mock.calls.length).toBeLessThanOrEqual(3);
	});

	it("excludes a synchronously abandoned append from live authority without a tree rebuild", async () => {
		const { host, client, attached, request } = await fixture();
		vi.useFakeTimers();
		const manager = host.runtime.session.sessionManager;
		const predecessorLeaf = manager.getLeafId();
		assert.ok(predecessorLeaf !== null);
		const unsubscribe = host.runtime.session.subscribe(
			onAppend(() => {
				manager.branch(predecessorLeaf);
			}),
		);
		try {
			const receipt = await client.checkout(request, { operationId: newOperationId() });
			expect(receipt.registry).toStrictEqual({
				status: "pending",
				recordId: receipt.registry.recordId,
				reason: "stale-branch",
			});
			const inspected = await client.operation(receipt.operationId);
			assertCheckout(inspected);
			expect({
				receipt: inspected.receipt,
				bindings: await client.bindings(),
				leaf: manager.getLeafId(),
				revoked: client.signal.aborted,
			}).toStrictEqual({
				receipt: {
					...receipt,
					registry: { status: "pending", recordId: receipt.registry.recordId, reason: "unrecorded" },
				},
				bindings: [attached.binding],
				leaf: predecessorLeaf,
				revoked: false,
			});
		} finally {
			unsubscribe();
		}
		const sibling = await client.checkout(request, { operationId: newOperationId() });
		expect({ registry: sibling.registry, bindings: await client.bindings() }).toStrictEqual({
			registry: { status: "recorded", recordId: sibling.registry.recordId, persistence: "session-managed" },
			bindings: [sibling.binding],
		});
	});

	it("retains real agent cancellation across post-commit drainage until fresh reconciliation", async () => {
		const entered = Promise.withResolvers<void>();
		const release = barrier();
		const native = new KernelLocks();
		const blocked = committedCreateDrain(
			() => {
				entered.resolve();
			},
			release.promise,
			native,
		);
		let locks: KernelLockProvider = native;
		const { host, client, request } = await fixture({
			store: {
				locks: {
					probe: (path) => native.probe(path),
					acquire: (path, options) => locks.acquire(path, options),
				},
			},
		});
		vi.useFakeTimers();
		const agentEntered = Promise.withResolvers<void>();
		const agentRelease = barrier();
		host.controls.beforeAgent = async () => {
			agentEntered.resolve();
			await agentRelease.promise;
		};
		const run = Promise.allSettled([host.runtime.session.prompt("Checkout admission")]);
		await agentEntered.promise;
		locks = blocked;
		const operationId = newOperationId();
		const pending = client.checkout(request, { operationId });
		await entered.promise;
		const stopping = host.runtime.session.abort();
		agentRelease.resolve();
		await stopping;
		await run;
		release.resolve();
		const receipt = await pending;
		const pass = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		await pass;
		const inspected = await client.operation(operationId);
		assertCheckout(inspected);
		expect({
			completion: receipt.registry,
			inspection: inspected.receipt.registry,
			appends: host.appendCalls.length,
		}).toStrictEqual({
			completion: { status: "pending", recordId: receipt.registry.recordId, reason: "stale-branch" },
			inspection: { status: "pending", recordId: receipt.registry.recordId, reason: "unrecorded" },
			appends: 1,
		});
		const recovered = await client.reconcile(operationId);
		assertCheckout(recovered);
		expect({ receipt: recovered.receipt, appends: host.appendCalls.length }).toStrictEqual({
			receipt: {
				...receipt,
				registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
			},
			appends: 2,
		});
	});

	it("owns checked request and operation identity before the first await", async () => {
		const { host, client, request } = await fixture();
		const options = { operationId: newOperationId() };
		const { operationId } = options;
		const ref = structuredClone(request.ref);
		const pending = client.checkout(request, options);
		request.ref = { ...request.ref, version: 999 };
		options.operationId = newOperationId();
		const receipt = await pending;
		expect({
			operationId: receipt.operationId,
			selected: receipt.binding.selectedVersion,
			appends: host.appendCalls.length,
		}).toStrictEqual({ operationId, selected: ref, appends: 2 });
	});

	it("rejects unchecked input and conflicting reuse without changing canonical checkout", async () => {
		const { client, request, attached } = await fixture();
		expect(() =>
			client.checkout({ ...request, expectedBindingGeneration: undefined }, { operationId: newOperationId() }),
		).toThrow(InputValidationError);
		expect(() => client.checkout(request, { operationId: {} })).toThrow(InputValidationError);
		await expect(client.checkout(request, { operationId: attached.operationId })).rejects.toBeInstanceOf(
			BindingCheckoutConflictError,
		);
		await expect(client.bindings()).resolves.toStrictEqual([attached.binding]);
	});

	it("rejects the old generation after canonical consumption", async () => {
		const { client, request } = await fixture();
		await client.checkout(request, { operationId: newOperationId() });
		await expect(client.checkout(request, { operationId: newOperationId() })).rejects.toBeInstanceOf(
			BindingCheckoutConflictError,
		);
	});
});
