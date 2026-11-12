import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { BindingCreateConflictError } from "../../src/domain/binding-create.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { ownPublication, PublicationConflictError } from "../../src/domain/publication.ts";
import { attachmentOwner, ReferenceAttachmentConflictError } from "../../src/domain/reference-attachment.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	PublicationNamespace,
	PublicationOperationLimitError,
} from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import type { ReferenceAttachmentNamespace } from "../../src/storage/reference-attachments.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createInput, CreateProtocol } from "./binding-create-fixtures.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import {
	attachmentInput,
	attachmentRecord,
	attachmentSource,
	AttachmentProtocol,
} from "./reference-attachment-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function decomposedAssetIo(logicalName: string, nativeName: string) {
	const nativePath = (path: string): string =>
		basename(path) === nativeName ? join(dirname(path), logicalName) : path;
	return {
		...nodeDraftSourceIo,
		lstat: (path: string) => nodeDraftSourceIo.lstat(nativePath(path)),
		openRead: (path: string) => nodeDraftSourceIo.openRead(nativePath(path)),
		openDirectory: async (path: string) => {
			const reader = await nodeDraftSourceIo.openDirectory(path);
			return {
				...reader,
				readName: async () => {
					const name = await reader.readName();
					return name instanceof Uint8Array && Buffer.from(name).toString("utf8") === logicalName
						? Buffer.from(nativeName)
						: name;
				},
			};
		},
	};
}

function changedStagedBytesIo() {
	let changedPath = "";
	return {
		path: () => changedPath,
		io: {
			...nodeDraftSourceIo,
			openDirectory: async (path: string) => {
				if (!changedPath) {
					changedPath = join(path, "index.html");
					await writeFile(changedPath, "<h1>Modified immutable version</h1>");
				}
				return nodeDraftSourceIo.openDirectory(path);
			},
		},
	};
}

function releaseFailureLocks(root: StoreRoot) {
	return {
		probe: (path: string) => root.locks.probe(path),
		acquire: async (path: string, options: Parameters<typeof root.locks.acquire>[1]) => {
			const lock = await root.locks.acquire(path, options);
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: lock.run.bind(lock),
				close: async () => {
					await lock.close();
					if (path.includes("/binding-")) {
						throw new Error("Native release failed after closing");
					}
				},
			};
		},
	};
}

function reportedRename(reported: boolean) {
	return (from: string, to: string): void => {
		nodeAtomicMetadataIo.rename(from, to);
		if (reported) {
			throw new Error("Rename completed before reporting failure");
		}
	};
}

describe("reference attachments", () => {
	it("forwards reference reads, admission and both writes to one supplied native namespace", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = attachmentInput(source.first.version.ref);
			const native = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			const namespace = {
				read: vi.fn<PublicationNamespace["read"]>(native.read.bind(native)),
				admit: vi.fn<PublicationNamespace["admit"]>(native.admit.bind(native)),
				write: vi.fn<PublicationNamespace["write"]>(native.write.bind(native)),
			};
			const attachments = new ReferenceAttachments(root, new AttachmentProtocol(), {}, namespace);
			const record = await root.run((scope) => attachments.attachRecord(input, scope));
			expect({
				record,
				reads: namespace.read.mock.calls,
				admissions: namespace.admit.mock.calls,
				writes: namespace.write.mock.calls,
			}).toStrictEqual({
				record: await attachmentRecord(root, input),
				reads: Array.from({ length: 4 }, () => [record.operation]),
				admissions: [[record.operation]],
				writes: [
					[{ ...record, state: "reserved" }, expect.any(Object)],
					[record, expect.any(Object), expect.any(Function)],
				],
			});
		});
	});

	it.each([
		{ supplied: false, select: (): undefined => {} },
		{ supplied: true, select: (namespace: ReferenceAttachmentNamespace) => namespace },
	])("validates limits before namespace selection (supplied: $supplied)", async ({ select }) => {
		await withReferenceStore((root) => {
			const namespace = {
				read: vi.fn<PublicationNamespace["read"]>(),
				admit: vi.fn<PublicationNamespace["admit"]>(),
				write: vi.fn<PublicationNamespace["write"]>(),
			};
			expect(
				() =>
					new ReferenceAttachments(
						root,
						new AttachmentProtocol(),
						{ operationLimits: { entries: 0, recordBytes: 1 } },
						select(namespace),
					),
			).toThrow(InputValidationError);
			expect({
				reads: namespace.read.mock.calls,
				admissions: namespace.admit.mock.calls,
				writes: namespace.write.mock.calls,
			}).toStrictEqual({ reads: [], admissions: [], writes: [] });
			return Promise.resolve();
		});
	});

	it("returns detached canonical committed metadata and preserves the original origin on replay", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = attachmentInput(source.first.version.ref);
			const original = structuredClone(input);
			const attachments = new ReferenceAttachments(root, new AttachmentProtocol());
			const pending = root.run((scope) => {
				const call = attachments.attachRecord(input, scope);
				Object.assign(input.request.ref, source.second.version.ref);
				Object.assign(input.origin, { anchorEntryId: "changed" });
				return call;
			});
			const record = await pending;
			const canonical = await attachmentRecord(root, original);
			expect(record).toStrictEqual({ ...canonical, state: "committed", origin: original.origin });
			await writeFile(join(record.result.binding.draft.directory, "index.html"), "dirty destination");
			Object.assign(record.origin, { anchorEntryId: "mutated output" });
			Object.assign(record.result.binding.selectedVersion, { version: 99 });
			await expect(
				root.run((scope) =>
					attachments.attachRecord(
						{
							...original,
							origin: { ...original.origin, anchorEntryId: "later invocation" },
						},
						scope,
					),
				),
			).resolves.toStrictEqual(canonical);
			await expect(readFile(join(canonical.result.binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
				"dirty destination",
			);
		});
	});

	it.each([false, true])(
		"retains canonical metadata through release failure (reported rename failure: %s)",
		async (reported) => {
			await withReferenceStore(async (root) => {
				const source = await attachmentSource(root);
				const input = attachmentInput(source.first.version.ref);
				const admitted = await StoreRoot.open(root.path, { locks: releaseFailureLocks(root) });
				try {
					const attachments = new ReferenceAttachments(admitted, new AttachmentProtocol(), {
						rename: reportedRename(reported),
					});
					const record = await admitted.run((scope) => attachments.attachRecord(input, scope));
					expect(record).toStrictEqual(await attachmentRecord(root, input));
					expect(record.state).toBe("committed");
				} finally {
					await admitted.close();
				}
			});
		},
	);

	it.each(["pi", "consumer"] as const)(
		"clones exact HTML version with fresh %s ownership and unchanged provenance",
		async (feedback) => {
			await withReferenceStore(async (root) => {
				const source = await attachmentSource(root);
				await rm(
					root.operationPaths(ownPublication(source.input, root.identity.storageId, root.modelLimits).operation)
						.capture,
					{ recursive: true },
				);
				const input = attachmentInput(source.first.version.ref, feedback);
				const manifestPath = root.artefactPaths(input.request.ref.artefactId).manifest;
				const before = await readFile(manifestPath, "utf8");
				const gate = new AttachmentProtocol();
				const result = await root.run((scope) => new ReferenceAttachments(root, gate).attach(input, scope));
				const { binding } = result;
				const destinations = {
					pi: { kind: "pi", sessionId: input.origin.sessionId, bindingId: binding.id },
					consumer: {
						kind: "consumer",
						sessionId: input.origin.sessionId,
						bindingId: binding.id,
						consumerId: input.origin.consumerId,
					},
				};
				expect(result).toStrictEqual({
					binding: {
						id: binding.id,
						artefactId: input.request.ref.artefactId,
						generation: binding.generation,
						selectedVersion: input.request.ref,
						draft: {
							id: binding.draft.id,
							directory: join(root.paths.drafts, binding.draft.id, "files"),
							entryFile: source.entry,
							sourceVersion: input.request.ref,
						},
						feedback: destinations[feedback],
					},
				});
				expect(binding.id).not.toBe(source.first.successorBinding.id);
				expect(binding.generation).not.toBe(source.first.successorBinding.generation);
				const record = await attachmentRecord(root, input);
				const collected = await root.run((scope) =>
					new Drafts(root).collect({ id: binding.draft.id, owner: attachmentOwner(record) }, scope),
				);
				const metadata: unknown = JSON.parse(
					await readFile(join(root.paths.drafts, binding.draft.id, "metadata.json"), "utf8"),
				);
				expect({
					files: OwnedFiles.filesOf(collected),
					manifest: await readFile(manifestPath, "utf8"),
					consumed: gate.consumed,
					metadata,
				}).toStrictEqual({
					files: OwnedFiles.filesOf(new OwnedFiles(source.files)),
					manifest: before,
					consumed: [{ origin: input.origin, result }],
					metadata: {
						schemaVersion: 1,
						storageId: root.identity.storageId,
						id: binding.draft.id,
						owner: {
							artefactId: binding.artefactId,
							bindingId: binding.id,
							generation: binding.generation,
							sessionId: input.origin.sessionId,
							workspaceId: input.workspaceId,
						},
						format: "html",
						sourceVersion: input.request.ref,
					},
				});
			});
		},
	);

	it("attaches a logical NFC asset with native NFD enumeration and preserves edits on committed replay", async () => {
		await withReferenceStore(async (root) => {
			const logicalName = "café.svg";
			const nativeName = "cafe\u0301.svg";
			const data = new Uint8Array([0, 255, 1, 128]);
			const original = publicationInput();
			const source = await root.run((scope) =>
				new Publications(root, new PublicationProtocol()).publish(
					{
						...original,
						request: {
							...original.request,
							source: {
								kind: "files",
								files: [
									{ path: "index.html", content: { kind: "utf8", text: "<h1>Native asset</h1>" } },
									{ path: logicalName, content: { kind: "bytes", data } },
								],
							},
						},
					},
					scope,
				),
			);
			const sourceIo = decomposedAssetIo(logicalName, nativeName);
			const input = attachmentInput(source.version.ref);
			const gate = new AttachmentProtocol();
			const attachments = new ReferenceAttachments(root, gate, { drafts: { sourceIo } });
			const result = await root.run((scope) => attachments.attach(input, scope));
			const { binding } = result;
			expect(result).toStrictEqual({
				binding: {
					id: binding.id,
					artefactId: input.request.ref.artefactId,
					generation: binding.generation,
					selectedVersion: input.request.ref,
					draft: {
						id: binding.draft.id,
						directory: join(root.paths.drafts, binding.draft.id, "files"),
						entryFile: "index.html",
						sourceVersion: input.request.ref,
					},
					feedback: { kind: "pi", sessionId: input.origin.sessionId, bindingId: binding.id },
				},
			});
			const copiedAsset = new Uint8Array(await readFile(join(binding.draft.directory, logicalName)));
			expect({
				asset: copiedAsset,
				entry: await readFile(join(binding.draft.directory, "index.html"), "utf8"),
			}).toStrictEqual({ asset: data, entry: "<h1>Native asset</h1>" });
			const edited = new Uint8Array([128, 1, 255, 0]);
			await writeFile(join(binding.draft.directory, logicalName), edited);
			const replay = await root.run((scope) =>
				new ReferenceAttachments(root, gate, { drafts: { sourceIo } }).attach(input, scope),
			);
			const replayedAsset = new Uint8Array(await readFile(join(binding.draft.directory, logicalName)));
			expect({
				replay,
				asset: replayedAsset,
				consumed: gate.consumed,
			}).toStrictEqual({ replay: result, asset: edited, consumed: [{ origin: input.origin, result }] });
		});
	});

	it("rejects stable staged bytes that disagree with the reserved published inventory", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = attachmentInput(source.first.version.ref);
			const gate = new AttachmentProtocol();
			const changed = changedStagedBytesIo();
			const failure = await root
				.run((scope) => new ReferenceAttachments(root, gate, { drafts: { sourceIo: changed.io } }).attach(input, scope))
				.catch((error: unknown) => error);
			expect(failure).toStrictEqual(new TreeVerificationError(changed.path()));
			const record = await attachmentRecord(root, input);
			expect({ state: record.state, drafts: await readdir(root.paths.drafts), consumed: gate.consumed }).toStrictEqual({
				state: "reserved",
				drafts: [],
				consumed: [],
			});
		});
	});

	it("shares one reservation concurrently and replays after restart without recopying edited committed drafts", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = attachmentInput(source.first.version.ref);
			const gate = new AttachmentProtocol();
			const [first, second] = await root.run((scope) =>
				Promise.all([
					new ReferenceAttachments(root, gate).attach(input, scope),
					new ReferenceAttachments(root, gate).attach(input, scope),
				]),
			);
			expect(second).toStrictEqual(first);
			await writeFile(join(first.binding.draft.directory, "index.html"), "dirty draft");
			const other = await root.run((scope) =>
				new ReferenceAttachments(root, gate).attach({ ...input, operationId: newOperationId() }, scope),
			);
			expect(other.binding.draft.id).not.toBe(first.binding.draft.id);
			expect(other.binding.id).not.toBe(first.binding.id);
			expect(other.binding.generation).not.toBe(first.binding.generation);
			const reopened = await StoreRoot.open(root.path);
			try {
				gate.active = false;
				await expect(
					reopened.run((scope) =>
						new ReferenceAttachments(reopened, gate).attach(
							{ ...input, origin: { ...input.origin, anchorEntryId: "different" } },
							scope,
						),
					),
				).resolves.toStrictEqual(first);
			} finally {
				await reopened.close();
			}
			const draftNames = await readdir(root.paths.drafts);
			expect({
				edited: await readFile(join(first.binding.draft.directory, "index.html"), "utf8"),
				independent: await readFile(join(other.binding.draft.directory, "index.html"), "utf8"),
				drafts: draftNames.toSorted(),
			}).toStrictEqual({
				edited: "dirty draft",
				independent: "<h1>Original immutable version</h1>",
				drafts: [first.binding.draft.id, other.binding.draft.id].toSorted(),
			});
		});
	});

	it.each(["ref", "feedback", "workspace"] as const)(
		"rejects conflicting %s without changing the binding",
		async (change) => {
			await withReferenceStore(async (root) => {
				const source = await attachmentSource(root);
				const input = attachmentInput(source.first.version.ref);
				const attachments = new ReferenceAttachments(root, new AttachmentProtocol());
				await root.run((scope) => attachments.attach(input, scope));
				const record = await attachmentRecord(root, input);
				const changes = {
					ref: { ...input, request: { ...input.request, ref: source.second.version.ref } },
					feedback: { ...input, request: { ...input.request, feedback: "consumer" } },
					workspace: { ...input, workspaceId: "different" },
				};
				await expect(root.run((scope) => attachments.attach(changes[change], scope))).rejects.toStrictEqual(
					new ReferenceAttachmentConflictError("operation"),
				);
				await expect(attachmentRecord(root, input)).resolves.toStrictEqual(record);
			});
		},
	);

	it.each(["copy", "invalid-ref", "session", "workspace", "feedback"] as const)(
		"rejects invalid %s before reserving",
		async (change) => {
			await withReferenceStore(async (root) => {
				const source = await attachmentSource(root);
				const input = attachmentInput(source.first.version.ref);
				const before = await readdir(root.path, { recursive: true });
				const changes = {
					copy: { ...input, request: { ...input.request, mode: "copy" } },
					"invalid-ref": { ...input, request: { ...input.request, ref: { ...input.request.ref, version: 0 } } },
					session: { ...input, origin: { ...input.origin, sessionId: "bad\u007F" } },
					workspace: { ...input, workspaceId: "bad\u007F" },
					feedback: { ...input, request: { ...input.request, feedback: "old-owner" } },
				};
				await expect(
					root.run((scope) => new ReferenceAttachments(root, new AttachmentProtocol()).attach(changes[change], scope)),
				).rejects.toBeInstanceOf(InputValidationError);
				const after = await readdir(root.path, { recursive: true });
				expect(after.toSorted()).toStrictEqual(before.toSorted());
			});
		},
	);

	it.each(["create-first", "publish-first", "attach-create", "attach-publish"] as const)(
		"rejects cross-method reuse: %s",
		async (order) => {
			await withReferenceStore(async (root) => {
				const source = await attachmentSource(root);
				const input = attachmentInput(source.first.version.ref);
				const creates = new BindingCreates(root, new CreateProtocol());
				const publicationGate = new PublicationProtocol();
				publicationGate.binding = source.second.successorBinding;
				const publications = new Publications(root, publicationGate);
				const attachments = new ReferenceAttachments(root, new AttachmentProtocol());
				const create = {
					...createInput(),
					operationId: input.operationId,
					origin: { ...input.origin, anchorEntryId: "anchor" },
				};
				const publish = {
					...publicationInput(),
					operationId: input.operationId,
					origin: {
						...publicationInput().origin,
						sessionId: input.origin.sessionId,
						consumerId: input.origin.consumerId,
					},
				};
				// Reserve publication under its original binding's session, matching the attachment's scope instead.
				const publishInput = {
					...input,
					origin: { sessionId: "session", consumerId: "consumer", anchorEntryId: "attached-anchor" },
				};
				const samePublish = { ...nextPublication(publicationInput(), source.second), operationId: input.operationId };
				const actions = {
					"create-first": {
						first: () => root.run((scope) => creates.create(create, scope)),
						second: () => root.run((scope) => attachments.attach(input, scope)),
						error: new ReferenceAttachmentConflictError("operation"),
					},
					"publish-first": {
						first: () =>
							root.run((scope) =>
								publications.publish(
									{
										...samePublish,
										request: { ...samePublish.request, base_version: source.second.version.ref.version },
									},
									scope,
								),
							),
						second: () => root.run((scope) => attachments.attach(publishInput, scope)),
						error: new ReferenceAttachmentConflictError("operation"),
					},
					"attach-create": {
						first: () => root.run((scope) => attachments.attach(input, scope)),
						second: () => root.run((scope) => creates.create(create, scope)),
						error: new BindingCreateConflictError("operation"),
					},
					"attach-publish": {
						first: () => root.run((scope) => attachments.attach(input, scope)),
						second: () => root.run((scope) => publications.publish(publish, scope)),
						error: new PublicationConflictError("operation"),
					},
				};
				await actions[order].first();
				await expect(actions[order].second()).rejects.toStrictEqual(actions[order].error);
			});
		},
	);

	it("does not treat conservative retention as a reservation when the operation record was never installed", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = attachmentInput(source.first.version.ref);
			const gate = new AttachmentProtocol();
			const recordIo = {
				...nodeAtomicFileIo,
				rename: () => Promise.reject(new Error("Before reservation installation")),
			};
			await expect(
				root.run((scope) => new ReferenceAttachments(root, gate, { recordIo }).attach(input, scope)),
			).rejects.toBeInstanceOf(AtomicFileError);
			const changed = { ...input, request: { ...input.request, ref: source.second.version.ref } };
			const result = await root.run((scope) => new ReferenceAttachments(root, gate).attach(changed, scope));
			const record = await attachmentRecord(root, changed);
			expect({ state: record.state, selected: result.binding.selectedVersion, consumed: gate.consumed }).toStrictEqual({
				state: "committed",
				selected: changed.request.ref,
				consumed: [{ origin: input.origin, result }],
			});
		});
	});

	it("uses shared capacity and keeps publication inspection scoped in a mixed namespace", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = attachmentInput(source.first.version.ref);
			const options = { operationLimits: { entries: 7, recordBytes: 1_048_576 } };
			const attachments = new ReferenceAttachments(root, new AttachmentProtocol(), options);
			const result = await root.run((scope) => attachments.attach(input, scope));
			await expect(
				root.run((scope) => attachments.attach({ ...input, operationId: newOperationId() }, scope)),
			).rejects.toStrictEqual(new PublicationOperationLimitError("entries", 7));
			const publications = new Publications(root, new PublicationProtocol(), options);
			const originScope = { sessionId: input.origin.sessionId, consumerId: input.origin.consumerId };
			await expect(
				root.run((scope) => publications.operation(originScope, input.operationId, scope)),
			).rejects.toStrictEqual(new PublicationConflictError("operation"));
			await expect(root.run((scope) => publications.operations(originScope, {}, scope))).resolves.toStrictEqual({
				items: [],
			});
			const record = await attachmentRecord(root, input);
			expect({ record, name: basename(root.operationPaths(record.operation).record) }).toStrictEqual({
				record: { ...record, state: "committed", workspaceId: input.workspaceId, request: input.request, result },
				name: basename(root.operationPaths(record.operation).record),
			});
		});
	});
});
