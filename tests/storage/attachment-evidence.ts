import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { onTestFinished, vi } from "vitest";

import type { CopyAttachmentRecord } from "../../src/domain/copy-attachment.ts";
import type { ReferenceAttachmentRecord } from "../../src/domain/reference-attachment.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { createEvidence } from "./binding-create-fixtures.ts";

export function attachmentEvidence(root: StoreRoot, operation: OperationKey): unknown {
	const text = createEvidence(root, operation)?.["receipt"];
	if (typeof text !== "string") {
		throw new TypeError("Expected an attachment receipt");
	}
	return JSON.parse(text);
}

export function replaceAttachment(root: StoreRoot, operation: OperationKey, record: unknown) {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
	const text = JSON.stringify(record);
	const checksum = createHash("sha256").update(text).digest("hex");
	database
		.prepare("INSERT OR REPLACE INTO operation(receipt, checksum, operation_key) VALUES (?, ?, ?)")
		.run(text, checksum, operationKeyDigest(operation));
}

type AttachmentRecord = CopyAttachmentRecord | ReferenceAttachmentRecord;

interface AttachmentHooks {
	readonly beforeReserve?: () => void | Promise<void>;
	readonly afterReserve?: (record: AttachmentRecord) => void | Promise<void>;
	readonly beforeCapture?: () => void | Promise<void>;
	readonly beforeCommit?: (operationId: OperationKey["operationId"]) => void | Promise<void>;
	readonly afterCommit?: (record: AttachmentRecord) => void | Promise<void>;
	readonly beforeRead?: () => void | Promise<void>;
	readonly onDenied?: (error: unknown) => void;
}

export function observeAttachments(root: StoreRoot, hooks: AttachmentHooks) {
	const reserve = async <Record extends AttachmentRecord>(query: () => Promise<Record>) => {
		await hooks.beforeReserve?.();
		const record = await query();
		await hooks.afterReserve?.(record);
		return record;
	};
	const commit = async <Record extends AttachmentRecord>(operation: OperationKey, query: () => Promise<Record>) => {
		await hooks.beforeCommit?.(operation.operationId);
		const record = await query().catch((error: unknown) => {
			hooks.onDenied?.(error);
			throw errorCause(error);
		});
		await hooks.afterCommit?.(record);
		return record;
	};
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const queries = publications(scope);
		const reserveCopy = queries.reserveCopy.bind(queries);
		const reserveReference = queries.reserveReference.bind(queries);
		const captureCopy = queries.captureCopy.bind(queries);
		const commitCopy = queries.commitCopy.bind(queries);
		const commitReference = queries.commitReference.bind(queries);
		const read = queries.read.bind(queries);
		queries.read = async (...args) => {
			await hooks.beforeRead?.();
			return read(...args);
		};
		queries.reserveCopy = (...args) => reserve(() => reserveCopy(...args));
		queries.reserveReference = (...args) => reserve(() => reserveReference(...args));
		queries.captureCopy = async (...args) => {
			await hooks.beforeCapture?.();
			return captureCopy(...args);
		};
		queries.commitCopy = (...args) => commit(args[0].operation, () => commitCopy(...args));
		queries.commitReference = (...args) => commit(args[0].operation, () => commitReference(...args));
		return queries;
	});
	const restore = () => {
		spy.mockRestore();
	};
	onTestFinished(restore);
	return restore;
}

export function interruptAttachment(
	root: StoreRoot,
	stage: "beforeReserve" | "afterReserve" | "beforeCommit" | "beforeCapture" = "afterReserve",
) {
	const failure = new Error("Interrupted attachment");
	const restore = observeAttachments(root, {
		[stage]: () => {
			restore();
			throw failure;
		},
	});
	return failure;
}

export function removeAttachment(root: StoreRoot, operation: OperationKey) {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
	database.prepare("DELETE FROM operation WHERE operation_key = ?").run(operationKeyDigest(operation));
}

export function commitReplyFault(fault: "throw" | "cancel" | "cancel-and-throw", abort: () => void) {
	return () => {
		if (fault !== "throw") {
			abort();
		}
		if (fault !== "cancel") {
			throw new Error("Commit reply lost");
		}
	};
}

export async function withoutPublishedVersion(root: StoreRoot, operation: OperationKey, check: () => Promise<void>) {
	const published = await root.run((scope) => root.publications(scope).read(operation));
	if (published?.kind !== "publish") {
		throw new Error("Expected the committed publication");
	}
	try {
		replaceAttachment(root, operation, { ...published, state: "capturing" });
		await check();
	} finally {
		replaceAttachment(root, operation, published);
	}
}
