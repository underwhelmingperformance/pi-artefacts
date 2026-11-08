import { createHash } from "node:crypto";

import { fixedDataFields, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope } from "../domain/publication.ts";
import { referenceText } from "../domain/retained-reference.ts";
import { decodeStorageIdentity, parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";

export type ToolOperationScope = Pick<OperationKey, "storageId" | "sessionId" | "consumerId">;

/** Native call IDs are opaque; method and input belong to the journal's separate conflict check. */
export function resolveToolOperationKey(scopeValue: unknown, callValue: unknown): OperationKey {
	return validateInput(() => {
		const scopeFields = fixedDataFields(scopeValue, [["storageId", "sessionId", "consumerId"]]);
		const scope: ToolOperationScope = {
			storageId: decodeStorageIdentity({ schemaVersion: 1, storageId: scopeFields.get("storageId") }).storageId,
			...parsePublicationScope({
				sessionId: scopeFields.get("sessionId"),
				consumerId: scopeFields.get("consumerId"),
			}),
		};
		const callFields = fixedDataFields(callValue, [["toolCallId"], ["toolCallId", "operation_id"]]);
		if (callFields.has("operation_id")) {
			return parseOperationKey({ ...scope, operationId: callFields.get("operation_id") });
		}
		const toolCallId = referenceText(callFields.get("toolCallId"));
		const hash = createHash("sha256")
			.update(
				JSON.stringify([
					"pi-artefacts:tool-operation:v1",
					scope.storageId,
					scope.sessionId,
					scope.consumerId,
					toolCallId,
				]),
			)
			.digest();
		hash.writeUInt8((hash.readUInt8(6) & 0x0f) | 0x80, 6);
		hash.writeUInt8((hash.readUInt8(8) & 0x3f) | 0x80, 8);
		const hex = hash.toString("hex");
		const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
		return parseOperationKey({ ...scope, operationId: `operation_${uuid}` });
	});
}
