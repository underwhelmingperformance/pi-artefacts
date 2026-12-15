import { constants } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import type { PublishInput } from "../../src/api/types.ts";
import {
	decodePublicationRecord,
	ownPublication,
	publicationRecordId,
	PublicationConflictError,
} from "../../src/domain/publication.ts";
import type { CommittedPublication, PublicationOperation, PublicationRecord } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { PiPublicationRegistryAppend, PUBLICATION_REFERENCE_TYPE } from "../../src/pi/publication-registry.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { readAtomicText } from "../../src/storage/atomic-file.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { PublicationGate } from "../../src/storage/publications.ts";
import { readReferenceManifest } from "../../src/storage/retained-reference-metadata.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { registryFixture } from "../pi/publication-registry-fixture.ts";
import {
	nextPublication,
	publicationInput,
	PublicationProtocol,
	RecordingPublicationProtocol,
} from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

vi.mock(import("node:fs/promises"), { spy: true });
vi.mock(import("../../src/storage/atomic-file.ts"), { spy: true });

const originScope = { sessionId: "session", consumerId: "consumer" };

async function rejected(pending: Promise<unknown>): Promise<Error> {
	const [outcome] = await Promise.allSettled([pending]);
	if (outcome.status !== "rejected" || !Error.isError(outcome.reason)) {
		throw new Error("Expected a native reconciliation failure");
	}
	return outcome.reason;
}

async function stage(
	root: StoreRoot,
	gate: PublicationGate,
	input: unknown = publicationInput(),
): Promise<PublicationRecord> {
	await expect(
		root.run((scope) =>
			new Publications(root, gate, {
				rename: () => {
					throw new Error("Interrupted manifest replacement");
				},
			}).publish(input, scope),
		),
	).rejects.toBeInstanceOf(AtomicFileError);
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
	return decodePublicationRecord(raw, owned.operation, root.modelLimits);
}

function inspection(
	record: PublicationRecord,
	registry = record.registry,
): Extract<PublicationOperation, { readonly status: "committed" }> {
	return {
		kind: "publish",
		operationId: record.operation.operationId,
		origin: record.origin,
		requestDigest: record.requestDigest,
		recordId: publicationRecordId(record.operation),
		status: "committed",
		result: record.result,
		...(registry
			? {
					receipt: {
						operationId: record.operation.operationId,
						binding: record.result.successorBinding,
						version: record.result.version,
						registry,
					},
				}
			: {}),
	};
}

async function pendingAppDataInput(
	root: StoreRoot,
	publisher: Publications,
	predecessor: boolean | undefined,
	setting: Pick<PublishInput, "appData" | "title">,
) {
	const initial = publicationInput();
	if (predecessor === undefined) {
		return { ...initial, request: { ...initial.request, ...setting } };
	}
	const first = await root.run((scope) =>
		publisher.publish({ ...initial, request: { ...initial.request, appData: predecessor } }, scope),
	);
	const next = nextPublication(initial, first);
	return { ...next, request: { ...next.request, ...setting } };
}

async function predecessorCompletion(
	root: StoreRoot,
	consumer: "replay" | "reconciliation",
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const gate = new PublicationProtocol();
	const original = publicationInput();
	const initial = { ...original, request: { ...original.request, appData: true } };
	let manifestCommitted = false;
	const predecessor = await root.run((scope) =>
		new Publications(root, gate, {
			rename: (source, destination) => {
				nodeAtomicMetadataIo.rename(source, destination);
				manifestCommitted = true;
			},
			recordIo: {
				...nodeAtomicFileIo,
				rename: (source, destination) =>
					manifestCommitted
						? Promise.reject(new Error("Interrupted predecessor journal completion"))
						: nodeAtomicFileIo.rename(source, destination),
			},
		}).publish(initial, scope),
	);
	const owned = ownPublication(initial, root.identity.storageId, root.modelLimits);
	const predecessorPath = root.operationPaths(owned.operation).record;
	const readPredecessor = async () => {
		const value: unknown = JSON.parse(await readFile(predecessorPath, "utf8"));
		return decodePublicationRecord(value, owned.operation, root.modelLimits);
	};
	const incomplete = await readPredecessor();
	const input = nextPublication(original, predecessor);
	const pending = await stage(root, gate, input);
	const readManifest = () => root.run((scope) => readReferenceManifest(root, predecessor.version.ref, scope));
	const before = await readManifest();
	const fence = join(root.paths.locks, "operations.lock");
	const reading = Promise.withResolvers<void>();
	const releaseRead = Promise.withResolvers<void>();
	const writerEntering = Promise.withResolvers<void>();
	const writerLocks = new KernelLocks();
	const writer = await StoreRoot.open(root.path, {
		locks: {
			probe: (path) => writerLocks.probe(path),
			acquire: (path, options) => {
				if (path === fence) {
					writerEntering.resolve();
				}
				return writerLocks.acquire(path, options);
			},
		},
	});
	const atCapture = Promise.withResolvers<void>();
	const releaseCapture = Promise.withResolvers<void>();
	let pausedPredecessorRead = false;
	let pausedCaptureRead = false;
	const publisher = new Publications(root, gate, {
		recordIo: {
			...nodeAtomicFileIo,
			open: async (path, flags, mode) => {
				const handle = await nodeAtomicFileIo.open(path, flags, mode);
				if (path === predecessorPath && !pausedPredecessorRead) {
					pausedPredecessorRead = true;
					reading.resolve();
					await releaseRead.promise;
				}
				return handle;
			},
		},
		captureReadIo: {
			openRead: async (path) => {
				if (!pausedCaptureRead) {
					pausedCaptureRead = true;
					atCapture.resolve();
					await releaseCapture.promise;
				}
				return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			},
		},
	});
	const resumed = root.run<CommittedPublication | PublicationOperation>((scope) =>
		consumer === "replay"
			? publisher.publish(input, scope)
			: publisher.reconcile(originScope, input.operationId, scope),
	);
	const writerRun: { completing?: Promise<PublicationOperation> } = {};
	try {
		await Promise.race([reading.promise, resumed]);
		const duringRead = await root.locks.probe(fence);
		const completing = writer.run((scope) =>
			new Publications(writer, gate).reconcile(originScope, initial.operationId, scope),
		);
		writerRun.completing = completing;
		await Promise.race([writerEntering.promise, completing]);
		if (duringRead === "free") {
			// Reproduce the replacement before the unfenced reader can verify the journal identity.
			await completing;
		}
		releaseRead.resolve();
		await Promise.race([atCapture.promise, resumed]);
		const completed = await completing;
		const atFirstCaptureRead = await root.locks.probe(fence);
		const journal = await readPredecessor();
		const manifest = await readManifest();
		releaseCapture.resolve();
		return {
			actual: {
				initialState: incomplete.state,
				duringRead,
				atFirstCaptureRead,
				journal,
				manifest,
				completed,
				resumed: await resumed,
			},
			expected: {
				initialState: "capturing",
				duringRead: "held",
				atFirstCaptureRead: "free",
				journal: { ...incomplete, state: "committed" },
				manifest: before,
				completed: inspection(incomplete),
				resumed: consumer === "replay" ? pending.result : inspection(pending),
			},
		};
	} finally {
		releaseRead.resolve();
		releaseCapture.resolve();
		await Promise.allSettled([resumed, writerRun.completing]);
		await writer.close();
	}
}

describe("pending publication application data", () => {
	it.each(["replay", "reconciliation"] as const)(
		"fences inherited application data during same-head journal completion on %s",
		(consumer) =>
			withReferenceStore(async (root) => {
				const { actual, expected } = await predecessorCompletion(root, consumer);
				expect(actual).toStrictEqual(expected);
			}),
	);

	it.each([
		{ scenario: "first omission", predecessor: undefined, request: {}, inconsistent: true },
		{ scenario: "explicit false", predecessor: true, request: { appData: false }, inconsistent: true },
		{ scenario: "inheritance from an enabled predecessor", predecessor: true, request: {}, inconsistent: false },
		{
			scenario: "first omission with a matching journal request",
			predecessor: undefined,
			request: {},
			inconsistent: true,
			journalRequest: { requestedAppData: true },
		},
		{
			scenario: "explicit false and a custom title with a matching journal request",
			predecessor: true,
			request: { appData: false, title: "Explicit title" },
			inconsistent: true,
			journalRequest: { requestedAppData: true },
		},
		{
			scenario: "explicit true with a matching journal request",
			predecessor: true,
			request: { appData: true, title: "Title" },
			inconsistent: false,
			journalRequest: { requestedAppData: false },
		},
	])("rejects inconsistent $scenario evidence on retry and reconciliation", async (testCase) => {
		await withReferenceStore(async (root) => {
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate);
			const input = await pendingAppDataInput(root, publisher, testCase.predecessor, testCase.request);
			const record = await stage(root, gate, input);
			const { record: recordPath } = root.operationPaths(record.operation);
			const inconsistent = JSON.stringify({
				...record,
				...testCase.journalRequest,
				result: { ...record.result, version: { ...record.result.version, appData: testCase.inconsistent } },
			});
			await writeFile(recordPath, inconsistent);
			const readManifest = () => root.run((scope) => readReferenceManifest(root, record.result.version.ref, scope));
			const before = await readManifest();
			const reconcile = () => root.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
			await expect(reconcile()).rejects.toBeInstanceOf(StorageRecordError);
			await expect(root.run((scope) => publisher.publish(input, scope))).rejects.toBeInstanceOf(StorageRecordError);
			expect({ journal: await readFile(recordPath, "utf8"), manifest: await readManifest() }).toStrictEqual({
				journal: inconsistent,
				manifest: before,
			});
			await writeFile(recordPath, JSON.stringify(record));
			await expect(reconcile()).resolves.toStrictEqual(inspection(record));
			await expect(root.run((scope) => publisher.publish(input, scope))).resolves.toStrictEqual(record.result);
		});
	});
});

describe("committed file publication application data", () => {
	it("rejects a contradictory journal request on checked replay and reconciliation", async () => {
		await withReferenceStore(async (root) => {
			const publisher = new Publications(root, new PublicationProtocol());
			const initial = publicationInput();
			const input = { ...initial, request: { ...initial.request, appData: true } };
			const publish = () => root.run((scope) => publisher.publish(input, scope));
			const reconcile = () => root.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
			const committed = await publish();
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const { record: path } = root.operationPaths(operation);
			const original = await readFile(path, "utf8");
			const record = decodePublicationRecord(JSON.parse(original), operation, root.modelLimits);
			const inconsistent = JSON.stringify({ ...record, requestedAppData: false });
			const readManifest = () => root.run((scope) => readReferenceManifest(root, committed.version.ref, scope));
			const manifest = await readManifest();

			await writeFile(path, inconsistent);
			await expect(publish()).rejects.toBeInstanceOf(StorageRecordError);
			await expect(reconcile()).rejects.toBeInstanceOf(StorageRecordError);
			expect({ journal: await readFile(path, "utf8"), manifest: await readManifest() }).toStrictEqual({
				journal: inconsistent,
				manifest,
			});

			await writeFile(path, original);
			await expect(publish()).resolves.toStrictEqual(committed);
			await expect(reconcile()).resolves.toStrictEqual(inspection(record));
		});
	});
});

async function nativeDrainEvidence(root: StoreRoot, mode: string, detached: boolean) {
	const gate = new RecordingPublicationProtocol();
	gate.transition = !mode.startsWith("recorded");
	const record = await stage(root, gate);
	if (mode.startsWith("inspected")) {
		await root.run((scope) =>
			new Publications(root, gate).publish({ ...publicationInput(), operationId: record.operation.operationId }, scope),
		);
	}
	const target = root.operationPaths(record.operation).lock;
	const childFailure = new Error("Native work failed after reconciliation callback completion");
	const unrelated = new Error("Unrelated admission failure");
	const precommit = new Error("Manifest rename failed before commit");
	const notification = new Error("Eligibility notification failed after commit proof");
	const registryWrite = new Error("Journal replacement failed after checked registry recording");
	const notificationProof: { opens?: number } = {};
	const manifestOpens = () =>
		vi.mocked(open).mock.calls.filter(([path]) => path === root.artefactPaths(record.binding.artefactId).manifest)
			.length;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const abort = new AbortController();
	const events: string[] = [];
	const acquired: string[] = [];
	const closed: string[] = [];
	let armed = false;
	let injected = false;
	let committed = mode.startsWith("inspected");
	const lease: { path?: string } = {};
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const observed = armed;
			const lock = await root.locks.acquire(path, options);
			if (observed) {
				acquired.push(path);
			}
			return {
				...lock,
				run: (use, signal) =>
					lock.run(async (scope) => {
						const [outcome] = await Promise.allSettled([Promise.try(() => use(scope))]);
						if (armed && path === target && !injected) {
							injected = true;
							void scope.track(async () => {
								events.push("child-entered");
								entered.resolve();
								await release.promise;
								events.push("child-drained");
								throw childFailure;
							});
							events.push("callback-settled");
						}
						if (outcome.status === "rejected") {
							throw outcome.reason;
						}
						return outcome.value;
					}, signal),
				close: async () => {
					await lock.close();
					if (observed) {
						closed.push(path);
					}
					if (path === lease.path) {
						events.push("lease-closed");
					}
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	lease.path = join(admitted.paths.leases, `runtime-${admitted.leaseId}.lock`);
	let registryAttempted = false;
	const publisher = new Publications(
		admitted,
		{
			eligible: (candidate) => gate.eligible(candidate),
			validate: (origin) => {
				if (committed && mode.includes("notification")) {
					notificationProof.opens ??= manifestOpens();
					vi.mocked(readAtomicText).mockRejectedValue(new Error("Later operation I/O unavailable"));
					throw notification;
				}
				return gate.validate(origin);
			},
			consume: (origin, result) => {
				gate.consume(origin, result);
			},
			record: (origin, id, result) => {
				const registry = gate.record(origin, id, result);
				registryAttempted = true;
				return registry;
			},
		},
		{
			...(mode.startsWith("recorded-write")
				? {
						recordIo: {
							...nodeAtomicFileIo,
							rename: (source, destination) => {
								if (!registryAttempted) {
									return nodeAtomicFileIo.rename(source, destination);
								}
								if (mode === "recorded-write-unavailable") {
									vi.mocked(readAtomicText).mockRejectedValue(new Error("Recovery reads unavailable"));
								}
								if (mode === "recorded-write-cancelled") {
									abort.abort();
								}
								return Promise.reject(registryWrite);
							},
						},
					}
				: {}),
			rename: (source, destination) => {
				if (mode === "precommit") {
					throw precommit;
				}
				nodeAtomicMetadataIo.rename(source, destination);
				committed = true;
				if (mode === "notification-after-proof") {
					throw new Error("Real rename reported failure");
				}
			},
		},
	);
	const replay: { pending?: Promise<PublicationOperation>; closedAtReceipt?: readonly string[] } = {};
	const drained = admitted.run<PublicationOperation | void>((scope) => {
		armed = true;
		replay.pending = Promise.try(async () => {
			const result = await publisher.reconcile(originScope, record.operation.operationId, scope);
			events.push("receipt");
			replay.closedAtReceipt = closed.toSorted();
			return result;
		});
		void Promise.allSettled([replay.pending]);
		if (mode === "sibling" || mode === "recorded-write-sibling") {
			void scope.track(() => Promise.reject(unrelated));
		}
		if (mode === "parent" || mode === "recorded-write-parent") {
			return Promise.try(async () => {
				await replay.pending;
				throw unrelated;
			});
		}
		return detached ? Promise.resolve() : replay.pending;
	}, abort.signal);
	const observed = Promise.allSettled([drained]);
	try {
		await entered.promise;
		if (mode === "cancelled") {
			abort.abort();
		}
		const closing = admitted.close();
		const before = await probeRuntimeLease(admitted.paths.leases, admitted.leaseId);
		release.resolve();
		const [outcome] = await observed;
		if (!replay.pending) {
			throw new Error("Expected actual reconciliation admission");
		}
		const [operation] = await Promise.allSettled([replay.pending]);
		await closing;
		const successful = mode !== "precommit";
		const independent = ["parent", "sibling", "recorded-write-parent", "recorded-write-sibling"].includes(mode);
		const expectedOperation = inspection(
			record,
			mode.includes("notification")
				? undefined
				: {
						status: "pending",
						recordId: publicationRecordId(record.operation),
						reason: "transition",
					},
		);
		const recordedOperation = inspection(record, {
			status: "recorded",
			recordId: publicationRecordId(record.operation),
			persistence: "session-managed",
		});
		const expected = mode.startsWith("recorded") ? recordedOperation : expectedOperation;
		return {
			actual: {
				before,
				after: await probeRuntimeLease(admitted.paths.leases, admitted.leaseId),
				operation: successful ? operation : operation.status,
				drained: successful && !independent ? outcome : outcome.status,
				unrelatedRetained: outcome.status === "rejected" && outcome.reason === unrelated,
				callbackBeforeDrain: events.indexOf("callback-settled") < events.indexOf("child-drained"),
				closedAtReceipt: successful ? replay.closedAtReceipt : closed.toSorted(),
				receiptAfterDrain: successful && events.indexOf("receipt") > events.indexOf("child-drained"),
				leaseAfterReceipt: successful && events.indexOf("lease-closed") > events.indexOf("receipt"),
				entries: gate.entries,
				proofReadsAfterNotification:
					notificationProof.opens === undefined ? 0 : manifestOpens() - notificationProof.opens,
			},
			expected: {
				before: "held",
				after: "free",
				operation: successful ? { status: "fulfilled", value: expected } : "rejected",
				drained:
					successful && !independent ? { status: "fulfilled", value: detached ? undefined : expected } : "rejected",
				unrelatedRetained: independent,
				callbackBeforeDrain: true,
				closedAtReceipt: acquired.toSorted(),
				receiptAfterDrain: successful,
				leaseAfterReceipt: successful,
				proofReadsAfterNotification: 0,
				entries: mode.startsWith("recorded")
					? [{ recordId: publicationRecordId(record.operation), origin: record.origin, result: record.result }]
					: [],
			},
		};
	} finally {
		release.resolve();
		await Promise.allSettled([drained]);
		vi.mocked(readAtomicText).mockReset();
		vi.mocked(open).mockReset();
		await admitted.close();
	}
}

function hostileFailure(kind: string): Error {
	if (kind === "foreign") {
		const failure: unknown = runInNewContext('new Error("Foreign capture failure")');
		if (!Error.isError(failure)) {
			throw new TypeError("Expected foreign native error");
		}
		return failure;
	}
	const failure = new Error("Native capture failure");
	if (kind === "proxy") {
		return new Proxy(failure, {});
	}
	if (kind === "revoked proxy") {
		const { proxy, revoke } = Proxy.revocable(failure, {});
		revoke();
		return proxy;
	}
	if (kind === "native") {
		return failure;
	}
	const { proxy, revoke } = Proxy.revocable(Error.prototype, {
		getPrototypeOf: () => {
			throw new Error("Prototype inspection replaced the original");
		},
	});
	Object.setPrototypeOf(failure, proxy);
	if (kind === "revoked") {
		revoke();
	}
	return failure;
}

async function olderFailure(root: StoreRoot, kind: string) {
	const gate = new PublicationProtocol();
	const input = publicationInput();
	if (kind === "persistence") {
		const first = await root.run((scope) => new Publications(root, gate).publish(input, scope));
		const next = nextPublication(input, first);
		const { base_version: _base, ...request } = next.request;
		let writes = 0;
		const failure = await rejected(
			root.run((scope) =>
				new Publications(root, gate, {
					recordIo: {
						...nodeAtomicFileIo,
						rename: async (source, destination) => {
							writes += 1;
							if (writes === 2) {
								throw new Error("Earlier terminal persistence unavailable");
							}
							await nodeAtomicFileIo.rename(source, destination);
						},
					},
				}).publish({ ...next, request }, scope),
			),
		);
		return { failure, gate, input: nextPublication(input, first) };
	}
	const failure = await rejected(
		root.run((scope) =>
			new Publications(root, gate, {
				rename: () => {
					vi.mocked(readAtomicText).mockRejectedValueOnce(new Error("Earlier commit inspection unavailable"));
					throw new Error("Earlier publication interrupted");
				},
			}).publish(input, scope),
		),
	);
	return { failure, gate, input: publicationInput() };
}

async function hostileEvidence(root: StoreRoot, kind: string, available: boolean) {
	const gate = new PublicationProtocol();
	const record = await stage(root, gate);
	const original = hostileFailure(kind);
	if (available) {
		const publisher = new Publications(root, gate, { captureReadIo: { openRead: () => Promise.reject(original) } });
		const result = await root.run((scope) => publisher.reconcile(originScope, record.operation.operationId, scope));
		const pending = {
			kind: "publish",
			operationId: record.operation.operationId,
			origin: record.origin,
			requestDigest: record.requestDigest,
			recordId: publicationRecordId(record.operation),
			status: "pending",
			phase: "capturing",
		};
		return { actual: result, expected: pending };
	}
	const proof = new Error("Commit proof unavailable after capture failure");
	const failure = await rejected(
		root.run((scope) =>
			new Publications(root, gate, {
				captureReadIo: {
					openRead: () => {
						vi.mocked(readAtomicText).mockRejectedValueOnce(proof);
						return Promise.reject(original);
					},
				},
			}).reconcile(originScope, record.operation.operationId, scope),
		),
	);
	vi.mocked(readAtomicText).mockReset();
	const primary: unknown = failure.cause;
	const retained = primary === original || (Error.isError(primary) && primary.cause === original);
	return {
		actual: {
			name: failure.name,
			originalCause: retained,
			members:
				failure instanceof AggregateError
					? failure.errors.map((member: unknown) => (member === primary ? "original" : member))
					: [],
		},
		expected: {
			name: "PublicationRecoveryError",
			originalCause: true,
			members: ["original", proof],
		},
	};
}

async function cleanupEvidence(root: StoreRoot, detached: boolean) {
	const gate = new PublicationProtocol();
	const record = await stage(root, gate);
	const target = root.artefactPaths(record.binding.artefactId).lock;
	const primary = new Error("Resumed rename reported failure");
	const proof = new Error("Resumed commit proof unavailable");
	const cleanup = new Error("Native close failed after proof failure");
	let attempted = false;
	let opensAtClose = 0;
	const retained: { error?: unknown } = {};
	const manifestOpens = () =>
		vi.mocked(open).mock.calls.filter(([path]) => path === root.artefactPaths(record.binding.artefactId).manifest)
			.length;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			return {
				...lock,
				run: async (use, signal) => {
					try {
						return await lock.run(use, signal);
					} catch (error) {
						if (path === target && attempted) {
							retained.error = error;
						}
						throw error;
					}
				},
				close: async () => {
					await lock.close();
					if (path === target && attempted) {
						opensAtClose = manifestOpens();
						throw cleanup;
					}
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const replay: { pending?: Promise<PublicationOperation> } = {};
	try {
		const publisher = new Publications(admitted, gate, {
			rename: (source, destination) => {
				nodeAtomicMetadataIo.rename(source, destination);
				attempted = true;
				vi.mocked(open).mockRejectedValueOnce(proof);
				throw primary;
			},
		});
		const drained = await rejected(
			admitted.run<PublicationOperation | void>((scope) => {
				replay.pending = publisher.reconcile(originScope, record.operation.operationId, scope);
				return detached ? Promise.resolve() : replay.pending;
			}),
		);
		if (!replay.pending) {
			throw new Error("Expected reconciliation admission");
		}
		const failure = await rejected(replay.pending);
		const recovery = Error.isError(retained.error) ? retained.error : undefined;
		return {
			actual: {
				sameDrained: failure === drained,
				cause: failure.cause,
				members: failure instanceof AggregateError ? failure.errors : [],
				name: recovery?.name,
				recoveryMembers: recovery instanceof AggregateError ? recovery.errors : [],
				laterOpens: manifestOpens() - opensAtClose,
			},
			expected: {
				sameDrained: true,
				cause: retained.error,
				members: [retained.error, cleanup],
				name: "PublicationRecoveryError",
				recoveryMembers: [
					new AtomicFileError("io", root.artefactPaths(record.binding.artefactId).manifest, { cause: primary }),
					proof,
				],
				laterOpens: 0,
			},
		};
	} finally {
		vi.mocked(readAtomicText).mockReset();
		vi.mocked(open).mockReset();
		await admitted.close();
	}
}

async function initialProofEvidence(root: StoreRoot, detached: boolean) {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	await root.run((scope) => new Publications(root, gate).publish(input, scope));
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const target = root.operationPaths(owned.operation).lock;
	const proof = new Error("Initial commit inspection unavailable");
	const cleanup = new Error("Close failed after initial proof failure");
	const manifestPath = root.artefactPaths(gate.binding.artefactId).manifest;
	const manifestOpens = () => vi.mocked(open).mock.calls.filter(([path]) => path === manifestPath).length;
	let opensAtClose = 0;
	let reads = 0;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			return {
				...lock,
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					if (path === target) {
						opensAtClose = manifestOpens();
						throw cleanup;
					}
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const atomic = await vi.importActual<{ readonly readAtomicText: typeof readAtomicText }>(
		"../../src/storage/atomic-file.ts",
	);
	vi.mocked(readAtomicText).mockImplementation(async (...args) => {
		const result = await atomic.readAtomicText(...args);
		reads += 1;
		if (reads === 2) {
			vi.mocked(open).mockRejectedValueOnce(proof);
		}
		return result;
	});
	const replay: { pending?: Promise<PublicationOperation> } = {};
	try {
		const drained = await rejected(
			admitted.run<PublicationOperation | void>((scope) => {
				replay.pending = new Publications(admitted, gate).reconcile(originScope, input.operationId, scope);
				return detached ? Promise.resolve() : replay.pending;
			}),
		);
		if (!replay.pending) {
			throw new Error("Expected initial commit inspection admission");
		}
		const failure = await rejected(replay.pending);
		return {
			actual: {
				sameDrained: failure === drained,
				cause: failure.cause,
				members: failure instanceof AggregateError ? failure.errors : [],
				laterOpens: manifestOpens() - opensAtClose,
			},
			expected: { sameDrained: true, cause: proof, members: [proof, cleanup], laterOpens: 0 },
		};
	} finally {
		vi.mocked(readAtomicText).mockReset();
		vi.mocked(open).mockReset();
		await admitted.close();
	}
}

async function retainedFailureEvidence(root: StoreRoot, kind: string, phase: string) {
	const { failure: earlier, gate, input } = await olderFailure(root, kind);
	const record = await stage(root, gate, input);
	if (phase.includes("acquisition")) {
		await root.run((scope) => new Publications(root, gate).publish(input, scope));
	}
	let target = root.artefactPaths(record.binding.artefactId).lock;
	if (phase === "namespace acquisition") {
		target = join(root.paths.locks, "operations.lock");
	} else if (phase === "acquisition") {
		target = root.operationPaths(record.operation).lock;
	}
	let faults = 0;
	let renamed = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (phase.includes("acquisition") && path === target) {
				faults += 1;
				throw earlier;
			}
			const lock = await root.locks.acquire(path, options);
			return {
				...lock,
				run: async (use, signal) => {
					const result = await lock.run(use, signal);
					if (phase === "native completion" && path === target && renamed) {
						faults += 1;
						throw earlier;
					}
					return result;
				},
				close: () => lock.close(),
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	try {
		const actual = await admitted.run((scope) =>
			new Publications(admitted, gate, {
				rename: (source, destination) => {
					nodeAtomicMetadataIo.rename(source, destination);
					renamed = true;
				},
			}).reconcile(originScope, input.operationId, scope),
		);
		const names: Readonly<Record<string, string>> = {
			recovery: "PublicationRecoveryError",
			persistence: "PublicationFailurePersistenceError",
		};
		return {
			actual: { result: actual, faults, earlier: earlier.name },
			expected: { result: inspection(record), faults: 1, earlier: names[kind] },
		};
	} finally {
		vi.mocked(readAtomicText).mockReset();
		await admitted.close();
	}
}

async function retainedHeadEvidence(root: StoreRoot, phase: string) {
	const { failure: persistence, gate, input } = await olderFailure(root, "persistence");
	const earlier: unknown = persistence.cause;
	if (!(earlier instanceof PublicationConflictError)) {
		throw new TypeError("Expected genuine earlier head conflict");
	}
	const record = await stage(root, gate, input);
	const before = await readFile(root.operationPaths(record.operation).record, "utf8");
	const target =
		phase === "binding"
			? join(root.paths.locks, `binding-${record.binding.id}.lock`)
			: root.artefactPaths(record.binding.artefactId).lock;
	let faults = 0;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: (path, options) => {
			if (path === target && faults === 0) {
				faults += 1;
				return Promise.reject(earlier);
			}
			return root.locks.acquire(path, options);
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	try {
		const publisher = new Publications(admitted, gate);
		const [attempt] = await Promise.allSettled([
			admitted.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
		]);
		const unchanged = await readFile(root.operationPaths(record.operation).record, "utf8");
		const retry = await admitted.run((scope) =>
			new Publications(admitted, gate, {
				now: () => {
					throw new Error("Reconciliation must not regenerate reserved metadata");
				},
			}).reconcile(originScope, input.operationId, scope),
		);
		return {
			actual: {
				faults,
				unchanged,
				nonterminal: attempt.status === "rejected" ? attempt.reason === earlier : attempt.value.status === "pending",
				retry,
			},
			expected: { faults: 1, unchanged: before, nonterminal: true, retry: inspection(record) },
		};
	} finally {
		await admitted.close();
	}
}

function conflictInspection(record: PublicationRecord): Extract<PublicationOperation, { status: "failed" }> {
	const { result: _result, status: _status, ...core } = inspection(record);
	return {
		...core,
		status: "failed",
		error: {
			code: "conflict",
			message: "Publication base version does not match the artefact head",
			retryable: false,
			operationId: record.operation.operationId,
		},
	};
}

async function preliminaryHeadEvidence(
	root: StoreRoot,
	scenario: "conflict" | "conflict and release failure" | "generation and release failure" | "release failure only",
) {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const record = await stage(root, gate, input);
	const conflict = scenario === "conflict" || scenario === "conflict and release failure";
	const staleGeneration = scenario === "generation and release failure";
	const secondary = conflict
		? new Error("Preliminary fence close reported failure after release")
		: new PublicationConflictError("head");
	const winner = conflict
		? await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope))
		: undefined;
	const { record: journal, lock: operationLock } = root.operationPaths(record.operation);
	const { ref } = record.result.version;
	const readJournal = async () => {
		const raw: unknown = JSON.parse(await readFile(journal, "utf8"));
		return decodePublicationRecord(raw, record.operation, root.modelLimits);
	};
	const manifest = await readReferenceManifest(root, ref);
	const fence = join(root.paths.locks, "operations.lock");
	const unlocked = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let ownsOperation = false;
	let preliminarySeen = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			ownsOperation ||= path === operationLock;
			if (path !== fence || !ownsOperation || preliminarySeen) {
				return lock;
			}
			preliminarySeen = true;
			return {
				...lock,
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					unlocked.resolve();
					await release.promise;
					if (scenario !== "conflict") {
						throw secondary;
					}
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const publisher = new Publications(admitted, gate);
	gate.active = !staleGeneration;
	const pending = admitted.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
	const observed = Promise.allSettled([pending]);
	try {
		await Promise.race([unlocked.promise, observed]);
		const during = {
			fence: await root.locks.probe(fence),
			operation: await root.locks.probe(operationLock),
			manifest: await readReferenceManifest(root, ref),
			journal: await readJournal(),
		};
		release.resolve();
		const [outcome] = await observed;
		const failure: unknown = outcome.status === "rejected" ? outcome.reason : undefined;
		const members: readonly unknown[] = failure instanceof AggregateError ? failure.errors : [];
		const cause: unknown = failure instanceof AggregateError ? failure.cause : undefined;
		const failed = conflictInspection(record);
		const primary = new PublicationConflictError(staleGeneration ? "generation" : "head");
		const combined = { status: "rejected", cause: primary, members: [primary, secondary] };
		const expectedOutcome = {
			conflict: { status: "fulfilled", value: failed },
			"conflict and release failure": combined,
			"generation and release failure": combined,
			"release failure only": { status: "rejected", reason: secondary },
		}[scenario];
		const after = { journal: await readJournal(), manifest: await readReferenceManifest(root, ref) };
		gate.active = true;
		const retry = await root.run((scope) =>
			new Publications(root, gate).reconcile(originScope, input.operationId, scope),
		);
		return {
			actual: {
				head: manifest?.head,
				during,
				outcome: failure instanceof AggregateError ? { status: outcome.status, cause, members } : outcome,
				primaryRetained: cause !== undefined && members[0] === cause,
				releaseRetained: failure === secondary || members[1] === secondary,
				after,
				retry,
			},
			expected: {
				head: winner?.version.ref,
				during: { fence: "free", operation: "held", manifest, journal: record },
				outcome: expectedOutcome,
				primaryRetained: scenario === "conflict and release failure" || staleGeneration,
				releaseRetained: scenario !== "conflict",
				after: { journal: conflict ? { ...record, state: "failed", failure: failed.error } : record, manifest },
				retry: conflict ? failed : inspection(record),
			},
		};
	} finally {
		release.resolve();
		await observed;
		await admitted.close();
	}
}

async function finalHeadEvidence(root: StoreRoot) {
	const gate = new PublicationProtocol();
	const input = publicationInput();
	const record = await stage(root, gate, input);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const target = join(root.paths.locks, "operations.lock");
	const artefact = root.artefactPaths(record.binding.artefactId).lock;
	let installed = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (installed && path === target) {
				entered.resolve();
				await release.promise;
			}
			const lock = await root.locks.acquire(path, options);
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					if (path === artefact) {
						installed = true;
					}
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const publisher = new Publications(admitted, gate);
	const pending = admitted.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
	void Promise.allSettled([pending]);
	try {
		await entered.promise;
		await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope));
		release.resolve();
		await Promise.allSettled([pending]);
		const actual = await admitted.run((scope) => publisher.operation(originScope, input.operationId, scope));
		return { actual, expected: conflictInspection(record) };
	} finally {
		release.resolve();
		await Promise.allSettled([pending]);
		await admitted.close();
	}
}

async function realRegistryDrainEvidence(root: StoreRoot, detached: boolean, recordWrite?: string) {
	const fixture = await registryFixture();
	const gate = new PublicationProtocol();
	gate.anchor = fixture.anchor;
	gate.binding = { ...gate.binding, feedback: { ...gate.binding.feedback, sessionId: fixture.key.sessionId } };
	const original = publicationInput();
	const input = {
		...original,
		origin: { ...original.origin, sessionId: fixture.key.sessionId, anchorEntryId: fixture.anchor },
	};
	const record = await stage(root, gate, input);
	const append = new PiPublicationRegistryAppend(
		fixture.original.pi,
		fixture.original.ctx,
		fixture.original.lifetime.signal,
		(origin, result, branch) =>
			origin.anchorEntryId === fixture.anchor &&
			branch.entries.some((entry) => entry.id === fixture.anchor) &&
			isDeepStrictEqual(gate.binding, result.successorBinding),
	);
	const childFailure = new Error("Real registry reconciliation native child failed");
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			return {
				...lock,
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (path === root.operationPaths(record.operation).lock) {
							void scope.track(() => Promise.reject(childFailure));
						}
						return result;
					}, signal),
				close: () => lock.close(),
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const replay: { pending?: Promise<PublicationOperation> } = {};
	try {
		let writes = 0;
		const publisher = new Publications(
			admitted,
			{
				eligible: (candidate) => gate.eligible(candidate),
				validate: (origin) => gate.validate(origin),
				consume: (origin, result) => {
					gate.consume(origin, result);
				},
				record: (origin, id, result) => append.record(record.operation, origin, id, result).registry,
			},
			{
				recordIo: {
					...nodeAtomicFileIo,
					rename: async (source, destination) => {
						writes += 1;
						if (recordWrite !== undefined && writes === 2) {
							if (recordWrite === "after rename") {
								await nodeAtomicFileIo.rename(source, destination);
							}
							vi.mocked(readAtomicText).mockRejectedValue(new Error("Registry journal read unavailable"));
							throw new Error("Registry journal write reported failure");
						}
						await nodeAtomicFileIo.rename(source, destination);
					},
				},
			},
		);
		const drained = await admitted.run<PublicationOperation | void>((scope) => {
			replay.pending = publisher.reconcile(
				{ sessionId: fixture.key.sessionId, consumerId: record.operation.consumerId },
				record.operation.operationId,
				scope,
			);
			return detached ? Promise.resolve() : replay.pending;
		});
		if (!replay.pending) {
			throw new Error("Expected real registry reconciliation");
		}
		const operation = await replay.pending;
		const expected = inspection(record, {
			status: "recorded",
			recordId: publicationRecordId(record.operation),
			persistence: "session-managed",
		});
		return {
			actual: {
				drained,
				operation,
				references: fixture.manager
					.getBranch()
					.flatMap((entry) =>
						entry.type === "custom" && entry.customType === PUBLICATION_REFERENCE_TYPE ? [entry.data] : [],
					),
				errors: fixture.errors,
			},
			expected: {
				drained: detached ? undefined : expected,
				operation: expected,
				references: [
					{
						schemaVersion: 1,
						kind: "publish",
						operation: record.operation,
						recordId: publicationRecordId(record.operation),
					},
				],
				errors: [],
			},
		};
	} finally {
		vi.mocked(readAtomicText).mockReset();
		await admitted.close();
		await fixture.close();
	}
}

describe("publication reconciliation invocation recovery", () => {
	it.each(
		[
			"resumed",
			"inspected",
			"inspected-notification",
			"recorded",
			"recorded-write",
			"recorded-write-cancelled",
			"recorded-write-unavailable",
			"recorded-write-parent",
			"recorded-write-sibling",
			"cancelled",
			"notification-after-rename",
			"notification-after-proof",
			"precommit",
			"parent",
			"sibling",
		].flatMap((mode) => [
			{ mode, detached: false },
			{ mode, detached: true },
		]),
	)("settles $mode after actual native post-callback work (detached: $detached)", async ({ mode, detached }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await nativeDrainEvidence(root, mode, detached);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each(
		["native", "foreign", "throwing", "revoked", "proxy", "revoked proxy"].flatMap((kind) => [
			{ kind, available: false },
			{ kind, available: true },
		]),
	)("preserves the $kind capture failure with proof available: $available", async ({ kind, available }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await hostileEvidence(root, kind, available);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each(["recovery", "persistence"])(
		"inspects this call's actual commit after a genuine earlier %s failure",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { failure, gate, input } = await olderFailure(root, kind);
				const record = await stage(root, gate, input);
				const publisher = new Publications(root, gate, {
					rename: (source, destination) => {
						nodeAtomicMetadataIo.rename(source, destination);
						throw failure;
					},
				});
				await expect(
					root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(inspection(record));
				vi.mocked(readAtomicText).mockReset();
			});
		},
	);

	it.each(
		["recovery", "persistence"].flatMap((kind) =>
			["namespace acquisition", "acquisition", "native completion"].map((phase) => ({ kind, phase })),
		),
	)("inspects this invocation after a genuine earlier $kind error at $phase", async ({ kind, phase }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await retainedFailureEvidence(root, kind, phase);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each([false, true])(
		"does not repeat unavailable initial proof through cleanup (detached: %s)",
		async (detached) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await initialProofEvidence(root, detached);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each(["binding", "artefact"])("does not persist an earlier genuine head error at the %s wait", async (phase) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await retainedHeadEvidence(root, phase);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each([
		"conflict",
		"conflict and release failure",
		"generation and release failure",
		"release failure only",
	] as const)("reports a preliminary %s only after the real operations fence drains", async (scenario) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await preliminaryHeadEvidence(root, scenario);
			expect(actual).toStrictEqual(expected);
		});
	});

	it("persists its own actual final head mismatch after a cooperating publication wins", async () => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await finalHeadEvidence(root);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each(["before rename", "after rename"])(
		"retains the observed registry receipt when the journal fails %s and cannot be reread",
		async (recordWrite) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await realRegistryDrainEvidence(root, false, recordWrite);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each([false, true])(
		"retains an actually observed Pi 1.10 registry receipt after native drainage (detached: %s)",
		async (detached) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await realRegistryDrainEvidence(root, detached);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each([false, true])(
		"does not retry failed resumed proof during native cleanup (detached: %s)",
		async (detached) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await cleanupEvidence(root, detached);
				expect(actual).toStrictEqual(expected);
			});
		},
	);
});
