import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { OperationReceipt } from "../../src/api/types.ts";
import { decodeCopyAttachmentRecord, ownCopyAttachment } from "../../src/domain/copy-attachment.ts";
import type { PiAuthoringComposition } from "../../src/pi/authoring-runtime.ts";
import { bindingMutationRecordId } from "../../src/pi/binding-mutation-registry.ts";
import { AuthoringAdmissionError, AuthoringService } from "../../src/service/authoring-service.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { blockedDraftClose, interruptedReservation } from "../storage/binding-create-fixtures.ts";
import { attachmentSource } from "../storage/reference-attachment-fixtures.ts";
import { authoringRuntimeFixture, committedCreateDrain } from "./authoring-runtime-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];
const releases: (() => void)[] = [];
function barrier() {
	const release = Promise.withResolvers<void>();
	releases.push(() => {
		release.resolve();
	});
	return release;
}
async function fixture(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const host = await authoringRuntimeFixture(options);
	fixtures.push(host);
	const root = host.roots.at(-1);
	assert.ok(root);
	const seed = await StoreRoot.open(root.path);
	try {
		const source = await attachmentSource(seed);
		return { host, root, source, request: { mode: "copy", ref: source.first.version.ref, feedback: "consumer" } };
	} finally {
		await seed.close();
	}
}
function observePass(host: ReadonlyDeep<Fixture>) {
	const complete = Promise.withResolvers<boolean>();
	const service = host.service();
	const reconcilePending = service.reconcilePending.bind(service);
	const spy = vi.spyOn(service, "reconcilePending");
	spy.mockImplementationOnce(async (context) => {
		spy.mockRestore();
		const retry = await reconcilePending(context);
		complete.resolve(retry);
		return retry;
	});
	return complete.promise;
}

function assertAttachment(
	operation: OperationReceipt,
): asserts operation is Extract<OperationReceipt, { status: "committed"; kind: "attach" }> {
	assert.ok(operation.status === "committed" && operation.kind === "attach");
}

function feedbackConsumer(feedback: "consumer" | "pi") {
	return feedback === "consumer" ? { consumerId: "companion" } : {};
}

async function compatibleRecording(kind: "create" | "reference" | "copy" | "automatic") {
	vi.useFakeTimers();
	const entered = Promise.withResolvers<void>();
	const release = barrier();
	let armed = false;
	const blocked = blockedDraftClose(() => {
		entered.resolve();
	}, release.promise);
	const unblocked = blockedDraftClose(() => {}, Promise.resolve());
	const { host, root, request } = await fixture({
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
	const manager = host.runtime.session.sessionManager;
	manager.appendCustomEntry("Original", {});
	const client = host.active().connect("companion");
	if (kind === "automatic") {
		host.controls.appendFailure = new Error("Keep pending");
		await client.attach(request, { operationId: newOperationId() });
	}
	const operationId = newOperationId();
	armed = true;
	const attaching = Promise.allSettled([client.attach(request, { operationId })]);
	await entered.promise;
	const key = {
		storageId: root.identity.storageId,
		sessionId: manager.getSessionId(),
		consumerId: "companion",
		operationId,
	};
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(key).record, "utf8"));
	const reserved = decodeCopyAttachmentRecord(raw, key);
	if (kind === "automatic") {
		const pass = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		await pass;
	} else if (kind === "create") {
		await client.create(
			{ format: "html", title: "Compatible", description: "Progress", feedback: "pi" },
			{ operationId: newOperationId() },
		);
	} else {
		await client.attach({ ...request, mode: kind }, { operationId: newOperationId() });
	}
	const refreshed: unknown[] = [];
	const projector = host.projector();
	const realProject = projector.project.bind(projector);
	const project = vi.spyOn(projector, "project");
	project.mockImplementationOnce(async (branch, scope) => {
		project.mockRestore();
		refreshed.push({
			operation: await root.locks.probe(root.operationPaths(key).lock),
			namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
			binding: await root.locks.probe(join(root.paths.locks, `binding-${reserved.result.binding.id}.lock`)),
			draft: await root.locks.probe(join(root.paths.locks, `draft-${reserved.result.binding.draft.id}.lock`)),
		});
		return realProject(branch, scope);
	});
	release.resolve();
	const [outcome] = await attaching;
	return {
		actual: { outcome, refreshed },
		expected: {
			outcome: {
				status: "fulfilled",
				value: {
					operationId,
					binding: reserved.result.binding,
					registry: {
						status: "recorded",
						recordId: bindingMutationRecordId("attach", key),
						persistence: "session-managed",
					},
				},
			},
			refreshed: [{ operation: "free", namespace: "free", binding: "free", draft: "free" }],
		},
	};
}

describe("live Pi published COPY authoring", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("keeps an injected COPY namespace local to its retained service without replacing reference or native defaults", async () => {
		vi.useFakeTimers();
		const failure = new Error("Only the injected COPY write fails");
		const write = vi.fn<PublicationNamespace["write"]>().mockRejectedValue(failure);
		const createService = vi.fn<NonNullable<PiAuthoringComposition["createService"]>>((root, options) => {
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS, options.recordIo);
			return new AuthoringService(root, options, undefined, {
				read: namespace.read.bind(namespace),
				admit: namespace.admit.bind(namespace),
				write,
			});
		});
		const defaultService = vi.fn<NonNullable<PiAuthoringComposition["createService"]>>(
			(root, options) => new AuthoringService(root, options),
		);
		const createOptions = {};
		const injected = await fixture({ create: createOptions, composition: { createService } });
		const independent = await fixture({ composition: { createService: defaultService } });
		const client = injected.host.active().connect("companion");
		const service = injected.host.service();
		const operationId = newOperationId();
		const anchorEntryId = injected.host.context().sessionManager.getLeafId();
		assert.ok(anchorEntryId !== null);
		const outcomes = await Promise.allSettled([client.attach(injected.request, { operationId })]);
		const [failed] = outcomes;
		assert.ok(failed?.status === "rejected");
		const observedFailure: unknown = failed.reason;
		expect(observedFailure).toBe(failure);
		await injected.host.active().rebuild();
		expect(injected.host.service()).toBe(service);
		const created = await client.create(
			{ format: "html", title: "Independent", description: "Native CREATE", feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const createOperation = await client.operation(created.operationId);
		const referenced = await client.attach(
			{ ...injected.request, mode: "reference" },
			{ operationId: newOperationId() },
		);
		const referenceOperation = await client.operation(referenced.operationId);
		const expectedOperations = [createOperation, referenceOperation]
			.map((operation) => ({
				record: injected.root.operationPaths({
					storageId: injected.root.identity.storageId,
					sessionId: operation.origin.sessionId,
					consumerId: operation.origin.consumerId,
					operationId: operation.operationId,
				}).record,
				receipt: operation,
			}))
			.toSorted((left, right) => left.record.localeCompare(right.record))
			.map(({ receipt }) => receipt);
		const current = independent.host.active().connect("companion");
		const attached = await current.attach(independent.request, { operationId: newOperationId() });
		const attachment = await current.operation(attached.operationId);
		assertAttachment(attachment);
		const [writeCall] = write.mock.calls;
		assert.ok(writeCall);
		const [reservation] = writeCall;
		assert.ok(reservation.kind === "attach");
		expect({
			outcomes,
			serviceCalls: createService.mock.calls,
			defaultCalls: defaultService.mock.calls,
			writes: write.mock.calls,
			created,
			referenced,
			bindings: await client.bindings(),
			operations: await client.operations(),
			attached,
			selected: attached.binding.selectedVersion,
			sourceVersion: attached.binding.draft?.sourceVersion,
			independentBindings: await current.bindings(),
			independentOperations: await current.operations(),
			errors: [injected.host.errors, independent.host.errors],
			diagnostics: [injected.host.diagnostics, independent.host.diagnostics],
		}).toStrictEqual({
			outcomes: [{ status: "rejected", reason: failure }],
			serviceCalls: [[injected.root, createOptions]],
			defaultCalls: [[independent.root, {}]],
			writes: [
				[
					{
						schemaVersion: 1,
						kind: "attach",
						state: "reserved",
						operation: {
							storageId: injected.root.identity.storageId,
							sessionId: injected.host.context().sessionManager.getSessionId(),
							consumerId: "companion",
							operationId,
						},
						origin: {
							sessionId: injected.host.context().sessionManager.getSessionId(),
							consumerId: "companion",
							anchorEntryId,
						},
						workspaceId: "workspace",
						request: injected.request,
						requestDigest: reservation.requestDigest,
						result: reservation.result,
					},
					expect.any(Object),
				],
			],
			created: {
				...created,
				registry: { status: "recorded", recordId: created.registry.recordId, persistence: "session-managed" },
			},
			referenced: {
				...referenced,
				binding: { ...referenced.binding, selectedVersion: injected.request.ref },
				registry: { status: "recorded", recordId: referenced.registry.recordId, persistence: "session-managed" },
			},
			bindings: [created.binding, referenced.binding],
			operations: expectedOperations,
			attached: {
				...attached,
				registry: { status: "recorded", recordId: attached.registry.recordId, persistence: "session-managed" },
			},
			selected: undefined,
			sourceVersion: undefined,
			independentBindings: [attached.binding],
			independentOperations: [attachment],
			errors: [[], []],
			diagnostics: [[], []],
		});
	});

	it.each(["consumer", "pi"] as const)(
		"joins exact immutable contents and canonical metadata with %s feedback",
		async (feedback) => {
			const { host, root, request, source } = await fixture();
			const manager = host.runtime.session.sessionManager;
			const anchor = manager.appendCustomEntry("COPY origin", {});
			const client = host.active().connect("companion");
			const service = vi.spyOn(host.service(), "attach");
			const operationId = newOperationId();
			const input = { ...structuredClone(request), feedback };
			const options = { operationId };
			const attaching = client.attach(input, options);
			Object.assign(input.ref, source.second.version.ref);
			options.operationId = newOperationId();
			const receipt = await attaching;
			const key = {
				storageId: root.identity.storageId,
				sessionId: manager.getSessionId(),
				consumerId: "companion",
				operationId,
			};
			const raw: unknown = JSON.parse(await readFile(root.operationPaths(key).record, "utf8"));
			const record = decodeCopyAttachmentRecord(raw, key);
			const owned = ownCopyAttachment(
				{ operationId, origin: record.origin, workspaceId: record.workspaceId, request: { ...request, feedback } },
				root.identity.storageId,
			);
			assert.ok(receipt.binding.draft);
			const entry = join(receipt.binding.draft.directory, "index.html");
			await expect(readFile(entry, "utf8")).resolves.toBe("<h1>Original immutable version</h1>");
			await writeFile(entry, "Dirty independent COPY");
			manager.appendCustomEntry("Later anchor", {});
			const appendCount = host.appendCalls.length;
			await expect(client.attach({ ...request, feedback }, { operationId })).resolves.toStrictEqual(receipt);
			const inspection = {
				operationId,
				origin: record.origin,
				requestDigest: record.requestDigest,
				status: "committed",
				kind: "attach",
				receipt,
			};
			expect({
				receipt,
				origin: record.origin,
				digest: record.requestDigest,
				metadata: record.result.initialArtefact,
				independent: [
					receipt.binding.artefactId !== request.ref.artefactId,
					receipt.binding.id !== source.first.successorBinding.id,
					receipt.binding.generation !== source.first.successorBinding.generation,
					receipt.binding.draft.id !== source.first.successorBinding.draft?.id,
				],
				selected: receipt.binding.selectedVersion,
				sourceVersion: receipt.binding.draft.sourceVersion,
				operation: await client.operation(operationId),
				operations: await client.operations(),
				bindings: await client.bindings(),
				reconciled: await client.reconcile(operationId),
				appends: host.appendCalls.length - appendCount,
				serviceCalls: service.mock.calls.length,
				dirty: await readFile(entry, "utf8"),
			}).toStrictEqual({
				receipt: {
					operationId,
					binding: {
						...record.result.binding,
						feedback: {
							kind: feedback,
							sessionId: manager.getSessionId(),
							bindingId: receipt.binding.id,
							...feedbackConsumer(feedback),
						},
					},
					registry: {
						status: "recorded",
						recordId: bindingMutationRecordId("attach", key),
						persistence: "session-managed",
					},
				},
				origin: { sessionId: manager.getSessionId(), consumerId: "companion", anchorEntryId: anchor },
				digest: owned.requestDigest,
				metadata: {
					...source.input.initialArtefact,
					workspaceId: record.workspaceId,
					sessionId: manager.getSessionId(),
				},
				independent: [true, true, true, true],
				selected: undefined,
				sourceVersion: undefined,
				operation: inspection,
				operations: [inspection],
				bindings: [receipt.binding],
				reconciled: inspection,
				appends: 0,
				serviceCalls: 2,
				dirty: "Dirty independent COPY",
			});
		},
	);

	it("reconciles the original reserved COPY after anchor advancement", async () => {
		const { host, root, request } = await fixture({ create: { recordIo: interruptedReservation() } });
		const manager = host.runtime.session.sessionManager;
		manager.appendCustomEntry("Original", {});
		const client = host.active().connect("companion");
		const operationId = newOperationId();
		await expect(client.attach(request, { operationId })).rejects.toBeInstanceOf(AtomicFileError);
		const key = {
			storageId: root.identity.storageId,
			sessionId: manager.getSessionId(),
			consumerId: "companion",
			operationId,
		};
		const raw: unknown = JSON.parse(await readFile(root.operationPaths(key).record, "utf8"));
		const reserved = decodeCopyAttachmentRecord(raw, key);
		manager.appendCustomEntry("Later", {});
		await expect(client.operation(operationId)).resolves.toStrictEqual({
			operationId,
			origin: reserved.origin,
			requestDigest: reserved.requestDigest,
			status: "pending",
			kind: "attach",
			phase: "recovering",
		});
		await expect(client.reconcile(operationId)).resolves.toStrictEqual({
			operationId,
			origin: reserved.origin,
			requestDigest: reserved.requestDigest,
			status: "committed",
			kind: "attach",
			receipt: {
				operationId,
				binding: reserved.result.binding,
				registry: {
					status: "recorded",
					recordId: bindingMutationRecordId("attach", key),
					persistence: "session-managed",
				},
			},
		});
	});

	it.each(["create", "reference", "copy", "automatic"] as const)(
		"refreshes compatible %s progress after native mutation fences drain",
		async (kind) => {
			const { actual, expected } = await compatibleRecording(kind);
			expect(actual).toStrictEqual(expected);
		},
	);

	it("inspects inactive COPY origins without appending or granting sibling reconciliation", async () => {
		const { host, request } = await fixture();
		const manager = host.runtime.session.sessionManager;
		const common = manager.appendCustomEntry("Common", {});
		manager.appendCustomEntry("Original", {});
		const client = host.active().connect("companion");
		const receipt = await client.attach(request, { operationId: newOperationId() });
		const original = await client.operation(receipt.operationId);
		await host.runtime.session.navigateTree(common);
		const current = host.active().connect("companion");
		const appendCount = host.appendCalls.length;
		await expect(current.operation(receipt.operationId)).resolves.toStrictEqual({
			...original,
			receipt: {
				...receipt,
				registry: { status: "pending", recordId: receipt.registry.recordId, reason: "stale-branch" },
			},
		});
		await expect(current.reconcile(receipt.operationId)).rejects.toBeInstanceOf(AuthoringAdmissionError);
		expect(host.appendCalls.slice(appendCount)).toStrictEqual([]);
	});

	it.each([false, true])(
		"automatically reconciles pending COPY without an agent turn (cancelled navigation: %s)",
		async (cancelled) => {
			const start: { begin?: () => void } = {};
			const { host, request } = await fixture({
				create: {
					rename: (from, to) => {
						nodeAtomicMetadataIo.rename(from, to);
						start.begin?.();
					},
				},
			});
			const manager = host.runtime.session.sessionManager;
			const common = manager.appendCustomEntry("Common", {});
			const target = manager.appendCustomEntry("Target", {});
			manager.branch(common);
			const entered = Promise.withResolvers<void>();
			const release = barrier();
			host.controls.cancel = cancelled;
			host.controls.beforeTree = async () => {
				entered.resolve();
				await release.promise;
			};
			let navigation: Promise<unknown> = Promise.resolve();
			start.begin = () => {
				navigation = host.runtime.session.navigateTree(target);
			};
			vi.useFakeTimers();
			const receipt = await host.active().connect("companion").attach(request, { operationId: newOperationId() });
			await entered.promise;
			expect(receipt.registry).toStrictEqual({
				status: "pending",
				recordId: receipt.registry.recordId,
				reason: "transition",
			});
			await vi.advanceTimersByTimeAsync(0);
			release.resolve();
			await navigation;
			const pass = observePass(host);
			await vi.advanceTimersByTimeAsync(25);
			await pass;
			const client = host.active().connect("companion");
			const operation = await client.operation(receipt.operationId);
			assertAttachment(operation);
			expect({
				registry: operation.receipt.registry,
				bindings: await client.bindings(),
				errors: host.errors,
			}).toStrictEqual({
				registry: { status: "recorded", recordId: receipt.registry.recordId, persistence: "session-managed" },
				bindings: [receipt.binding],
				errors: [],
			});
		},
	);

	it("returns committed COPY only after native drainage despite immediate runtime revocation", async () => {
		const entered = Promise.withResolvers<void>();
		const release = barrier();
		const { host, root, request } = await fixture({
			store: {
				locks: committedCreateDrain(() => {
					entered.resolve();
				}, release.promise),
			},
		});
		const client = host.active().connect("companion");
		const pending = client.attach(request, { operationId: newOperationId() });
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
			selected: undefined,
			lease: "free",
		});
	});
});
