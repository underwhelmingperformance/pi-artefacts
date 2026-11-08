import { open, readFile } from "node:fs/promises";

import { describe, expect, it, vi } from "vitest";

import { ownPublication } from "../../src/domain/publication.ts";
import type { PublicationOperation } from "../../src/domain/publication.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { nextPublication, publicationInput, RecordingPublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

vi.mock(import("node:fs/promises"), { spy: true });
const filesystem = await vi.importActual<{ readonly open: typeof open }>("node:fs/promises");
const originScope = { sessionId: "session", consumerId: "consumer" };

async function inspectionDrain(root: StoreRoot, mode: string, detached: boolean, closeMode: string) {
	let input = publicationInput();
	const gate = new RecordingPublicationProtocol();
	gate.transition = false;
	const pendingRecord = mode === "pending" || mode === "unavailable";
	if (pendingRecord) {
		const previous = await root.run((scope) => new Publications(root, gate).publish(input, scope));
		input = nextPublication(input, previous);
	}
	const publisher = new Publications(
		root,
		gate,
		pendingRecord
			? {
					recordIo: {
						...nodeAtomicFileIo,
						rename: async (source, destination) => {
							await nodeAtomicFileIo.rename(source, destination);
							throw new Error("Reservation persisted before interruption");
						},
					},
				}
			: {},
	);
	await Promise.allSettled([root.run((scope) => publisher.publish(input, scope))]);
	if (!pendingRecord) {
		await root.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
	}
	const expected = await root.run((scope) => publisher.operation(originScope, input.operationId, scope));
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const paths = root.operationPaths(owned.operation);
	const recordBefore = await readFile(paths.record, "utf8");
	const { manifest } = root.artefactPaths(gate.binding.artefactId);
	const childFailure = new Error("Owned native inspection child failed after callback completion");
	const proofFailure = new Error("Subsequent manifest proof unavailable");
	const cleanup = new Error("Operation descriptor closed then reported failure");
	const independent = new Error("Unrelated parent or sibling failure");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const events: string[] = [];
	const acquired: string[] = [];
	const closed: string[] = [];
	let armed = false;
	let blockReads = mode === "initial-unavailable";
	let subsequentReads = 0;
	const failureState: { retained?: unknown } = {};
	let closedAtReceipt: readonly string[] = [];
	vi.mocked(open).mockImplementation((...arguments_) => {
		if (blockReads && arguments_[0] === manifest) {
			subsequentReads += 1;
			return Promise.reject(proofFailure);
		}
		return filesystem.open(...arguments_);
	});
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const observed = armed;
			const lock = await root.locks.acquire(path, options);
			if (observed) {
				acquired.push(path);
			}
			let preclosed = false;
			return {
				...lock,
				run: async (use, signal) => {
					try {
						return await lock.run(async (scope) => {
							const [outcome] = await Promise.allSettled([Promise.try(() => use(scope))]);
							if (observed && path === paths.lock) {
								blockReads =
									mode === "unavailable" || mode === "subsequent-unavailable" || mode === "initial-unavailable";
								void scope.track(async () => {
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
						}, signal);
					} catch (error) {
						if (observed && path === paths.lock) {
							failureState.retained = error;
						}
						throw error;
					} finally {
						if (observed && path === paths.lock && closeMode === "sync") {
							await lock.close();
							closed.push(path);
							preclosed = true;
						}
					}
				},
				close: () => {
					if (preclosed) {
						throw cleanup;
					}
					return Promise.try(async () => {
						await lock.close();
						if (observed) {
							closed.push(path);
						}
						if (observed && path === paths.lock && closeMode === "async") {
							throw cleanup;
						}
					});
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const reader = new Publications(admitted, gate);
	const replay: { pending?: Promise<PublicationOperation> } = {};
	const drained = admitted.run<PublicationOperation | void>((scope) => {
		armed = true;
		replay.pending = Promise.try(async () => {
			const value = await reader.operation(originScope, input.operationId, scope);
			events.push("receipt");
			closedAtReceipt = [...closed].toSorted();
			return value;
		});
		void Promise.allSettled([replay.pending]);
		if (mode === "sibling") {
			void scope.track(() => Promise.reject(independent));
		}
		if (mode === "parent") {
			return Promise.try(async () => {
				await replay.pending;
				throw independent;
			});
		}
		return detached ? Promise.resolve() : replay.pending;
	});
	const observed = Promise.allSettled([drained]);
	try {
		await entered.promise;
		const closing = admitted.close();
		const before = await probeRuntimeLease(admitted.paths.leases, admitted.leaseId);
		release.resolve();
		const [outcome] = await observed;
		if (!replay.pending) {
			throw new Error("Expected native inspection admission");
		}
		const [result] = await Promise.allSettled([replay.pending]);
		await closing;
		const successful = !pendingRecord && mode !== "initial-unavailable";
		const unrelated = mode === "parent" || mode === "sibling";
		const failure: unknown = result.status === "rejected" ? result.reason : undefined;
		const primary =
			closeMode === "none"
				? childFailure
				: new AggregateError([childFailure, cleanup], "Publication and lock release failed", { cause: childFailure });
		const actualPrimary: unknown = failure instanceof AggregateError ? failure.cause : undefined;
		return {
			actual: {
				before,
				after: await probeRuntimeLease(admitted.paths.leases, admitted.leaseId),
				result: successful ? result : result.status,
				drained: successful && !unrelated ? outcome : outcome.status,
				independentRetained: outcome.status === "rejected" && outcome.reason === independent,
				pendingIdentity: mode === "pending" && failure === childFailure,
				unavailable:
					mode === "unavailable" && failure instanceof AggregateError
						? { cause: failure.cause, errors: failure.errors }
						: undefined,
				cleanup: closeMode !== "none" && actualPrimary instanceof AggregateError ? actualPrimary.errors : [],
				proofIdentity:
					mode === "unavailable" && failure instanceof AggregateError && failure.errors[1] === proofFailure,
				initialUnavailable:
					mode === "initial-unavailable" && failure instanceof AggregateError
						? { cause: failure.cause, errors: failure.errors, retainedIdentity: failure === failureState.retained }
						: undefined,
				retainedIdentity: failureState.retained === childFailure,
				subsequentReads,
				callbackBeforeDrain: events.indexOf("callback-settled") < events.indexOf("child-drained"),
				receiptAfterDrain: events.indexOf("receipt") > events.indexOf("child-drained"),
				closed: successful ? closedAtReceipt : closed.toSorted(),
				record: await readFile(paths.record, "utf8"),
			},
			expected: {
				before: "held",
				after: "free",
				result: successful ? { status: "fulfilled", value: expected } : "rejected",
				drained:
					successful && !unrelated ? { status: "fulfilled", value: detached ? undefined : expected } : "rejected",
				independentRetained: unrelated,
				pendingIdentity: mode === "pending",
				unavailable: mode === "unavailable" ? { cause: primary, errors: [primary, proofFailure] } : undefined,
				cleanup: closeMode === "none" ? [] : [childFailure, cleanup],
				proofIdentity: mode === "unavailable",
				initialUnavailable:
					mode === "initial-unavailable"
						? { cause: proofFailure, errors: [proofFailure, childFailure], retainedIdentity: true }
						: undefined,
				retainedIdentity: mode !== "initial-unavailable",
				subsequentReads: mode === "unavailable" || mode === "initial-unavailable" ? 1 : 0,
				callbackBeforeDrain: true,
				receiptAfterDrain: successful,
				closed: acquired.toSorted(),
				record: recordBefore,
			},
		};
	} finally {
		release.resolve();
		await observed;
		vi.mocked(open).mockReset();
		await admitted.close();
	}
}

describe("publication inspection native drainage", () => {
	it.each([
		...[
			"committed",
			"subsequent-unavailable",
			"initial-unavailable",
			"pending",
			"unavailable",
			"parent",
			"sibling",
		].flatMap((mode) => [
			{ mode, detached: false, closeMode: "none" },
			{ mode, detached: true, closeMode: "none" },
		]),
		...["sync", "async"].flatMap((closeMode) => [
			{ mode: "unavailable", detached: false, closeMode },
			{ mode: "unavailable", detached: true, closeMode },
		]),
	])(
		"settles $mode inspection after owned drainage (detached: $detached, close: $closeMode)",
		async ({ mode, detached, closeMode }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await inspectionDrain(root, mode, detached, closeMode);
				expect(actual).toStrictEqual(expected);
			});
		},
	);
});
