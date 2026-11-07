import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { ActiveUses } from "../../src/storage/active-uses.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider, LockScope } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

type Invocation = "awaited" | "detached";
type Poison = "throwing" | "revoked";
type UnavailableAggregate =
	| "getter"
	| "revoked members"
	| "non-iterable members"
	| "poisoned aggregate"
	| "foreign aggregate";

function poisonedNativeError(poison: Poison): Error {
	const failure = new Error("Original native failure");
	const { proxy, revoke } = Proxy.revocable(
		{},
		{
			getPrototypeOf: () => {
				throw new Error("Prototype traversal replaced the original failure");
			},
		},
	);
	Object.setPrototypeOf(failure, proxy);
	if (poison === "revoked") {
		revoke();
	}
	return failure;
}

function failingFenceClose(release: Readonly<Error>): KernelLockProvider {
	const locks = new KernelLocks();
	return {
		probe: (path) => locks.probe(path),
		acquire: async (path, options) => {
			const lock = await locks.acquire(path, options);
			const { ownedFileIdentity } = lock;
			return {
				...(ownedFileIdentity ? { ownedFileIdentity } : {}),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					if (path.endsWith("/references.lock")) {
						throw errorCause(release);
					}
				},
			};
		},
	};
}

async function rejected(pending: Promise<unknown>): Promise<unknown> {
	const [result] = await Promise.allSettled([pending]);
	if (result.status !== "rejected") {
		throw new Error("Expected a public storage rejection");
	}
	return result.reason;
}

function orderedFailure(failure: unknown, primary: Readonly<Error>, secondary: Readonly<Error>) {
	if (!(failure instanceof AggregateError)) {
		throw new Error("Expected the primary-first aggregate, not a traversal failure", { cause: failure });
	}
	return {
		message: failure.message,
		cause: failure.cause === primary,
		members: failure.errors.map((member: unknown, index: number) => member === [primary, secondary][index]),
	};
}

function unavailableAggregate(kind: UnavailableAggregate, secondary: Readonly<Error>): Error {
	if (kind === "foreign aggregate") {
		return errorCause(runInNewContext('new AggregateError([secondary], "Original foreign aggregate")', { secondary }));
	}
	const primary = new AggregateError([secondary], "Original aggregate");
	if (kind === "getter") {
		Object.defineProperty(primary, "errors", {
			get: () => {
				throw new Error("Member access failed");
			},
		});
	} else if (kind === "poisoned aggregate") {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		Object.setPrototypeOf(primary, proxy);
	} else if (kind === "revoked members") {
		const { proxy, revoke } = Proxy.revocable([], {});
		revoke();
		Object.defineProperty(primary, "errors", { value: proxy });
	} else {
		Object.defineProperty(primary, "errors", { value: undefined });
	}
	return primary;
}

function cyclicAggregate(target: Readonly<Error>, present: boolean): AggregateError {
	const primary = new AggregateError([], "Cyclic aggregate");
	const nested = new AggregateError([primary, ...(present ? [target] : [])], "Nested aggregate");
	primary.errors.push(primary, nested, nested);
	return primary;
}

type CauseShape = "ordinary" | "nested" | "foreign" | "unreadable aggregate members";
type UnavailableCause = "getter" | "revoked" | "counterfeit";

function causalFailure(shape: CauseShape, target: Readonly<Error>): Error {
	if (shape === "foreign") {
		return errorCause(runInNewContext('new Error("Foreign wrapper", { cause: target })', { target }));
	}
	if (shape === "unreadable aggregate members") {
		const primary = new AggregateError([], "Unreadable members", { cause: target });
		Object.defineProperty(primary, "errors", {
			get: () => {
				throw new Error("Member access failed");
			},
		});
		return primary;
	}
	const cause = shape === "nested" ? new Error("Intermediate failure", { cause: target }) : target;
	return new Error("Callback failed", { cause });
}

function unavailableCause(kind: UnavailableCause, target: Readonly<Error>): Error {
	const primary = new Error("Original callback failure");
	if (kind === "getter") {
		Object.defineProperty(primary, "cause", {
			get: () => {
				throw new Error("Cause access failed");
			},
		});
		return primary;
	}
	if (kind === "counterfeit") {
		const cause: unknown = Object.create(Error.prototype, { cause: { value: target } });
		Object.defineProperty(primary, "cause", { value: cause });
		return primary;
	}
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	Object.defineProperty(primary, "cause", { value: proxy });
	return primary;
}

function invoke(invocation: Invocation, operation: () => Promise<unknown>): Promise<unknown> {
	const pending = operation();
	return invocation === "awaited" ? pending : Promise.resolve("callback returned before detached work");
}

function trackedFailure(
	root: StoreRoot,
	scope: LockScope,
	invocation: Invocation,
	failure: Readonly<Error>,
): Promise<unknown> {
	return invoke(invocation, () => root.track(scope, () => Promise.reject(failure)));
}

describe("kernel lock failure traversal through public lifetime admissions", () => {
	it.each([
		["awaited", "throwing"],
		["detached", "throwing"],
		["awaited", "revoked"],
		["detached", "revoked"],
	] as const)("preserves %s poisoned native %s callback and fence-release failures", async (invocation, poison) => {
		await withReferenceStore(async (base) => {
			const primary = poisonedNativeError(poison);
			const release = new Error("Reference fence release failed");
			const root = await StoreRoot.open(base.path, { locks: failingFenceClose(release) });
			const entered = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const pending = root.run((scope) =>
				invoke(invocation, () =>
					new ActiveUses(root).fenced(scope, async () => {
						entered.resolve();
						await resume.promise;
						throw primary;
					}),
				),
			);
			const observed = rejected(pending);
			try {
				await entered.promise;
				const closing = root.close();
				expect({
					lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
					fence: await new KernelLocks().probe(join(root.paths.locks, "references.lock")),
				}).toStrictEqual({ lease: "held", fence: "held" });
				resume.resolve();
				expect(orderedFailure(await observed, primary, release)).toStrictEqual({
					message: "Reference fence and release failed",
					cause: true,
					members: [true, true],
				});
				await closing;
				expect({
					lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
					fence: await new KernelLocks().probe(join(root.paths.locks, "references.lock")),
				}).toStrictEqual({ lease: "free", fence: "free" });
			} finally {
				resume.resolve();
				await Promise.allSettled([pending, root.close()]);
			}
		});
	});

	it.each(["throwing", "revoked"] as const)(
		"preserves an unclassifiable %s primary with late I/O failure",
		async (poison) => {
			await withReferenceStore(async (root) => {
				const primary = poisonedNativeError(poison);
				const secondary = new Error("Tracked I/O failed");
				const failure = await rejected(
					root.run((scope) => {
						void root.track(scope, () => Promise.reject(secondary));
						return Promise.reject(primary);
					}),
				);
				expect(orderedFailure(failure, primary, secondary)).toStrictEqual({
					message: "Lock callback and tracked I/O failed",
					cause: true,
					members: [true, true],
				});
			});
		},
	);

	it.each(["awaited", "detached"] as const)(
		"deduplicates %s native foreign members without losing arbitrary aggregate members",
		async (invocation) => {
			await withReferenceStore(async (root) => {
				const foreign = errorCause(runInNewContext('new Error("Foreign native failure")'));
				const { proxy, revoke } = Proxy.revocable({}, {});
				revoke();
				const fake: unknown = Object.create(Error.prototype);
				const hostile = new Proxy(
					{},
					{
						getPrototypeOf: () => {
							throw new Error("Do not classify arbitrary members");
						},
					},
				);
				const members: unknown[] = [fake, hostile, proxy, undefined, "arbitrary member", foreign];
				const primary = new AggregateError(members, "Original aggregate", { cause: foreign });
				const deduplicated = await rejected(
					root.run(async (scope) => {
						void root.track(scope, () => Promise.reject(foreign));
						await trackedFailure(root, scope, invocation, primary);
						throw primary;
					}),
				);
				expect({
					original: deduplicated === primary,
					cause: primary.cause === foreign,
					members: primary.errors.map((member: unknown, index: number) => member === members[index]),
				}).toStrictEqual({ original: true, cause: true, members: members.map(() => true) });
			});
		},
	);

	it.each(["getter", "revoked members", "non-iterable members", "poisoned aggregate", "foreign aggregate"] as const)(
		"retains %s as the original when aggregate classification is unavailable",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const secondary = new Error("Tracked I/O failed");
				const primary = unavailableAggregate(kind, secondary);
				const failure = await rejected(
					root.run((scope) => {
						void root.track(scope, () => Promise.reject(secondary));
						return Promise.reject(primary);
					}),
				);
				expect(orderedFailure(failure, primary, secondary)).toStrictEqual({
					message: "Lock callback and tracked I/O failed",
					cause: true,
					members: [true, true],
				});
			});
		},
	);

	it.each([
		["awaited", "ordinary"],
		["detached", "ordinary"],
		["awaited", "nested"],
		["detached", "nested"],
		["awaited", "foreign"],
		["detached", "foreign"],
		["awaited", "unreadable aggregate members"],
		["detached", "unreadable aggregate members"],
	] as const)("preserves the %s %s error containing the exact child cause", async (invocation, shape) => {
		await withReferenceStore(async (root) => {
			const target = new Error("Tracked I/O failed");
			const primary = causalFailure(shape, target);
			const failure = await rejected(
				root.run(async (scope) => {
					void root.track(scope, () => Promise.reject(target));
					await trackedFailure(root, scope, invocation, primary);
					throw primary;
				}),
			);
			expect(failure).toBe(primary);
		});
	});

	it.each(["getter", "revoked", "counterfeit"] as const)(
		"preserves the independent tracked failure when the cause is %s",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const target = new Error("Tracked I/O failed");
				const primary = unavailableCause(kind, target);
				const failure = await rejected(
					root.run((scope) => {
						void root.track(scope, () => Promise.reject(target));
						return Promise.reject(primary);
					}),
				);
				expect(orderedFailure(failure, primary, target)).toStrictEqual({
					message: "Lock callback and tracked I/O failed",
					cause: true,
					members: [true, true],
				});
			});
		},
	);

	it("inspects aggregate members when cause access fails", async () => {
		await withReferenceStore(async (root) => {
			const target = new Error("Tracked I/O failed");
			const primary = new AggregateError([target], "Original aggregate");
			Object.defineProperty(primary, "cause", {
				get: () => {
					throw new Error("Cause access failed");
				},
			});
			const failure = await rejected(
				root.run((scope) => {
					void root.track(scope, () => Promise.reject(target));
					return Promise.reject(primary);
				}),
			);
			expect(failure).toBe(primary);
		});
	});

	it("retains an independent sibling after deduplicating a causal child", async () => {
		await withReferenceStore(async (root) => {
			const target = new Error("Tracked I/O failed");
			const sibling = new Error("Independent tracked failure");
			const primary = new Error("Callback failed", { cause: target });
			const failure = await rejected(
				root.run((scope) => {
					void root.track(scope, () => Promise.reject(target));
					void root.track(scope, () => Promise.reject(sibling));
					return Promise.reject(primary);
				}),
			);
			expect({ ...orderedFailure(failure, primary, sibling), targetRetained: primary.cause === target }).toStrictEqual({
				message: "Lock callback and tracked I/O failed",
				cause: true,
				members: [true, true],
				targetRetained: true,
			});
		});
	});

	it("terminates a causal cycle without discarding an independent failure", async () => {
		await withReferenceStore(async (root) => {
			const target = new Error("Tracked I/O failed");
			const primary = new Error("Callback failed");
			primary.cause = new Error("Cyclic cause", { cause: primary });
			const failure = await rejected(
				root.run((scope) => {
					void root.track(scope, () => Promise.reject(target));
					return Promise.reject(primary);
				}),
			);
			expect(orderedFailure(failure, primary, target)).toStrictEqual({
				message: "Lock callback and tracked I/O failed",
				cause: true,
				members: [true, true],
			});
		});
	});

	it("deduplicates a target in a cyclic aggregate without changing the primary identity", async () => {
		await withReferenceStore(async (root) => {
			const target = new Error("Tracked I/O failed");
			const primary = cyclicAggregate(target, true);
			const failure = await rejected(
				root.run((scope) => {
					void root.track(scope, () => Promise.reject(target));
					return Promise.reject(primary);
				}),
			);
			expect({ original: failure === primary }).toStrictEqual({ original: true });
		});
	});

	it("terminates a cyclic aggregate search when the target is absent", async () => {
		await withReferenceStore(async (root) => {
			const target = new Error("Tracked I/O failed");
			const primary = cyclicAggregate(target, false);
			const failure = await rejected(
				root.run((scope) => {
					void root.track(scope, () => Promise.reject(target));
					return Promise.reject(primary);
				}),
			);
			expect(orderedFailure(failure, primary, target)).toStrictEqual({
				message: "Lock callback and tracked I/O failed",
				cause: true,
				members: [true, true],
			});
		});
	});
});
