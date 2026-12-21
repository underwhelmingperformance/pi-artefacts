import { open } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MessageChannel, Worker } from "node:worker_threads";

import { AppDataConflictError } from "../domain/app-data.ts";
import { BindingCheckoutConflictError, decodeBindingCheckoutRecord } from "../domain/binding-checkout.ts";
import { BindingCreateConflictError, decodeBindingCreateRecord } from "../domain/binding-create.ts";
import { CaptureCleanupConflictError } from "../domain/capture-cleanup.ts";
import {
	CopyAttachmentConflictError,
	decodeCopyAttachmentRecord,
	DraftAlreadyPublishedError,
} from "../domain/copy-attachment.ts";
import { InputLimitError, InputValidationError } from "../domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS } from "../domain/owned-files.ts";
import type { FileInputLimits } from "../domain/owned-files.ts";
import { parsePublicationScope, PublicationConflictError } from "../domain/publication.ts";
import { decodeReferenceAttachmentRecord, ReferenceAttachmentConflictError } from "../domain/reference-attachment.ts";
import { ReferenceConflictError, ReferenceLimitError, referenceRef } from "../domain/retained-reference.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { decodeBindingSnapshot, parseOperationKey } from "../domain/storage-model.ts";
import type { StorageIdentity } from "../domain/storage-model.ts";
import { consumePinDecision } from "./active-uses.ts";
import type { PinDecision } from "./active-uses.ts";
import type { BindingCheckoutGate } from "./binding-checkouts.ts";
import type { BindingCreateGate } from "./binding-creates.ts";
import { errorCause, PublicationFailurePersistenceError, StorageIoError } from "./errors.ts";
import { KernelLocks } from "./kernel-lock.ts";
import type { KernelLockProvider } from "./kernel-lock.ts";
import type { ManagedDirectory } from "./managed-descendants.ts";
import { acquireDirectoryLock } from "./managed-lock.ts";
import { PublicationCursorError, PublicationPage } from "./publication-pages.ts";
import { MutationDeniedError } from "./publication-thread.ts";
import type {
	Approval,
	ApprovalKind,
	DatabaseFailure,
	DatabaseRequest,
	DatabaseResponse,
	Queries,
	Result,
} from "./publication-thread.ts";
import type { PublicationGate } from "./publications.ts";
import { ReferenceProtectionError } from "./reference-protection.ts";
import { mapDrained, withClosedHandle } from "./sealed-tree-io.ts";
import { decodePendingCleanup, parseReceiptScope } from "./sqlite-publications.ts";
import { VersionCursorError, VersionPage } from "./version-pages.ts";

interface CommitAdmission<Revision = number> {
	readonly revision: Revision;
	readonly signal: Readonly<AbortSignal> | undefined;
}

type Authority = CommitAdmission & Pick<PublicationGate, "eligible" | "validate">;

type CreateAuthority = CommitAdmission & Pick<BindingCreateGate, "validate">;
type ApprovalHandler =
	| { readonly kind: "mutation"; readonly requireAuthority: (() => void) | undefined }
	| { readonly kind: "create"; readonly gate: CreateAuthority }
	| { readonly kind: "binding"; readonly gate: Authority };

function revisionOf(handler: ApprovalHandler | undefined) {
	return handler?.kind === "mutation" ? undefined : handler?.gate.revision;
}

function approve(handler: ApprovalHandler, request: Approval, signal?: Readonly<AbortSignal>): boolean {
	signal?.throwIfAborted();
	if (handler.kind === "mutation") {
		if (request.status !== "mutation") {
			return false;
		}
		handler.requireAuthority?.();
		signal?.throwIfAborted();
		return true;
	}
	if (request.status === "mutation") {
		return false;
	}
	handler.gate.signal?.throwIfAborted();
	const approved = checkBranch(handler, request);
	handler.gate.signal?.throwIfAborted();
	signal?.throwIfAborted();
	return approved;
}

function checkBranch(
	handler: Exclude<ApprovalHandler, { kind: "mutation" }>,
	request: Exclude<Approval, { status: "mutation" }>,
): boolean {
	if (handler.kind === "create") {
		return request.status === "create" && handler.gate.validate(request.origin);
	}
	if (request.status === "create") {
		return false;
	}
	const { gate } = handler;
	if (request.status === "predecessor") {
		return !gate.eligible(request.candidate);
	}
	const current = gate.validate(request.origin);
	return (
		current !== undefined && isDeepStrictEqual(decodeBindingSnapshot(current), decodeBindingSnapshot(request.binding))
	);
}

type Query = Exclude<DatabaseRequest, { readonly close: true }>["query"];

function failure(reply: DatabaseFailure, path: string): Error {
	const { error, kind } = reply;
	switch (kind) {
		case "cleanup-conflict": {
			return new CaptureCleanupConflictError(reply.reason, { cause: error });
		}
		case "mutation-denied": {
			return new MutationDeniedError();
		}
		case "reference-limit": {
			return new ReferenceLimitError(reply.limit, reply.maximum);
		}
		case "app-data-conflict": {
			return new AppDataConflictError(reply.reason);
		}
		case "review-conflict": {
			return new ReviewConflictError(reply.reason);
		}
		case "reference-conflict": {
			return new ReferenceConflictError(reply.id);
		}
		case "protection": {
			return new ReferenceProtectionError(reply.reason, reply.ref);
		}
		case "persistence": {
			return new PublicationFailurePersistenceError(failure(reply.primary, path), failure(reply.writeFailure, path));
		}
		case "combined": {
			return new AggregateError(reply.errors, error.message, { cause: error });
		}
		case "limit": {
			return new InputLimitError(reply.limit, reply.maximum, reply.actual);
		}
		case "defect": {
			return error;
		}
		case "publication-cursor": {
			return new PublicationCursorError();
		}
		case "cursor": {
			return new VersionCursorError();
		}
		case "input": {
			return new InputValidationError(error.message, { cause: error });
		}
		case "record": {
			return new StorageRecordError(reply.record, error);
		}
		case "database": {
			return new StorageIoError(path, error);
		}
		case "create-operation": {
			return new BindingCreateConflictError("operation", { cause: error });
		}
		case "create-origin": {
			return new BindingCreateConflictError("origin", { cause: error });
		}
		case "reference-operation": {
			return new ReferenceAttachmentConflictError("operation", { cause: error });
		}
		case "reference-origin": {
			return new ReferenceAttachmentConflictError("origin", { cause: error });
		}
		case "copy-operation": {
			return new CopyAttachmentConflictError("operation", { cause: error });
		}
		case "copy-origin": {
			return new CopyAttachmentConflictError("origin", { cause: error });
		}
		case "draft-already-published": {
			return new DraftAlreadyPublishedError({ cause: error });
		}
		case "checkout-operation": {
			return new BindingCheckoutConflictError("operation", { cause: error });
		}
		case "checkout-binding": {
			return new BindingCheckoutConflictError("binding", { cause: error });
		}
		case "generation":
		case "head":
		case "operation": {
			return new PublicationConflictError(kind, { cause: error });
		}
		default: {
			return new TypeError("Unknown publication failure", { cause: kind satisfies never });
		}
	}
}

const file = "artefacts.sqlite";
export const databaseMarker = "database.ready";

async function createPrivateFile(path: string): Promise<void> {
	try {
		const handle = await open(path, "wx", 0o600);
		await handle.close();
	} catch (error) {
		throw new StorageIoError(path, errorCause(error));
	}
}

export type PublicationOpenMode = "initial" | "reopen";

async function prepareDatabase(directory: ManagedDirectory, mode: PublicationOpenMode) {
	const path = join(directory.path, file);
	await directory.verify();
	await mapDrained(["-journal", "-wal", "-shm"], (suffix) => directory.file(file + suffix));
	const ready = await directory.root.file(databaseMarker);
	if (mode === "reopen" && !ready) {
		throw new UnsafeStoreEntryError(join(directory.root.path, databaseMarker));
	}
	const existing = await directory.file(file);
	if (existing) {
		return { path, verify: existing, ready };
	}
	if (ready) {
		throw new UnsafeStoreEntryError(path);
	}
	// Closing a separate descriptor can drop SQLite's process-wide locks on the same file.
	// Finish creating and closing the private file before any connection opens it.
	await createPrivateFile(path);
	const verify = await directory.file(file);
	if (!verify) {
		throw new UnsafeStoreEntryError(path);
	}
	return { path, verify, ready };
}

type Prepared = {
	[Method in keyof Queries]: { readonly query: Queries[Method] } & (ApprovalKind<Method> extends "none"
		? { readonly handler?: never }
		: { readonly handler: Extract<ApprovalHandler, { kind: ApprovalKind<Method> }> });
};

type Prepare<Method extends keyof Queries> = () => Prepared[Method];

type Send = <Method extends keyof Queries>(prepare: Prepare<Method>) => Promise<Result<Method>>;

class PublicationQueries {
	readonly #send: Send;
	readonly #limits: FileInputLimits;

	constructor(send: Send, { files, versionBytes }: FileInputLimits) {
		this.#send = send;
		this.#limits = { files, versionBytes };
	}

	appDataBackupHeader(...args: Queries["appDataBackupHeader"]["args"]): Promise<Result<"appDataBackupHeader">> {
		return this.#send<"appDataBackupHeader">(() => ({ query: { method: "appDataBackupHeader", args } }));
	}

	appDataInspection(...args: Queries["appDataInspection"]["args"]): Promise<Result<"appDataInspection">> {
		return this.#send<"appDataInspection">(() => ({ query: { method: "appDataInspection", args } }));
	}

	appDataRead(...args: Queries["appDataRead"]["args"]): Promise<Result<"appDataRead">> {
		return this.#send<"appDataRead">(() => ({ query: { method: "appDataRead", args } }));
	}

	appDataReceipt(...args: Queries["appDataReceipt"]["args"]): Promise<Result<"appDataReceipt">> {
		return this.#send<"appDataReceipt">(() => ({ query: { method: "appDataReceipt", args } }));
	}

	appDataLastRemoval(...args: Queries["appDataLastRemoval"]["args"]): Promise<Result<"appDataLastRemoval">> {
		return this.#send<"appDataLastRemoval">(() => ({ query: { method: "appDataLastRemoval", args } }));
	}

	appDataPreview(...args: Queries["appDataPreview"]["args"]): Promise<Result<"appDataPreview">> {
		return this.#send<"appDataPreview">(() => ({ query: { method: "appDataPreview", args } }));
	}

	appDataCandidates(...args: Queries["appDataCandidates"]["args"]): Promise<Result<"appDataCandidates">> {
		return this.#send<"appDataCandidates">(() => ({ query: { method: "appDataCandidates", args } }));
	}

	appDataUsage(...args: Queries["appDataUsage"]["args"]): Promise<Result<"appDataUsage">> {
		return this.#send<"appDataUsage">(() => ({ query: { method: "appDataUsage", args } }));
	}

	mutateAppData(
		input: Queries["mutateAppData"]["args"][0],
		requireAuthority: () => void,
	): Promise<Result<"mutateAppData">> {
		return this.#send<"mutateAppData">(() => ({
			query: { method: "mutateAppData", args: [input] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	removeAppData(
		input: Queries["removeAppData"]["args"][0],
		requireAuthority: () => void,
	): Promise<Result<"removeAppData">> {
		return this.#send<"removeAppData">(() => ({
			query: { method: "removeAppData", args: [input] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	exactReviewDraft(...args: Queries["exactReviewDraft"]["args"]): Promise<Result<"exactReviewDraft">> {
		return this.#send<"exactReviewDraft">(() => ({ query: { method: "exactReviewDraft", args } }));
	}

	lastReviewDraftScope(...args: Queries["lastReviewDraftScope"]["args"]): Promise<Result<"lastReviewDraftScope">> {
		return this.#send<"lastReviewDraftScope">(() => ({ query: { method: "lastReviewDraftScope", args } }));
	}

	replaceExactReviewDraft(
		input: Queries["replaceExactReviewDraft"]["args"][0],
		requireAuthority: () => void,
	): Promise<Result<"replaceExactReviewDraft">> {
		return this.#send<"replaceExactReviewDraft">(() => ({
			query: { method: "replaceExactReviewDraft", args: [input] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	reviewHead(...args: Queries["reviewHead"]["args"]): Promise<Result<"reviewHead">> {
		return this.#send<"reviewHead">(() => ({ query: { method: "reviewHead", args } }));
	}

	reviewOperation(...args: Queries["reviewOperation"]["args"]): Promise<Result<"reviewOperation">> {
		return this.#send<"reviewOperation">(() => ({ query: { method: "reviewOperation", args } }));
	}

	reviewSubmissions(...args: Queries["reviewSubmissions"]["args"]): Promise<Result<"reviewSubmissions">> {
		return this.#send<"reviewSubmissions">(() => ({ query: { method: "reviewSubmissions", args } }));
	}

	placements(...args: Queries["placements"]["args"]): Promise<Result<"placements">> {
		return this.#send<"placements">(() => ({ query: { method: "placements", args } }));
	}

	savePlacement(
		input: Queries["savePlacement"]["args"][0],
		requireAuthority: () => void,
	): Promise<Result<"savePlacement">> {
		return this.#send<"savePlacement">(() => ({
			query: { method: "savePlacement", args: [input] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	feedback(...args: Queries["feedback"]["args"]): Promise<Result<"feedback">> {
		return this.#send<"feedback">(() => ({ query: { method: "feedback", args } }));
	}

	feedbackDestination(...args: Queries["feedbackDestination"]["args"]): Promise<Result<"feedbackDestination">> {
		return this.#send<"feedbackDestination">(() => ({ query: { method: "feedbackDestination", args } }));
	}

	reply(input: Queries["reply"]["args"][0], requireAuthority: () => void): Promise<Result<"reply">> {
		return this.#send<"reply">(() => ({
			query: { method: "reply", args: [input] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	replies(...args: Queries["replies"]["args"]): Promise<Result<"replies">> {
		return this.#send<"replies">(() => ({ query: { method: "replies", args } }));
	}

	freezeFeedback(
		input: Queries["freezeFeedback"]["args"][0],
		requireAuthority: () => void,
	): Promise<Result<"freezeFeedback">> {
		return this.#send<"freezeFeedback">(() => ({
			query: { method: "freezeFeedback", args: [input] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	deliverFeedback(
		input: Queries["deliverFeedback"]["args"][0],
		requireAuthority: () => void,
	): Promise<Result<"deliverFeedback">> {
		return this.#send<"deliverFeedback">(() => ({
			query: { method: "deliverFeedback", args: [input] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	releaseFeedback(
		input: Queries["releaseFeedback"]["args"][0],
		requireAuthority: () => void,
	): Promise<Result<"releaseFeedback">> {
		return this.#send<"releaseFeedback">(() => ({
			query: { method: "releaseFeedback", args: [input] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	appendReview(
		input: Queries["appendReview"]["args"][0],
		requireAuthority: () => void,
	): Promise<Result<"appendReview">> {
		return this.#send<"appendReview">(() => ({
			query: { method: "appendReview", args: [input] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	activeUses(...args: Queries["activeUses"]["args"]): Promise<Result<"activeUses">> {
		return this.#send<"activeUses">(() => ({ query: { method: "activeUses", args } }));
	}

	pinned(...args: Queries["pinned"]["args"]): Promise<Result<"pinned">> {
		return this.#send<"pinned">(() => ({ query: { method: "pinned", args } }));
	}

	pin(decision: PinDecision<Queries["pin"]["args"][0]>): Promise<Result<"pin">> {
		return this.#send<"pin">(() => ({
			query: { method: "pin", args: [consumePinDecision(decision)] },
			handler: { kind: "mutation", requireAuthority: undefined },
		}));
	}

	unpin(decision: PinDecision<Queries["unpin"]["args"][0]>): Promise<Result<"unpin">> {
		return this.#send<"unpin">(() => ({
			query: { method: "unpin", args: [consumePinDecision(decision)] },
			handler: { kind: "mutation", requireAuthority: undefined },
		}));
	}

	reference(...args: Queries["reference"]["args"]): Promise<Result<"reference">> {
		return this.#send<"reference">(() => ({ query: { method: "reference", args } }));
	}

	references(...args: Queries["references"]["args"]): Promise<Result<"references">> {
		return this.#send<"references">(() => ({ query: { method: "references", args } }));
	}

	tombstones(...args: Queries["tombstones"]["args"]): Promise<Result<"tombstones">> {
		return this.#send<"tombstones">(() => ({ query: { method: "tombstones", args } }));
	}

	tombstoned(...args: Queries["tombstoned"]["args"]): Promise<Result<"tombstoned">> {
		return this.#send<"tombstoned">(() => ({ query: { method: "tombstoned", args } }));
	}

	retained(...args: Queries["retained"]["args"]): Promise<Result<"retained">> {
		return this.#send<"retained">(() => ({ query: { method: "retained", args } }));
	}

	retain(input: Queries["retain"]["args"][0], requireAuthority?: () => void): Promise<Result<"retain">> {
		return this.#send<"retain">(() => ({
			query: { method: "retain", args: [input] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	tombstone(input: Queries["tombstone"]["args"][0]): Promise<Result<"tombstone">> {
		return this.#send<"tombstone">(() => ({
			query: { method: "tombstone", args: [input] },
			handler: { kind: "mutation", requireAuthority: undefined },
		}));
	}

	cleanupCandidates(...[scope, ...page]: Queries["cleanupCandidates"]["args"]): Promise<Result<"cleanupCandidates">> {
		return this.#send<"cleanupCandidates">(() => ({
			query: { method: "cleanupCandidates", args: [parsePublicationScope(scope), ...page] },
		}));
	}

	cleanupForTarget(target: Queries["cleanupForTarget"]["args"][0]): Promise<Result<"cleanupForTarget">> {
		return this.#send<"cleanupForTarget">(() => ({
			query: { method: "cleanupForTarget", args: [parseOperationKey(target)] },
		}));
	}

	installCaptureCleanup(
		input: Queries["installCaptureCleanup"]["args"][0],
		requireAuthority?: () => void,
	): Promise<Result<"installCaptureCleanup">> {
		return this.#send<"installCaptureCleanup">(() => ({
			query: { method: "installCaptureCleanup", args: [decodePendingCleanup(input, this.#limits)] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	completeCaptureCleanup(
		input: Queries["completeCaptureCleanup"]["args"][0],
		requireAuthority?: () => void,
	): Promise<Result<"completeCaptureCleanup">> {
		return this.#send<"completeCaptureCleanup">(() => ({
			query: { method: "completeCaptureCleanup", args: [decodePendingCleanup(input, this.#limits)] },
			handler: { kind: "mutation", requireAuthority },
		}));
	}

	reserve(...args: Queries["reserve"]["args"]): Promise<Result<"reserve">> {
		return this.#send<"reserve">(() => ({ query: { method: "reserve", args } }));
	}

	capture(...args: Queries["capture"]["args"]): Promise<Result<"capture">> {
		return this.#send<"capture">(() => ({ query: { method: "capture", args } }));
	}

	fail(...args: Queries["fail"]["args"]): Promise<Result<"fail">> {
		return this.#send<"fail">(() => ({ query: { method: "fail", args } }));
	}

	commit(capture: Queries["commit"]["args"][0], gate: Authority): Promise<Result<"commit">> {
		return this.#send<"commit">(() => ({
			query: { method: "commit", args: [capture] },
			handler: { kind: "binding", gate },
		}));
	}

	reserveCreate(input: Queries["reserveCreate"]["args"][0]): Promise<Result<"reserveCreate">> {
		return this.#send<"reserveCreate">(() => ({
			query: { method: "reserveCreate", args: [decodeBindingCreateRecord(input)] },
		}));
	}

	commitCreate(input: Queries["commitCreate"]["args"][0], gate: CreateAuthority): Promise<Result<"commitCreate">> {
		return this.#send<"commitCreate">(() => ({
			query: { method: "commitCreate", args: [decodeBindingCreateRecord(input)] },
			handler: { kind: "create", gate },
		}));
	}

	reserveReference(
		input: Queries["reserveReference"]["args"][0],
		initialFiles?: Queries["reserveReference"]["args"][1],
	): Promise<Result<"reserveReference">> {
		return this.#send<"reserveReference">(() => ({
			query: { method: "reserveReference", args: [decodeReferenceAttachmentRecord(input), initialFiles] },
		}));
	}

	referenceDraft(operation: Queries["referenceDraft"]["args"][0]): Promise<Result<"referenceDraft">> {
		return this.#send<"referenceDraft">(() => ({
			query: { method: "referenceDraft", args: [parseOperationKey(operation)] },
		}));
	}

	commitReference(
		input: Queries["commitReference"]["args"][0],
		gate: CreateAuthority,
	): Promise<Result<"commitReference">> {
		return this.#send<"commitReference">(() => ({
			query: { method: "commitReference", args: [decodeReferenceAttachmentRecord(input)] },
			handler: { kind: "create", gate },
		}));
	}

	reserveCopy(input: Queries["reserveCopy"]["args"][0]): Promise<Result<"reserveCopy">> {
		return this.#send<"reserveCopy">(() => ({
			query: { method: "reserveCopy", args: [decodeCopyAttachmentRecord(input, undefined, this.#limits)] },
		}));
	}

	captureCopy(input: Queries["captureCopy"]["args"][0]): Promise<Result<"captureCopy">> {
		return this.#send<"captureCopy">(() => ({
			query: { method: "captureCopy", args: [decodeCopyAttachmentRecord(input, undefined, this.#limits)] },
		}));
	}

	commitCopy(input: Queries["commitCopy"]["args"][0], gate: CreateAuthority): Promise<Result<"commitCopy">> {
		return this.#send<"commitCopy">(() => ({
			query: { method: "commitCopy", args: [decodeCopyAttachmentRecord(input, undefined, this.#limits)] },
			handler: { kind: "create", gate },
		}));
	}

	reserveCheckout(input: Queries["reserveCheckout"]["args"][0]): Promise<Result<"reserveCheckout">> {
		return this.#send<"reserveCheckout">(() => ({
			query: { method: "reserveCheckout", args: [decodeBindingCheckoutRecord(input)] },
		}));
	}

	commitCheckout(
		input: Queries["commitCheckout"]["args"][0],
		gate: Omit<Authority, "validate"> & Pick<BindingCheckoutGate, "validate">,
	): Promise<Result<"commitCheckout">> {
		return this.#send<"commitCheckout">(() => {
			const reservation = decodeBindingCheckoutRecord(input);
			return {
				query: { method: "commitCheckout", args: [reservation] },
				handler: {
					kind: "binding",
					gate: {
						get revision() {
							return gate.revision;
						},
						get signal() {
							return gate.signal;
						},
						eligible: (candidate) => gate.eligible(candidate),
						validate: (origin) => gate.validate(origin, reservation.workspaceId),
					},
				},
			};
		});
	}

	recordRegistry(...args: Queries["recordRegistry"]["args"]): Promise<Result<"recordRegistry">> {
		return this.#send<"recordRegistry">(() => ({ query: { method: "recordRegistry", args } }));
	}

	read(...args: Queries["read"]["args"]): Promise<Result<"read">> {
		return this.#send<"read">(() => ({ query: { method: "read", args } }));
	}

	readBatch(...args: Queries["readBatch"]["args"]): Promise<Result<"readBatch">> {
		return this.#send<"readBatch">(() => ({ query: { method: "readBatch", args } }));
	}

	bindingCreation(...args: Queries["bindingCreation"]["args"]): Promise<Result<"bindingCreation">> {
		return this.#send<"bindingCreation">(() => ({ query: { method: "bindingCreation", args } }));
	}

	bindingChanges(...args: Queries["bindingChanges"]["args"]): Promise<Result<"bindingChanges">> {
		return this.#send<"bindingChanges">(() => ({ query: { method: "bindingChanges", args } }));
	}

	recoveryAnchors(...args: Queries["recoveryAnchors"]["args"]): Promise<Result<"recoveryAnchors">> {
		return this.#send<"recoveryAnchors">(() => ({ query: { method: "recoveryAnchors", args } }));
	}

	recoveryReceipts(...[scope, ...page]: Queries["recoveryReceipts"]["args"]): Promise<Result<"recoveryReceipts">> {
		return this.#send<"recoveryReceipts">(() => ({
			query: { method: "recoveryReceipts", args: [parsePublicationScope(scope), ...page] },
		}));
	}

	receipts(...[limit, after, scope]: Queries["receipts"]["args"]): Promise<Result<"receipts">> {
		return this.#send<"receipts">(() => ({
			query: { method: "receipts", args: [limit, after, parseReceiptScope(scope)] },
		}));
	}

	head(...args: Queries["head"]["args"]): Promise<Result<"head">> {
		return this.#send<"head">(() => ({ query: { method: "head", args } }));
	}

	version(...args: Queries["version"]["args"]): Promise<Result<"version">> {
		return this.#send<"version">(() => ({ query: { method: "version", args } }));
	}

	claim(ref: Queries["claim"]["args"][0]): Promise<Result<"claim">> {
		return this.#send<"claim">(() => ({ query: { method: "claim", args: [referenceRef(ref)] } }));
	}

	committedPredecessors(
		...[binding, ...page]: Queries["committedPredecessors"]["args"]
	): Promise<Result<"committedPredecessors">> {
		return this.#send<"committedPredecessors">(() => ({
			query: { method: "committedPredecessors", args: [decodeBindingSnapshot(binding), ...page] },
		}));
	}

	publishedReference(ref: Queries["publishedReference"]["args"][0]): Promise<Result<"publishedReference">> {
		return this.#send<"publishedReference">(() => ({
			query: { method: "publishedReference", args: [referenceRef(ref)] },
		}));
	}

	earlierReferences(...args: Queries["earlierReferences"]["args"]): Promise<Result<"earlierReferences">> {
		return this.#send<"earlierReferences">(() => ({ query: { method: "earlierReferences", args } }));
	}

	catalogueGeneration(): Promise<Result<"catalogueGeneration">> {
		return this.#send<"catalogueGeneration">(() => ({ query: { method: "catalogueGeneration", args: [] } }));
	}

	catalogue(...args: Queries["catalogue"]["args"]): Promise<Result<"catalogue">> {
		return this.#send<"catalogue">(() => ({ query: { method: "catalogue", args } }));
	}

	operations(scope: unknown, filter: unknown): Promise<Result<"operations">> {
		return this.#send<"operations">(() => ({
			query: { method: "operations", args: [parsePublicationScope(scope), PublicationPage.input(filter)] },
		}));
	}

	versions(
		input: Queries["versions"]["args"][0],
		order: Queries["versions"]["args"][1] = "oldest",
	): Promise<Result<"versions">> {
		return this.#send<"versions">(() => ({ query: { method: "versions", args: [VersionPage.input(input), order] } }));
	}
}

async function abortOpen(resource: Readonly<AsyncDisposable>, openingFailure: unknown): Promise<never> {
	const primary = errorCause(openingFailure);
	const [closed] = await Promise.allSettled([resource[Symbol.asyncDispose]()]);
	if (closed.status === "rejected" && closed.reason !== primary) {
		throw new AggregateError([primary, errorCause(closed.reason)], "Opening and closing the database failed", {
			cause: primary,
		});
	}
	throw primary;
}

function startPublicationWorker(): Worker {
	const script = new URL("dist/node/storage/publication-worker.js", import.meta.resolve("pi-artefacts/package.json"));
	return new Worker(script, { env: {}, execArgv: [] });
}

export class PublicationConnection extends PublicationQueries implements AsyncDisposable {
	readonly #verify: () => Promise<void>;
	readonly #worker: Worker;
	readonly #path: string;
	readonly #exit: Promise<void>;
	#closed = false;
	#failure: Error | undefined;

	private constructor(path: string, verify: () => Promise<void>, limits: FileInputLimits, startWorker: () => Worker) {
		super(<Method extends keyof Queries>(prepare: Prepare<Method>) => {
			try {
				const { query, handler } = prepare();
				return this.#request<Result<Method>>(query, handler);
			} catch (error) {
				return Promise.reject(errorCause(error));
			}
		}, limits);
		this.#verify = verify;
		this.#path = path;
		this.#worker = startWorker();
		const exit = Promise.withResolvers<void>();
		this.#exit = exit.promise;
		this.#worker.on("error", (error) => {
			this.#failure = errorCause(error);
		});
		this.#worker.once("exit", (code) => {
			if (code !== 0 || !this.#closed) {
				this.#failure ??= new Error(`Publication worker exited with status ${code}`);
			}
			this.#closed = true;
			exit.resolve();
		});
	}

	static scoped(
		signal: Readonly<AbortSignal> | undefined,
		limits: FileInputLimits,
		track: <Value>(operation: () => Promise<Value>) => Promise<Value>,
		connection: () => Promise<PublicationConnection>,
	): PublicationQueries {
		return new PublicationQueries(<Method extends keyof Queries>(prepare: Prepare<Method>) => {
			try {
				const { query, handler } = prepare();
				const admission = handler === undefined ? undefined : { revision: revisionOf(handler), signal };
				const request = structuredClone(query);
				return track(async () => {
					const database = await connection();
					await database.#verify();
					return database.#request<Result<Method>>(request, handler, admission);
				});
			} catch (error) {
				return track(() => Promise.reject(errorCause(error)));
			}
		}, limits);
	}

	static async exists(directory: ManagedDirectory): Promise<boolean> {
		return Boolean((await directory.root.file(databaseMarker)) ?? (await directory.file(file)));
	}

	static async open(
		directory: ManagedDirectory,
		identity: StorageIdentity,
		limits = DEFAULT_FILE_INPUT_LIMITS,
		locks: KernelLockProvider = new KernelLocks(),
		mode: PublicationOpenMode = "initial",
		startWorker: () => Worker = startPublicationWorker,
	): Promise<PublicationConnection> {
		const lock = await acquireDirectoryLock(directory, "artefacts.sqlite.lock", locks, {
			requireDescriptorIdentity: true,
		});
		const pending = new AsyncDisposableStack();
		try {
			return await withClosedHandle(lock.native, () =>
				lock.native.run(async () => {
					await lock.verify();
					const { path, verify, ready } = await prepareDatabase(directory, mode);
					await lock.verify();
					const connection = pending.use(new PublicationConnection(path, verify, limits, startWorker));
					await connection.#request<void>({ method: "open", path, identity, limits, initialise: !ready });
					await verify();
					await lock.verify();
					await (ready ? ready() : createPrivateFile(join(directory.root.path, databaseMarker)));
					return connection;
				}),
			);
		} catch (error) {
			return abortOpen(pending, error);
		}
	}

	async #request<Value>(
		query: Query,
		handler?: ApprovalHandler,
		admission?: CommitAdmission<number | undefined>,
	): Promise<Value> {
		if (this.#closed || this.#failure) {
			throw this.#failure ?? new Error("The publication database has closed");
		}
		const revision = admission?.revision ?? revisionOf(handler);
		const { port1, port2 } = new MessageChannel();
		const response = Promise.withResolvers<Value>();
		let denied: Error | undefined = undefined;
		const interrupted = () => {
			response.resolve(this.#interrupted());
		};
		port1.once("close", interrupted);
		port1.on("message", (reply: DatabaseResponse<Value>) => {
			if (
				reply.status === "mutation" ||
				reply.status === "authorise" ||
				reply.status === "predecessor" ||
				reply.status === "create"
			) {
				let approved = false;
				try {
					approved =
						handler !== undefined &&
						revisionOf(handler) === revision &&
						approve(handler, reply, admission?.signal) &&
						revisionOf(handler) === revision;
				} catch (error) {
					denied = errorCause(error);
				} finally {
					Atomics.store(reply.decision, 0, approved ? 1 : -1);
					Atomics.notify(reply.decision, 0);
				}
				return;
			}
			if (reply.status === "failed") {
				const cause = failure(reply, this.#path);
				if (
					denied &&
					reply.kind !== "mutation-denied" &&
					reply.kind !== "generation" &&
					reply.kind !== "checkout-binding" &&
					reply.kind !== "create-origin" &&
					reply.kind !== "reference-origin" &&
					reply.kind !== "copy-origin"
				) {
					response.reject(
						new AggregateError([denied, cause], "Publication authority and rollback failed", { cause: denied }),
					);
					return;
				}
				response.reject(denied ?? cause);
				return;
			}
			response.resolve(reply.result);
		});
		try {
			this.#worker.postMessage({ query, port: port2 } satisfies DatabaseRequest, [port2]);
		} catch (error) {
			port2.close();
			response.reject(errorCause(error));
		}
		try {
			return await response.promise;
		} finally {
			port1.off("close", interrupted);
			port1.close();
		}
	}

	async #interrupted(): Promise<never> {
		await this.close();
		throw new Error("The publication worker closed without replying");
	}

	get available(): boolean {
		return !this.#closed && !this.#failure;
	}

	async reopen(acquire: (mode: "reopen") => Promise<PublicationConnection>): Promise<PublicationConnection> {
		await this.#exit;
		await this.#verify();

		const replacement = await acquire("reopen");
		try {
			await this.#verify();
			await replacement.#verify();
			return replacement;
		} catch (error) {
			return abortOpen(replacement, error);
		}
	}

	async close(): Promise<void> {
		if (!this.#closed) {
			this.#closed = true;
			this.#worker.postMessage({ close: true } satisfies DatabaseRequest, []);
		}
		await this.#exit;
		if (this.#failure) {
			throw this.#failure;
		}
	}

	[Symbol.asyncDispose]() {
		return this.close();
	}
}
