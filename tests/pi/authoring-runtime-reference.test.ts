import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { OperationReceipt } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodeReferenceAttachmentRecord,
	ReferenceAttachmentConflictError,
} from "../../src/domain/reference-attachment.ts";
import type { AuthoringClient, PiAuthoringComposition } from "../../src/pi/authoring-runtime.ts";
import { bindingMutationRecordId, BINDING_MUTATION_REFERENCE_TYPE } from "../../src/pi/binding-mutation-registry.ts";
import { AuthoringAdmissionError, AuthoringService } from "../../src/service/authoring-service.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { blockedDraftClose, interruptedReservation } from "../storage/binding-create-fixtures.ts";
import { draftAccess, draftOwner } from "../storage/draft-fixtures.ts";
import { attachmentSource } from "../storage/reference-attachment-fixtures.ts";
import { authoringRuntimeFixture, committedCreateDrain } from "./authoring-runtime-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];
const releases: (() => void)[] = [];
async function fixture(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const host = await authoringRuntimeFixture(options);
	fixtures.push(host);
	const root = host.roots.at(-1);
	assert.ok(root);
	const seed = await StoreRoot.open(root.path);
	const source = await seedSource(seed);
	return { host, root, source, request: { mode: "reference", ref: source.first.version.ref, feedback: "consumer" } };
}
async function seedSource(root: StoreRoot) {
	try {
		return await attachmentSource(root);
	} finally {
		await root.close();
	}
}

function signalEntered(entered: { readonly resolve: () => void }): () => void {
	return () => {
		entered.resolve();
	};
}

function barrier() {
	const release = Promise.withResolvers<void>();
	releases.push(() => {
		release.resolve();
	});
	return release;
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

async function readmit(
	mode: string,
	client: ReadonlyDeep<AuthoringClient>,
	request: unknown,
	operationId: ReturnType<typeof newOperationId>,
	fail: (failure: Readonly<Error>) => void,
) {
	if (mode === "automatic") {
		return;
	}
	fail(new Error("Fresh explicit append unavailable"));
	if (mode === "replay") {
		await client.attach(request, { operationId });
		return;
	}
	await client.reconcile(operationId);
}

function assertAttachment(
	operation: OperationReceipt,
): asserts operation is Extract<OperationReceipt, { status: "committed"; kind: "attach" }> {
	assert.ok(operation.status === "committed" && operation.kind === "attach");
}

function invalidOptions(kind: string) {
	return kind === "options" ? { operationId: newOperationId(), signal: {} } : { operationId: newOperationId() };
}

function admissionExpectation(mode: string, recordId: string) {
	return mode === "automatic"
		? { registry: { status: "pending", recordId, reason: "unrecorded" }, appends: 0 }
		: { registry: { status: "recorded", recordId, persistence: "session-managed" }, appends: 2 };
}

async function compatibleRecording(source: "create" | "reference" | "automatic") {
	const entered = Promise.withResolvers<void>();
	const release = barrier();
	const blocked = blockedDraftClose(signalEntered(entered), release.promise);
	const unblocked = blockedDraftClose(() => {}, Promise.resolve());
	let armed = false;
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
	const client = host.active().connect("companion");
	const manager = host.runtime.session.sessionManager;
	manager.appendCustomEntry("Original reference anchor", {});
	const firstId = newOperationId();
	if (source === "automatic") {
		host.controls.appendFailure = new Error("Keep older reference pending");
		await client.attach(request, { operationId: firstId });
	}
	const operationId = newOperationId();
	const operation = {
		storageId: root.identity.storageId,
		sessionId: manager.getSessionId(),
		consumerId: "companion",
		operationId,
	};
	armed = true;
	const attaching = Promise.allSettled([client.attach(request, { operationId })]);
	await entered.promise;
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(operation).record, "utf8"));
	const reserved = decodeReferenceAttachmentRecord(raw, operation);
	if (source === "automatic") {
		const pass = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		await pass;
	} else if (source === "create") {
		await client.create(
			{ format: "html", title: "Independent", description: "Compatible", feedback: "consumer" },
			{ operationId: firstId },
		);
	} else {
		await client.attach(request, { operationId: firstId });
	}
	const fenceState = async () => ({
		operation: await root.locks.probe(root.operationPaths(operation).lock),
		draft: await root.locks.probe(join(root.paths.locks, `draft-${reserved.result.binding.draft.id}.lock`)),
		namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
		binding: await root.locks.probe(join(root.paths.locks, `binding-${reserved.result.binding.id}.lock`)),
		lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
	});
	const before = await fenceState();
	const refreshed: Awaited<ReturnType<typeof fenceState>>[] = [];
	const projector = host.projector();
	const realProject = projector.project.bind(projector);
	const project = vi.spyOn(projector, "project");
	project.mockImplementationOnce(async (branch, scope) => {
		project.mockRestore();
		refreshed.push(await fenceState());
		return realProject(branch, scope);
	});
	release.resolve();
	const [outcome] = await attaching;
	const failure: unknown = outcome.status === "rejected" ? outcome.reason : undefined;
	const finalRaw: unknown = JSON.parse(await readFile(root.operationPaths(operation).record, "utf8"));
	const final = decodeReferenceAttachmentRecord(finalRaw, operation);
	const references = manager
		.getBranch()
		.filter((entry) => entry.type === "custom")
		.filter((entry) => entry.customType === BINDING_MUTATION_REFERENCE_TYPE)
		.map((entry) => entry.data);
	const firstKind = source === "create" ? "create" : "attach";
	const firstKey = { ...operation, operationId: firstId };
	return {
		actual: {
			before,
			outcome,
			failure:
				failure instanceof AtomicFileError && failure.cause instanceof ReferenceAttachmentConflictError
					? { kind: failure.cause.kind, phase: final.state }
					: undefined,
			final,
			refreshed,
			references,
			after: await fenceState(),
		},
		expected: {
			before: { operation: "held", draft: "held", namespace: "free", binding: "free", lease: "held" },
			outcome: {
				status: "fulfilled",
				value: {
					operationId,
					binding: reserved.result.binding,
					registry: {
						status: "recorded",
						recordId: bindingMutationRecordId("attach", operation),
						persistence: "session-managed",
					},
				},
			},
			failure: undefined,
			final: { ...reserved, state: "committed" },
			refreshed: [{ operation: "free", draft: "free", namespace: "free", binding: "free", lease: "held" }],
			references: [
				{
					schemaVersion: 1,
					kind: firstKind,
					operation: firstKey,
					recordId: bindingMutationRecordId(firstKind, firstKey),
				},
				{ schemaVersion: 1, kind: "attach", operation, recordId: bindingMutationRecordId("attach", operation) },
			],
			after: { operation: "free", draft: "free", namespace: "free", binding: "free", lease: "held" },
		},
	};
}

describe("live Pi reference authoring", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("keeps an injected reference namespace local to its retained service without replacing CREATE or native defaults", async () => {
		vi.useFakeTimers();
		const failure = new Error("Only the injected reference write fails");
		const write = vi.fn<PublicationNamespace["write"]>().mockRejectedValue(failure);
		const createService = vi.fn<NonNullable<PiAuthoringComposition["createService"]>>((root, options) => {
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS, options.recordIo);
			return new AuthoringService(root, options, {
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
		const operationId = newOperationId();
		const anchorEntryId = injected.host.context().sessionManager.getLeafId();
		assert.ok(anchorEntryId !== null);
		const outcomes = await Promise.allSettled([client.attach(injected.request, { operationId })]);
		const [failed] = outcomes;
		assert.ok(failed?.status === "rejected");
		const observedFailure: unknown = failed.reason;
		expect(observedFailure).toBe(failure);
		await injected.host.active().rebuild();
		const created = await client.create(
			{ format: "html", title: "Independent", description: "Native CREATE", feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const createOperation = await client.operation(created.operationId);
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
			operations: await client.operations(),
			attached,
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
			operations: [createOperation],
			attached: {
				...attached,
				binding: { ...attached.binding, selectedVersion: independent.request.ref },
				registry: { status: "recorded", recordId: attached.registry.recordId, persistence: "session-managed" },
			},
			independentBindings: [attached.binding],
			independentOperations: [attachment],
			errors: [[], []],
			diagnostics: [[], []],
		});
	});

	it.each(["create", "reference", "automatic"] as const)(
		"resumes the same reserved reference after %s compatible recording",
		async (source) => {
			vi.useFakeTimers();
			const { actual, expected } = await compatibleRecording(source);
			expect(actual).toStrictEqual(expected);
		},
	);

	it("joins the shared service and replays the original canonical origin and exact version without recopying dirty drafts", async () => {
		const { host, root, request, source } = await fixture();
		const manager = host.runtime.session.sessionManager;
		const anchor = manager.appendCustomEntry("anchor", {});
		const client = host.active().connect("companion");
		const service = vi.spyOn(host.service(), "attach");
		const operationId = newOperationId();
		const input = structuredClone(request);
		const options = { operationId };
		const pending = client.attach(input, options);
		Object.assign(input.ref, source.second.version.ref);
		Object.assign(options, { operationId: newOperationId() });
		const receipt = await pending;
		const key = {
			storageId: root.identity.storageId,
			sessionId: manager.getSessionId(),
			consumerId: "companion",
			operationId,
		};
		const raw: unknown = JSON.parse(await readFile(root.operationPaths(key).record, "utf8"));
		const record = decodeReferenceAttachmentRecord(raw, key);
		assert.ok(receipt.binding.draft);
		const entry = join(receipt.binding.draft.directory, "index.html");
		await expect(readFile(entry, "utf8")).resolves.toBe("<h1>Original immutable version</h1>");
		await writeFile(entry, "dirty destination");
		manager.appendCustomEntry("later", {});
		await expect(client.attach(request, { operationId })).resolves.toStrictEqual(receipt);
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
			state: record.state,
			entries: manager
				.getBranch()
				.filter((item) => item.type === "custom")
				.filter((item) => item.customType === BINDING_MUTATION_REFERENCE_TYPE)
				.map((item) => item.data),
			operation: await client.operation(operationId),
			operations: await client.operations(),
			bindings: await client.bindings(),
			calls: service.mock.calls.length,
		}).toStrictEqual({
			receipt: {
				operationId,
				binding: record.result.binding,
				registry: {
					status: "recorded",
					recordId: bindingMutationRecordId("attach", key),
					persistence: "session-managed",
				},
			},
			origin: { sessionId: manager.getSessionId(), consumerId: "companion", anchorEntryId: anchor },
			state: "committed",
			entries: [{ schemaVersion: 1, kind: "attach", operation: key, recordId: receipt.registry.recordId }],
			operation: inspection,
			operations: [inspection],
			bindings: [receipt.binding],
			calls: 2,
		});
		await expect(readFile(entry, "utf8")).resolves.toBe("dirty destination");
	});

	it.each(["source", "mode", "feedback", "ref", "extra", "options"] as const)(
		"rejects invalid %s synchronously before admission",
		async (kind) => {
			const { host, request } = await fixture();
			const client = host.active().connect("companion");
			const inputs = {
				source: { mode: "copy", source: {}, feedback: "consumer" },
				mode: { ...request, mode: "unknown" },
				feedback: { ...request, feedback: "other" },
				ref: { ...request, ref: { ...request.ref, version: 0 } },
				extra: { ...request, extra: true },
				options: request,
			};
			expect(() => client.attach(inputs[kind], invalidOptions(kind))).toThrow(InputValidationError);
			await expect(client.operations()).resolves.toStrictEqual([]);
		},
	);

	it.each([false, true])(
		"reconciles transition-pending reference without another agent turn (cancelled: %s)",
		async (cancelled) => {
			const navigationStart: { begin?: () => void } = {};
			const { host, request } = await fixture({
				create: {
					rename: (from, to) => {
						nodeAtomicMetadataIo.rename(from, to);
						navigationStart.begin?.();
					},
				},
			});
			const manager = host.runtime.session.sessionManager;
			const common = manager.appendCustomEntry("common", {});
			const target = manager.appendCustomEntry("target", {});
			manager.branch(common);
			const entered = Promise.withResolvers<void>();
			const release = barrier();
			host.controls.cancel = cancelled;
			host.controls.beforeTree = async () => {
				entered.resolve();
				await release.promise;
			};
			let navigation: Promise<unknown> = Promise.resolve();
			navigationStart.begin = () => {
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

	it("keeps inactive origins inspectable without granting reconciliation on a sibling branch", async () => {
		const { host, request } = await fixture();
		const manager = host.runtime.session.sessionManager;
		const common = manager.appendCustomEntry("common", {});
		manager.appendCustomEntry("original", {});
		const client = host.active().connect("companion");
		const receipt = await client.attach(request, { operationId: newOperationId() });
		const original = await client.operation(receipt.operationId);
		await host.runtime.session.navigateTree(common);
		const current = host.active().connect("companion");
		await expect(current.operation(receipt.operationId)).resolves.toStrictEqual({
			...original,
			receipt: {
				...receipt,
				registry: { status: "pending", recordId: receipt.registry.recordId, reason: "stale-branch" },
			},
		});
		await expect(current.reconcile(receipt.operationId)).rejects.toBeInstanceOf(AuthoringAdmissionError);
	});

	it("inspects pending reference and native draft COPY without appending", async () => {
		const { host, root, request } = await fixture();
		vi.useFakeTimers();
		const manager = host.runtime.session.sessionManager;
		const client = host.active().connect("companion");
		const copyId = newOperationId();
		const sourceDraft = await root.run((scope) => new Drafts(root).create({ ...draftAccess, format: "html" }, scope));
		const copy = await root.run((scope) =>
			new CopyAttachments(root, { validate: () => true, consume: () => {} }).attachDraft(
				{
					operationId: copyId,
					origin: { sessionId: manager.getSessionId(), consumerId: "companion" },
					workspaceId: "workspace",
					request: {
						mode: "copy",
						feedback: "consumer",
						source: {
							kind: "draft",
							id: sourceDraft.id,
							birthOwner: draftOwner,
							format: "html",
							title: "Private source",
							description: "Not joined",
						},
					},
				},
				scope,
			),
		);
		const append = host.appendCalls;
		host.controls.appendFailure = new Error("Append unavailable");
		const receipt = await client.attach(request, { operationId: newOperationId() });
		expect(receipt.registry).toStrictEqual({
			status: "pending",
			recordId: receipt.registry.recordId,
			reason: "append-failed",
		});
		const inspection = await client.operation(receipt.operationId);
		assertAttachment(inspection);
		const copyInspection = await client.operation(copyId);
		assertAttachment(copyInspection);
		const operations = await client.operations();
		expect({
			inspection: inspection.receipt,
			copy: copyInspection.receipt,
			operations: operations.toSorted((left, right) => left.operationId.localeCompare(right.operationId)),
			calls: append.length,
		}).toStrictEqual({
			inspection: {
				...receipt,
				registry: { status: "pending", recordId: receipt.registry.recordId, reason: "unrecorded" },
			},
			copy: {
				operationId: copyId,
				binding: copy.binding,
				registry: { status: "pending", recordId: copyInspection.receipt.registry.recordId, reason: "unrecorded" },
			},
			operations: [inspection, copyInspection].toSorted((left, right) =>
				left.operationId.localeCompare(right.operationId),
			),
			calls: 1,
		});
		await expect(client.reconcile(copyId)).resolves.toStrictEqual({
			...copyInspection,
			receipt: {
				...copyInspection.receipt,
				registry: {
					status: "recorded",
					recordId: copyInspection.receipt.registry.recordId,
					persistence: "session-managed",
				},
			},
		});
		const pass = observePass(host);
		await vi.advanceTimersByTimeAsync(0);
		await pass;
		const bindings = await client.bindings();
		expect(bindings.toSorted((left, right) => left.id.localeCompare(right.id))).toStrictEqual(
			[receipt.binding, copy.binding].toSorted((left, right) => left.id.localeCompare(right.id)),
		);
	});

	it("recovers reserved reference with its original identities through explicit reconciliation", async () => {
		const { host, root, request } = await fixture({ create: { recordIo: interruptedReservation() } });
		const client = host.active().connect("companion");
		const operationId = newOperationId();
		await expect(client.attach(request, { operationId })).rejects.toBeInstanceOf(AtomicFileError);
		const manager = host.runtime.session.sessionManager;
		const key = {
			storageId: root.identity.storageId,
			sessionId: manager.getSessionId(),
			consumerId: "companion",
			operationId,
		};
		const raw: unknown = JSON.parse(await readFile(root.operationPaths(key).record, "utf8"));
		const reserved = decodeReferenceAttachmentRecord(raw, key);
		manager.appendCustomEntry("later", {});
		await expect(client.operation(operationId)).resolves.toStrictEqual({
			operationId,
			origin: reserved.origin,
			requestDigest: reserved.requestDigest,
			status: "pending",
			kind: "attach",
			phase: "recovering",
		});
		const committed = await client.reconcile(operationId);
		expect(committed).toStrictEqual({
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

	it.each(
		(["automatic", "replay", "reconcile"] as const).flatMap((mode) =>
			(["reference", "copy"] as const).map((attachmentMode) => ({ mode, attachmentMode })),
		),
	)(
		"preserves original cancelled $attachmentMode admission through late completion and permits only fresh $mode authority",
		async ({ mode, attachmentMode }) => {
			const entered = Promise.withResolvers<void>();
			const release = barrier();
			const { host, request: referenceRequest } = await fixture({
				store: { locks: committedCreateDrain(signalEntered(entered), release.promise) },
			});
			const request = { ...referenceRequest, mode: attachmentMode };
			vi.useFakeTimers();
			const started = Promise.withResolvers<void>();
			const agentRelease = barrier();
			host.controls.beforeAgent = async () => {
				started.resolve();
				await agentRelease.promise;
			};
			const run = Promise.allSettled([host.runtime.session.prompt("Reference admission")]);
			await started.promise;
			const client = host.active().connect("companion");
			const operationId = newOperationId();
			const attaching = client.attach(request, { operationId });
			await entered.promise;
			const stopping = host.runtime.session.abort();
			agentRelease.resolve();
			await stopping;
			await run;
			const append = host.appendCalls;
			await readmit(mode, client, request, operationId, (failure) => {
				host.controls.appendFailure = failure;
			});
			release.resolve();
			const receipt = await attaching;
			expect(receipt.registry).toStrictEqual({
				status: "pending",
				recordId: receipt.registry.recordId,
				reason: "stale-branch",
			});
			const pass = observePass(host);
			await vi.advanceTimersByTimeAsync(0);
			await pass;
			const inspected = await client.operation(operationId);
			assertAttachment(inspected);
			expect({ registry: inspected.receipt.registry, appends: append.length }).toStrictEqual(
				admissionExpectation(mode, receipt.registry.recordId),
			);
		},
	);

	it("revokes immediately but returns the committed reference only after native drainage and lease release", async () => {
		const entered = Promise.withResolvers<void>();
		const release = barrier();
		const { host, root, request } = await fixture({
			store: { locks: committedCreateDrain(signalEntered(entered), release.promise) },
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
			selected: request.ref,
			lease: "free",
		});
	});
});
