import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { RegistryStatus } from "../../src/api/types.ts";
import { ownBindingCreate } from "../../src/domain/binding-create.ts";
import { bindingMutationRecordId } from "../../src/pi/registry-reference.ts";
import { AuthoringService } from "../../src/service/authoring-service.ts";
import type { AuthoringContext } from "../../src/service/authoring-service.ts";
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
	bindings: () => Promise.resolve([]),
	admitRecording: () => {},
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
	await root.close();
	assert.strictEqual(await probeRuntimeLease(root.paths.leases, root.leaseId), "free");
	const restarted = await StoreRoot.open(root.path);
	try {
		assert.deepStrictEqual(await new AuthoringService(restarted).create(context, request, { operationId }), receipt);
		assert.strictEqual(await readFile(entry, "utf8"), "<!doctype html><title>Edited after CREATE</title>");
	} finally {
		await restarted.close();
	}
	console.log(JSON.stringify({ create: true, replay: true, unrecorded: true, reconcile: true, leaseReleased: true }));
} finally {
	await root.close();
}
