import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { PublicationReceipt } from "../../src/api/types.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { DraftDirectoryLimitError } from "../../src/domain/draft.ts";
import { DEFAULT_FILE_INPUT_LIMITS, OwnedFiles } from "../../src/domain/owned-files.ts";
import {
	decodePublicationRecord,
	PublicationConflictError,
	publicationRecordId,
} from "../../src/domain/publication.ts";
import { BINDING_MUTATION_REFERENCE_TYPE, bindingMutationRecordId } from "../../src/pi/binding-mutation-registry.ts";
import { PUBLICATION_REFERENCE_TYPE } from "../../src/pi/publication-registry.ts";
import {
	AuthoringAdmissionError,
	AuthoringCallCancelledError,
	AuthoringService,
} from "../../src/service/authoring-service.ts";
import type { AuthoringContext } from "../../src/service/authoring-service.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { errorCause, LockCancelledError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { LibraryBundleEvidenceError } from "../../src/storage/library-bundles.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { loadFixtureLibraries } from "../service/fixture-libraries.ts";
import { CatalogueReceipt } from "../storage/catalogue-receipt-fixture.ts";
import { observePublications } from "../storage/publication-evidence.ts";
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
function filesRequest(binding: { readonly id: string; readonly generation: string }) {
	return {
		bindingId: binding.id,
		expectedBindingGeneration: binding.generation,
		versionDescription: "Publication",
		source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Published</h1>" } }] },
	};
}
async function fixture(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const host = await authoringRuntimeFixture({
		...options,
		create: { loadLibraries: loadFixtureLibraries, ...options.create },
	});
	fixtures.push(host);
	host.runtime.session.sessionManager.appendCustomEntry("Publication anchor", {});
	const client = host.active().connect("publication-consumer");
	const created = await client.create(
		{ format: "html", title: "Original", description: "Description", feedback: "consumer" },
		{ operationId: newOperationId() },
	);
	const [root] = host.roots;
	assert.ok(root && created.binding.draft);
	return { host, client, created, root, draft: created.binding.draft };
}

async function completePublication(pending: Promise<PublicationReceipt>, complete: () => void) {
	const receipt = await pending;
	complete();
	return receipt;
}

async function verifyPublicationReplay(kind: "files" | "draft") {
	const { host, client, created, root, draft } = await fixture();
	await writeFile(join(draft.directory, draft.entryFile), "<h1>Published</h1>");
	const operationId = newOperationId();
	const request = {
		bindingId: created.binding.id,
		expectedBindingGeneration: created.binding.generation,
		versionDescription: "First",
		title: "Published",
		source:
			kind === "files"
				? { kind, files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Published</h1>" } }] }
				: { kind, draftId: draft.id },
	};
	const receipt = await client.publish(request, { operationId });
	const manager = host.runtime.session.sessionManager;
	const key = {
		storageId: root.identity.storageId,
		sessionId: manager.getSessionId(),
		consumerId: "publication-consumer",
		operationId,
	};
	expect(receipt).toStrictEqual({
		operationId,
		binding: { ...created.binding, generation: receipt.binding.generation, selectedVersion: receipt.version.ref },
		version: {
			...receipt.version,
			ref: { artefactId: created.binding.artefactId, version: 1 },
			title: "Published",
			versionDescription: "First",
		},
		registry: { status: "recorded", recordId: publicationRecordId(key), persistence: "session-managed" },
	});
	expect(host.appendCalls.at(-1)).toStrictEqual([
		PUBLICATION_REFERENCE_TYPE,
		{ schemaVersion: 1, kind: "publish", operation: key, recordId: publicationRecordId(key) },
	]);
	const inspection = await client.operation(operationId);
	assert.ok(inspection.status === "committed" && inspection.kind === "publish");
	expect(inspection.receipt).toStrictEqual(receipt);
	manager.appendCustomEntry("Later anchor", {});
	await writeFile(join(draft.directory, draft.entryFile), "<h1>Later edit</h1>");
	const replay = await client.publish(request, { operationId });
	const inspected = await client.operation(operationId);
	const bindings = await client.bindings();
	const dirty = await readFile(join(draft.directory, draft.entryFile), "utf8");
	const projection = await root.run((scope) =>
		host
			.projector()
			.project({ sessionId: manager.getSessionId(), leafId: manager.getLeafId(), entries: manager.getBranch() }, scope),
	);
	expect({
		replay,
		inspected,
		bindings,
		dirty,
		projected: projection.bindings.map((fact) => fact.binding),
	}).toStrictEqual({
		replay: receipt,
		inspected: inspection,
		bindings: [receipt.binding],
		dirty: "<h1>Later edit</h1>",
		projected: [receipt.binding],
	});
}

async function verifyUnpublishedCopyPublication() {
	const { client, created, draft } = await fixture();
	const published = await client.publish(filesRequest(created.binding), { operationId: newOperationId() });
	const copy = await client.attach(
		{ mode: "copy", ref: published.version.ref, feedback: "consumer" },
		{ operationId: newOperationId() },
	);
	assert.ok(copy.binding.draft);
	expect({
		selected: copy.binding.selectedVersion,
		source: copy.binding.draft.sourceVersion,
		sameArtefact: copy.binding.artefactId === created.binding.artefactId,
	}).toStrictEqual({ selected: undefined, source: undefined, sameArtefact: false });
	await writeFile(join(copy.binding.draft.directory, copy.binding.draft.entryFile), "<h1>Copy</h1>");
	const receipt = await client.publish(
		{ ...filesRequest(copy.binding), source: { kind: "draft", draftId: copy.binding.draft.id } },
		{ operationId: newOperationId() },
	);
	expect(receipt.version.ref).toStrictEqual({ artefactId: copy.binding.artefactId, version: 1 });
	await expect(readFile(join(draft.directory, draft.entryFile), "utf8")).resolves.toBe("");
}

async function verifyReportingRecovery(mode: "replay" | "reconcile" | "automatic") {
	vi.useFakeTimers();
	const { host, client, created } = await fixture();
	const request = filesRequest(created.binding);
	const operationId = newOperationId();
	host.controls.appendFailure = new Error("Rejected Pi append");
	const receipt = await client.publish(request, { operationId });
	expect(receipt.registry).toStrictEqual({
		status: "pending",
		recordId: receipt.registry.recordId,
		reason: "append-failed",
	});
	const appends = host.appendCalls.length;
	const inspected = await client.operation(operationId);
	assert.ok(inspected.status === "committed" && inspected.kind === "publish");
	expect(inspected.receipt).toStrictEqual({
		...receipt,
		registry: { status: "pending", recordId: receipt.registry.recordId, reason: "unrecorded" },
	});
	const operations = await client.operations();
	expect({
		listed: operations.find((operation) => operation.operationId === operationId),
		appends: host.appendCalls.length,
		bindings: await client.bindings(),
	}).toStrictEqual({ listed: inspected, appends, bindings: [receipt.binding] });
	await expect(
		client.publish(
			{ ...request, expectedBindingGeneration: receipt.binding.generation, base_version: 1 },
			{ operationId: newOperationId() },
		),
	).rejects.toBeInstanceOf(PublicationConflictError);
	let recovered = receipt;
	if (mode === "replay") {
		recovered = await client.publish(request, { operationId });
	} else if (mode === "reconcile") {
		const reconciled = await client.reconcile(operationId);
		assert.ok(reconciled.status === "committed" && reconciled.kind === "publish");
		recovered = reconciled.receipt;
	} else {
		const completed = Promise.withResolvers<void>();
		const service = host.service();
		const reconcile = service.reconcilePending.bind(service);
		const spy = vi.spyOn(service, "reconcilePending").mockImplementationOnce(async (context) => {
			spy.mockRestore();
			const retry = await reconcile(context);
			completed.resolve();
			return retry;
		});
		host.active().requestReconciliation();
		await vi.advanceTimersByTimeAsync(0);
		await completed.promise;
		const automatic = await client.operation(operationId);
		assert.ok(automatic.status === "committed" && automatic.kind === "publish");
		recovered = automatic.receipt;
	}
	expect({ recovered, appends: host.appendCalls.length }).toStrictEqual({
		recovered: {
			...receipt,
			registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
		},
		appends: appends + 1,
	});
}

async function verifyPublicationDrainage(mode: "cancel" | "shutdown") {
	vi.useFakeTimers();
	const entered = Promise.withResolvers<void>();
	const release = barrier();
	const native = new KernelLocks();
	let locks: KernelLockProvider = native;
	const { host, root, client, created } = await fixture({
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: (path, options) => locks.acquire(path, options),
			},
		},
	});
	locks = committedCreateDrain(
		() => {
			entered.resolve();
		},
		release.promise,
		native,
	);
	const controller = new AbortController();
	const operationId = newOperationId();
	const request = filesRequest(created.binding);
	let completed = false;
	const pending = completePublication(client.publish(request, { operationId, signal: controller.signal }), () => {
		completed = true;
	});
	await entered.promise;
	const [consumed] = await client.bindings();
	assert.ok(consumed);
	expect({ completed, appends: host.appendCalls.length, selected: consumed.selectedVersion }).toStrictEqual({
		completed: false,
		appends: 1,
		selected: { artefactId: created.binding.artefactId, version: 1 },
	});
	await expect(client.publish(request, { operationId: newOperationId() })).rejects.toBeInstanceOf(
		PublicationConflictError,
	);
	await expect(
		client.publish(
			{ ...request, expectedBindingGeneration: consumed.generation, base_version: 1 },
			{ operationId: newOperationId() },
		),
	).rejects.toBeInstanceOf(PublicationConflictError);
	const stop = {
		shutdown: () => host.active().close(),
		cancel: () => {
			controller.abort();
			return Promise.resolve();
		},
	};
	const closing = stop[mode]();
	await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
	release.resolve();
	const receipt = await pending;
	await closing;
	const final = {
		shutdown: async () => ({ lease: await probeRuntimeLease(root.paths.leases, root.leaseId) }),
		cancel: async () => {
			const recovered = await client.reconcile(operationId);
			assert.ok(recovered.status === "committed" && recovered.kind === "publish");
			return { registry: recovered.receipt.registry };
		},
	};
	const expected = {
		shutdown: { lease: "free" },
		cancel: { registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" } },
	};
	expect({ receipt, final: await final[mode]() }).toStrictEqual({
		receipt: {
			...receipt,
			binding: consumed,
			registry: { status: "pending", recordId: receipt.registry.recordId, reason: "stale-branch" },
		},
		final: expected[mode],
	});
}

async function verifyStalePublicationNavigation() {
	const entered = Promise.withResolvers<void>();
	const release = barrier();
	const { host, client, created, root } = await fixture();
	observePublications(root, {
		beforeCommit: () => {
			entered.resolve();
			return release.promise;
		},
	});
	const manager = host.runtime.session.sessionManager;
	const earlier = manager
		.getBranch()
		.find((entry) => entry.type === "custom" && entry.customType === "Publication anchor");
	assert.ok(earlier);
	const pending = client.publish(filesRequest(created.binding), { operationId: newOperationId() });
	await entered.promise;
	manager.branch(earlier.id);
	release.resolve();
	await expect(pending).rejects.toStrictEqual(new PublicationConflictError("generation"));
	expect(() => client.publish(filesRequest(created.binding), { operationId: newOperationId() })).toThrow(
		AuthoringAdmissionError,
	);
	expect(host.appendCalls).toHaveLength(1);
}

async function verifyCommitment(fault: "throw" | "cancel") {
	const controller = new AbortController();
	const { client, created, root } = await fixture();
	observePublications(root, {
		afterCommit: () => {
			if (fault === "cancel") {
				controller.abort();
				return;
			}
			throw new Error("Commit reply lost");
		},
	});
	const receipt = await client.publish(filesRequest(created.binding), {
		operationId: newOperationId(),
		signal: controller.signal,
	});
	expect(receipt.version.ref).toStrictEqual({ artefactId: created.binding.artefactId, version: 1 });
	expect(receipt.registry).toStrictEqual(
		fault === "throw"
			? { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" }
			: { status: "pending", recordId: receipt.registry.recordId, reason: "stale-branch" },
	);
}

async function verifyCanonicalPredecessor(branch: "active" | "inactive" | "abandoned") {
	const entered = Promise.withResolvers<void>();
	const release = barrier();
	const libraries = await loadFixtureLibraries();
	let blocked = false;
	const { host, root, client } = await fixture({
		create: {
			loadLibraries: async () => {
				if (blocked) {
					entered.resolve();
					await release.promise;
				}
				return libraries;
			},
		},
	});
	const seed = await StoreRoot.open(root.path);
	const source = await attachmentSource(seed);
	await seed.close();
	const attached = await client.attach(
		{ mode: "reference", ref: source.first.version.ref, feedback: "consumer" },
		{ operationId: newOperationId() },
	);
	const manager = host.runtime.session.sessionManager;
	const common = manager.getLeafId();
	assert.ok(common !== null);
	const inactive = manager.appendCustomEntry("Inactive predecessor", {});
	manager.branch(common);
	const active = manager.appendCustomEntry("Current publication", {});
	blocked = true;
	const operationId = newOperationId();
	const pending = client.publish(
		{ ...filesRequest(attached.binding), base_version: source.second.version.ref.version },
		{ operationId },
	);
	await entered.promise;
	const predecessor = await root.run((scope) =>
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
					anchorEntryId: branch === "inactive" ? inactive : active,
					bindingId: attached.binding.id,
					bindingGeneration: attached.binding.generation,
				},
				request: {
					bindingId: attached.binding.id,
					expectedBindingGeneration: attached.binding.generation,
					ref: source.second.version.ref,
				},
			},
			scope,
		),
	);
	if (branch === "abandoned") {
		manager.appendCustomEntry(BINDING_MUTATION_REFERENCE_TYPE, {
			schemaVersion: 1,
			kind: "checkout",
			operation: predecessor.operation,
			recordId: bindingMutationRecordId("checkout", predecessor.operation),
		});
		manager.branch(active);
	}
	release.resolve();
	const success = async () => {
		const receipt = await pending;
		expect({ ref: receipt.version.ref, registry: receipt.registry }).toStrictEqual({
			ref: { artefactId: attached.binding.artefactId, version: source.second.version.ref.version + 1 },
			registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
		});
	};
	const outcomes = {
		active: async () => {
			const [outcome] = await Promise.allSettled([pending]);
			assert.ok(outcome.status === "rejected" && outcome.reason instanceof PublicationConflictError);
			expect(outcome.reason.kind).toBe("generation");
		},
		inactive: success,
		abandoned: success,
	};
	await outcomes[branch]();
}

async function verifyNoPostCommitReopen(kind: "files" | "draft") {
	const { client, created, draft, root } = await fixture();
	const beforeRead = vi.fn<() => void>();
	observePublications(root, {
		beforeRead,
		afterCommit: () => {
			beforeRead.mockClear();
			beforeRead.mockImplementation(() => {
				throw new Error("Post-commit operation read is unavailable");
			});
		},
	});
	const receipt = await client.publish(
		{
			...filesRequest(created.binding),
			source: kind === "draft" ? { kind, draftId: draft.id } : filesRequest(created.binding).source,
		},
		{ operationId: newOperationId() },
	);
	expect({ registry: receipt.registry, forbiddenReads: beforeRead.mock.calls }).toStrictEqual({
		registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
		forbiddenReads: [],
	});
}

async function verifyPostCommitNativeFailure(failure: "child" | "release") {
	const entered = Promise.withResolvers<void>();
	const release = barrier();
	const native = new KernelLocks();
	let armed = false;
	let injected = false;
	const { client, created } = await fixture({
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: async (path, options) => {
					const lock = await native.acquire(path, options);
					let target = false;
					return {
						...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
						run: (use, signal) =>
							lock.run(async (scope) => {
								const result = await use(scope);
								if (armed && !injected && path.includes("/operation-")) {
									injected = true;
									target = true;
									void scope.track(async () => {
										entered.resolve();
										await release.promise;
										if (failure === "child") {
											throw new Error("Post-commit native child failed");
										}
									});
								}
								return result;
							}, signal),
						close: async () => {
							await lock.close();
							if (target && failure === "release") {
								throw new Error("Post-commit native release failed");
							}
						},
					};
				},
			},
		},
	});
	armed = true;
	const pending = client.publish(filesRequest(created.binding), { operationId: newOperationId() });
	await entered.promise;
	release.resolve();
	const receipt = await pending;
	expect(receipt.version.ref).toStrictEqual({ artefactId: created.binding.artefactId, version: 1 });
	expect(receipt.registry).toStrictEqual({
		status: "recorded",
		recordId: receipt.registry.recordId,
		persistence: "session-managed",
	});
}

async function verifySealedDraftReconciliation() {
	const { host, client, created, draft, root } = await fixture();
	const interrupted = new Error("Capture reply lost");
	const restore = observePublications(root, {
		afterCapture: () => {
			restore();
			throw interrupted;
		},
	});
	const operationId = newOperationId();
	const request = { ...filesRequest(created.binding), source: { kind: "draft", draftId: draft.id } };
	await writeFile(join(draft.directory, draft.entryFile), "<h1>Reserved source</h1>");
	await expect(client.publish(request, { operationId })).rejects.toBe(interrupted);
	const pending = await client.operation(operationId);
	assert.ok(pending.kind === "publish" && pending.status === "pending");
	expect({ phase: pending.phase, appends: host.appendCalls.length }).toStrictEqual({ phase: "capturing", appends: 1 });
	host.runtime.session.sessionManager.appendCustomEntry("Later reconciliation", {});
	await writeFile(join(draft.directory, draft.entryFile), "<h1>Later draft</h1>");
	const reconciled = await client.reconcile(operationId);
	assert.ok(reconciled.kind === "publish" && reconciled.status === "committed");
	expect({ origin: reconciled.origin, requestDigest: reconciled.requestDigest }).toStrictEqual({
		origin: pending.origin,
		requestDigest: pending.requestDigest,
	});
	expect(reconciled.receipt.registry).toStrictEqual({
		status: "recorded",
		recordId: reconciled.receipt.registry.recordId,
		persistence: "session-managed",
	});
	await expect(client.publish(request, { operationId })).resolves.toStrictEqual(reconciled.receipt);
}

async function verifyOwnedPublicationBytes() {
	const libraries = await loadFixtureLibraries();
	const entered = Promise.withResolvers<void>();
	const release = barrier();
	const { client, root, created } = await fixture({
		create: {
			loadLibraries: async () => {
				entered.resolve();
				await release.promise;
				return libraries;
			},
		},
	});
	const bytes = new TextEncoder().encode("Original bytes");
	const pending = client.publish(
		{
			...filesRequest(created.binding),
			source: {
				kind: "files",
				files: [{ path: "index.html", content: { kind: "bytes", data: bytes } }],
			},
		},
		{ operationId: newOperationId() },
	);
	await entered.promise;
	bytes.fill(0);
	release.resolve();
	const receipt = await pending;
	const stored = join(root.versionPath(receipt.version.ref), "files", "index.html");
	await expect(readFile(stored, "utf8")).resolves.toBe("Original bytes");
}

async function verifyOriginalBundleReplay(kind: "files" | "draft", catalogue: "changed" | "failed") {
	const original = await loadFixtureLibraries();
	const changed = {
		...original,
		files: new OwnedFiles([{ path: "changed.js", content: { kind: "utf8", text: "Changed catalogue" } }]),
	};
	let loads = 0;
	const failure = new Error("Current packaged catalogue is unavailable");
	const { host, client, created, draft } = await fixture({
		create: {
			loadLibraries: () => {
				loads += 1;
				if (loads === 1) {
					return Promise.resolve(original);
				}
				if (catalogue === "failed") {
					throw failure;
				}
				return Promise.resolve(changed);
			},
		},
	});
	const request = {
		...filesRequest(created.binding),
		source: kind === "draft" ? { kind, draftId: draft.id } : filesRequest(created.binding).source,
	};
	const operationId = newOperationId();
	const receipt = await client.publish(request, { operationId });
	const inspection = await client.operation(operationId);
	host.runtime.session.sessionManager.appendCustomEntry("Later catalogue", {});
	await writeFile(join(draft.directory, draft.entryFile), "<h1>Do not recollect</h1>");
	const replay = await client.publish(request, { operationId });
	expect({ replay, inspection: await client.operation(operationId), loads }).toStrictEqual({
		replay: receipt,
		inspection,
		loads: 1,
	});
	await expect(
		client.publish({ ...request, versionDescription: "Conflicting payload" }, { operationId }),
	).rejects.toBeInstanceOf(PublicationConflictError);
	expect(loads).toBe(1);
}

function interruptPublication(root: StoreRoot) {
	const failure = new Error("Publication interrupted before commit");
	const restore = observePublications(root, {
		beforeCommit: () => {
			restore();
			throw failure;
		},
	});
	return failure;
}

async function verifyOriginalBundleRecovery(
	kind: "files" | "draft",
	catalogue: "changed" | "failed",
	recovery: "retry" | "reconcile",
) {
	const original = await loadFixtureLibraries();
	const changed = {
		...original,
		files: new OwnedFiles([{ path: "changed.js", content: { kind: "utf8", text: "Changed catalogue" } }]),
	};
	let loads = 0;

	const failure = new Error("Current catalogue failed");
	const { host, root, client, created, draft } = await fixture({
		create: {
			loadLibraries: () => {
				loads += 1;
				if (loads === 1) {
					return Promise.resolve(original);
				}
				if (catalogue === "failed") {
					throw failure;
				}
				return Promise.resolve(changed);
			},
		},
	});
	const interrupted = interruptPublication(root);

	await writeFile(join(draft.directory, draft.entryFile), "<h1>Sealed original</h1>");
	const operationId = newOperationId();
	const request = {
		...filesRequest(created.binding),
		source: kind === "draft" ? { kind, draftId: draft.id } : filesRequest(created.binding).source,
	};
	await expect(client.publish(request, { operationId })).rejects.toBe(interrupted);
	const pending = await client.operation(operationId);
	assert.ok(pending.status === "pending" && pending.kind === "publish");
	await writeFile(join(draft.directory, draft.entryFile), "<h1>Do not recapture</h1>");
	host.runtime.session.sessionManager.appendCustomEntry("Retry catalogue anchor", {});
	const recover = {
		retry: () => client.publish(request, { operationId }),
		reconcile: async () => {
			const result = await client.reconcile(operationId);
			assert.ok(result.status === "committed" && result.kind === "publish");
			return result.receipt;
		},
	};
	const receipt = await recover[recovery]();
	const recorded = await client.operation(operationId);
	assert.ok(recorded.kind === "publish" && recorded.status === "committed");
	const stored = join(root.versionPath(receipt.version.ref), "files", "index.html");
	expect({
		receipt: recorded.receipt,
		origin: recorded.origin,
		digest: recorded.requestDigest,
		loads,
		content: await readFile(stored, "utf8"),
	}).toStrictEqual({
		receipt,
		origin: pending.origin,
		digest: pending.requestDigest,
		loads: 1,
		content: kind === "draft" ? "<h1>Sealed original</h1>" : "<h1>Published</h1>",
	});
}

async function verifyUnavailableOriginalBundle(kind: "files" | "draft", catalogue: "changed" | "failed" | "matching") {
	const original = await loadFixtureLibraries();
	const changed = {
		...original,
		files: new OwnedFiles([{ path: "changed.js", content: { kind: "utf8", text: "Changed catalogue" } }]),
	};
	const failure = new Error("Current catalogue failed");
	let loads = 0;

	const { host, root, client, created, draft } = await fixture({
		create: {
			loadLibraries: () => {
				loads += 1;
				if (loads === 1 || catalogue === "matching") {
					return Promise.resolve(original);
				}
				if (catalogue === "failed") {
					throw failure;
				}
				return Promise.resolve(changed);
			},
		},
	});
	const interrupted = interruptPublication(root);

	const operationId = newOperationId();
	const request = {
		...filesRequest(created.binding),
		source: kind === "draft" ? { kind, draftId: draft.id } : filesRequest(created.binding).source,
	};
	await expect(client.publish(request, { operationId })).rejects.toBe(interrupted);
	const bundleId = parseCaptureInventory(OwnedFiles.inventoryOf(original.files)).digest;
	await rm(join(root.paths.libraries, bundleId), { recursive: true });
	const before = await client.operation(operationId);
	assert.ok(before.status === "pending" && before.kind === "publish");
	const outcomes = {
		changed: async () => {
			await expect(client.publish(request, { operationId })).rejects.toBeInstanceOf(LibraryBundleEvidenceError);
			expect({ operation: await client.reconcile(operationId), appends: host.appendCalls.length }).toStrictEqual({
				operation: before,
				appends: 1,
			});
		},
		failed: async () => {
			await expect(client.publish(request, { operationId })).rejects.toBe(failure);
			expect({ operation: await client.operation(operationId), appends: host.appendCalls.length }).toStrictEqual({
				operation: before,
				appends: 1,
			});
		},
		matching: async () => {
			const receipt = await client.publish(request, { operationId });
			const operation = await client.operation(operationId);
			assert.ok(operation.status === "committed" && operation.kind === "publish");
			expect({
				receipt: operation.receipt,
				origin: operation.origin,
				digest: operation.requestDigest,
				ref: receipt.version.ref,
			}).toStrictEqual({
				receipt,
				origin: before.origin,
				digest: before.requestDigest,
				ref: { artefactId: created.binding.artefactId, version: 1 },
			});
		},
	};
	await outcomes[catalogue]();
}

async function verifyDamagedOriginalBundle(kind: "files" | "draft", damage: "missing" | "corrupt") {
	const original = await loadFixtureLibraries();
	let loads = 0;
	const { client, root, created, draft, host } = await fixture({
		create: {
			loadLibraries: () => {
				loads += 1;
				return Promise.resolve(original);
			},
		},
	});
	const operationId = newOperationId();
	const request = {
		...filesRequest(created.binding),
		source: kind === "draft" ? { kind, draftId: draft.id } : filesRequest(created.binding).source,
	};
	const receipt = await client.publish(request, { operationId });
	const directory = join(root.paths.libraries, receipt.version.libraryBundleId);
	const damageBundle = {
		missing: () => rm(join(directory, "sealed.json")),
		corrupt: () =>
			writeFile(
				join(directory, "files", OwnedFiles.inventoryOf(original.files)[0]?.path ?? "missing"),
				"Corrupted payload",
			),
	};
	await damageBundle[damage]();
	const appends = structuredClone(host.appendCalls);
	const replay = await client.publish(request, { operationId });
	expect({ replay, loads, appends: host.appendCalls }).toStrictEqual({ replay: receipt, loads: 1, appends });
}

async function verifyDrainedRecordedReplay(failure: "child" | "release") {
	const native = new KernelLocks();
	const state = { armed: false, recorded: false, failures: 0 };
	const cause = new Error("Recorded publication read cleanup failed");
	class ObservedPublication extends AuthoringService {
		override publish(context: AuthoringContext, request: unknown, options: unknown): Promise<PublicationReceipt> {
			return super.publish(
				{
					...context,
					record: (...args) => {
						const registry = context.record(...args);
						if (state.armed && args[1] === "inspect" && registry.status === "recorded") {
							state.recorded = true;
						}
						return registry;
					},
				},
				request,
				options,
			);
		}
	}
	const { client, created, host } = await fixture({
		composition: {
			createService: (root, options) =>
				new ObservedPublication(root, { ...options, loadLibraries: loadFixtureLibraries }),
		},
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: async (path, options) => {
					const lock = await native.acquire(path, options);
					let proved = false;
					return {
						...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
						run: (use, signal) =>
							lock.run(async (scope) => {
								const result = await use(scope);
								proved = path.endsWith("/operations.lock") && state.recorded && state.failures === 0;
								if (proved && failure === "child") {
									state.failures += 1;
									void scope.track(() => Promise.reject(cause));
								}
								return result;
							}, signal),
						close: async () => {
							await lock.close();
							if (proved && failure === "release") {
								state.failures += 1;
								throw cause;
							}
						},
					};
				},
			},
		},
	});
	const request = filesRequest(created.binding);
	const operationId = newOperationId();
	const receipt = await client.publish(request, { operationId });
	const appends = structuredClone(host.appendCalls);
	state.armed = true;
	const replay = await client.publish(request, { operationId });
	expect({ replay, failures: state.failures, appends: host.appendCalls }).toStrictEqual({
		replay: receipt,
		failures: 1,
		appends,
	});
}

async function verifyRecordedReplayDuringBranchAdvance() {
	const reading = Promise.withResolvers<void>();
	const resume = barrier();
	const native = new KernelLocks();
	const state = { retry: false, projected: false, paused: false };
	class ProjectedPublication extends AuthoringService {
		override publish(context: AuthoringContext, request: unknown, options: unknown): Promise<PublicationReceipt> {
			return super.publish(
				{
					...context,
					bindings: async (scope) => {
						const bindings = await context.bindings(scope);
						state.projected = true;
						return bindings;
					},
				},
				request,
				options,
			);
		}
	}
	const { client, root, created, host } = await fixture({
		composition: {
			createService: (store, options) =>
				new ProjectedPublication(store, { ...options, loadLibraries: loadFixtureLibraries }),
		},
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: async (path, options) => {
					const lock = await native.acquire(path, options);
					if (state.retry && state.projected && !state.paused && path.endsWith("/operations.lock")) {
						state.paused = true;
						reading.resolve();
						await resume.promise;
					}
					return lock;
				},
			},
		},
	});
	const request = filesRequest(created.binding);
	const operationId = newOperationId();
	const receipt = await client.publish(request, { operationId });
	await rm(join(root.paths.libraries, receipt.version.libraryBundleId, "sealed.json"));
	const appends = structuredClone(host.appendCalls);
	const [reference] = appends;
	assert.ok(reference?.[0] === BINDING_MUTATION_REFERENCE_TYPE);
	const manager = host.runtime.session.sessionManager;
	state.retry = true;
	state.projected = false;
	const pending = client.publish(request, { operationId });
	await Promise.race([
		reading.promise,
		pending.then(() => {
			throw new Error("Replay returned before the proof read");
		}),
	]);
	const entryId = manager.appendCustomEntry(...reference);
	resume.resolve();
	const replay = await pending;
	expect({ receipt: replay, leaf: manager.getLeafId(), appends: host.appendCalls }).toStrictEqual({
		receipt,
		leaf: entryId,
		appends,
	});
}

async function verifyFingerprintBudgetFallback() {
	const { client, root, created } = await fixture({
		store: { modelLimits: { ...DEFAULT_FILE_INPUT_LIMITS, files: 1601 } },
	});
	const request = filesRequest(created.binding);
	const operationId = newOperationId();
	const receipt = await client.publish(request, { operationId });
	await rm(join(root.paths.libraries, receipt.version.libraryBundleId, "sealed.json"));
	const directory = `${"a".repeat(240)}/${"b".repeat(240)}/${"c".repeat(240)}`;
	const extra = Array.from({ length: 1600 }, (_, index) => ({
		path: `${directory}/${index}.txt`,
		content: { kind: "utf8", text: "" },
	}));
	const expanded = { ...request, source: { kind: "files", files: [...request.source.files, ...extra] } };
	await expect(client.publish(expanded, { operationId })).rejects.toBeInstanceOf(LibraryBundleEvidenceError);
}

async function verifyRecordedLostReply() {
	const { client, root, created, host } = await fixture();
	const restore = observePublications(root, {
		afterCommit: () => {
			restore();
			throw new Error("Commit reply lost");
		},
	});
	const request = filesRequest(created.binding);
	const operationId = newOperationId();
	const key = {
		storageId: root.identity.storageId,
		sessionId: host.runtime.session.sessionManager.getSessionId(),
		consumerId: "publication-consumer",
		operationId,
	};
	const stored = new CatalogueReceipt(root, key);
	const receipt = await client.publish(request, { operationId });
	const before = decodePublicationRecord(stored.read(), key, root.modelLimits);
	expect({ status: receipt.registry.status, state: before.state }).toStrictEqual({
		status: "recorded",
		state: "committed",
	});
	const appends = structuredClone(host.appendCalls);
	const replay = await client.publish(request, { operationId });
	expect({
		replay,
		stored: decodePublicationRecord(stored.read(), key, root.modelLimits),
		appends: host.appendCalls,
	}).toStrictEqual({ replay: receipt, stored: before, appends });
}

async function verifyUnrecordedBundleFallback() {
	vi.useFakeTimers();
	const { client, root, created, host } = await fixture();
	const request = filesRequest(created.binding);
	const operationId = newOperationId();
	host.controls.appendFailure = new Error("Rejected Pi append");
	const receipt = await client.publish(request, { operationId });
	const appends = structuredClone(host.appendCalls);
	await rm(join(root.paths.libraries, receipt.version.libraryBundleId, "sealed.json"));

	await expect(client.publish(request, { operationId })).rejects.toBeInstanceOf(LibraryBundleEvidenceError);
	const operation = await client.operation(operationId);
	assert.ok(operation.kind === "publish" && operation.status === "committed");
	expect({ receipt: operation.receipt, appends: host.appendCalls }).toStrictEqual({
		receipt: { ...receipt, registry: { status: "pending", reason: "unrecorded", recordId: receipt.registry.recordId } },
		appends,
	});
}

async function verifyInexactRecordedReplay(kind: "files" | "draft") {
	const { client, root, created, draft, host } = await fixture();
	const operationId = newOperationId();
	const request = {
		...filesRequest(created.binding),
		source: kind === "draft" ? { kind, draftId: draft.id } : filesRequest(created.binding).source,
	};
	const receipt = await client.publish(request, { operationId });
	const appends = structuredClone(host.appendCalls);
	const changed = { ...request, appData: false };
	await expect(client.publish(changed, { operationId })).rejects.toBeInstanceOf(PublicationConflictError);
	await rm(join(root.paths.libraries, receipt.version.libraryBundleId, "sealed.json"));
	await expect(client.publish(changed, { operationId })).rejects.toBeInstanceOf(LibraryBundleEvidenceError);
	expect(host.appendCalls).toStrictEqual(appends);
}

describe("native Pi authoring publication", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		vi.useRealTimers();
		vi.restoreAllMocks();
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it.each([new Error("Cancelled"), "Cancelled"])(
		"reports caller cancellation before approving a resumed publication with reason %s",
		async (reason) => {
			const { client, created, root } = await fixture();
			const operationId = newOperationId();
			const failure = interruptPublication(root);
			await expect(client.publish(filesRequest(created.binding), { operationId })).rejects.toBe(failure);

			const caller = new AbortController();
			const restore = observePublications(root, {
				beforeCommit: () => {
					caller.abort(reason);
				},
			});
			const [result] = await Promise.allSettled([client.reconcile(operationId, { signal: caller.signal })]);
			restore();
			assert.equal(result?.status, "rejected");
			assert.ok(result.reason instanceof AuthoringCallCancelledError);
			expect(result.reason.cause).toStrictEqual(errorCause(reason));
			const retry = await client.reconcile(operationId);
			expect(retry.status).toBe("committed");
		},
	);

	it.each(["files", "draft"] as const)(
		"publishes %s through a verified Pi reference and preserves its original replay origin",
		async (kind) => {
			await expect(verifyPublicationReplay(kind)).resolves.toBeUndefined();
		},
	);

	it.each([
		{ limit: "entries", directoryLimits: { entries: 2, depth: 1 }, directories: ["one", "two"], maximum: 2, actual: 3 },
		{ limit: "depth", directoryLimits: { entries: 10, depth: 1 }, directories: ["one/two"], maximum: 1, actual: 2 },
	] as const)(
		"preserves the native draft $limit limit diagnostic",
		async ({ limit, directoryLimits, directories, maximum, actual }) => {
			const { client, created, draft } = await fixture({
				create: { publication: { drafts: { directoryLimits } } },
			});
			await Promise.all(directories.map((path) => mkdir(join(draft.directory, path), { recursive: true })));
			const pending = client.publish(
				{
					bindingId: created.binding.id,
					expectedBindingGeneration: created.binding.generation,
					versionDescription: "Bounded draft",
					source: { kind: "draft", draftId: draft.id },
				},
				{ operationId: newOperationId() },
			);
			const diagnostic = new DraftDirectoryLimitError(limit, maximum, actual);
			await expect(pending).rejects.toBeInstanceOf(DraftDirectoryLimitError);
			await expect(pending).rejects.toMatchObject({
				limit: diagnostic.limit,
				maximum: diagnostic.maximum,
				actual: diagnostic.actual,
			});
		},
	);

	it("publishes and reads the current binding without a separate search for siblings in a linear session", async () => {
		vi.useFakeTimers();
		const { host, client, created } = await fixture();
		const entries = vi.spyOn(host.runtime.session.sessionManager, "getEntries");
		const published = await client.publish(filesRequest(created.binding), { operationId: newOperationId() });

		expect({ bindings: await client.bindings(), sessionReads: entries.mock.calls.length }).toStrictEqual({
			bindings: [published.binding],
			sessionReads: 0,
		});
	});

	it("gives an unpublished COPY its own first explicit version", async () => {
		await expect(verifyUnpublishedCopyPublication()).resolves.toBeUndefined();
	});

	it.each(["replay", "reconcile", "automatic"] as const)(
		"inspects without appending and recovers failed reporting through %s",
		async (mode) => {
			await expect(verifyReportingRecovery(mode)).resolves.toBeUndefined();
		},
	);

	it.each(["cancel", "shutdown"] as const)(
		"retains commitment and the lease through native drainage after %s",
		async (mode) => {
			await expect(verifyPublicationDrainage(mode)).resolves.toBeUndefined();
		},
	);

	it("rejects stale navigation before publication commit", async () => {
		await expect(verifyStalePublicationNavigation()).resolves.toBeUndefined();
	});

	it.each(["throw", "cancel"] as const)("returns the committed publication after a post-commit %s", async (fault) => {
		await expect(verifyCommitment(fault)).resolves.toBeUndefined();
	});

	it.each(["active", "inactive", "abandoned"] as const)(
		"checks an exact %s checkout predecessor separately from current publication authority",
		async (branch) => {
			await expect(verifyCanonicalPredecessor(branch)).resolves.toBeUndefined();
		},
	);

	it.each(["files", "draft"] as const)(
		"returns proven %s identity without reopening its operation after commit",
		async (kind) => {
			await expect(verifyNoPostCommitReopen(kind)).resolves.toBeUndefined();
		},
	);

	it.each(["child", "release"] as const)(
		"keeps the committed receipt after a post-commit native %s failure",
		async (failure) => {
			await expect(verifyPostCommitNativeFailure(failure)).resolves.toBeUndefined();
		},
	);

	it("reconciles a sealed draft publication using its canonical selector and origin", async () => {
		await expect(verifySealedDraftReconciliation()).resolves.toBeUndefined();
	});

	it("owns complete file bytes before asynchronous publication admission", async () => {
		await expect(verifyOwnedPublicationBytes()).resolves.toBeUndefined();
	});

	it.each([
		["files", "changed"],
		["files", "failed"],
		["draft", "changed"],
		["draft", "failed"],
	] as const)("replays %s with its original bundle when the current catalogue is %s", async (kind, catalogue) => {
		await expect(verifyOriginalBundleReplay(kind, catalogue)).resolves.toBeUndefined();
	});

	it.each([
		["files", "changed", "retry"],
		["files", "failed", "retry"],
		["draft", "changed", "retry"],
		["draft", "failed", "retry"],
		["files", "changed", "reconcile"],
		["files", "failed", "reconcile"],
		["draft", "changed", "reconcile"],
		["draft", "failed", "reconcile"],
	] as const)(
		"recovers sealed %s using its original bundle with a %s catalogue through %s",
		async (kind, catalogue, recovery) => {
			await expect(verifyOriginalBundleRecovery(kind, catalogue, recovery)).resolves.toBeUndefined();
		},
	);

	it.each([
		["files", "changed"],
		["files", "failed"],
		["files", "matching"],
		["draft", "changed"],
		["draft", "failed"],
		["draft", "matching"],
	] as const)("keeps unavailable original %s resources truthful with a %s catalogue", async (kind, catalogue) => {
		await expect(verifyUnavailableOriginalBundle(kind, catalogue)).resolves.toBeUndefined();
	});

	it("reports stale admission when the client is disposed during publication binding recovery", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { client, created, root } = await fixture();
		afterBindingQuery(root, () => {
			client.dispose();
		});
		const [result] = await Promise.allSettled([
			client.publish(filesRequest(created.binding), { operationId: newOperationId() }),
		]);
		assert.ok(result.status === "rejected");
		expect(result.reason).toStrictEqual(new AuthoringAdmissionError("stale_runtime", { cause: client.signal.reason }));
	});

	it("keeps the typed cancellation for an already-aborted publication call", async () => {
		const { client, created } = await fixture();
		const signal = AbortSignal.abort(new Error("Cancelled before publication"));
		await expect(
			client.publish(filesRequest(created.binding), { operationId: newOperationId(), signal }),
		).rejects.toBeInstanceOf(LockCancelledError);
	});

	it("returns the exact recorded receipt across a compatible Pi registry advance", async () => {
		await expect(verifyRecordedReplayDuringBranchAdvance()).resolves.toBeUndefined();
	});

	it("keeps bundle evidence failure on an inexact retry above the fingerprint budget", async () => {
		await expect(verifyFingerprintBudgetFallback()).resolves.toBeUndefined();
	});

	it("replays a recorded publication after a lost commit reply without another append", async () => {
		await expect(verifyRecordedLostReply()).resolves.toBeUndefined();
	});

	it("leaves committed but unrecorded publication retries on the existing recovery path", async () => {
		await expect(verifyUnrecordedBundleFallback()).resolves.toBeUndefined();
	});

	it.each(["child", "release"] as const)("returns the checked recorded receipt after a %s failure", async (failure) => {
		await expect(verifyDrainedRecordedReplay(failure)).resolves.toBeUndefined();
	});

	it.each(["files", "draft"] as const)("does not shortcut an inexact recorded %s replay", async (kind) => {
		await expect(verifyInexactRecordedReplay(kind)).resolves.toBeUndefined();
	});

	it.each([
		["files", "missing"],
		["files", "corrupt"],
		["draft", "missing"],
		["draft", "corrupt"],
	] as const)("replays an already recorded %s receipt when its original bundle is %s", async (kind, damage) => {
		await expect(verifyDamagedOriginalBundle(kind, damage)).resolves.toBeUndefined();
	});
});
