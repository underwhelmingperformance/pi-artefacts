import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { decodeBindingCheckoutRecord, ownBindingCheckout } from "../../src/domain/binding-checkout.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { hasFileErrorCode } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { checkoutSource, CheckoutProtocol } from "./binding-checkout-fixtures.ts";
import type { checkoutInput } from "./binding-checkout-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

type Target = "namespace" | "operation" | "binding";
type Phase = "post-check" | "close";

function hasTypedError(value: unknown, kind: "record" | "entry"): boolean {
	if (!Error.isError(value)) {
		return false;
	}
	try {
		return kind === "record" ? value instanceof StorageRecordError : value instanceof UnsafeStoreEntryError;
	} catch {
		return false;
	}
}

function asAggregate(value: unknown): AggregateError {
	if (Error.isError(value)) {
		try {
			if (value instanceof AggregateError) {
				return value;
			}
		} catch {
			throw value;
		}
	}
	throw new Error("Expected a genuine aggregate recovery failure", { cause: value });
}

async function failureOf(pending: Promise<unknown>): Promise<AggregateError> {
	try {
		await pending;
	} catch (error) {
		return asAggregate(error);
	}
	throw new Error("Expected recovery to fail");
}

function afterProofLocks(
	root: StoreRoot,
	operation: OperationKey,
	target: Target,
	phase: Phase,
	proved: () => boolean,
) {
	const closing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const closed: string[] = [];
	let injected = false;
	const state: { selected?: string; heldPath?: string } = {};
	const matches = (path: string) =>
		({
			namespace: path === join(root.paths.locks, "operations.lock"),
			operation: path === root.operationPaths(operation).lock,
			binding: path.includes("/binding-"),
		})[target];
	const hideEvidence = async () => {
		const { record } = root.operationPaths(operation);
		await rename(record, `${record}.proved`);
		await mkdir(record);
	};
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const output = await use(scope);
						if (phase === "post-check" && proved() && matches(path) && !injected) {
							injected = true;
							state.selected = path;
							state.heldPath = `${path}.owned`;
							await rename(path, state.heldPath);
							await writeFile(path, "", { mode: 0o600 });
							await hideEvidence();
						}
						return output;
					}, signal),
				close: async () => {
					if (proved() && matches(path) && (state.selected === path || !injected)) {
						injected = true;
						state.selected = path;
						state.heldPath ??= path;
						closing.resolve();
						await release.promise;
						await lock.close();
						closed.push(path);
						if (phase === "close") {
							await hideEvidence();
							await stat(join(root.path, "missing-native-close"));
						}
						return;
					}
					await lock.close();
					closed.push(path);
				},
			};
		},
	};
	return {
		locks,
		closing: closing.promise,
		release: () => {
			release.resolve();
		},
		closed,
		heldPath: () => {
			if (state.heldPath === undefined) {
				throw new Error("Expected selected native owner lock");
			}
			return state.heldPath;
		},
	};
}

async function priorRecoveryFailure(root: StoreRoot, input: ReturnType<typeof checkoutInput>): Promise<AggregateError> {
	const { operation } = ownBindingCheckout(input, root.identity.storageId);
	const { record } = root.operationPaths(operation);
	const admitted = await StoreRoot.open(root.path, {
		locks: {
			probe: (path) => root.locks.probe(path),
			acquire: async (path, options) => {
				if (path === join(root.paths.locks, "operations.lock")) {
					await stat(join(root.path, "missing-native-acquisition"));
				}
				return root.locks.acquire(path, options);
			},
		},
	});
	await rename(record, `${record}.original`);
	await mkdir(record);
	try {
		return await failureOf(
			admitted.run((scope) =>
				new BindingCheckouts(admitted, {
					eligible: () => false,
					validate: () => {
						throw new Error("No gate is needed during failed acquisition");
					},
					consume: () => {},
				}).checkout(input, scope),
			),
		);
	} finally {
		await rm(record, { recursive: true });
		await rename(`${record}.original`, record);
		await admitted.close();
	}
}

function closeFailureLocks(root: StoreRoot) {
	const closed: string[] = [];
	const nativeFailures: Error[] = [];
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== join(root.paths.locks, "operations.lock")) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					closed.push(path);
					try {
						await stat(join(root.path, "missing-native-cleanup"));
					} catch (error) {
						if (Error.isError(error)) {
							nativeFailures.push(error);
						}
						throw error;
					}
				},
			};
		},
	};
	return { locks, closed, nativeFailures };
}

function throwingNamespaceLocks(root: StoreRoot, failure: Readonly<Error>): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: (path, options) =>
			path === join(root.paths.locks, "operations.lock") ? Promise.reject(failure) : root.locks.acquire(path, options),
	};
}

function instrumentReads(path: string) {
	const { open } = nodeAtomicFileIo;
	let reads = 0;
	const instrument = vi.spyOn(nodeAtomicFileIo, "open").mockImplementation((candidate, flags, mode) => {
		if (candidate === path) {
			reads += 1;
		}
		return open(candidate, flags, mode);
	});
	return {
		reads: () => reads,
		restore: () => {
			instrument.mockRestore();
		},
	};
}

function nativeCommit(root: StoreRoot, proof: "recovered" | "committed") {
	const commits = {
		recovered: (from: string, to: string) => {
			nodeAtomicMetadataIo.rename(from, to);
			nodeAtomicMetadataIo.lstat(join(root.path, "missing-native-after-commit"));
		},
		committed: nodeAtomicMetadataIo.rename,
	};
	return commits[proof];
}

const cases = (["namespace", "operation", "binding"] as const).flatMap((target) =>
	(["post-check", "close"] as const).flatMap((phase) =>
		(["recovered", "committed"] as const).map((proof) => ({ target, phase, proof })),
	),
);

describe("binding checkout invocation-local recovery", () => {
	it.each(cases)(
		"retains $proof success through later $target $phase failure and unavailable evidence, draining native closure",
		async ({ target, phase, proof }) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const { operation } = ownBindingCheckout(source.input, root.identity.storageId);
				const gate = new CheckoutProtocol(source.binding);
				const control = afterProofLocks(root, operation, target, phase, () => gate.consumed.length > 0);
				const admitted = await StoreRoot.open(root.path, { locks: control.locks });
				const pending = admitted.run((scope) =>
					new BindingCheckouts(admitted, gate, {
						rename: nativeCommit(root, proof),
					}).checkout(source.input, scope),
				);
				let settled = false;
				void pending.then(
					() => {
						settled = true;
						return settled;
					},
					() => {
						settled = true;
						return settled;
					},
				);
				try {
					await control.closing;
					expect({
						settled,
						held: await root.locks.probe(control.heldPath()),
						consumed: gate.consumed.length,
					}).toStrictEqual({ settled: false, held: "held", consumed: 1 });
					const first = structuredClone(gate.consumed);
					control.release();
					const returned = await pending;
					expect(returned.result).toStrictEqual(first[0]?.result);
					expect({
						consumed: gate.consumed,
						released: await root.locks.probe(control.heldPath()),
						closed: control.closed.filter((path) => /\/(?:operations|operation-|binding-)/u.test(path)).length,
					}).toStrictEqual({ consumed: first, released: "free", closed: 4 });
					const raw: unknown = JSON.parse(await readFile(`${root.operationPaths(operation).record}.proved`, "utf8"));
					const record = decodeBindingCheckoutRecord(raw, operation);
					expect({ state: record.state, result: record.result, returned }).toStrictEqual({
						state: "committed",
						result: first[0]?.result,
						returned: record,
					});
				} finally {
					control.release();
					await Promise.allSettled([pending]);
					await admitted.close();
				}
			});
		},
	);

	it("inspects an exact committed replay when initial acquisition throws a genuine recovery failure retained from a prior invocation", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const committed = await root.run((scope) =>
				new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
			);
			const { operation } = ownBindingCheckout(source.input, root.identity.storageId);
			const before = await readFile(root.operationPaths(operation).record, "utf8");
			await writeFile(join(committed.result.binding.draft.directory, "index.html"), "dirty committed clone");
			const prior = await priorRecoveryFailure(root, source.input);
			const causes: readonly unknown[] = prior.errors;
			expect({
				primaryFirst: causes[0] === prior.cause,
				nativePrimary: hasFileErrorCode(prior.cause, "ENOENT"),
				secondary: hasTypedError(causes[1], "entry"),
				count: causes.length,
			}).toStrictEqual({ primaryFirst: true, nativePrimary: true, secondary: true, count: 2 });
			const admitted = await StoreRoot.open(root.path, { locks: throwingNamespaceLocks(root, prior) });
			try {
				const gate = new CheckoutProtocol(source.binding);
				gate.active = false;
				await expect(
					admitted.run((scope) => new BindingCheckouts(admitted, gate).checkout(source.input, scope)),
				).resolves.toStrictEqual(committed);
				expect({
					stored: await readFile(root.operationPaths(operation).record, "utf8"),
					dirty: await readFile(join(committed.result.binding.draft.directory, "index.html"), "utf8"),
					consumed: gate.consumed,
				}).toStrictEqual({ stored: before, dirty: "dirty committed clone", consumed: [] });
			} finally {
				await admitted.close();
			}
		});
	});

	it("does not repeat this invocation's unavailable recovery after native close failure and preserves primary and cleanup causes", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			await root.run((scope) =>
				new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
			);
			const { operation } = ownBindingCheckout(source.input, root.identity.storageId);
			const path = root.operationPaths(operation).record;
			await writeFile(path, "{");
			const instrument = instrumentReads(path);
			const control = closeFailureLocks(root);
			const admitted = await StoreRoot.open(root.path, { locks: control.locks });
			try {
				const failure = await failureOf(
					admitted.run((scope) =>
						new BindingCheckouts(admitted, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
					),
				);
				const errors: readonly unknown[] = failure.errors;
				const primary = asAggregate(errors[0]);
				const recoveryCauses: readonly unknown[] = primary.errors;
				expect({
					reads: instrument.reads(),
					primaryFirst: failure.cause === primary,
					cleanup: errors[1] === control.nativeFailures[0],
					count: errors.length,
					innerPrimaryFirst: primary.cause === recoveryCauses[0],
					recoveryPrimary: hasTypedError(recoveryCauses[0], "record"),
					recoverySecondary: hasTypedError(recoveryCauses[1], "record"),
					innerCount: recoveryCauses.length,
					closed: control.closed,
					free: await root.locks.probe(join(root.paths.locks, "operations.lock")),
					stored: await readFile(path, "utf8"),
				}).toStrictEqual({
					reads: 2,
					primaryFirst: true,
					cleanup: true,
					count: 2,
					innerPrimaryFirst: true,
					recoveryPrimary: true,
					recoverySecondary: true,
					innerCount: 2,
					closed: [join(root.paths.locks, "operations.lock")],
					free: "free",
					stored: "{",
				});
			} finally {
				instrument.restore();
				await admitted.close();
			}
		});
	});
});
