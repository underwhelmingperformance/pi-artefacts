import { describe, expect, it } from "vitest";

import { decodeCopyAttachmentRecord } from "../../src/domain/copy-attachment.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { copyGate, copyInput, copyRecord } from "./copy-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

describe("copy attachment records", () => {
	it.each(["selection", "draft-source", "same-lineage", "workspace", "feedback", "digest"] as const)(
		"rejects inconsistent %s without relaxing binding identity invariants",
		async (change) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = copyInput(source.version.ref);
				await root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope));
				const record = await copyRecord(root, input);
				const { binding } = record.result;
				const changes = {
					selection: {
						...record,
						result: { ...record.result, binding: { ...binding, selectedVersion: input.request.ref } },
					},
					"draft-source": {
						...record,
						result: {
							...record.result,
							binding: { ...binding, draft: { ...binding.draft, sourceVersion: input.request.ref } },
						},
					},
					"same-lineage": {
						...record,
						result: { ...record.result, binding: { ...binding, artefactId: input.request.ref.artefactId } },
					},
					workspace: { ...record, workspaceId: "other" },
					feedback: {
						...record,
						result: {
							...record.result,
							binding: { ...binding, feedback: { ...binding.feedback, sessionId: "old-owner" } },
						},
					},
					digest: { ...record, requestDigest: "0".repeat(64) },
				};
				expect(() => decodeCopyAttachmentRecord(changes[change], record.operation)).toThrow(StorageRecordError);
				await expect(copyRecord(root, input)).resolves.toStrictEqual(record);
			});
		},
	);
});
