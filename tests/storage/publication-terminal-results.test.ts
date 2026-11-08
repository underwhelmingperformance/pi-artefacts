import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import {
	decodePublicationRecord,
	ownPublication,
	publicationRecordId,
	PublicationConflictError,
	PublicationFailedError,
	PublicationLimitError,
} from "../../src/domain/publication.ts";
import type {
	CommittedPublication,
	PublicationInput,
	PublicationOperation,
	PublicationRecord,
} from "../../src/domain/publication.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { PublicationOperationLimitError } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { CaptureEvidenceError, SealedCaptures } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const originScope = { sessionId: "session", consumerId: "consumer" };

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
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(input.operation).record, "utf8"));
	return decodePublicationRecord(raw, input.operation, root.modelLimits);
}

function interruptRecord(at: number, afterRename: boolean, failure = new Error("Interrupted record")): AtomicFileIo {
	let writes = 0;
	return {
		...nodeAtomicFileIo,
		rename: async (source, destination) => {
			writes += 1;
			if (afterRename) {
				await nodeAtomicFileIo.rename(source, destination);
			}
			if (writes === at) {
				throw failure;
			}
			if (!afterRename) {
				await nodeAtomicFileIo.rename(source, destination);
			}
		},
	};
}

function captureCheckpoint(notify: () => void): AtomicFileIo {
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

function secondSlotInput(input: ReturnType<typeof publicationInput>, kind: string) {
	return kind === "identical" ? input : { ...input, operationId: newOperationId() };
}

function rejectedPublicationOutcome(kind: string) {
	return {
		status: "rejected",
		reason:
			kind === "stale" ? new PublicationConflictError("generation") : new PublicationOperationLimitError("entries", 3),
	};
}

function secondSlotOutcome(record: PublicationRecord, kind: string) {
	return kind === "identical"
		? { status: "fulfilled", value: record.result }
		: { status: "rejected", reason: new PublicationOperationLimitError("entries", 3) };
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

function terminalWriteInspection(record: PublicationRecord, afterRename: boolean) {
	return afterRename ? failedInspection(record, "conflict") : pendingInspection(record);
}

describe("durable terminal publication results", () => {
	it.each(["identical", "different"])(
		"reserves the last namespace slot before the native operation lock for %s IDs",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const admitted = await StoreRoot.open(root.path, {
					locks: pauseFirstOperationLock(
						root,
						root.operationPaths(owned.operation).lock,
						entered.resolve,
						release.promise,
					),
				});
				try {
					const publisher = new Publications(admitted, new PublicationProtocol(), {
						operationLimits: { entries: 3, recordBytes: 1_048_576 },
					});
					const first = admitted.run((scope) => publisher.publish(input, scope));
					void Promise.allSettled([first]);
					await entered.promise;
					const record = await readRecord(root, owned);
					const locks = await readdir(root.paths.locks);
					expect({ state: record.state, locks: locks.toSorted() }).toStrictEqual({
						state: "reserved",
						locks: [`artefact-${record.binding.artefactId}.lock`, "operations.lock"].toSorted(),
					});
					const second = secondSlotInput(input, kind);
					const outcome = await Promise.allSettled([admitted.run((scope) => publisher.publish(second, scope))]);
					expect(outcome).toStrictEqual([secondSlotOutcome(record, kind)]);
					release.resolve();
					await expect(first).resolves.toStrictEqual(record.result);
				} finally {
					release.resolve();
					await admitted.close();
				}
			});
		},
	);

	it.each([1, 2])(
		"keeps transient checkpoint write %s errors pending and retries original complete bytes",
		async (write) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				await expect(
					root.run((scope) =>
						new Publications(root, gate, { recordIo: interruptRecord(write, false) }).publish(input, scope),
					),
				).rejects.toBeInstanceOf(AtomicFileError);
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				const publisher = new Publications(root, gate);
				const result = await root.run((scope) => publisher.publish(input, scope));
				await expect(
					root.run((scope) => publisher.operations(originScope, { status: "failed" }, scope)),
				).resolves.toStrictEqual({ items: [] });
				await expect(readRecord(root, owned)).resolves.toStrictEqual(firstCommittedRecord(owned, result));
			});
		},
	);

	it("keeps configured version capacity pending and preserves its reservation when capacity changes", async () => {
		await withReferenceStore(async (root) => {
			const bounded = await StoreRoot.open(root.path, { modelLimits: { ...root.modelLimits, versions: 1 } });
			try {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const publisher = new Publications(bounded, gate);
				const first = await bounded.run((scope) => publisher.publish(input, scope));
				const next = nextPublication(input, first);
				await expect(bounded.run((scope) => publisher.publish(next, scope))).rejects.toStrictEqual(
					new PublicationLimitError(1),
				);
				const owned = ownPublication(next, root.identity.storageId, root.modelLimits);
				const reserved = await readRecord(root, owned);
				await expect(
					bounded.run((scope) => publisher.reconcile(originScope, next.operationId, scope)),
				).resolves.toStrictEqual(pendingInspection(reserved));
				await expect(root.run((scope) => new Publications(root, gate).publish(next, scope))).resolves.toStrictEqual(
					reserved.result,
				);
			} finally {
				await bounded.close();
			}
		});
	});

	it("keeps temporary wrong-branch sealed work and source loss pending", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			await expect(
				root.run((scope) =>
					new Publications(root, gate, {
						rename: () => {
							throw new Error("Transient I/O");
						},
					}).publish(input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const original = await readRecord(root, owned);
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

	it.each([false, true])(
		"preserves original errors when the terminal outcome write fails afterRename=%s",
		async (afterRename) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const first = await root.run((scope) => new Publications(root, gate).publish(input, scope));
				const next = nextPublication(input, first);
				const { base_version: _base, ...request } = next.request;
				const stale = { ...next, request };
				const failure = new Error("Failure outcome write interrupted");
				const publisher = new Publications(root, gate, { recordIo: interruptRecord(2, afterRename, failure) });
				const error = await aggregateError(root.run((scope) => publisher.publish(stale, scope)));
				const owned = ownPublication(stale, root.identity.storageId, root.modelLimits);
				const errors: readonly unknown[] = error.errors;
				const primary = new PublicationConflictError("head");
				expect({ cause: error.cause, errors }).toStrictEqual({
					cause: primary,
					errors: [primary, new AtomicFileError("io", root.operationPaths(owned.operation).record, { cause: failure })],
				});
				const record = await readRecord(root, owned);
				expect(record.state).toBe(["reserved", "failed"][Number(afterRename)]);
				const recovered = new Publications(root, gate);
				await expect(
					root.run((scope) => recovered.operation(originScope, stale.operationId, scope)),
				).resolves.toStrictEqual(terminalWriteInspection(record, afterRename));
				await expect(
					root.run((scope) => recovered.reconcile(originScope, stale.operationId, scope)),
				).resolves.toStrictEqual(failedInspection(record, "conflict"));
			});
		},
	);

	it("preserves the original typed source error and never fails a real manifest commit", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			await expect(
				root.run((scope) => new Publications(root, gate, { recordIo: interruptRecord(2, true) }).publish(input, scope)),
			).rejects.toBeInstanceOf(AtomicFileError);
			await expect(root.run((scope) => new Publications(root, gate).publish(input, scope))).rejects.toBeInstanceOf(
				CaptureEvidenceError,
			);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const failed = await readRecord(root, owned);
			await expect(
				root.run((scope) => new Publications(root, gate).operation(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(failedInspection(failed, "source_changed"));
			const other = publicationInput();
			const publisher = new Publications(root, gate, {
				rename: (source, destination) => {
					nodeAtomicMetadataIo.rename(source, destination);
					throw new PublicationConflictError("head");
				},
			});
			const result = await root.run((scope) => publisher.publish(other, scope));
			const otherOwned = ownPublication(other, root.identity.storageId, root.modelLimits);
			await expect(readRecord(root, otherOwned)).resolves.toStrictEqual(firstCommittedRecord(otherOwned, result));
		});
	});

	it("persists a final concurrent head conflict and replays its failure after a newer head and restart", async () => {
		await withReferenceStore(async (root) => {
			const firstInput = publicationInput();
			const secondInput = { ...firstInput, operationId: newOperationId() };
			const firstGate = new PublicationProtocol();
			const secondGate = new PublicationProtocol();
			const firstReady = Promise.withResolvers<void>();
			const secondReady = Promise.withResolvers<void>();
			const bundleLock = await root.locks.acquire(join(root.paths.locks, `library-${firstInput.bundle.digest}.lock`));
			const first = root.run((scope) =>
				new Publications(root, firstGate, { recordIo: captureCheckpoint(firstReady.resolve) }).publish(
					firstInput,
					scope,
				),
			);
			const second = root.run((scope) =>
				new Publications(root, secondGate, { recordIo: captureCheckpoint(secondReady.resolve) }).publish(
					secondInput,
					scope,
				),
			);
			void Promise.allSettled([first, second]);
			try {
				await Promise.all([firstReady.promise, secondReady.promise]);
				const reservations = await Promise.all(
					[firstInput, secondInput].map((input) =>
						readRecord(root, ownPublication(input, root.identity.storageId, root.modelLimits)),
					),
				);
				await bundleLock.close();
				const outcomes = await Promise.allSettled([first, second]);
				const { loser, failedInput, winner } = raceResult(outcomes, [firstInput, secondInput]);
				const owned = ownPublication(failedInput, root.identity.storageId, root.modelLimits);
				const record = await readRecord(root, owned);
				const expected = failedInspection(record, "conflict");
				expect(record).toStrictEqual({ ...reservations[loser], state: "failed", failure: expected.error });
				expect(outcomes[loser]).toStrictEqual({ status: "rejected", reason: new PublicationConflictError("head") });
				const gate = new PublicationProtocol();
				gate.binding = winner.successorBinding;
				await root.run((scope) => new Publications(root, gate).publish(nextPublication(firstInput, winner), scope));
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
			}
		});
	});

	it.each(["missing", "unsealed", "corrupt", "mismatch"])(
		"reconciles an interrupted %s capture into a durable source_changed result",
		async (damage) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const publisher = new Publications(root, gate, {
					rename: () => {
						throw new Error("Transient manifest attempt");
					},
				});
				await expect(root.run((scope) => publisher.publish(input, scope))).rejects.toBeInstanceOf(AtomicFileError);
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				await damageCapture(root, owned, damage);
				const record = await readRecord(root, owned);
				const expected = failedInspection(record, "source_changed");
				const recovered = new Publications(root, gate);
				await expect(
					root.run((scope) => recovered.reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(expected);
				await expect(root.run((scope) => recovered.publish(input, scope))).rejects.toStrictEqual(
					new PublicationFailedError(expected.error),
				);
				const before = await readFile(root.operationPaths(owned.operation).record, "utf8");
				await expect(
					root.run((scope) =>
						recovered.publish({ ...input, request: { ...input.request, versionDescription: "changed" } }, scope),
					),
				).rejects.toStrictEqual(new PublicationConflictError("operation"));
				const after = await readFile(root.operationPaths(owned.operation).record, "utf8");
				const stored: unknown = JSON.parse(after);
				expect({
					text: after,
					record: decodePublicationRecord(stored, owned.operation, root.modelLimits),
				}).toStrictEqual({ text: before, record: { ...record, state: "failed", failure: expected.error } });
			});
		},
	);

	it.each(["stale", "capacity"])("rejects %s publications without creating per-ID locks", async (kind) => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate, { operationLimits: { entries: 3, recordBytes: 1_048_576 } });
			await root.run((scope) => publisher.operations(originScope, {}, scope));
			await prepareRejection(
				root,
				publisher,
				() => {
					gate.active = false;
				},
				input,
				kind,
			);
			const before = await readdir(root.paths.locks);
			const outcomes = await Promise.allSettled(
				Array.from({ length: 4 }, () =>
					root.run((scope) => publisher.publish({ ...input, operationId: newOperationId() }, scope)),
				),
			);
			expect(outcomes).toStrictEqual(Array.from({ length: 4 }, () => rejectedPublicationOutcome(kind)));
			const after = await readdir(root.paths.locks);
			expect(after.toSorted()).toStrictEqual(before.toSorted());
		});
	});
});

async function prepareRejection(
	root: StoreRoot,
	publisher: Publications,
	makeStale: () => void,
	input: ReturnType<typeof publicationInput>,
	kind: string,
): Promise<void> {
	if (kind === "stale") {
		makeStale();
		return;
	}
	await root.run((scope) => publisher.publish(input, scope));
}
