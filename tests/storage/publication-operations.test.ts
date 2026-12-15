import { mkdir, readFile, rm, writeFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import type { RegistryStatus } from "../../src/api/types.ts";
import {
	decodePublicationRecord,
	ownPublication,
	publicationRecordId,
	PublicationConflictError,
} from "../../src/domain/publication.ts";
import type { CommittedPublication, PublicationInput, PublicationOperation } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import {
	PublicationOperationMissingError,
	PublicationPartialOperationError,
} from "../../src/storage/publication-namespace.ts";
import { PublicationCursorError } from "../../src/storage/publication-pages.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createInput, CreateProtocol } from "./binding-create-fixtures.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
import {
	nextPublication,
	publicationInput,
	PublicationProtocol,
	RecordingPublicationProtocol,
} from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const originScope = { sessionId: "session", consumerId: "consumer" };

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

function requireCursor(cursor: string | undefined): string {
	if (cursor === undefined || cursor === "") {
		throw new Error("Expected a next page");
	}
	return cursor;
}

function interruptedInspection(input: PublicationInput, stage: "afterReserve" | "afterCapture"): PublicationOperation {
	const core = {
		kind: "publish" as const,
		operationId: input.operation.operationId,
		origin: input.origin,
		requestDigest: input.requestDigest,
		recordId: publicationRecordId(input.operation),
	};
	if (stage === "afterReserve") {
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

describe("scoped publication operations", () => {
	it.each([
		{ method: "operation", stage: "beforeRead" },
		{ method: "reconcile", stage: "afterRead" },
	] as const)(
		"observes a concurrent registry update during $method without repeating the append",
		async ({ method, stage }) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new RecordingPublicationProtocol();
				const publisher = new Publications(root, gate);
				const result = await root.run((scope) => publisher.publish(input, scope));
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const readerRoot = await StoreRoot.open(root.path);
				const restore = observePublications(readerRoot, {
					[stage]: () => {
						restore();
						entered.resolve();
						return release.promise;
					},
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
					expect(gate.attempts).toStrictEqual([expected.recordId]);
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
			const publisher = new Publications(root, new PublicationProtocol());
			const restore = observePublications(root, {
				afterCommit: () => {
					restore();
					throw new Error("Commit reply lost");
				},
			});
			const result = await root.run((scope) => publisher.publish(input, scope));
			const recovered = new Publications(root, new PublicationProtocol());
			await expect(
				root.run((scope) => recovered.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(committedInspection(root, input, result));
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const receipt = new CatalogueReceipt(root, owned.operation);
			const record = decodePublicationRecord(receipt.read(), owned.operation, root.modelLimits);
			expect({ state: record.state, result: record.result }).toStrictEqual({ state: "committed", result });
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
			const before = await root.run((scope) => root.publications(scope).references(0, 1));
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
				ledger: await root.run((scope) => root.publications(scope).references(0, 1)),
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

	it.each(["beforeRegistry", "afterRegistry"] as const)(
		"recovers a registry update interrupted at %s",
		async (stage) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new RecordingPublicationProtocol();
				gate.transition = false;
				const result = await root.run((scope) => new Publications(root, gate).publish(input, scope));
				const publisher = new Publications(root, gate);
				const restore = observePublications(root, {
					[stage]: () => {
						restore();
						throw new Error("Registry update interrupted");
					},
				});
				const { recordId } = committedInspection(root, input, result);
				const expected = committedInspection(root, input, result, {
					status: "recorded",
					recordId,
					persistence: "session-managed",
				});
				await expect(
					root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(expected);
				const storedOutcomes = { beforeRegistry: committedInspection(root, input, result), afterRegistry: expected };
				await expect(
					root.run((scope) => publisher.operation(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(storedOutcomes[stage]);
				await expect(
					root.run((scope) => new Publications(root, gate).reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(expected);
				expect(gate.entries).toStrictEqual([{ recordId, origin: input.origin, result }]);
			});
		},
	);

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
			observePublications(root, {
				beforeRegistry: () => {
					throw new Error("Registry update unavailable");
				},
			});
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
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
			const receipt = new CatalogueReceipt(root, owned.operation);
			const before = receipt.text();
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
			expect({ outcome, journal: receipt.text(), entries: gate.entries }).toStrictEqual({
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
			const receipt = new CatalogueReceipt(root, owned.operation);
			const before = receipt.text();
			const publisher = new Publications(root, {
				eligible: (candidate) => gate.eligible(candidate),
				validate: (origin) => gate.validate(origin),
				consume: (origin, committed) => {
					gate.consume(origin, committed);
				},
				record: () => invalidRegistryOutcome(kind),
			});
			const outcome = await root.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
			expect({ outcome, journal: receipt.text(), entries: gate.entries }).toStrictEqual({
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
			const publisher = new Publications(root, gate);
			observePublications(root, {
				afterRegistry: () => {
					abort.abort();
					throw new Error("Registry reply lost");
				},
			});
			const { recordId } = committedInspection(root, input, result);
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope), abort.signal),
			).resolves.toStrictEqual(
				committedInspection(root, input, result, { status: "recorded", recordId, persistence: "session-managed" }),
			);
		});
	});

	it.each(["afterReserve", "afterCapture"] as const)(
		"reports an interruption at %s without recapturing",
		async (stage) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new RecordingPublicationProtocol();
				const failure = new Error("Reservation interrupted");
				const restore = observePublications(root, {
					[stage]: () => {
						restore();
						throw failure;
					},
				});
				const publisher = new Publications(root, gate);
				await expect(root.run((scope) => publisher.publish(input, scope))).rejects.toBe(failure);
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				const expected = interruptedInspection(owned, stage);
				await expect(
					root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(expected);
				expect(gate.attempts).toStrictEqual([]);
				await expect(
					root.run((scope) => publisher.operations(originScope, { status: expected.status }, scope)),
				).resolves.toStrictEqual({ items: [expected] });
			});
		},
	);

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

	it.each(["operation", "reconcile"] as const)("rejects a damaged SQLite receipt during %s", async (method) => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			const publisher = new Publications(root, gate);
			await root.run((scope) => publisher.publish(input, scope));
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const receipt = new CatalogueReceipt(root, operation);
			receipt.damage();
			await expect(
				root.run((scope) => publisher[method](originScope, input.operationId, scope)),
			).rejects.toBeInstanceOf(StorageRecordError);
			expect(gate.attempts).toStrictEqual([]);
		});
	});

	it("rejects publication under the operation ID of a committed binding creation", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const creation = { ...createInput(), operationId: input.operationId };
			await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(creation, scope));
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const receipt = new CatalogueReceipt(root, operation);
			const before = receipt.text();
			const publisher = new Publications(root, new PublicationProtocol());
			await expect(root.run((scope) => publisher.publish(input, scope))).rejects.toStrictEqual(
				new PublicationConflictError("operation"),
			);
			expect(receipt.text()).toBe(before);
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
