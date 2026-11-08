import { mkdir, readFile, rm, writeFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { RegistryStatus } from "../../src/api/types.ts";
import { decodePublicationRecord, ownPublication, publicationRecordId } from "../../src/domain/publication.ts";
import type { CommittedPublication, PublicationInput, PublicationOperation } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import {
	PublicationOperationLimitError,
	PublicationOperationMissingError,
	PublicationPartialOperationError,
} from "../../src/storage/publication-namespace.ts";
import { PublicationCursorError } from "../../src/storage/publication-pages.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import {
	nextPublication,
	publicationInput,
	PublicationProtocol,
	RecordingPublicationProtocol,
} from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const originScope = { sessionId: "session", consumerId: "consumer" };

function recordFault(at: number, afterRename: boolean, notify: () => void = () => {}): AtomicFileIo {
	let writes = 0;
	return {
		...nodeAtomicFileIo,
		rename: async (source, destination) => {
			writes += 1;
			if (afterRename) {
				await nodeAtomicFileIo.rename(source, destination);
			}
			if (writes === at) {
				notify();
				throw new Error("Record interrupted");
			}
			if (!afterRename) {
				await nodeAtomicFileIo.rename(source, destination);
			}
		},
	};
}

function invalidRegistryOutcome(kind: string): RegistryStatus {
	if (kind === "throws") {
		throw new Error("Recorder failed without an outcome");
	}
	return { status: "recorded", recordId: "wrong", persistence: "session-managed" };
}

function committedInspection(
	root: StoreRoot,
	input: ReturnType<typeof publicationInput>,
	result: CommittedPublication,
	registry?: RegistryStatus,
): PublicationOperation {
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	return {
		operationId: input.operationId,
		kind: "publish",
		origin: input.origin,
		requestDigest: owned.requestDigest,
		recordId: publicationRecordId(owned.operation),
		status: "committed",
		result,
		...(registry
			? {
					receipt: {
						operationId: input.operationId,
						binding: result.successorBinding,
						version: result.version,
						registry,
					},
				}
			: {}),
	};
}

function successfulInput(
	results: readonly Readonly<PromiseSettledResult<CommittedPublication>>[],
	inputs: readonly ReturnType<typeof publicationInput>[],
) {
	const index = results.findIndex((result) => result.status === "fulfilled");
	const input = inputs[index];
	if (!input) {
		throw new Error("Expected a successful publication");
	}
	return input;
}

function requireCursor(cursor: string | undefined): string {
	if (cursor === undefined || cursor === "") {
		throw new Error("Expected a next page");
	}
	return cursor;
}

function interruptedInspection(input: PublicationInput, write: number): PublicationOperation {
	const core = {
		kind: "publish" as const,
		operationId: input.operation.operationId,
		origin: input.origin,
		requestDigest: input.requestDigest,
		recordId: publicationRecordId(input.operation),
	};
	if (write === 1) {
		return { ...core, status: "pending", phase: "capturing" };
	}
	return {
		...core,
		status: "failed",
		error: {
			code: "source_changed",
			message: "Publication capture is missing or does not match its sealed inventory",
			retryable: false,
			operationId: input.operation.operationId,
		},
	};
}

function pausedOperationAcquisition(
	root: StoreRoot,
	operationLock: string,
	enter: () => void,
	release: Promise<void>,
): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === operationLock) {
				enter();
				await release;
			}
			return root.locks.acquire(path, options);
		},
	};
}

describe("scoped publication operations", () => {
	it.each(["operation", "reconcile"] as const)(
		"rereads a concurrent registry update after acquiring the %s lock",
		async (method) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new RecordingPublicationProtocol();
				const publisher = new Publications(root, gate);
				const result = await root.run((scope) => publisher.publish(input, scope));
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const readerRoot = await StoreRoot.open(root.path, {
					locks: pausedOperationAcquisition(
						root,
						root.operationPaths(owned.operation).lock,
						entered.resolve,
						release.promise,
					),
				});
				try {
					const reader = new Publications(readerRoot, gate);
					const pending = readerRoot.run((scope) => reader[method](originScope, input.operationId, scope));
					void Promise.allSettled([pending]);
					await entered.promise;
					gate.transition = false;
					const expected = committedInspection(root, input, result, {
						status: "recorded",
						recordId: publicationRecordId(owned.operation),
						persistence: "session-managed",
					});
					await expect(
						root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
					).resolves.toStrictEqual(expected);
					release.resolve();
					await expect(pending).resolves.toStrictEqual(expected);
					await expect(root.run((scope) => publisher.publish(input, scope))).resolves.toStrictEqual(result);
				} finally {
					release.resolve();
					await readerRoot.close();
				}
			});
		},
	);

	it("inspects a lost response after a newer head and restart without input files or branch authority", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate);
			const result = await root.run((scope) => publisher.publish(input, scope));
			await root.run((scope) => publisher.publish(nextPublication(input, result), scope));
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			await rm(root.operationPaths(owned.operation).capture, { recursive: true });
			gate.active = false;
			const reopened = await StoreRoot.open(root.path);
			try {
				const recovered = new Publications(reopened, gate);
				const expected = committedInspection(root, input, result);
				await expect(
					reopened.run((scope) => recovered.operation(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(expected);
				await expect(
					reopened.run((scope) => recovered.reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(expected);
				const page = await reopened.run((scope) => recovered.operations(originScope, {}, scope));
				expect(page.items).toContainEqual(expected);
			} finally {
				await reopened.close();
			}
		});
	});

	it.each([
		{ sessionId: "other", consumerId: "consumer" },
		{ sessionId: "session", consumerId: "other" },
	])("isolates originating scope %j", async (other) => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const publisher = new Publications(root, new PublicationProtocol());
			await root.run((scope) => publisher.publish(input, scope));
			await expect(root.run((scope) => publisher.operations(other, {}, scope))).resolves.toStrictEqual({ items: [] });
			await expect(root.run((scope) => publisher.operation(other, input.operationId, scope))).rejects.toBeInstanceOf(
				PublicationOperationMissingError,
			);
			await expect(root.run((scope) => publisher.reconcile(other, input.operationId, scope))).rejects.toBeInstanceOf(
				PublicationOperationMissingError,
			);
		});
	});

	it("reconstructs committed typed results after completion interruption", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const publisher = new Publications(root, new PublicationProtocol(), { recordIo: recordFault(3, false) });
			const result = await root.run((scope) => publisher.publish(input, scope));
			const recovered = new Publications(root, new PublicationProtocol());
			await expect(
				root.run((scope) => recovered.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(committedInspection(root, input, result));
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
			expect(raw).toMatchObject({ state: "committed", kind: "publish" });
		});
	});

	it("advances only explicit checked registry attempts, preserving the stable core and pending retention", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			const publisher = new Publications(root, gate);
			const result = await root.run((scope) => publisher.publish(input, scope));
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const recordId = publicationRecordId(owned.operation);
			const before = await readFile(`${root.paths.references}/ledger.json`, "utf8");
			const unattempted = await root.run((scope) => publisher.operation(originScope, input.operationId, scope));
			expect({ inspection: unattempted, attempts: gate.attempts }).toStrictEqual({
				inspection: committedInspection(root, input, result),
				attempts: [],
			});
			const pending: RegistryStatus = { status: "pending", recordId, reason: "transition" };
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(committedInspection(root, input, result, pending));
			gate.transition = false;
			const replay = await root.run((scope) => publisher.publish(input, scope));
			const replayInspection = await root.run((scope) => publisher.operation(originScope, input.operationId, scope));
			expect({ replay, inspection: replayInspection }).toStrictEqual({
				replay: result,
				inspection: committedInspection(root, input, result, pending),
			});
			const recorded: RegistryStatus = { status: "recorded", recordId, persistence: "session-managed" };
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(committedInspection(root, input, result, recorded));
			await root.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
			expect({
				attempts: gate.attempts,
				entries: gate.entries,
				ledger: await readFile(`${root.paths.references}/ledger.json`, "utf8"),
			}).toStrictEqual({
				attempts: [recordId, recordId],
				entries: [{ recordId, origin: input.origin, result }],
				ledger: before,
			});
		});
	});

	it("lists inactive origins but does not record into a different branch", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			const publisher = new Publications(root, gate);
			const result = await root.run((scope) => publisher.publish(input, scope));
			gate.anchor = "other-branch";
			gate.transition = false;
			const original = committedInspection(root, input, result);
			await expect(root.run((scope) => publisher.operations(originScope, {}, scope))).resolves.toStrictEqual({
				items: [original],
			});
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(
				committedInspection(root, input, result, {
					status: "pending",
					recordId: original.recordId,
					reason: "stale-branch",
				}),
			);
			expect(gate.entries).toStrictEqual([]);
		});
	});

	it.each([false, true])("recovers actual registry completion interrupted afterRename=%s", async (afterRename) => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			gate.transition = false;
			const result = await root.run((scope) => new Publications(root, gate).publish(input, scope));
			const publisher = new Publications(root, gate, { recordIo: recordFault(1, afterRename) });
			const { recordId } = committedInspection(root, input, result);
			const expected = committedInspection(root, input, result, {
				status: "recorded",
				recordId,
				persistence: "session-managed",
			});
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(expected);
			const storedOutcomes = [committedInspection(root, input, result), expected];
			await expect(
				root.run((scope) => publisher.operation(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(storedOutcomes[Number(afterRename)]);
			await expect(
				root.run((scope) => new Publications(root, gate).reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(expected);
			expect(gate.entries).toStrictEqual([{ recordId, origin: input.origin, result }]);
		});
	});

	it("retains a checked recording instead of an older pending journal outcome when replacement fails", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			const publisher = new Publications(root, gate);
			const result = await root.run((scope) => publisher.publish(input, scope));
			const { recordId } = committedInspection(root, input, result);
			const pending = committedInspection(root, input, result, { status: "pending", recordId, reason: "transition" });
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(pending);
			gate.transition = false;
			const interrupted = new Publications(root, gate, { recordIo: recordFault(1, false) });
			await expect(
				root.run((scope) => interrupted.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(
				committedInspection(root, input, result, { status: "recorded", recordId, persistence: "session-managed" }),
			);
			await expect(
				root.run((scope) => publisher.operation(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(pending);
			expect(gate.entries).toStrictEqual([{ recordId, origin: input.origin, result }]);
		});
	});

	it("retains the checked outcome when the successful recorder cancels before journal replacement", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			gate.transition = false;
			const result = await root.run((scope) => new Publications(root, gate).publish(input, scope));
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const path = root.operationPaths(owned.operation).record;
			const before = await readFile(path, "utf8");
			const abort = new AbortController();
			const publisher = new Publications(root, {
				eligible: (candidate) => gate.eligible(candidate),
				validate: (origin) => gate.validate(origin),
				consume: (origin, committed) => {
					gate.consume(origin, committed);
				},
				record: (origin, id, committed) => {
					const registry = gate.record(origin, id, committed);
					abort.abort();
					return registry;
				},
			});
			const recordId = publicationRecordId(owned.operation);
			const outcome = await root.run(
				(scope) => publisher.reconcile(originScope, input.operationId, scope),
				abort.signal,
			);
			expect({ outcome, journal: await readFile(path, "utf8"), entries: gate.entries }).toStrictEqual({
				outcome: committedInspection(root, input, result, {
					status: "recorded",
					recordId,
					persistence: "session-managed",
				}),
				journal: before,
				entries: [{ recordId, origin: input.origin, result }],
			});
		});
	});

	it.each(["throws", "wrong record ID"])("does not establish a registry outcome when the recorder %s", async (kind) => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			const result = await root.run((scope) => new Publications(root, gate).publish(input, scope));
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const path = root.operationPaths(owned.operation).record;
			const before = await readFile(path, "utf8");
			const publisher = new Publications(root, {
				eligible: (candidate) => gate.eligible(candidate),
				validate: (origin) => gate.validate(origin),
				consume: (origin, committed) => {
					gate.consume(origin, committed);
				},
				record: () => invalidRegistryOutcome(kind),
			});
			const outcome = await root.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
			expect({ outcome, journal: await readFile(path, "utf8"), entries: gate.entries }).toStrictEqual({
				outcome: committedInspection(root, input, result),
				journal: before,
				entries: [],
			});
		});
	});

	it("recovers after cancellation following the actual registry record replacement", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			gate.transition = false;
			const result = await root.run((scope) => new Publications(root, gate).publish(input, scope));
			const abort = new AbortController();
			const publisher = new Publications(root, gate, {
				recordIo: recordFault(1, true, () => {
					abort.abort();
				}),
			});
			const { recordId } = committedInspection(root, input, result);
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope), abort.signal),
			).resolves.toStrictEqual(
				committedInspection(root, input, result, { status: "recorded", recordId, persistence: "session-managed" }),
			);
		});
	});

	it.each([1, 2])("reports interrupted uncommitted reservation write %s without recapturing", async (write) => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			await expect(
				root.run((scope) => new Publications(root, gate, { recordIo: recordFault(write, true) }).publish(input, scope)),
			).rejects.toBeInstanceOf(AtomicFileError);
			const publisher = new Publications(root, gate);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const expected = interruptedInspection(owned, write);
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(expected);
			expect(gate.attempts).toStrictEqual([]);
			await expect(
				root.run((scope) => publisher.operations(originScope, { status: expected.status }, scope)),
			).resolves.toStrictEqual({ items: [expected] });
		});
	});

	it("admits only one different ID in the last namespace slot and replays at capacity", async () => {
		await withReferenceStore(async (root) => {
			const first = publicationInput();
			const second = { ...first, operationId: newOperationId() };
			const publisher = new Publications(root, new PublicationProtocol(), {
				operationLimits: { entries: 3, recordBytes: 1_048_576 },
			});
			const inputs = [first, second];
			const results = await Promise.allSettled(
				inputs.map((input) => root.run((scope) => publisher.publish(input, scope))),
			);
			expect(results.map((result) => result.status).toSorted()).toStrictEqual(["fulfilled", "rejected"]);
			expect(results.find((result) => result.status === "rejected")).toStrictEqual({
				status: "rejected",
				reason: new PublicationOperationLimitError("entries", 3),
			});
			const winner = successfulInput(results, inputs);
			const replay = await root.run((scope) => publisher.publish(winner, scope));
			expect(results.find((result) => result.status === "fulfilled")).toStrictEqual({
				status: "fulfilled",
				value: replay,
			});
		});
	});

	it("preserves and refuses an unknown capture-only root rather than adopting it", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const path = root.operationPaths(owned.operation).capture;
			await mkdir(path, { mode: 0o700 });
			await writeFile(`${path}/unknown`, "preserve", { mode: 0o600 });
			const publisher = new Publications(root, new PublicationProtocol());
			await expect(root.run((scope) => publisher.publish(input, scope))).rejects.toBeInstanceOf(
				PublicationPartialOperationError,
			);
			await expect(readFile(`${path}/unknown`, "utf8")).resolves.toBe("preserve");
			await expect(root.run((scope) => publisher.operations(originScope, {}, scope))).resolves.toStrictEqual({
				items: [],
			});
		});
	});

	it("rejects method reuse in the authoritative record without future handler stubs", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const publisher = new Publications(root, new PublicationProtocol());
			await root.run((scope) => publisher.publish(input, scope));
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const path = root.operationPaths(owned.operation).record;
			const raw: unknown = JSON.parse(await readFile(path, "utf8"));
			const record = decodePublicationRecord(raw, owned.operation, root.modelLimits);
			await writeFile(path, JSON.stringify({ ...record, kind: "checkout" }), { mode: 0o600 });
			await expect(root.run((scope) => publisher.publish(input, scope))).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it("bounds pages and binds cursors to scope, filter and current listing generation", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			const publisher = new Publications(root, gate);
			const first = await root.run((scope) => publisher.publish(input, scope));
			const secondInput = nextPublication(input, first);
			const second = await root.run((scope) => publisher.publish(secondInput, scope));
			const all = await root.run((scope) => publisher.operations(originScope, {}, scope));
			const page = await root.run((scope) => publisher.operations(originScope, { limit: 1 }, scope));
			const cursor = requireCursor(page.nextCursor);
			const next = await root.run((scope) => publisher.operations(originScope, { cursor, limit: 1 }, scope));
			expect({ items: [...page.items, ...next.items], nextCursor: next.nextCursor }).toStrictEqual({
				items: all.items,
				nextCursor: undefined,
			});
			await expect(
				root.run((scope) => publisher.operations({ ...originScope, consumerId: "other" }, { cursor }, scope)),
			).rejects.toBeInstanceOf(PublicationCursorError);
			await expect(
				root.run((scope) => publisher.operations(originScope, { cursor, status: "committed" }, scope)),
			).rejects.toBeInstanceOf(PublicationCursorError);
			await root.run((scope) => publisher.publish(nextPublication(secondInput, second), scope));
			await expect(root.run((scope) => publisher.operations(originScope, { cursor }, scope))).rejects.toBeInstanceOf(
				PublicationCursorError,
			);
			await expect(
				root.run((scope) => publisher.operations(originScope, { status: "failed" }, scope)),
			).resolves.toStrictEqual({ items: [] });
		});
	});
});
