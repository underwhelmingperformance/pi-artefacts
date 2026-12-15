import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { draftIdentifier } from "../../src/domain/draft.ts";
import {
	decodePublicationRecord,
	ownPublication,
	publicationRecordId,
	PublicationConflictError,
	PublicationFailedError,
} from "../../src/domain/publication.ts";
import type { PublicationInput, PublicationRecord } from "../../src/domain/publication.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
import { publicationEnvelopeInstalled, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const originScope = { sessionId: "session", consumerId: "consumer" };

function conflictCloseLocks(
	root: StoreRoot,
	target: string,
	secondary: Readonly<Error>,
	pause?: {
		readonly beforeAcquire: string;
		readonly wait: () => Promise<void>;
		readonly ready: () => Promise<boolean>;
	},
) {
	const failures: { readonly path: string; readonly error: Error }[] = [];

	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (pause && path === pause.beforeAcquire && (await pause.ready())) {
				await pause.wait();
			}
			const lock = await root.locks.acquire(path, options);
			if (path !== target) {
				return lock;
			}
			let headConflict = false;
			return {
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
					if (!pause || headConflict) {
						throw errorCause(secondary);
					}
				},
			};
		},
	};
	return { locks, failures };
}

function readRecord(root: StoreRoot, input: PublicationInput): PublicationRecord {
	return decodePublicationRecord(new CatalogueReceipt(root, input.operation).read(), input.operation, root.modelLimits);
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
	const record = readRecord(root, ownPublication(input, root.identity.storageId, root.modelLimits));
	expect({ operation, operations, reconciled, replay, record }).toStrictEqual({
		operation: expected,
		operations: { items: [expected] },
		reconciled: expected,
		replay: new PublicationFailedError(expected.error),
		record: { ...original, state: "failed", failure: expected.error },
	});
}

async function interruptCommit(root: StoreRoot, input: ReturnType<typeof publicationInput>) {
	const stopped = new Error("Stopped before publication commit");
	const restore = observePublications(root, {
		beforeCommit: () => {
			throw stopped;
		},
	});
	try {
		await expect(
			root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope)),
		).rejects.toBe(stopped);
	} finally {
		restore();
	}
}

async function losingPublication(root: StoreRoot, kind: "namespace" | "operation", resume: boolean) {
	const input = publicationInput();
	if (resume) {
		await interruptCommit(root, input);
	}
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const gate = new PublicationProtocol();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const secondary = new Error("Native close reported failure after release");
	const namespace = join(root.paths.locks, "operations.lock");
	const target = kind === "namespace" ? namespace : root.operationPaths(owned.operation).lock;
	const { locks, failures } = conflictCloseLocks(root, target, secondary, {
		beforeAcquire: namespace,
		ready: () => publicationEnvelopeInstalled(root, { artefactId: gate.binding.artefactId, version: 1 }),
		wait: async () => {
			entered.resolve();
			await release.promise;
		},
	});
	const admitted = await StoreRoot.open(root.path, { locks });
	const publisher = new Publications(admitted, gate);
	const pending = admitted.run<unknown>((scope) =>
		resume ? publisher.reconcile(originScope, input.operationId, scope) : publisher.publish(input, scope),
	);
	const observed = Promise.allSettled([pending]);
	try {
		await Promise.race([entered.promise, pending]);
		const original = readRecord(root, owned);
		const winner = await root.run((scope) =>
			new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope),
		);
		release.resolve();
		const failure = await aggregateError(pending);
		const primary = requirePrimary(failures, target);
		const errors: readonly unknown[] = failure.errors;
		expect({ cause: failure.cause, errors, winner: winner.version.ref.version, consumed: gate.consumed }).toStrictEqual(
			{ cause: primary, errors: [primary, secondary], winner: 2, consumed: [] },
		);
		expect(failure.cause).toBe(primary);
		expect(errors[1]).toBe(secondary);
		await assertFailedReplay(admitted, input, original);
		return original.result.version.ref;
	} finally {
		release.resolve();
		await observed;
		await admitted.close();
	}
}

describe("publication primary conflict classification", () => {
	it("reports an operation lock release failure after reconciliation leaves a publication pending", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			await interruptCommit(root, input);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const release = new Error("Operation lock failed to close");
			const { locks } = conflictCloseLocks(root, root.operationPaths(owned.operation).lock, release);
			const admitted = await StoreRoot.open(root.path, { locks });
			const gate = new PublicationProtocol();
			gate.active = false;
			try {
				const pending = admitted.run((scope) =>
					new Publications(admitted, gate).reconcile(originScope, input.operationId, scope),
				);
				await expect(pending).rejects.toBe(release);
				expect(readRecord(root, owned).state).toBe("capturing");
			} finally {
				await admitted.close();
			}
		});
	});

	it("preserves the head conflict when recording the failed reservation also fails", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			await interruptCommit(root, input);
			const publisher = new Publications(root, new PublicationProtocol());
			await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope));
			const persistence = new Error("Cannot save conflict");
			observePublications(root, {
				beforeFail: () => {
					throw persistence;
				},
			});
			const failure = await aggregateError(root.run((scope) => publisher.publish(input, scope)));
			const conflict = new PublicationConflictError("head");
			expect({ cause: failure.cause, errors: failure.errors }).toStrictEqual({
				cause: conflict,
				errors: [conflict, persistence],
			});
			expect(failure.errors[1]).toBe(persistence);
		});
	});

	it("records a head conflict even if another binding later publishes the requested base", async () => {
		await withReferenceStore(async (root) => {
			const initial = publicationInput();
			const input = { ...initial, request: { ...initial.request, base_version: 2 } };
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const gate = new PublicationProtocol();
			await expect(root.run((scope) => new Publications(root, gate).publish(input, scope))).rejects.toStrictEqual(
				new PublicationConflictError("head"),
			);
			const original = readRecord(root, owned);
			const bindingId = draftIdentifier("binding", "binding_22222222-2222-4222-8222-222222222222");
			const generation = draftIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222");
			const otherGate = new PublicationProtocol();
			otherGate.binding = {
				...otherGate.binding,
				id: bindingId,
				generation,
				feedback: { ...otherGate.binding.feedback, bindingId },
			};
			const otherInput = {
				...publicationInput(),
				origin: { ...initial.origin, bindingId, bindingGeneration: generation },
				request: { ...initial.request, bindingId, expectedBindingGeneration: generation },
			};
			const winner = await root.run((scope) => new Publications(root, otherGate).publish(otherInput, scope));
			expect({
				candidate: original.result.version.ref.version,
				base: original.base_version,
				winner: winner.version.ref.version,
				consumed: gate.consumed,
			}).toStrictEqual({ candidate: 1, base: 2, winner: 2, consumed: [] });
			await assertFailedReplay(root, input, original);
		});
	});

	it.each([
		["operation", false],
		["namespace", false],
		["namespace", true],
	] as const)("preserves the head conflict and %s lock close failure when resuming is %s", async (kind, resume) => {
		await withReferenceStore(async (root) => {
			const ref = await losingPublication(root, kind, resume);
			expect(ref).toStrictEqual({ artefactId: new PublicationProtocol().binding.artefactId, version: 1 });
		});
	});
});
