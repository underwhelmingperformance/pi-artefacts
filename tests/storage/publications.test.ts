import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename } from "node:path";

import pMap from "p-map";
import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import type { CommittedPublication } from "../../src/domain/publication.ts";
import { ownPublication, PublicationConflictError, PublicationLimitError } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { decodeBindingSnapshot } from "../../src/domain/storage-model.ts";
import { Publications } from "../../src/storage/publications.ts";
import { readReferenceManifest } from "../../src/storage/retained-reference-metadata.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const now = () => new Date("2026-07-01T00:00:00.000Z");

function conflictingInput(request: ReturnType<typeof publicationInput>, change: string): unknown {
	if (change === "description") {
		return { ...request, request: { ...request.request, versionDescription: "Different" } };
	}
	if (change === "bytes") {
		return {
			...request,
			request: {
				...request.request,
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "Changed" } }] },
			},
		};
	}
	if (change === "title") {
		return { ...request, request: { ...request.request, title: "Changed title" } };
	}
	const files = [{ path: "runtime.js", content: { kind: "utf8", text: "Changed" } }];
	const inventory = OwnedFiles.inventoryOf(new OwnedFiles(files));
	return { ...request, bundle: { files, digest: parseCaptureInventory(inventory).digest } };
}

async function publishVersions(
	root: StoreRoot,
	publisher: Publications,
	request: ReturnType<typeof publicationInput>,
	count: number,
	prior?: CommittedPublication,
): Promise<{ readonly first: CommittedPublication; readonly last: CommittedPublication }> {
	const input = prior ? nextPublication(request, prior) : request;
	const result = await root.run((scope) => publisher.publish(input, scope));
	if (count === 1) {
		return { first: result, last: result };
	}
	const remaining = await publishVersions(root, publisher, request, count - 1, result);
	return { first: result, last: remaining.last };
}

describe("concrete publications", () => {
	it.each(["markdown", "md", "svg"])("rejects %s publication formats before allocation", async (format) => {
		await withReferenceStore(async (root) => {
			const before = await readdir(root.path, { recursive: true });
			const input = publicationInput();
			await expect(
				root.run((scope) =>
					new Publications(root, new PublicationProtocol()).publish(
						{
							...input,
							initialArtefact: { ...input.initialArtefact, format },
						},
						scope,
					),
				),
			).rejects.toBeInstanceOf(InputValidationError);
			await expect(readdir(root.path, { recursive: true })).resolves.toStrictEqual(before);
		});
	});

	it("rejects Markdown-only publication entries rather than renaming or converting them", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			await expect(
				root.run((scope) =>
					new Publications(root, new PublicationProtocol()).publish(
						{
							...input,
							request: {
								...input.request,
								source: { kind: "files", files: [{ path: "index.md", content: { kind: "utf8", text: "# Not HTML" } }] },
							},
						},
						scope,
					),
				),
			).rejects.toBeInstanceOf(InputValidationError);
		});
	});

	it("publishes complete bytes and reserves stable internal metadata without a registry receipt", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate, { now });
			const result = await root.run((scope) => publisher.publish(request, scope));
			const inventory = OwnedFiles.inventoryOf(new OwnedFiles(request.request.source.files));
			const authoredDigest = parseCaptureInventory(inventory).digest;
			expect(result).toStrictEqual({
				version: {
					ref: { artefactId: binding.artefactId, version: 1 },
					title: "Title",
					versionDescription: "First",
					createdAt: now().toISOString(),
					sha256: authoredDigest,
					files: inventory.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256, mediaType: "text/html" })),
					libraryBundleId: request.bundle.digest,
				},
				successorBinding: {
					...binding,
					generation: result.successorBinding.generation,
					selectedVersion: { artefactId: binding.artefactId, version: 1 },
				},
			});
			expect(gate.consumed).toStrictEqual([{ origin: request.origin, result }]);
			const owned = ownPublication(request, root.identity.storageId, root.modelLimits);
			const stored: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
			expect(stored).toStrictEqual({
				schemaVersion: 1,
				kind: "publish",
				operation: owned.operation,
				requestDigest: owned.requestDigest,
				origin: request.origin,
				binding,
				initialArtefact: request.initialArtefact,
				state: "committed",
				result,
			});
			await expect(root.run((scope) => publisher.publish(request, scope))).resolves.toStrictEqual(result);
			const manifest: unknown = JSON.parse(await readFile(root.artefactPaths(binding.artefactId).manifest, "utf8"));
			expect(manifest).toStrictEqual({
				schemaVersion: 1,
				storageId: root.identity.storageId,
				id: binding.artefactId,
				revision: 1,
				...request.initialArtefact,
				head: result.version.ref,
				versions: [result.version],
				publications: [
					{
						operation: {
							storageId: root.identity.storageId,
							sessionId: "session",
							consumerId: "consumer",
							operationId: request.operationId,
						},
						requestDigest: ownPublication(request, root.identity.storageId, root.modelLimits).requestDigest,
						ref: result.version.ref,
					},
				],
			});
		});
	});

	it("shares concurrent operation identity and replays exactly after newer heads, capture deletion and restart", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate, { now });
			const [first, duplicate] = await Promise.all([
				root.run((scope) => publisher.publish(request, scope)),
				root.run((scope) => publisher.publish(request, scope)),
			]);
			expect(duplicate).toStrictEqual(first);
			const later = nextPublication(request, first);
			const second = await root.run((scope) => publisher.publish(later, scope));
			expect(second.version).toStrictEqual({ ...first.version, ref: { ...first.version.ref, version: 2 } });
			const owned = ownPublication(request, root.identity.storageId, root.modelLimits);
			await rm(root.operationPaths(owned.operation).capture, { recursive: true });
			const restarted = await StoreRoot.open(root.path);
			try {
				const replay = new Publications(restarted, gate, {
					now: () => {
						throw new Error("Must not regenerate metadata");
					},
				});
				await expect(restarted.run((scope) => replay.publish(request, scope))).resolves.toStrictEqual(first);
			} finally {
				await restarted.close();
			}
		});
	});

	it("preserves checked application data support on omission and replays the exact original setting", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate, { now });
			const first = await root.run((scope) => publisher.publish(request, scope));
			const next = nextPublication(request, first);
			const enabled = { ...next, request: { ...next.request, appData: true } };
			const second = await root.run((scope) => publisher.publish(enabled, scope));
			const omitted = nextPublication(request, second);
			const third = await root.run((scope) => publisher.publish(omitted, scope));
			await expect(
				root.run((scope) => publisher.publish({ ...omitted, request: { ...omitted.request, appData: true } }, scope)),
			).rejects.toBeInstanceOf(PublicationConflictError);
			const last = nextPublication(request, third);
			const disabled = { ...last, request: { ...last.request, appData: false } };
			const fourth = await root.run((scope) => publisher.publish(disabled, scope));
			const fifth = await root.run((scope) => publisher.publish(nextPublication(request, fourth), scope));
			expect({
				first: first.version.appData,
				later: [second.version, third.version, fourth.version, fifth.version],
			}).toStrictEqual({
				first: undefined,
				later: [
					{ ...first.version, ref: { ...first.version.ref, version: 2 }, appData: true },
					{ ...first.version, ref: { ...first.version.ref, version: 3 }, appData: true },
					{ ...first.version, ref: { ...first.version.ref, version: 4 }, appData: false },
					{ ...first.version, ref: { ...first.version.ref, version: 5 }, appData: false },
				],
			});
			const restarted = await StoreRoot.open(root.path);
			try {
				const replay = new Publications(restarted, gate);
				await expect(restarted.run((scope) => replay.publish(omitted, scope))).resolves.toStrictEqual(third);
				await expect(restarted.run((scope) => replay.publish(disabled, scope))).resolves.toStrictEqual(fourth);
			} finally {
				await restarted.close();
			}
		});
	});

	it("rejects an inherited application data setting that disagrees with the canonical commit", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const publisher = new Publications(root, new PublicationProtocol(), { now });
			const first = await root.run((scope) => publisher.publish(request, scope));
			const manifest = await root.run((scope) => readReferenceManifest(root, first.version.ref, scope));
			const paths = root.artefactPaths(binding.artefactId);
			const claim = root.allocationPath(first.version.ref);
			const claimBytes = await readFile(claim, "utf8");
			const forged = JSON.stringify({ ...manifest, versions: [{ ...first.version, appData: true }] });
			await writeFile(paths.manifest, forged);
			const next = nextPublication(request, first);
			const owned = ownPublication(next, root.identity.storageId, root.modelLimits);
			await expect(root.run((scope) => publisher.publish(next, scope))).rejects.toBeInstanceOf(StorageRecordError);
			await expect(readFile(paths.manifest, "utf8")).resolves.toStrictEqual(forged);
			await expect(readFile(root.operationPaths(owned.operation).record, "utf8")).rejects.toMatchObject({
				code: "ENOENT",
			});
			await expect(readdir(paths.allocations)).resolves.toStrictEqual([basename(claim)]);
			await expect(readFile(claim, "utf8")).resolves.toStrictEqual(claimBytes);
		});
	});

	it.each(["description", "bytes", "title", "bundle"])(
		"rejects conflicting %s reuse without changing the committed manifest",
		async (change) => {
			await withReferenceStore(async (root) => {
				const request = publicationInput();
				const publisher = new Publications(root, new PublicationProtocol());
				await root.run((scope) => publisher.publish(request, scope));
				const before = await readFile(root.artefactPaths(binding.artefactId).manifest, "utf8");
				const changed = conflictingInput(request, change);
				await expect(root.run((scope) => publisher.publish(changed, scope))).rejects.toStrictEqual(
					new PublicationConflictError("operation"),
				);
				await expect(readFile(root.artefactPaths(binding.artefactId).manifest, "utf8")).resolves.toStrictEqual(before);
			});
		},
	);

	it("checks binding generation independently of a matching global head", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const publisher = new Publications(root, new PublicationProtocol());
			const first = await root.run((scope) => publisher.publish(request, scope));
			const stale = {
				...request,
				operationId: newOperationId(),
				request: { ...request.request, base_version: first.version.ref.version },
			};
			await expect(root.run((scope) => publisher.publish(stale, scope))).rejects.toStrictEqual(
				new PublicationConflictError("generation"),
			);
		});
	});

	it.each([{}, { base_version: 2 }])("treats base %j as an assertion, never an optional CAS bypass", async (base) => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const publisher = new Publications(root, new PublicationProtocol());
			const first = await root.run((scope) => publisher.publish(request, scope));
			const next = nextPublication(request, first);
			const { base_version: _base, ...withoutBase } = next.request;
			const changed = { ...next, request: { ...withoutBase, ...base } };
			await expect(root.run((scope) => publisher.publish(changed, scope))).rejects.toStrictEqual(
				new PublicationConflictError("head"),
			);
		});
	});

	it("preserves a dirty draft and applies a supplied version title", async () => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			const draft = {
				id: "draft_11111111-1111-4111-8111-111111111111",
				directory: "/dirty/draft",
				entryFile: "index.html",
			};
			const gate = new PublicationProtocol();
			gate.binding = decodeBindingSnapshot({ ...binding, draft });
			const publisher = new Publications(root, gate);
			const result = await root.run((scope) =>
				publisher.publish(
					{
						...request,
						request: { ...request.request, title: "New title" },
					},
					scope,
				),
			);
			expect(result.successorBinding).toStrictEqual({
				...binding,
				draft,
				generation: result.successorBinding.generation,
				selectedVersion: result.version.ref,
			});
			expect(result.version.title).toBe("New title");
		});
	});

	it.each([1, 20])("does not count permanent gaps against cap %s, and replays at the cap", async (cap) => {
		await withReferenceStore(async (root) => {
			const request = publicationInput();
			await pMap(
				Array.from({ length: 21 }),
				() => {
					const key = {
						storageId: root.identity.storageId,
						sessionId: "session",
						consumerId: "consumer",
						operationId: newOperationId(),
					};
					return root.run((scope) => new VersionAllocations(root).allocate(binding.artefactId, key, scope));
				},
				{ concurrency: 1 },
			);
			const bounded = await StoreRoot.open(root.path, { modelLimits: { ...root.modelLimits, versions: cap } });
			try {
				const publisher = new Publications(bounded, new PublicationProtocol());
				const { first, last } = await publishVersions(bounded, publisher, request, cap);
				expect({ first: first.version.ref, last: last.version.ref }).toStrictEqual({
					first: { artefactId: binding.artefactId, version: 22 },
					last: { artefactId: binding.artefactId, version: 21 + cap },
				});
				await expect(bounded.run((scope) => publisher.publish(request, scope))).resolves.toStrictEqual(first);
				await expect(
					bounded.run((scope) => publisher.publish(nextPublication(request, last), scope)),
				).rejects.toStrictEqual(new PublicationLimitError(cap));
			} finally {
				await bounded.close();
			}
		});
	});
});
