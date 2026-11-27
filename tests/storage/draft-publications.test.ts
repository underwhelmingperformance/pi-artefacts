import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { draftIdentifier, DraftConflictError } from "../../src/domain/draft.ts";
import type { DraftOwner } from "../../src/domain/draft.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import {
	decodeStoredPublicationRecord,
	ownDraftPublication,
	publicationFailureOutcome,
	publicationRecordId,
	PublicationConflictError,
} from "../../src/domain/publication.ts";
import type {
	CommittedPublication,
	DraftPublicationReservation,
	PublicationRecord,
	PublicationOperation,
	StoredPublicationRecord,
} from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { errorCause, StorageIoError } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { PublicationOperationLimitError } from "../../src/storage/publication-namespace.ts";
import type { PublicationOptions } from "../../src/storage/publications.ts";
import { Publications } from "../../src/storage/publications.ts";
import { readReferenceManifest } from "../../src/storage/retained-reference-metadata.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const originScope = { sessionId: "session", consumerId: "consumer" };
const now = () => new Date("2026-07-01T00:00:00.000Z");

async function draftPublication(root: StoreRoot, ownerChange: Partial<DraftOwner> = {}) {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const owner = {
		artefactId: gate.binding.artefactId,
		bindingId: gate.binding.id,
		generation: gate.binding.generation,
		sessionId: "session",
		workspaceId: "workspace",
		...ownerChange,
	};
	const draft = await root.run((scope) => new Drafts(root).create({ owner, format: "html" }, scope));
	gate.binding = { ...gate.binding, draft };
	await writeFile(join(draft.directory, draft.entryFile), "Original draft");
	const request = {
		...input,
		request: {
			...input.request,
			versionDescription: "First",
			source: { kind: "draft" as const, draftId: draft.id },
		},
	};
	return { request, gate, draft, owner };
}

async function draftAfterAppDataPredecessor(root: StoreRoot) {
	const { request, gate } = await draftPublication(root);
	const publisher = new Publications(root, gate);
	const original = publicationInput();
	const predecessor = await root.run((scope) =>
		publisher.publish({ ...original, request: { ...original.request, appData: false } }, scope),
	);
	const { generation } = predecessor.successorBinding;
	const input = {
		...request,
		origin: { ...request.origin, bindingGeneration: generation },
		request: {
			...request.request,
			base_version: predecessor.version.ref.version,
			expectedBindingGeneration: generation,
		},
	};
	return { input, gate, publisher, predecessor };
}

async function storedRecord(root: StoreRoot, request: ReturnType<typeof ownDraftPublication>) {
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(request.operation).record, "utf8"));
	return decodeStoredPublicationRecord(raw, request.operation, root.modelLimits);
}

function inspection(record: StoredPublicationRecord, result?: CommittedPublication): PublicationOperation {
	return {
		kind: "publish",
		operationId: record.operation.operationId,
		origin: record.origin,
		requestDigest: record.requestDigest,
		recordId: publicationRecordId(record.operation),
		...(result ? { status: "committed", result } : { status: "pending", phase: "capturing" }),
	};
}

function failedInspection(record: StoredPublicationRecord, code: "source_changed" | "conflict" = "source_changed") {
	const pending = inspection(record);
	if (pending.status !== "pending") {
		throw new Error("Expected pending inspection");
	}
	const { phase: _phase, ...core } = pending;
	return { ...core, status: "failed", error: publicationFailureOutcome(record.operation, code) };
}

function checkedReservation(
	record: StoredPublicationRecord | undefined,
	input: ReturnType<typeof ownDraftPublication>,
	owner: DraftOwner,
): DraftPublicationReservation {
	if (!record || record.state !== "draft-reserved") {
		throw new Error("Expected pre-collection reservation");
	}
	expect({
		source: record.draftSource,
		digest: record.requestDigest,
		version: record.result.version.ref.version,
	}).toStrictEqual({ source: { request: input.request, birthOwner: owner }, digest: input.requestDigest, version: 1 });
	return record;
}

function checkedCaptured(record: StoredPublicationRecord): PublicationRecord {
	if (record.state !== "capturing") {
		throw new Error("Expected captured publication");
	}
	return record;
}

function interruptedRecordWrite(at: number): AtomicFileIo {
	let writes = 0;
	return {
		...nodeAtomicFileIo,
		rename: async (source, destination) => {
			writes += 1;
			if (writes === at) {
				throw new Error("Interrupted operation journalling");
			}
			await nodeAtomicFileIo.rename(source, destination);
		},
	};
}

function changedRequest(
	request: ReadonlyDeep<Awaited<ReturnType<typeof draftPublication>>["request"]>,
	change: string,
) {
	const changed = {
		...request,
		origin: { ...request.origin },
		request: { ...request.request, source: { ...request.request.source } },
	};
	if (change === "description") {
		changed.request.versionDescription = "Different";
	}
	if (change === "draft") {
		changed.request.source.draftId = draftIdentifier("draft", "draft_22222222-2222-4222-8222-222222222222");
	}
	if (change === "anchor") {
		Object.assign(changed.origin, { anchorEntryId: "other" });
	}
	return changed;
}

function wrongOwner(field: keyof DraftOwner): Partial<DraftOwner> {
	if (field === "artefactId") {
		return { artefactId: draftIdentifier("artefact", "artefact_22222222-2222-4222-8222-222222222222") };
	}
	if (field === "bindingId") {
		return { bindingId: draftIdentifier("binding", "binding_22222222-2222-4222-8222-222222222222") };
	}
	return { [field]: "other" };
}

function interruptManifest(): never {
	throw new Error("Before commit");
}

async function damageCapture(path: string, kind: string): Promise<void> {
	await (kind === "missing" ? rm(path, { recursive: true }) : writeFile(join(path, "sealed.json"), "corrupt evidence"));
}

async function checkPreservedCapture(path: string, kind: string): Promise<void> {
	if (kind !== "corrupt") {
		return;
	}
	await expect(readFile(join(path, "sealed.json"), "utf8")).resolves.toBe("corrupt evidence");
}

function postCommitFailure(kind: string, abort: () => void): PublicationOptions {
	return {
		...(kind === "completion" ? { recordIo: interruptedRecordWrite(3) } : {}),
		rename: (source, destination) => {
			nodeAtomicMetadataIo.rename(source, destination);
			if (kind === "cancel") {
				abort();
			}
			if (kind === "throw") {
				throw new Error("After commit");
			}
		},
	};
}

function admissionFaults(
	root: StoreRoot,
	target: string,
	kind: string,
	injected: () => void,
	failure = new Error("Injected acquisition failure"),
): KernelLockProvider {
	let fences = 0;
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === join(root.paths.locks, "operations.lock")) {
				fences += 1;
			}
			if (
				(["first-fence-acquire", "first-fence-acquire-conflict"].includes(kind) &&
					fences === 1 &&
					path === join(root.paths.locks, "operations.lock")) ||
				(kind === "operation-acquire" && path === target) ||
				(kind === "second-fence-acquire" && fences === 2 && path !== target)
			) {
				injected();
				throw kind === "first-fence-acquire-conflict" ? new PublicationConflictError("operation") : failure;
			}
			const lock = await root.locks.acquire(path, options);
			const failClose =
				path === join(root.paths.locks, "operations.lock") &&
				((kind === "namespace-close" && fences === 1) || (kind === "second-fence-close" && fences === 2));
			return {
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					if (failClose) {
						injected();
						throw new Error("Injected fence release failure");
					}
				},
			};
		},
	};
}

function collectorHandoff(
	root: StoreRoot,
	target: string,
	enter: () => void,
	release: Promise<void>,
): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			return {
				run: (use, signal) =>
					lock.run(async (scope) => {
						if (path === target) {
							enter();
							await release;
						}
						return use(scope);
					}, signal),
				close: () => lock.close(),
			};
		},
	};
}

function pausedAdmission(
	root: StoreRoot,
	target: string,
	enter: () => void,
	queued: () => void,
	release: Promise<void>,
): KernelLockProvider {
	let paused = false;
	let fences = 0;
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === join(root.paths.locks, "operations.lock")) {
				fences += 1;
				if (fences === 2) {
					queued();
				}
			}
			if (path === target && !paused) {
				paused = true;
				enter();
				await release;
			}
			return root.locks.acquire(path, options);
		},
	};
}

function rejectedDraft(request: ReadonlyDeep<Awaited<ReturnType<typeof draftPublication>>["request"]>, kind: string) {
	if (kind === "generation") {
		return {
			...request,
			operationId: newOperationId(),
			request: {
				...request.request,
				expectedBindingGeneration: draftIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222"),
			},
		};
	}
	return {
		...request,
		operationId: newOperationId(),
		request: {
			...request.request,
			source: { kind: "draft", draftId: draftIdentifier("draft", "draft_22222222-2222-4222-8222-222222222222") },
		},
	};
}

function competingDraft(request: ReadonlyDeep<Awaited<ReturnType<typeof draftPublication>>["request"]>, kind: string) {
	return kind === "identical" ? request : { ...request, operationId: newOperationId() };
}

function competingDraftOutcome(result: CommittedPublication, kind: string) {
	return kind === "identical"
		? [{ status: "fulfilled", value: result }]
		: [{ status: "rejected", reason: new PublicationOperationLimitError("entries", 3) }];
}

async function firstFenceFailureState(root: StoreRoot, kind: string) {
	const fixture = await draftPublication(root);
	const { request, gate } = fixture;
	const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
	if (kind === "missing") {
		return fixture;
	}
	if (kind === "kind") {
		await root.run((scope) =>
			new BindingCreates(root, { validate: () => true, consume: () => {} }).create(
				{
					operationId: request.operationId,
					origin: {
						sessionId: request.origin.sessionId,
						consumerId: request.origin.consumerId,
						anchorEntryId: request.origin.anchorEntryId,
					},
					workspaceId: "workspace",
					request: { format: "html", title: "Created", description: "Other operation", feedback: "consumer" },
				},
				scope,
			),
		);
		return fixture;
	}
	const publisher = new Publications(root, gate, kind === "reserved" ? { recordIo: interruptedRecordWrite(2) } : {});
	if (kind === "reserved") {
		await assertReservedInterruption(root.run((scope) => publisher.publishDraft(request, scope)));
		return fixture;
	}
	await root.run((scope) => publisher.publishDraft(request, scope));
	if (kind === "digest") {
		return { ...fixture, request: changedRequest(request, "description") };
	}
	if (kind === "origin") {
		return { ...fixture, request: changedRequest(request, "anchor") };
	}
	if (kind === "scope") {
		return { ...fixture, request: { ...request, origin: { ...request.origin, consumerId: "other-consumer" } } };
	}
	if (kind === "stored-scope") {
		const record = await storedRecord(root, owned);
		await writeFile(
			root.operationPaths(owned.operation).record,
			JSON.stringify({
				...record,
				operation: { ...record.operation, consumerId: "other-consumer" },
				origin: { ...record.origin, consumerId: "other-consumer" },
			}),
		);
	}
	if (kind === "corrupt") {
		await writeFile(root.operationPaths(owned.operation).record, "invalid recovery record");
	}
	if (kind === "manifest") {
		await writeFile(root.artefactPaths(gate.binding.artefactId).manifest, "invalid manifest evidence");
	}
	return fixture;
}

async function assertReservedInterruption(pending: Promise<unknown>): Promise<void> {
	await expect(pending).rejects.toBeInstanceOf(AtomicFileError);
}

async function operationRecordBytes(root: StoreRoot) {
	const entries = await readdir(root.paths.operations);
	const names = entries.toSorted();
	return Promise.all(
		names.map(async (name) => ({
			name,
			text: name.endsWith(".json") ? await readFile(join(root.paths.operations, name), "utf8") : undefined,
		})),
	);
}

async function rejectedPublication(pending: Promise<unknown>): Promise<Error> {
	const [result] = await Promise.allSettled([pending]);
	if (result?.status === "rejected" && Error.isError(result.reason)) {
		return result.reason;
	}
	throw new Error("Expected an actual publication failure");
}

function firstFenceFailureEvidence(failure: Readonly<Error>, kind: string) {
	if (["missing", "reserved", "scope"].includes(kind)) {
		return { primary: failure };
	}
	if (failure instanceof PublicationConflictError) {
		return { primary: failure.cause, conflict: failure.kind };
	}
	if (!(failure instanceof AggregateError)) {
		throw new Error("Expected ambiguous recovery to retain both failures", { cause: failure });
	}
	return { primary: failure.cause, errors: failure.errors };
}

function expectedFirstFenceFailure(original: Readonly<Error>, kind: string) {
	if (["missing", "reserved", "scope"].includes(kind)) {
		return { primary: original };
	}
	if (["kind", "digest", "origin"].includes(kind)) {
		return { primary: original, conflict: "operation" };
	}
	const secondary: unknown = expect.any(StorageRecordError);
	return { primary: original, errors: [original, secondary] };
}

function assertFirstFenceFailure(failure: Readonly<Error>, original: Readonly<Error>, kind: string): void {
	const evidence = firstFenceFailureEvidence(failure, kind);
	expect(evidence.primary).toBe(original);
	expect(evidence).toStrictEqual(expectedFirstFenceFailure(original, kind));
}

async function retainedRecoveryFailure(kind: string): Promise<Error> {
	const retained: { failure?: Error } = {};
	await withReferenceStore(async (root) => {
		if (kind === "persistence") {
			const { request, gate } = await draftPublication(root);
			const publisher = new Publications(root, gate, { recordIo: interruptedRecordWrite(2) });
			retained.failure = await rejectedPublication(
				root.run((scope) =>
					publisher.publishDraft({ ...request, request: { ...request.request, base_version: 99 } }, scope),
				),
			);
			return;
		}
		const { request, gate } = await firstFenceFailureState(root, "corrupt");
		const input = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
		const admitted = await StoreRoot.open(root.path, {
			locks: admissionFaults(root, root.operationPaths(input.operation).lock, "first-fence-acquire", () => {}),
		});
		try {
			const publisher = new Publications(admitted, gate);
			retained.failure = await rejectedPublication(admitted.run((scope) => publisher.publishDraft(request, scope)));
		} finally {
			await admitted.close();
		}
	});
	if (!retained.failure) {
		throw new Error("Expected a retained publication failure");
	}
	return retained.failure;
}

function countedReadFailure(path: string, original: Readonly<Error>, cancel = false) {
	const { open } = nodeAtomicFileIo;
	const abort = new AbortController();
	let reads = 0;
	const mock = vi.spyOn(nodeAtomicFileIo, "open").mockImplementation((candidate, flags, mode) => {
		if (candidate === path) {
			reads += 1;
			if (reads === 1) {
				if (cancel) {
					abort.abort();
				}
				throw errorCause(original);
			}
		}
		return open(candidate, flags, mode);
	});
	return {
		reads: () => reads,
		signal: abort.signal,
		restore: () => {
			mock.mockRestore();
		},
	};
}

function assertCurrentRecoveryFailure(failure: Readonly<Error>, primary: Readonly<Error>, kind: string): void {
	const current: unknown = kind === "close-error" ? failure.cause : failure;
	if (!(current instanceof AtomicFileError)) {
		throw new Error("Expected the first authoritative read failure", { cause: failure });
	}
	const combined = failure instanceof AggregateError;
	expect({
		primary: current.cause,
		samePrimary: current.cause === primary,
		cause: combined ? failure.cause : undefined,
		errors: combined ? failure.errors : [],
		sameRead: failure === current,
	}).toStrictEqual({
		primary,
		samePrimary: true,
		cause: kind === "close-error" ? current : undefined,
		errors: kind === "close-error" ? [current, new Error("Injected fence release failure")] : [],
		sameRead: kind !== "close-error",
	});
}

describe("draft publication admission and committed replay", () => {
	it("rejects an over-budget draft reservation before creating a claim or capture", async () => {
		await withReferenceStore(async (root) => {
			const { request, gate } = await draftPublication(root);
			const publisher = new Publications(root, gate, { operationLimits: { entries: 16, recordBytes: 1 } });

			await expect(root.run((scope) => publisher.publishDraft(request, scope))).rejects.toStrictEqual(
				new PublicationOperationLimitError("recordBytes", 1),
			);
			await expect(readdir(root.paths.operations)).resolves.toStrictEqual([]);
			await expect(readdir(root.artefactPaths(gate.binding.artefactId).allocations)).resolves.toStrictEqual([]);
		});
	});

	it.each([
		{ kind: "normal", fault: "none" },
		{ kind: "close-error", fault: "namespace-close" },
		{ kind: "cancelled", fault: "none" },
	])("does not retry a failed authoritative read after $kind unwinding", async ({ kind, fault }) => {
		await withReferenceStore(async (root) => {
			const { request, gate } = await firstFenceFailureState(root, "corrupt");
			const input = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
			const path = root.operationPaths(input.operation).record;
			const original = new Error("Injected current-call read failure");
			const admitted = await StoreRoot.open(root.path, {
				locks: admissionFaults(root, root.operationPaths(input.operation).lock, fault, () => {}),
			});
			const mock = countedReadFailure(path, original, kind === "cancelled");
			try {
				const publisher = new Publications(admitted, gate);
				const failure = await rejectedPublication(
					admitted.run((scope) => publisher.publishDraft(request, scope), mock.signal),
				);
				assertCurrentRecoveryFailure(failure, original, kind);
				expect(mock.reads()).toBe(1);
			} finally {
				mock.restore();
				await admitted.close();
			}
		});
	});

	it.each([
		{ kind: "recovery", errorName: "PublicationRecoveryError" },
		{ kind: "persistence", errorName: "PublicationFailurePersistenceError" },
	])(
		"inspects actual commit evidence when first acquisition throws an older $kind error",
		async ({ kind, errorName }) => {
			await withReferenceStore(async (root) => {
				const retained = await retainedRecoveryFailure(kind);
				expect(retained.name).toBe(errorName);
				const { request, ...fixture } = await draftPublication(root);
				const original = await root.run((scope) => new Publications(root, fixture.gate).publishDraft(request, scope));
				const input = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
				const before = await operationRecordBytes(root);
				const manifestPath = root.artefactPaths(fixture.gate.binding.artefactId).manifest;
				const manifest = await readFile(manifestPath, "utf8");
				const consumed = structuredClone(fixture.gate.consumed);
				const admitted = await StoreRoot.open(root.path, {
					locks: admissionFaults(
						root,
						root.operationPaths(input.operation).lock,
						"first-fence-acquire",
						() => {},
						retained,
					),
				});
				try {
					const publisher = new Publications(admitted, fixture.gate);
					await expect(admitted.run((scope) => publisher.publishDraft(request, scope))).resolves.toStrictEqual(
						original,
					);
					expect({
						records: await operationRecordBytes(root),
						manifest: await readFile(manifestPath, "utf8"),
						consumed: fixture.gate.consumed,
					}).toStrictEqual({ records: before, manifest, consumed });
				} finally {
					await admitted.close();
				}
			});
		},
	);

	it.each(["missing", "reserved", "kind", "digest", "origin", "scope", "stored-scope", "corrupt", "manifest"])(
		"does not turn %s evidence into success after first-fence acquisition fails",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { request, gate } = await firstFenceFailureState(root, kind);
				const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
				const before = await operationRecordBytes(root);
				const consumed = structuredClone(gate.consumed);
				const nativeFailure = Object.assign(new Error("Injected native acquisition failure"), { code: "EIO" });
				const original = new StorageIoError(join(root.paths.locks, "operations.lock"), nativeFailure);
				const admitted = await StoreRoot.open(root.path, {
					locks: admissionFaults(
						root,
						root.operationPaths(owned.operation).lock,
						"first-fence-acquire",
						() => {},
						original,
					),
				});
				try {
					const publisher = new Publications(admitted, gate);
					const failure = await rejectedPublication(admitted.run((scope) => publisher.publishDraft(request, scope)));
					assertFirstFenceFailure(failure, original, kind);
					expect(original.cause).toBe(nativeFailure);
					expect({ records: await operationRecordBytes(root), consumed: gate.consumed }).toStrictEqual({
						records: before,
						consumed,
					});
				} finally {
					await admitted.close();
				}
			});
		},
	);

	it.each(["generation", "association"])(
		"does not create permanent per-ID locks for invalid %s requests",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { request, gate } = await draftPublication(root);
				const publisher = new Publications(root, gate, { operationLimits: { entries: 3, recordBytes: 1_048_576 } });
				await root.run((scope) => publisher.operations(originScope, {}, scope));
				const before = await readdir(root.paths.locks);
				const requests = [rejectedDraft(request, kind), rejectedDraft(request, kind), rejectedDraft(request, kind)];
				const outcomes = await Promise.allSettled(
					requests.map((invalid) => root.run((scope) => publisher.publishDraft(invalid, scope))),
				);
				expect({
					outcomes,
					locks: await readdir(root.paths.locks),
					records: await readdir(root.paths.operations),
				}).toStrictEqual({
					outcomes: requests.map(() => ({ status: "rejected", reason: new PublicationConflictError("generation") })),
					locks: before,
					records: [],
				});
			});
		},
	);

	it.each(["identical", "different"])(
		"durably reserves the last slot before native lock acquisition for %s IDs",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { request, gate } = await draftPublication(root);
				const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const queued = Promise.withResolvers<void>();
				const admitted = await StoreRoot.open(root.path, {
					locks: pausedAdmission(
						root,
						root.operationPaths(owned.operation).lock,
						entered.resolve,
						queued.resolve,
						release.promise,
					),
				});
				try {
					const publisher = new Publications(admitted, gate, {
						operationLimits: { entries: 3, recordBytes: 1_048_576 },
					});
					const first = admitted.run((scope) => publisher.publishDraft(request, scope));
					void Promise.allSettled([first]);
					await entered.promise;
					const record = await storedRecord(root, owned);
					const before = await readdir(root.paths.locks);
					const operationLock = basename(root.operationPaths(owned.operation).lock);
					expect({ state: record.state, operationLockCreated: before.includes(operationLock) }).toStrictEqual({
						state: "draft-reserved",
						operationLockCreated: false,
					});
					const secondRequest = competingDraft(request, kind);
					const second = admitted.run((scope) => publisher.publishDraft(secondRequest, scope));
					void Promise.allSettled([second]);
					await queued.promise;
					release.resolve();
					const result = await first;
					const outcomes = await Promise.allSettled([second]);
					expect(outcomes).toStrictEqual(competingDraftOutcome(result, kind));
					const secondOwned = ownDraftPublication(secondRequest, root.identity.storageId, root.modelLimits);
					const after = await readdir(root.paths.locks);
					const secondLock = basename(root.operationPaths(secondOwned.operation).lock);
					expect(after.includes(secondLock)).toBe(kind === "identical");
				} finally {
					release.resolve();
					await admitted.close();
				}
			});
		},
	);

	it.each([
		"first-fence-acquire",
		"first-fence-acquire-conflict",
		"namespace-close",
		"operation-acquire",
		"second-fence-acquire",
		"second-fence-close",
	])("recovers committed replay after %s without a rejected native descendant", async (kind) => {
		await withReferenceStore(async (root) => {
			const { request, gate } = await draftPublication(root);
			const original = await root.run((scope) => new Publications(root, gate).publishDraft(request, scope));
			gate.active = false;
			const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
			let injected = false;
			const admitted = await StoreRoot.open(root.path, {
				locks: admissionFaults(root, root.operationPaths(owned.operation).lock, kind, () => {
					injected = true;
				}),
			});
			try {
				const replay = await admitted.run((scope) => new Publications(admitted, gate).publishDraft(request, scope));
				expect({
					replay,
					injected,
					consumed: gate.consumed,
					operationLock: await root.locks.probe(root.operationPaths(owned.operation).lock),
					namespaceLock: await root.locks.probe(join(root.paths.locks, "operations.lock")),
				}).toStrictEqual({
					replay: original,
					injected: true,
					consumed: [{ origin: request.origin, result: original }],
					operationLock: "free",
					namespaceLock: "free",
				});
			} finally {
				await admitted.close();
			}
		});
	});

	it("closes the first collector's acquired lock when reservation-fence release fails", async () => {
		await withReferenceStore(async (root) => {
			const { request, gate } = await draftPublication(root);
			const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
			const admitted = await StoreRoot.open(root.path, {
				locks: admissionFaults(root, root.operationPaths(owned.operation).lock, "namespace-close", () => {}),
			});
			try {
				const publisher = new Publications(admitted, gate);
				await expect(admitted.run((scope) => publisher.publishDraft(request, scope))).rejects.toThrow(
					"Injected fence release failure",
				);
				await expect(root.locks.probe(root.operationPaths(owned.operation).lock)).resolves.toBe("free");
				const replay = new Publications(root, gate);
				await expect(root.run((scope) => replay.publishDraft(request, scope))).rejects.toBeInstanceOf(Error);
				const record = await storedRecord(root, owned);
				await expect(
					root.run((scope) => replay.operation(originScope, request.operationId, scope)),
				).resolves.toStrictEqual(failedInspection(record));
			} finally {
				await admitted.close();
			}
		});
	});
});

describe("draft publications", () => {
	it("publishes a checked draft and replays the original bytes after editing, capture removal and restart", async () => {
		await withReferenceStore(async (root) => {
			const { request, gate, draft } = await draftPublication(root);
			const original = structuredClone(gate.binding);
			const publisher = new Publications(root, gate, { now });
			const result = await root.run((scope) => publisher.publishDraft(request, scope));
			const inventory = OwnedFiles.inventoryOf(
				new OwnedFiles([{ path: "index.html", content: { kind: "utf8", text: "Original draft" } }]),
			);
			expect(result).toStrictEqual({
				version: {
					ref: { artefactId: original.artefactId, version: 1 },
					title: "Title",
					versionDescription: "First",
					createdAt: now().toISOString(),
					sha256: parseCaptureInventory(inventory).digest,
					files: inventory.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256, mediaType: "text/html" })),
					libraryBundleId: request.bundle.digest,
				},
				successorBinding: {
					...original,
					generation: result.successorBinding.generation,
					selectedVersion: result.version.ref,
				},
			});
			const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
			const record = await storedRecord(root, owned);
			await writeFile(join(draft.directory, draft.entryFile), "Edited draft");
			await rm(root.operationPaths(owned.operation).capture, { recursive: true });
			const restarted = await StoreRoot.open(root.path);
			try {
				const replay = new Publications(restarted, gate);
				await expect(restarted.run((scope) => replay.publishDraft(request, scope))).resolves.toStrictEqual(result);
				await expect(
					restarted.run((scope) =>
						new Publications(restarted, gate).operation(originScope, request.operationId, scope),
					),
				).resolves.toStrictEqual(inspection(record, result));
			} finally {
				await restarted.close();
			}
			const published = join(root.versionPath(result.version.ref), "files", "index.html");
			await expect(readFile(published, "utf8")).resolves.toBe("Original draft");
		});
	});

	it("copies request semantics synchronously and shares concurrent same-ID captured work after an edit", async () => {
		await withReferenceStore(async (root) => {
			const { request, gate, draft } = await draftPublication(root);
			const original = structuredClone(request);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let reads = 0;
			const publisher = new Publications(root, gate, {
				drafts: {
					sourceIo: {
						...nodeDraftSourceIo,
						openRead: (path) => {
							reads += 1;
							return nodeDraftSourceIo.openRead(path);
						},
					},
				},
				manifestIo: {
					...nodeAtomicFileIo,
					open: async (path, flags, mode) => {
						const handle = await nodeAtomicFileIo.open(path, flags, mode);
						return {
							...handle,
							close: async () => {
								await handle.close();
								entered.resolve();
								await release.promise;
							},
						};
					},
				},
			});
			const pending = root.run((scope) => {
				const publication = publisher.publishDraft(request, scope);
				request.request.versionDescription = "Caller edit";
				return publication;
			});
			void Promise.allSettled([pending]);
			try {
				await entered.promise;
				await writeFile(join(draft.directory, draft.entryFile), "Edited draft");
				const duplicate = root.run((scope) => publisher.publishDraft(original, scope));
				void Promise.allSettled([duplicate]);
				release.resolve();
				const first = await pending;
				await expect(duplicate).resolves.toStrictEqual(first);
				expect({ reads, versionDescription: first.version.versionDescription }).toStrictEqual({
					reads: 2,
					versionDescription: "First",
				});
			} finally {
				release.resolve();
			}
		});
	});

	it("journals selector, semantic digest and permanent allocation before collection, then fails an interrupted uncaptured retry", async () => {
		await withReferenceStore(async (root) => {
			const { request, gate, draft, owner } = await draftPublication(root);
			const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
			const interruption = new Error("Interrupted collection");
			const reservation: { record?: StoredPublicationRecord } = {};
			const publisher = new Publications(root, gate, {
				now,
				drafts: {
					sourceIo: {
						...nodeDraftSourceIo,
						openDirectory: async () => {
							reservation.record = await storedRecord(root, owned);
							throw interruption;
						},
					},
				},
			});
			await expect(root.run((scope) => publisher.publishDraft(request, scope))).rejects.toBeInstanceOf(Error);
			const original = checkedReservation(reservation.record, owned, owner);
			await writeFile(join(draft.directory, draft.entryFile), "Replacement draft");
			const replay = new Publications(root, gate, {
				drafts: {
					sourceIo: {
						...nodeDraftSourceIo,
						openDirectory: () => {
							throw new Error("Must not recollect");
						},
					},
				},
			});
			await expect(root.run((scope) => replay.publishDraft(request, scope))).rejects.toBeInstanceOf(Error);
			const failed = failedInspection(original);
			await expect(
				root.run((scope) => replay.operation(originScope, request.operationId, scope)),
			).resolves.toStrictEqual(failed);
			await expect(
				root.run((scope) => replay.operations(originScope, { status: "failed" }, scope)),
			).resolves.toStrictEqual({ items: [failed] });
			const next = { ...request, operationId: newOperationId() };
			await root.run((scope) => new Publications(root, gate).publishDraft(next, scope));
			const nextOwned = ownDraftPublication(next, root.identity.storageId, root.modelLimits);
			const nextRecord = await storedRecord(root, nextOwned);
			expect(nextRecord.result.version.ref).toStrictEqual({
				...original.result.version.ref,
				version: 2,
			});
		});
	});

	it("recovers sealed bytes when capture journalling was interrupted, without adopting later draft edits", async () => {
		await withReferenceStore(async (root) => {
			const { request, gate, draft } = await draftPublication(root);
			const publisher = new Publications(root, gate, { recordIo: interruptedRecordWrite(2) });
			await expect(root.run((scope) => publisher.publishDraft(request, scope))).rejects.toBeInstanceOf(AtomicFileError);
			const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
			const record = await storedRecord(root, owned);
			expect(record.state).toBe("draft-reserved");
			await writeFile(join(draft.directory, draft.entryFile), "Edited draft");
			const replay = new Publications(root, gate);
			const result = await root.run((scope) => replay.publishDraft(request, scope));
			const published = join(root.versionPath(result.version.ref), "files", "index.html");
			await expect(readFile(published, "utf8")).resolves.toBe("Original draft");
			expect(result.version.ref).toStrictEqual(record.result.version.ref);
		});
	});

	it.each(["description", "draft", "anchor"])("rejects same-ID changes to original %s semantics", async (change) => {
		await withReferenceStore(async (root) => {
			const { request, gate } = await draftPublication(root);
			const publisher = new Publications(root, gate);
			await root.run((scope) => publisher.publishDraft(request, scope));
			const changed = changedRequest(request, change);
			await expect(root.run((scope) => publisher.publishDraft(changed, scope))).rejects.toStrictEqual(
				new PublicationConflictError("operation"),
			);
		});
	});

	it.each(["artefactId", "bindingId", "sessionId", "workspaceId"] as const)(
		"rejects a different draft birth-owner %s",
		async (field) => {
			await withReferenceStore(async (root) => {
				const { request, gate, draft } = await draftPublication(root, wrongOwner(field));
				const publisher = new Publications(root, gate);
				await expect(root.run((scope) => publisher.publishDraft(request, scope))).rejects.toStrictEqual(
					new DraftConflictError(draft.id),
				);
				expect(gate.consumed).toStrictEqual([]);
			});
		},
	);

	it("rejects a draft outside the current binding association", async () => {
		await withReferenceStore(async (root) => {
			const { request, gate } = await draftPublication(root);
			gate.binding = {
				id: gate.binding.id,
				artefactId: gate.binding.artefactId,
				generation: gate.binding.generation,
				feedback: gate.binding.feedback,
			};
			const publisher = new Publications(root, gate);
			await expect(root.run((scope) => publisher.publishDraft(request, scope))).rejects.toStrictEqual(
				new PublicationConflictError("generation"),
			);
		});
	});

	it("retains the original birth owner across later binding generations and keeps head and generation CAS independent", async () => {
		await withReferenceStore(async (root) => {
			const { request, gate, draft, owner } = await draftPublication(root);
			const publisher = new Publications(root, gate);
			const first = await root.run((scope) => publisher.publishDraft(request, scope));
			const next = {
				...request,
				operationId: newOperationId(),
				origin: { ...request.origin, bindingGeneration: first.successorBinding.generation },
				request: { ...request.request, expectedBindingGeneration: first.successorBinding.generation, base_version: 1 },
			};
			await writeFile(join(draft.directory, draft.entryFile), "Second draft");
			const second = await root.run((scope) => publisher.publishDraft(next, scope));
			const record = await storedRecord(root, ownDraftPublication(next, root.identity.storageId, root.modelLimits));
			expect(record.draftSource?.birthOwner).toStrictEqual(owner);
			expect(second.version.ref).toStrictEqual({ ...first.version.ref, version: 2 });
			const staleGeneration = { ...next, operationId: newOperationId(), request: { ...next.request, base_version: 2 } };
			await expect(root.run((scope) => publisher.publishDraft(staleGeneration, scope))).rejects.toStrictEqual(
				new PublicationConflictError("generation"),
			);
			const staleHead = {
				...next,
				operationId: newOperationId(),
				origin: { ...next.origin, bindingGeneration: second.successorBinding.generation },
				request: { ...next.request, expectedBindingGeneration: second.successorBinding.generation },
			};
			await expect(root.run((scope) => publisher.publishDraft(staleHead, scope))).rejects.toStrictEqual(
				new PublicationConflictError("head"),
			);
		});
	});

	it("rejects a non-advancing allocation when another binding publishes the requested base during collector handoff", async () => {
		await withReferenceStore(async (root) => {
			const { request: initial, gate } = await draftPublication(root);
			const request = { ...initial, request: { ...initial.request, base_version: 2 } };
			const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
			const target = root.operationPaths(owned.operation).lock;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const locks = collectorHandoff(root, target, entered.resolve, release.promise);
			const admitted = await StoreRoot.open(root.path, { locks });
			const publisher = new Publications(admitted, gate);
			const pending = admitted.run((scope) => publisher.publishDraft(request, scope));
			const observed = Promise.allSettled([pending]);
			try {
				await entered.promise;
				const original = await storedRecord(root, owned);
				const otherGate = new PublicationProtocol();
				const bindingId = draftIdentifier("binding", "binding_22222222-2222-4222-8222-222222222222");
				otherGate.binding = {
					...otherGate.binding,
					id: bindingId,
					feedback: { ...otherGate.binding.feedback, bindingId },
				};
				const input = publicationInput();
				const winner = await root.run((scope) =>
					new Publications(root, otherGate).publish(
						{
							...input,
							origin: { ...input.origin, bindingId },
							request: { ...input.request, bindingId },
						},
						scope,
					),
				);
				release.resolve();
				const outcomes = await observed;
				expect({
					candidate: original.result.version.ref.version,
					base: original.base_version,
					winner: winner.version.ref.version,
					outcomes,
					consumed: gate.consumed,
				}).toStrictEqual({
					candidate: 1,
					base: 2,
					winner: 2,
					outcomes: [{ status: "rejected", reason: new PublicationConflictError("head") }],
					consumed: [],
				});
				const failed = failedInspection(original, "conflict");
				await expect(storedRecord(root, owned)).resolves.toStrictEqual({
					...original,
					state: "draft-failed",
					failure: failed.error,
				});
				await expect(
					admitted.run((scope) => publisher.operation(originScope, request.operationId, scope)),
				).resolves.toStrictEqual(failed);
				await expect(root.locks.probe(root.artefactPaths(gate.binding.artefactId).lock)).resolves.toBe("free");
			} finally {
				release.resolve();
				await observed;
				await admitted.close();
			}
		});
	});

	it("checks the draft owner independently of the artefact's creation provenance", async () => {
		await withReferenceStore(async (root) => {
			const first = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope),
			);
			const gate = new PublicationProtocol();
			const bindingId = draftIdentifier("binding", "binding_22222222-2222-4222-8222-222222222222");
			gate.binding = {
				...gate.binding,
				id: bindingId,
				feedback: { kind: "pi", sessionId: "other-session", bindingId },
			};
			const owner = {
				artefactId: gate.binding.artefactId,
				bindingId,
				generation: gate.binding.generation,
				sessionId: "other-session",
				workspaceId: "other-workspace",
			};
			const draft = await root.run((scope) => new Drafts(root).create({ owner, format: "html" }, scope));
			gate.binding = { ...gate.binding, draft };
			await writeFile(join(draft.directory, draft.entryFile), "Different session's draft");
			const { initialArtefact: _initialArtefact, ...input } = publicationInput();
			const request = {
				...input,
				origin: { ...input.origin, sessionId: owner.sessionId, bindingId },
				request: {
					...input.request,
					bindingId,
					base_version: first.version.ref.version,
					source: { kind: "draft", draftId: draft.id },
				},
			};
			const publisher = new Publications(root, gate);
			const result = await root.run((scope) => publisher.publishDraft(request, scope));
			expect(result.version.ref).toStrictEqual({ ...first.version.ref, version: 2 });
			const record = await storedRecord(root, ownDraftPublication(request, root.identity.storageId, root.modelLimits));
			expect(record.draftSource?.birthOwner).toStrictEqual(owner);
		});
	});

	it("rejects draft inheritance before allocating when the head disagrees with its canonical commit", async () => {
		await withReferenceStore(async (root) => {
			const { input, publisher, predecessor } = await draftAfterAppDataPredecessor(root);
			const manifest = await root.run((scope) => readReferenceManifest(root, predecessor.version.ref, scope));
			const paths = root.artefactPaths(predecessor.version.ref.artefactId);
			const claim = root.allocationPath(predecessor.version.ref);
			const claimBytes = await readFile(claim, "utf8");
			const forged = JSON.stringify({ ...manifest, versions: [{ ...predecessor.version, appData: true }] });
			await writeFile(paths.manifest, forged);
			const owned = ownDraftPublication(input, root.identity.storageId, root.modelLimits);
			await expect(root.run((scope) => publisher.publishDraft(input, scope))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			await expect(readFile(paths.manifest, "utf8")).resolves.toStrictEqual(forged);
			await expect(readFile(root.operationPaths(owned.operation).record, "utf8")).rejects.toMatchObject({
				code: "ENOENT",
			});
			await expect(readdir(paths.allocations)).resolves.toStrictEqual([basename(claim)]);
			await expect(readFile(claim, "utf8")).resolves.toStrictEqual(claimBytes);
		});
	});

	it.each([
		{ state: "draft-reserved", interrupt: (): PublicationOptions => ({ recordIo: interruptedRecordWrite(2) }) },
		{ state: "capturing", interrupt: (): PublicationOptions => ({ rename: interruptManifest }) },
	])(
		"preserves the $state draft journal when opt-in disagrees with the checked predecessor",
		async ({ state, interrupt }) => {
			await withReferenceStore(async (root) => {
				const { input, gate, publisher } = await draftAfterAppDataPredecessor(root);
				const interrupted = new Publications(root, gate, interrupt());
				await assertReservedInterruption(root.run((scope) => interrupted.publishDraft(input, scope)));
				const owned = ownDraftPublication(input, root.identity.storageId, root.modelLimits);
				const record = await storedRecord(root, owned);
				expect(record.state).toBe(state);
				const { record: operation } = root.operationPaths(owned.operation);
				const { manifest } = root.artefactPaths(record.binding.artefactId);
				const before = await readFile(manifest, "utf8");
				const inconsistent = JSON.stringify({
					...record,
					result: { ...record.result, version: { ...record.result.version, appData: true } },
				});
				await writeFile(operation, inconsistent);
				const reconcile = () =>
					root.run((scope) => publisher.reconcile(originScope, owned.operation.operationId, scope));
				const unchanged = async () => {
					expect({
						manifest: await readFile(manifest, "utf8"),
						journal: await readFile(operation, "utf8"),
					}).toStrictEqual({
						manifest: before,
						journal: inconsistent,
					});
				};
				await expect(reconcile()).rejects.toBeInstanceOf(StorageRecordError);
				await unchanged();
				await expect(root.run((scope) => publisher.publishDraft(input, scope))).rejects.toBeInstanceOf(
					StorageRecordError,
				);
				await unchanged();

				await writeFile(operation, JSON.stringify(record));
				const source = new OwnedFiles([{ path: "index.html", content: { kind: "utf8", text: "Original draft" } }]);
				const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(source));
				await expect(reconcile()).resolves.toStrictEqual(
					inspection(record, {
						...record.result,
						version: {
							...record.result.version,
							sha256: inventory.digest,
							files: inventory.files.map(({ path, bytes, sha256 }) => ({
								path,
								bytes,
								sha256,
								mediaType: "text/html",
							})),
						},
					}),
				);
			});
		},
	);

	it("reconciles captured original bytes only on the eligible branch", async () => {
		await withReferenceStore(async (root) => {
			const { request, gate, draft } = await draftPublication(root);
			const interrupted = new Publications(root, gate, { rename: interruptManifest });
			await expect(root.run((scope) => interrupted.publishDraft(request, scope))).rejects.toBeInstanceOf(
				AtomicFileError,
			);
			const record = await storedRecord(root, ownDraftPublication(request, root.identity.storageId, root.modelLimits));
			await writeFile(join(draft.directory, draft.entryFile), "Edited draft");
			gate.active = false;
			const publisher = new Publications(root, gate);
			await expect(
				root.run((scope) => publisher.reconcile(originScope, request.operationId, scope)),
			).resolves.toStrictEqual(inspection(record));
			expect(gate.consumed).toStrictEqual([]);
			gate.active = true;
			const captured = checkedCaptured(record);
			await expect(
				root.run((scope) => publisher.reconcile(originScope, request.operationId, scope)),
			).resolves.toStrictEqual(inspection(record, captured.result));
			const published = join(root.versionPath(record.result.version.ref), "files", "index.html");
			await expect(readFile(published, "utf8")).resolves.toBe("Original draft");
		});
	});

	it.each(["missing", "corrupt"])(
		"fails closed on %s captured evidence without recollecting the draft",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { request, gate } = await draftPublication(root);
				const interrupted = new Publications(root, gate, { rename: interruptManifest });
				await expect(root.run((scope) => interrupted.publishDraft(request, scope))).rejects.toBeInstanceOf(
					AtomicFileError,
				);
				const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
				const record = await storedRecord(root, owned);
				const { capture } = root.operationPaths(owned.operation);
				await damageCapture(capture, kind);
				const publisher = new Publications(root, gate);
				const failed = failedInspection(record);
				await expect(
					root.run((scope) => publisher.reconcile(originScope, request.operationId, scope)),
				).resolves.toStrictEqual(failed);
				await checkPreservedCapture(capture, kind);
			});
		},
	);

	it.each(["throw", "cancel", "completion"])("returns manifest commit evidence after post-rename %s", async (kind) => {
		await withReferenceStore(async (root) => {
			const { request, gate } = await draftPublication(root);
			const abort = new AbortController();
			const publisher = new Publications(
				root,
				gate,
				postCommitFailure(kind, () => {
					abort.abort();
				}),
			);
			const result = await root.run((scope) => publisher.publishDraft(request, scope), abort.signal);
			const record = await storedRecord(root, ownDraftPublication(request, root.identity.storageId, root.modelLimits));
			await expect(
				root.run((scope) => publisher.operation(originScope, request.operationId, scope)),
			).resolves.toStrictEqual(inspection(record, result));
			expect(gate.consumed).toStrictEqual([{ origin: request.origin, result }]);
		});
	});
});
