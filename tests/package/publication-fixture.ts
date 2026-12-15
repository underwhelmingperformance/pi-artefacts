import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { BindingSnapshot } from "../../src/api/types.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";

export function packedPublication(text: string) {
	const artefact = parseIdentifier("artefact", "artefact_11111111-1111-4111-8111-111111111111");
	const binding = parseIdentifier("binding", "binding_11111111-1111-4111-8111-111111111111");
	const generation = parseIdentifier("generation", "generation_11111111-1111-4111-8111-111111111111");
	if (!artefact.ok || !binding.ok || !generation.ok) {
		throw new Error("Expected valid fixture identifiers");
	}
	const initial: BindingSnapshot = {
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
			source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text } }] },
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
	return { initial, input };
}
