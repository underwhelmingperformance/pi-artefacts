import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationOrigin } from "../../src/api/types.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import type { CommittedPublication } from "../../src/domain/publication.ts";
import type { PublicationGate } from "../../src/storage/publications.ts";
import { binding } from "../domain/storage-model-fixtures.ts";

export function publicationInput() {
	const files = [{ path: "index.html", content: { kind: "utf8", text: "<h1>Original</h1>" } }] as const;
	const bundleFiles = [{ path: "runtime.js", content: { kind: "utf8", text: "export {};" } }] as const;
	const inventory = OwnedFiles.inventoryOf(new OwnedFiles(bundleFiles));
	return {
		operationId: newOperationId(),
		origin: {
			sessionId: "session",
			consumerId: "consumer",
			anchorEntryId: "anchor",
			bindingId: binding.id,
			bindingGeneration: binding.generation,
		},
		request: {
			bindingId: binding.id,
			expectedBindingGeneration: binding.generation,
			versionDescription: "First",
			source: { kind: "files", files },
		},
		initialArtefact: {
			format: "html",
			title: "Title",
			description: "Description",
			workspaceId: "workspace",
			sessionId: "session",
		},
		bundle: { files: bundleFiles, digest: parseCaptureInventory(inventory).digest },
	} as const;
}

/** Controlled branch protocol, not a Pi implementation or a registry receipt. */
export class PublicationProtocol implements PublicationGate {
	binding: BindingSnapshot = binding;
	anchor = "anchor";
	active = true;
	readonly consumed: { readonly origin: OperationOrigin; readonly result: CommittedPublication }[] = [];
	validate(origin: OperationOrigin): BindingSnapshot | undefined {
		if (
			!this.active ||
			origin.anchorEntryId !== this.anchor ||
			origin.bindingId !== this.binding.id ||
			origin.bindingGeneration !== this.binding.generation
		) {
			return undefined;
		}
		return structuredClone(this.binding);
	}
	consume(origin: OperationOrigin, result: CommittedPublication): void {
		if (this.binding.generation === result.successorBinding.generation) {
			return;
		}
		this.binding = structuredClone(result.successorBinding);
		this.consumed.push({ origin, result });
	}
}

export function nextPublication(previous: ReturnType<typeof publicationInput>, result: CommittedPublication) {
	return {
		...previous,
		operationId: newOperationId(),
		origin: { ...previous.origin, bindingGeneration: result.successorBinding.generation },
		request: {
			...previous.request,
			expectedBindingGeneration: result.successorBinding.generation,
			base_version: result.version.ref.version,
		},
	};
}
