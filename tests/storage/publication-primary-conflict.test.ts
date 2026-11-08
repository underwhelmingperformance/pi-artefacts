import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import {
	decodePublicationRecord,
	ownPublication,
	publicationRecordId,
	PublicationConflictError,
	PublicationFailedError,
} from "../../src/domain/publication.ts";
import type { CommittedPublication, PublicationInput, PublicationRecord } from "../../src/domain/publication.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const originScope = { sessionId: "session", consumerId: "consumer" };

function conflictCloseLocks(
	root: StoreRoot,
	target: string,
	secondary: Readonly<Error>,
	pause?: { readonly beforeAcquire: string; readonly afterRelease: string; readonly wait: () => Promise<void> },
) {
	const failures: { readonly path: string; readonly error: Error }[] = [];
	let staged = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (staged && path === pause?.beforeAcquire) {
				await pause.wait();
			}
			const lock = await root.locks.acquire(path, options);
			let headConflict = false;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						try {
							return await use(scope);
						} catch (error) {
							const failure = errorCause(error);
							failures.push({ path, error: failure });
							headConflict = path === target && failure instanceof PublicationConflictError && failure.kind === "head";
							throw failure;
						}
					}, signal),
				close: async () => {
					await lock.close();
					if (path === pause?.afterRelease) {
						staged = true;
					}
					if (headConflict) {
						throw errorCause(secondary);
					}
				},
			};
		},
	};
	return { locks, failures };
}

function conflictLockPath(root: StoreRoot, kind: string): string {
	const gate = new PublicationProtocol();
	return kind === "binding"
		? join(root.paths.locks, `binding-${gate.binding.id}.lock`)
		: root.artefactPaths(gate.binding.artefactId).lock;
}

function capturingCheckpoint(notify: () => void): AtomicFileIo {
	let writes = 0;
	return {
		...nodeAtomicFileIo,
		rename: async (source, destination) => {
			await nodeAtomicFileIo.rename(source, destination);
			writes += 1;
			if (writes === 2) {
				notify();
			}
		},
	};
}

async function readRecord(root: StoreRoot, input: PublicationInput): Promise<PublicationRecord> {
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(input.operation).record, "utf8"));
	return decodePublicationRecord(raw, input.operation, root.modelLimits);
}

function failedRace(
	outcomes: readonly Readonly<PromiseSettledResult<CommittedPublication>>[],
	inputs: readonly ReturnType<typeof publicationInput>[],
	reservations: readonly PublicationRecord[],
) {
	const index = outcomes.findIndex((outcome) => outcome.status === "rejected");
	const result = outcomes[index];
	const input = inputs[index];
	const original = reservations[index];
	if (!original || !input || result?.status !== "rejected" || !(result.reason instanceof AggregateError)) {
		throw new Error("Expected a combined conflict and close failure");
	}
	return { input, failure: result.reason, original };
}

async function aggregateError(pending: Promise<unknown>): Promise<AggregateError> {
	try {
		await pending;
	} catch (error) {
		if (error instanceof AggregateError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected a combined conflict and close failure");
}

function requirePrimary(
	failures: readonly { readonly path: string; readonly error: Readonly<Error> }[],
	target: string,
): PublicationConflictError {
	const primary = failures.find(
		(failure) => failure.path === target && failure.error instanceof PublicationConflictError,
	)?.error;
	if (!(primary instanceof PublicationConflictError) || primary.kind !== "head") {
		throw new Error("Expected the actual primary head conflict");
	}
	return primary;
}

async function assertFailedReplay(
	root: StoreRoot,
	input: ReturnType<typeof publicationInput>,
	original: PublicationRecord,
): Promise<void> {
	const gate = new PublicationProtocol();
	gate.active = false;
	const publisher = new Publications(root, gate);
	const expected = {
		kind: "publish",
		operationId: input.operationId,
		origin: original.origin,
		requestDigest: original.requestDigest,
		recordId: publicationRecordId(original.operation),
		status: "failed",
		error: {
			code: "conflict" as const,
			retryable: false as const,
			operationId: input.operationId,
			message: "Publication base version does not match the artefact head",
		},
	};
	const operation = await root.run((scope) => publisher.operation(originScope, input.operationId, scope));
	const operations = await root.run((scope) => publisher.operations(originScope, { status: "failed" }, scope));
	const reconciled = await root.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
	const replay = await root
		.run((scope) => publisher.publish(input, scope))
		.then(
			(value) => value,
			(error: unknown) => error,
		);
	const record = await readRecord(root, ownPublication(input, root.identity.storageId, root.modelLimits));
	expect({ operation, operations, reconciled, replay, record }).toStrictEqual({
		operation: expected,
		operations: { items: [expected] },
		reconciled: expected,
		replay: new PublicationFailedError(expected.error),
		record: { ...original, state: "failed", failure: expected.error },
	});
}

async function allocationHandoff(root: StoreRoot): Promise<void> {
	const initial = publicationInput();
	const input = { ...initial, request: { ...initial.request, base_version: 2 } };
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const target = root.operationPaths(owned.operation).lock;
	const held = await root.locks.acquire(target);
	const entered = Promise.withResolvers<void>();
	let actualFailure: unknown = undefined;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === target) {
				entered.resolve();
			}
			const lock = await root.locks.acquire(path, options);
			return {
				...lock,
				run: (use, signal) =>
					lock.run(async (scope) => {
						try {
							return await use(scope);
						} catch (error) {
							if (path === target) {
								actualFailure = error;
							}
							throw error;
						}
					}, signal),
				close: () => lock.close(),
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const gate = new PublicationProtocol();
	const pending = admitted.run((scope) => new Publications(admitted, gate).publish(input, scope));
	const observed = Promise.allSettled([pending]);
	try {
		await entered.promise;
		const original = await readRecord(root, owned);
		const otherId = parseIdentifier("binding", "binding_22222222-2222-4222-8222-222222222222");
		if (!otherId.ok) {
			throw new Error("Invalid second binding identifier");
		}
		const otherGate = new PublicationProtocol();
		otherGate.binding = {
			...otherGate.binding,
			id: otherId.value,
			feedback: { ...otherGate.binding.feedback, bindingId: otherId.value },
		};
		const otherInput = {
			...publicationInput(),
			origin: { ...initial.origin, bindingId: otherId.value },
			request: { ...initial.request, bindingId: otherId.value },
		};
		const winner = await root.run((scope) => new Publications(root, otherGate).publish(otherInput, scope));
		await held.close();
		const [outcome] = await observed;
		expect({
			candidate: original.result.version.ref.version,
			base: original.base_version,
			winner: winner.version.ref.version,
			outcome,
			consumed: gate.consumed,
		}).toStrictEqual({
			candidate: 1,
			base: 2,
			winner: 2,
			outcome: { status: "rejected", reason: new PublicationConflictError("head") },
			consumed: [],
		});
		if (outcome.status !== "rejected") {
			throw new Error("Expected actual head conflict");
		}
		expect(outcome.reason).toBe(actualFailure);
		await assertFailedReplay(admitted, input, original);
	} finally {
		await held.close();
		await observed;
		await admitted.close();
	}
}

describe("publication primary conflict classification", () => {
	it("settles a non-advancing candidate after another valid binding publishes the requested base during lock handoff", async () => {
		await withReferenceStore(async (root) => {
			await allocationHandoff(root);
			const gate = new PublicationProtocol();
			const { lock } = root.artefactPaths(gate.binding.artefactId);
			await expect(root.locks.probe(lock)).resolves.toBe("free");
		});
	});

	it.each(["binding", "artefact"])(
		"persists a competing head conflict after the real losing %s lock closes then throws",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const firstInput = publicationInput();
				const secondInput = { ...firstInput, operationId: newOperationId() };
				const secondary = new Error("Native close reported failure after release");
				const target = conflictLockPath(root, kind);
				const { locks, failures } = conflictCloseLocks(root, target, secondary);
				const admitted = await StoreRoot.open(root.path, { locks });
				const firstReady = Promise.withResolvers<void>();
				const secondReady = Promise.withResolvers<void>();
				const bundle = await root.locks.acquire(join(root.paths.locks, `library-${firstInput.bundle.digest}.lock`));
				const first = admitted.run((scope) =>
					new Publications(admitted, new PublicationProtocol(), {
						recordIo: capturingCheckpoint(firstReady.resolve),
					}).publish(firstInput, scope),
				);
				const second = admitted.run((scope) =>
					new Publications(admitted, new PublicationProtocol(), {
						recordIo: capturingCheckpoint(secondReady.resolve),
					}).publish(secondInput, scope),
				);
				void Promise.allSettled([first, second]);
				try {
					await Promise.all([firstReady.promise, secondReady.promise]);
					const inputs = [firstInput, secondInput];
					const reservations = await Promise.all(
						inputs.map((input) => readRecord(root, ownPublication(input, root.identity.storageId, root.modelLimits))),
					);
					await bundle.close();
					const { input, failure, original } = failedRace(
						await Promise.allSettled([first, second]),
						inputs,
						reservations,
					);
					const primary = requirePrimary(failures, target);
					const errors: readonly unknown[] = failure.errors;
					expect(errors).toStrictEqual([primary, secondary]);
					expect(failure.cause).toBe(primary);
					const operationPath = root.operationPaths(
						ownPublication(input, root.identity.storageId, root.modelLimits).operation,
					).lock;
					expect(failure).toBe(failures.find((entry) => entry.path === operationPath)?.error);
					expect(errors[1]).toBe(secondary);
					await assertFailedReplay(admitted, input, original);
				} finally {
					await bundle.close();
					await admitted.close();
				}
			});
		},
	);

	it("preserves a resumed final-CAS conflict and losing binding-close failure while storing its terminal outcome", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			await expect(
				root.run((scope) =>
					new Publications(root, new PublicationProtocol(), {
						rename: () => {
							throw new Error("Stopped before manifest commit");
						},
					}).publish(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const original = await readRecord(root, owned);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const secondary = new Error("Resumed binding close reported failure after release");
			const target = conflictLockPath(root, "binding");
			const { locks, failures } = conflictCloseLocks(root, target, secondary, {
				beforeAcquire: join(root.paths.locks, "operations.lock"),
				afterRelease: root.artefactPaths(original.binding.artefactId).lock,
				wait: async () => {
					entered.resolve();
					await release.promise;
				},
			});
			const admitted = await StoreRoot.open(root.path, { locks });
			const pending = admitted.run((scope) =>
				new Publications(admitted, new PublicationProtocol()).reconcile(originScope, input.operationId, scope),
			);
			void Promise.allSettled([pending]);
			try {
				await entered.promise;
				await root.run((scope) =>
					new Publications(root, new PublicationProtocol()).publish({ ...input, operationId: newOperationId() }, scope),
				);
				release.resolve();
				const failure = await aggregateError(pending);
				const primary = requirePrimary(failures, target);
				const errors: readonly unknown[] = failure.errors;
				expect({ cause: failure.cause, errors }).toStrictEqual({ cause: primary, errors: [primary, secondary] });
				expect(failure.cause).toBe(primary);
				expect(failure).toBe(failures.find((entry) => entry.path === root.operationPaths(owned.operation).lock)?.error);
				expect(errors[1]).toBe(secondary);
				await assertFailedReplay(admitted, input, original);
			} finally {
				release.resolve();
				await admitted.close();
			}
		});
	});
});
