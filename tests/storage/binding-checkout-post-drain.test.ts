import { mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { BindingCheckoutRecord } from "../../src/domain/binding-checkout.ts";
import { ownBindingCheckout } from "../../src/domain/binding-checkout.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { checkoutRecord, checkoutSource, CheckoutProtocol } from "./binding-checkout-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

type DrainMode = "committed" | "cancelled" | "reported-rename" | "precommit" | "parent" | "sibling";

function aggregateMembers(value: unknown): readonly unknown[] {
	if (!Error.isError(value)) {
		return [];
	}
	try {
		return value instanceof AggregateError ? value.errors : [];
	} catch {
		return [];
	}
}

function atomicCause(value: unknown): unknown {
	if (!Error.isError(value)) {
		return undefined;
	}
	try {
		return value instanceof AtomicFileError ? value.cause : undefined;
	} catch {
		return undefined;
	}
}

async function nativeFailure(path: string): Promise<Error> {
	try {
		await stat(path);
	} catch (error) {
		return errorCause(error);
	}
	throw new Error("Expected native missing-path failure");
}

async function hideEvidence(root: StoreRoot, operation: OperationKey): Promise<void> {
	const { record } = root.operationPaths(operation);
	await rename(record, `${record}.proved`);
	await mkdir(record);
}

function trackedCheckout(mode: DrainMode, detached: boolean) {
	return withReferenceStore(async (root) => {
		const source = await checkoutSource(root);
		const gate = new CheckoutProtocol(source.binding);
		const { operation } = ownBindingCheckout(source.input, root.identity.storageId);
		const independent = await nativeFailure(join(root.path, "missing-independent"));
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const abort = new AbortController();
		const events: string[] = [];
		const acquired: string[] = [];
		const closed: string[] = [];
		const target = join(root.paths.locks, `binding-${source.binding.id}.lock`);
		const state: {
			child?: Error;
			precommit?: Error;
			pending?: Promise<BindingCheckoutRecord>;
			closedAtReceipt?: readonly string[];
		} = {};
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
				}
				return {
					...lock,
					run: (use, signal) =>
						lock.run(async (scope) => {
							const [outcome] = await Promise.allSettled([Promise.try(() => use(scope))]);
							if (observed && path === target && attempted && !injected) {
								injected = true;
								void scope.track(async () => {
									events.push("child-entered");
									entered.resolve();
									await release.promise;
									events.push("child-drained");
									state.child = await nativeFailure(join(root.path, "missing-native-child"));
									throw state.child;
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
					},
				};
			},
		};
		const admitted = await StoreRoot.open(root.path, { locks });
		const checkout = new BindingCheckouts(admitted, gate, {
			rename: (temporary, destination) => {
				attempted = true;
				if (mode === "precommit") {
					try {
						nodeAtomicMetadataIo.lstat(join(root.path, "missing-precommit"));
					} catch (error) {
						state.precommit = errorCause(error);
						throw state.precommit;
					}
				}
				nodeAtomicMetadataIo.rename(temporary, destination);
				if (mode === "reported-rename") {
					nodeAtomicMetadataIo.lstat(join(root.path, "missing-after-rename"));
				}
			},
		});
		const pending = admitted.run<BindingCheckoutRecord | string>((scope) => {
			armed = true;
			state.pending = Promise.try(async () => {
				const receipt = await checkout.checkout(source.input, scope);
				events.push("receipt");
				state.closedAtReceipt = closed.toSorted();
				return receipt;
			});
			void Promise.allSettled([state.pending]);
			if (mode === "sibling") {
				void scope.track(() => Promise.reject(independent));
			}
			if (mode === "parent") {
				return Promise.try(async () => {
					await state.pending;
					throw independent;
				});
			}
			return detached ? Promise.resolve("callback returned") : state.pending;
		}, abort.signal);
		const observed = Promise.allSettled([pending]);
		try {
			const first = await Promise.race([entered.promise.then(() => "child-entered"), observed.then(() => "settled")]);
			expect(first).toBe("child-entered");
			const record = await checkoutRecord(root, source.input);
			if (mode !== "precommit") {
				await hideEvidence(root, operation);
			}
			if (mode === "cancelled") {
				abort.abort();
			}
			const closing = admitted.close();
			const before = await probeRuntimeLease(admitted.paths.leases, admitted.leaseId);
			release.resolve();
			const [outcome] = await observed;
			if (!state.pending) {
				throw new Error("Expected admitted checkout");
			}
			const [checkoutOutcome] = await Promise.allSettled([state.pending]);
			await closing;
			const successful = mode !== "precommit";
			const unrelated = mode === "parent" || mode === "sibling";
			const failure: unknown = checkoutOutcome.status === "rejected" ? checkoutOutcome.reason : undefined;
			const members = aggregateMembers(failure);
			const atomic: unknown = expect.any(AtomicFileError);
			expect({
				before,
				after: await probeRuntimeLease(admitted.paths.leases, admitted.leaseId),
				checkout: successful ? checkoutOutcome : checkoutOutcome.status,
				owner: successful && !unrelated ? outcome : outcome.status,
				independent: outcome.status === "rejected" && outcome.reason === independent,
				precommitCause: successful ? undefined : atomicCause(members[0]),
				members: successful ? [] : members,
				state: record.state,
				consumed: gate.consumed,
				callbackBeforeDrain: events.indexOf("callback-settled") < events.indexOf("child-drained"),
				receiptAfterDrain: successful && events.indexOf("receipt") > events.indexOf("child-drained"),
				closedAtReceipt: successful ? state.closedAtReceipt : closed.toSorted(),
				target: await root.locks.probe(target),
			}).toStrictEqual({
				before: "held",
				after: "free",
				checkout: successful ? { status: "fulfilled", value: record } : "rejected",
				owner:
					successful && !unrelated
						? { status: "fulfilled", value: detached ? "callback returned" : record }
						: "rejected",
				independent: unrelated,
				precommitCause: state.precommit,
				members: successful ? [] : [atomic, state.child],
				state: successful ? "committed" : "reserved",
				consumed: successful ? [{ origin: source.input.origin, result: record.result }] : [],
				callbackBeforeDrain: true,
				receiptAfterDrain: successful,
				closedAtReceipt: acquired.toSorted(),
				target: "free",
			});
		} finally {
			release.resolve();
			await observed;
			await admitted.close();
		}
	});
}

async function replayAfterFirstRead(later: "close" | "operation", detached: boolean) {
	await withReferenceStore(async (root) => {
		const source = await checkoutSource(root);
		const receipt = await root.run((scope) =>
			new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
		);
		const { operation } = ownBindingCheckout(source.input, root.identity.storageId);
		const recordPath = root.operationPaths(operation).record;
		let reads = 0;
		let operationAcquisitions = 0;
		const closed: string[] = [];
		const recordIo: AtomicFileIo = {
			...nodeAtomicFileIo,
			open: (path, flags, mode) => {
				if (path === recordPath) {
					reads += 1;
				}
				return nodeAtomicFileIo.open(path, flags, mode);
			},
		};
		const locks: KernelLockProvider = {
			probe: (path) => root.locks.probe(path),
			acquire: async (path, options) => {
				if (path === root.operationPaths(operation).lock) {
					operationAcquisitions++;
					await hideEvidence(root, operation);
					await stat(join(root.path, "missing-later-operation"));
				}
				const lock = await root.locks.acquire(path, options);
				return {
					...lock,
					run: (use, signal) => lock.run(use, signal),
					close: async () => {
						await lock.close();
						closed.push(path);
						if (later === "close" && path === join(root.paths.locks, "operations.lock")) {
							await hideEvidence(root, operation);
							await stat(join(root.path, "missing-later-close"));
						}
					},
				};
			},
		};
		const admitted = await StoreRoot.open(root.path, { locks });
		const gate = new CheckoutProtocol(source.binding);
		const state: { pending?: Promise<BindingCheckoutRecord> } = {};
		try {
			const owner = await admitted.run<BindingCheckoutRecord | string>((scope) => {
				state.pending = new BindingCheckouts(admitted, gate, { recordIo }).checkout(source.input, scope);
				return detached ? Promise.resolve("callback returned") : state.pending;
			});
			if (!state.pending) {
				throw new Error("Expected checkout invocation");
			}
			expect({
				owner,
				receipt: await state.pending,
				reads,
				operationAcquisitions,
				consumed: gate.consumed,
				closed: closed.filter((path) => path === join(root.paths.locks, "operations.lock")),
			}).toStrictEqual({
				owner: detached ? "callback returned" : receipt,
				receipt,
				reads: 1,
				operationAcquisitions: 0,
				consumed: [{ origin: source.input.origin, result: receipt.result }],
				closed: [join(root.paths.locks, "operations.lock")],
			});
		} finally {
			await admitted.close();
		}
	});
}

async function synchronousClose(committed: boolean, detached: boolean) {
	await withReferenceStore(async (root) => {
		const source = await checkoutSource(root);
		const expected = committed
			? await root.run((scope) =>
					new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
				)
			: undefined;
		const state: { primary?: Error; release?: Error; pending?: Promise<BindingCheckoutRecord> } = {};
		let closures = 0;
		const target = join(root.paths.locks, "operations.lock");
		const locks: KernelLockProvider = {
			probe: (path) => root.locks.probe(path),
			acquire: async (path, options) => {
				const lock = await root.locks.acquire(path, options);
				if (path !== target) {
					return lock;
				}
				return {
					run: async (use, signal) => {
						try {
							return await lock.run(use, signal);
						} finally {
							await lock.close();
							closures++;
						}
					},
					close: () => {
						try {
							nodeAtomicMetadataIo.lstat(join(root.path, "missing-sync-close"));
						} catch (error) {
							state.release = errorCause(error);
							throw state.release;
						}
						return Promise.resolve();
					},
				};
			},
		};
		const admitted = await StoreRoot.open(root.path, { locks });
		const gate = new CheckoutProtocol(source.binding);
		const checkout = new BindingCheckouts(admitted, {
			eligible: (candidate) => gate.eligible(candidate),
			validate: (origin, workspace) => {
				if (!committed) {
					try {
						nodeAtomicMetadataIo.lstat(join(root.path, "missing-sync-primary"));
					} catch (error) {
						state.primary = errorCause(error);
						throw state.primary;
					}
				}
				return gate.validate(origin, workspace);
			},
			consume: (record) => {
				gate.consume(record);
			},
		});
		try {
			const owner = admitted.run<BindingCheckoutRecord | string>((scope) => {
				state.pending = checkout.checkout(source.input, scope);
				return detached ? Promise.resolve("callback returned") : state.pending;
			});
			const [outcome] = await Promise.allSettled([owner]);
			if (!state.pending) {
				throw new Error("Expected synchronous-close invocation");
			}
			const [receipt] = await Promise.allSettled([state.pending]);
			const failure: unknown = receipt.status === "rejected" ? receipt.reason : undefined;
			const cause = Error.isError(failure) ? failure.cause : undefined;
			expect({
				owner: committed ? outcome : outcome.status,
				receipt: committed ? receipt : receipt.status,
				cause,
				errors: aggregateMembers(failure),
				closures,
				free: await root.locks.probe(target),
				consumed: gate.consumed,
			}).toStrictEqual({
				owner: committed ? { status: "fulfilled", value: detached ? "callback returned" : expected } : "rejected",
				receipt: committed ? { status: "fulfilled", value: expected } : "rejected",
				cause: state.primary,
				errors: committed ? [] : [state.primary, state.release],
				closures: 1,
				free: "free",
				consumed: committed ? [{ origin: source.input.origin, result: expected?.result }] : [],
			});
		} finally {
			await admitted.close();
		}
	});
}

describe("binding checkout post-drain outcome", () => {
	it.each(
		(["committed", "cancelled", "reported-rename", "precommit", "parent", "sibling"] as const).flatMap((mode) =>
			[false, true].map((detached) => ({ mode, detached })),
		),
	)("drains native $mode descendants before settlement (detached: $detached)", async ({ mode, detached }) => {
		await expect(trackedCheckout(mode, detached)).resolves.toBeUndefined();
	});

	it.each((["close", "operation"] as const).flatMap((later) => [false, true].map((detached) => ({ later, detached }))))(
		"finishes first-read committed replay before $later work (detached: $detached)",
		async ({ later, detached }) => {
			await expect(replayAfterFirstRead(later, detached)).resolves.toBeUndefined();
		},
	);

	it.each([false, true].flatMap((committed) => [false, true].map((detached) => ({ committed, detached }))))(
		"preserves synchronous-close outcome (committed: $committed, detached: $detached)",
		async ({ committed, detached }) => {
			await expect(synchronousClose(committed, detached)).resolves.toBeUndefined();
		},
	);
});
