/// <reference lib="esnext.error" />

import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { BindingCreateConflictError, ownBindingCreate } from "../../src/domain/binding-create.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { PublicationConnection } from "../../src/storage/publication-connection.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import {
	createEvidence,
	corruptCreateRecord,
	createInput,
	createRecord,
	CreateProtocol,
	draftTree,
} from "./binding-create-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

type AdmissionFailure = "conflict" | "record";
type Evidence = "feedback" | "workspace" | "corrupt";

async function failure(pending: Promise<unknown>): Promise<Error> {
	try {
		await pending;
	} catch (error) {
		if (!Error.isError(error)) {
			throw new TypeError("Expected an Error", { cause: error });
		}
		return error;
	}
	throw new Error("Expected failure");
}

function aggregate(error: Readonly<Error>): AggregateError {
	if (!(error instanceof AggregateError)) {
		throw errorCause(error);
	}
	return error;
}

async function previousAdmissionFailure(root: StoreRoot, kind: AdmissionFailure): Promise<Error> {
	const input = createInput();
	const creates = new BindingCreates(root, new CreateProtocol());
	await root.run((scope) => creates.create(input, scope));
	if (kind === "record") {
		const { operation } = ownBindingCreate(input, root.identity.storageId);
		corruptCreateRecord(root, operation);
	}
	const requests = { record: input, conflict: { ...input, workspaceId: "other-workspace" } };
	const errors = { record: StorageRecordError, conflict: BindingCreateConflictError };
	const error = await failure(root.run((scope) => creates.create(requests[kind], scope)));
	expect(error).toBeInstanceOf(errors[kind]);
	return error;
}

async function installEvidence(root: StoreRoot, input: ReturnType<typeof createInput>, evidence: Evidence) {
	const alternatives = {
		feedback: { ...input, request: { ...input.request, feedback: "consumer" } },
		workspace: { ...input, workspaceId: "other-workspace" },
		corrupt: input,
	};
	await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(alternatives[evidence], scope));
	const record = await createRecord(root, input);
	if (evidence === "corrupt") {
		corruptCreateRecord(root, record.operation);
	}
}

function failFirstOpen(): typeof PublicationConnection.open {
	let opening = true;
	return (...args) => {
		if (opening) {
			opening = false;
			return Promise.reject(new Error("First database open failed"));
		}
		return PublicationConnection.open(...args);
	};
}

function acquisitionFault(root: StoreRoot, primary: Readonly<Error>): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path === join(root.paths.locks, "operations.lock")) {
				await lock.close();
				throw errorCause(primary);
			}
			return lock;
		},
	};
}

function syncReleaseLocks(root: StoreRoot, releaseFailure: Readonly<Error>) {
	let closed = false;
	let closeCalls = 0;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== join(root.paths.locks, "operations.lock")) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: async (use, signal) => {
					const [result] = await Promise.allSettled([lock.run(use, signal)]);
					await lock.close();
					closed = true;
					if (result.status === "rejected") {
						throw errorCause(result.reason);
					}
					return result.value;
				},
				close: () => {
					closeCalls += 1;
					throw errorCause(releaseFailure);
				},
			};
		},
	};
	return { locks, state: () => ({ closed, closeCalls }) };
}

async function guardFaultLocks(
	root: StoreRoot,
	phase: "prior-identity" | "new-guard",
	releaseFailure: Readonly<Error>,
) {
	const path = join(root.paths.locks, "operations.lock");
	if (phase === "prior-identity") {
		const previous = await root.locks.acquire(path);
		await previous.close();
	}
	let closed = false;
	let closeCalls = 0;
	let runCalls = 0;
	const locks: KernelLockProvider = {
		probe: (file) => root.locks.probe(file),
		acquire: async (file, options) => {
			const lock = await root.locks.acquire(file, options);
			if (file !== path) {
				return lock;
			}
			await lock.close();
			closed = true;
			await rename(path, `${path}.preserved`);
			await (phase === "prior-identity"
				? writeFile(path, "", { flag: "wx", mode: 0o600 })
				: mkdir(path, { mode: 0o700 }));
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) => {
					runCalls += 1;
					return lock.run(use, signal);
				},
				close: () => {
					closeCalls += 1;
					throw errorCause(releaseFailure);
				},
			};
		},
	};
	return { locks, state: () => ({ closed, closeCalls, runCalls }), preserved: `${path}.preserved` };
}

const failures = ["conflict", "record"] as const;
const evidence = ["feedback", "workspace", "corrupt"] as const;
const cases = failures.flatMap((kind) => evidence.map((current) => ({ kind, current })));

function expectedRecovery(current: Evidence): unknown {
	const corrupt: unknown = expect.any(StorageRecordError);
	return current === "corrupt" ? corrupt : new BindingCreateConflictError("operation");
}

describe("binding create admission provenance and synchronous release", () => {
	it.each(cases)("retains an older $kind error and current $current evidence", async ({ kind, current }) => {
		await withReferenceStore(async (root) => {
			const primary = await previousAdmissionFailure(root, kind);
			const primaryCause: unknown = primary.cause;
			const input = createInput();
			await installEvidence(root, input, current);
			const { operation } = ownBindingCreate(input, root.identity.storageId);
			const recordText = createEvidence(root, operation);
			const drafts = await draftTree(root.paths.drafts);
			const admitted = await StoreRoot.open(root.path, { locks: acquisitionFault(root, primary) });
			try {
				const error = aggregate(
					await failure(
						admitted.run((scope) => new BindingCreates(admitted, new CreateProtocol()).create(input, scope)),
					),
				);
				const errors: readonly unknown[] = error.errors;
				expect({
					cause: error.cause,
					errors,
					primaryCause: primary.cause,
					record: createEvidence(root, operation),
					drafts: await draftTree(root.paths.drafts),
				}).toStrictEqual({
					cause: primary,
					errors: [primary, expectedRecovery(current)],
					primaryCause,
					record: recordText,
					drafts,
				});
			} finally {
				await admitted.close();
			}
		});
	});

	it("returns a committed receipt when the first database open fails", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const result = await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(input, scope));
			const admitted = await StoreRoot.open(root.path, { openPublications: failFirstOpen() });
			try {
				const gate = new CreateProtocol();
				const replay = await admitted.run((scope) => new BindingCreates(admitted, gate).create(input, scope));
				expect({ replay, consumed: gate.consumed }).toStrictEqual({
					replay: result,
					consumed: [{ origin: input.origin, result }],
				});
			} finally {
				await admitted.close();
			}
		});
	});

	it.each(failures)("still inspects committed replay after an older %s acquisition error", async (kind) => {
		await withReferenceStore(async (root) => {
			const primary = await previousAdmissionFailure(root, kind);
			const input = createInput();
			const result = await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(input, scope));
			const admitted = await StoreRoot.open(root.path, { locks: acquisitionFault(root, primary) });
			try {
				await expect(
					admitted.run((scope) =>
						new BindingCreates(admitted, { validate: () => false, consume: () => {} }).create(input, scope),
					),
				).resolves.toStrictEqual(result);
			} finally {
				await admitted.close();
			}
		});
	});

	it("keeps work primary first when native close throws synchronously after releasing", async () => {
		await withReferenceStore(async (root) => {
			const primary = new InputValidationError("Current origin validation failed");
			const secondary = new Error("Synchronous close failure");
			const injected = syncReleaseLocks(root, secondary);
			const admitted = await StoreRoot.open(root.path, { locks: injected.locks });
			try {
				const error = aggregate(
					await failure(
						admitted.run((scope) =>
							new BindingCreates(admitted, {
								validate: () => {
									throw primary;
								},
								consume: () => {},
							}).create(createInput(), scope),
						),
					),
				);
				const errors: readonly unknown[] = error.errors;
				expect({
					cause: error.cause,
					errors,
					state: injected.state(),
					lock: await root.locks.probe(join(root.paths.locks, "operations.lock")),
				}).toStrictEqual({
					cause: primary,
					errors: [primary, secondary],
					state: { closed: true, closeCalls: 1 },
					lock: "free",
				});
			} finally {
				await admitted.close();
			}
		});
	});

	it.each(["prior-identity", "new-guard"] as const)(
		"preserves %s failure before synchronous close failure without running work",
		async (phase) => {
			await withReferenceStore(async (root) => {
				const secondary = new Error("Synchronous precheck cleanup failure");
				const injected = await guardFaultLocks(root, phase, secondary);
				const admitted = await StoreRoot.open(root.path, { locks: injected.locks });
				try {
					const error = aggregate(
						await failure(
							admitted.run((scope) => new BindingCreates(admitted, new CreateProtocol()).create(createInput(), scope)),
						),
					);
					const primary: unknown = error.cause;
					const errors: readonly unknown[] = error.errors;
					expect(primary).toBeInstanceOf(UnsafeStoreEntryError);
					expect({
						cause: error.cause,
						errors,
						state: injected.state(),
						lock: await root.locks.probe(injected.preserved),
					}).toStrictEqual({
						cause: primary,
						errors: [primary, secondary],
						state: { closed: true, closeCalls: 1, runCalls: 0 },
						lock: "free",
					});
				} finally {
					await admitted.close();
				}
			});
		},
	);
});
