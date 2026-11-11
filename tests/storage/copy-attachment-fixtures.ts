import { readFile } from "node:fs/promises";

import type { VersionRef } from "../../src/api/types.ts";
import { decodeCopyAttachmentRecord, ownCopyAttachment } from "../../src/domain/copy-attachment.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { CreateProtocol } from "./binding-create-fixtures.ts";
import { attachmentInput } from "./reference-attachment-fixtures.ts";

export function copyInput(ref: VersionRef, feedback: "pi" | "consumer" = "pi") {
	const input = attachmentInput(ref, feedback);
	return { ...input, request: { ...input.request, mode: "copy" } } as const;
}

export function copyGate(): CreateProtocol {
	const gate = new CreateProtocol();
	gate.anchor = "attached-anchor";
	return gate;
}

export function rejectNamespaceLocks(root: StoreRoot, failure: Readonly<Error>): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: (path, options) => {
			if (path.endsWith("/operations.lock")) {
				return Promise.reject(failure);
			}
			return root.locks.acquire(path, options);
		},
	};
}

export async function copyRecord(root: StoreRoot, input: ReturnType<typeof copyInput>) {
	const owned = ownCopyAttachment(input, root.identity.storageId);
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
	const record = decodeCopyAttachmentRecord(raw, owned.operation);
	if (!("ref" in record.request)) {
		throw new TypeError("Expected a published COPY fixture");
	}
	return { ...record, request: record.request };
}
