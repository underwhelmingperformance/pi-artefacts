import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { decodePublicationRecord, ownPublication } from "../../src/domain/publication.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

describe("publication namespace record I/O", () => {
	it("reads canonical records through its own I/O without sharing controls with other or default instances", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope));
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const paths = root.operationPaths(operation);
			const raw: unknown = JSON.parse(await readFile(paths.record, "utf8"));
			const expected = decodePublicationRecord(raw, operation, root.modelLimits);
			const failure = new Error("Instance-owned canonical read failure");
			let controlledOpen = nodeAtomicFileIo.open;
			const opened: string[] = [];
			const otherOpened: string[] = [];
			const io: AtomicFileIo = {
				...nodeAtomicFileIo,
				open: (path, flags, mode) => {
					opened.push(path);
					return controlledOpen(path, flags, mode);
				},
			};
			const otherIo: AtomicFileIo = {
				...nodeAtomicFileIo,
				open: (path, flags, mode) => {
					otherOpened.push(path);
					return nodeAtomicFileIo.open(path, flags, mode);
				},
			};
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS, io);
			const other = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS, otherIo);
			const defaults = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			const lock = await root.locks.acquire(paths.lock);
			try {
				await lock.run(async () => {
					expect({ record: await namespace.read(operation), opened }).toStrictEqual({
						record: expected,
						opened: [paths.record],
					});
					controlledOpen = () => Promise.reject(failure);
					expect({
						other: await other.read(operation),
						defaults: await defaults.read(operation),
						opened,
						otherOpened,
					}).toStrictEqual({
						other: expected,
						defaults: expected,
						opened: [paths.record],
						otherOpened: [paths.record],
					});
					const [failed] = await Promise.allSettled([namespace.read(operation)]);
					expect(failed).toStrictEqual({
						status: "rejected",
						reason: new AtomicFileError("io", paths.record, { cause: failure }),
					});
					assert.ok(failed.status === "rejected");
					assert.ok(failed.reason instanceof AtomicFileError);
					expect(failed.reason.cause).toBe(failure);
					controlledOpen = nodeAtomicFileIo.open;
					expect({ record: await namespace.read(operation), opened, otherOpened }).toStrictEqual({
						record: expected,
						opened: [paths.record, paths.record, paths.record],
						otherOpened: [paths.record],
					});
				});
			} finally {
				await lock.close();
			}
		});
	});
});
