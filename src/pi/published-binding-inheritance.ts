import { createHash } from "node:crypto";

import { parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import type { PiProjectedBinding } from "./active-branch-binding-projection.ts";
import type { PiRegistryBranch } from "./registry-append.ts";
import { BINDING_MUTATION_REFERENCE_TYPE, readRegistryReference } from "./registry-reference.ts";

export const PUBLISHED_INHERITANCE_CONSUMER = "pi-artefacts:published-inheritance";

/** Source generations distinguish historical selections; the journal owns all allocated destination identities. */
export function publishedInheritanceOperation(
	storageId: string,
	sessionId: string,
	source: PiProjectedBinding,
): OperationKey {
	const hash = createHash("sha256")
		.update(
			JSON.stringify([
				"pi-artefacts:published-inheritance:v1",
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
		consumerId: PUBLISHED_INHERITANCE_CONSUMER,
		operationId: `operation_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`,
	});
}

/** Only call with canonically projected ancestry: an intermediate adoption supersedes its foreign source. */
export function publishedSourceAdopted(
	storageId: string,
	source: PiProjectedBinding,
	branch: PiRegistryBranch,
): boolean {
	return branch.entries.some((entry) => {
		if (entry.type !== "custom" || entry.customType !== BINDING_MUTATION_REFERENCE_TYPE) {
			return false;
		}
		const reference = readRegistryReference(entry.customType, entry.data);
		return (
			reference.kind === "attach" &&
			reference.operation.consumerId === PUBLISHED_INHERITANCE_CONSUMER &&
			reference.operation.storageId === storageId &&
			reference.operation.operationId ===
				publishedInheritanceOperation(storageId, reference.operation.sessionId, source).operationId
		);
	});
}
