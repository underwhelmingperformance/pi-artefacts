import assert from "node:assert/strict";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";

import { ExtensionRunner } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { BindingCreateConflictError, decodeBindingCreateRecord } from "../../src/domain/binding-create.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import type { AuthoringClient } from "../../src/pi/authoring-runtime.ts";
import {
	bindingMutationRecordId,
	BINDING_MUTATION_REFERENCE_TYPE,
	PiBindingMutationRegistryAppend,
	PiRegistryAttemptError,
} from "../../src/pi/binding-mutation-registry.ts";
import { AuthoringAdmissionError } from "../../src/service/authoring-service.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { PublicationNamespace, PublicationOperationMissingError } from "../../src/storage/publication-namespace.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { blockedDraftClose, interruptedReservation } from "../storage/binding-create-fixtures.ts";
import { authoringRuntimeFixture, committedCreateDrain } from "./authoring-runtime-fixture.ts";
import { namespaceCloseBarrier, synchronousNamespaceCloseFailure } from "./authoring-runtime-review-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const request = { format: "html", title: "Title", description: "Description", feedback: "consumer" } as const;
const fixtures: Fixture[] = [];
const releases: (() => void)[] = [];

function releaseBarrier() {
	const release = Promise.withResolvers<void>();
	releases.push(() => {
		release.resolve();
	});
	return release;
}

async function canonical(value: ReadonlyDeep<Fixture>, operationId: ReturnType<typeof newOperationId>) {
	const root = activeRoot(value);
	const operation = {
		storageId: root.identity.storageId,
		sessionId: value.runtime.session.sessionManager.getSessionId(),
		consumerId: "companion",
		operationId,
	};
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(operation).record, "utf8"));
	return decodeBindingCreateRecord(raw, operation);
}

async function fixture(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const value = await authoringRuntimeFixture(options);
	fixtures.push(value);
	return value;
}

function activeRoot(value: ReadonlyDeep<Fixture>) {
	const root = value.roots.at(-1);
	assert.ok(root);
	return root;
}

async function openAgent(
	value: ReadonlyDeep<Fixture>,
	prompt: string,
	setBeforeAgent: (handler: () => Promise<void>) => void,
) {
	const entered = Promise.withResolvers<void>();
	const release = releaseBarrier();
	setBeforeAgent(async () => {
		entered.resolve();
		await release.promise;
	});
	const run = Promise.allSettled([value.runtime.session.prompt(prompt)]);
	await entered.promise;
	return {
		finish: () => {
			release.resolve();
			return run;
		},
		abort: async () => {
			const stopping = value.runtime.session.abort();
			release.resolve();
			await stopping;
			await run;
		},
	};
}

async function startAgent(
	value: ReadonlyDeep<Fixture>,
	prompt: string,
	setBeforeAgent: (handler: () => Promise<void>) => void,
) {
	const agent = await openAgent(value, prompt, setBeforeAgent);
	return agent.abort;
}

function createOperation(client: ReadonlyDeep<AuthoringClient>, operationId: ReturnType<typeof newOperationId>) {
	return client.create(request, { operationId });
}

async function reconcileOperation(
	client: ReadonlyDeep<AuthoringClient>,
	operationId: ReturnType<typeof newOperationId>,
) {
	const operation = await client.reconcile(operationId);
	assert.ok(operation.status === "committed" && operation.kind === "create");
	return operation.receipt;
}

async function reserveOperation(client: ReadonlyDeep<AuthoringClient>, operationId: ReturnType<typeof newOperationId>) {
	await expect(client.create(request, { operationId })).rejects.toBeInstanceOf(AtomicFileError);
}

async function completeAutomaticReconciliation(value: ReadonlyDeep<Fixture>, expectedRetry = false) {
	const completed = Promise.withResolvers<boolean>();
	const service = value.service();
	const reconcilePending = service.reconcilePending.bind(service);
	const pass = vi.spyOn(service, "reconcilePending");
	pass.mockImplementationOnce(async (context) => {
		const retry = await reconcilePending(context);
		completed.resolve(retry);
		return retry;
	});
	await vi.advanceTimersByTimeAsync(0);
	await expect(completed.promise).resolves.toBe(expectedRetry);
	pass.mockRestore();
}

function references(value: ReadonlyDeep<Fixture>) {
	return value.runtime.session.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === BINDING_MUTATION_REFERENCE_TYPE);
}

async function concurrentRecording(source: "independent" | "automatic") {
	const entered = Promise.withResolvers<void>();
	const release = releaseBarrier();
	const blocked = blockedDraftClose(() => {
		entered.resolve();
	}, release.promise);
	const unblocked = blockedDraftClose(() => {}, Promise.resolve());
	let armed = false;
	const value = await fixture({
		create: {
			drafts: {
				destinationIo: {
					createDirectory: blocked.createDirectory,
					openExclusive: (path) => {
						const selected = armed;
						armed = false;
						return (selected ? blocked : unblocked).openExclusive(path);
					},
				},
			},
		},
	});
	const root = activeRoot(value);
	const client = value.active().connect("companion");
	const firstOperation = newOperationId();
	const blockedOperation = newOperationId();
	const append = vi.spyOn(value.runtime.session.sessionManager, "appendCustomEntry");
	const initial = new Error("Keep older CREATE pending for automatic recording");
	if (source === "automatic") {
		append.mockImplementationOnce(() => {
			throw initial;
		});
		await client.create(request, { operationId: firstOperation });
	}
	armed = true;
	const creating = Promise.allSettled([client.create(request, { operationId: blockedOperation })]);
	await entered.promise;
	const reserved = await canonical(value, blockedOperation);
	await (source === "independent"
		? client.create(request, { operationId: firstOperation })
		: completeAutomaticReconciliation(value));
	const recorded = await canonical(value, firstOperation);
	const before = {
		state: reserved.state,
		operation: await root.locks.probe(root.operationPaths(reserved.operation).lock),
		draft: await root.locks.probe(join(root.paths.locks, `draft-${reserved.result.binding.draft.id}.lock`)),
		namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
		lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
	};
	release.resolve();
	const outcome = await creating;
	const final = await canonical(value, blockedOperation);
	const bindings = await client.bindings();
	const entries = references(value).flatMap((entry) => (entry.type === "custom" ? [entry.data] : []));
	await value.runtime.dispose();
	return {
		actual: {
			before,
			outcome,
			final,
			bindings: new Set(bindings),
			entries,
			causes: value.diagnostics.map((error) => error.cause),
			errors: value.errors,
			operation: await root.locks.probe(root.operationPaths(reserved.operation).lock),
			namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		},
		expected: {
			before: { state: "reserved", operation: "held", draft: "held", namespace: "free", lease: "held" },
			outcome: [
				{
					status: "fulfilled",
					value: {
						operationId: blockedOperation,
						binding: reserved.result.binding,
						registry: {
							status: "recorded",
							recordId: bindingMutationRecordId("create", reserved.operation),
							persistence: "session-managed",
						},
					},
				},
			],
			final: { ...reserved, state: "committed" },
			bindings: new Set([recorded.result.binding, reserved.result.binding]),
			entries: [recorded, reserved].map((record) => ({
				schemaVersion: 1,
				kind: "create",
				operation: record.operation,
				recordId: bindingMutationRecordId("create", record.operation),
			})),
			causes: source === "automatic" ? [initial] : [],
			errors: [],
			operation: "free",
			namespace: "free",
			lease: "free",
		},
	};
}

type RefreshFailure = "poisoned-close" | "ordinary-close" | "revoked-projection" | "admission-projection";

async function failedProjectionRefresh(kind: RefreshFailure) {
	const cause = new Error("Canonical refresh close cause");
	const nativeFailure = new Error("Canonical refresh descriptor close failed", { cause });
	if (kind === "poisoned-close") {
		Object.setPrototypeOf(
			nativeFailure,
			new Proxy(
				{},
				{
					getPrototypeOf: () => {
						throw new Error("External prototype cannot be inspected");
					},
				},
			),
		);
	}
	const revoked = Proxy.revocable({}, {});
	revoked.revoke();
	let failure: unknown = nativeFailure;
	if (kind === "revoked-projection") {
		failure = revoked.proxy;
	}
	if (kind === "admission-projection") {
		failure = new AuthoringAdmissionError("stale_runtime");
	}
	const reading = kind === "poisoned-close" || kind === "ordinary-close";
	const materialising = Promise.withResolvers<void>();
	const releaseMaterial = releaseBarrier();
	const refreshing = Promise.withResolvers<void>();
	const releaseProjection = releaseBarrier();
	const childEntered = Promise.withResolvers<void>();
	const releaseChild = releaseBarrier();
	const events: string[] = [];
	const acquired: string[] = [];
	const closed: string[] = [];
	const renamed: string[] = [];
	const native = new KernelLocks();
	let observed = false;
	let armed = false;
	let target = "";
	let lease = "";
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const tracked = observed;
			const lock = await native.acquire(path, options);
			if (tracked) {
				acquired.push(path);
			}
			if (path === target) {
				events.push("operation-acquired");
			}
			const failing = armed && path.endsWith("/operations.lock");
			let released = false;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (failing) {
							void scope.track(async () => {
								events.push("refresh-child-entered");
								childEntered.resolve();
								await releaseChild.promise;
								events.push("refresh-child-drained");
							});
						}
						return result;
					}, signal),
				close: async () => {
					if (released) {
						return;
					}
					await lock.close();
					released = true;
					if (tracked) {
						closed.push(path);
					}
					if (path === target) {
						events.push("operation-closed");
					}
					if (path === lease) {
						events.push("lease-closed");
					}
					if (failing) {
						events.push("refresh-namespace-closed");
						throw failure;
					}
				},
			};
		},
	};
	const blocked = blockedDraftClose(() => {
		events.push("materialisation-entered");
		materialising.resolve();
	}, releaseMaterial.promise);
	const unblocked = blockedDraftClose(() => {}, Promise.resolve());
	let blockDraft = true;
	const value = await fixture({
		store: { locks },
		create: {
			rename: (from, to) => {
				renamed.push(to);
				nodeAtomicMetadataIo.rename(from, to);
			},
			drafts: {
				destinationIo: {
					createDirectory: blocked.createDirectory,
					openExclusive: (path) => {
						const selected = blockDraft;
						blockDraft = false;
						return (selected ? blocked : unblocked).openExclusive(path);
					},
				},
			},
		},
	});
	const root = activeRoot(value);
	const client = value.active().connect("companion");
	const operationId = newOperationId();
	const operation = {
		storageId: root.identity.storageId,
		sessionId: value.runtime.session.sessionManager.getSessionId(),
		consumerId: "companion",
		operationId,
	};
	target = root.operationPaths(operation).lock;
	lease = join(root.paths.leases, `runtime-${root.leaseId}.lock`);
	const deferral: { failure?: Error } = {};
	let compatibleReference = false;
	observed = true;
	const creating = Promise.allSettled([client.create(request, { operationId })]);
	await materialising.promise;
	const reservation = await canonical(value, operationId);
	const firstId = newOperationId();
	const first = await client.create(request, { operationId: firstId });
	const recorded = await canonical(value, firstId);
	const [reference] = references(value);
	assert.ok(reference);
	const write = vi.spyOn(PublicationNamespace.prototype, "write");
	write.mockImplementationOnce(async function observeGate(this: PublicationNamespace, record, scope, finalise) {
		write.mockRestore();
		try {
			await this.write(record, scope, finalise);
		} catch (error) {
			deferral.failure = errorCause(error);
			throw error;
		}
	});
	const projector = value.projector();
	const realProject = projector.project.bind(projector);
	const project = vi.spyOn(projector, "project");
	project.mockImplementationOnce(async (branch, scope) => {
		compatibleReference = branch.entries.some((entry) => entry.id === reference.id);
		events.push("refresh-entered");
		refreshing.resolve();
		await releaseProjection.promise;
		if (!reading) {
			throw failure;
		}
		armed = true;
		return realProject(branch, scope);
	});
	releaseMaterial.resolve();
	await refreshing.promise;
	const namespace = join(root.paths.locks, "operations.lock");
	const draft = join(root.paths.locks, `draft-${reservation.result.binding.draft.id}.lock`);
	const before = {
		events: [...events],
		operation: await native.probe(target),
		draft: await native.probe(draft),
		namespace: await native.probe(namespace),
		lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
	};
	releaseProjection.resolve();
	if (reading) {
		await childEntered.promise;
	}
	const during = {
		namespace: await native.probe(namespace),
		lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
	};
	releaseChild.resolve();
	const [outcome] = await creating;
	const actualFailure: unknown = outcome.status === "rejected" ? outcome.reason : undefined;
	const { failure: gateFailure } = deferral;
	const primary = kind === "admission-projection" ? gateFailure : failure;
	let originalCause: unknown = cause;
	if (kind === "admission-projection") {
		originalCause = gateFailure?.cause;
	}
	if (kind === "revoked-projection") {
		originalCause = failure;
	}
	const identityPreserved =
		Error.isError(actualFailure) &&
		(kind === "revoked-projection" ? actualFailure.cause === failure : actualFailure === primary);
	const causePreserved = Error.isError(actualFailure) && actualFailure.cause === originalCause;
	const final = await canonical(value, operationId);
	const retained = await canonical(value, firstId);
	const entries = references(value).flatMap((entry) => (entry.type === "custom" ? [entry.data] : []));
	await value.runtime.dispose();
	const fencePaths = [...new Set(acquired)];
	return {
		actual: {
			before,
			during,
			status: outcome.status,
			identityPreserved,
			causePreserved,
			compatibleReference,
			deferred: gateFailure instanceof AtomicFileError && gateFailure.cause instanceof BindingCreateConflictError,
			final,
			retained,
			renamed,
			entries,
			events,
			closed: closed.toSorted(),
			fences: await Promise.all(fencePaths.map(async (path) => ({ path, status: await native.probe(path) }))),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			errors: value.errors,
			diagnostics: value.diagnostics,
		},
		expected: {
			before: {
				events: ["operation-acquired", "materialisation-entered", "operation-closed", "refresh-entered"],
				operation: "free",
				draft: "free",
				namespace: "free",
				lease: "held",
			},
			during: { namespace: reading ? "held" : "free", lease: "held" },
			status: "rejected",
			identityPreserved: true,
			causePreserved: true,
			compatibleReference: true,
			deferred: true,
			final: reservation,
			retained: recorded,
			renamed: [root.operationPaths(recorded.operation).record],
			entries: [{ schemaVersion: 1, kind: "create", operation: recorded.operation, recordId: first.registry.recordId }],
			events: [
				"operation-acquired",
				"materialisation-entered",
				"operation-closed",
				"refresh-entered",
				...(reading ? ["refresh-child-entered", "refresh-child-drained", "refresh-namespace-closed"] : []),
				"lease-closed",
			],
			closed: acquired.toSorted(),
			fences: fencePaths.map((path) => ({ path, status: "free" })),
			lease: "free",
			errors: [],
			diagnostics: [],
		},
	};
}

describe("live CREATE review regressions", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		await Promise.all(fixtures.splice(0).map((value) => value.close()));
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it.each<RefreshFailure>(["poisoned-close", "ordinary-close", "revoked-projection", "admission-projection"])(
		"preserves the original failure at the compatible CREATE refresh seam: %s",
		async (kind) => {
			vi.useFakeTimers();
			const result = await failedProjectionRefresh(kind);
			expect(result.actual).toStrictEqual(result.expected);
		},
	);

	it("rejects a common-ancestor client after admitted ancestry is replaced during a held real run", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const root = activeRoot(value);
		const manager = value.runtime.session.sessionManager;
		const common = manager.appendCustomEntry("Common admission", {});
		const right = manager.appendCustomEntry("Replacement", {});
		manager.branch(common);
		const client = value.active().connect("companion");
		manager.appendCustomEntry("Admitted left", {});
		const left = await client.create(request, { operationId: newOperationId() });
		await expect(client.bindings()).resolves.toStrictEqual([left.binding]);
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		value.controls.tree = async () => {
			entered.resolve();
			await release.promise;
		};
		const navigation = value.runtime.session.navigateTree(right);
		await entered.promise;
		const stop = await startAgent(value, "Unrelated replacement run", (handler) => {
			value.controls.beforeAgent = handler;
		});
		const operationId = newOperationId();
		const attempt = await Promise.allSettled([Promise.try(() => client.create(request, { operationId }))]);
		expect({ live: !client.signal.aborted, attempt, references: references(value) }).toStrictEqual({
			live: true,
			attempt: [{ status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") }],
			references: [],
		});
		const stopping = stop();
		release.resolve();
		await navigation;
		await stopping;
		const current = value.active().connect("companion");
		await expect(current.bindings()).resolves.toStrictEqual([]);
		await expect(current.operations()).resolves.toStrictEqual([await current.operation(left.operationId)]);
		await value.runtime.dispose();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("keeps an inventory selection on its own ancestry despite a common-origin explicit refresh", async () => {
		vi.useFakeTimers();
		const gate = namespaceCloseBarrier();
		releases.push(() => {
			gate.release.resolve();
		});
		const value = await fixture({ store: { locks: gate.locks } });
		const root = activeRoot(value);
		const manager = value.runtime.session.sessionManager;
		const common = manager.appendCustomEntry("Selection common", {});
		const rightLeaf = manager.appendCustomEntry("Selection right", {});
		const append = vi.spyOn(manager, "appendCustomEntry");
		append.mockImplementationOnce(() => {
			throw new Error("Keep right unrecorded");
		});
		const right = await value.active().connect("companion").create(request, { operationId: newOperationId() });
		await value.runtime.session.navigateTree(common);
		const client = value.active().connect("companion");
		const admitted = Promise.withResolvers<void>();
		const projectRelease = releaseBarrier();
		const authoring = value.service();
		const bindings = authoring.bindings.bind(authoring);
		const service = vi.spyOn(authoring, "bindings");
		service.mockImplementationOnce(async (context) => {
			admitted.resolve();
			await projectRelease.promise;
			return bindings(context);
		});
		const inventory = Promise.allSettled([client.bindings()]);
		await admitted.promise;
		manager.appendCustomEntry("Selection left", {});
		const left = await client.create(request, { operationId: newOperationId() });
		const projector = value.projector();
		const realProject = projector.project.bind(projector);
		const project = vi.spyOn(projector, "project");
		project.mockImplementationOnce(async (branch, scope) => {
			const result = await realProject(branch, scope);
			gate.arm();
			return result;
		});
		projectRelease.resolve();
		await gate.entered.promise;
		await expect(root.locks.probe(join(root.paths.locks, "operations.lock"))).resolves.toBe("free");
		const treeEntered = Promise.withResolvers<void>();
		const treeRelease = releaseBarrier();
		value.controls.tree = async () => {
			treeEntered.resolve();
			await treeRelease.promise;
		};
		const navigation = value.runtime.session.navigateTree(rightLeaf);
		await treeEntered.promise;
		const stop = await startAgent(value, "Replacement inventory run", (handler) => {
			value.controls.beforeAgent = handler;
		});
		append.mockImplementationOnce(() => {
			throw new Error("Replacement explicit append unavailable");
		});
		const recovery = await Promise.allSettled([Promise.try(() => client.reconcile(right.operationId))]);
		gate.release.resolve();
		expect({ live: !client.signal.aborted, inventory: await inventory, recovery }).toStrictEqual({
			live: true,
			inventory: [{ status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") }],
			recovery: [{ status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") }],
		});
		append.mockRestore();
		const stopping = stop();
		treeRelease.resolve();
		await navigation;
		await stopping;
		const current = value.active().connect("companion");
		const operations = await current.operations();
		expect({
			bindings: await current.bindings(),
			operations: new Set(operations.map((operation) => operation.operationId)),
		}).toStrictEqual({ bindings: [right.binding], operations: new Set([left.operationId, right.operationId]) });
		await value.runtime.dispose();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("refreshes genuinely accepted CREATE references while an inventory namespace close drains", async () => {
		vi.useFakeTimers();
		const gate = namespaceCloseBarrier();
		releases.push(() => {
			gate.release.resolve();
		});
		const value = await fixture({ store: { locks: gate.locks } });
		const root = activeRoot(value);
		const client = value.active().connect("companion");
		gate.arm();
		const inventory = Promise.allSettled([client.bindings()]);
		await gate.entered.promise;
		await expect(root.locks.probe(join(root.paths.locks, "operations.lock"))).resolves.toBe("free");
		const receipt = await client.create(request, { operationId: newOperationId() });
		expect(receipt.registry).toStrictEqual({
			status: "recorded",
			recordId: receipt.registry.recordId,
			persistence: "session-managed",
		});
		gate.release.resolve();
		await expect(inventory).resolves.toStrictEqual([{ status: "fulfilled", value: [receipt.binding] }]);
		await value.runtime.dispose();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it.each([
		{
			mode: "ordinary",
			advance: (manager: ReadonlyDeep<Fixture["runtime"]["session"]["sessionManager"]>, _leaf: string) =>
				manager.appendCustomEntry("Compatible suffix", {}),
		},
		{
			mode: "compaction",
			advance: (manager: ReadonlyDeep<Fixture["runtime"]["session"]["sessionManager"]>, leaf: string) =>
				manager.appendCompaction("Compatible summary", leaf, 100),
		},
	])("permits $mode suffix advancement during asynchronous projection", async ({ advance }) => {
		vi.useFakeTimers();
		const value = await fixture();
		const root = activeRoot(value);
		const manager = value.runtime.session.sessionManager;
		const client = value.active().connect("companion");
		const receipt = await client.create(request, { operationId: newOperationId() });
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const projector = value.projector();
		const realProject = projector.project.bind(projector);
		const project = vi.spyOn(projector, "project");
		project.mockImplementationOnce(async (branch, scope) => {
			const result = await realProject(branch, scope);
			entered.resolve();
			await release.promise;
			return result;
		});
		const inventory = Promise.allSettled([client.bindings()]);
		await entered.promise;
		const leaf = manager.getLeafId();
		assert.ok(leaf !== null);
		advance(manager, leaf);
		release.resolve();
		await expect(inventory).resolves.toStrictEqual([{ status: "fulfilled", value: [receipt.binding] }]);
		expect(client.signal.aborted).toBe(false);
		await value.runtime.dispose();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("canonically verifies a registry reference appended during asynchronous projection", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const root = activeRoot(value);
		const manager = value.runtime.session.sessionManager;
		const client = value.active().connect("companion");
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const projector = value.projector();
		const realProject = projector.project.bind(projector);
		const project = vi.spyOn(projector, "project");
		project.mockImplementationOnce(async (branch, scope) => {
			const projected = await realProject(branch, scope);
			entered.resolve();
			await release.promise;
			return projected;
		});
		const inventory = Promise.allSettled([client.bindings()]);
		await entered.promise;
		const operation = {
			storageId: root.identity.storageId,
			sessionId: manager.getSessionId(),
			consumerId: "companion",
			operationId: newOperationId(),
		};
		manager.appendCustomEntry(BINDING_MUTATION_REFERENCE_TYPE, {
			schemaVersion: 1,
			kind: "create",
			operation,
			recordId: bindingMutationRecordId("create", operation),
		});
		release.resolve();
		await expect(inventory).resolves.toStrictEqual([
			{ status: "rejected", reason: new PublicationOperationMissingError() },
		]);
		await value.runtime.dispose();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("rejects an earlier common-origin CREATE whose delayed refresh would erase later admitted ancestry", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const root = activeRoot(value);
		const manager = value.runtime.session.sessionManager;
		const common = manager.appendCustomEntry("Earlier common", {});
		const right = manager.appendCustomEntry("Earlier replacement", {});
		manager.branch(common);
		const client = value.active().connect("companion");
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const authoring = value.service();
		const realCreate = authoring.create.bind(authoring);
		const service = vi.spyOn(authoring, "create");
		service.mockImplementationOnce(async (context, input, options) => {
			entered.resolve();
			await release.promise;
			return realCreate(context, input, options);
		});
		const attempt = Promise.allSettled([client.create(request, { operationId: newOperationId() })]);
		await entered.promise;
		manager.appendCustomEntry("Later admitted left", {});
		const left = await client.create(request, { operationId: newOperationId() });
		const treeEntered = Promise.withResolvers<void>();
		const treeRelease = releaseBarrier();
		value.controls.tree = async () => {
			treeEntered.resolve();
			await treeRelease.promise;
		};
		const navigation = value.runtime.session.navigateTree(right);
		await treeEntered.promise;
		const stop = await startAgent(value, "Earlier request replacement run", (handler) => {
			value.controls.beforeAgent = handler;
		});
		release.resolve();
		await expect(attempt).resolves.toStrictEqual([
			{ status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") },
		]);
		const stopping = stop();
		treeRelease.resolve();
		await navigation;
		await stopping;
		const current = value.active().connect("companion");
		await expect(current.bindings()).resolves.toStrictEqual([]);
		await expect(current.operations()).resolves.toStrictEqual([await current.operation(left.operationId)]);
		await value.runtime.dispose();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("retains admitted ancestry before its first projection against new calls and an earlier projection", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const root = activeRoot(value);
		const manager = value.runtime.session.sessionManager;
		const common = manager.appendCustomEntry("Pre-projection common", {});
		const right = manager.appendCustomEntry("Pre-projection replacement", {});
		manager.branch(common);
		await value.bind();
		const client = value.active().connect("companion");
		const projected = Promise.withResolvers<void>();
		const projectionRelease = releaseBarrier();
		const projector = value.projector();
		const realProject = projector.project.bind(projector);
		const project = vi.spyOn(projector, "project");
		project.mockImplementationOnce(async (branch, scope) => {
			const result = await realProject(branch, scope);
			projected.resolve();
			await projectionRelease.promise;
			return result;
		});
		const inventory = Promise.allSettled([client.bindings()]);
		await projected.promise;
		manager.appendCustomEntry("Admitted before projection", {});
		const admitted = Promise.withResolvers<void>();
		const admissionRelease = releaseBarrier();
		const authoring = value.service();
		const realCreate = authoring.create.bind(authoring);
		const create = vi.spyOn(authoring, "create");
		create.mockImplementationOnce(async (context, input, options) => {
			admitted.resolve();
			await admissionRelease.promise;
			return realCreate(context, input, options);
		});
		const first = Promise.allSettled([client.create(request, { operationId: newOperationId() })]);
		await admitted.promise;
		const treeEntered = Promise.withResolvers<void>();
		const treeRelease = releaseBarrier();
		value.controls.tree = async () => {
			treeEntered.resolve();
			await treeRelease.promise;
		};
		const navigation = value.runtime.session.navigateTree(right);
		await treeEntered.promise;
		const stop = await startAgent(value, "Unrelated pre-projection replacement run", (handler) => {
			value.controls.beforeAgent = handler;
		});
		const second = await Promise.allSettled([
			Promise.try(() => client.create(request, { operationId: newOperationId() })),
		]);
		projectionRelease.resolve();
		admissionRelease.resolve();
		expect({
			live: !client.signal.aborted,
			first: await first,
			second,
			inventory: await inventory,
			references: references(value),
		}).toStrictEqual({
			live: true,
			first: [{ status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") }],
			second: [{ status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") }],
			inventory: [{ status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") }],
			references: [],
		});
		const stopping = stop();
		treeRelease.resolve();
		await navigation;
		await stopping;
		const current = value.active().connect("companion");
		expect({
			bindings: await current.bindings(),
			operations: await current.operations(),
			errors: value.errors,
		}).toStrictEqual({ bindings: [], operations: [], errors: [] });
		const recovered = await current.create(request, { operationId: newOperationId() });
		await expect(current.bindings()).resolves.toStrictEqual([recovered.binding]);
		await value.runtime.dispose();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("does not retain an unrelated automatic run after reload for active or inactive CREATE origins", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const originalRoot = activeRoot(value);
		const manager = value.runtime.session.sessionManager;
		const common = manager.appendCustomEntry("Restored common", {});
		const leftLeaf = manager.appendCustomEntry("Restored left", {});
		const initialAppend = vi.spyOn(manager, "appendCustomEntry");
		const leftCause = new Error("Keep left CREATE pending before reload");
		initialAppend.mockImplementationOnce(() => {
			throw leftCause;
		});
		const left = await value.active().connect("companion").create(request, { operationId: newOperationId() });
		const leftRecord = await canonical(value, left.operationId);
		await value.runtime.session.navigateTree(common);
		manager.appendCustomEntry("Restored right", {});
		const rightCause = new Error("Keep right CREATE pending before reload");
		initialAppend.mockImplementationOnce(() => {
			throw rightCause;
		});
		const right = await value.active().connect("companion").create(request, { operationId: newOperationId() });
		const rightRecord = await canonical(value, right.operationId);
		initialAppend.mockRestore();
		await value.runtime.session.reload();
		const root = activeRoot(value);
		await expect(probeRuntimeLease(originalRoot.paths.leases, originalRoot.leaseId)).resolves.toBe("free");
		const stop = await startAgent(value, "Unrelated restored automatic run", (handler) => {
			value.controls.beforeAgent = handler;
		});
		const append = vi.spyOn(manager, "appendCustomEntry");
		const automaticCause = new Error("Transient restored automatic append failure");
		append.mockImplementationOnce(() => {
			throw automaticCause;
		});
		await completeAutomaticReconciliation(value, true);
		expect({ results: append.mock.results.map((result) => result.type), references: references(value) }).toStrictEqual({
			results: ["throw"],
			references: [],
		});
		await stop();
		await completeAutomaticReconciliation(value);
		const rightInspection = await value.active().connect("companion").operation(right.operationId);
		await value.runtime.session.navigateTree(leftLeaf);
		await completeAutomaticReconciliation(value);
		const current = value.active().connect("companion");
		const leftInspection = await current.operation(left.operationId);
		const recorded = (receipt: typeof left, record: typeof leftRecord) => ({
			operationId: receipt.operationId,
			origin: record.origin,
			requestDigest: record.requestDigest,
			status: "committed",
			kind: "create",
			receipt: {
				...receipt,
				registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
			},
		});
		expect({
			left: leftInspection,
			right: rightInspection,
			results: append.mock.results.map((result) => result.type),
			bindings: await current.bindings(),
			causes: value.diagnostics.map((error) => error.cause),
			errors: value.errors,
		}).toStrictEqual({
			left: recorded(left, leftRecord),
			right: recorded(right, rightRecord),
			results: ["throw", "return", "return"],
			bindings: [left.binding],
			causes: [leftCause, rightCause, automaticCause],
			errors: [],
		});
		const operations = await current.operations();
		expect(new Set(operations.map((operation) => operation.operationId))).toStrictEqual(
			new Set([left.operationId, right.operationId]),
		);
		await value.runtime.dispose();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("immediately reconciles a recorded CREATE without an intervening binding read", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const client = value.active().connect("companion");
		const receipt = await client.create(request, { operationId: newOperationId() });
		const before = references(value);
		const inspection = await client.reconcile(receipt.operationId);
		assert.ok(inspection.status === "committed");
		assert.ok(inspection.kind === "create");
		expect({ receipt: inspection.receipt, references: references(value) }).toStrictEqual({
			receipt,
			references: before,
		});
	});

	it("reuses one authoring lifetime when the actual SDK binds the same session twice", async () => {
		const value = await fixture();
		const previous = value.active();
		const client = previous.connect("companion");
		const root = activeRoot(value);
		await value.bind();
		expect({
			same: value.active() === previous,
			roots: value.roots.length,
			revoked: client.signal.aborted,
		}).toStrictEqual({ same: true, roots: 1, revoked: false });
		await value.runtime.dispose();
		expect({
			revoked: client.signal.aborted,
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({ revoked: true, lease: "free" });
	});

	it("rechecks an explicit run admission after its namespace read drains across abort and settlement", async () => {
		vi.useFakeTimers();
		const gate = namespaceCloseBarrier();
		releases.push(() => {
			gate.release.resolve();
		});
		const value = await fixture({ store: { locks: gate.locks } });
		const manager = value.runtime.session.sessionManager;
		const client = value.active().connect("companion");
		vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce(() => {
			throw new Error("Idle append unavailable");
		});
		const receipt = await client.create(request, { operationId: newOperationId() });
		const agentEntered = Promise.withResolvers<void>();
		const agentRelease = releaseBarrier();
		value.controls.beforeAgent = async () => {
			agentEntered.resolve();
			await agentRelease.promise;
		};
		const run = Promise.allSettled([value.runtime.session.prompt("Explicit recovery admission")]);
		await agentEntered.promise;
		gate.arm();
		const recovery = Promise.allSettled([client.reconcile(receipt.operationId)]);
		await gate.entered.promise;
		const stopping = value.runtime.session.abort();
		agentRelease.resolve();
		await stopping;
		await run;
		gate.release.resolve();
		const [stopped] = await recovery;
		assert.ok(stopped?.status === "rejected");
		const failure: unknown = stopped.reason;
		expect(failure).toBeInstanceOf(AuthoringAdmissionError);
		expect(references(value)).toStrictEqual([]);
		const fresh = await client.reconcile(receipt.operationId);
		assert.ok(fresh.status === "committed");
		assert.ok(fresh.kind === "create");
		expect(fresh.receipt).toStrictEqual({
			...receipt,
			registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
		});
	});

	it("allows fresh idle explicit recovery after the original committed agent admission aborted", async () => {
		vi.useFakeTimers();
		const control: { abort?: () => Promise<void>; stopping?: Promise<void> | undefined } = {};
		const value = await fixture({
			create: {
				rename: (source, destination) => {
					nodeAtomicMetadataIo.rename(source, destination);
					control.stopping = control.abort?.();
				},
			},
		});
		const client = value.active().connect("companion");
		const agentEntered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		value.controls.beforeAgent = async () => {
			agentEntered.resolve();
			await release.promise;
		};
		const run = Promise.allSettled([value.runtime.session.prompt("Original CREATE admission")]);
		await agentEntered.promise;
		control.abort = () => value.runtime.session.abort();
		const receipt = await client.create(request, { operationId: newOperationId() });
		release.resolve();
		await control.stopping;
		await run;
		const completed = Promise.withResolvers<boolean>();
		const service = value.service();
		const reconcilePending = service.reconcilePending.bind(service);
		const pass = vi.spyOn(service, "reconcilePending");
		pass.mockImplementationOnce(async (context) => {
			const retry = await reconcilePending(context);
			completed.resolve(retry);
			return retry;
		});
		await vi.advanceTimersByTimeAsync(0);
		await expect(completed.promise).resolves.toBe(false);
		const fresh = await client.reconcile(receipt.operationId);
		assert.ok(fresh.status === "committed");
		assert.ok(fresh.kind === "create");
		expect(fresh.receipt).toStrictEqual({
			...receipt,
			registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
		});
		await value.runtime.session.reload();
		const restored = await value.active().connect("companion").operation(receipt.operationId);
		expect(restored).toStrictEqual(fresh);
	});

	it.each([
		{
			admission: "committed CREATE replay with caller abort",
			attempt: (
				client: ReadonlyDeep<AuthoringClient>,
				operationId: ReturnType<typeof newOperationId>,
				signal: Readonly<AbortSignal>,
			) => client.create(request, { operationId, signal }),
			cancel: (_client: ReadonlyDeep<AuthoringClient>, caller: ReadonlyDeep<AbortController>) => {
				caller.abort();
			},
			readmit: createOperation,
		},
		{
			admission: "explicit reconciliation with client disposal",
			attempt: (
				client: ReadonlyDeep<AuthoringClient>,
				operationId: ReturnType<typeof newOperationId>,
				_signal: Readonly<AbortSignal>,
			) => reconcileOperation(client, operationId),
			cancel: (client: ReadonlyDeep<AuthoringClient>, _caller: ReadonlyDeep<AbortController>) => {
				client.dispose();
			},
			readmit: reconcileOperation,
		},
	])(
		"retains full $admission cancellation for automatic retry until fresh explicit readmission",
		async ({ attempt, cancel, readmit }) => {
			vi.useFakeTimers();
			const value = await fixture();
			const root = activeRoot(value);
			const client = value.active().connect("companion");
			const append = vi.spyOn(value.runtime.session.sessionManager, "appendCustomEntry");
			const initialCause = new Error("Initial CREATE append unavailable");
			append.mockImplementationOnce(() => {
				throw initialCause;
			});
			const operationId = newOperationId();
			const receipt = await client.create(request, { operationId });
			const record = await canonical(value, operationId);
			const caller = new AbortController();
			const explicitCause = new Error("Explicit retry append unavailable");
			append.mockImplementationOnce(() => {
				throw explicitCause;
			});
			const explicit = await attempt(client, operationId, caller.signal);
			expect(explicit).toStrictEqual({
				...receipt,
				registry: { status: "pending", recordId: receipt.registry.recordId, reason: "append-failed" },
			});
			cancel(client, caller);
			await completeAutomaticReconciliation(value);
			const current = value.active().connect("companion");
			const inspection = {
				operationId,
				origin: record.origin,
				requestDigest: record.requestDigest,
				status: "committed",
				kind: "create",
			};
			expect({
				operation: await current.operation(operationId),
				results: append.mock.results.map((result) => result.type),
				references: references(value),
				timers: vi.getTimerCount(),
				namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({
				operation: {
					...inspection,
					receipt: {
						...receipt,
						registry: { status: "pending", recordId: receipt.registry.recordId, reason: "unrecorded" },
					},
				},
				results: ["throw", "throw"],
				references: [],
				timers: 0,
				namespace: "free",
				lease: "held",
			});
			const freshCause = new Error("Fresh explicit readmission append unavailable");
			append.mockImplementationOnce(() => {
				throw freshCause;
			});
			await expect(readmit(current, operationId)).resolves.toStrictEqual(explicit);
			await completeAutomaticReconciliation(value);
			const operation = await current.operation(operationId);
			await value.runtime.dispose();
			expect({
				operation,
				results: append.mock.results.map((result) => result.type),
				causes: value.diagnostics.map((error) => error.cause),
				errors: value.errors,
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({
				operation: {
					...inspection,
					receipt: {
						...receipt,
						registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
					},
				},
				results: ["throw", "throw", "throw", "return"],
				causes: [initialCause, explicitCause, freshCause],
				errors: [],
				lease: "free",
			});
		},
	);

	it.each([
		{
			recovery: "after an automatic pass",
			progress: completeAutomaticReconciliation,
		},
		{
			recovery: "without an automatic pass",
			progress: () => Promise.resolve(),
		},
	])(
		"retains cancelled per-call canonical CREATE and requires fresh explicit recording $recovery",
		async ({ progress }) => {
			vi.useFakeTimers();
			const caller = new AbortController();
			const value = await fixture({
				create: {
					rename: (source, destination) => {
						nodeAtomicMetadataIo.rename(source, destination);
						caller.abort();
					},
				},
			});
			const root = activeRoot(value);
			const client = value.active().connect("companion");
			const append = vi.spyOn(value.runtime.session.sessionManager, "appendCustomEntry");
			const operationId = newOperationId();
			const receipt = await client.create(request, { operationId, signal: caller.signal });
			const record = await canonical(value, operationId);
			const recordId = bindingMutationRecordId("create", record.operation);
			const pending = {
				operationId,
				binding: record.result.binding,
				registry: { status: "pending", recordId, reason: "stale-branch" },
			};
			const committed = {
				operationId,
				origin: record.origin,
				requestDigest: record.requestDigest,
				status: "committed",
				kind: "create",
				receipt: {
					...pending,
					registry: { status: "recorded", recordId, persistence: "session-managed" },
				},
			};
			expect({
				receipt,
				state: record.state,
				callerAborted: caller.signal.aborted,
				clientAborted: client.signal.aborted,
				references: references(value),
				appends: append.mock.calls,
				namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({
				receipt: pending,
				state: "committed",
				callerAborted: true,
				clientAborted: false,
				references: [],
				appends: [],
				namespace: "free",
				lease: "held",
			});
			await progress(value);
			expect({
				operation: await client.operation(operationId),
				references: references(value),
				appends: append.mock.calls,
			}).toStrictEqual({
				operation: {
					...committed,
					receipt: { ...pending, registry: { status: "pending", reason: "unrecorded", recordId } },
				},
				references: [],
				appends: [],
			});
			await expect(client.reconcile(operationId)).resolves.toStrictEqual(committed);
			expect(append).toHaveBeenCalledExactlyOnceWith(BINDING_MUTATION_REFERENCE_TYPE, {
				schemaVersion: 1,
				kind: "create",
				operation: record.operation,
				recordId,
			});
			await value.runtime.dispose();
			expect({
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
				errors: value.errors,
				diagnostics: value.diagnostics,
			}).toStrictEqual({ lease: "free", errors: [], diagnostics: [] });
		},
	);

	it.each([
		{ admission: "idle", start: () => () => Promise.resolve() },
		{
			admission: "new agent",
			start: (value: ReadonlyDeep<Fixture>, setBeforeAgent: (handler: () => Promise<void>) => void) =>
				startAgent(value, "Later agent admission", setBeforeAgent),
		},
	])("retains the original aborted run during native CREATE drainage with $admission scheduling", async ({ start }) => {
		vi.useFakeTimers();
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const value = await fixture({
			store: {
				locks: committedCreateDrain(() => {
					entered.resolve();
				}, release.promise),
			},
		});
		const root = activeRoot(value);
		const client = value.active().connect("companion");
		const setBeforeAgent = (handler: () => Promise<void>) => {
			value.controls.beforeAgent = handler;
		};
		const stopOriginal = await startAgent(value, "Originating CREATE admission", setBeforeAgent);
		const operationId = newOperationId();
		const creating = client.create(request, { operationId });
		const settled = Promise.allSettled([creating]);
		await entered.promise;
		const record = await canonical(value, operationId);
		const recordId = bindingMutationRecordId("create", record.operation);
		await stopOriginal();
		const stopLater = await start(value, setBeforeAgent);
		const append = vi.spyOn(value.runtime.session.sessionManager, "appendCustomEntry");
		value.active().requestReconciliation();
		await completeAutomaticReconciliation(value);
		expect({
			state: record.state,
			references: references(value),
			appends: append.mock.calls,
			operation: await root.locks.probe(root.operationPaths(record.operation).lock),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({ state: "committed", references: [], appends: [], operation: "held", lease: "held" });
		release.resolve();
		const receipt = {
			operationId,
			binding: record.result.binding,
			registry: { status: "pending", recordId, reason: "stale-branch" },
		};
		await expect(settled).resolves.toStrictEqual([{ status: "fulfilled", value: receipt }]);
		await expect(client.reconcile(operationId)).resolves.toStrictEqual({
			operationId,
			origin: record.origin,
			requestDigest: record.requestDigest,
			status: "committed",
			kind: "create",
			receipt: { ...receipt, registry: { status: "recorded", recordId, persistence: "session-managed" } },
		});
		expect(append).toHaveBeenCalledExactlyOnceWith(BINDING_MUTATION_REFERENCE_TYPE, {
			schemaVersion: 1,
			kind: "create",
			operation: record.operation,
			recordId,
		});
		await stopLater();
		await value.runtime.dispose();
		expect({
			operation: await root.locks.probe(root.operationPaths(record.operation).lock),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			errors: value.errors,
			diagnostics: value.diagnostics,
		}).toStrictEqual({ operation: "free", lease: "free", errors: [], diagnostics: [] });
	});

	it("keeps the canonical winning admission while an identical later-origin call also drains", async () => {
		vi.useFakeTimers();
		const gate = namespaceCloseBarrier();
		releases.push(() => {
			gate.release.resolve();
		});
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const value = await fixture({
			store: {
				locks: committedCreateDrain(
					() => {
						entered.resolve();
					},
					release.promise,
					gate.locks,
				),
			},
		});
		const root = activeRoot(value);
		const manager = value.runtime.session.sessionManager;
		const client = value.active().connect("companion");
		const stopOriginal = await startAgent(value, "Winning concurrent admission", (handler) => {
			value.controls.beforeAgent = handler;
		});
		const origin = { sessionId: manager.getSessionId(), consumerId: "companion", anchorEntryId: manager.getLeafId() };
		const operationId = newOperationId();
		const first = Promise.allSettled([client.create(request, { operationId })]);
		await entered.promise;
		await stopOriginal();
		manager.appendCustomEntry("Later concurrent anchor", {});
		gate.arm();
		const second = Promise.allSettled([client.create(request, { operationId })]);
		await gate.entered.promise;
		const record = await canonical(value, operationId);
		const recordId = bindingMutationRecordId("create", record.operation);
		const append = vi.spyOn(manager, "appendCustomEntry");
		const recording = vi.spyOn(PiBindingMutationRegistryAppend.prototype, "record");
		value.active().requestReconciliation();
		await completeAutomaticReconciliation(value);
		expect({
			origin: record.origin,
			state: record.state,
			references: references(value),
			appends: append.mock.calls,
			operation: await root.locks.probe(root.operationPaths(record.operation).lock),
			namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({
			origin,
			state: "committed",
			references: [],
			appends: [],
			operation: "held",
			namespace: "free",
			lease: "held",
		});
		const receipt = {
			operationId,
			binding: record.result.binding,
			registry: { status: "pending", recordId, reason: "stale-branch" },
		};
		release.resolve();
		await expect(first).resolves.toStrictEqual([{ status: "fulfilled", value: receipt }]);
		gate.release.resolve();
		const recorded = { ...receipt, registry: { status: "recorded", recordId, persistence: "session-managed" } };
		await expect(second).resolves.toStrictEqual([{ status: "fulfilled", value: recorded }]);
		const operation = await client.operation(operationId);
		await value.runtime.dispose();
		expect({
			operation,
			origins: recording.mock.calls.map((call) => call[1]),
			appends: append.mock.calls,
			fence: await root.locks.probe(root.operationPaths(record.operation).lock),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			errors: value.errors,
			diagnostics: value.diagnostics,
		}).toStrictEqual({
			operation: {
				operationId,
				origin,
				requestDigest: record.requestDigest,
				status: "committed",
				kind: "create",
				receipt: recorded,
			},
			origins: [origin, origin, origin],
			appends: [
				[BINDING_MUTATION_REFERENCE_TYPE, { schemaVersion: 1, kind: "create", operation: record.operation, recordId }],
			],
			fence: "free",
			lease: "free",
			errors: [],
			diagnostics: [],
		});
	});

	it.each([
		{
			admission: "committed reconcile",
			options: {},
			prepare: () => Promise.resolve(),
			original: createOperation,
			readmit: reconcileOperation,
		},
		{
			admission: "committed CREATE replay",
			options: {},
			prepare: () => Promise.resolve(),
			original: createOperation,
			readmit: createOperation,
		},
		{
			admission: "reserved reconcile",
			options: { create: { recordIo: interruptedReservation() } },
			prepare: reserveOperation,
			original: reconcileOperation,
			readmit: reconcileOperation,
		},
	])(
		"preserves fresh $admission retry after the originating CREATE finishes late",
		async ({ options, prepare, original, readmit }) => {
			vi.useFakeTimers();
			const entered = Promise.withResolvers<void>();
			const release = releaseBarrier();
			const value = await fixture({
				...options,
				store: {
					locks: committedCreateDrain(() => {
						entered.resolve();
					}, release.promise),
				},
			});
			const root = activeRoot(value);
			const client = value.active().connect("companion");
			const operationId = newOperationId();
			await prepare(client, operationId);
			const stopOriginal = await startAgent(value, "Older originating admission", (handler) => {
				value.controls.beforeAgent = handler;
			});
			const creating = Promise.allSettled([original(client, operationId)]);
			await entered.promise;
			await stopOriginal();
			const record = await canonical(value, operationId);
			const recordId = bindingMutationRecordId("create", record.operation);
			const cause = new Error("Fresh explicit append unavailable");
			const append = vi.spyOn(value.runtime.session.sessionManager, "appendCustomEntry");
			append.mockImplementationOnce(() => {
				throw cause;
			});
			const fresh = await readmit(client, operationId);
			const base = { operationId, binding: record.result.binding };
			expect({
				fresh,
				references: references(value),
				fence: await root.locks.probe(root.operationPaths(record.operation).lock),
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({
				fresh: { ...base, registry: { status: "pending", recordId, reason: "append-failed" } },
				references: [],
				fence: "held",
				lease: "held",
			});
			release.resolve();
			await expect(creating).resolves.toStrictEqual([
				{ status: "fulfilled", value: { ...base, registry: { status: "pending", recordId, reason: "stale-branch" } } },
			]);
			await completeAutomaticReconciliation(value);
			await expect(client.operation(operationId)).resolves.toStrictEqual({
				operationId,
				origin: record.origin,
				requestDigest: record.requestDigest,
				status: "committed",
				kind: "create",
				receipt: { ...base, registry: { status: "recorded", recordId, persistence: "session-managed" } },
			});
			const entries = references(value).map((entry) => {
				assert.ok(entry.type === "custom");
				return entry.data;
			});
			await value.runtime.dispose();
			expect({
				results: append.mock.results.map((result) => result.type),
				references: entries,
				causes: value.diagnostics.map((error) => error.cause === cause),
				errors: value.errors,
				fence: await root.locks.probe(root.operationPaths(record.operation).lock),
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({
				results: ["throw", "return"],
				references: [{ schemaVersion: 1, kind: "create", operation: record.operation, recordId }],
				causes: [true],
				errors: [],
				fence: "free",
				lease: "free",
			});
		},
	);

	it.each([
		{ admission: "newer disposed", disposeNewer: true, abortOlderBefore: false, abortOlderAfter: false },
		{
			admission: "older cancelled before completion",
			disposeNewer: false,
			abortOlderBefore: true,
			abortOlderAfter: false,
		},
		{
			admission: "older cancelled after failed append",
			disposeNewer: false,
			abortOlderBefore: false,
			abortOlderAfter: true,
		},
	])("orders committed replay admission by invocation with $admission", replayAdmission);

	async function replayAdmission({
		disposeNewer,
		abortOlderBefore,
		abortOlderAfter,
	}: Readonly<{
		disposeNewer: boolean;
		abortOlderBefore: boolean;
		abortOlderAfter: boolean;
	}>) {
		vi.useFakeTimers();
		const gate = namespaceCloseBarrier();
		releases.push(() => {
			gate.release.resolve();
		});
		const value = await fixture({ store: { locks: gate.locks } });
		const root = activeRoot(value);
		const older = value.active().connect("companion");
		const newer = value.active().connect("companion");
		const caller = new AbortController();
		const append = vi.spyOn(value.runtime.session.sessionManager, "appendCustomEntry");
		const initial = new Error("Initial append unavailable");
		append.mockImplementationOnce(() => {
			throw initial;
		});
		const operationId = newOperationId();
		const receipt = await older.create(request, { operationId });
		const record = await canonical(value, operationId);
		gate.arm();
		const replay = Promise.allSettled([older.create(request, { operationId, signal: caller.signal })]);
		await gate.entered.promise;
		const newerFailure = new Error("Newer explicit append unavailable");
		append.mockImplementationOnce(() => {
			throw newerFailure;
		});
		const fresh = await newer.reconcile(operationId);
		await expect(
			value
				.active()
				.connect("companion")
				.create({ ...request, title: "Conflicting request" }, { operationId }),
		).rejects.toBeInstanceOf(BindingCreateConflictError);
		const cancelNewer = () => {
			if (disposeNewer) {
				newer.dispose();
			}
		};
		const cancelOlder = (cancel: boolean) => {
			if (cancel) {
				caller.abort();
			}
		};
		cancelNewer();
		cancelOlder(abortOlderBefore);
		const late = new Error("Late replay append unavailable");
		const failLate = () => {
			if (!abortOlderBefore) {
				append.mockImplementationOnce(() => {
					throw late;
				});
			}
		};
		failLate();
		gate.release.resolve();
		await expect(replay).resolves.toStrictEqual([
			{
				status: "fulfilled",
				value: {
					...receipt,
					registry: {
						status: "pending",
						recordId: receipt.registry.recordId,
						reason: abortOlderBefore ? "stale-branch" : "append-failed",
					},
				},
			},
		]);
		cancelOlder(abortOlderAfter);
		await completeAutomaticReconciliation(value);
		const current = value.active().connect("companion");
		const operation = await current.operation(operationId);
		await value.runtime.dispose();
		expect({
			fresh,
			operation,
			canonical: await canonical(value, operationId),
			results: append.mock.results.map((result) => result.type),
			causes: value.diagnostics.map((error) => error.cause),
			entries: references(value).flatMap((entry) => (entry.type === "custom" ? [entry.data] : [])),
			errors: value.errors,
			namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({
			fresh: {
				operationId,
				origin: record.origin,
				requestDigest: record.requestDigest,
				status: "committed",
				kind: "create",
				receipt,
			},
			operation: {
				operationId,
				origin: record.origin,
				requestDigest: record.requestDigest,
				status: "committed",
				kind: "create",
				receipt: {
					...receipt,
					registry: disposeNewer
						? { status: "pending", recordId: receipt.registry.recordId, reason: "unrecorded" }
						: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
				},
			},
			canonical: record,
			results: ["throw", "throw", ...(abortOlderBefore ? [] : ["throw"]), ...(disposeNewer ? [] : ["return"])],
			causes: [initial, newerFailure, ...(abortOlderBefore ? [] : [late])],
			entries: disposeNewer
				? []
				: [{ schemaVersion: 1, kind: "create", operation: record.operation, recordId: receipt.registry.recordId }],
			errors: [],
			namespace: "free",
			lease: "free",
		});
	}

	it.each(["independent", "automatic"] as const)(
		"resumes the same reserved CREATE after %s compatible recording",
		async (source) => {
			vi.useFakeTimers();
			const { actual, expected } = await concurrentRecording(source);
			expect(actual).toStrictEqual(expected);
		},
	);

	it("does not replace a newer cancelled run with an older unaborted CREATE completion", async () => {
		vi.useFakeTimers();
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const value = await fixture({
			store: {
				locks: committedCreateDrain(() => {
					entered.resolve();
				}, release.promise),
			},
		});
		const root = activeRoot(value);
		const client = value.active().connect("companion");
		const setBeforeAgent = (handler: () => Promise<void>) => {
			value.controls.beforeAgent = handler;
		};
		const older = await openAgent(value, "Older unaborted run", setBeforeAgent);
		const create = vi.spyOn(value.service(), "create");
		const operationId = newOperationId();
		const creating = Promise.allSettled([client.create(request, { operationId })]);
		await entered.promise;
		const finished = await older.finish();
		const newer = await openAgent(value, "Newer cancelled explicit run", setBeforeAgent);
		const reconcile = vi.spyOn(value.service(), "reconcile");
		const freshCause = new Error("Newer run append unavailable");
		const lateCause = new Error("Older completion append unavailable");
		const append = vi.spyOn(value.runtime.session.sessionManager, "appendCustomEntry");
		append.mockImplementationOnce(() => {
			throw freshCause;
		});
		const fresh = await client.reconcile(operationId);
		const record = await canonical(value, operationId);
		const recordId = bindingMutationRecordId("create", record.operation);
		const base = { operationId, binding: record.result.binding };
		await newer.abort();
		const admissions = {
			older: create.mock.calls[0]?.[0].signal.aborted,
			newer: reconcile.mock.calls[0]?.[0].signal.aborted,
		};
		expect({
			finished,
			admissions,
			fresh,
			fence: await root.locks.probe(root.operationPaths(record.operation).lock),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({
			finished: [{ status: "fulfilled", value: undefined }],
			admissions: { older: false, newer: true },
			fresh: {
				operationId,
				origin: record.origin,
				requestDigest: record.requestDigest,
				status: "committed",
				kind: "create",
				receipt: { ...base, registry: { status: "pending", recordId, reason: "append-failed" } },
			},
			fence: "held",
			lease: "held",
		});
		append.mockImplementationOnce(() => {
			throw lateCause;
		});
		release.resolve();
		await expect(creating).resolves.toStrictEqual([
			{ status: "fulfilled", value: { ...base, registry: { status: "pending", recordId, reason: "append-failed" } } },
		]);
		await completeAutomaticReconciliation(value);
		expect({
			operation: await client.operation(operationId),
			results: append.mock.results.map((result) => result.type),
			references: references(value),
		}).toStrictEqual({
			operation: {
				operationId,
				origin: record.origin,
				requestDigest: record.requestDigest,
				status: "committed",
				kind: "create",
				receipt: { ...base, registry: { status: "pending", recordId, reason: "unrecorded" } },
			},
			results: ["throw", "throw"],
			references: [],
		});
		const recovered = await client.reconcile(operationId);
		await value.runtime.dispose();
		expect({
			recovered,
			results: append.mock.results.map((result) => result.type),
			causes: value.diagnostics.map((error, index) => error.cause === [freshCause, lateCause][index]),
			errors: value.errors,
			fence: await root.locks.probe(root.operationPaths(record.operation).lock),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({
			recovered: {
				operationId,
				origin: record.origin,
				requestDigest: record.requestDigest,
				status: "committed",
				kind: "create",
				receipt: { ...base, registry: { status: "recorded", recordId, persistence: "session-managed" } },
			},
			results: ["throw", "throw", "return"],
			causes: [true, true],
			errors: [],
			fence: "free",
			lease: "free",
		});
	});

	it("refuses a cross-branch inventory while an earlier SDK tree handler delays revocation", async () => {
		vi.useFakeTimers();
		const gate = namespaceCloseBarrier();
		releases.push(() => {
			gate.release.resolve();
		});
		const value = await fixture({ store: { locks: gate.locks } });
		const root = activeRoot(value);
		const manager = value.runtime.session.sessionManager;
		const common = manager.appendCustomEntry("Inventory common", {});
		manager.appendCustomEntry("Inventory left", {});
		const left = await value.active().connect("companion").create(request, { operationId: newOperationId() });
		const leftLeaf = manager.getLeafId();
		assert.ok(leftLeaf !== null);
		await value.runtime.session.navigateTree(common);
		const rightLeaf = manager.appendCustomEntry("Inventory right", {});
		const rightClient = value.active().connect("companion");
		const append = vi.spyOn(manager, "appendCustomEntry");
		append.mockImplementationOnce(() => {
			throw new Error("Keep right CREATE unrecorded");
		});
		const right = await rightClient.create(request, { operationId: newOperationId() });
		const rightRecord = await canonical(value, right.operationId);
		const rightInventory = await rightClient.bindings();
		await value.runtime.session.navigateTree(leftLeaf);
		const client = value.active().connect("companion");
		const leftInventory = await client.bindings();
		value.controls.cancel = true;
		const cancelled = await value.runtime.session.navigateTree(rightLeaf);
		value.controls.cancel = false;
		const operations = await client.operations();
		expect({
			rightInventory,
			leftInventory,
			cancelled: cancelled.cancelled,
			usable: !client.signal.aborted,
			afterCancel: await client.bindings(),
			operationIds: new Set(operations.map((operation) => operation.operationId)),
		}).toStrictEqual({
			rightInventory: [right.binding],
			leftInventory: [left.binding],
			cancelled: true,
			usable: true,
			afterCancel: [left.binding],
			operationIds: new Set([left.operationId, right.operationId]),
		});
		append.mockClear();
		gate.arm();
		const reconciliation = Promise.allSettled([client.reconcile(right.operationId)]);
		await gate.entered.promise;
		await expect(root.locks.probe(join(root.paths.locks, "operations.lock"))).resolves.toBe("free");
		const scanEntered = Promise.withResolvers<void>();
		const scanRelease = releaseBarrier();
		const projector = value.projector();
		const realProject = projector.project.bind(projector);
		const project = vi.spyOn(projector, "project");
		project.mockImplementationOnce(async (branch, scope) => {
			const projected = await realProject(branch, scope);
			const directory = vi.spyOn(PublicationNamespace.prototype, "directory");
			directory.mockImplementationOnce(async function inventoryScan(this: PublicationNamespace) {
				directory.mockRestore();
				const opened = await this.directory();
				scanEntered.resolve();
				await scanRelease.promise;
				return opened;
			});
			return projected;
		});
		const inventory = Promise.allSettled([client.bindings()]);
		await scanEntered.promise;
		const treeEntered = Promise.withResolvers<void>();
		const treeRelease = releaseBarrier();
		value.controls.tree = async () => {
			treeEntered.resolve();
			await treeRelease.promise;
		};
		const navigation = value.runtime.session.navigateTree(rightLeaf);
		await treeEntered.promise;
		const beforeRevocation = client.signal.aborted;
		gate.release.resolve();
		const reconciled = await reconciliation;
		scanRelease.resolve();
		const inventoried = await inventory;
		expect({ beforeRevocation, inventoried, reconciled }).toStrictEqual({
			beforeRevocation: false,
			inventoried: [{ status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") }],
			reconciled: [{ status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") }],
		});
		for (const result of [...inventoried, ...reconciled]) {
			assert.ok(result.status === "rejected");
			const failure: unknown = result.reason;
			assert.ok(failure instanceof AuthoringAdmissionError);
			assert.equal(failure.reason, "stale_runtime");
		}
		treeRelease.resolve();
		await navigation;
		const current = value.active().connect("companion");
		expect({
			revoked: client.signal.aborted,
			bindings: await current.bindings(),
			operation: await current.operation(right.operationId),
			appends: append.mock.calls,
			references: references(value),
			errors: value.errors,
		}).toStrictEqual({
			revoked: true,
			bindings: [right.binding],
			operation: {
				operationId: right.operationId,
				origin: rightRecord.origin,
				requestDigest: rightRecord.requestDigest,
				status: "committed",
				kind: "create",
				receipt: { ...right, registry: { status: "pending", recordId: right.registry.recordId, reason: "unrecorded" } },
			},
			appends: [],
			references: [],
			errors: [],
		});
		await value.runtime.dispose();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("reports truthful absence before an attempt and after an append failure without inspection appends", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const root = value.roots.at(-1);
		assert.ok(root);
		const manager = value.runtime.session.sessionManager;
		const client = value.active().connect("companion");
		const operationId = newOperationId();
		const anchor = manager.appendCustomEntry("inspection anchor", {});
		const origin = { sessionId: manager.getSessionId(), consumerId: "companion", anchorEntryId: anchor };
		await root.run((scope) =>
			new BindingCreates(root, { validate: () => true, consume: () => {} }).create(
				{ operationId, origin, workspaceId: "workspace", request },
				scope,
			),
		);
		const append = vi.spyOn(manager, "appendCustomEntry");
		const absent = await client.operation(operationId);
		assert.ok(absent.status === "committed");
		assert.ok(absent.kind === "create");
		expect(absent.receipt.registry).toStrictEqual({
			status: "pending",
			recordId: absent.receipt.registry.recordId,
			reason: "unrecorded",
		});
		append.mockImplementationOnce(() => {
			throw new Error("Actual append unavailable");
		});
		const pending = await client.reconcile(operationId);
		assert.ok(pending.status === "committed");
		assert.ok(pending.kind === "create");
		expect(pending.receipt.registry).toStrictEqual({
			status: "pending",
			recordId: absent.receipt.registry.recordId,
			reason: "append-failed",
		});
		const inspected = await client.operation(operationId);
		expect(inspected).toStrictEqual(absent);
		expect(append).toHaveBeenCalledExactlyOnceWith(BINDING_MUTATION_REFERENCE_TYPE, expect.any(Object));
	});

	it("preserves typed append diagnostics and isolates diagnostic consumer failure from the receipt", async () => {
		vi.useFakeTimers();
		const value = await fixture({
			onDiagnostic: () => {
				throw new Error("Diagnostic consumer failed");
			},
		});
		const client = value.active().connect("companion");
		const cause = new Error("Actual SDK append failed");
		vi.spyOn(value.runtime.session.sessionManager, "appendCustomEntry").mockImplementationOnce(() => {
			throw cause;
		});
		const receipt = await client.create(request, { operationId: newOperationId() });
		expect(receipt.registry).toStrictEqual({
			status: "pending",
			recordId: receipt.registry.recordId,
			reason: "append-failed",
		});
		const [diagnostic] = value.diagnostics;
		assert.ok(diagnostic instanceof PiRegistryAttemptError);
		expect({ stage: diagnostic.stage, cause: diagnostic.cause === cause }).toStrictEqual({
			stage: "append",
			cause: true,
		});
		const fresh = await client.reconcile(receipt.operationId);
		assert.ok(fresh.status === "committed");
		assert.ok(fresh.kind === "create");
		expect(fresh.receipt.registry).toStrictEqual({
			status: "recorded",
			recordId: receipt.registry.recordId,
			persistence: "session-managed",
		});
	});

	it("forwards the identical scheduler failure through an isolated diagnostic callback", async () => {
		vi.useFakeTimers();
		const reported = Promise.withResolvers<Readonly<Error>>();
		const value = await fixture({
			onDiagnostic: (error) => {
				reported.resolve(error);
				return Promise.reject(new Error("Diagnostic rejection"));
			},
		});
		const cause = new Error("Namespace read unavailable");
		vi.spyOn(PublicationNamespace.prototype, "directory").mockRejectedValueOnce(cause);
		await vi.advanceTimersByTimeAsync(0);
		await expect(reported.promise).resolves.toBe(cause);
		expect(value.diagnostics).toStrictEqual([cause]);
	});

	it("drains a held native record read after a sibling failure before releasing the namespace fence and lease", async () => {
		vi.useFakeTimers();
		const value = await fixture();
		const root = activeRoot(value);
		const client = value.active().connect("companion");
		await client.create(request, { operationId: newOperationId() });
		const second = await client.create(request, { operationId: newOperationId() });
		const record = await canonical(value, second.operationId);
		const held = Promise.withResolvers<void>();
		const failed = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const cause = new Error("Sibling read failed");
		const read = vi.spyOn(PublicationNamespace.prototype, "readName");
		read.mockImplementationOnce(async () => {
			await held.promise;
			failed.resolve();
			throw cause;
		});
		read.mockImplementationOnce(async () => {
			const handle = await open(root.operationPaths(record.operation).record, "r");
			held.resolve();
			await release.promise;
			await handle.close();
			return record;
		});
		const operation = Promise.allSettled([client.operations()]);
		await failed.promise;
		const revoked = Promise.withResolvers<void>();
		client.signal.addEventListener(
			"abort",
			() => {
				revoked.resolve();
			},
			{ once: true },
		);
		const closing = Promise.allSettled([value.runtime.dispose()]);
		await revoked.promise;
		expect({
			namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({ namespace: "held", lease: "held" });
		release.resolve();
		const [result] = await operation;
		assert.ok(result?.status === "rejected");
		const failure: unknown = result.reason;
		expect(failure).toBe(cause);
		await closing;
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("preserves primary and cleanup error identities when native namespace close throws synchronously", async () => {
		vi.useFakeTimers();
		const primary = new Error("Primary read failure");
		const cleanup = new Error("Synchronous close failure");
		const fault = synchronousNamespaceCloseFailure(cleanup);
		const value = await fixture({ store: { locks: fault.locks } });
		fault.arm();
		vi.spyOn(PublicationNamespace.prototype, "directory").mockRejectedValueOnce(primary);
		const [result] = await Promise.allSettled([value.active().connect("companion").operations()]);
		assert.ok(result?.status === "rejected");
		const failure: unknown = result.reason;
		assert.ok(failure instanceof AggregateError);
		const errors: readonly unknown[] = failure.errors;
		expect({
			primary: errors[0] === primary,
			cleanup: errors[1] === cleanup,
			cause: failure.cause === primary,
			count: errors.length,
		}).toStrictEqual({ primary: true, cleanup: true, cause: true, count: 2 });
	});

	it("records the canonical winning origin for concurrent same-ID calls admitted at different anchors", async () => {
		vi.useFakeTimers();
		const gate = namespaceCloseBarrier(2);
		releases.push(() => {
			gate.release.resolve();
		});
		const value = await fixture({ store: { locks: gate.locks } });
		const manager = value.runtime.session.sessionManager;
		manager.appendCustomEntry("first anchor", {});
		const client = value.active().connect("companion");
		const operationId = newOperationId();
		const recording = vi.spyOn(PiBindingMutationRegistryAppend.prototype, "record");
		gate.arm();
		const first = client.create(request, { operationId });
		manager.appendCustomEntry("second anchor", {});
		const second = client.create(request, { operationId });
		const settled = Promise.all([first, second]);
		await gate.entered.promise;
		gate.release.resolve();
		const receipts = await settled;
		const record = await canonical(value, operationId);
		expect(receipts[0]).toStrictEqual(receipts[1]);
		expect(recording.mock.calls.map((call) => call[1])).toStrictEqual([record.origin, record.origin]);
		expect(references(value)).toHaveLength(1);
	});

	it("returns its drained canonical CREATE receipt when synchronous SDK disposal invalidates adapter construction", async () => {
		vi.useFakeTimers();
		const entered = Promise.withResolvers<void>();
		const release = releaseBarrier();
		const contexts = vi.spyOn(ExtensionRunner.prototype, "createContext");
		const value = await fixture({
			store: {
				locks: committedCreateDrain(() => {
					entered.resolve();
				}, release.promise),
			},
		});
		const signalReads = contexts.mock.results.map((result) => {
			assert.ok(result.type === "return");
			return vi.spyOn(result.value, "signal", "get");
		});
		contexts.mockRestore();
		const root = activeRoot(value);
		const client = value.active().connect("companion");
		const operationId = newOperationId();
		const creating = Promise.allSettled([client.create(request, { operationId })]);
		await entered.promise;
		const record = await canonical(value, operationId);
		value.runtime.session.dispose();
		expect({
			state: record.state,
			revoked: client.signal.aborted,
			operation: await root.locks.probe(root.operationPaths(record.operation).lock),
			namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({ state: "committed", revoked: false, operation: "held", namespace: "free", lease: "held" });
		release.resolve();
		const outcome = await creating;
		const failedRead = signalReads.flatMap((read) => read.mock.results).find((result) => result.type === "throw");
		assert.ok(failedRead?.type === "throw");
		const cause: unknown = failedRead.value;
		assert.ok(cause instanceof Error);
		const diagnostic = value.diagnostics.find((error) => error instanceof PiRegistryAttemptError);
		expect({
			outcome,
			diagnostics: value.diagnostics,
			stage: diagnostic?.stage,
			originalCause: diagnostic?.cause === cause,
			revoked: client.signal.aborted,
			operation: await root.locks.probe(root.operationPaths(record.operation).lock),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			references: references(value),
		}).toStrictEqual({
			outcome: [
				{
					status: "fulfilled",
					value: {
						operationId,
						binding: record.result.binding,
						registry: {
							status: "pending",
							recordId: bindingMutationRecordId("create", record.operation),
							reason: "stale-branch",
						},
					},
				},
			],
			diagnostics: [new PiRegistryAttemptError("validate", cause)],
			stage: "validate",
			originalCause: true,
			revoked: false,
			operation: "free",
			lease: "held",
			references: [],
		});
		await value.runtime.dispose();
		expect({
			revoked: client.signal.aborted,
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			errors: value.errors,
		}).toStrictEqual({ revoked: true, lease: "free", errors: [] });
	});

	it("retains canonical committed metadata when subsequent namespace reads fail", async () => {
		vi.useFakeTimers();
		const readFailure = new Error("Later namespace read failed");
		const value = await fixture({
			create: {
				rename: (source, destination) => {
					nodeAtomicMetadataIo.rename(source, destination);
					vi.spyOn(PublicationNamespace.prototype, "read").mockRejectedValue(readFailure);
				},
			},
		});
		const client = value.active().connect("companion");
		const receipt = await client.create(request, { operationId: newOperationId() });
		const record = await canonical(value, receipt.operationId);
		expect(receipt).toStrictEqual({
			operationId: record.operation.operationId,
			binding: record.result.binding,
			registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
		});
		await expect(client.operation(receipt.operationId)).rejects.toBe(readFailure);
	});

	it("rejects native signal prototype lookalikes synchronously with a typed cause before admission", async () => {
		const value = await fixture();
		const client = value.active().connect("companion");
		const run = vi.spyOn(activeRoot(value), "run");
		const signal: unknown = Object.create(AbortSignal.prototype);
		let failure: unknown = new Error("Expected synchronous input rejection");
		try {
			void client.create(request, { operationId: newOperationId(), signal });
		} catch (error) {
			failure = error;
		}
		assert.ok(failure instanceof InputValidationError);
		expect(failure.cause).toBeInstanceOf(TypeError);
		expect(run).not.toHaveBeenCalled();
	});
});
