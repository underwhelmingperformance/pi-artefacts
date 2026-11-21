import { constants } from "node:fs";
import { open, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ownPublication } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { decodeArtefactManifest } from "../../src/domain/storage-model.ts";
import { ForeignRuntimeAdmissionError, LeaseClosedError } from "../../src/storage/errors.ts";
import { Publications } from "../../src/storage/publications.ts";
import { PublishedReads } from "../../src/storage/published-reads.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

describe("capture-independent historical reads", () => {
	it("pins an exact manifest member and returns detached verified bytes after capture deletion", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const published = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(input, scope),
			);
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			await rm(root.operationPaths(owned.operation).capture, { recursive: true });
			const reads = new PublishedReads(root);
			const snapshot = await root.run((scope) => reads.read({ ref: published.version.ref }, scope));
			const expected = {
				version: published.version,
				files: [
					{
						info: published.version.files[0],
						data: new TextEncoder().encode(input.request.source.files[0].content.text),
					},
				],
				truncated: false,
			};
			expect(snapshot).toStrictEqual(expected);
			snapshot.files[0]?.data.fill(0);
			await expect(root.run((scope) => reads.read({ ref: published.version.ref }, scope))).resolves.toStrictEqual(
				expected,
			);
			const raw: unknown = JSON.parse(await readFile(join(root.paths.activeUses, "pins.json"), "utf8"));
			expect(raw).toStrictEqual({ schemaVersion: 1, storageId: root.identity.storageId, revision: 4, records: [] });
		});
	});

	it.each([
		{ limitBytes: 0, paths: ["index.html"], truncated: true },
		{ limitBytes: 1, paths: [], truncated: false },
	])("makes omission explicit for %j", async ({ limitBytes, paths, truncated }) => {
		await withReferenceStore(async (root) => {
			const result = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope),
			);
			await expect(
				root.run((scope) => new PublishedReads(root).read({ ref: result.version.ref, paths, limitBytes }, scope)),
			).resolves.toStrictEqual({ version: result.version, files: [], truncated });
		});
	});

	it.each([
		{ paths: ["missing"] },
		{ paths: ["../escape"] },
		{ paths: ["index.html", "./index.html"] },
		{ limitBytes: -1 },
		{ limitBytes: Number.MAX_SAFE_INTEGER },
		{ registry: {} },
	])("validates bounded historical request %j", async (options) => {
		await withReferenceStore(async (root) => {
			const result = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope),
			);
			await expect(
				root.run((scope) => new PublishedReads(root).read({ ref: result.version.ref, ...options }, scope)),
			).rejects.toBeInstanceOf(InputValidationError);
		});
	});

	it("rejects a manifest whose authored inventory digest disagrees with its files", async () => {
		await withReferenceStore(async (root) => {
			const result = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope),
			);
			const path = root.artefactPaths(result.version.ref.artefactId).manifest;
			const raw: unknown = JSON.parse(await readFile(path, "utf8"));
			const manifest = decodeArtefactManifest(raw, root.identity.storageId, result.version.ref.artefactId);
			await writeFile(
				path,
				JSON.stringify({ ...manifest, versions: [{ ...result.version, sha256: "0".repeat(64) }] }),
				{ mode: 0o600 },
			);
			await expect(
				root.run((scope) => new PublishedReads(root).read({ ref: result.version.ref }, scope)),
			).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it("checks supporting files even when paths and returned-byte bounds select only index.html", async () => {
		await withReferenceStore(async (root) => {
			const original = publicationInput();
			const input = {
				...original,
				request: {
					...original.request,
					source: {
						kind: "files",
						files: [
							...original.request.source.files,
							{ path: "extra.txt", content: { kind: "utf8", text: "Private supporting text" } },
						],
					},
				},
			};
			const result = await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope));
			await writeFile(join(root.versionPath(result.version.ref), "files", "extra.txt"), "Corrupt supporting text", {
				mode: 0o600,
			});
			await expect(
				root.run((scope) =>
					new PublishedReads(root).read({ ref: result.version.ref, paths: ["index.html"], limitBytes: 100 }, scope),
				),
			).rejects.toBeInstanceOf(TreeVerificationError);
		});
	});

	it("hashes the returned payload bytes, not an earlier or unchecked second read", async () => {
		await withReferenceStore(async (root) => {
			const result = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope),
			);
			const originalBytes = new TextEncoder().encode(publicationInput().request.source.files[0].content.text);
			const bytes = new TextEncoder().encode("x".repeat(originalBytes.byteLength));
			await writeFile(join(root.versionPath(result.version.ref), "files", "index.html"), bytes, { mode: 0o600 });
			await expect(
				root.run((scope) => new PublishedReads(root).read({ ref: result.version.ref }, scope)),
			).rejects.toBeInstanceOf(TreeVerificationError);
		});
	});

	it("keeps the pin, child read I/O and lease joined while root closure waits", async () => {
		await withReferenceStore(async (root) => {
			const result = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope),
			);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const reads = new PublishedReads(root, {
				openRead: async (path) => {
					const handle = await open(path, readFlags);
					entered.resolve();
					await release.promise;
					return handle;
				},
			});
			const pending = root.run((scope) => reads.read({ ref: result.version.ref }, scope));
			void Promise.allSettled([pending]);
			await entered.promise;
			const pins = await readFile(join(root.paths.activeUses, "pins.json"), "utf8");
			let closed = false;
			const closing = root.close().finally(() => {
				closed = true;
			});
			await expect(root.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
			expect({ closed, pinned: pins.includes(result.version.libraryBundleId) }).toStrictEqual({
				closed: false,
				pinned: true,
			});
			release.resolve();
			const snapshot = await pending;
			await closing;
			expect(snapshot).toStrictEqual({
				version: result.version,
				files: [
					{
						info: result.version.files[0],
						data: new TextEncoder().encode(publicationInput().request.source.files[0].content.text),
					},
				],
				truncated: false,
			});
			const raw: unknown = JSON.parse(await readFile(join(root.paths.activeUses, "pins.json"), "utf8"));
			expect(raw).toStrictEqual({ schemaVersion: 1, storageId: root.identity.storageId, revision: 2, records: [] });
		});
	});

	it("uses the store's configured file bounds consistently through publishing, pinning and reading", async () => {
		await withReferenceStore(async (root) => {
			const configured = await StoreRoot.open(root.path, { modelLimits: { ...root.modelLimits, files: 201 } });
			try {
				const input = publicationInput();
				const files = [
					...input.request.source.files,
					...Array.from({ length: 200 }, (_value, index) => ({
						path: `assets/${index}.bin`,
						content: { kind: "utf8", text: "a" },
					})),
				];
				const result = await configured.run((scope) =>
					new Publications(configured, new PublicationProtocol()).publish(
						{ ...input, request: { ...input.request, source: { kind: "files", files } } },
						scope,
					),
				);
				const read = await configured.run((scope) =>
					new PublishedReads(configured).read({ ref: result.version.ref }, scope),
				);
				const encoder = new TextEncoder();
				const expectedData = new Map(files.map(({ path, content }) => [path, encoder.encode(content.text)]));
				expect(read).toStrictEqual({
					version: result.version,
					files: [...expectedData.keys()].toSorted().map((path) => ({
						info: result.version.files.find((info) => info.path === path),
						data: expectedData.get(path),
					})),
					truncated: false,
				});
			} finally {
				await configured.close();
			}
		});
	});

	it("rejects another root's otherwise genuine admission", async () => {
		await withReferenceStore(async (root) => {
			const other = await StoreRoot.open(root.path);
			try {
				const result = await root.run((scope) =>
					new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope),
				);
				await expect(
					other.run((scope) => new PublishedReads(root).read({ ref: result.version.ref }, scope)),
				).rejects.toBeInstanceOf(ForeignRuntimeAdmissionError);
			} finally {
				await other.close();
			}
		});
	});
});
