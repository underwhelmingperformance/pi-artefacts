import assert from "node:assert/strict";
import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import {
	decodePublicationRecord,
	ownPublication,
	publicationRecordId,
	PublicationConflictError,
	PublicationFailedError,
} from "../../src/domain/publication.ts";
import type {
	CommittedPublication,
	PublicationInput,
	PublicationOperation,
	PublicationRecord,
} from "../../src/domain/publication.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import { CaptureCleanup, CaptureCleanupConflictError } from "../../src/storage/capture-cleanup.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { CaptureEvidenceError, SealedCaptures } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const originScope = { sessionId: "session", consumerId: "consumer" };

async function expectProtectedCapture(root: StoreRoot, { operation: target }: PublicationInput) {
	const cleanup = new CaptureCleanup(root);
	await expect(cleanup.candidates(originScope, 1)).resolves.toStrictEqual({ items: [] });
	await expect(cleanup.plan({ target, operation: { ...target, operationId: newOperationId() } })).rejects.toStrictEqual(
		new CaptureCleanupConflictError("ineligible"),
	);
}

async function cleanConflictingCapture(
	root: StoreRoot,
	reservations: readonly PublicationRecord[],
	{ operation: target }: PublicationRecord,
) {
	const cleanup = new CaptureCleanup(root);
	const items = reservations
		.toSorted((left, right) => operationKeyDigest(left.operation).localeCompare(operationKeyDigest(right.operation)))
		.map(({ operation, result: { version } }) => ({
			publicationOperationId: operation.operationId,
			artefactId: version.ref.artefactId,
			version: version.ref.version,
			title: version.title,
			bytes: version.files[0]?.bytes,
			pending: false,
			status: operation.operationId === target.operationId ? "failed" : "committed",
		}));
	await expect(cleanup.candidates(originScope, 2)).resolves.toStrictEqual({ items });
	const plan = await cleanup.plan({ target, operation: { ...target, operationId: newOperationId() } });
	await expect(cleanup.apply(plan, (proposal) => proposal.digest)).resolves.toStrictEqual({
		receipt: { ...plan, deletion: "complete" },
	});
	await expect(readdir(root.operationPaths(target).capture)).resolves.toStrictEqual(["sealed.json"]);
	await expect(cleanup.candidates(originScope, 2)).resolves.toStrictEqual({
		items: items.filter((item) => item.status === "committed"),
	});
}

function failedInspection(
	record: PublicationRecord,
	code: "conflict" | "source_changed",
): Extract<PublicationOperation, { status: "failed" }> {
	return {
		kind: "publish",
		operationId: record.operation.operationId,
		origin: record.origin,
		requestDigest: record.requestDigest,
		recordId: publicationRecordId(record.operation),
		status: "failed",
		error: {
			code,
			retryable: false,
			operationId: record.operation.operationId,
			message:
				code === "conflict"
					? "Publication base version does not match the artefact head"
					: "Publication capture is missing or does not match its sealed inventory",
		},
	};
}

async function readRecord(root: StoreRoot, input: PublicationInput): Promise<PublicationRecord> {
	const record = await root.run((scope) => root.publications(scope).read(input.operation));
	if (record?.kind !== "publish" || record.state === "draft-reserved" || record.state === "draft-failed") {
		throw new Error("Expected a complete file publication");
	}
	return record;
}

async function interrupt(
	root: StoreRoot,
	phase: "afterReserve" | "beforeCapture" | "afterCapture" | "beforeCommit",
	attempt: () => Promise<unknown>,
) {
	const failure = new Error("Checkpoint interrupted");
	const restore = observePublications(root, {
		[phase]: () => {
			throw failure;
		},
	});
	try {
		await expect(attempt()).rejects.toBe(failure);
	} finally {
		restore();
	}
}

async function damageCapture(root: StoreRoot, input: PublicationInput, kind: string): Promise<void> {
	const path = root.operationPaths(input.operation).capture;
	if (kind === "missing") {
		await rm(path, { recursive: true });
		return;
	}
	if (kind === "unsealed") {
		await rm(join(path, "sealed.json"));
		return;
	}
	if (kind === "corrupt") {
		await writeFile(join(path, "files", "index.html"), "corrupt", { mode: 0o600 });
		return;
	}
	await rm(path, { recursive: true });
	await root.run((scope) =>
		new SealedCaptures(root).create(
			input.operation,
			[{ path: "index.html", content: { kind: "utf8", text: "different" } }],
			scope,
		),
	);
}

function waitForCapture(root: StoreRoot, ids: readonly string[]) {
	const waiting = new Set(ids);
	const captured = Promise.withResolvers<void>();
	observePublications(root, {
		afterCapture: ({ operation }) => {
			waiting.delete(operation.operationId);
			if (waiting.size === 0) {
				captured.resolve();
			}
		},
	});
	return captured.promise;
}

function raceResult(
	outcomes: readonly Readonly<PromiseSettledResult<CommittedPublication>>[],
	inputs: readonly ReturnType<typeof publicationInput>[],
) {
	const loser = outcomes.findIndex((outcome) => outcome.status === "rejected");
	const failedInput = inputs[loser];
	const winner = outcomes.find((outcome) => outcome.status === "fulfilled");
	if (!failedInput || winner?.status !== "fulfilled") {
		throw new Error("Expected one winner and one loser");
	}
	return { loser, failedInput, winner: winner.value };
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
	throw new Error("Expected aggregate failure");
}

function pauseFirstOperationLock(
	root: StoreRoot,
	target: string,
	enter: () => void,
	release: Promise<void>,
): KernelLockProvider {
	let paused = false;
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === target && !paused) {
				paused = true;
				enter();
				await release;
			}
			return root.locks.acquire(path, options);
		},
	};
}

async function interruptedAdmission(root: StoreRoot, kind: string) {
	const input = publicationInput();
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const admitted = await StoreRoot.open(root.path, {
		locks: pauseFirstOperationLock(root, join(root.paths.locks, "operations.lock"), entered.resolve, release.promise),
	});
	const publisher = new Publications(admitted, new PublicationProtocol());
	const first = admitted.run((scope) => publisher.publish(input, scope));
	const observed = Promise.allSettled([first]);
	try {
		await Promise.race([entered.promise, first]);
		const before = await root.run((scope) => root.publications(scope).read(owned.operation));
		const second = kind === "identical" ? input : publicationInput();
		const result = await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(second, scope));
		release.resolve();
		const outcomes = await observed;
		const record = await readRecord(root, owned);
		const expected =
			kind === "identical"
				? { status: "fulfilled", value: result }
				: { status: "rejected", reason: new PublicationConflictError("head") };
		return {
			actual: {
				before,
				outcomes,
				state: record.state,
				winner: result.version.ref.version,
				allocation: record.result.version.ref.version,
			},
			expected: {
				before: undefined,
				outcomes: [expected],
				state: kind === "identical" ? "committed" : "failed",
				winner: 1,
				allocation: kind === "identical" ? 1 : 2,
			},
		};
	} finally {
		release.resolve();
		await observed;
		await admitted.close();
	}
}

function firstCommittedRecord(input: PublicationInput, result: CommittedPublication): PublicationRecord {
	const { selectedVersion: _selected, ...binding } = result.successorBinding;
	return {
		schemaVersion: 1,
		kind: "publish",
		operation: input.operation,
		requestDigest: input.requestDigest,
		origin: input.origin,
		binding: { ...binding, generation: input.request.expectedBindingGeneration },
		...(input.initialArtefact ? { initialArtefact: input.initialArtefact } : {}),
		state: "committed",
		result,
	};
}

function pendingInspection(record: PublicationRecord) {
	return {
		kind: "publish",
		operationId: record.operation.operationId,
		origin: record.origin,
		requestDigest: record.requestDigest,
		recordId: publicationRecordId(record.operation),
		status: "pending",
		phase: "capturing",
	};
}

describe("durable terminal publication results", () => {
	it.each(["identical", "different"])(
		"serialises %s operation IDs when another writer commits before lock acquisition",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await interruptedAdmission(root, kind);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each(["afterReserve", "beforeCapture"] as const)(
		"retries the original complete bytes after an interrupted %s checkpoint",
		async (phase) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const publisher = new Publications(root, gate);
				await interrupt(root, phase, () => root.run((scope) => publisher.publish(input, scope)));
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				const reservation = await readRecord(root, owned);
				const result = await root.run((scope) => publisher.publish(input, scope));
				await expect(
					root.run((scope) => publisher.operations(originScope, { status: "failed" }, scope)),
				).resolves.toStrictEqual({ items: [] });
				const expected = firstCommittedRecord(owned, result);
				expect(reservation).toStrictEqual({ ...expected, state: "reserved" });
				await expect(readRecord(root, owned)).resolves.toStrictEqual(expected);
			});
		},
	);

	it("paginates published versions without limiting the artefact to a single page", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate);
			const first = await root.run((scope) => publisher.publish(input, scope));
			const second = await root.run((scope) => publisher.publish(nextPublication(input, first), scope));
			const page = { artefactId: gate.binding.artefactId, limit: 1 };
			const initial = await root.run((scope) => root.publications(scope).versions(page));
			const { nextCursor } = initial;
			assert.ok(nextCursor !== undefined);
			expect(initial).toStrictEqual({ items: [first.version], nextCursor });
			await expect(
				root.run((scope) => root.publications(scope).versions({ ...page, cursor: nextCursor })),
			).resolves.toStrictEqual({ items: [second.version] });
		});
	});

	it("keeps temporary wrong-branch sealed work and source loss pending", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			await interrupt(root, "beforeCommit", () =>
				root.run((scope) => new Publications(root, gate).publish(input, scope)),
			);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const original = await readRecord(root, owned);
			await expectProtectedCapture(root, owned);
			gate.active = false;
			const publisher = new Publications(root, gate);
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(pendingInspection(original));
			await damageCapture(root, owned, "missing");
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(pendingInspection(original));
			await expect(root.run((scope) => publisher.publish(input, scope))).rejects.toStrictEqual(
				new PublicationConflictError("generation"),
			);
			await expect(readRecord(root, owned)).resolves.toStrictEqual(original);
		});
	});

	it.each([
		{ phase: "beforeFail", state: "capturing", inspect: pendingInspection },
		{
			phase: "afterFail",
			state: "failed",
			inspect: (record: PublicationRecord) => failedInspection(record, "source_changed"),
		},
	] as const)(
		"preserves the source error when failure persistence is interrupted at $phase",
		async ({ phase, state, inspect }) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const publisher = new Publications(root, gate);
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				await interrupt(root, "beforeCommit", () => root.run((scope) => publisher.publish(input, scope)));
				await damageCapture(root, owned, "missing");
				const failure = new Error("Failure outcome write interrupted");
				const restore = observePublications(root, {
					[phase]: () => {
						throw failure;
					},
				});
				const error = await aggregateError(root.run((scope) => publisher.publish(input, scope)));
				restore();
				const errors: readonly unknown[] = error.errors;
				expect(error.cause).toBeInstanceOf(CaptureEvidenceError);
				expect(errors).toStrictEqual([error.cause, failure]);
				const record = await readRecord(root, owned);
				expect(record.state).toBe(state);
				await expect(
					root.run((scope) => publisher.operation(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(inspect(record));
				await expect(
					root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(failedInspection(record, "source_changed"));
			});
		},
	);

	it("preserves a typed source failure and recovers a committed publication after a lost acknowledgement", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			await interrupt(root, "afterCapture", () =>
				root.run((scope) => new Publications(root, gate).publish(input, scope)),
			);
			await expect(root.run((scope) => new Publications(root, gate).publish(input, scope))).rejects.toBeInstanceOf(
				CaptureEvidenceError,
			);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const failed = await readRecord(root, owned);
			await expect(
				root.run((scope) => new Publications(root, gate).operation(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(failedInspection(failed, "source_changed"));
			const other = publicationInput();
			const publisher = new Publications(root, gate);
			observePublications(root, {
				afterCommit: () => {
					throw new PublicationConflictError("head");
				},
			});
			const result = await root.run((scope) => publisher.publish(other, scope));
			const otherOwned = ownPublication(other, root.identity.storageId, root.modelLimits);
			await expect(readRecord(root, otherOwned)).resolves.toStrictEqual(firstCommittedRecord(otherOwned, result));
		});
	});

	it("replays a concurrent head conflict after capture cleanup, a newer head and restart", async () => {
		await withReferenceStore(async (root) => {
			const firstInput = publicationInput();
			const secondInput = { ...firstInput, operationId: newOperationId() };
			const firstGate = new PublicationProtocol();
			const secondGate = new PublicationProtocol();
			const captured = waitForCapture(root, [firstInput.operationId, secondInput.operationId]);
			const bundleLock = await root.locks.acquire(join(root.paths.locks, `library-${firstInput.bundle.digest}.lock`));
			const first = root.run((scope) => new Publications(root, firstGate).publish(firstInput, scope));
			const second = root.run((scope) => new Publications(root, secondGate).publish(secondInput, scope));
			const observed = Promise.allSettled([first, second]);
			try {
				await Promise.race([captured, first, second]);
				await expect(new CaptureCleanup(root).candidates(originScope, 2)).resolves.toStrictEqual({ items: [] });
				const reservations = await Promise.all(
					[firstInput, secondInput].map((input) =>
						readRecord(root, ownPublication(input, root.identity.storageId, root.modelLimits)),
					),
				);
				await bundleLock.close();
				const outcomes = await observed;
				const { loser, failedInput, winner } = raceResult(outcomes, [firstInput, secondInput]);
				const owned = ownPublication(failedInput, root.identity.storageId, root.modelLimits);
				const record = await readRecord(root, owned);
				const expected = failedInspection(record, "conflict");
				expect(record).toStrictEqual({ ...reservations[loser], state: "failed", failure: expected.error });
				expect(outcomes[loser]).toStrictEqual({ status: "rejected", reason: new PublicationConflictError("head") });
				await cleanConflictingCapture(root, reservations, record);
				const gate = new PublicationProtocol();
				gate.binding = winner.successorBinding;
				await root.run((scope) => new Publications(root, gate).publish(nextPublication(firstInput, winner), scope));
				await root.close();
				const reopened = await StoreRoot.open(root.path);
				try {
					gate.active = false;
					const recovered = new Publications(reopened, gate);
					await expect(
						reopened.run((scope) => recovered.operation(originScope, failedInput.operationId, scope)),
					).resolves.toStrictEqual(expected);
					await expect(
						reopened.run((scope) => recovered.operations(originScope, { status: "failed" }, scope)),
					).resolves.toStrictEqual({ items: [expected] });
					await expect(reopened.run((scope) => recovered.publish(failedInput, scope))).rejects.toStrictEqual(
						new PublicationFailedError(expected.error),
					);
				} finally {
					await reopened.close();
				}
			} finally {
				await bundleLock.close();
				await observed;
			}
		});
	});

	it.each(["missing", "unsealed", "corrupt", "mismatch"])(
		"reconciles an interrupted %s capture into a durable source_changed result",
		async (damage) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const publisher = new Publications(root, gate);
				await interrupt(root, "beforeCommit", () => root.run((scope) => publisher.publish(input, scope)));
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				await damageCapture(root, owned, damage);
				const record = await readRecord(root, owned);
				const expected = failedInspection(record, "source_changed");
				const recovered = new Publications(root, gate);
				await expect(
					root.run((scope) => recovered.reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(expected);
				await expectProtectedCapture(root, owned);
				await expect(root.run((scope) => recovered.publish(input, scope))).rejects.toStrictEqual(
					new PublicationFailedError(expected.error),
				);
				const receipt = new CatalogueReceipt(root, owned.operation);
				const before = receipt.text();
				await expect(
					root.run((scope) =>
						recovered.publish({ ...input, request: { ...input.request, versionDescription: "changed" } }, scope),
					),
				).rejects.toStrictEqual(new PublicationConflictError("operation"));
				const after = receipt.text();
				const stored: unknown = JSON.parse(after);
				expect({
					text: after,
					record: decodePublicationRecord(stored, owned.operation, root.modelLimits),
				}).toStrictEqual({ text: before, record: { ...record, state: "failed", failure: expected.error } });
			});
		},
	);

	it("rejects stale publications without creating per-ID locks", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate);
			await root.run((scope) => publisher.operations(originScope, {}, scope));
			gate.active = false;
			const before = await readdir(root.paths.locks);
			const outcomes = await Promise.allSettled(
				Array.from({ length: 4 }, () =>
					root.run((scope) => publisher.publish({ ...input, operationId: newOperationId() }, scope)),
				),
			);
			expect(outcomes).toStrictEqual(
				Array.from({ length: 4 }, () => ({ status: "rejected", reason: new PublicationConflictError("generation") })),
			);
			const after = await readdir(root.paths.locks);
			expect(after.toSorted()).toStrictEqual(before.toSorted());
		});
	});
});
