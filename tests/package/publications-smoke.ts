import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, DraftSnapshot } from "../../src/api/types.ts";
import { ownBindingCheckout } from "../../src/domain/binding-checkout.ts";
import { ownBindingCreate } from "../../src/domain/binding-create.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { ownCopyAttachment, ownDraftCopyAttachment } from "../../src/domain/copy-attachment.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import {
	decodePublicationRecord,
	ownDraftPublication,
	ownPublication,
	publicationRecordId,
	PublicationConflictError,
	PublicationFailedError,
} from "../../src/domain/publication.ts";
import { ownReferenceAttachment } from "../../src/domain/reference-attachment.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { PiActiveBranchBindingProjection } from "../../src/pi/active-branch-binding-projection.ts";
import type { PiRegistryBranch } from "../../src/pi/registry-append.ts";
import { bindingMutationRecordId, referenceType } from "../../src/pi/registry-reference.ts";
import type { BindingMutationKind, PiRegistryReference } from "../../src/pi/registry-reference.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import type { CommittedBindingOperation } from "../../src/service/binding-operation-reads.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { PublicationConnection } from "../../src/storage/publication-connection.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { PublicationGate } from "../../src/storage/publications.ts";
import { PublishedReads } from "../../src/storage/published-reads.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [directory] = process.argv.slice(2);
const artefact = parseIdentifier("artefact", "artefact_11111111-1111-4111-8111-111111111111");
const binding = parseIdentifier("binding", "binding_11111111-1111-4111-8111-111111111111");
const generation = parseIdentifier("generation", "generation_11111111-1111-4111-8111-111111111111");
if (directory === undefined || !artefact.ok || !binding.ok || !generation.ok) {
	throw new Error("Expected storage and valid fixture identifiers");
}
const root = await StoreRoot.open(join(directory, "publications"));
let currentBinding: BindingSnapshot = {
	id: binding.value,
	artefactId: artefact.value,
	generation: generation.value,
	feedback: { kind: "pi", sessionId: "packed", bindingId: binding.value },
};
const libraries = [{ path: "runtime.js", content: { kind: "utf8", text: "export {};" } }];
const inventory = OwnedFiles.inventoryOf(new OwnedFiles(libraries));
const input = {
	operationId: newOperationId(),
	origin: {
		sessionId: "packed",
		consumerId: "smoke",
		anchorEntryId: "packed-anchor",
		bindingId: binding.value,
		bindingGeneration: generation.value,
	},
	request: {
		bindingId: binding.value,
		expectedBindingGeneration: generation.value,
		versionDescription: "First",
		source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "offline publication" } }] },
	},
	initialArtefact: {
		format: "html",
		title: "Packed",
		description: "Offline smoke",
		workspaceId: "packed",
		sessionId: "packed",
	},
	bundle: { files: libraries, digest: parseCaptureInventory(inventory).digest },
};
const gate: PublicationGate = {
	eligible: (candidate) =>
		candidate.origin.sessionId === "packed" && candidate.origin.anchorEntryId === "packed-anchor",
	validate: (origin): BindingSnapshot | undefined => {
		if (
			origin.anchorEntryId !== "packed-anchor" ||
			origin.bindingId !== currentBinding.id ||
			origin.bindingGeneration !== currentBinding.generation
		) {
			return undefined;
		}
		return structuredClone(currentBinding);
	},
	consume: (_origin, result) => {
		currentBinding = result.successorBinding;
	},
};
try {
	{
		await using connection = await PublicationConnection.open(root.managedDirectory("temporary"), root.identity);
		assert.deepStrictEqual(await connection.versions({ artefactId: artefact.value }), { items: [] });
	}
	const publisher = new Publications(root, gate);
	const result = await root.run((scope) => publisher.publish(input, scope));
	assert.deepStrictEqual(currentBinding, result.successorBinding);
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	await rm(root.operationPaths(owned.operation).capture, { recursive: true });
	await root.close();
	const restarted = await StoreRoot.open(root.path);
	try {
		assert.deepStrictEqual(
			await restarted.run((scope) => new Publications(restarted, gate).publish(input, scope)),
			result,
		);
		const recovered = new Publications(restarted, gate);
		const operationScope = { sessionId: "packed", consumerId: "smoke" };
		const inspection = {
			kind: "publish",
			operationId: input.operationId,
			origin: input.origin,
			requestDigest: owned.requestDigest,
			recordId: publicationRecordId(owned.operation),
			status: "committed",
			result,
		};
		assert.deepStrictEqual(
			await restarted.run((scope) => recovered.operation(operationScope, input.operationId, scope)),
			inspection,
		);
		assert.deepStrictEqual(await restarted.run((scope) => recovered.operations(operationScope, {}, scope)), {
			items: [inspection],
		});
		assert.deepStrictEqual(
			await restarted.run((scope) => recovered.reconcile(operationScope, input.operationId, scope)),
			inspection,
		);
		const read = await restarted.run((scope) => new PublishedReads(restarted).read({ ref: result.version.ref }, scope));
		assert.deepStrictEqual(read, {
			version: result.version,
			files: [{ info: result.version.files[0], data: new TextEncoder().encode("offline publication") }],
			truncated: false,
		});
		const stale = {
			...input,
			operationId: newOperationId(),
			origin: { ...input.origin, bindingGeneration: result.successorBinding.generation },
			request: { ...input.request, expectedBindingGeneration: result.successorBinding.generation },
		};
		await assert.rejects(
			restarted.run((scope) => recovered.publish(stale, scope)),
			new PublicationConflictError("head"),
		);
		const staleOwned = ownPublication(stale, restarted.identity.storageId, restarted.modelLimits);
		const failure = {
			code: "conflict" as const,
			message: "Publication base version does not match the artefact head",
			retryable: false as const,
			operationId: stale.operationId,
		};
		const failed = {
			kind: "publish",
			operationId: stale.operationId,
			origin: stale.origin,
			requestDigest: staleOwned.requestDigest,
			recordId: publicationRecordId(staleOwned.operation),
			status: "failed",
			error: failure,
		};
		assert.deepStrictEqual(
			await restarted.run((scope) => recovered.operation(operationScope, stale.operationId, scope)),
			failed,
		);
		assert.deepStrictEqual(
			await restarted.run((scope) => recovered.operations(operationScope, { status: "failed" }, scope)),
			{ items: [failed] },
		);
		await assert.rejects(
			restarted.run((scope) => recovered.publish(stale, scope)),
			new PublicationFailedError(failure),
		);
		const resumable = {
			...stale,
			operationId: newOperationId(),
			request: { ...stale.request, base_version: result.version.ref.version },
		};
		await assert.rejects(
			restarted.run((scope) =>
				new Publications(restarted, gate, {
					rename: () => {
						throw new Error("Interrupted packed publication before commit");
					},
				}).publish(resumable, scope),
			),
			AtomicFileError,
		);
		const resumableOwned = ownPublication(resumable, restarted.identity.storageId, restarted.modelLimits);
		const raw: unknown = JSON.parse(await readFile(restarted.operationPaths(resumableOwned.operation).record, "utf8"));
		const reserved = decodePublicationRecord(raw, resumableOwned.operation, restarted.modelLimits);
		assert.deepStrictEqual(
			await restarted.run((scope) => recovered.reconcile(operationScope, resumable.operationId, scope)),
			{
				kind: "publish",
				operationId: resumable.operationId,
				origin: reserved.origin,
				requestDigest: reserved.requestDigest,
				recordId: publicationRecordId(reserved.operation),
				status: "committed",
				result: reserved.result,
			},
		);
		assert.deepStrictEqual(currentBinding, reserved.result.successorBinding);
		const drafts = new Drafts(restarted);
		const owner = {
			artefactId: currentBinding.artefactId,
			bindingId: currentBinding.id,
			generation: currentBinding.generation,
			sessionId: "packed",
			workspaceId: "packed",
		};
		const draft = await restarted.run((scope) => drafts.create({ owner, format: "html" }, scope));
		await writeFile(join(draft.directory, draft.entryFile), "offline draft");
		const collected = await restarted.run((scope) => drafts.collect({ id: draft.id, owner }, scope));
		assert.deepStrictEqual(
			OwnedFiles.filesOf(collected),
			OwnedFiles.filesOf(new OwnedFiles([{ path: "index.html", content: { kind: "utf8", text: "offline draft" } }])),
		);
		const clone = Promise.withResolvers<DraftSnapshot>();
		void Promise.allSettled([clone.promise]);
		await restarted.run((scope) => {
			void drafts.cloneVersion({ owner, ref: result.version.ref }, scope).then(clone.resolve, clone.reject);
			return Promise.resolve();
		});
		const cloned = await clone.promise;
		assert.deepStrictEqual(await restarted.run((scope) => drafts.reopen({ id: cloned.id, owner }, scope)), cloned);
		const clonedFiles = await restarted.run((scope) => drafts.collect({ id: cloned.id, owner }, scope));
		const expectedClonedFiles = new OwnedFiles(
			read.files.map(({ info, data }) => ({ path: info.path, content: { kind: "bytes", data } })),
		);
		assert.deepStrictEqual(OwnedFiles.filesOf(clonedFiles), OwnedFiles.filesOf(expectedClonedFiles));
		assert.deepStrictEqual(cloned.sourceVersion, result.version.ref);
		assert.strictEqual(await readFile(join(draft.directory, draft.entryFile), "utf8"), "offline draft");
		currentBinding = { ...currentBinding, draft };
		const draftInput = {
			...input,
			operationId: newOperationId(),
			origin: { ...input.origin, bindingGeneration: currentBinding.generation },
			request: {
				...input.request,
				expectedBindingGeneration: currentBinding.generation,
				base_version: reserved.result.version.ref.version,
				source: { kind: "draft", draftId: draft.id },
			},
		};
		const draftPublication = await restarted.run((scope) => recovered.publishDraft(draftInput, scope));
		await writeFile(join(draft.directory, draft.entryFile), "edited after draft publication");
		assert.deepStrictEqual(await restarted.run((scope) => recovered.publishDraft(draftInput, scope)), draftPublication);
		const draftRead = await restarted.run((scope) =>
			new PublishedReads(restarted).read({ ref: draftPublication.version.ref }, scope),
		);
		assert.strictEqual(new TextDecoder().decode(draftRead.files[0]?.data), "offline draft");

		const create = {
			operationId: newOperationId(),
			origin: { ...operationScope, anchorEntryId: "packed-anchor" },
			workspaceId: "packed",
			request: { format: "html", title: "Created", description: "Packed create", feedback: "consumer" },
		};
		const createGate = { validate: () => true, consume: () => {} };
		const created = await restarted.run((scope) => new BindingCreates(restarted, createGate).create(create, scope));
		assert.strictEqual(
			await readFile(join(created.binding.draft.directory, created.binding.draft.entryFile), "utf8"),
			"",
		);
		await writeFile(
			join(created.binding.draft.directory, "index.html"),
			"<!doctype html><title>Unpublished</title><p>Dirty entry</p>",
		);
		await writeFile(join(created.binding.draft.directory, "binary.bin"), new Uint8Array([0, 255, 128]));
		const inspected = await restarted.run((scope) => drafts.inspect({ id: created.binding.draft.id }, scope));
		const draftCopyInput = {
			operationId: newOperationId(),
			origin: { sessionId: "inherited-session", consumerId: "inherited-consumer", anchorEntryId: "inherited-anchor" },
			workspaceId: "inherited-workspace",
			request: {
				mode: "copy",
				feedback: "consumer",
				source: {
					kind: "draft",
					id: inspected.draft.id,
					birthOwner: inspected.birthOwner,
					format: inspected.format,
					title: "Inherited",
					description: "Checked unpublished contents",
				},
			},
		};
		const draftCopied = await restarted.run((scope) =>
			new CopyAttachments(restarted, createGate).attachDraft(draftCopyInput, scope),
		);
		assert.notStrictEqual(draftCopied.binding.artefactId, created.binding.artefactId);
		assert.notStrictEqual(draftCopied.binding.generation, created.binding.generation);
		assert.deepStrictEqual(
			{ selected: draftCopied.binding.selectedVersion, source: draftCopied.binding.draft.sourceVersion },
			{ selected: undefined, source: undefined },
		);
		assert.deepStrictEqual(draftCopied.binding.feedback, {
			kind: "consumer",
			sessionId: "inherited-session",
			consumerId: "inherited-consumer",
			bindingId: draftCopied.binding.id,
		});
		assert.strictEqual(
			await readFile(join(draftCopied.binding.draft.directory, "index.html"), "utf8"),
			"<!doctype html><title>Unpublished</title><p>Dirty entry</p>",
		);
		assert.deepStrictEqual(
			await readFile(join(draftCopied.binding.draft.directory, "binary.bin")),
			Buffer.from([0, 255, 128]),
		);
		assert.strictEqual(
			await readFile(join(created.binding.draft.directory, "index.html"), "utf8"),
			"<!doctype html><title>Unpublished</title><p>Dirty entry</p>",
		);
		await writeFile(join(draftCopied.binding.draft.directory, "index.html"), "edited unpublished copy");
		const attach = {
			operationId: newOperationId(),
			origin: { sessionId: "attached", consumerId: "attached-consumer", anchorEntryId: "attached-anchor" },
			workspaceId: "attached-workspace",
			request: { mode: "reference", ref: result.version.ref, feedback: "consumer" },
		};
		const attachmentGate = { validate: () => true, consume: () => {} };
		const attached = await restarted.run((scope) =>
			new ReferenceAttachments(restarted, attachmentGate).attach(attach, scope),
		);
		assert.deepStrictEqual(attached.binding.selectedVersion, result.version.ref);
		assert.deepStrictEqual(attached.binding.draft.sourceVersion, result.version.ref);
		assert.deepStrictEqual(attached.binding.feedback, {
			kind: "consumer",
			sessionId: "attached",
			bindingId: attached.binding.id,
			consumerId: "attached-consumer",
		});
		assert.notStrictEqual(attached.binding.id, currentBinding.id);
		assert.strictEqual(
			await readFile(join(attached.binding.draft.directory, "index.html"), "utf8"),
			"offline publication",
		);
		await writeFile(join(attached.binding.draft.directory, "index.html"), "edited attached draft");
		const checkout = {
			operationId: newOperationId(),
			origin: {
				sessionId: "attached",
				consumerId: "checkout-caller",
				anchorEntryId: "checkout-anchor",
				bindingId: attached.binding.id,
				bindingGeneration: attached.binding.generation,
			},
			workspaceId: "current-workspace",
			request: {
				bindingId: attached.binding.id,
				expectedBindingGeneration: attached.binding.generation,
				ref: result.version.ref,
			},
		};
		const checkedRecord = await restarted.run((scope) =>
			new BindingCheckouts(restarted, {
				eligible: (candidate) =>
					candidate.origin.sessionId === "attached" && candidate.origin.anchorEntryId === "checkout-anchor",
				validate: () => attached.binding,
				consume: () => {},
			}).checkout(checkout, scope),
		);
		const checked = checkedRecord.result;
		assert.deepStrictEqual(checked.binding.feedback, attached.binding.feedback);
		assert.strictEqual(checked.binding.id, attached.binding.id);
		assert.strictEqual(checked.binding.artefactId, attached.binding.artefactId);
		assert.notStrictEqual(checked.binding.generation, attached.binding.generation);
		assert.notStrictEqual(checked.binding.draft.id, attached.binding.draft.id);
		assert.strictEqual(
			await readFile(join(checked.binding.draft.directory, "index.html"), "utf8"),
			"offline publication",
		);
		await writeFile(join(checked.binding.draft.directory, "index.html"), "edited checkout draft");
		const copyInput = { ...attach, operationId: newOperationId(), request: { ...attach.request, mode: "copy" } };
		const copied = await restarted.run((scope) =>
			new CopyAttachments(restarted, attachmentGate).attach(copyInput, scope),
		);
		assert.notStrictEqual(copied.binding.artefactId, result.version.ref.artefactId);
		assert.deepStrictEqual(
			{
				selectedVersion: "selectedVersion" in copied.binding,
				sourceVersion: "sourceVersion" in copied.binding.draft,
			},
			{ selectedVersion: false, sourceVersion: false },
		);
		assert.deepStrictEqual(copied.initialArtefact, {
			...input.initialArtefact,
			sessionId: "attached",
			workspaceId: "attached-workspace",
		});
		assert.strictEqual(
			await readFile(join(copied.binding.draft.directory, "index.html"), "utf8"),
			"offline publication",
		);
		await writeFile(join(copied.binding.draft.directory, "index.html"), "edited copied draft");
		const createRestart = await StoreRoot.open(restarted.path);
		try {
			const bindingReads = new BindingOperationReads(createRestart, new Publications(createRestart, gate));
			const verifyBindingOperation = async (
				ownedInput: Pick<CommittedBindingOperation, "operation" | "origin" | "requestDigest">,
				facts: Omit<CommittedBindingOperation, "operation" | "origin" | "requestDigest">,
			): Promise<void> => {
				const { operation, origin, requestDigest } = ownedInput;
				assert.deepStrictEqual(
					await createRestart.run((scope) => bindingReads.read({ operation, kind: facts.kind }, scope)),
					{ operation, origin, requestDigest, ...facts },
				);
			};
			await verifyBindingOperation(owned, {
				kind: "publish",
				successorBinding: result.successorBinding,
				expectedBindingGeneration: input.request.expectedBindingGeneration,
			});
			await verifyBindingOperation(
				ownDraftPublication(draftInput, createRestart.identity.storageId, createRestart.modelLimits),
				{
					kind: "publish",
					successorBinding: draftPublication.successorBinding,
					expectedBindingGeneration: draftInput.request.expectedBindingGeneration,
				},
			);
			await verifyBindingOperation(ownBindingCreate(create, createRestart.identity.storageId), {
				kind: "create",
				successorBinding: created.binding,
				initialArtefact: created.initialArtefact,
			});
			await verifyBindingOperation(ownReferenceAttachment(attach, createRestart.identity.storageId), {
				kind: "attach",
				successorBinding: attached.binding,
			});
			await verifyBindingOperation(ownCopyAttachment(copyInput, createRestart.identity.storageId), {
				kind: "attach",
				successorBinding: copied.binding,
				initialArtefact: copied.initialArtefact,
			});
			await verifyBindingOperation(ownDraftCopyAttachment(draftCopyInput, createRestart.identity.storageId), {
				kind: "attach",
				successorBinding: draftCopied.binding,
				initialArtefact: draftCopied.initialArtefact,
			});
			await verifyBindingOperation(ownBindingCheckout(checkout, createRestart.identity.storageId), {
				kind: "checkout",
				successorBinding: checked.binding,
				expectedBindingGeneration: checkout.request.expectedBindingGeneration,
			});
			const rootParent: unknown = JSON.parse("null");
			assert.ok(rootParent === null);
			const entries: PiRegistryBranch["entries"][number][] = [];
			const appendAnchor = (id: string): void => {
				entries.push({ id, parentId: entries.at(-1)?.id ?? rootParent, type: "message" });
			};
			const appendReference = (id: string, kind: BindingMutationKind, operation: OperationKey): PiRegistryReference => {
				const reference: PiRegistryReference = {
					schemaVersion: 1,
					kind,
					operation,
					recordId: bindingMutationRecordId(kind, operation),
				};
				entries.push({
					id,
					parentId: entries.at(-1)?.id ?? rootParent,
					type: "custom",
					customType: referenceType(reference),
					data: reference,
				});
				return reference;
			};
			appendAnchor("packed-anchor");
			const createdReference = appendReference(
				"created",
				"create",
				ownBindingCreate(create, createRestart.identity.storageId).operation,
			);
			appendAnchor("inherited-anchor");
			const privateReference = appendReference(
				"private-copy",
				"attach",
				ownDraftCopyAttachment(draftCopyInput, createRestart.identity.storageId).operation,
			);
			appendAnchor("attached-anchor");
			appendReference("attached", "attach", ownReferenceAttachment(attach, createRestart.identity.storageId).operation);
			const copiedReference = appendReference(
				"copied",
				"attach",
				ownCopyAttachment(copyInput, createRestart.identity.storageId).operation,
			);
			appendAnchor("checkout-anchor");
			const checkedReference = appendReference(
				"checked",
				"checkout",
				ownBindingCheckout(checkout, createRestart.identity.storageId).operation,
			);
			assert.deepStrictEqual(
				await createRestart.run((scope) =>
					new PiActiveBranchBindingProjection(createRestart, bindingReads).project(
						{ sessionId: "attached", leafId: "checked", entries },
						scope,
					),
				),
				{
					sessionId: "attached",
					leafId: "checked",
					bindings: [
						{ binding: checked.binding, entryId: "checked", reference: checkedReference },
						{
							binding: copied.binding,
							entryId: "copied",
							reference: copiedReference,
							initialArtefact: copied.initialArtefact,
						},
					],
					inheritedSources: [
						{
							binding: created.binding,
							entryId: "created",
							reference: createdReference,
							initialArtefact: created.initialArtefact,
						},
						{
							binding: draftCopied.binding,
							entryId: "private-copy",
							reference: privateReference,
							initialArtefact: draftCopied.initialArtefact,
						},
					],
				},
			);
			assert.deepStrictEqual(
				await createRestart.run((scope) =>
					new CopyAttachments(createRestart, { validate: () => false, consume: () => {} }).attachDraft(
						draftCopyInput,
						scope,
					),
				),
				draftCopied,
			);
			assert.strictEqual(
				await readFile(join(draftCopied.binding.draft.directory, "index.html"), "utf8"),
				"edited unpublished copy",
			);
			assert.deepStrictEqual(
				await createRestart.run((scope) => new BindingCreates(createRestart, createGate).create(create, scope)),
				created,
			);
			assert.deepStrictEqual(
				await createRestart.run((scope) =>
					new ReferenceAttachments(createRestart, { validate: () => false, consume: () => {} }).attach(attach, scope),
				),
				attached,
			);
			assert.strictEqual(
				await readFile(join(attached.binding.draft.directory, "index.html"), "utf8"),
				"edited attached draft",
			);
			assert.deepStrictEqual(
				await createRestart.run((scope) =>
					new BindingCheckouts(createRestart, {
						eligible: () => false,
						validate: (): undefined => {},
						consume: () => {},
					}).checkout(checkout, scope),
				),
				checkedRecord,
			);
			assert.strictEqual(
				await readFile(join(checked.binding.draft.directory, "index.html"), "utf8"),
				"edited checkout draft",
			);
			assert.deepStrictEqual(
				await createRestart.run((scope) =>
					new CopyAttachments(createRestart, {
						validate: () => false,
						consume: () => {},
					}).attach(copyInput, scope),
				),
				copied,
			);
			assert.strictEqual(
				await readFile(join(copied.binding.draft.directory, "index.html"), "utf8"),
				"edited copied draft",
			);
		} finally {
			await createRestart.close();
		}
		console.log(
			JSON.stringify({
				version: result.version.ref.version,
				source: new TextDecoder().decode(read.files[0]?.data),
				replay: true,
				captureIndependent: true,
				activeBranchProjection: true,
				bindingOperationReads: ["create", "reference", "copy", "private-copy", "checkout", "publish", "draft-publish"],
				create: { entryFile: created.binding.draft.entryFile, feedback: created.binding.feedback.kind, replay: true },
				attachment: {
					entryFile: attached.binding.draft.entryFile,
					feedback: attached.binding.feedback.kind,
					selectedVersion: attached.binding.selectedVersion.version,
					replay: true,
					edited: true,
				},
				checkout: {
					selectedVersion: checked.binding.selectedVersion.version,
					fixedRoute: true,
					independentDraft: true,
					replay: true,
				},
				copy: { unpublished: true, independentLineage: true, replay: true, edited: true },
				draftCopy: { unpublished: true, sourceUnchanged: true, replay: true, edited: true },
				drafts: { entryFile: draft.entryFile, source: "offline draft", clonedVersion: cloned.sourceVersion?.version },
			}),
		);
	} finally {
		await restarted.close();
	}
} finally {
	await root.close();
}
