import { createHash } from "node:crypto";

import type { DraftCopyRequest } from "../domain/copy-attachment.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { PUBLISHED_INHERITANCE_CONSUMER } from "../domain/reference-attachment.ts";
import { parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import type { PiProjectedBinding } from "./active-branch-binding-projection.ts";
import type { PiRegistryBranch } from "./registry-append.ts";
import { BINDING_MUTATION_REFERENCE_TYPE, readRegistryReference } from "./registry-reference.ts";

export { PUBLISHED_INHERITANCE_CONSUMER } from "../domain/reference-attachment.ts";
export const UNPUBLISHED_INHERITANCE_CONSUMER = "pi-artefacts:unpublished-inheritance";

export function inheritanceConsumer(source: PiProjectedBinding): string {
	return source.binding.selectedVersion === undefined
		? UNPUBLISHED_INHERITANCE_CONSUMER
		: PUBLISHED_INHERITANCE_CONSUMER;
}

/** Source generations distinguish historical selections; the journal owns all allocated destination identities. */
export function inheritanceOperation(storageId: string, sessionId: string, source: PiProjectedBinding): OperationKey {
	const hash = createHash("sha256")
		.update(
			JSON.stringify([
				`${inheritanceConsumer(source)}:v1`,
				storageId,
				sessionId,
				source.binding.id,
				source.binding.generation,
			]),
		)
		.digest();
	hash.writeUInt8((hash.readUInt8(6) & 0x0f) | 0x80, 6);
	hash.writeUInt8((hash.readUInt8(8) & 0x3f) | 0x80, 8);
	const hex = hash.toString("hex");
	return parseOperationKey({
		storageId,
		sessionId,
		consumerId: inheritanceConsumer(source),
		operationId: `operation_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`,
	});
}

/** Canonical unpublished birth facts, not mutable draft bytes or a foreign feedback grant. */
export function draftInheritanceRequest(source: PiProjectedBinding): DraftCopyRequest {
	const { binding, initialArtefact } = source;
	if (binding.selectedVersion !== undefined || binding.draft === undefined || initialArtefact === undefined) {
		throw new InputValidationError("Inherited unpublished source lacks canonical draft birth facts");
	}
	return {
		mode: "copy",
		feedback: "pi",
		source: {
			kind: "draft",
			id: binding.draft.id,
			birthOwner: {
				artefactId: binding.artefactId,
				bindingId: binding.id,
				generation: binding.generation,
				sessionId: initialArtefact.sessionId,
				workspaceId: initialArtefact.workspaceId,
			},
			format: initialArtefact.format,
			title: initialArtefact.title,
			description: initialArtefact.description,
		},
	};
}

/** Only call with canonically projected ancestry: an intermediate adoption supersedes its foreign source. */
export function sourceAdopted(storageId: string, source: PiProjectedBinding, branch: PiRegistryBranch): boolean {
	return branch.entries.some((entry) => {
		if (entry.type !== "custom" || entry.customType !== BINDING_MUTATION_REFERENCE_TYPE) {
			return false;
		}
		const reference = readRegistryReference(entry.customType, entry.data);
		return (
			reference.kind === "attach" &&
			reference.operation.consumerId === inheritanceConsumer(source) &&
			reference.operation.storageId === storageId &&
			reference.operation.operationId ===
				inheritanceOperation(storageId, reference.operation.sessionId, source).operationId
		);
	});
}
