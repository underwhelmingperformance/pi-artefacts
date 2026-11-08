import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { PublicationOperation } from "../../src/domain/publication.ts";
import { decodePublicationRecord, ownPublication, publicationRecordId } from "../../src/domain/publication.ts";
import type { ArtefactManifest } from "../../src/domain/storage-model.ts";
import { decodeArtefactManifest } from "../../src/domain/storage-model.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { startPublicationOwner } from "./publication-process-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function winningPublication(manifest: ArtefactManifest) {
	const [publication] = manifest.publications;
	if (!publication) {
		throw new Error("Missing winning publication");
	}
	return publication;
}

function committedMessage(operation: PublicationOperation | undefined) {
	if (operation?.status !== "committed") {
		throw new Error("Expected a committed operation");
	}
	return { status: "committed", operationId: operation.operationId, result: operation.result };
}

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
				const raw: unknown = JSON.parse(await readFile(root.artefactPaths(binding.artefactId).manifest, "utf8"));
				const manifest = decodeArtefactManifest(raw, root.identity.storageId, binding.artefactId);
				const publication = winningPublication(manifest);
				const recordRaw: unknown = JSON.parse(
					await readFile(root.operationPaths(publication.operation).record, "utf8"),
				);
				const winner = decodePublicationRecord(recordRaw, publication.operation, root.modelLimits);
				expect({
					versions: manifest.versions,
					head: manifest.head,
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

	it("serialises different-ID namespace admission across native processes at the last slot", async () => {
		await withReferenceStore(async (root) => {
			const first = startPublicationOwner(root, publicationInput(), "namespace");
			const second = startPublicationOwner(root, publicationInput(), "namespace");
			try {
				const outcomes = await Promise.all([first.message(), second.message()]);
				const page = await root.run((scope) =>
					new Publications(root, new PublicationProtocol(), {
						operationLimits: { entries: 3, recordBytes: 1_048_576 },
					}).operations({ sessionId: "session", consumerId: "consumer" }, {}, scope),
				);
				expect({
					outcomes: outcomes.map((outcome) => JSON.stringify(outcome)).toSorted(),
					items: page.items.length,
				}).toStrictEqual({
					outcomes: [
						JSON.stringify({ status: "limit", kind: "entries" }),
						JSON.stringify(committedMessage(page.items[0])),
					].toSorted(),
					items: 1,
				});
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
				const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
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

	it("recovers a killed post-rename owner from manifest membership without its capture", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const owner = startPublicationOwner(root, input, "commit");
			try {
				await expect(owner.message()).resolves.toStrictEqual({ status: "committed-before-completion" });
				await owner.stop();
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
				const record = decodePublicationRecord(raw, owned.operation, root.modelLimits);
				expect(record.state).toBe("capturing");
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
