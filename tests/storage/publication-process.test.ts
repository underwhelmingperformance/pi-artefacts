import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { decodePublicationRecord, ownPublication, publicationRecordId } from "../../src/domain/publication.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { startPublicationOwner } from "./publication-process-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

describe("publication native process transactions", () => {
	it("admits two same-base captures in separate processes and commits exactly one global head", async () => {
		await withReferenceStore(async (root) => {
			const firstInput = publicationInput();
			const secondInput = publicationInput();
			const bundleLock = await root.locks.acquire(join(root.paths.locks, `library-${firstInput.bundle.digest}.lock`));
			const first = startPublicationOwner(root, firstInput, "capture");
			const second = startPublicationOwner(root, secondInput, "capture");
			try {
				await expect(Promise.all([first.message(), second.message()])).resolves.toStrictEqual([
					{ status: "reserved" },
					{ status: "reserved" },
				]);
				await bundleLock.close();
				const outcomes = await Promise.all([first.message(), second.message()]);
				const head = await root.run((scope) => root.publications(scope).head(binding.artefactId));
				assert.ok(head, "Expected a committed head");
				const selected = await root.run((scope) => root.publications(scope).publishedReference(head.ref));
				assert.ok(selected, "Expected a committed publication");
				const { publication } = selected;
				const raw = await root.run((scope) => root.publications(scope).read(publication.operation));
				const winner = decodePublicationRecord(raw, publication.operation, root.modelLimits);
				const versions = await root.run((scope) =>
					root.publications(scope).versions({ artefactId: binding.artefactId, limit: 10 }),
				);
				expect({
					versions: versions.items,
					head: head.ref,
					outcomes: outcomes.toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
				}).toStrictEqual({
					versions: [winner.result.version],
					head: winner.result.version.ref,
					outcomes: [
						{ status: "committed", operationId: publication.operation.operationId, result: winner.result },
						{ status: "conflict", kind: "head" },
					],
				});
			} finally {
				await bundleLock.close();
				await Promise.all([first.stop(), second.stop()]);
			}
		});
	});

	it("records both attempts when two processes race to publish the first version", async () => {
		await withReferenceStore(async (root) => {
			const first = startPublicationOwner(root, publicationInput(), "namespace");
			const second = startPublicationOwner(root, publicationInput(), "namespace");
			try {
				const outcomes = await Promise.all([first.message(), second.message()]);
				const page = await root.run((scope) =>
					new Publications(root, new PublicationProtocol()).operations(
						{ sessionId: "session", consumerId: "consumer" },
						{},
						scope,
					),
				);
				expect(page.items.map((item) => item.status).toSorted()).toStrictEqual(["committed", "failed"]);
				const winner = page.items.find((item) => item.status === "committed");
				assert.ok(winner, "Missing committed publication");
				expect(
					outcomes.toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
				).toStrictEqual([
					{ status: "committed", operationId: winner.operationId, result: winner.result },
					{ status: "conflict", kind: "head" },
				]);
			} finally {
				await Promise.all([first.stop(), second.stop()]);
			}
		});
	});

	it("resumes a killed owner with verified capture, bundle and installed envelope without original caller inputs", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const owner = startPublicationOwner(root, input, "prepared");
			try {
				await expect(owner.message()).resolves.toStrictEqual({ status: "prepared-before-commit" });
				await owner.stop();
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				const raw = await root.run((scope) => root.publications(scope).read(owned.operation));
				const record = decodePublicationRecord(raw, owned.operation, root.modelLimits);
				const core = {
					kind: "publish",
					operationId: record.operation.operationId,
					origin: record.origin,
					requestDigest: record.requestDigest,
					recordId: publicationRecordId(record.operation),
				};
				const restarted = await StoreRoot.open(root.path);
				try {
					const gate = new PublicationProtocol();
					const publisher = new Publications(restarted, gate);
					const origin = { sessionId: record.origin.sessionId, consumerId: record.origin.consumerId };
					await expect(
						restarted.run((scope) => publisher.operation(origin, record.operation.operationId, scope)),
					).resolves.toStrictEqual({ ...core, status: "pending", phase: "capturing" });
					await expect(
						restarted.run((scope) => publisher.reconcile(origin, record.operation.operationId, scope)),
					).resolves.toStrictEqual({ ...core, status: "committed", result: record.result });
					expect(gate.consumed).toStrictEqual([{ origin: record.origin, result: record.result }]);
				} finally {
					await restarted.close();
				}
			} finally {
				await owner.stop();
			}
		});
	});

	it("recovers a commit after the owner dies before acknowledging it and the capture is removed", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const owner = startPublicationOwner(root, input, "commit");
			try {
				await expect(owner.message()).resolves.toStrictEqual({ status: "committed-before-completion" });
				await owner.stop();
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				const raw = await root.run((scope) => root.publications(scope).read(owned.operation));
				const record = decodePublicationRecord(raw, owned.operation, root.modelLimits);
				expect(record.state).toBe("committed");
				await rm(root.operationPaths(owned.operation).capture, { recursive: true });
				const restarted = await StoreRoot.open(root.path);
				try {
					await expect(
						restarted.run((scope) => new Publications(restarted, new PublicationProtocol()).publish(input, scope)),
					).resolves.toStrictEqual(record.result);
				} finally {
					await restarted.close();
				}
			} finally {
				await owner.stop();
			}
		});
	});
});
