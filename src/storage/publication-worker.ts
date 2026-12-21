import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";

import type { BindingSnapshot } from "../api/types.ts";
import { AppDataConflictError } from "../domain/app-data.ts";
import { BindingCheckoutConflictError } from "../domain/binding-checkout.ts";
import { BindingCreateConflictError } from "../domain/binding-create.ts";
import { CaptureCleanupConflictError } from "../domain/capture-cleanup.ts";
import { CopyAttachmentConflictError, DraftAlreadyPublishedError } from "../domain/copy-attachment.ts";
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
import type {
	Approval,
	DatabaseFailure,
	DatabaseRequest,
	DatabaseResponse,
	Queries,
	Result,
} from "./publication-thread.ts";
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

type Dispatch = {
	[Method in keyof Queries]: (
		store: SqlitePublications,
		query: Queries[Method],
		port: Readonly<MessagePort>,
	) => Result<Method>;
};

const dispatch: Dispatch = {
	appDataBackupHeader: (store, query) => store.appDataBackupHeader(...query.args),
	appDataInspection: (store, query) => store.appDataInspection(...query.args),
	appDataRead: (store, query) => store.appDataRead(...query.args),
	appDataReceipt: (store, query) => store.appDataReceipt(...query.args),
	appDataLastRemoval: (store, query) => store.appDataLastRemoval(...query.args),
	appDataPreview: (store, query) => store.appDataPreview(...query.args),
	appDataCandidates: (store, query) => store.appDataCandidates(...query.args),
	appDataUsage: (store, query) => store.appDataUsage(...query.args),
	mutateAppData: (store, query, port) => store.mutateAppData(query.args[0], mutationAuthority(port)),
	removeAppData: (store, query, port) => store.removeAppData(query.args[0], mutationAuthority(port)),
	exactReviewDraft: (store, query) => store.exactReviewDraft(...query.args),
	lastReviewDraftScope: (store, query) => store.lastReviewDraftScope(...query.args),
	replaceExactReviewDraft: (store, query, port) =>
		store.replaceExactReviewDraft(query.args[0], mutationAuthority(port)),
	reviewHead: (store, query) => store.reviewHead(...query.args),
	reviewOperation: (store, query) => store.reviewOperation(...query.args),
	reviewSubmissions: (store, query) => store.reviewSubmissions(...query.args),
	placements: (store, query) => store.placements(...query.args),
	savePlacement: (store, query, port) => store.savePlacement(query.args[0], mutationAuthority(port)),
	feedback: (store, query) => store.feedback(...query.args),
	feedbackDestination: (store, query) => store.feedbackDestination(...query.args),
	reply: (store, query, port) => store.reply(query.args[0], mutationAuthority(port)),
	replies: (store, query) => store.replies(...query.args),
	freezeFeedback: (store, query, port) => store.freezeFeedback(query.args[0], mutationAuthority(port)),
	deliverFeedback: (store, query, port) => store.deliverFeedback(query.args[0], mutationAuthority(port)),
	appendReview: (store, query, port) => store.appendReview(query.args[0], mutationAuthority(port)),
	releaseFeedback: (store, query, port) => {
		store.releaseFeedback(query.args[0], mutationAuthority(port));
	},
	activeUses: (store, query) => store.activeUses(...query.args),
	pinned: (store, query) => store.pinned(...query.args),
	pin: (store, query, port) => store.pin(query.args[0], mutationAuthority(port)),
	unpin: (store, query, port) => store.unpin(query.args[0], mutationAuthority(port)),
	reference: (store, query) => store.reference(...query.args),
	references: (store, query) => store.references(...query.args),
	tombstones: (store, query) => store.tombstones(...query.args),
	tombstoned: (store, query) => store.tombstoned(...query.args),
	retained: (store, query) => store.retained(...query.args),
	retain: (store, query, port) => store.retain(query.args[0], mutationAuthority(port)),
	tombstone: (store, query, port) => store.tombstone(query.args[0], mutationAuthority(port)),
	cleanupCandidates: (store, query) => store.cleanupCandidates(...query.args),
	cleanupForTarget: (store, query) => store.cleanupForTarget(...query.args),
	installCaptureCleanup: (store, query, port) => store.installCaptureCleanup(query.args[0], mutationAuthority(port)),
	completeCaptureCleanup: (store, query, port) => store.completeCaptureCleanup(query.args[0], mutationAuthority(port)),
	reserve: (store, query) => store.reserve(...query.args),
	capture: (store, query) => store.capture(...query.args),
	fail: (store, query) => store.fail(...query.args),
	recordRegistry: (store, query) => store.recordRegistry(...query.args),
	read: (store, query) => store.read(...query.args),
	readBatch: (store, query) => store.readBatch(...query.args),
	bindingCreation: (store, query) => store.bindingCreation(...query.args),
	bindingChanges: (store, query) => store.bindingChanges(...query.args),
	recoveryAnchors: (store, query) => store.recoveryAnchors(...query.args),
	recoveryReceipts: (store, query) => store.recoveryReceipts(...query.args),
	receipts: (store, query) => store.receipts(...query.args),
	head: (store, query) => store.head(...query.args),
	version: (store, query) => store.version(...query.args),
	claim: (store, query) => store.claim(...query.args),
	committedPredecessors: (store, query) => store.committedPredecessors(...query.args),
	publishedReference: (store, query) => store.publishedReference(...query.args),
	earlierReferences: (store, query) => store.earlierReferences(...query.args),
	catalogueGeneration: (store) => store.catalogueGeneration(),
	catalogue: (store, query) => store.catalogue(...query.args),
	operations: (store, query) => store.operations(...query.args),
	versions: (store, query) => store.versions(...query.args),
	reserveCreate: (store, query) => store.reserveCreate(...query.args),
	reserveReference: (store, query) => store.reserveReference(...query.args),
	referenceDraft: (store, query) => store.referenceDraft(...query.args),
	reserveCopy: (store, query) => store.reserveCopy(...query.args),
	captureCopy: (store, query) => store.captureCopy(...query.args),
	commitCreate: (store, query, port) => store.commitCreate(query.args[0], createAuthority(port)),
	commitReference: (store, query, port) => store.commitReference(query.args[0], createAuthority(port)),
	commitCopy: (store, query, port) => store.commitCopy(query.args[0], createAuthority(port)),
	reserveCheckout: (store, query) => store.reserveCheckout(...query.args),
	commitCheckout: (store, query, port) => {
		const [reservation] = query.args;
		return store.commitCheckout(reservation, authority(port, reservation.expectedBinding));
	},
	commit: (store, query, port) => {
		const [capture] = query.args;
		return store.commit(capture, authority(port, capture.binding));
	},
};

function perform<Method extends keyof Queries>(
	store: SqlitePublications,
	query: Queries[Method],
	port: Readonly<MessagePort>,
): DatabaseResponse<Result<Method>> {
	if (typeof query.method !== "string" || !Object.hasOwn(dispatch, query.method)) {
		throw new TypeError("Unknown publication database operation", { cause: query });
	}
	const result = dispatch[query.method](store, query, port);
	return { status: "ok", result };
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
	if (error instanceof DraftAlreadyPublishedError) {
		return { status: "failed", kind: "draft-already-published", error };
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
		port.postMessage(perform(connection.store, query, port));
	} catch (error) {
		port.postMessage(failed(errorCause(error)));
	} finally {
		port.close();
	}
});
