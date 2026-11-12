import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { CommittedBinding } from "../../src/domain/binding-create.ts";
import type { CopyAttachmentRecord } from "../../src/domain/copy-attachment.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { copyGate, copyInput, copyRecord } from "./copy-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

type DrainMode = "committed" | "cancelled" | "reported-rename" | "precommit" | "parent" | "sibling";

async function nativeCopyDrain(root: StoreRoot, mode: DrainMode, detached: boolean, method: "attach" | "attachRecord") {
	const source = await seedReferenceVersion(root);
	const input = copyInput(source.version.ref);
	const gate = copyGate();
	const childFailure = new Error("Registered native child failed after COPY callback settlement");
	const independent = new Error("Unrelated parent or sibling failure");
	const precommit = new Error("COPY record was not committed");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const abort = new AbortController();
	const events: string[] = [];
	const acquired: string[] = [];
	const closed: string[] = [];
	const state: { leasePath?: string; target?: string } = {};
	let armed = false;
	let attempted = false;
	let injected = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const observed = armed;
			const lock = await root.locks.acquire(path, options);
			if (observed) {
				acquired.push(path);
				if (path.startsWith(join(root.paths.locks, "binding-"))) {
					state.target = path;
				}
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const [outcome] = await Promise.allSettled([Promise.try(() => use(scope))]);
						if (observed && path === state.target && attempted && !injected) {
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
					if (path === state.leasePath) {
						events.push("lease-closed");
					}
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	state.leasePath = join(admitted.paths.leases, `runtime-${admitted.leaseId}.lock`);
	const attachments = new CopyAttachments(admitted, gate, {
		rename: (temporary, destination) => {
			attempted = true;
			if (mode === "precommit") {
				throw precommit;
			}
			nodeAtomicMetadataIo.rename(temporary, destination);
			events.push("record-renamed");
			if (mode === "reported-rename") {
				throw new Error("Successful native rename reported failure");
			}
		},
	});
	const replay: { pending?: Promise<CommittedBinding | CopyAttachmentRecord>; closedAtReceipt?: readonly string[] } =
		{};
	const drained = admitted.run<CommittedBinding | CopyAttachmentRecord | string>((scope) => {
		armed = true;
		replay.pending = Promise.try(async () => {
			const result = await attachments[method](input, scope);
			events.push("receipt");
			replay.closedAtReceipt = closed.toSorted();
			return result;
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
		return detached ? Promise.resolve("callback returned") : replay.pending;
	}, abort.signal);
	const observed = Promise.allSettled([drained]);
	try {
		const phase = await Promise.race([
			entered.promise.then(() => ({ stage: "child-entered" })),
			observed.then((result) => ({ stage: "settled", result })),
		]);
		expect(phase).toStrictEqual({ stage: "child-entered" });
		if (mode === "cancelled") {
			abort.abort();
		}
		const closing = admitted.close();
		const before = await probeRuntimeLease(admitted.paths.leases, admitted.leaseId);
		release.resolve();
		const [outcome] = await observed;
		if (!replay.pending) {
			throw new Error("Expected COPY admission");
		}
		const [attachment] = await Promise.allSettled([replay.pending]);
		await closing;
		if (state.target === undefined) {
			throw new Error("Expected the acquired binding lock");
		}
		const record = await copyRecord(root, input);
		const committed = method === "attachRecord" ? record : record.result;
		const failure: unknown = attachment.status === "rejected" ? attachment.reason : undefined;
		const members: readonly unknown[] = failure instanceof AggregateError ? failure.errors : [];
		const primary: unknown = members[0];
		const successful = mode !== "precommit";
		const unrelated = mode === "parent" || mode === "sibling";
		const atomic: unknown = expect.any(AtomicFileError);
		return {
			actual: {
				before,
				after: await probeRuntimeLease(admitted.paths.leases, admitted.leaseId),
				attachment: successful ? attachment : attachment.status,
				drained: successful && !unrelated ? outcome : outcome.status,
				independentRetained: outcome.status === "rejected" && outcome.reason === independent,
				precommitPrimary: primary instanceof AtomicFileError && primary.cause === precommit,
				precommitMembers: successful ? [] : members,
				state: record.state,
				consumed: gate.consumed,
				callbackBeforeDrain: events.indexOf("callback-settled") < events.indexOf("child-drained"),
				closedAtReceipt: successful ? replay.closedAtReceipt : closed.toSorted(),
				receiptAfterDrain: successful && events.indexOf("receipt") > events.indexOf("child-drained"),
				leaseAfterReceipt: successful && events.indexOf("lease-closed") > events.indexOf("receipt"),
				targetState: await root.locks.probe(state.target),
			},
			expected: {
				before: "held",
				after: "free",
				attachment: successful ? { status: "fulfilled", value: committed } : "rejected",
				drained:
					successful && !unrelated
						? { status: "fulfilled", value: detached ? "callback returned" : committed }
						: "rejected",
				independentRetained: unrelated,
				precommitPrimary: !successful,
				precommitMembers: successful ? [] : [atomic, childFailure],
				state: successful ? "committed" : "reserved",
				consumed: successful ? [{ origin: input.origin, result: record.result }] : [],
				callbackBeforeDrain: true,
				closedAtReceipt: acquired.toSorted(),
				receiptAfterDrain: successful,
				leaseAfterReceipt: successful,
				targetState: "free",
			},
		};
	} finally {
		release.resolve();
		await observed;
		await admitted.close();
	}
}

describe("copy attachment post-owner-drain outcome", () => {
	it.each(
		(["committed", "cancelled", "reported-rename", "precommit", "parent", "sibling"] as const).flatMap((mode) =>
			[false, true].flatMap((detached) =>
				(["attach", "attachRecord"] as const).map((method) => ({ mode, detached, method })),
			),
		),
	)(
		"drains native $mode children registered after the callback ($method detached: $detached)",
		async ({ mode, detached, method }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await nativeCopyDrain(root, mode, detached, method);
				expect(actual).toStrictEqual(expected);
			});
		},
	);
});
