import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { ownPublication } from "../../src/domain/publication.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { ForeignRuntimeAdmissionError, LeaseClosedError } from "../../src/storage/errors.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function blockingStage(enter: () => void, release: Promise<void>): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				close: async () => {
					await handle.close();
					enter();
					await release;
				},
			};
		},
	};
}

describe("publication lifetime admission", () => {
	it("owns raw mutable bytes synchronously before an operation-lock queue", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const bytes = new TextEncoder().encode(input.request.source.files[0].content.text);
			const request = {
				...input,
				request: {
					...input.request,
					source: { kind: "files", files: [{ path: "index.html", content: { kind: "bytes", data: bytes } }] },
				},
			};
			const key = ownPublication(request, root.identity.storageId, root.modelLimits).operation;
			const lock = await root.locks.acquire(root.operationPaths(key).lock);
			const called = Promise.withResolvers<void>();
			const pending = root.run((scope) => {
				const publish = new Publications(root, new PublicationProtocol()).publish(request, scope);
				bytes.fill(0);
				called.resolve();
				return publish;
			});
			void Promise.allSettled([pending]);
			try {
				await called.promise;
				await lock.close();
				const result = await pending;
				await expect(
					readFile(`${root.versionPath(result.version.ref)}/files/index.html`, "utf8"),
				).resolves.toStrictEqual(input.request.source.files[0].content.text);
			} finally {
				await lock.close();
				await Promise.allSettled([pending]);
			}
		});
	});

	it("drains a detached publication through final commit before releasing the closing root", async () => {
		await withReferenceStore(async (root) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate, { manifestIo: blockingStage(entered.resolve, release.promise) });
			const pending = root.run((scope) => {
				void publisher.publish(input, scope);
				return Promise.resolve("callback returned");
			});
			void Promise.allSettled([pending]);
			await entered.promise;
			let closed = false;
			const closing = root.close().finally(() => {
				closed = true;
			});
			await expect(root.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
			expect({ closed, consumed: gate.consumed }).toStrictEqual({ closed: false, consumed: [] });
			release.resolve();
			await expect(pending).resolves.toBe("callback returned");
			await closing;
			expect(gate.consumed).toHaveLength(1);
		});
	});

	it("accepts an authentic native-lock descendant of the existing root admission", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const descendantLock = await root.locks.acquire(`${root.paths.locks}/fixture-parent.lock`);
			try {
				const result = await root.run(() =>
					descendantLock.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope)),
				);
				expect({ ref: result.version.ref, binding: result.successorBinding.selectedVersion }).toStrictEqual({
					ref: { artefactId: binding.artefactId, version: 1 },
					binding: { artefactId: binding.artefactId, version: 1 },
				});
			} finally {
				await descendantLock.close();
			}
		});
	});

	it("rejects a real admission belonging to another root", async () => {
		await withReferenceStore(async (root) => {
			const other = await StoreRoot.open(root.path);
			try {
				const publisher = new Publications(root, new PublicationProtocol());
				await expect(other.run((scope) => publisher.publish(publicationInput(), scope))).rejects.toBeInstanceOf(
					ForeignRuntimeAdmissionError,
				);
			} finally {
				await other.close();
			}
		});
	});
});
