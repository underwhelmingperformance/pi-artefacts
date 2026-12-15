import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingReceipt, RegistryStatus } from "../../src/api/types.ts";
import { ownBindingCreate } from "../../src/domain/binding-create.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { ownCopyAttachment } from "../../src/domain/copy-attachment.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { ownReferenceAttachment } from "../../src/domain/reference-attachment.ts";
import { bindingMutationRecordId } from "../../src/pi/registry-reference.ts";
import { AuthoringService } from "../../src/service/authoring-service.ts";
import type { AuthoringContext } from "../../src/service/authoring-service.ts";
import { Publications } from "../../src/storage/publications.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [directory] = process.argv.slice(2);
if (directory === undefined) {
	throw new Error("Expected packed storage directory");
}
const root = await StoreRoot.open(join(directory, "authoring"));
const operationId = newOperationId();
const origin = { sessionId: "packed-authoring", consumerId: "native-consumer" };
const request = { format: "html", title: "Packed authoring", description: "Native service", feedback: "consumer" };
const owned = ownBindingCreate({ operationId, origin, workspaceId: "packed", request }, root.identity.storageId);
const recordId = bindingMutationRecordId("create", owned.operation);
let registry: RegistryStatus = { status: "pending", recordId, reason: "unrecorded" };
const context: AuthoringContext = {
	...origin,
	origin,
	workspaceId: "packed",
	signal: new AbortController().signal,
	validate: () => true,
	checkout: { eligible: () => false, validate: (): undefined => {}, consume: () => {} },
	publication: { eligible: () => false, validate: (): undefined => {}, consume: () => {} },
	consume: () => {},
	bindings: () => Promise.resolve([]),
	admitRecording: () => {},
	recordedOperations: () => (registry.status === "recorded" ? [owned.operation] : []),
	record: (record, mode) => {
		assert.deepStrictEqual(record.operation, owned.operation);
		if (mode !== "inspect") {
			registry = { status: "recorded", recordId, persistence: "session-managed" };
		}
		return registry;
	},
	eligible: () => true,
	canRetryRecording: () => true,
	requestReconciliation: () => {},
};
async function attachmentService(created: BindingReceipt): Promise<void> {
	const files = [{ path: "runtime.js", content: { kind: "utf8", text: "export {};" } }];
	const inventory = OwnedFiles.inventoryOf(new OwnedFiles(files));
	const bundleDigest = parseCaptureInventory(inventory).digest;
	const published = await root.run((scope) =>
		new Publications(root, {
			eligible: (candidate) => candidate.origin.sessionId === origin.sessionId,
			validate: () => created.binding,
			consume: () => {},
		}).publish(
			{
				operationId: newOperationId(),
				origin: { ...origin, bindingId: created.binding.id, bindingGeneration: created.binding.generation },
				request: {
					bindingId: created.binding.id,
					expectedBindingGeneration: created.binding.generation,
					versionDescription: "Exact source",
					source: {
						kind: "files",
						files: [{ path: "index.html", content: { kind: "utf8", text: "Immutable service source" } }],
					},
				},
				initialArtefact: {
					format: request.format,
					title: request.title,
					description: request.description,
					workspaceId: "packed",
					sessionId: origin.sessionId,
				},
				bundle: { files, digest: bundleDigest },
			},
			scope,
		),
	);
	async function attachPublished(attachmentMode: "reference" | "copy"): Promise<void> {
		const attachmentId = newOperationId();
		const attachmentRequest = { mode: attachmentMode, ref: published.version.ref, feedback: "consumer" };
		const attachment = (attachmentMode === "copy" ? ownCopyAttachment : ownReferenceAttachment)(
			{
				operationId: attachmentId,
				origin: { ...origin, anchorEntryId: "original" },
				workspaceId: "packed",
				request: attachmentRequest,
			},
			root.identity.storageId,
		);
		const attachmentRecordId = bindingMutationRecordId("attach", attachment.operation);
		let status: RegistryStatus = { status: "pending", recordId: attachmentRecordId, reason: "unrecorded" };
		const attachmentContext: AuthoringContext = {
			...context,
			origin: attachment.origin,
			record: (record, mode) => {
				assert.deepStrictEqual(
					{ operation: record.operation, origin: record.origin, digest: record.requestDigest, state: record.state },
					{
						operation: attachment.operation,
						origin: attachment.origin,
						digest: attachment.requestDigest,
						state: "committed",
					},
				);
				if (attachmentRequest.mode === "copy") {
					assert.ok("initialArtefact" in record.result);
					assert.deepStrictEqual(record.result.initialArtefact, {
						format: "html",
						title: request.title,
						description: request.description,
						workspaceId: "packed",
						sessionId: origin.sessionId,
					});
				}
				if (mode !== "inspect") {
					status = { status: "recorded", recordId: attachmentRecordId, persistence: "session-managed" };
				}
				return status;
			},
		};
		const service = new AuthoringService(root);
		const attached = await service.attach(attachmentContext, attachmentRequest, { operationId: attachmentId });
		assert.ok(attached.binding.draft);
		assert.notStrictEqual(attached.binding.id, created.binding.id);
		assert.notStrictEqual(attached.binding.generation, created.binding.generation);
		assert.deepStrictEqual(
			attached.binding.selectedVersion,
			attachmentMode === "copy" ? undefined : published.version.ref,
		);
		assert.deepStrictEqual(
			attached.binding.draft.sourceVersion,
			attachmentMode === "copy" ? undefined : published.version.ref,
		);
		if (attachmentMode === "copy") {
			assert.notStrictEqual(attached.binding.artefactId, published.version.ref.artefactId);
			assert.notStrictEqual(attached.binding.draft.id, created.binding.draft?.id);
			assert.strictEqual(
				await root.run((scope) => root.publications(scope).head(attached.binding.artefactId)),
				undefined,
			);
		}
		const entry = join(attached.binding.draft.directory, "index.html");
		assert.strictEqual(await readFile(entry, "utf8"), "Immutable service source");
		await writeFile(entry, "Dirty attached draft");
		assert.deepStrictEqual(
			await service.attach({ ...attachmentContext, origin: { ...origin, anchorEntryId: "later" } }, attachmentRequest, {
				operationId: attachmentId,
			}),
			attached,
		);
		assert.strictEqual(await readFile(entry, "utf8"), "Dirty attached draft");
		const inspection = {
			operationId: attachmentId,
			origin: attachment.origin,
			requestDigest: attachment.requestDigest,
			status: "committed",
			kind: "attach",
			receipt: attached,
		};
		status = { status: "pending", recordId: attachmentRecordId, reason: "unrecorded" };
		assert.deepStrictEqual(await service.operation(attachmentContext, attachmentId), {
			...inspection,
			receipt: { ...attached, registry: status },
		});
		assert.deepStrictEqual(await service.reconcile(attachmentContext, attachmentId), inspection);
	}
	await attachPublished("reference");
	await attachPublished("copy");
}

try {
	const service = new AuthoringService(root);
	const receipt = await service.create(context, request, { operationId });
	assert.deepStrictEqual(receipt, {
		operationId,
		binding: receipt.binding,
		registry: { status: "recorded", recordId, persistence: "session-managed" },
	});
	assert.deepStrictEqual(receipt.binding.feedback, {
		kind: "consumer",
		...origin,
		bindingId: receipt.binding.id,
	});
	const { draft } = receipt.binding;
	assert.ok(draft);
	assert.strictEqual(draft.entryFile, "index.html");
	const entry = join(draft.directory, draft.entryFile);
	assert.strictEqual(await readFile(entry, "utf8"), "");
	await writeFile(entry, "<!doctype html><title>Edited after CREATE</title>");
	assert.deepStrictEqual(await service.create(context, request, { operationId }), receipt);
	const inspection = {
		operationId,
		origin,
		requestDigest: owned.requestDigest,
		status: "committed",
		kind: "create",
		receipt,
	};
	assert.deepStrictEqual(await service.operation(context, operationId), inspection);
	assert.deepStrictEqual(await service.operations(context), [inspection]);
	assert.deepStrictEqual(await service.bindings(context), [receipt.binding]);
	registry = { status: "pending", recordId, reason: "unrecorded" };
	assert.deepStrictEqual(await service.operation(context, operationId), {
		...inspection,
		receipt: { ...receipt, registry },
	});
	assert.deepStrictEqual(await service.reconcile(context, operationId), inspection);
	await attachmentService(receipt);
	await root.close();
	assert.strictEqual(await probeRuntimeLease(root.paths.leases, root.leaseId), "free");
	const restarted = await StoreRoot.open(root.path);
	try {
		assert.deepStrictEqual(await new AuthoringService(restarted).create(context, request, { operationId }), receipt);
		assert.strictEqual(await readFile(entry, "utf8"), "<!doctype html><title>Edited after CREATE</title>");
	} finally {
		await restarted.close();
	}
	console.log(
		JSON.stringify({
			create: true,
			reference: true,
			copy: true,
			replay: true,
			unrecorded: true,
			reconcile: true,
			leaseReleased: true,
		}),
	);
} finally {
	await root.close();
}
