import type { BindingSnapshot, OperationOrigin } from "../api/types.ts";
import type { BindingCheckoutRecord } from "./binding-checkout.ts";
import type { BindingCreateRecord } from "./binding-create.ts";
import type { CaptureCleanupRecord } from "./capture-cleanup.ts";
import type { CopyAttachmentRecord } from "./copy-attachment.ts";
import type { StoredPublicationRecord } from "./publication.ts";
import type { ReferenceAttachmentRecord } from "./reference-attachment.ts";
import type { OperationKey } from "./storage-model.ts";

export type StoredOperation =
	| StoredPublicationRecord
	| BindingCreateRecord
	| ReferenceAttachmentRecord
	| CopyAttachmentRecord
	| BindingCheckoutRecord
	| CaptureCleanupRecord;

type BindingOperation = Exclude<StoredOperation, CaptureCleanupRecord>;

export interface BindingChange {
	readonly kind: BindingOperation["kind"];
	readonly operation: OperationKey;
	readonly origin: OperationOrigin;
	readonly expected?: BindingSnapshot;
	readonly binding: BindingSnapshot;
}

export function bindingChange(record: BindingOperation): BindingChange {
	const { kind, operation, origin } = record;
	if (record.kind === "publish") {
		return { kind, operation, origin, expected: record.binding, binding: record.result.successorBinding };
	}
	return {
		kind,
		operation,
		origin,
		...(record.kind === "checkout" ? { expected: record.expectedBinding } : {}),
		binding: record.result.binding,
	};
}

export function isReferenceAttachment(record: StoredOperation): record is ReferenceAttachmentRecord {
	return record.kind === "attach" && record.request.mode === "reference";
}

export function isCopyAttachment(record: StoredOperation): record is CopyAttachmentRecord {
	return record.kind === "attach" && record.request.mode === "copy";
}
