import type { BindingCheckoutRecord } from "./binding-checkout.ts";
import type { BindingCreateRecord } from "./binding-create.ts";
import type { CaptureCleanupRecord } from "./capture-cleanup.ts";
import type { CopyAttachmentRecord } from "./copy-attachment.ts";
import type { StoredPublicationRecord } from "./publication.ts";
import type { ReferenceAttachmentRecord } from "./reference-attachment.ts";

export type StoredOperation =
	| StoredPublicationRecord
	| BindingCreateRecord
	| ReferenceAttachmentRecord
	| CopyAttachmentRecord
	| BindingCheckoutRecord
	| CaptureCleanupRecord;

export function isReferenceAttachment(record: StoredOperation): record is ReferenceAttachmentRecord {
	return record.kind === "attach" && record.request.mode === "reference";
}

export function isCopyAttachment(record: StoredOperation): record is CopyAttachmentRecord {
	return record.kind === "attach" && record.request.mode === "copy";
}
