import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { errorCause, ForeignRuntimeAdmissionError, LeaseClosedError } from "../../src/storage/errors.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

async function terminalRecoveryEvidence(
	root: StoreRoot,
	recover: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const lock = await root.locks.acquire(join(root.paths.locks, "post-drain-test.lock"));
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const callback = new Error("Callback failed");
	const child = new Error("Owned native child failed");
	const events: string[] = [];
	const received: { failure?: Readonly<Error> } = {};
	const pending = root.run((admission) =>
		root.track<string>(
			admission,
			async () => {
				try {
					return await lock.run((scope) => {
						void scope.track(async () => {
							entered.resolve();
							await release.promise;
							events.push("drained");
							throw child;
						});
						return Promise.reject(callback);
					});
				} finally {
					await lock.close();
					events.push("closed");
				}
			},
			(failure): string => {
				received.failure = failure;
				events.push("terminal");
				if (!recover) {
					throw errorCause(failure);
				}
				return "retained receipt";
			},
		),
	);
	const observed = Promise.allSettled([pending]);
	try {
		await entered.promise;
		const before = [...events];
		const closing = root.close();
		const held = await probeRuntimeLease(root.paths.leases, root.leaseId);
		release.resolve();
		const [outcome] = await observed;
		await closing;
		const failure = new AggregateError([callback, child], "Lock callback and tracked I/O failed", { cause: callback });
		return {
			actual: {
				before,
				held,
				outcome,
				received: received.failure,
				identity: outcome.status === "fulfilled" || outcome.reason === received.failure,
				events,
				free: await probeRuntimeLease(root.paths.leases, root.leaseId),
			},
			expected: {
				before: [],
				held: "held",
				outcome: recover ? { status: "fulfilled", value: "retained receipt" } : { status: "rejected", reason: failure },
				received: failure,
				identity: true,
				events: ["drained", "closed", "terminal"],
				free: "free",
			},
		};
	} finally {
		release.resolve();
		await observed;
		await lock.close();
		await root.close();
	}
}

describe("owned track post-drain recovery", () => {
	it.each([true, false])("settles only after native drainage and closure (recover: %s)", async (recover) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await terminalRecoveryEvidence(root, recover);
			expect(actual).toStrictEqual(expected);
		});
	});

	it("does not invoke terminal recovery for successful work", async () => {
		await withReferenceStore(async (root) => {
			let calls = 0;
			const result = await root.run((scope) =>
				root.track(
					scope,
					() => Promise.resolve("ordinary value"),
					() => {
						calls += 1;
						return "not used";
					},
				),
			);
			expect({ result, calls }).toStrictEqual({ result: "ordinary value", calls: 0 });
		});
	});

	it("rejects foreign admissions before invoking work or recovery", async () => {
		await withReferenceStore(async (root) => {
			const foreign = await StoreRoot.open(root.path);
			let work = 0;
			let recovery = 0;
			const value = Promise.resolve("not admitted");
			try {
				const outcome = await Promise.allSettled([
					foreign.run((scope) =>
						root.track(
							scope,
							() => {
								work += 1;
								return value;
							},
							() => {
								recovery += 1;
								return "not recovered";
							},
						),
					),
				]);
				expect({ outcome, work, recovery }).toStrictEqual({
					outcome: [{ status: "rejected", reason: new ForeignRuntimeAdmissionError() }],
					work: 0,
					recovery: 0,
				});
			} finally {
				await foreign.close();
			}
		});
	});

	it("cannot admit native work from the closed terminal scope", async () => {
		await withReferenceStore(async (root) => {
			const lock = await root.locks.acquire(join(root.paths.locks, "terminal-admission-test.lock"));
			const attempted: { result?: Promise<string> } = {};
			let admitted = false;
			try {
				const result = await root.run((scope) =>
					root.track<string>(
						scope,
						() => Promise.reject(new Error("Attempt failed")),
						(): string => {
							attempted.result = lock.run(() => {
								admitted = true;
								return Promise.resolve("must not run");
							});
							void Promise.allSettled([attempted.result]);
							return "retained receipt";
						},
					),
				);
				const outcomes = await Promise.allSettled([attempted.result]);
				expect({ result, outcomes, admitted }).toStrictEqual({
					result: "retained receipt",
					outcomes: [{ status: "rejected", reason: new LeaseClosedError() }],
					admitted: false,
				});
			} finally {
				await lock.close();
			}
		});
	});
});
