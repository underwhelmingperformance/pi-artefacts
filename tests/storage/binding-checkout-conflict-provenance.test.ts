import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { BindingCheckoutRecord } from "../../src/domain/binding-checkout.ts";
import { BindingCheckoutConflictError, ownBindingCheckout } from "../../src/domain/binding-checkout.ts";
import { hasFileErrorCode } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { checkoutSource, CheckoutProtocol } from "./binding-checkout-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const { open: nativeOpen } = nodeAtomicFileIo;
type Invocation = "awaited" | "detached";
type Close = "sync" | "async";
type Mismatch = "workspace" | "request";

function operationConflict(value: unknown): boolean {
	if (!Error.isError(value)) {
		return false;
	}
	try {
		return value instanceof BindingCheckoutConflictError && value.kind === "operation";
	} catch {
		return false;
	}
}

function membersOf(value: unknown): readonly unknown[] {
	if (!Error.isError(value)) {
		return [];
	}
	try {
		return value instanceof AggregateError ? value.errors : [];
	} catch {
		return [];
	}
}

async function rejectedError(pending: Promise<unknown>): Promise<Error> {
	try {
		await pending;
	} catch (error) {
		return errorCause(error);
	}
	throw new Error("Expected a failed checkout");
}

function conflictCloseLocks(root: StoreRoot, kind: Close) {
	const state: { primary?: Error; cleanup?: Error; closures: number } = { closures: 0 };
	const target = join(root.paths.locks, "operations.lock");
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== target) {
				return lock;
			}
			const closes = {
				sync: () => {
					try {
						nodeAtomicMetadataIo.lstat(join(root.path, "missing-sync-conflict-close"));
					} catch (error) {
						state.cleanup = errorCause(error);
						throw state.cleanup;
					}
					return Promise.resolve();
				},
				async: async () => {
					await lock.close();
					state.closures++;
					try {
						await stat(join(root.path, "missing-async-conflict-close"));
					} catch (error) {
						state.cleanup = errorCause(error);
						throw state.cleanup;
					}
				},
			};
			return {
				run: async (use, signal) => {
					try {
						return await lock.run(use, signal);
					} catch (error) {
						state.primary = errorCause(error);
						throw state.primary;
					} finally {
						if (kind === "sync") {
							await lock.close();
							state.closures++;
						}
					}
				},
				close: closes[kind],
			};
		},
	};
	return { locks, state, target };
}

function acquisitionLocks(root: StoreRoot, prior?: Readonly<Error>) {
	const state: { failure?: Error } = {};
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === join(root.paths.locks, "operations.lock")) {
				if (prior) {
					throw errorCause(prior);
				}
				try {
					await stat(join(root.path, "missing-native-acquisition"));
				} catch (error) {
					state.failure = errorCause(error);
					throw state.failure;
				}
			}
			return root.locks.acquire(path, options);
		},
	};
	return { locks, state };
}

function invoke(root: StoreRoot, checkout: BindingCheckouts, input: unknown, mode: Invocation) {
	const state: { pending?: Promise<BindingCheckoutRecord> } = {};
	const owner = root.run<BindingCheckoutRecord | string>((scope) => {
		state.pending = checkout.checkout(input, scope);
		return mode === "detached" ? Promise.resolve("callback returned") : state.pending;
	});
	return { owner, state };
}

async function settledCheckout(invocation: {
	readonly owner: Promise<BindingCheckoutRecord | string>;
	readonly state: { readonly pending?: Promise<BindingCheckoutRecord> };
}) {
	const [owner] = await Promise.allSettled([invocation.owner]);
	if (!invocation.state.pending) {
		throw new Error("Expected admitted checkout");
	}
	const [checkout] = await Promise.allSettled([invocation.state.pending]);
	return { owner, checkout };
}

async function conflictWithClose(change: Mismatch, close: Close, mode: Invocation) {
	await withReferenceStore(async (root) => {
		const source = await checkoutSource(root);
		await root.run((scope) =>
			new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
		);
		const { operation } = ownBindingCheckout(source.input, root.identity.storageId);
		const { record } = root.operationPaths(operation);
		const before = await readFile(record, "utf8");
		const changes = {
			workspace: { ...source.input, workspaceId: "different-workspace" },
			request: { ...source.input, request: { ...source.input.request, ref: source.second.version.ref } },
		};
		const control = conflictCloseLocks(root, close);
		const admitted = await StoreRoot.open(root.path, { locks: control.locks });
		const gate = new CheckoutProtocol(source.binding);
		let reads = 0;
		const instrument = vi.spyOn(nodeAtomicFileIo, "open").mockImplementation((path, flags, permission) => {
			if (path === record) {
				reads++;
			}
			return nativeOpen(path, flags, permission);
		});
		try {
			const { owner, checkout } = await settledCheckout(
				invoke(admitted, new BindingCheckouts(admitted, gate), changes[change], mode),
			);
			const failure: unknown = checkout.status === "rejected" ? checkout.reason : undefined;
			const members = membersOf(failure);
			expect({
				owner: owner.status,
				checkout: checkout.status,
				sameOwnerFailure: owner.status === "rejected" && owner.reason === failure,
				causeIsPrimary: Error.isError(failure) && failure.cause === control.state.primary,
				errors: members,
				exactPrimary: members[0] === control.state.primary,
				exactCleanup: members[1] === control.state.cleanup,
				primaryConflict: operationConflict(control.state.primary),
				primaryCause: control.state.primary?.cause,
				cleanupNative: hasFileErrorCode(control.state.cleanup, "ENOENT"),
				closures: control.state.closures,
				free: await root.locks.probe(control.target),
				reads,
				stored: await readFile(record, "utf8"),
				consumed: gate.consumed,
			}).toStrictEqual({
				owner: "rejected",
				checkout: "rejected",
				sameOwnerFailure: true,
				causeIsPrimary: true,
				errors: [control.state.primary, control.state.cleanup],
				exactPrimary: true,
				exactCleanup: true,
				primaryConflict: true,
				primaryCause: undefined,
				cleanupNative: true,
				closures: 1,
				free: "free",
				reads: 1,
				stored: before,
				consumed: [],
			});
		} finally {
			instrument.mockRestore();
			await admitted.close();
		}
	});
}

async function olderConflict(scope: "matching" | "conflicting", mode: Invocation) {
	await withReferenceStore(async (root) => {
		const source = await checkoutSource(root);
		const committed = await root.run((admission) =>
			new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, admission),
		);
		const prior = await rejectedError(
			root.run((admission) =>
				new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(
					{ ...source.input, workspaceId: "prior-mismatch" },
					admission,
				),
			),
		);
		expect(operationConflict(prior)).toBe(true);
		const { operation } = ownBindingCheckout(source.input, root.identity.storageId);
		const { record } = root.operationPaths(operation);
		const before = await readFile(record, "utf8");
		await writeFile(join(committed.result.binding.draft.directory, "index.html"), "dirty original clone");
		const control = acquisitionLocks(root, prior);
		const admitted = await StoreRoot.open(root.path, { locks: control.locks });
		const gate = new CheckoutProtocol(source.binding);
		gate.active = false;
		const inputs = { matching: source.input, conflicting: { ...source.input, workspaceId: "fresh-mismatch" } };
		try {
			const { owner, checkout } = await settledCheckout(
				invoke(admitted, new BindingCheckouts(admitted, gate), inputs[scope], mode),
			);
			const failure: unknown = checkout.status === "rejected" ? checkout.reason : undefined;
			const successful = scope === "matching";
			expect({
				owner: successful ? owner : owner.status,
				checkout: successful ? checkout : checkout.status,
				freshConflict: operationConflict(failure),
				distinct: Error.isError(failure) && failure !== prior,
				cause: Error.isError(failure) ? failure.cause : undefined,
				stored: await readFile(record, "utf8"),
				consumed: gate.consumed,
				dirty: await readFile(join(committed.result.binding.draft.directory, "index.html"), "utf8"),
			}).toStrictEqual({
				owner: successful
					? { status: "fulfilled", value: mode === "detached" ? "callback returned" : committed }
					: "rejected",
				checkout: successful ? { status: "fulfilled", value: committed } : "rejected",
				freshConflict: !successful,
				distinct: !successful,
				cause: successful ? undefined : prior,
				stored: before,
				consumed: [],
				dirty: "dirty original clone",
			});
		} finally {
			await admitted.close();
		}
	});
}

async function nativeDiscovery(mode: Invocation) {
	await withReferenceStore(async (root) => {
		const source = await checkoutSource(root);
		await root.run((scope) =>
			new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
		);
		const { operation } = ownBindingCheckout(source.input, root.identity.storageId);
		const { record } = root.operationPaths(operation);
		const before = await readFile(record, "utf8");
		const control = acquisitionLocks(root);
		const admitted = await StoreRoot.open(root.path, { locks: control.locks });
		const gate = new CheckoutProtocol(source.binding);
		try {
			const { owner, checkout } = await settledCheckout(
				invoke(
					admitted,
					new BindingCheckouts(admitted, gate),
					{ ...source.input, workspaceId: "current-mismatch" },
					mode,
				),
			);
			const failure: unknown = checkout.status === "rejected" ? checkout.reason : undefined;
			expect({
				owner: owner.status,
				checkout: checkout.status,
				conflict: operationConflict(failure),
				causeIsAcquisition: Error.isError(failure) && failure.cause === control.state.failure,
				genuineNative: hasFileErrorCode(control.state.failure, "ENOENT"),
				stored: await readFile(record, "utf8"),
				consumed: gate.consumed,
			}).toStrictEqual({
				owner: "rejected",
				checkout: "rejected",
				conflict: true,
				causeIsAcquisition: true,
				genuineNative: true,
				stored: before,
				consumed: [],
			});
		} finally {
			await admitted.close();
		}
	});
}

describe("binding checkout conflict cleanup provenance", () => {
	it.each(
		(["workspace", "request"] as const).flatMap((change) =>
			(["sync", "async"] as const).flatMap((close) =>
				(["awaited", "detached"] as const).map((mode) => ({ change, close, mode })),
			),
		),
	)(
		"preserves established $change conflict and native $close cleanup for $mode calls",
		async ({ change, close, mode }) => {
			await expect(conflictWithClose(change, close, mode)).resolves.toBeUndefined();
		},
	);

	it.each(
		(["matching", "conflicting"] as const).flatMap((scope) =>
			(["awaited", "detached"] as const).map((mode) => ({ scope, mode })),
		),
	)("inspects $scope input despite an older genuine conflict for $mode calls", async ({ scope, mode }) => {
		await expect(olderConflict(scope, mode)).resolves.toBeUndefined();
	});

	it.each(["awaited", "detached"] as const)(
		"retains native acquisition cause on newly discovered mismatch for %s calls",
		async (mode) => {
			await expect(nativeDiscovery(mode)).resolves.toBeUndefined();
		},
	);
});
