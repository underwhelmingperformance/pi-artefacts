import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { decodeBindingCreateRecord, ownBindingCreate } from "../../src/domain/binding-create.ts";
import type { CommittedBinding } from "../../src/domain/binding-create.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { errorCause, StorageIoError } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createInput, CreateProtocol } from "./binding-create-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

type Mode =
	| "committed"
	| "cancelled"
	| "notification"
	| "initial-replay"
	| "reported-rename"
	| "precommit"
	| "parent"
	| "sibling";

async function nativeCreateEvidence(root: StoreRoot, mode: Mode, detached: boolean) {
	const input = createInput();
	const { operation } = ownBindingCreate(input, root.identity.storageId);
	const recordPath = root.operationPaths(operation).record;
	if (mode === "initial-replay") {
		await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(input, scope));
	}
	const unavailable = { enabled: false, reads: 0 };
	const readFailure = new StorageIoError(recordPath, new Error("Operation reads became unavailable"));
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
	const read = namespace.read.bind(namespace);
	const reader = vi.spyOn(PublicationNamespace.prototype, "read").mockImplementation((key) => {
		if (unavailable.enabled) {
			unavailable.reads += 1;
			return Promise.reject(readFailure);
		}
		return read(key);
	});
	const childFailure = new Error("Native child failed after CREATE callback completion");
	const independent = new Error("Unrelated parent or sibling failed");
	const precommit = new Error("Binding rename was not performed");
	const notification = new Error("Committed binding notification failed");
	const entered = Promise.withResolvers<string>();
	const release = Promise.withResolvers<void>();
	const abort = new AbortController();
	const events: string[] = [];
	const acquired: string[] = [];
	const closed: string[] = [];
	let armed = false;
	let attempted = false;
	let injected = false;
	let notifications = 0;
	let leasePath = "";
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const observed = armed;
			const lock = await root.locks.acquire(path, options);
			if (observed) {
				acquired.push(path);
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const [outcome] = await Promise.allSettled([Promise.try(() => use(scope))]);
						const target =
							mode === "initial-replay"
								? path === join(root.paths.locks, "operations.lock")
								: path.startsWith(join(root.paths.locks, "binding-")) && attempted;
						if (armed && target && !injected) {
							injected = true;
							if (mode === "initial-replay") {
								unavailable.enabled = true;
							}
							void scope.track(async () => {
								events.push("child-entered");
								entered.resolve(path);
								await release.promise;
								events.push("child-drained");
								throw childFailure;
							});
							events.push("callback-settled");
						}
						if (outcome.status === "rejected") {
							throw errorCause(outcome.reason);
						}
						return outcome.value;
					}, signal),
				close: async () => {
					await lock.close();
					if (observed) {
						closed.push(path);
					}
					if (path === leasePath) {
						events.push("lease-closed");
					}
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	leasePath = join(admitted.paths.leases, `runtime-${admitted.leaseId}.lock`);
	const creates = new BindingCreates(
		admitted,
		{
			validate: () => mode !== "initial-replay",
			consume: (_origin, result) => {
				notifications += 1;
				if (mode === "notification") {
					Reflect.set(result.initialArtefact, "title", "Notification modified its detached result");
					throw notification;
				}
			},
		},
		{
			rename: (from, to) => {
				attempted = true;
				if (mode === "precommit") {
					throw precommit;
				}
				nodeAtomicMetadataIo.rename(from, to);
				events.push("binding-renamed");
				if (mode === "reported-rename") {
					throw new Error("Binding rename succeeded before reporting failure");
				}
			},
		},
	);
	const observed: { pending?: Promise<CommittedBinding>; closedAtReceipt?: readonly string[] } = {};
	const drained = admitted.run<CommittedBinding | void>((scope) => {
		armed = true;
		const pending = creates.create(input, scope);
		observed.pending = Promise.try(async () => {
			const result = await pending;
			events.push("receipt");
			observed.closedAtReceipt = [...closed].toSorted();
			return result;
		});
		void Promise.allSettled([observed.pending]);
		if (mode === "sibling") {
			void scope.track(() => Promise.reject(independent));
		}
		if (mode === "parent") {
			return Promise.try(async () => {
				await observed.pending;
				throw independent;
			});
		}
		return detached ? Promise.resolve() : observed.pending;
	}, abort.signal);
	const settled = Promise.allSettled([drained]);
	try {
		const target = await entered.promise;
		if (mode === "cancelled") {
			abort.abort();
		}
		const closing = admitted.close();
		const before = {
			lease: await probeRuntimeLease(admitted.paths.leases, admitted.leaseId),
			target: await root.locks.probe(target),
			receipt: events.includes("receipt"),
			closed: closed.includes(target),
		};
		release.resolve();
		const [outcome] = await settled;
		if (!observed.pending) {
			throw new Error("Expected actual CREATE admission");
		}
		const [creation] = await Promise.allSettled([observed.pending]);
		await closing;
		const raw: unknown = JSON.parse(await readFile(recordPath, "utf8"));
		const record = decodeBindingCreateRecord(raw, operation);
		const finalFailure: unknown = creation.status === "rejected" ? creation.reason : undefined;
		const errors: readonly unknown[] = finalFailure instanceof AggregateError ? finalFailure.errors : [];
		const primary: unknown = errors[0];
		const committed = mode !== "precommit";
		const unrelated = mode === "parent" || mode === "sibling";
		const atomic: unknown = expect.any(AtomicFileError);
		return {
			actual: {
				before,
				creation: committed ? creation : creation.status,
				drained: committed && !unrelated ? outcome : outcome.status,
				unrelatedRetained: outcome.status === "rejected" && outcome.reason === independent,
				precommitIdentity: committed || (outcome.status === "rejected" && outcome.reason === finalFailure),
				precommitCause: primary instanceof AtomicFileError && primary.cause === precommit,
				precommitErrors: committed ? [] : errors,
				notifications,
				unavailableReads: unavailable.reads,
				callbackBeforeDrain: events.indexOf("callback-settled") < events.indexOf("child-drained"),
				receiptAfterDrain: committed && events.indexOf("receipt") > events.indexOf("child-drained"),
				closedAtReceipt: committed ? observed.closedAtReceipt : closed.toSorted(),
				leaseAfterReceipt: committed && events.indexOf("lease-closed") > events.indexOf("receipt"),
				lease: await probeRuntimeLease(admitted.paths.leases, admitted.leaseId),
			},
			expected: {
				before: { lease: "held", target: "held", receipt: false, closed: false },
				creation: committed ? { status: "fulfilled", value: record.result } : "rejected",
				drained:
					committed && !unrelated ? { status: "fulfilled", value: detached ? undefined : record.result } : "rejected",
				unrelatedRetained: unrelated,
				precommitIdentity: true,
				precommitCause: !committed,
				precommitErrors: committed ? [] : [atomic, childFailure],
				notifications: mode === "initial-replay" || mode === "precommit" ? 0 : 1,
				unavailableReads: 0,
				callbackBeforeDrain: true,
				receiptAfterDrain: committed,
				closedAtReceipt: acquired.toSorted(),
				leaseAfterReceipt: committed,
				lease: "free",
			},
		};
	} finally {
		release.resolve();
		await settled;
		reader.mockRestore();
		await admitted.close();
	}
}

const cases: readonly { readonly mode: Mode; readonly detached: boolean }[] = [
	...(
		["committed", "cancelled", "notification", "initial-replay", "reported-rename", "precommit", "sibling"] as const
	).flatMap((mode) => [false, true].map((detached) => ({ mode, detached }))),
	{ mode: "parent", detached: false },
];

describe("binding create post-drain terminal recovery", () => {
	it.each(cases)(
		"drains native $mode CREATE before terminal settlement (detached: $detached)",
		async ({ mode, detached }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await nativeCreateEvidence(root, mode, detached);
				expect(actual).toStrictEqual(expected);
			});
		},
	);
});
