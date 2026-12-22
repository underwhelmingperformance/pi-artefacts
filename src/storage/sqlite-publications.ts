import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import type { ReadonlyDeep } from "type-fest";

import { parseIdentifier } from "../api/identifiers.ts";
import type {
	AnnotationId,
	ArtefactId,
	BatchId,
	BindingId,
	BindingSnapshot,
	DraftId,
	Generation,
	OperationId,
	OperationsInput,
	Page,
	RegistryStatus,
	ReplyId,
	VersionInfo,
	VersionRef,
	VersionsInput,
} from "../api/types.ts";
import type { ActiveUseRecord } from "../domain/active-use.ts";
import type { AppDataList, AppDataRemovalOperation } from "../domain/app-data.ts";
import {
	BindingCheckoutConflictError,
	checkoutOwner,
	decodeBindingCheckoutRecord,
} from "../domain/binding-checkout.ts";
import type { BindingCheckoutRecord } from "../domain/binding-checkout.ts";
import { bindingCreateOwner, BindingCreateConflictError, decodeBindingCreateRecord } from "../domain/binding-create.ts";
import type { BindingCreateRecord } from "../domain/binding-create.ts";
import {
	CaptureCleanupConflictError,
	captureCleanupPayloadLayout,
	captureCleanupProofSlots,
	decodeCaptureCleanupRecord,
	retiredCapture,
} from "../domain/capture-cleanup.ts";
import type {
	CaptureCleanupCandidate,
	CaptureCleanupRecord,
	PendingCaptureCleanup,
	RetiredCapture,
} from "../domain/capture-cleanup.ts";
import { compareCapturePaths, parseCaptureInventory } from "../domain/capture-inventory.ts";
import {
	copyAttachmentOwner,
	CopyAttachmentConflictError,
	decodeCopyAttachmentRecord,
	DraftAlreadyPublishedError,
} from "../domain/copy-attachment.ts";
import type { CopyAttachmentRecord } from "../domain/copy-attachment.ts";
import { checkDraftPaths } from "../domain/draft.ts";
import type { ExactReviewDraftRecord } from "../domain/exact-review-draft.ts";
import type { FeedbackSelection } from "../domain/feedback.ts";
import { FILE_PATH_LIMITS } from "../domain/file-path.ts";
import { arrayValues, fixedDataFields, InputValidationError, requireWellFormedText } from "../domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS, OwnedFiles } from "../domain/owned-files.ts";
import type { CapturedFile, FileInputLimits } from "../domain/owned-files.ts";
import {
	committedOperation,
	decodePublicationRegistry,
	decodeStoredPublicationRecord,
	effectivePublicationAppData,
	failPublication,
	parsePublicationScope,
	PUBLICATION_RECORD_PREFIX,
	publicationAppDataMatchesBase,
	publicationFields,
	publicationFollowsHead,
	publicationRecordId,
	publicationRecordContinues,
	PublicationConflictError,
	requirePendingFilePublicationRequest,
	uncommittedOperation,
} from "../domain/publication.ts";
import type {
	DraftPublicationReservation,
	FailedPublicationRecord,
	InitialArtefact,
	PublicationFailure,
	PublicationOperation,
	PublicationRecord,
	PublicationScope,
	StoredPublicationRecord,
} from "../domain/publication.ts";
import {
	attachmentOwner,
	decodeReferenceAttachmentRecord,
	ReferenceAttachmentConflictError,
} from "../domain/reference-attachment.ts";
import type { ReferenceAttachmentRecord } from "../domain/reference-attachment.ts";
import type { DurableReference } from "../domain/retained-reference.ts";
import { referenceRef } from "../domain/retained-reference.ts";
import type { ReviewChange } from "../domain/review-change.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import type { PlacementChange } from "../domain/review-placement.ts";
import { decodeReviewReply } from "../domain/review-reply.ts";
import type { ReviewReply } from "../domain/review-reply.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import {
	decodeBindingSnapshot,
	decodeStorageIdentity,
	operationKeyDigest,
	parseOperationKey,
} from "../domain/storage-model.ts";
import type { AllocationClaim, OperationKey, PublicationEvidence, StorageIdentity } from "../domain/storage-model.ts";
import { bindingChange, isCopyAttachment, isReferenceAttachment } from "../domain/stored-operation.ts";
import type { BindingChange, StoredOperation } from "../domain/stored-operation.ts";
import type { BindingCheckoutGate } from "./binding-checkouts.ts";
import type { BindingCreateGate } from "./binding-creates.ts";
import { errorCause, PublicationFailurePersistenceError } from "./errors.ts";
import type { CommittedPredecessor } from "./publication-namespace.ts";
import { publicationListingDigest, PublicationPage } from "./publication-pages.ts";
import type { PublicationGate } from "./publications.ts";
import { ReferenceProtectionError } from "./reference-protection.ts";
import { SqliteAppData, appDataSchema } from "./sqlite-app-data.ts";
import type { AppDataChange, AppDataRemoval } from "./sqlite-app-data.ts";
import { SqliteReferences, referenceSchema, retainedReferenceIds } from "./sqlite-references.ts";
import type { PinRemoval } from "./sqlite-references.ts";
import { SqliteReviews, reviewSchema } from "./sqlite-reviews.ts";
import type { ReviewSubmissionRequest } from "./sqlite-reviews.ts";
import { VersionPage } from "./version-pages.ts";
import type { VersionHistory, VersionOrder } from "./version-pages.ts";

type CatalogueEntry = {
	readonly id: ArtefactId;
	readonly initialArtefact: InitialArtefact;
} & (
	| { readonly versionCount: 0; readonly head?: never }
	| { readonly versionCount: number; readonly head: VersionInfo }
);

export interface PublishedReference {
	readonly version: VersionInfo;
	readonly publication: PublicationEvidence;
	readonly initialArtefact: InitialArtefact;
	readonly head: VersionRef;
	readonly previousRef: VersionRef | undefined;
}

export type ProposedPublication = Pick<
	PublicationRecord,
	"operation" | "requestDigest" | "binding" | "origin" | "base_version" | "initialArtefact"
> & {
	readonly generation: Generation;
} & (
		| {
				readonly state: "reserved";
				readonly requestedAppData?: boolean;
				readonly version: Omit<VersionInfo, "ref" | "appData">;
		  }
		| {
				readonly state: "draft-reserved";
				readonly draftSource: DraftPublicationReservation["draftSource"];
				readonly version: Omit<VersionInfo, "ref" | "appData" | "files" | "sha256">;
		  }
	);

type Creation = BindingCreateRecord | CopyAttachmentRecord;
type NewBinding = Creation | ReferenceAttachmentRecord;

interface BindingChangeRange {
	readonly exclude: readonly string[];
	readonly through: string | undefined;
}

interface StoredReceipt {
	readonly record: StoredOperation;
	readonly bytes: number;
}

export interface RecoveryReceipts extends Page<Exclude<StoredOperation, CaptureCleanupRecord>> {
	readonly generation: string;
}

interface ReceiptScope {
	readonly sessionId: string;
	readonly consumerId?: string;
}

type Captured = PublicationRecord & { readonly state: "capturing" };
type Committed = PublicationRecord & { readonly state: "committed" };
type Row = Readonly<Record<string, unknown>>;
type Connection = Readonly<Pick<DatabaseSync, "isTransaction" | "exec" | "prepare">>;

// A reservation already owns its number. Only the committed index contributes to the visible history.
const schema = `
	${referenceSchema}
	${reviewSchema}
	${appDataSchema}
	CREATE TABLE IF NOT EXISTS store (
		id TEXT PRIMARY KEY,
		singleton INTEGER NOT NULL UNIQUE DEFAULT 1 CHECK (singleton = 1),
		pin_revision INTEGER NOT NULL DEFAULT 0 CHECK (pin_revision BETWEEN 0 AND 9007199254740991),
		catalogue_revision TEXT NOT NULL DEFAULT (lower(hex(randomblob(32))))
	) STRICT;
	CREATE TABLE IF NOT EXISTS operation (
		operation_key TEXT PRIMARY KEY,
		receipt TEXT NOT NULL CHECK (json_valid(receipt)),
		checksum TEXT NOT NULL,
		capture_number INTEGER CHECK (capture_number BETWEEN 1 AND 9007199254740991),
		store_id TEXT AS (json_extract(receipt, '$.operation.storageId')) NOT NULL REFERENCES store(id),
		session_id TEXT AS (json_extract(receipt, '$.operation.sessionId')) NOT NULL,
		consumer_id TEXT AS (json_extract(receipt, '$.operation.consumerId')) NOT NULL,
		kind TEXT AS (json_extract(receipt, '$.kind')) NOT NULL
			CHECK (kind IN ('publish', 'checkout', 'create', 'attach', 'capture-cleanup')),
		cleanup_target TEXT AS (json_extract(receipt, '$.target.operationId'))
			CHECK ((cleanup_target IS NOT NULL) = (kind = 'capture-cleanup')),
		artefact TEXT AS (CASE
			WHEN kind = 'publish' THEN json_extract(receipt, '$.result.version.ref.artefactId')
			WHEN kind = 'create' OR (kind = 'attach' AND json_extract(receipt, '$.request.mode') = 'copy')
				THEN json_extract(receipt, '$.result.binding.artefactId')
		END),
		version INTEGER AS (json_extract(receipt, '$.result.version.ref.version')) CHECK (version > 0),
		binding TEXT AS (CASE
			WHEN kind IN ('create', 'attach') THEN json_extract(receipt, '$.result.binding.id')
			ELSE json_extract(receipt, '$.origin.bindingId')
		END) CHECK ((binding IS NULL) = (kind = 'capture-cleanup')),
		anchor_entry TEXT AS (json_extract(receipt, '$.origin.anchorEntryId')),
		generation TEXT AS (json_extract(receipt, '$.origin.bindingGeneration'))
			CHECK ((generation IS NULL) = (kind IN ('create', 'attach', 'capture-cleanup'))),
		successor TEXT AS (CASE kind
			WHEN 'publish' THEN json_extract(receipt, '$.result.successorBinding.generation')
			ELSE json_extract(receipt, '$.result.binding.generation')
		END) CHECK ((successor IS NULL) = (kind = 'capture-cleanup')),
		source_draft TEXT AS (CASE kind
			WHEN 'publish' THEN json_extract(receipt, '$.binding.draft.id')
			WHEN 'checkout' THEN json_extract(receipt, '$.expectedBinding.draft.id')
		END),
		new_draft TEXT AS (json_extract(receipt, '$.result.binding.draft.id'))
			CHECK ((new_draft IS NULL) = (kind IN ('publish', 'capture-cleanup'))),
		state TEXT AS (json_extract(receipt, '$.state')) NOT NULL
			CHECK (state IN ('draft-reserved', 'reserved', 'capturing', 'failed', 'draft-failed', 'committed')),
		status TEXT AS (CASE
			WHEN state = 'committed' THEN 'committed'
			WHEN state IN ('failed', 'draft-failed') THEN 'failed'
			ELSE 'pending'
		END) NOT NULL,
		CHECK (CASE kind
			WHEN 'publish' THEN artefact IS NOT NULL AND version IS NOT NULL
			WHEN 'create' THEN artefact IS NOT NULL AND version IS NULL AND state IN ('reserved', 'committed')
			WHEN 'attach' THEN version IS NULL AND state IN ('reserved', 'committed')
			WHEN 'capture-cleanup' THEN artefact IS NULL AND version IS NULL AND state = 'committed'
			WHEN 'checkout' THEN artefact IS NULL AND version IS NULL AND state IN ('reserved', 'committed')
		END),
		UNIQUE (successor),
		UNIQUE (new_draft)
	) STRICT;
	CREATE TABLE IF NOT EXISTS reference_draft (
		operation_key TEXT NOT NULL REFERENCES operation(operation_key),
		path TEXT NOT NULL,
		payload BLOB NOT NULL,
		PRIMARY KEY (operation_key, path)
	) STRICT;
	CREATE VIEW IF NOT EXISTS publication AS SELECT * FROM operation WHERE kind = 'publish';
	CREATE UNIQUE INDEX IF NOT EXISTS capture_by_number ON operation(session_id, consumer_id, capture_number)
		WHERE capture_number IS NOT NULL;
	CREATE UNIQUE INDEX IF NOT EXISTS cleanup_by_target ON operation(session_id, consumer_id, cleanup_target)
		WHERE kind = 'capture-cleanup';
	CREATE UNIQUE INDEX IF NOT EXISTS reserved_version ON operation(artefact, version);
	CREATE UNIQUE INDEX IF NOT EXISTS created_binding ON operation(binding) WHERE kind IN ('create', 'attach');
	CREATE UNIQUE INDEX IF NOT EXISTS created_artefact ON operation(artefact) WHERE kind IN ('create', 'attach');
	CREATE INDEX IF NOT EXISTS catalogue_entry ON operation(artefact, version)
		WHERE state = 'committed' AND artefact IS NOT NULL;
	CREATE TRIGGER IF NOT EXISTS catalogue_changed AFTER UPDATE OF receipt ON operation
	WHEN NEW.state = 'committed' AND OLD.state <> NEW.state AND NEW.artefact IS NOT NULL BEGIN
		UPDATE store SET catalogue_revision = lower(hex(randomblob(32)));
	END;
	CREATE INDEX IF NOT EXISTS published_version ON operation(artefact, version)
		WHERE kind = 'publish' AND state = 'committed';
	CREATE INDEX IF NOT EXISTS operation_scope ON operation(session_id, consumer_id, operation_key)
		WHERE kind <> 'capture-cleanup';
	CREATE INDEX IF NOT EXISTS operation_status ON operation(session_id, consumer_id, status, operation_key)
		WHERE kind <> 'capture-cleanup';
	CREATE INDEX IF NOT EXISTS recovery_anchor ON operation(session_id, consumer_id, anchor_entry)
		WHERE state = 'committed' AND kind <> 'capture-cleanup' AND anchor_entry IS NOT NULL;
	CREATE TABLE IF NOT EXISTS recovery_listing (
		session_id TEXT NOT NULL,
		consumer_id TEXT NOT NULL,
		status TEXT NOT NULL,
		revision TEXT NOT NULL,
		PRIMARY KEY (session_id, consumer_id, status)
	) STRICT;
	CREATE TRIGGER IF NOT EXISTS recovery_added AFTER INSERT ON operation
	WHEN NEW.kind <> 'capture-cleanup' BEGIN
		INSERT INTO recovery_listing VALUES (NEW.session_id, NEW.consumer_id, NEW.status, lower(hex(randomblob(32))))
		ON CONFLICT DO UPDATE SET revision = excluded.revision;
	END;
	CREATE TRIGGER IF NOT EXISTS recovery_changed AFTER UPDATE OF receipt ON operation
	WHEN OLD.kind <> 'capture-cleanup' AND OLD.receipt <> NEW.receipt BEGIN
		UPDATE recovery_listing SET revision = lower(hex(randomblob(32)))
		WHERE session_id = OLD.session_id AND consumer_id = OLD.consumer_id AND status = OLD.status;
		INSERT INTO recovery_listing
		SELECT NEW.session_id, NEW.consumer_id, NEW.status, lower(hex(randomblob(32)))
		WHERE OLD.status <> NEW.status
		ON CONFLICT DO UPDATE SET revision = excluded.revision;
	END;
	CREATE TRIGGER IF NOT EXISTS recovery_removed AFTER DELETE ON operation
	WHEN OLD.kind <> 'capture-cleanup' BEGIN
		UPDATE recovery_listing SET revision = lower(hex(randomblob(32)))
		WHERE session_id = OLD.session_id AND consumer_id = OLD.consumer_id AND status = OLD.status;
	END;
	CREATE INDEX IF NOT EXISTS operation_session ON operation(session_id, operation_key)
		WHERE kind <> 'capture-cleanup';
	CREATE INDEX IF NOT EXISTS committed_session ON operation(session_id, operation_key)
		WHERE state = 'committed' AND kind <> 'capture-cleanup';
	CREATE INDEX IF NOT EXISTS publication_scope ON operation(session_id, consumer_id, operation_key)
		WHERE kind = 'publish';
	CREATE INDEX IF NOT EXISTS publication_status ON operation(session_id, consumer_id, status, operation_key)
		WHERE kind = 'publish';
	CREATE TABLE IF NOT EXISTS publication_listing (
		session_id TEXT NOT NULL,
		consumer_id TEXT NOT NULL,
		revision TEXT NOT NULL,
		PRIMARY KEY (session_id, consumer_id)
	) STRICT;
	CREATE TRIGGER IF NOT EXISTS publication_added AFTER INSERT ON operation
	WHEN NEW.kind = 'publish' BEGIN
		INSERT INTO publication_listing VALUES (NEW.session_id, NEW.consumer_id, lower(hex(randomblob(32))))
		ON CONFLICT(session_id, consumer_id) DO UPDATE SET revision = excluded.revision;
	END;
	CREATE TRIGGER IF NOT EXISTS publication_changed AFTER UPDATE OF receipt ON operation
	WHEN NEW.kind = 'publish' AND NEW.receipt <> OLD.receipt BEGIN
		UPDATE publication_listing SET revision = lower(hex(randomblob(32)))
		WHERE session_id = NEW.session_id AND consumer_id = NEW.consumer_id;
	END;
	CREATE INDEX IF NOT EXISTS previous_draft ON operation(source_draft);
	CREATE INDEX IF NOT EXISTS previous_generation ON operation(generation);
	CREATE INDEX IF NOT EXISTS operation_binding ON operation(binding, generation, state, operation_key);
	CREATE TRIGGER IF NOT EXISTS preserve_reservation BEFORE UPDATE ON operation
	WHEN (OLD.operation_key, OLD.kind, OLD.session_id, OLD.consumer_id, OLD.artefact, OLD.version,
	      OLD.binding, OLD.generation, OLD.successor, OLD.source_draft, OLD.new_draft, OLD.cleanup_target)
	     IS NOT
	     (NEW.operation_key, NEW.kind, NEW.session_id, NEW.consumer_id, NEW.artefact, NEW.version,
	      NEW.binding, NEW.generation, NEW.successor, NEW.source_draft, NEW.new_draft, NEW.cleanup_target)
	     OR OLD.capture_number IS NOT NEW.capture_number
	     OR (OLD.status <> 'pending' AND OLD.state <> NEW.state)
	BEGIN
		SELECT RAISE(ABORT, 'Cannot change a reservation identity or reverse a terminal outcome');
	END;
`;

function draftOwner(issuer: NewBinding | BindingCheckoutRecord) {
	if (issuer.kind === "create") {
		return bindingCreateOwner(issuer);
	}
	if (issuer.kind === "checkout") {
		return checkoutOwner(issuer);
	}
	return isCopyAttachment(issuer) ? copyAttachmentOwner(issuer) : attachmentOwner(issuer);
}

function checksum(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

export function parseReceiptScope(value: unknown): ReceiptScope | undefined {
	if (value === undefined) {
		return undefined;
	}
	const fields = publicationFields(value, ["sessionId"], ["consumerId"]);
	if (fields.has("consumerId")) {
		return parsePublicationScope(value);
	}
	const { sessionId } = parsePublicationScope({ sessionId: fields.get("sessionId"), consumerId: "recovery" });
	return { sessionId };
}

function requireCleanupEvidence(record: CaptureCleanupRecord, retired: RetiredCapture): void {
	if (
		record.copyDigest !== retired.digest ||
		record.captureDigest !== retired.inventory.digest ||
		record.bytes !== retired.inventory.totalBytes ||
		captureCleanupProofSlots(record.proof) !== captureCleanupPayloadLayout(retired.inventory).slots
	) {
		throw new CaptureCleanupConflictError("target");
	}
}

function requireReceiptPage(limit: number, after: string | undefined): void {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
		throw new InputValidationError("Invalid receipt page limit");
	}
	if (after !== undefined && (typeof after !== "string" || !/^[a-f\d]{64}$/u.test(after))) {
		throw new InputValidationError("Expected an operation digest");
	}
}

function invalid(message: string): never {
	throw new StorageRecordError("SQLite publication", new InputValidationError(message));
}

function verifiedReferenceDraft(
	input: readonly { readonly path: unknown; readonly data: unknown }[],
	digest: string,
	limits: FileInputLimits,
): OwnedFiles {
	const files = new OwnedFiles(
		input.map(({ path, data }) => ({ path, content: { kind: "bytes", data } })),
		limits,
	);
	const metadata = OwnedFiles.inventoryOf(files);
	const inventory = parseCaptureInventory(metadata, limits);
	if (inventory.digest !== digest || metadata.some((file, index) => file.path !== input[index]?.path)) {
		return invalid("The working draft disagrees with its reference reservation");
	}
	checkDraftPaths(
		inventory.files.map((file) => file.path),
		"html",
	);
	return files;
}

export function decodePendingCleanup(value: unknown, limits: FileInputLimits): PendingCaptureCleanup {
	const record = decodeCaptureCleanupRecord(value, undefined, limits);
	if (record.deletion !== "pending") {
		return invalid("Expected a pending cleanup intent");
	}
	return record;
}

function operationConflict(current: StoredOperation): Error {
	if (current.kind === "capture-cleanup") {
		return new CaptureCleanupConflictError("operation");
	}
	if (current.kind === "create" || current.kind === "attach") {
		return bindingConflict(current, "operation");
	}
	return current.kind === "checkout"
		? new BindingCheckoutConflictError("operation")
		: new PublicationConflictError("operation");
}

function bindingConflict(record: NewBinding, kind: "operation" | "origin"): Error {
	if (record.kind === "create") {
		return new BindingCreateConflictError(kind);
	}
	return isCopyAttachment(record) ? new CopyAttachmentConflictError(kind) : new ReferenceAttachmentConflictError(kind);
}

function workspace(record: NewBinding): string {
	return record.kind === "create" ? record.result.initialArtefact.workspaceId : record.workspaceId;
}

function requireCreation(record: StoredPublicationRecord, creation: Creation | undefined): void {
	const metadata = record.initialArtefact;
	const owner = record.draftSource?.birthOwner;
	if (!metadata) {
		invalid("First publication requires initial artefact metadata");
	}
	if (
		creation &&
		(creation.state !== "committed" ||
			!isDeepStrictEqual(creation.result.binding, record.binding) ||
			!isDeepStrictEqual(metadata, creation.result.initialArtefact))
	) {
		invalid("The first publication disagrees with the original binding or artefact metadata");
	}
	if (metadata.sessionId !== record.origin.sessionId || (owner && metadata.workspaceId !== owner.workspaceId)) {
		invalid("The initial artefact metadata disagrees with the publication session or draft workspace");
	}
}

function committed(record: StoredPublicationRecord): Committed {
	if (record.state !== "committed") {
		return invalid("Expected a committed publication");
	}
	return { ...record, state: "committed" };
}

export class SqlitePublications {
	#session:
		| { readonly state: "active"; readonly database: Connection }
		| { readonly state: "failed"; readonly cause: AggregateError };

	get #database(): Connection {
		if (this.#session.state === "failed") {
			throw this.#session.cause;
		}
		return this.#session.database;
	}
	readonly #retention: SqliteReferences;
	readonly #appData: SqliteAppData;
	readonly #reviews: SqliteReviews;
	readonly #storageId: string;
	readonly #limits: FileInputLimits;

	constructor(database: Connection, identity: StorageIdentity, limits = DEFAULT_FILE_INPUT_LIMITS, initialise = true) {
		this.#session = { state: "active", database };
		this.#storageId = decodeStorageIdentity(identity).storageId;
		this.#retention = new SqliteReferences(database, this.#storageId);
		this.#appData = new SqliteAppData(database, this.#storageId);
		this.#reviews = new SqliteReviews(database);
		database.exec("PRAGMA secure_delete = ON");
		this.#limits = limits;
		this.#transaction("write", () => {
			if (!database.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
				if (!initialise) {
					invalid("The publication database is empty");
				}
				database.exec(schema);
				database.prepare("INSERT INTO store(id) VALUES (?)").run(this.#storageId);
			}
			if (database.prepare("SELECT id FROM store").get()?.["id"] !== this.#storageId) {
				invalid("The database belongs to another store");
			}
		});
	}

	appDataBackupHeader(id: ArtefactId) {
		return this.#transaction("read", () => this.#appData.backupHeader(id));
	}

	appDataInspection(id: ArtefactId) {
		return this.#transaction("read", () => this.#appData.inspect(id));
	}

	appDataRead(id: ArtefactId, request: string | AppDataList) {
		return this.#transaction("read", () => this.#appData.read(id, request));
	}

	appDataReceipt(change: AppDataChange) {
		return this.#transaction("read", () => this.#appData.receipt(change));
	}

	appDataLastRemoval(id: ArtefactId, authority: string) {
		return this.#transaction("read", () => this.#appData.lastRemoval(id, authority));
	}

	appDataPreview(id: ArtefactId, operation: AppDataRemovalOperation, receiptOnly: boolean, approvedDigest?: string) {
		return this.#transaction("read", () => this.#appData.preview(id, operation, receiptOnly, approvedDigest));
	}

	appDataCandidates(after: string) {
		return this.#transaction("read", () => this.#appData.candidates(after));
	}

	appDataUsage(id: ArtefactId) {
		return this.#transaction("read", () => this.#appData.usage(id));
	}

	mutateAppData(input: AppDataChange, requireAuthority: () => void) {
		return this.#transaction("publish", () => {
			const receipt = this.#appData.mutate(input);
			requireAuthority();
			return receipt;
		});
	}

	removeAppData(input: AppDataRemoval, requireAuthority: () => void) {
		return this.#transaction("publish", () => {
			const receipt = this.#appData.remove(input);
			requireAuthority();
			return receipt;
		});
	}

	exactReviewDraft(scope: string) {
		return this.#transaction("read", () => this.#reviews.exactDraft(scope)?.state);
	}

	lastReviewDraftScope(scopes: readonly string[]) {
		return this.#transaction("read", () => this.#reviews.lastDraftScope(scopes));
	}

	replaceExactReviewDraft(record: ExactReviewDraftRecord, requireAuthority: () => void) {
		return this.#transaction("publish", () => {
			const receipt = this.#reviews.replaceExactDraft(record);
			requireAuthority();
			return receipt;
		});
	}

	reviewHead(scopeId: string) {
		return this.#transaction("read", () => this.#reviews.head(scopeId));
	}

	reviewOperation(scopeId: string, operationId: OperationId, ref: VersionRef) {
		return this.#transaction("read", () => this.#reviews.operation(scopeId, operationId, ref));
	}

	reviewSubmissions(scopeId: string, request: ReviewSubmissionRequest) {
		return this.#transaction("read", () => this.#reviews.submitted(scopeId, request));
	}

	placements(targetScope: string, commitIds: readonly string[]) {
		return this.#transaction("read", () => this.#reviews.placements(targetScope, commitIds));
	}

	savePlacement(change: PlacementChange, requireAuthority: () => void) {
		return this.#transaction("publish", () => {
			const saved = this.#reviews.savePlacement(change);
			requireAuthority();
			return saved;
		});
	}

	feedback(scopeId: string, batchId: BatchId) {
		return this.#transaction("read", () => this.#reviews.feedback(scopeId, batchId));
	}

	feedbackDestination(batchId: BatchId) {
		return this.#transaction("read", () => this.#reviews.feedbackDestination(batchId));
	}

	reply(input: ReviewReply, requireAuthority: () => void) {
		const value = decodeReviewReply(input);
		const key = this.#key(value.operation);
		return this.#transaction("publish", () => {
			if (this.#database.prepare("SELECT 1 FROM operation WHERE operation_key = ?").get(key)) {
				throw new ReviewConflictError("operation");
			}
			const receipt = this.#reviews.reply(value, key);
			requireAuthority();
			return receipt;
		});
	}

	replies(scopeId: string, annotationId: AnnotationId, before: ReplyId | undefined, limit: number) {
		return this.#transaction("read", () => this.#reviews.replies(scopeId, annotationId, before, limit));
	}

	freezeFeedback(selection: FeedbackSelection, requireAuthority: () => void) {
		return this.#transaction("publish", () => {
			const frozen = this.#reviews.freezeFeedback(selection);
			requireAuthority();
			return frozen;
		});
	}

	deliverFeedback(
		receipt: { readonly scopeId: string; readonly batchId: BatchId; readonly entryId: string },
		requireAuthority: () => void,
	) {
		return this.#transaction("publish", () => {
			const delivered = this.#reviews.deliverFeedback(receipt.scopeId, receipt.batchId, receipt.entryId);
			requireAuthority();
			return delivered;
		});
	}

	releaseFeedback(
		request: { readonly scopeId: string; readonly batchId: BatchId },
		requireAuthority: () => void,
	): void {
		this.#transaction("publish", () => {
			this.#reviews.releaseFeedback(request.scopeId, request.batchId);
			requireAuthority();
		});
	}

	appendReview(change: ReviewChange, requireAuthority: () => void) {
		return this.#transaction("publish", () => {
			const operation =
				"next" in change
					? this.#reviews.append(change.scopeId, change.next, change.savedDraft)
					: this.#reviews.revise(change);
			requireAuthority();
			return operation;
		});
	}

	activeUses(after: number, limit: number) {
		return this.#transaction("read", () => this.#retention.activeUses(after, limit));
	}

	pinned(ref: VersionRef) {
		return this.#transaction("read", () => this.#retention.pinned(ref));
	}

	pin(record: ActiveUseRecord, requireAuthority: () => void) {
		return this.#transaction("publish", () => {
			const receipt = this.#retention.pin(record);
			requireAuthority();
			return receipt;
		});
	}

	unpin(input: PinRemoval, requireAuthority: () => void) {
		return this.#transaction("publish", () => {
			const receipt = this.#retention.unpin(input);
			requireAuthority();
			return receipt;
		});
	}

	reference(id: string) {
		return this.#transaction("read", () => this.#retention.reference(id));
	}

	references(after: number, limit: number) {
		return this.#transaction("read", () => this.#retention.references(after, limit));
	}

	tombstones(after: number, limit: number) {
		return this.#transaction("read", () => this.#retention.tombstones(after, limit));
	}

	tombstoned(ref: VersionRef) {
		return this.#transaction("read", () => this.#retention.tombstoned(ref));
	}

	retained(ref: VersionRef) {
		return this.#transaction("read", () => this.#retention.retained(ref));
	}

	retain(record: DurableReference, requireAuthority: () => void) {
		return this.#transaction("publish", () => this.#retention.retain(record, requireAuthority));
	}

	tombstone(ref: VersionRef, requireAuthority: () => void) {
		return this.#transaction("publish", () => {
			if (this.#retention.pinned(ref)) {
				throw new ReferenceProtectionError("active-use", ref);
			}
			if (this.#committedVersion(ref)) {
				throw new ReferenceProtectionError("published", ref);
			}
			const receipt = this.#retention.tombstone(ref);
			requireAuthority();
			return receipt;
		});
	}

	#transaction<Value>(mode: "read" | "write" | "publish", run: () => Value): Value {
		const begin = { read: "BEGIN", write: "BEGIN IMMEDIATE", publish: "BEGIN EXCLUSIVE" };
		this.#database.exec(begin[mode]);
		try {
			if (mode !== "read") {
				const journal = this.#database.prepare("PRAGMA main.journal_mode").get()?.["journal_mode"];
				if (
					journal !== "delete" &&
					!(journal === "memory" && this.#database.prepare("PRAGMA database_list").get()?.["file"] === "")
				) {
					invalid("The publication database requires rollback journalling in DELETE mode");
				}
			}
			const result = run();
			this.#database.exec("COMMIT");
			return result;
		} catch (error) {
			if (this.#database.isTransaction) {
				this.#rollback(errorCause(error));
			}
			throw error;
		}
	}

	#rollback(primary: Readonly<Error>): void {
		try {
			this.#database.exec("ROLLBACK");
		} catch (error) {
			const cause = new AggregateError([primary, errorCause(error)], "Publication and rollback failed", {
				cause: error,
			});
			this.#session = { state: "failed", cause };
			throw cause;
		}
	}

	#key(operation: OperationKey): string {
		if (operation.storageId !== this.#storageId) {
			return invalid("The operation belongs to another store");
		}
		return operationKeyDigest(operation);
	}

	#decode(row: Row): StoredOperation {
		const text = row["receipt"];
		if (typeof text !== "string") {
			return invalid("Missing operation receipt");
		}
		if (checksum(text) !== row["checksum"]) {
			return invalid("The operation receipt has changed");
		}
		const value: unknown = JSON.parse(text);
		const record = this.#receipt(value);
		if (record.kind === "capture-cleanup" && JSON.stringify(record) !== text) {
			return invalid("Unexpected encoding for a capture cleanup receipt");
		}
		if (this.#key(record.operation) !== row["operation_key"]) {
			return invalid("Operation identity changed");
		}
		if (record.kind === "publish") {
			this.#validate(record);
		}
		return record;
	}

	#receipt(value: unknown): StoredOperation {
		if (typeof value === "object" && value !== null && "kind" in value) {
			if (value.kind === "capture-cleanup") {
				try {
					return decodeCaptureCleanupRecord(value, undefined, this.#limits);
				} catch (error) {
					throw new StorageRecordError("capture cleanup", errorCause(error));
				}
			}
			if (value.kind === "checkout") {
				return decodeBindingCheckoutRecord(value);
			}
			if (value.kind === "attach") {
				if (
					"request" in value &&
					typeof value.request === "object" &&
					value.request !== null &&
					"mode" in value.request &&
					value.request.mode === "copy"
				) {
					return this.#decodeCopy(value);
				}
				return decodeReferenceAttachmentRecord(value);
			}
			if (value.kind === "create") {
				return decodeBindingCreateRecord(value);
			}
		}
		return decodeStoredPublicationRecord(value, undefined, this.#limits);
	}

	#decodeCopy(value: unknown): CopyAttachmentRecord {
		return decodeCopyAttachmentRecord(value, undefined, this.#limits);
	}

	#creation(source: BindingSnapshot | ArtefactId): Creation | undefined {
		const { condition, values } =
			typeof source === "string"
				? { condition: "artefact = ?", values: [source] }
				: { condition: "artefact = ? OR binding = ?", values: [source.artefactId, source.id] };
		const row = this.#database
			.prepare(`
			SELECT operation_key, receipt, checksum FROM operation
			WHERE kind IN ('create', 'attach') AND (${condition})
		`)
			.get(...values);
		if (!row) {
			return undefined;
		}
		const record = this.#decode(row);
		if (record.kind !== "create" && !isCopyAttachment(record)) {
			return invalid("Expected a binding creation");
		}
		return record;
	}

	#publication(row: Row): StoredPublicationRecord {
		const record = this.#decode(row);
		if (record.kind !== "publish") {
			return invalid("Expected a publication");
		}
		return record;
	}

	#draftIssuer(id: DraftId): NewBinding | BindingCheckoutRecord | undefined {
		const row = this.#database
			.prepare("SELECT operation_key, receipt, checksum FROM operation WHERE new_draft = ?")
			.get(id);
		if (!row) {
			return undefined;
		}
		const issuer = this.#decode(row);
		if (issuer.kind === "publish" || issuer.kind === "capture-cleanup" || issuer.state !== "committed") {
			return invalid("The draft has no committed owner");
		}
		return issuer;
	}

	#requireDraftOwner(record: StoredPublicationRecord): void {
		const source = record.draftSource;
		if (!source) {
			return;
		}
		const issuer = this.#draftIssuer(source.request.source.draftId);
		if (!issuer) {
			return;
		}
		const owner = draftOwner(issuer);
		if (!isDeepStrictEqual(owner, source.birthOwner)) {
			invalid("The draft owner disagrees with the operation that created the draft");
		}
	}

	#validate(record: StoredPublicationRecord): void {
		this.#requireDraftOwner(record);
		if (record.state === "committed" && record.base_version === undefined) {
			requireCreation(record, this.#creation(record.binding));
		}
		if (record.state === "draft-reserved" || record.state === "draft-failed") {
			return;
		}
		this.#requireInventory(record.result.version);
		if (record.draftSource === undefined) {
			requirePendingFilePublicationRequest(record);
		}
	}

	#operationLookup() {
		return this.#database.prepare("SELECT operation_key, receipt, checksum FROM operation WHERE operation_key = ?");
	}

	read(operation: OperationKey): StoredOperation | undefined {
		const row = this.#operationLookup().get(this.#key(operation));
		return row && this.#checkedReceipt(row);
	}

	readBatch(operations: readonly OperationKey[]): readonly StoredOperation[] {
		return this.#transaction("read", () => {
			const lookup = this.#operationLookup();
			const records: StoredOperation[] = [];
			for (const operation of operations) {
				const row = lookup.get(this.#key(operation));
				if (!row) {
					break;
				}
				records.push(this.#checkedReceipt(row));
			}
			return records;
		});
	}

	#checkedReceipt(row: Row): StoredOperation {
		const record = this.#decode(row);
		if (record.kind === "capture-cleanup") {
			try {
				this.#requireCleanupTarget(record);
			} catch (error) {
				throw new StorageRecordError("capture cleanup", errorCause(error));
			}
		}
		if (record.kind === "publish" && record.state === "committed") {
			this.#history(committed(record));
		}
		if (record.kind === "checkout" && record.state === "reserved") {
			this.#requireCheckoutSource(record);
		}
		if (record.kind === "attach" && record.state === "reserved") {
			this.#requireAttachmentSource(record);
		}
		return record;
	}

	#retiredCapture(record: StoredOperation) {
		const protection =
			record.kind === "publish" && record.state === "failed"
				? this.#retention.reference(publicationRecordId(record.operation))
				: undefined;
		return retiredCapture(record, this.#limits, protection);
	}

	cleanupCandidates(scope: PublicationScope, limit: number, after?: string): Page<CaptureCleanupCandidate> {
		const { sessionId, consumerId } = parsePublicationScope(scope);
		requireReceiptPage(limit, after);
		const previous =
			after === undefined
				? 0
				: this.#database
						.prepare(
							"SELECT capture_number FROM operation WHERE operation_key = ? AND session_id = ? AND consumer_id = ?",
						)
						.get(after, sessionId, consumerId)?.["capture_number"];
		if (typeof previous !== "number") {
			throw new InputValidationError("Invalid capture cleanup cursor");
		}
		// A conflict can precede collection. Only a publisher that finished collection retained its dependencies.
		const rows = this.#database
			.prepare(`
				SELECT copy.operation_key, copy.receipt, copy.checksum, copy.capture_number,
					cleanup.operation_key AS cleanup_key, cleanup.receipt AS cleanup_receipt, cleanup.checksum AS cleanup_checksum
				FROM operation AS copy
				LEFT JOIN operation AS cleanup ON cleanup.kind = 'capture-cleanup'
					AND cleanup.session_id = copy.session_id AND cleanup.consumer_id = copy.consumer_id
					AND cleanup.cleanup_target = json_extract(copy.receipt, '$.operation.operationId')
				WHERE copy.session_id = ? AND copy.consumer_id = ? AND copy.capture_number > ?
					AND copy.kind <> 'capture-cleanup'
					AND ((copy.kind = 'attach' AND copy.status = 'committed'
							AND json_extract(copy.receipt, '$.request.source.kind') = 'draft')
						OR (copy.kind = 'publish' AND (copy.state = 'committed'
							OR (copy.state = 'failed' AND json_extract(copy.receipt, '$.failure.code') = 'conflict'
								AND (? || copy.operation_key) IN (${retainedReferenceIds})))))
					AND json_extract(cleanup.receipt, '$.deletion') IS NOT 'complete'
				ORDER BY copy.capture_number LIMIT ?
			`)
			.iterate(sessionId, consumerId, previous, PUBLICATION_RECORD_PREFIX, limit + 1);
		const items: CaptureCleanupCandidate[] = [];
		let last: OperationKey | undefined = undefined;
		for (const row of rows) {
			if (items.length === limit && last) {
				return { items, nextCursor: operationKeyDigest(last) };
			}
			const copy = this.#checkedReceipt(row);
			if (
				(!isCopyAttachment(copy) && copy.kind !== "publish") ||
				copy.operation.sessionId !== sessionId ||
				copy.operation.consumerId !== consumerId
			) {
				return invalid("Expected a capture in this scope");
			}
			const retired = this.#retiredCapture(copy);
			if (!retired) {
				return invalid("Expected a retired capture in this scope");
			}
			const pending = row["cleanup_key"] !== null;
			if (pending) {
				const cleanup = this.#decode({
					operation_key: row["cleanup_key"],
					receipt: row["cleanup_receipt"],
					checksum: row["cleanup_checksum"],
				});
				if (cleanup.kind !== "capture-cleanup" || !isDeepStrictEqual(cleanup.target, copy.operation)) {
					return invalid("Capture cleanup disagrees with its target");
				}
				try {
					requireCleanupEvidence(cleanup, retired);
				} catch (error) {
					throw new StorageRecordError("capture cleanup", errorCause(error));
				}
			}
			last = copy.operation;
			const captureNumber = row["capture_number"];
			if (typeof captureNumber !== "number" || !Number.isSafeInteger(captureNumber) || captureNumber < 1) {
				return invalid("Invalid capture number");
			}
			const summary = { captureNumber, bytes: retired.inventory.totalBytes, pending };
			if (isCopyAttachment(copy)) {
				items.push({
					...summary,
					copyOperationId: copy.operation.operationId,
					artefactId: copy.result.binding.artefactId,
					title: copy.result.initialArtefact.title,
				});
				continue;
			}
			if (copy.state !== "committed" && copy.state !== "failed") {
				return invalid("Expected a terminal publication");
			}
			const { version } = copy.result;
			items.push({
				...summary,
				publicationOperationId: copy.operation.operationId,
				artefactId: version.ref.artefactId,
				title: version.title,
				version: version.ref.version,
				status: copy.state,
			});
		}
		return { items };
	}

	cleanupForTarget(input: OperationKey): CaptureCleanupRecord | undefined {
		const target = parseOperationKey(input);
		this.#key(target);
		const row = this.#database
			.prepare(`
				SELECT operation_key, receipt, checksum FROM operation
				WHERE kind = 'capture-cleanup' AND session_id = ? AND consumer_id = ? AND cleanup_target = ?
			`)
			.get(target.sessionId, target.consumerId, target.operationId);
		if (!row) {
			return undefined;
		}
		const record = this.#checkedReceipt(row);
		if (record.kind !== "capture-cleanup" || !isDeepStrictEqual(record.target, target)) {
			return invalid("Capture cleanup disagrees with its target");
		}
		return record;
	}

	#requireCleanupTarget(record: CaptureCleanupRecord): void {
		const row = this.#database
			.prepare(
				"SELECT operation_key, receipt, checksum FROM operation WHERE operation_key = ? AND kind IN ('attach', 'publish')",
			)
			.get(this.#key(record.target));
		const copy = row && this.#decode(row);
		const retired = copy && this.#retiredCapture(copy);
		if (!retired) {
			throw new CaptureCleanupConflictError("ineligible");
		}
		requireCleanupEvidence(record, retired);
	}

	#existingCleanup(expected: PendingCaptureCleanup): CaptureCleanupRecord | undefined {
		const current = this.read(expected.operation);
		if (!current) {
			return undefined;
		}
		if (
			current.kind !== "capture-cleanup" ||
			!isDeepStrictEqual(current, { ...expected, deletion: current.deletion })
		) {
			throw new CaptureCleanupConflictError("operation");
		}
		return current;
	}

	installCaptureCleanup(input: PendingCaptureCleanup, requireAuthority: () => void): CaptureCleanupRecord {
		const pending = decodePendingCleanup(input, this.#limits);
		return this.#transaction("publish", () => {
			const current = this.#existingCleanup(pending);
			if (current) {
				return current;
			}
			this.#requireCleanupTarget(pending);
			if (this.cleanupForTarget(pending.target)) {
				throw new CaptureCleanupConflictError("competing-target");
			}
			this.#insert(pending);
			requireAuthority();
			return pending;
		});
	}

	completeCaptureCleanup(input: PendingCaptureCleanup, requireAuthority: () => void): CaptureCleanupRecord {
		const pending = decodePendingCleanup(input, this.#limits);
		return this.#transaction("publish", () => {
			const current = this.#existingCleanup(pending);
			if (!current) {
				throw new CaptureCleanupConflictError("operation");
			}
			if (current.deletion === "complete") {
				return current;
			}
			const complete = { ...current, deletion: "complete" } as const;
			this.#update(current, complete);
			requireAuthority();
			return complete;
		});
	}

	bindingCreation(sessionId: string, binding: BindingId): Creation | undefined {
		parsePublicationScope({ sessionId, consumerId: "recovery" });
		if (!parseIdentifier("binding", binding).ok) {
			throw new InputValidationError("Invalid binding identifier");
		}
		const row = this.#database
			.prepare(`
				SELECT operation_key, receipt, checksum FROM operation
				WHERE kind IN ('create', 'attach') AND binding = ? AND session_id = ? AND state = 'committed'
			`)
			.get(binding, sessionId);
		if (!row) {
			return undefined;
		}
		const record = this.#checkedReceipt(row);
		return record.kind === "create" || isCopyAttachment(record) ? record : undefined;
	}

	bindingChanges(sessionId: string, limit: number, after?: string, range?: BindingChangeRange): Page<BindingChange> {
		return this.#receiptPage(limit, after, { sessionId }, range ?? { exclude: [], through: undefined }, (record) => {
			if (record.kind === "capture-cleanup") {
				return invalid("Capture cleanup cannot change a binding");
			}
			return bindingChange(record);
		});
	}

	receipts(limit: number, after?: string, scope?: ReceiptScope): Page<StoredReceipt> {
		return this.#receiptPage(limit, after, scope, "all", (record, bytes) => ({ record, bytes }));
	}

	recoveryAnchors(scope: PublicationScope, entries: readonly string[]): readonly string[] {
		const { sessionId, consumerId } = parsePublicationScope(scope);
		const ids = arrayValues(entries).map((entry) => requireWellFormedText(entry));
		if (ids.length === 0 || ids.length > 100) {
			throw new InputValidationError("Expected between 1 and 100 branch entries");
		}
		const rows = this.#database
			.prepare(`
				WITH requested(id) AS (VALUES ${ids.map(() => "(?)").join(", ")})
				SELECT DISTINCT id AS anchor_entry FROM requested
				WHERE EXISTS (
					SELECT 1 FROM operation
					WHERE session_id = ? AND consumer_id = ? AND state = 'committed'
						AND kind <> 'capture-cleanup' AND anchor_entry IS NOT NULL
						AND anchor_entry = requested.id
				)
				ORDER BY id
			`)
			.all(...ids, sessionId, consumerId);
		return rows.map(({ anchor_entry: anchor }) => requireWellFormedText(anchor));
	}

	recoveryReceipts(
		scope: PublicationScope,
		status: OperationsInput["status"],
		limit: number,
		after?: string,
	): RecoveryReceipts {
		const filter = parsePublicationScope(scope);
		if (status !== undefined && status !== "pending" && status !== "failed" && status !== "committed") {
			throw new InputValidationError("Invalid recovery status");
		}
		return this.#transaction("read", () => {
			const selection = status ?? "all";
			const revisions = this.#database
				.prepare(`
					SELECT status, revision FROM recovery_listing
					WHERE session_id = ? AND consumer_id = ? AND (? = 'all' OR status = ?)
					ORDER BY status
				`)
				.all(filter.sessionId, filter.consumerId, selection, selection);
			const page = this.#receiptPage(limit, after, filter, selection, (record) => {
				if (record.kind === "capture-cleanup") {
					return invalid("Unexpected cleanup receipt in authoring history");
				}
				return record;
			});
			return { ...page, generation: publicationListingDigest(revisions) };
		});
	}

	#receiptPage<Item>(
		limit: number,
		after: string | undefined,
		scope: ReceiptScope | undefined,
		selection: "all" | BindingChangeRange | PublicationOperation["status"],
		project: (record: StoredOperation, bytes: number) => Item,
	): Page<Item> {
		requireReceiptPage(limit, after);
		const filter = parseReceiptScope(scope);
		const conditions = ["operation_key > ?"];
		const parameters = [after ?? ""];
		if (filter) {
			conditions.push("session_id = ?", "kind <> 'capture-cleanup'");
			parameters.push(filter.sessionId);
		}
		if (filter?.consumerId !== undefined) {
			conditions.push("consumer_id = ?");
			parameters.push(filter.consumerId);
		}
		if (typeof selection === "object") {
			conditions.push("state = 'committed'");
			if (selection.through !== undefined) {
				conditions.push("operation_key <= ?");
				parameters.push(selection.through);
			}
			if (selection.exclude.length > 0) {
				conditions.push(`operation_key NOT IN (${selection.exclude.map(() => "?").join(", ")})`);
				parameters.push(...selection.exclude);
			}
		}
		if (typeof selection === "string" && selection !== "all") {
			conditions.push("status = ?");
			parameters.push(selection);
		}
		const rows = this.#database
			.prepare(`
				SELECT operation_key, receipt, checksum, octet_length(receipt) AS bytes FROM operation
				WHERE ${conditions.join(" AND ")}
				ORDER BY operation_key LIMIT ?
			`)
			.iterate(...parameters, limit + 1);
		const items: Item[] = [];
		let last: OperationKey | undefined = undefined;
		for (const row of rows) {
			if (items.length === limit && last) {
				return { items, nextCursor: operationKeyDigest(last) };
			}
			const { bytes } = row;
			if (typeof bytes !== "number") {
				return invalid("Missing operation receipt size");
			}
			const record = this.#checkedReceipt(row);
			last = record.operation;
			items.push(project(record, bytes));
		}
		return { items };
	}

	reserve(input: ProposedPublication): StoredPublicationRecord {
		return this.#transaction("write", () => {
			if (input.state !== "reserved" && input.state !== "draft-reserved") {
				return invalid("A publication must begin with a reservation");
			}
			const existing = this.read(input.operation);
			if (existing) {
				if (existing.kind !== "publish" || existing.requestDigest !== input.requestDigest) {
					throw new PublicationConflictError("operation");
				}
				return existing;
			}
			const { generation, version, ...request } = input;
			const { artefactId } = request.binding;
			if (this.#generationUsed(generation)) {
				throw new PublicationConflictError("generation");
			}
			if (Object.hasOwn(version, "appData")) {
				return invalid("Application data access must come from the request or its base version");
			}
			const requested =
				request.state === "draft-reserved" ? request.draftSource.request.appData : request.requestedAppData;
			const head = this.head(artefactId);
			const appData = effectivePublicationAppData(requested, request.base_version, head);
			const previous =
				this.#database.prepare("SELECT max(version) AS last FROM publication WHERE artefact = ?").get(artefactId)?.[
					"last"
				] ?? 0;
			if (typeof previous !== "number" || !Number.isSafeInteger(previous + 1)) {
				return invalid("No safe version number remains for this artefact");
			}
			const ref = { artefactId, version: previous + 1 };
			const record = decodeStoredPublicationRecord(
				{
					schemaVersion: 1,
					kind: "publish",
					...request,
					result: {
						version: {
							...version,
							ref,
							...("files" in version ? { files: version.files.toSorted(compareCapturePaths) } : {}),
							...(appData === undefined ? {} : { appData }),
						},
						successorBinding: { ...request.binding, generation, selectedVersion: ref },
					},
				},
				request.operation,
				this.#limits,
			);
			if (record.base_version === undefined && !head) {
				requireCreation(record, this.#creation(record.binding));
			}
			this.#validate(record);
			const outcome = publicationFollowsHead(record, head?.ref.version) ? record : failPublication(record, "conflict");
			this.#insert(outcome);
			return outcome;
		});
	}

	#generationUsed(generation: Generation): boolean {
		return (
			this.#database
				.prepare("SELECT 1 FROM operation WHERE generation = ? OR successor = ? LIMIT 1")
				.get(generation, generation) !== undefined
		);
	}

	#allocationUsed(binding: NewBinding["result"]["binding"] | BindingCheckoutRecord["result"]["binding"]): boolean {
		return (
			this.#generationUsed(binding.generation) ||
			this.#database
				.prepare("SELECT 1 FROM operation WHERE new_draft = ? OR source_draft = ? LIMIT 1")
				.get(binding.draft.id, binding.draft.id) !== undefined
		);
	}

	#requireSource(binding: BindingSnapshot): void {
		const { id, generation, draft } = binding;
		const created = this.#database
			.prepare("SELECT 1 FROM operation WHERE kind IN ('create', 'attach') AND binding = ?")
			.get(id);
		if (created) {
			const issued = this.#database
				.prepare("SELECT operation_key, receipt, checksum FROM operation WHERE successor = ? AND state = 'committed'")
				.get(generation);
			if (!issued) {
				return invalid("The source binding has no committed generation");
			}
			const receipt = this.#decode(issued);
			if (receipt.kind === "capture-cleanup") {
				return invalid("Capture cleanup cannot issue a generation");
			}
			const original = receipt.kind === "publish" ? receipt.result.successorBinding : receipt.result.binding;
			if (!isDeepStrictEqual(original, binding)) {
				invalid("The source binding disagrees with its committed generation");
			}
			return;
		}

		const fromGeneration = this.#database
			.prepare("SELECT 1 FROM operation WHERE (successor = ? OR generation = ?) AND binding <> ? LIMIT 1")
			.get(generation, generation, id);
		const fromDraft =
			draft &&
			this.#database
				.prepare("SELECT 1 FROM operation WHERE (new_draft = ? OR source_draft = ?) AND binding <> ? LIMIT 1")
				.get(draft.id, draft.id, id);
		if (fromGeneration || fromDraft) {
			invalid("The source generation or draft belongs to another binding");
		}
	}

	#insert(record: StoredOperation): void {
		const key = this.#key(record.operation);
		if (this.#reviews.hasReply(key)) {
			throw operationConflict(record);
		}
		if (
			record.kind === "attach" &&
			"source" in record.request &&
			this.head(record.request.source.birthOwner.artefactId)
		) {
			throw new DraftAlreadyPublishedError();
		}
		if (record.kind === "publish" || record.kind === "checkout") {
			this.#requireSource(record.kind === "publish" ? record.binding : record.expectedBinding);
		}
		const text = JSON.stringify(record);
		if (record.kind === "publish" || (isCopyAttachment(record) && "source" in record.request)) {
			const { sessionId, consumerId } = record.operation;
			this.#database
				.prepare(`
					INSERT INTO operation(operation_key, receipt, checksum, capture_number)
					VALUES (?, ?, ?, (
						SELECT coalesce(max(capture_number), 0) + 1 FROM operation
						WHERE session_id = ? AND consumer_id = ? AND capture_number IS NOT NULL
					))
				`)
				.run(key, text, checksum(text), sessionId, consumerId);
			return;
		}
		this.#database
			.prepare("INSERT INTO operation(operation_key, receipt, checksum) VALUES (?, ?, ?)")
			.run(key, text, checksum(text));
	}

	reserveCreate(input: BindingCreateRecord): BindingCreateRecord {
		return this.#reserveBinding(decodeBindingCreateRecord(input), (record) => record.kind === "create");
	}

	reserveReference(
		input: ReferenceAttachmentRecord,
		initialFiles?: ReadonlyDeep<CapturedFile[]>,
	): ReferenceAttachmentRecord {
		const record = decodeReferenceAttachmentRecord(input);
		if (initialFiles === undefined) {
			return this.#reserveBinding(record, isReferenceAttachment);
		}
		const digest = record.initialDraftDigest;
		if (digest === undefined) {
			return invalid("An ordinary reference cannot include working draft files");
		}
		const captured = arrayValues(initialFiles, this.#limits.files).map((file) => {
			const fields = fixedDataFields(file, [["info", "data"]]);
			const info = fields.get("info");
			const path = fixedDataFields(info, [["path", "bytes", "sha256"]]).get("path");
			return { info, path, data: fields.get("data") };
		});
		const files = verifiedReferenceDraft(captured, digest, this.#limits);
		if (
			!isDeepStrictEqual(
				captured.map(({ info }) => info),
				OwnedFiles.inventoryOf(files),
			)
		) {
			return invalid("The working draft files disagree with their inventory");
		}
		return this.#reserveBinding(record, isReferenceAttachment, files);
	}

	referenceDraft(operation: OperationKey): readonly CapturedFile[] {
		const snapshot = this.#transaction("read", () => {
			const record = this.read(operation);
			if (
				!record ||
				!isReferenceAttachment(record) ||
				record.state !== "reserved" ||
				record.initialDraftDigest === undefined
			) {
				return invalid("Expected a reserved reference with a working draft");
			}
			const key = this.#key(record.operation);
			const bounded = this.#database
				.prepare(`
					SELECT count(*) FROM reference_draft WHERE operation_key = ?
					HAVING count(*) BETWEEN 1 AND ? AND sum(length(payload)) <= ? AND max(length(CAST(path AS BLOB))) <= ?
				`)
				.get(key, this.#limits.files, this.#limits.versionBytes, FILE_PATH_LIMITS.bytes);
			if (!bounded) {
				return invalid("The reserved working draft is missing or exceeds its file limits");
			}
			const rows = this.#database
				.prepare("SELECT path, payload FROM reference_draft WHERE operation_key = ? ORDER BY path")
				.all(key);
			return { rows, digest: record.initialDraftDigest };
		});
		try {
			const files = verifiedReferenceDraft(
				snapshot.rows.map((row) => ({ path: row["path"], data: row["payload"] })),
				snapshot.digest,
				this.#limits,
			);
			return OwnedFiles.filesOf(files);
		} catch (error) {
			throw new StorageRecordError("reserved working draft", errorCause(error));
		}
	}

	reserveCopy(input: CopyAttachmentRecord): CopyAttachmentRecord {
		const record = this.#decodeCopy(input);
		if (record.capture) {
			return invalid("A draft copy must be reserved before capture");
		}
		return this.#reserveBinding(record, isCopyAttachment);
	}

	#reserveBinding<Reservation extends NewBinding>(
		record: Reservation,
		matches: (candidate: StoredOperation) => candidate is Reservation,
		initialFiles?: OwnedFiles,
	): Reservation {
		return this.#transaction("write", () => {
			if (record.state !== "reserved") {
				return invalid("Binding creation must begin with a reservation");
			}
			const existing = this.read(record.operation);
			if (existing) {
				if (
					!matches(existing) ||
					existing.requestDigest !== record.requestDigest ||
					workspace(existing) !== workspace(record) ||
					(isReferenceAttachment(existing) &&
						isReferenceAttachment(record) &&
						existing.initialDraftDigest !== record.initialDraftDigest)
				) {
					throw bindingConflict(record, "operation");
				}
				return existing;
			}
			const { id, artefactId } = record.result.binding;
			if (
				this.#allocationUsed(record.result.binding) ||
				this.#database.prepare("SELECT 1 FROM operation WHERE binding = ? LIMIT 1").get(id) ||
				(!isReferenceAttachment(record) &&
					this.#database.prepare("SELECT 1 FROM operation WHERE artefact = ? LIMIT 1").get(artefactId))
			) {
				throw bindingConflict(record, "operation");
			}
			if (record.kind === "attach") {
				this.#requireAttachmentSource(record);
			}
			this.#insert(record);
			if (isReferenceAttachment(record) && record.initialDraftDigest !== undefined) {
				if (!initialFiles) {
					return invalid("A new working draft reservation requires its files");
				}
				const key = this.#key(record.operation);
				const insert = this.#database.prepare(
					"INSERT INTO reference_draft(operation_key, path, payload) VALUES (?, ?, ?)",
				);
				for (const { info, data } of OwnedFiles.filesOf(initialFiles)) {
					insert.run(key, info.path, data);
				}
			}
			return record;
		});
	}

	#requireAttachmentSource(record: ReferenceAttachmentRecord | CopyAttachmentRecord): void {
		if ("source" in record.request) {
			const { source } = record.request;
			const issuer = this.#draftIssuer(source.id);
			if (!issuer || (issuer.kind !== "create" && !isCopyAttachment(issuer))) {
				return invalid("Draft inheritance requires a committed creation or copy");
			}
			const { format, title, description } = issuer.result.initialArtefact;
			if (
				!isDeepStrictEqual(source.birthOwner, draftOwner(issuer)) ||
				source.format !== format ||
				source.title !== title ||
				source.description !== description
			) {
				return invalid("Inherited draft metadata disagrees with its origin");
			}
			return;
		}
		const { ref } = record.request;
		const source = this.#committedVersion(ref);
		const head = this.head(ref.artefactId);
		if (!source || !head) {
			invalid("Attachment requires a committed source version");
		}
		const { version, initialArtefact: initial } = this.#publishedReference(source, head.ref);
		if (isReferenceAttachment(record)) {
			return;
		}
		const metadata = record.result.initialArtefact;
		if (
			metadata.title !== version.title ||
			metadata.format !== initial.format ||
			metadata.description !== initial.description
		) {
			invalid("Copy metadata disagrees with the published source");
		}
	}

	captureCopy(input: CopyAttachmentRecord): CopyAttachmentRecord {
		const captured = this.#decodeCopy(input);
		if (captured.state !== "reserved" || !captured.capture) {
			return invalid("Expected a draft copy reservation with a captured inventory");
		}
		return this.#transaction("write", () => {
			const current = this.read(captured.operation);
			if (
				!current ||
				!isCopyAttachment(current) ||
				!isDeepStrictEqual({ ...current, capture: current.capture ?? captured.capture }, captured)
			) {
				throw new CopyAttachmentConflictError("operation");
			}
			if (!current.capture) {
				this.#update(current, captured);
			}
			return captured;
		});
	}

	commitCreate(reservation: BindingCreateRecord, authority: Pick<BindingCreateGate, "validate">): BindingCreateRecord {
		return this.#commitBinding(decodeBindingCreateRecord(reservation), authority);
	}

	commitReference(
		reservation: ReferenceAttachmentRecord,
		authority: Pick<BindingCreateGate, "validate">,
	): ReferenceAttachmentRecord {
		return this.#commitBinding(decodeReferenceAttachmentRecord(reservation), authority);
	}

	commitCopy(reservation: CopyAttachmentRecord, authority: Pick<BindingCreateGate, "validate">): CopyAttachmentRecord {
		return this.#commitBinding(this.#decodeCopy(reservation), authority);
	}

	#commitBinding<Reservation extends NewBinding>(
		expected: Reservation,
		authority: Pick<BindingCreateGate, "validate">,
	): Reservation {
		return this.#transaction("publish", () => {
			const record = this.read(expected.operation);
			if (
				!record ||
				(record.state === "reserved" && expected.state === "committed") ||
				!isDeepStrictEqual(record, { ...expected, state: record.state })
			) {
				throw bindingConflict(expected, "operation");
			}
			const next: Reservation = { ...expected, state: "committed" };
			if (record.state === "committed") {
				return next;
			}
			if (isCopyAttachment(expected) && "source" in expected.request && !expected.capture) {
				return invalid("Cannot commit a draft copy without a captured inventory");
			}
			if (!authority.validate(structuredClone(expected.origin))) {
				throw bindingConflict(expected, "origin");
			}
			this.#update(record, next);
			if (isReferenceAttachment(record) && record.initialDraftDigest !== undefined) {
				this.#database.prepare("DELETE FROM reference_draft WHERE operation_key = ?").run(this.#key(record.operation));
			}
			return next;
		});
	}

	reserveCheckout(input: BindingCheckoutRecord): BindingCheckoutRecord {
		return this.#transaction("write", () => {
			const record = decodeBindingCheckoutRecord(input);
			if (record.state !== "reserved") {
				return invalid("A checkout must begin with a reservation");
			}
			const existing = this.read(record.operation);
			if (existing) {
				if (
					existing.kind !== "checkout" ||
					existing.requestDigest !== record.requestDigest ||
					existing.workspaceId !== record.workspaceId
				) {
					throw new BindingCheckoutConflictError("operation");
				}
				return existing;
			}
			if (this.#allocationUsed(record.result.binding)) {
				throw new BindingCheckoutConflictError("binding");
			}
			this.#requireCheckoutSource(record);
			this.#insert(record);
			return record;
		});
	}

	#requireCheckoutSource(record: BindingCheckoutRecord): void {
		const target = this.#committedVersion(record.request.ref);
		if (!target) {
			return invalid("Checkout requires a committed source version");
		}
		this.#history(target);
	}

	#current(expected: StoredPublicationRecord): StoredPublicationRecord {
		const stored = this.read(expected.operation);
		if (stored?.kind !== "publish" || !publicationRecordContinues(expected, stored)) {
			throw new PublicationConflictError("operation");
		}
		return stored;
	}

	#replace(current: StoredPublicationRecord, record: StoredPublicationRecord): StoredPublicationRecord {
		const next = decodeStoredPublicationRecord(record, current.operation, this.#limits);
		this.#update(current, next);
		return next;
	}

	#update(current: StoredOperation, next: StoredOperation): void {
		const text = JSON.stringify(next);
		const result = this.#database
			.prepare(`
				UPDATE operation SET receipt = ?, checksum = ?
				WHERE operation_key = ? AND state = ?
			`)
			.run(text, checksum(text), this.#key(current.operation), current.state);
		if (result.changes !== 1) {
			throw operationConflict(current);
		}
	}

	#requireInventory(inventory: Pick<VersionInfo, "files" | "sha256">): void {
		const captured = parseCaptureInventory(
			inventory.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
			this.#limits,
		);
		if (captured.digest !== inventory.sha256 || !captured.files.some((file) => file.path === "index.html")) {
			invalid("The publication requires index.html and a matching inventory digest");
		}
	}

	capture(reservation: StoredPublicationRecord, inventory: Pick<VersionInfo, "files" | "sha256">): Captured {
		return this.#transaction("write", () => {
			const current = this.#current(reservation);
			if (current.state !== "reserved" && current.state !== "draft-reserved" && current.state !== "capturing") {
				throw new PublicationConflictError("operation");
			}
			this.#requireInventory(inventory);
			const version = {
				...current.result.version,
				files: inventory.files.toSorted(compareCapturePaths),
				sha256: inventory.sha256,
			};
			if (current.state !== "draft-reserved" && !isDeepStrictEqual(current.result.version, version)) {
				return invalid("The captured files disagree with the publication");
			}
			const next = this.#replace(current, { ...current, state: "capturing", result: { ...current.result, version } });
			if (next.state !== "capturing") {
				return invalid("Expected a captured publication");
			}
			return { ...next, state: "capturing" };
		});
	}

	fail(reservation: StoredPublicationRecord, code: PublicationFailure["code"]): FailedPublicationRecord {
		return this.#transaction("write", () => {
			const record = this.#current(reservation);
			if (record.state !== reservation.state) {
				throw new PublicationConflictError("operation");
			}
			const next = this.#replace(record, failPublication(record, code));
			if (next.state !== "failed" && next.state !== "draft-failed") {
				return invalid("Expected a failed publication");
			}
			return next;
		});
	}

	commit(capture: Captured, authority: Pick<PublicationGate, "eligible" | "validate">): Committed {
		let conflict: PublicationConflictError | undefined = undefined;
		try {
			const result = this.#transaction("publish", () => {
				const record = this.#current(capture);
				if (record.state === "committed") {
					return committed(record);
				}
				if (record.state !== "capturing") {
					throw new PublicationConflictError("operation");
				}
				const { ref } = record.result.version;
				if (this.#retention.tombstoned(ref)) {
					throw new ReferenceProtectionError("tombstoned", ref);
				}
				const head = this.head(record.binding.artefactId);
				if (!publicationFollowsHead(record, head?.ref.version)) {
					conflict = new PublicationConflictError("head");
					this.#replace(record, failPublication(record, "conflict"));
					return conflict;
				}
				if (!head) {
					requireCreation(record, this.#creation(record.binding));
				}
				if (!publicationAppDataMatchesBase(record, head)) {
					return invalid("Reserved application data access disagrees with the request or its base version");
				}
				if (this.#advanced(record.binding, authority)) {
					throw new PublicationConflictError("generation");
				}
				const current = authority.validate(record.origin);
				if (!current || !isDeepStrictEqual(record.binding, decodeBindingSnapshot(current))) {
					throw new PublicationConflictError("generation");
				}
				return committed(this.#replace(record, { ...record, state: "committed" }));
			});
			if (result instanceof PublicationConflictError) {
				throw result;
			}
			return result;
		} catch (error) {
			if (conflict !== undefined && error !== conflict) {
				throw new PublicationFailurePersistenceError(conflict, error);
			}
			throw error;
		}
	}

	#advanced(binding: BindingSnapshot, authority: Pick<PublicationGate, "eligible">): boolean {
		return this.#predecessors(binding).some((candidate) => authority.eligible(candidate));
	}

	*#predecessors(binding: BindingSnapshot, after = ""): Generator<CommittedPredecessor> {
		const advances = this.#database
			.prepare(`
				SELECT operation_key, receipt, checksum FROM operation
				WHERE binding = ? AND generation = ? AND state = 'committed' AND operation_key > ?
				ORDER BY operation_key
			`)
			.iterate(binding.id, binding.generation, after);
		for (const row of advances) {
			const record = this.#checkedReceipt(row);
			if (record.kind !== "publish" && record.kind !== "checkout") {
				invalid("Expected a publication or checkout to consume a generation");
			}
			const { operation, origin } = record;
			yield { operation, origin };
		}
	}

	committedPredecessors(binding: BindingSnapshot, limit: number, after?: string): Page<CommittedPredecessor> {
		const expected = decodeBindingSnapshot(binding);
		PublicationPage.input({ limit });
		if (after !== undefined && (typeof after !== "string" || !/^[a-f\d]{64}$/u.test(after))) {
			throw new InputValidationError("Invalid predecessor operation key");
		}
		const remaining = this.#predecessors(expected, after)
			.take(limit + 1)
			.toArray();
		const items = remaining.slice(0, limit);
		const last = items.at(-1);
		return {
			items,
			...(remaining.length > limit && last ? { nextCursor: operationKeyDigest(last.operation) } : {}),
		};
	}

	commitCheckout(
		reservation: BindingCheckoutRecord,
		authority: Pick<BindingCheckoutGate, "eligible" | "validate">,
	): BindingCheckoutRecord {
		return this.#transaction("publish", () => {
			const expected = decodeBindingCheckoutRecord(reservation);
			const record = this.read(expected.operation);
			if (
				record?.kind !== "checkout" ||
				(record.state === "reserved" && expected.state === "committed") ||
				!isDeepStrictEqual(record, { ...expected, state: record.state })
			) {
				throw new BindingCheckoutConflictError("operation");
			}
			if (record.state === "committed") {
				return record;
			}
			if (this.#advanced(record.expectedBinding, authority)) {
				throw new BindingCheckoutConflictError("binding");
			}
			const current = authority.validate(structuredClone(record.origin), record.workspaceId);
			if (!current || !isDeepStrictEqual(record.expectedBinding, decodeBindingSnapshot(current))) {
				throw new BindingCheckoutConflictError("binding");
			}
			const next = { ...record, state: "committed" } as const;
			this.#update(record, next);
			return next;
		});
	}

	recordRegistry(expected: Committed, outcome: RegistryStatus): Committed {
		return this.#transaction("write", () => {
			const record = this.#current(expected);
			if (record.state !== "committed" || expected.state !== record.state) {
				throw new PublicationConflictError("operation");
			}
			const registry = decodePublicationRegistry(outcome, record.operation);
			if (record.registry?.status === "recorded") {
				return committed(record);
			}
			return committed(this.#replace(record, { ...record, registry }));
		});
	}

	#firstInOrder(id: ArtefactId, order: "ASC" | "DESC"): Committed | undefined {
		const row = this.#database
			.prepare(`
				SELECT operation_key, receipt, checksum FROM publication
				WHERE artefact = ? AND state = 'committed'
				ORDER BY version ${order} LIMIT 1
			`)
			.get(id);
		return row && committed(this.#publication(row));
	}

	#committedVersion(ref: VersionRef): Committed | undefined {
		const row = this.#database
			.prepare(
				"SELECT operation_key, receipt, checksum FROM publication WHERE artefact = ? AND version = ? AND state = 'committed'",
			)
			.get(ref.artefactId, ref.version);
		return row && committed(this.#publication(row));
	}

	head(id: ArtefactId): VersionInfo | undefined {
		return this.#firstInOrder(id, "DESC")?.result.version;
	}

	version(ref: VersionRef): VersionInfo | undefined {
		return this.#committedVersion(ref)?.result.version;
	}

	claim(input: VersionRef): AllocationClaim | undefined {
		const ref = referenceRef(input);
		const row = this.#database
			.prepare("SELECT operation_key, receipt, checksum FROM publication WHERE artefact = ? AND version = ?")
			.get(ref.artefactId, ref.version);
		return row && { schemaVersion: 1, ref, operation: this.#publication(row).operation };
	}

	publishedReference(input: VersionRef): PublishedReference | undefined {
		const ref = referenceRef(input);
		return this.#transaction("read", (): PublishedReference | undefined => {
			const record = this.#committedVersion(ref);
			if (!record) {
				return undefined;
			}
			const head = this.head(ref.artefactId);
			if (!head) {
				return invalid("Missing publication head");
			}
			return this.#publishedReference(record, head.ref);
		});
	}

	#publishedReference(record: Committed, head: VersionRef): PublishedReference {
		const { ref } = record.result.version;
		const { previousRef, first } = this.#history(record);
		return {
			version: record.result.version,
			publication: { operation: record.operation, requestDigest: record.requestDigest, ref },
			initialArtefact: first,
			head,
			previousRef,
		};
	}

	#history(record: Committed) {
		const { ref } = record.result.version;
		const [previousRef] = this.earlierReferences(ref.artefactId, ref.version - 1, 1);
		if (!publicationFollowsHead(record, previousRef?.version)) {
			return invalid("The publication base disagrees with its preceding committed version");
		}
		const previous = previousRef && this.#committedVersion(previousRef)?.result.version;
		if (!publicationAppDataMatchesBase(record, previous)) {
			return invalid("Application data access disagrees with the request or its base version");
		}
		const first = previousRef ? this.#firstInOrder(ref.artefactId, "ASC") : record;
		if (!first?.initialArtefact || first.base_version !== undefined) {
			return invalid("The publication history requires a creation record and a head");
		}
		return { previousRef, first: first.initialArtefact };
	}

	earlierReferences(artefactId: ArtefactId, throughVersion: number, limit: number): readonly VersionRef[] {
		VersionPage.input({ artefactId, limit });
		if (!Number.isSafeInteger(throughVersion) || throughVersion < 0) {
			throw new InputValidationError("Expected a non-negative upper version bound");
		}
		const rows = this.#database
			.prepare(`
				SELECT operation_key, receipt, checksum FROM publication
				WHERE artefact = ? AND state = 'committed' AND version <= ?
				ORDER BY version DESC LIMIT ?
			`)
			.iterate(artefactId, throughVersion, limit);
		return Array.from(rows, (row) => committed(this.#publication(row)).result.version.ref);
	}

	catalogueGeneration(): string {
		const revision = this.#database.prepare("SELECT catalogue_revision FROM store").get()?.["catalogue_revision"];
		if (typeof revision !== "string" || !/^[a-f\d]{64}$/u.test(revision)) {
			return invalid("Missing or invalid catalogue revision");
		}
		return revision;
	}

	catalogue(
		limit: number,
		after?: string,
		anchor: "inclusive" | "exclusive" = "exclusive",
		direction: "forward" | "backward" = "forward",
	): Page<CatalogueEntry> {
		PublicationPage.input({ limit });
		if (
			(after === undefined && direction === "backward") ||
			(after !== undefined && !parseIdentifier("artefact", after).ok)
		) {
			throw new InputValidationError("Invalid catalogue continuation");
		}
		return this.#transaction("read", () => {
			const comparison = direction === "backward" ? "<" : ">";
			const order = direction === "backward" ? "DESC" : "ASC";
			const rows = this.#database
				.prepare(`
				SELECT artefact, count(version) AS versions FROM operation
				WHERE state = 'committed' AND artefact ${comparison}${anchor === "inclusive" ? "=" : ""} ?
				GROUP BY artefact ORDER BY artefact ${order} LIMIT ?
			`)
				.all(after ?? "", limit + 1);
			const items = rows.slice(0, limit).map((row) => this.#catalogueEntry(row));
			const last = items.at(-1);
			return { items, ...(last && rows.length > limit ? { nextCursor: last.id } : {}) };
		});
	}

	#catalogueEntry(row: Row): CatalogueEntry {
		const parsed = parseIdentifier("artefact", row["artefact"]);
		const versionCount = row["versions"];
		if (!parsed.ok || typeof versionCount !== "number" || !Number.isSafeInteger(versionCount) || versionCount < 0) {
			return invalid("Invalid catalogue entry");
		}
		const id = parsed.value;
		if (versionCount === 0) {
			const record = this.#creation(id);
			if (record?.state !== "committed") {
				return invalid("Missing committed creation for unpublished artefact");
			}
			return { id, initialArtefact: record.result.initialArtefact, versionCount };
		}
		const latest = this.#firstInOrder(id, "DESC");
		if (!latest) {
			return invalid("Missing catalogue head");
		}
		const { initialArtefact, version } = this.#publishedReference(latest, latest.result.version.ref);
		return { id, initialArtefact, head: version, versionCount };
	}

	#listedPublication(row: Row): StoredPublicationRecord {
		const record = this.#checkedReceipt(row);
		if (record.kind !== "publish") {
			return invalid("Expected a publication");
		}
		return record;
	}

	operations(scopeValue: unknown, filter: unknown): Page<PublicationOperation> {
		const scope = parsePublicationScope(scopeValue);
		const page = new PublicationPage(this.#storageId, scope, filter);
		return this.#transaction("read", () => {
			const { sessionId, consumerId } = scope;
			const revision = this.#database
				.prepare("SELECT revision FROM publication_listing WHERE session_id = ? AND consumer_id = ?")
				.get(sessionId, consumerId)?.["revision"];
			const predicate = `session_id = ? AND consumer_id = ?${page.status ? " AND status = ?" : ""}`;
			const parameters = [sessionId, consumerId, ...(page.status ? [page.status] : [])];
			return page.select(
				publicationListingDigest(revision ?? {}),
				(key) =>
					this.#database
						.prepare(`SELECT 1 FROM publication WHERE ${predicate} AND operation_key = ?`)
						.get(...parameters, key) !== undefined,
				(after, count) =>
					this.#database
						.prepare(`
					SELECT operation_key, receipt, checksum FROM publication
					WHERE ${predicate} AND operation_key > ?
					ORDER BY operation_key LIMIT ?
				`)
						.all(...parameters, after, count)
						.map((row) => {
							const record = this.#listedPublication(row);
							const operation =
								record.state === "committed" ? committedOperation(record, record.result) : uncommittedOperation(record);
							return { key: operationKeyDigest(record.operation), operation };
						}),
			);
		});
	}

	versions(input: VersionsInput, order: VersionOrder = "oldest"): VersionHistory {
		const page = new VersionPage(this.#storageId, input, order);
		return this.#transaction("read", () =>
			page.select(
				publicationListingDigest(this.head(page.artefactId)?.ref ?? {}),
				(version) => this.version({ artefactId: page.artefactId, version }) !== undefined,
				(anchor, count, direction) => {
					const newest = direction === "newest";
					const ceiling = anchor === undefined ? Number.MAX_SAFE_INTEGER : anchor - 1;
					const bound = newest ? ceiling : (anchor ?? 0);
					return this.#database
						.prepare(`
					SELECT operation_key, receipt, checksum FROM publication
					WHERE artefact = ? AND state = 'committed' AND version ${newest ? "<=" : ">"} ?
					ORDER BY version ${newest ? "DESC" : "ASC"} LIMIT ?
				`)
						.all(page.artefactId, bound, count)
						.map((row) => committed(this.#listedPublication(row)).result.version);
				},
			),
		);
	}
}
