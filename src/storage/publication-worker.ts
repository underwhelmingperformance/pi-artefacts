import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";

import type { BindingSnapshot } from "../api/types.ts";
import { AppDataConflictError } from "../domain/app-data.ts";
import { BindingCheckoutConflictError } from "../domain/binding-checkout.ts";
import { BindingCreateConflictError } from "../domain/binding-create.ts";
import { CaptureCleanupConflictError } from "../domain/capture-cleanup.ts";
import { CopyAttachmentConflictError } from "../domain/copy-attachment.ts";
import { InputLimitError, InputValidationError } from "../domain/input-errors.ts";
import { PublicationConflictError } from "../domain/publication.ts";
import { ReferenceAttachmentConflictError } from "../domain/reference-attachment.ts";
import { ReferenceConflictError, ReferenceLimitError } from "../domain/retained-reference.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import type { BindingCreateGate } from "./binding-creates.ts";
import { errorCause, PublicationFailurePersistenceError } from "./errors.ts";
import { PublicationCursorError } from "./publication-pages.ts";
import { MutationDeniedError } from "./publication-thread.ts";
import type { Approval, DatabaseFailure, DatabaseRequest, DatabaseResponse, Queries } from "./publication-thread.ts";
import type { PublicationGate } from "./publications.ts";
import { ReferenceProtectionError } from "./reference-protection.ts";
import { SqlitePublications } from "./sqlite-publications.ts";
import { VersionCursorError } from "./version-pages.ts";

function approved(port: Readonly<MessagePort>, request: Approval): boolean {
	const decision = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
	port.postMessage({ ...request, decision } satisfies DatabaseResponse<never>);
	// Only the database thread waits. No other request may run inside this transaction.
	Atomics.wait(decision, 0, 0);
	return Atomics.load(decision, 0) === 1;
}

function authority(
	port: Readonly<MessagePort>,
	binding: BindingSnapshot,
): Pick<PublicationGate, "eligible" | "validate"> {
	return {
		eligible(candidate) {
			return !approved(port, { status: "predecessor", candidate });
		},
		validate(origin) {
			return approved(port, { status: "authorise", origin, binding }) ? binding : undefined;
		},
	};
}

function createAuthority(port: Readonly<MessagePort>): Pick<BindingCreateGate, "validate"> {
	return { validate: (origin) => approved(port, { status: "create", origin }) };
}

function mutationAuthority(port: Readonly<MessagePort>): () => void {
	return () => {
		if (!approved(port, { status: "mutation" })) {
			throw new MutationDeniedError();
		}
	};
}

function perform(store: SqlitePublications, query: Queries[keyof Queries], port: Readonly<MessagePort>) {
	switch (query.method) {
		case "appDataInspection": {
			return store.appDataInspection(...query.args);
		}
		case "appDataRead": {
			return store.appDataRead(...query.args);
		}
		case "appDataReceipt": {
			return store.appDataReceipt(...query.args);
		}
		case "appDataPreview": {
			return store.appDataPreview(...query.args);
		}
		case "appDataCandidates": {
			return store.appDataCandidates(...query.args);
		}
		case "appDataUsage": {
			return store.appDataUsage(...query.args);
		}
		case "mutateAppData": {
			return store.mutateAppData(query.args[0], mutationAuthority(port));
		}
		case "removeAppData": {
			return store.removeAppData(query.args[0], mutationAuthority(port));
		}
		case "exactReviewDraft": {
			return store.exactReviewDraft(...query.args);
		}
		case "replaceExactReviewDraft": {
			return store.replaceExactReviewDraft(query.args[0], mutationAuthority(port));
		}
		case "reviewHead": {
			return store.reviewHead(...query.args);
		}
		case "reviewOperation": {
			return store.reviewOperation(...query.args);
		}
		case "reviewDraft": {
			return store.reviewDraft(...query.args);
		}
		case "reviewSubmissions": {
			return store.reviewSubmissions(...query.args);
		}
		case "appendReview": {
			return store.appendReview(query.args[0], mutationAuthority(port));
		}
		case "activeUses": {
			return store.activeUses(...query.args);
		}
		case "pinned": {
			return store.pinned(...query.args);
		}
		case "pin": {
			return store.pin(query.args[0], mutationAuthority(port));
		}
		case "unpin": {
			return store.unpin(query.args[0], mutationAuthority(port));
		}
		case "reference": {
			return store.reference(...query.args);
		}
		case "references": {
			return store.references(...query.args);
		}
		case "tombstones": {
			return store.tombstones(...query.args);
		}
		case "tombstoned": {
			return store.tombstoned(...query.args);
		}
		case "retained": {
			return store.retained(...query.args);
		}
		case "retain": {
			return store.retain(query.args[0], mutationAuthority(port));
		}
		case "tombstone": {
			return store.tombstone(query.args[0], mutationAuthority(port));
		}
		case "cleanupForTarget": {
			return store.cleanupForTarget(...query.args);
		}
		case "installCaptureCleanup": {
			return store.installCaptureCleanup(query.args[0], mutationAuthority(port));
		}
		case "completeCaptureCleanup": {
			return store.completeCaptureCleanup(query.args[0], mutationAuthority(port));
		}
		case "reserve": {
			return store.reserve(...query.args);
		}
		case "capture": {
			return store.capture(...query.args);
		}
		case "fail": {
			return store.fail(...query.args);
		}
		case "recordRegistry": {
			return store.recordRegistry(...query.args);
		}
		case "read": {
			return store.read(...query.args);
		}
		case "bindingCreation": {
			return store.bindingCreation(...query.args);
		}
		case "bindingChanges": {
			return store.bindingChanges(...query.args);
		}
		case "receipts": {
			return store.receipts(...query.args);
		}
		case "head": {
			return store.head(...query.args);
		}
		case "version": {
			return store.version(...query.args);
		}
		case "claim": {
			return store.claim(...query.args);
		}
		case "committedPredecessors": {
			return store.committedPredecessors(...query.args);
		}
		case "publishedReference": {
			return store.publishedReference(...query.args);
		}
		case "earlierReferences": {
			return store.earlierReferences(...query.args);
		}
		case "catalogueGeneration": {
			return store.catalogueGeneration();
		}
		case "catalogue": {
			return store.catalogue(...query.args);
		}
		case "operations": {
			return store.operations(...query.args);
		}
		case "versions": {
			return store.versions(...query.args);
		}
		case "reserveCreate": {
			return store.reserveCreate(...query.args);
		}
		case "reserveReference": {
			return store.reserveReference(...query.args);
		}
		case "reserveCopy": {
			return store.reserveCopy(...query.args);
		}
		case "captureCopy": {
			return store.captureCopy(...query.args);
		}
		case "commitCreate": {
			return store.commitCreate(query.args[0], createAuthority(port));
		}
		case "commitReference": {
			return store.commitReference(query.args[0], createAuthority(port));
		}
		case "commitCopy": {
			return store.commitCopy(query.args[0], createAuthority(port));
		}
		case "reserveCheckout": {
			return store.reserveCheckout(...query.args);
		}
		case "commitCheckout": {
			const [reservation] = query.args;
			return store.commitCheckout(reservation, authority(port, reservation.expectedBinding));
		}
		case "commit": {
			const [capture] = query.args;
			return store.commit(capture, authority(port, capture.binding));
		}
		default: {
			throw new TypeError("Unknown publication database operation", { cause: query satisfies never });
		}
	}
}

function failed(error: Readonly<Error>): DatabaseFailure {
	if (error instanceof CaptureCleanupConflictError) {
		return { status: "failed", kind: "cleanup-conflict", reason: error.reason, error };
	}
	if (error instanceof MutationDeniedError) {
		return { status: "failed", kind: "mutation-denied", error };
	}
	if (error instanceof AppDataConflictError) {
		return { status: "failed", kind: "app-data-conflict", reason: error.kind, error };
	}
	if (error instanceof ReviewConflictError) {
		return { status: "failed", kind: "review-conflict", reason: error.kind, error };
	}
	if (error instanceof ReferenceConflictError) {
		return { status: "failed", kind: "reference-conflict", id: error.id, error };
	}
	if (error instanceof ReferenceLimitError) {
		return { status: "failed", kind: "reference-limit", limit: error.limit, maximum: error.maximum, error };
	}
	if (error instanceof ReferenceProtectionError) {
		return { status: "failed", kind: "protection", reason: error.kind, ref: error.ref, error };
	}
	if (error instanceof PublicationFailurePersistenceError) {
		const errors: readonly unknown[] = error.errors;
		const [primary, writeFailure] = errors;
		return {
			status: "failed",
			kind: "persistence",
			primary: failed(errorCause(primary)),
			writeFailure: failed(errorCause(writeFailure)),
			error,
		};
	}
	if (error instanceof AggregateError) {
		return { status: "failed", kind: "combined", errors: error.errors.map(errorCause), error };
	}
	if (error instanceof InputLimitError) {
		const { limit, maximum, actual } = error;
		return { status: "failed", kind: "limit", limit, maximum, actual, error };
	}
	if (error instanceof BindingCheckoutConflictError) {
		return { status: "failed", kind: `checkout-${error.kind}`, error };
	}
	if (error instanceof BindingCreateConflictError) {
		return { status: "failed", kind: `create-${error.kind}`, error };
	}
	if (error instanceof ReferenceAttachmentConflictError) {
		return { status: "failed", kind: `reference-${error.kind}`, error };
	}
	if (error instanceof CopyAttachmentConflictError) {
		return { status: "failed", kind: `copy-${error.kind}`, error };
	}
	if (error instanceof PublicationConflictError) {
		return { status: "failed", kind: error.kind, error };
	}
	if (error instanceof StorageRecordError) {
		return { status: "failed", kind: "record", record: error.record, error };
	}
	if (error instanceof PublicationCursorError) {
		return { status: "failed", kind: "publication-cursor", error };
	}
	if (error instanceof VersionCursorError) {
		return { status: "failed", kind: "cursor", error };
	}
	if (error instanceof InputValidationError) {
		return { status: "failed", kind: "input", error };
	}
	if ("code" in error && error.code === "ERR_SQLITE_ERROR") {
		return { status: "failed", kind: "database", error };
	}
	return { status: "failed", kind: "defect", error };
}

function abortOpen(database: Pick<DatabaseSync, "close">, primary: Readonly<Error>): never {
	try {
		database.close();
	} catch (error) {
		throw new AggregateError([primary, errorCause(error)], "Opening and closing SQLite failed", { cause: error });
	}
	throw errorCause(primary);
}

type Session =
	| { readonly state: "initial" }
	| { readonly state: "open"; readonly database: DatabaseSync; readonly store: SqlitePublications };
let connection: Session = { state: "initial" };

parentPort?.on("message", (message: DatabaseRequest) => {
	if ("close" in message) {
		if (connection.state === "open") {
			connection.database.close();
		}
		parentPort?.close();
		return;
	}
	const { query, port } = message;
	try {
		if (query.method === "open") {
			if (connection.state === "open") {
				throw new Error("The publication database is already open");
			}
			const database = new DatabaseSync(query.path, { enableForeignKeyConstraints: true, timeout: 5000 });
			try {
				connection = {
					state: "open",
					database,
					store: new SqlitePublications(database, query.identity, query.limits, query.initialise),
				};
			} catch (error) {
				abortOpen(database, errorCause(error));
			}
			port.postMessage({ status: "ok", result: undefined } satisfies DatabaseResponse<void>);
			return;
		}
		if (connection.state === "initial") {
			throw new Error("The publication database is not open");
		}
		const result = perform(connection.store, query, port);
		port.postMessage({ status: "ok", result } satisfies DatabaseResponse<
			ReturnType<SqlitePublications[keyof SqlitePublications]>
		>);
	} catch (error) {
		port.postMessage(failed(errorCause(error)));
	} finally {
		port.close();
	}
});
