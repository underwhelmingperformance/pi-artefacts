import { describe, expect, it } from "vitest";

import { ownDraftCopyAttachment } from "../../src/domain/copy-attachment.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { attachmentEvidence, replaceAttachment } from "./attachment-evidence.ts";
import { corruptCreateRecord } from "./binding-create-fixtures.ts";
import { rejectNamespaceLocks } from "./copy-attachment-fixtures.ts";
import { draftCopyGate, draftCopySource } from "./draft-copy-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

async function captureFailure(pending: Promise<unknown>): Promise<Error> {
	try {
		await pending;
	} catch (error) {
		return errorCause(error);
	}
	throw new Error("Expected the COPY invocation to fail");
}

function aggregateOf(value: unknown): AggregateError {
	try {
		if (Error.isError(value) && value instanceof AggregateError) {
			return value;
		}
	} catch {
		throw errorCause(value);
	}
	throw new TypeError("Expected a native aggregate failure", { cause: value });
}

async function previousInvocationError(root: StoreRoot, input: unknown, record: OperationKey) {
	const original = attachmentEvidence(root, record);
	const primary = new Error("Older invocation namespace acquisition failed");
	const older = await StoreRoot.open(root.path, { locks: rejectNamespaceLocks(root, primary) });
	try {
		corruptCreateRecord(root, record);
		const error = aggregateOf(
			await captureFailure(older.run((scope) => new CopyAttachments(older, draftCopyGate()).attachDraft(input, scope))),
		);
		return { error, primary };
	} finally {
		replaceAttachment(root, record, original);
		await older.close();
	}
}

function restoringCloseLocks(root: StoreRoot, record: OperationKey, original: unknown, cleanup: Readonly<Error>) {
	const observed = { namespaceCloses: 0 };
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const native = await root.locks.acquire(path, options);
			return {
				...(native.ownedFileIdentity ? { ownedFileIdentity: native.ownedFileIdentity } : {}),
				run: (use, signal) => native.run(use, signal),
				close: async () => {
					await native.close();
					if (path.endsWith("/operations.lock")) {
						observed.namespaceCloses += 1;
						replaceAttachment(root, record, original);
						throw errorCause(cleanup);
					}
				},
			};
		},
	};
	return { locks, observed };
}

function recoveryFailureFacts(error: Readonly<Error>, cleanup: Readonly<Error>) {
	const aggregate = aggregateOf(error);
	const errors: readonly unknown[] = aggregate.errors;
	const [recovery, released] = errors;
	const unavailable = aggregateOf(recovery);
	const lookupErrors: readonly unknown[] = unavailable.errors;
	return {
		name: aggregate.name,
		recoveryName: unavailable.name,
		primaryCauseRetained: unavailable.cause === lookupErrors[0],
		lookupErrors: lookupErrors.map((failure) => (Error.isError(failure) ? failure.name : undefined)),
		aggregateCauseRetained: aggregate.cause === unavailable,
		cleanupRetained: released === cleanup,
		failures: errors.length,
	};
}

describe("unpublished COPY invocation recovery", () => {
	it("recovers committed input when the first native acquisition throws a genuine older invocation error", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const result = await root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope));
			const owned = ownDraftCopyAttachment(input, root.identity.storageId);
			const record = owned.operation;
			const previous = await previousInvocationError(root, input, record);
			expect({
				native: Error.isError(previous.error),
				name: previous.error.name,
				primaryRetained: previous.error.cause === previous.primary,
				failures: previous.error.errors.length,
			}).toStrictEqual({ native: true, name: "CopyAttachmentRecoveryError", primaryRetained: true, failures: 2 });
			const replay = await StoreRoot.open(root.path, { locks: rejectNamespaceLocks(root, previous.error) });
			const gate = draftCopyGate();
			gate.active = false;
			try {
				await expect(
					replay.run((scope) => new CopyAttachments(replay, gate).attachDraft(input, scope)),
				).resolves.toStrictEqual(result);
				expect(gate.consumed).toStrictEqual([]);
			} finally {
				await replay.close();
			}
		});
	});

	it("does not repeat this invocation's unavailable recovery after cleanup restores the committed record", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			await root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope));
			const owned = ownDraftCopyAttachment(input, root.identity.storageId);
			const record = owned.operation;
			const original = attachmentEvidence(root, record);
			const cleanup = new Error("Real namespace close reported failure after release");
			const fault = restoringCloseLocks(root, record, original, cleanup);
			const replay = await StoreRoot.open(root.path, { locks: fault.locks });
			const gate = draftCopyGate();
			try {
				corruptCreateRecord(root, record);
				const error = await captureFailure(
					replay.run((scope) => new CopyAttachments(replay, gate).attachDraft(input, scope)),
				);
				expect(recoveryFailureFacts(error, cleanup)).toStrictEqual({
					name: "AggregateError",
					recoveryName: "CopyAttachmentRecoveryError",
					primaryCauseRetained: true,
					lookupErrors: ["StorageRecordError", "StorageRecordError"],
					aggregateCauseRetained: true,
					cleanupRetained: true,
					failures: 2,
				});
				expect({ namespaceCloses: fault.observed.namespaceCloses, consumed: gate.consumed }).toStrictEqual({
					namespaceCloses: 1,
					consumed: [],
				});
				expect(attachmentEvidence(root, record)).toStrictEqual(original);
			} finally {
				await replay.close();
			}
		});
	});
});
