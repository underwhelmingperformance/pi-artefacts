import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { draftIdentifier, DraftConflictError } from "../../src/domain/draft.ts";
import type { DraftOwner } from "../../src/domain/draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import {
	ownPublication,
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
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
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
	return { input, gate, publisher, predecessor, original };
}

async function storedRecord(root: StoreRoot, request: ReturnType<typeof ownDraftPublication>) {
	const record = await root.run((scope) => root.publications(scope).read(request.operation));
	if (record?.kind !== "publish") {
		throw new Error("Expected a publication receipt");
	}
	return record;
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

async function interruptPublication(root: StoreRoot, attempt: () => Promise<unknown>, state = "capturing") {
	const interruption = new Error("Interrupted publication");
	const interrupt = () => {
		throw interruption;
	};
	const restore = observePublications(
		root,
		state === "draft-reserved" ? { beforeCapture: interrupt } : { beforeCommit: interrupt },
	);
	try {
		await expect(attempt()).rejects.toBe(interruption);
	} finally {
		restore();
	}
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

async function damageCapture(path: string, kind: string): Promise<void> {
	await (kind === "missing" ? rm(path, { recursive: true }) : writeFile(join(path, "sealed.json"), "corrupt evidence"));
}

async function checkPreservedCapture(path: string, kind: string): Promise<void> {
	if (kind !== "corrupt") {
		return;
	}
	await expect(readFile(join(path, "sealed.json"), "utf8")).resolves.toBe("corrupt evidence");
}

function admissionFaults(
	root: StoreRoot,
	target: string,
	kind: "operation-acquire" | "operation-close" | "namespace-close" | "none",
	injected: () => void,
	failure = new Error("Injected acquisition failure"),
): KernelLockProvider {
	const fence = join(root.paths.locks, "operations.lock");
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === target && kind === "operation-acquire") {
				injected();
				throw failure;
			}
			const lock = await root.locks.acquire(path, options);
			if (!((path === fence && kind === "namespace-close") || (path === target && kind === "operation-close"))) {
				return lock;
			}
			return {
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					injected();
					throw new Error("Injected fence release failure");
				},
			};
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

async function acquisitionFailureState(root: StoreRoot, kind: string) {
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
	const publisher = new Publications(root, gate);
	if (kind === "reserved") {
		await interruptPublication(
			root,
			() => root.run((scope) => publisher.publishDraft(request, scope)),
			"draft-reserved",
		);
		return fixture;
	}
	const original = structuredClone(gate.binding);
	await root.run((scope) => publisher.publishDraft(request, scope));
	if (kind === "digest") {
		return { ...fixture, request: changedRequest(request, "description") };
	}
	if (kind === "origin") {
		return { ...fixture, request: changedRequest(request, "anchor") };
	}
	if (kind === "scope") {
		gate.binding = original;
		return { ...fixture, request: { ...request, origin: { ...request.origin, consumerId: "other-consumer" } } };
	}
	const receipt = new CatalogueReceipt(root, owned.operation);
	if (kind === "stored-scope") {
		const record = await storedRecord(root, owned);
		receipt.replace({
			...record,
			operation: { ...record.operation, consumerId: "other-consumer" },
			origin: { ...record.origin, consumerId: "other-consumer" },
		});
	}
	if (kind === "corrupt") {
		receipt.damage();
	}
	if (kind === "history") {
		const record = await storedRecord(root, owned);
		receipt.replace({ ...record, result: { ...record.result, version: { ...record.result.version, appData: true } } });
	}
	return fixture;
}

async function rejectedPublication(pending: Promise<unknown>): Promise<Error> {
	const [result] = await Promise.allSettled([pending]);
	if (result?.status === "rejected" && Error.isError(result.reason)) {
		return result.reason;
	}
	throw new Error("Expected an actual publication failure");
}

function storedEvidence(root: StoreRoot, owned: ReturnType<typeof ownDraftPublication>, kind: string) {
	if (["missing", "scope"].includes(kind)) {
		return root.run((scope) => root.publications(scope).read(owned.operation));
	}
	return Promise.resolve(new CatalogueReceipt(root, owned.operation).text());
}

function expectedAcquisitionFailure(original: Readonly<Error>, kind: string) {
	if (["missing", "reserved", "scope"].includes(kind)) {
		return { failure: original, acquired: true };
	}
	if (["kind", "digest", "origin"].includes(kind)) {
		return { failure: new PublicationConflictError("operation"), acquired: false };
	}
	const failure: unknown = expect.any(StorageRecordError);
	return { failure, acquired: false };
}

async function retainedRecoveryFailure(kind: string): Promise<Error> {
	const retained: { failure?: Error } = {};
	await withReferenceStore(async (root) => {
		const { request, gate, draft } = await draftPublication(root);
		let reserved = false;
		observePublications(root, {
			afterReserve: () => {
				reserved = true;
			},
			beforeRead: () => {
				if (reserved && kind === "recovery") {
					throw new Error("Recovery inspection failed");
				}
			},
			beforeFail: () => {
				throw new Error("Failure persistence failed");
			},
		});
		const publisher = new Publications(root, gate, {
			drafts: {
				sourceIo: {
					...nodeDraftSourceIo,
					openRead: async (path) => {
						await writeFile(join(draft.directory, draft.entryFile), "Changed draft length");
						return nodeDraftSourceIo.openRead(path);
					},
				},
			},
		});
		retained.failure = await rejectedPublication(root.run((scope) => publisher.publishDraft(request, scope)));
	});
	if (!retained.failure) {
		throw new Error("Expected a retained publication failure");
	}
	return retained.failure;
}

async function failedRead(root: StoreRoot, kind: string) {
	const { request, gate } = await draftPublication(root);
	const input = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
	const original = new Error("Injected current-call read failure");
	const admitted = await StoreRoot.open(root.path, {
		locks: admissionFaults(
			root,
			root.operationPaths(input.operation).lock,
			kind === "close-error" ? "namespace-close" : "none",
			() => {},
		),
	});
	const abort = new AbortController();
	let reads = 0;
	observePublications(admitted, {
		beforeRead: () => {
			reads += 1;
			if (kind === "close-error" && reads === 1) {
				return;
			}
			if (kind === "cancelled") {
				abort.abort();
			}
			throw original;
		},
	});
	try {
		const publisher = new Publications(admitted, gate);
		const failure = await rejectedPublication(
			admitted.run((scope) => publisher.publishDraft(request, scope), abort.signal),
		);
		const combined = failure instanceof AggregateError;
		return {
			actual: {
				reads,
				primary: (combined ? failure.cause : failure) === original,
				errors: combined ? failure.errors : [],
			},
			expected: {
				reads: kind === "close-error" ? 2 : 1,
				primary: true,
				errors: kind === "close-error" ? [original, new Error("Injected fence release failure")] : [],
			},
		};
	} finally {
		await admitted.close();
	}
}

function failAfterCommit(root: StoreRoot, gate: ReadonlyDeep<PublicationProtocol>, kind: string) {
	const abort = new AbortController();
	let injected = false;
	if (kind === "completion") {
		observePublications(root, {
			afterCommit: () => {
				injected = true;
				throw new Error("Lost acknowledgement");
			},
		});
	}
	const publisher = new Publications(root, {
		eligible: (candidate) => gate.eligible(candidate),
		validate: (origin) => gate.validate(origin),
		consume: (origin, result) => {
			gate.consume(origin, result);
			if (kind === "completion") {
				return;
			}
			injected = true;
			if (kind === "cancel") {
				abort.abort();
				return;
			}
			throw new Error("After commit");
		},
	});
	return { publisher, abort, injected: () => injected };
}

describe("draft publication admission and committed replay", () => {
	it("rejects an over-budget draft reservation before creating a claim or capture", async () => {
		await withReferenceStore(async (root) => {
			const { request, gate } = await draftPublication(root);
			const publisher = new Publications(root, gate);
			const oversized = { ...request, request: { ...request.request, versionDescription: "é".repeat(32_769) } };
			await expect(root.run((scope) => publisher.publishDraft(oversized, scope))).rejects.toBeInstanceOf(
				InputValidationError,
			);
			await expect(readdir(root.paths.operations)).resolves.toStrictEqual([]);
			await expect(
				root.run((scope) => root.publications(scope).claim({ artefactId: gate.binding.artefactId, version: 1 })),
			).resolves.toBeUndefined();
		});
	});

	it.each(["normal", "close-error", "cancelled"])(
		"does not retry a failed authoritative read after %s unwinding",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await failedRead(root, kind);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each([
		{ kind: "recovery", errorName: "PublicationRecoveryError" },
		{ kind: "persistence", errorName: "PublicationFailurePersistenceError" },
	])("preserves the committed result when notification throws an older $kind error", async ({ kind, errorName }) => {
		await withReferenceStore(async (root) => {
			const retained = await retainedRecoveryFailure(kind);
			expect(retained.name).toBe(errorName);
			const { request, ...fixture } = await draftPublication(root);
			const original = await root.run((scope) => new Publications(root, fixture.gate).publishDraft(request, scope));
			const input = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
			const receipt = new CatalogueReceipt(root, input.operation);
			const before = receipt.text();
			const consumed = structuredClone(fixture.gate.consumed);
			let notified = false;
			const publisher = new Publications(
				root,
				Object.assign(fixture.gate, {
					committed: () => {
						notified = true;
						throw retained;
					},
				}),
			);
			await expect(root.run((scope) => publisher.publishDraft(request, scope))).resolves.toStrictEqual(original);
			expect({ notified, records: receipt.text(), consumed: fixture.gate.consumed }).toStrictEqual({
				notified: true,
				records: before,
				consumed,
			});
		});
	});

	it.each(["missing", "reserved", "kind", "digest", "origin", "scope", "stored-scope", "corrupt", "history"])(
		"rejects %s evidence while the operation lock is unavailable",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { request, gate } = await acquisitionFailureState(root, kind);
				const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
				const evidence = () => storedEvidence(root, owned, kind);
				const before = await evidence();
				const consumed = structuredClone(gate.consumed);
				const nativeFailure = Object.assign(new Error("Injected native acquisition failure"), { code: "EIO" });
				const original = new StorageIoError(root.operationPaths(owned.operation).lock, nativeFailure);
				let acquired = false;
				const admitted = await StoreRoot.open(root.path, {
					locks: admissionFaults(
						root,
						root.operationPaths(owned.operation).lock,
						"operation-acquire",
						() => {
							acquired = true;
						},
						original,
					),
				});
				try {
					const publisher = new Publications(admitted, gate);
					const failure = await rejectedPublication(admitted.run((scope) => publisher.publishDraft(request, scope)));
					expect({ failure, acquired }).toStrictEqual(expectedAcquisitionFailure(original, kind));
					expect(original.cause).toBe(nativeFailure);
					expect({ records: await evidence(), consumed: gate.consumed }).toStrictEqual({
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
				const publisher = new Publications(root, gate);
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

	it("keeps the earlier reservation when a different operation wins the head race", async () => {
		await withReferenceStore(async (root) => {
			const { request, gate, owner } = await draftPublication(root);
			const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const publisher = new Publications(root, gate, {
				drafts: {
					sourceIo: {
						...nodeDraftSourceIo,
						openDirectory: async (path) => {
							entered.resolve();
							await release.promise;
							return nodeDraftSourceIo.openDirectory(path);
						},
					},
				},
			});
			const first = root.run((scope) => publisher.publishDraft(request, scope));
			const observed = Promise.allSettled([first]);
			try {
				await Promise.race([entered.promise, first]);
				const reservation = checkedReservation(await storedRecord(root, owned), owned, owner);
				const competitor = new PublicationProtocol();
				competitor.binding = structuredClone(gate.binding);
				const winner = await root.run((scope) => new Publications(root, competitor).publish(publicationInput(), scope));
				release.resolve();
				const outcomes = await observed;
				expect({ outcomes, version: winner.version.ref.version }).toStrictEqual({
					outcomes: [{ status: "rejected", reason: new PublicationConflictError("head") }],
					version: 2,
				});
				await expect(
					root.run((scope) => publisher.operation(originScope, request.operationId, scope)),
				).resolves.toStrictEqual(failedInspection(reservation, "conflict"));
			} finally {
				release.resolve();
				await observed;
			}
		});
	});

	it.each(["detached", "advanced", "original"] as const)(
		"replays the committed result on the %s branch without taking the operation lock",
		async (branch) => {
			await withReferenceStore(async (root) => {
				const { request, gate } = await draftPublication(root);
				const predecessor = gate.binding;
				const original = await root.run((scope) => new Publications(root, gate).publishDraft(request, scope));
				const replayGate = new PublicationProtocol();
				replayGate.binding = { original: predecessor, detached: predecessor, advanced: gate.binding }[branch];
				replayGate.active = branch !== "detached";
				const consumption = { original: [{ origin: request.origin, result: original }], detached: [], advanced: [] };
				const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
				let injected = false;
				const admitted = await StoreRoot.open(root.path, {
					locks: admissionFaults(root, root.operationPaths(owned.operation).lock, "operation-acquire", () => {
						injected = true;
					}),
				});
				try {
					const replay = await admitted.run((scope) =>
						new Publications(admitted, replayGate).publishDraft(request, scope),
					);
					expect({
						replay,
						injected,
						consumed: replayGate.consumed,
						operationLock: await root.locks.probe(root.operationPaths(owned.operation).lock),
						namespaceLock: await root.locks.probe(join(root.paths.locks, "operations.lock")),
					}).toStrictEqual({
						replay: original,
						injected: false,
						consumed: consumption[branch],
						operationLock: "free",
						namespaceLock: "free",
					});
				} finally {
					await admitted.close();
				}
			});
		},
	);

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
			const selected = Promise.withResolvers<void>();
			const selection: { observed?: () => void } = {};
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
			});
			observePublications(root, {
				afterRead: () => selection.observed?.(),
				beforeCommit: async () => {
					entered.resolve();
					await release.promise;
				},
			});
			const pending = root.run((scope) => {
				const publication = publisher.publishDraft(request, scope);
				request.request.versionDescription = "Caller edit";
				return publication;
			});
			void Promise.allSettled([pending]);
			try {
				await Promise.race([entered.promise, pending]);
				await writeFile(join(draft.directory, draft.entryFile), "Edited draft");
				selection.observed = selected.resolve;
				const duplicate = root.run((scope) => publisher.publishDraft(original, scope));
				await Promise.race([selected.promise, duplicate]);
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
			const publisher = new Publications(root, gate);
			await interruptPublication(
				root,
				() => root.run((scope) => publisher.publishDraft(request, scope)),
				"draft-reserved",
			);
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

	it("keeps a failed allocation when another binding subsequently publishes the requested base", async () => {
		await withReferenceStore(async (root) => {
			const { request: initial, gate } = await draftPublication(root);
			const request = { ...initial, request: { ...initial.request, base_version: 2 } };
			const owned = ownDraftPublication(request, root.identity.storageId, root.modelLimits);
			const publisher = new Publications(root, gate);
			const outcomes = await Promise.allSettled([root.run((scope) => publisher.publishDraft(request, scope))]);
			const original = await storedRecord(root, owned);
			const otherGate = new PublicationProtocol();
			const bindingId = draftIdentifier("binding", "binding_22222222-2222-4222-8222-222222222222");
			const generation = draftIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222");
			otherGate.binding = {
				...otherGate.binding,
				id: bindingId,
				generation,
				feedback: { ...otherGate.binding.feedback, bindingId },
			};
			const input = publicationInput();
			const winner = await root.run((scope) =>
				new Publications(root, otherGate).publish(
					{
						...input,
						origin: { ...input.origin, bindingId, bindingGeneration: generation },
						request: { ...input.request, bindingId, expectedBindingGeneration: generation },
					},
					scope,
				),
			);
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
				root.run((scope) => publisher.operation(originScope, request.operationId, scope)),
			).resolves.toStrictEqual(failed);
			await expect(
				root.run((scope) => publisher.reconcile(originScope, request.operationId, scope)),
			).resolves.toStrictEqual(failed);
		});
	});

	it("checks the draft owner independently of the artefact's creation provenance", async () => {
		await withReferenceStore(async (root) => {
			const first = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope),
			);
			const gate = new PublicationProtocol();
			const bindingId = draftIdentifier("binding", "binding_22222222-2222-4222-8222-222222222222");
			const generation = draftIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222");
			gate.binding = {
				...gate.binding,
				id: bindingId,
				generation,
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
				origin: { ...input.origin, sessionId: owner.sessionId, bindingId, bindingGeneration: generation },
				request: {
					...input.request,
					bindingId,
					expectedBindingGeneration: generation,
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

	it("allows a draft to enable application data when the base disabled it", async () => {
		await withReferenceStore(async (root) => {
			const { input, publisher } = await draftAfterAppDataPredecessor(root);
			const request = { ...input, request: { ...input.request, appData: true } };
			const result = await root.run((scope) => publisher.publishDraft(request, scope));
			expect(result.version.appData).toBe(true);
			await expect(root.run((scope) => publisher.publishDraft(request, scope))).resolves.toStrictEqual(result);
		});
	});

	it("rejects draft inheritance before allocating when the head disagrees with its canonical commit", async () => {
		await withReferenceStore(async (root) => {
			const { input, publisher, predecessor, original } = await draftAfterAppDataPredecessor(root);
			const { operation } = ownPublication(original, root.identity.storageId, root.modelLimits);
			const receipt = new CatalogueReceipt(root, operation);
			const forged = {
				...receipt.read(),
				result: { ...predecessor, version: { ...predecessor.version, appData: true } },
			};
			receipt.replace(forged);
			const owned = ownDraftPublication(input, root.identity.storageId, root.modelLimits);
			await expect(root.run((scope) => publisher.publishDraft(input, scope))).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			expect(receipt.read()).toStrictEqual(forged);
			await expect(root.run((scope) => root.publications(scope).read(owned.operation))).resolves.toBeUndefined();
			await expect(
				root.run((scope) => root.publications(scope).claim({ ...predecessor.version.ref, version: 2 })),
			).resolves.toBeUndefined();
		});
	});

	it.each(["draft-reserved", "capturing"])(
		"preserves the %s draft journal when opt-in disagrees with the checked predecessor",
		async (state) => {
			await withReferenceStore(async (root) => {
				const { input, publisher, predecessor } = await draftAfterAppDataPredecessor(root);
				await interruptPublication(root, () => root.run((scope) => publisher.publishDraft(input, scope)), state);
				const owned = ownDraftPublication(input, root.identity.storageId, root.modelLimits);
				const record = await storedRecord(root, owned);
				expect(record.state).toBe(state);
				const receipt = new CatalogueReceipt(root, owned.operation);
				const inconsistent = {
					...record,
					result: { ...record.result, version: { ...record.result.version, appData: true } },
				};
				receipt.replace(inconsistent);
				const reconcile = () =>
					root.run((scope) => publisher.reconcile(originScope, owned.operation.operationId, scope));
				const unchanged = async () => {
					expect({
						head: await root.run((scope) => root.publications(scope).head(predecessor.version.ref.artefactId)),
						journal: receipt.read(),
					}).toStrictEqual({
						head: predecessor.version,
						journal: inconsistent,
					});
				};
				await expect(reconcile()).rejects.toBeInstanceOf(StorageRecordError);
				await unchanged();
				await expect(root.run((scope) => publisher.publishDraft(input, scope))).rejects.toBeInstanceOf(
					StorageRecordError,
				);
				await unchanged();
				receipt.replace(record);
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
			const interrupted = new Publications(root, gate);
			await interruptPublication(root, () => root.run((scope) => interrupted.publishDraft(request, scope)));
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
				const interrupted = new Publications(root, gate);
				await interruptPublication(root, () => root.run((scope) => interrupted.publishDraft(request, scope)));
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

	it.each(["throw", "cancel", "completion"])("returns the SQLite receipt after post-commit %s", async (kind) => {
		await withReferenceStore(async (root) => {
			const { request, gate } = await draftPublication(root);
			const { publisher, abort, injected } = failAfterCommit(root, gate, kind);
			const result = await root.run((scope) => publisher.publishDraft(request, scope), abort.signal);
			const record = await storedRecord(root, ownDraftPublication(request, root.identity.storageId, root.modelLimits));
			await expect(
				root.run((scope) => publisher.operation(originScope, request.operationId, scope)),
			).resolves.toStrictEqual(inspection(record, result));
			expect({ injected: injected(), consumed: gate.consumed }).toStrictEqual({
				injected: true,
				consumed: [{ origin: request.origin, result }],
			});
		});
	});
});
