/// <reference lib="esnext.error" />

import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { BindingCreateConflictError, ownBindingCreate } from "../../src/domain/binding-create.ts";
import type { CommittedBinding, CreateOrigin } from "../../src/domain/binding-create.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { corruptingCommitIo, createInput, createRecord, CreateProtocol, draftTree } from "./binding-create-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

async function failed(pending: Promise<unknown>): Promise<unknown> {
	try {
		await pending;
	} catch (error) {
		return error;
	}
	throw new Error("Expected an unsuccessful invocation");
}

async function previousRecoveryFailure(root: StoreRoot): Promise<unknown> {
	const error = await failed(
		root.run((scope) =>
			new BindingCreates(root, new CreateProtocol(), {
				recordIo: corruptingCommitIo(),
				rename: (from, to) => {
					nodeAtomicMetadataIo.rename(from, to);
					throw new Error("Previous invocation lost its commit evidence");
				},
			}).create(createInput(), scope),
		),
	);
	expect(aggregate(error).name).toBe("BindingCreateRecoveryError");
	return error;
}

function aggregate(error: unknown): AggregateError {
	if (!Error.isError(error) || !(error instanceof AggregateError)) {
		throw error;
	}
	return error;
}

function preservesFailure(actual: unknown, original: unknown): boolean {
	return Error.isError(actual) && (Error.isError(original) ? actual === original : actual.cause === original);
}

function preservesPrimaryCause(actual: unknown, original: unknown): boolean {
	return Error.isError(actual) && actual.cause === (Error.isError(original) ? original.cause : original);
}

function poisonedFailure(): Readonly<Record<string, never>> {
	return new Proxy(
		{},
		{
			getPrototypeOf: () => {
				throw new Error("Must not inspect an external prototype");
			},
		},
	);
}

function poisonedNativeFailure(): Error {
	const failure = new Error("Native error with an uninspectable prototype", { cause: new Error("Native cause") });
	Object.setPrototypeOf(failure, poisonedFailure());
	return failure;
}

function operationFaultLocks(root: StoreRoot, operationPath: string, failure: unknown): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path === operationPath) {
				await lock.close();
				throw failure;
			}
			return lock;
		},
	};
}

function revokedFailure(): unknown {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

async function deferredCloseFailure(root: StoreRoot, stage: "absent" | "reserved", failure: unknown) {
	const input = createInput();
	const { operation } = ownBindingCreate(input, root.identity.storageId);
	const namespace = join(root.paths.locks, "operations.lock");
	const target = stage === "absent" ? namespace : root.operationPaths(operation).lock;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const events: string[] = [];
	const validations: boolean[] = [];
	const acquired: string[] = [];
	const closed: string[] = [];
	let eligible = stage === "reserved";
	let armed = false;
	let deferred = false;
	let injected = false;
	let refreshes = 0;
	let consumed = 0;
	let lease = "";
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const observed = armed;
			const lock = await root.locks.acquire(path, options);
			if (observed) {
				acquired.push(path);
			}
			let released = false;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (path === target && deferred && !injected) {
							injected = true;
							void scope.track(async () => {
								events.push("child-entered");
								entered.resolve();
								await release.promise;
								events.push("child-drained");
							});
						}
						return result;
					}, signal),
				close: async () => {
					if (released) {
						return;
					}
					await lock.close();
					released = true;
					if (observed) {
						closed.push(path);
					}
					if (path === lease) {
						events.push("lease-closed");
					}
					if (path === target && injected) {
						events.push("target-closed");
						throw failure;
					}
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	lease = join(admitted.paths.leases, `runtime-${admitted.leaseId}.lock`);
	const creates = new BindingCreates(
		admitted,
		{
			validate: () => {
				validations.push(eligible);
				deferred = !eligible;
				return eligible;
			},
			refresh: () =>
				Promise.try(() => {
					refreshes += 1;
					eligible = true;
					return true;
				}),
			consume: () => {
				consumed += 1;
			},
		},
		{
			recordIo: {
				...nodeAtomicFileIo,
				rename: async (from, to) => {
					await nodeAtomicFileIo.rename(from, to);
					eligible = false;
				},
			},
		},
	);
	const settled = Promise.allSettled([
		admitted.run((scope) => {
			armed = true;
			return creates.create(input, scope);
		}),
	]);
	try {
		await entered.promise;
		const reservation = stage === "reserved" ? await createRecord(root, input) : undefined;
		const closing = Promise.allSettled([admitted.close()]);
		const before = {
			events: [...events],
			closed: [...closed],
			target: await root.locks.probe(target),
			namespace: await root.locks.probe(namespace),
			lease: await probeRuntimeLease(admitted.paths.leases, admitted.leaseId),
		};
		release.resolve();
		const [outcome] = await settled;
		const actualFailure: unknown = outcome.status === "rejected" ? outcome.reason : undefined;
		const closure = await closing;
		return {
			actual: {
				before,
				status: outcome.status,
				identityPreserved: preservesFailure(actualFailure, failure),
				causePreserved: preservesPrimaryCause(actualFailure, failure),
				validations,
				refreshes,
				consumed,
				events: [...events],
				closed,
				closure,
				record: stage === "reserved" ? await createRecord(root, input) : undefined,
				records: await readdir(root.paths.operations),
				drafts: await readdir(root.paths.drafts),
				fences: await Promise.all(acquired.map((path) => root.locks.probe(path))),
				lease: await probeRuntimeLease(admitted.paths.leases, admitted.leaseId),
			},
			expected: {
				before: {
					events: ["child-entered"],
					closed: stage === "reserved" ? [namespace] : [],
					target: "held",
					namespace: stage === "reserved" ? "free" : "held",
					lease: "held",
				},
				status: "rejected",
				identityPreserved: true,
				causePreserved: true,
				validations: stage === "reserved" ? [true, false] : [false],
				refreshes: 0,
				consumed: 0,
				events: ["child-entered", "child-drained", "target-closed", "lease-closed"],
				closed: stage === "reserved" ? [namespace, target] : [target],
				closure: [{ status: "fulfilled", value: undefined }],
				record: reservation,
				records: stage === "reserved" ? [basename(root.operationPaths(operation).record)] : [],
				drafts: [],
				fences: stage === "reserved" ? ["free", "free"] : ["free"],
				lease: "free",
			},
		};
	} finally {
		release.resolve();
		await settled;
		await admitted.close();
	}
}

const firstFaults = [
	"native",
	"foreign",
	"poisoned",
	"poisoned-native",
	"previous-recovery",
	"precheck",
	"close",
] as const;
type FirstFault = (typeof firstFaults)[number];

function acquisitionFailure(root: StoreRoot, fault: FirstFault): Promise<unknown> {
	if (fault === "previous-recovery") {
		return previousRecoveryFailure(root);
	}
	if (fault === "poisoned-native") {
		return Promise.resolve(poisonedNativeFailure());
	}
	if (fault === "foreign") {
		const error: unknown = runInNewContext(
			"new Error('Foreign native acquisition failure', { cause: new Error('Foreign cause') })",
		);
		return Promise.resolve(error);
	}
	return Promise.resolve(
		fault === "poisoned"
			? poisonedFailure()
			: new Error("Native first-fence failure", { cause: new Error("Native cause") }),
	);
}

function firstFenceLocks(
	root: StoreRoot,
	fault: FirstFault,
	failure: unknown,
	operationPath: string,
	recordPath: string,
) {
	let injected = false;
	let operations = 0;
	let closed = 0;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === operationPath) {
				operations += 1;
				await rm(recordPath);
				throw new Error("Recovered success must not enter another handoff");
			}
			const lock = await root.locks.acquire(path, options);
			if (path !== join(root.paths.locks, "operations.lock") || injected) {
				return lock;
			}
			injected = true;
			if (fault === "precheck") {
				await rename(path, `${path}.preserved`);
				await writeFile(path, "", { flag: "wx", mode: 0o600 });
			} else if (fault !== "close") {
				await lock.close();
				closed += 1;
				throw failure;
			}
			return {
				...lock,
				run: lock.run.bind(lock),
				close: async () => {
					await lock.close();
					closed += 1;
					if (fault === "close") {
						throw failure;
					}
				},
			};
		},
	};
	return { locks, counts: () => ({ operations, closed }) };
}

function terminalLocks(
	root: StoreRoot,
	recordPath: string,
	target: string,
	phase: string,
	consumed: readonly unknown[],
) {
	const entered = Promise.withResolvers<string>();
	const release = Promise.withResolvers<void>();
	let injected = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			const eligible = () =>
				consumed.length > 0 &&
				!injected &&
				(target === "namespace" ? path.endsWith("/operations.lock") : path.includes(`/${target}-`));
			let blockClose = false;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (phase === "post-check" && eligible()) {
							injected = true;
							blockClose = true;
							await rm(recordPath);
							await rename(path, `${path}.preserved`);
							await writeFile(path, "", { flag: "wx", mode: 0o600 });
						}
						return result;
					}, signal),
				close: async () => {
					if (phase === "close" && eligible()) {
						injected = true;
						blockClose = true;
						await rm(recordPath);
					}
					if (blockClose) {
						entered.resolve(phase === "post-check" ? `${path}.preserved` : path);
						await release.promise;
					}
					await lock.close();
					if (blockClose) {
						throw new Error("Later native release failed after recovered success");
					}
				},
			};
		},
	};
	return { locks, entered: entered.promise, release: release.resolve };
}

function failedRecoveryLocks(root: StoreRoot, recordPath: string, releaseFailure: Readonly<Error>): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (!path.endsWith("/operations.lock")) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: lock.run.bind(lock),
				close: async () => {
					await lock.close();
					await rm(recordPath);
					throw errorCause(releaseFailure);
				},
			};
		},
	};
}

const targets = ["binding", "operation", "namespace"] as const;
const phases = ["post-check", "close"] as const;
const terminalCases = targets.flatMap((target) => phases.map((phase) => ({ target, phase })));
const conflictCases = (["feedback", "workspace"] as const).flatMap((change) =>
	(["native", "foreign", "poisoned", "poisoned-native"] as const).map((fault) => ({ change, fault })),
);

describe("binding create recovery completeness", () => {
	it.each(
		(["absent", "reserved"] as const).flatMap((stage) => [
			{ stage, fault: "poisoned-native", makeFailure: poisonedNativeFailure },
			{ stage, fault: "revoked", makeFailure: revokedFailure },
		]),
	)("preserves $fault close failure after a deferred gate with $stage reservation", async ({ stage, makeFailure }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await deferredCloseFailure(root, stage, makeFailure());
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each(conflictCases)(
		"preserves the $fault primary and its cause when first-fence recovery discovers conflicting $change",
		async ({ change, fault }) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const alternatives = {
					feedback: { ...input, request: { ...input.request, feedback: "consumer" } },
					workspace: { ...input, workspaceId: "other-workspace" },
				};
				await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(alternatives[change], scope));
				const { operation } = ownBindingCreate(input, root.identity.storageId);
				const path = root.operationPaths(operation).record;
				const text = await readFile(path, "utf8");
				const primary = await acquisitionFailure(root, fault);
				const injected = firstFenceLocks(root, "native", primary, root.operationPaths(operation).lock, path);
				const admitted = await StoreRoot.open(root.path, { locks: injected.locks });
				try {
					const error = aggregate(
						await failed(
							admitted.run((scope) => new BindingCreates(admitted, new CreateProtocol()).create(input, scope)),
						),
					);
					const errors: readonly unknown[] = error.errors;
					expect({
						causePreserved: preservesFailure(error.cause, primary),
						primaryPreserved: preservesFailure(errors[0], primary),
						nestedCausePreserved: preservesPrimaryCause(errors[0], primary),
						samePrimary: error.cause === errors[0],
						errors: errors.length,
						conflict: errors[1],
						text: await readFile(path, "utf8"),
						counts: injected.counts(),
					}).toStrictEqual({
						causePreserved: true,
						primaryPreserved: true,
						nestedCausePreserved: true,
						samePrimary: true,
						errors: 2,
						conflict: new BindingCreateConflictError("operation"),
						text,
						counts: { operations: 0, closed: 1 },
					});
				} finally {
					await admitted.close();
				}
			});
		},
	);

	it.each(["native", "foreign", "poisoned", "poisoned-native"] as const)(
		"preserves total %s failures after observing an uncommitted reservation",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const failure = await acquisitionFailure(root, fault);
				const input = createInput();
				const { operation } = ownBindingCreate(input, root.identity.storageId);
				const admitted = await StoreRoot.open(root.path, {
					locks: operationFaultLocks(root, root.operationPaths(operation).lock, failure),
				});
				try {
					const actual = await failed(
						admitted.run((scope) => new BindingCreates(admitted, new CreateProtocol()).create(input, scope)),
					);
					expect(preservesFailure(actual, failure)).toBe(true);
					const { state } = await createRecord(root, input);
					expect({ state, drafts: await readdir(root.paths.drafts) }).toStrictEqual({ state: "reserved", drafts: [] });
				} finally {
					await admitted.close();
				}
			});
		},
	);

	it.each(firstFaults)("inspects actual commit evidence on first-fence %s and returns terminally", async (fault) => {
		await withReferenceStore(async (root) => {
			const failure = await acquisitionFailure(root, fault);
			const input = createInput();
			const original = await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(input, scope));
			await writeFile(join(original.binding.draft.directory, "index.html"), "dirty committed replay");
			const { operation } = ownBindingCreate(input, root.identity.storageId);
			const path = root.operationPaths(operation).record;
			const protectedRecord = await readFile(path, "utf8");
			const protectedDrafts = await draftTree(root.paths.drafts);
			const injected = firstFenceLocks(root, fault, failure, root.operationPaths(operation).lock, path);
			const admitted = await StoreRoot.open(root.path, { locks: injected.locks });
			try {
				await expect(
					admitted.run((scope) =>
						new BindingCreates(admitted, {
							validate: () => false,
							consume: () => {
								throw new Error("Stale replay must not consume");
							},
						}).create(input, scope),
					),
				).resolves.toStrictEqual(original);
				expect({
					counts: injected.counts(),
					text: await readFile(path, "utf8"),
					drafts: await draftTree(root.paths.drafts),
				}).toStrictEqual({ counts: { operations: 0, closed: 1 }, text: protectedRecord, drafts: protectedDrafts });
			} finally {
				await admitted.close();
			}
		});
	});

	it.each(terminalCases)(
		"drains $target after recovered success despite $phase and unavailable later evidence",
		async ({ target, phase }) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const { operation } = ownBindingCreate(input, root.identity.storageId);
				const recordPath = root.operationPaths(operation).record;
				const consumed: { readonly origin: CreateOrigin; readonly result: CommittedBinding }[] = [];
				let settled = false;
				const barrier = terminalLocks(root, recordPath, target, phase, consumed);
				const admitted = await StoreRoot.open(root.path, { locks: barrier.locks });
				const pending = admitted.run((scope) =>
					new BindingCreates(
						admitted,
						{
							validate: () => true,
							consume: (origin, result) => {
								consumed.push({ origin, result });
							},
						},
						{
							rename: (from, to) => {
								nodeAtomicMetadataIo.rename(from, to);
								throw new Error("Installed binding reported failure");
							},
						},
					).create(input, scope),
				);
				void pending
					.finally(() => {
						settled = true;
					})
					.catch(() => {});
				try {
					const path = await barrier.entered;
					const [entry] = consumed;
					expect({ settled, consumed }).toStrictEqual({
						settled: false,
						consumed: [{ origin: input.origin, result: entry?.result }],
					});
					await expect(root.locks.probe(path)).resolves.toBe("held");
					barrier.release();
					await expect(pending).resolves.toStrictEqual(entry?.result);
					expect(consumed).toStrictEqual([{ origin: input.origin, result: entry?.result }]);
				} finally {
					barrier.release();
					await Promise.allSettled([pending]);
					await admitted.close();
				}
			});
		},
	);

	it("does not repeat this invocation's failed recovery and keeps primary-first release failures", async () => {
		await withReferenceStore(async (root) => {
			const primary = new Error("Reservation rename reported failure");
			const releaseFailure = new Error("Native namespace release failure");
			const input = createInput();
			const { operation } = ownBindingCreate(input, root.identity.storageId);
			const path = root.operationPaths(operation).record;
			const admitted = await StoreRoot.open(root.path, { locks: failedRecoveryLocks(root, path, releaseFailure) });
			try {
				const error = aggregate(
					await failed(
						admitted.run((scope) =>
							new BindingCreates(admitted, new CreateProtocol(), {
								recordIo: {
									...nodeAtomicFileIo,
									rename: async (from, to) => {
										await nodeAtomicFileIo.rename(from, to);
										await writeFile(to, "{}");
										throw primary;
									},
								},
							}).create(input, scope),
						),
					),
				);
				const recovery = aggregate(error.cause);
				const errors: readonly unknown[] = error.errors;
				expect({
					cause: error.cause,
					errors,
					recoveryName: recovery.name,
					recoveryCause: recovery.cause,
				}).toStrictEqual({
					cause: recovery,
					errors: [recovery, releaseFailure],
					recoveryName: "BindingCreateRecoveryError",
					recoveryCause: new AtomicFileError("io", path, { cause: primary }),
				});
			} finally {
				await admitted.close();
			}
		});
	});
});
