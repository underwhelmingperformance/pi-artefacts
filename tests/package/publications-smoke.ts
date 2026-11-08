import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { BindingSnapshot } from "../../src/api/types.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { ownPublication } from "../../src/domain/publication.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { PublicationGate } from "../../src/storage/publications.ts";
import { PublishedReads } from "../../src/storage/published-reads.ts";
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
		const read = await restarted.run((scope) => new PublishedReads(restarted).read({ ref: result.version.ref }, scope));
		assert.deepStrictEqual(read, {
			version: result.version,
			files: [{ info: result.version.files[0], data: new TextEncoder().encode("offline publication") }],
			truncated: false,
		});
		console.log(
			JSON.stringify({
				version: result.version.ref.version,
				source: new TextDecoder().decode(read.files[0]?.data),
				replay: true,
				captureIndependent: true,
			}),
		);
	} finally {
		await restarted.close();
	}
} finally {
	await root.close();
}
