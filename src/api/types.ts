declare const identifier: unique symbol;
export type Id<Kind extends string> = string & { readonly [identifier]: Kind };
export type ArtefactId = Id<"artefact">;
export type BindingId = Id<"binding">;
export type Generation = Id<"generation">;
export type DraftId = Id<"draft">;
export type OperationId = Id<"operation">;
export type AnnotationId = Id<"annotation">;
export type BatchId = Id<"batch">;
export type ReplyId = Id<"reply">;
export type LeaseId = Id<"lease">;
export type AttemptId = Id<"attempt">;
export type PlanId = Id<"cleanup-plan">;
export type Format = "html";
export type Scope = "session" | "workspace" | "global";

export type FailureCode =
	| "invalid_input"
	| "conflict"
	| "source_changed"
	| "limit_exceeded"
	| "missing"
	| "stale_runtime"
	| "session_busy"
	| "binding_pending"
	| "owner_unavailable"
	| "browser_unavailable"
	| "cancelled"
	| "timeout"
	| "io"
	| "unavailable"
	| "incompatible"
	| "ambiguous";
export interface Failure {
	readonly code: FailureCode;
	readonly message: string;
	readonly retryable: boolean;
	readonly operationId?: OperationId;
	readonly currentBindingGeneration?: Generation;
	readonly currentHead?: VersionRef;
}
export type Result<Value> =
	| { readonly ok: true; readonly value: Value }
	| { readonly ok: false; readonly error: Failure };
export interface CallOptions {
	readonly signal?: Readonly<AbortSignal>;
}
export interface MutationOptions extends CallOptions {
	readonly operationId: OperationId;
}
export interface Page<Value> {
	readonly items: readonly Value[];
	readonly nextCursor?: string;
}
export interface VersionRef {
	readonly artefactId: ArtefactId;
	readonly version: number;
}
export interface FileInfo {
	readonly path: string;
	readonly mediaType: string;
	readonly bytes: number;
	readonly sha256: string;
}
export interface FileInput {
	readonly path: string;
	readonly content:
		| { readonly kind: "utf8"; readonly text: string }
		| { readonly kind: "bytes"; readonly data: Readonly<Uint8Array> };
}
export interface VersionInfo {
	readonly ref: VersionRef;
	readonly title: string;
	readonly versionDescription: string;
	readonly createdAt: string;
	readonly sha256: string;
	readonly files: readonly FileInfo[];
	readonly libraryBundleId: string;
	/** Absent means application data is disabled. */
	readonly appData?: boolean;
}
export interface ArtefactSummary {
	readonly id: ArtefactId;
	readonly format: Format;
	readonly title: string;
	readonly description: string;
	readonly head?: VersionRef;
	readonly workspaceId: string;
	readonly sessionId: string;
	readonly versionCount: number;
}
export type FeedbackDestination =
	| { readonly kind: "pi"; readonly sessionId: string; readonly bindingId: BindingId }
	| {
			readonly kind: "consumer";
			readonly sessionId: string;
			readonly bindingId: BindingId;
			readonly consumerId: string;
	  };
export interface DraftSnapshot {
	readonly id: DraftId;
	readonly directory: string;
	readonly entryFile: "index.html";
	readonly sourceVersion?: VersionRef;
}
export interface BindingSnapshot {
	readonly id: BindingId;
	readonly artefactId: ArtefactId;
	readonly generation: Generation;
	readonly selectedVersion?: VersionRef;
	readonly draft?: DraftSnapshot;
	readonly feedback: FeedbackDestination;
}
export type RegistryStatus =
	| { readonly status: "recorded"; readonly recordId: string; readonly persistence: "session-managed" }
	| {
			readonly status: "pending";
			readonly recordId: string;
			readonly reason: "transition" | "stale-branch" | "append-failed" | "unrecorded";
	  };
export interface BindingReceipt {
	readonly operationId: OperationId;
	readonly binding: BindingSnapshot;
	readonly registry: RegistryStatus;
}
export interface PublicationReceipt extends BindingReceipt {
	readonly version: VersionInfo;
}
export type ContentTarget =
	| { readonly kind: "binding"; readonly bindingId: BindingId }
	| { readonly kind: "version"; readonly ref: VersionRef };
export interface ReadSnapshot {
	readonly version: VersionInfo;
	readonly files: readonly { readonly info: FileInfo; readonly data: Uint8Array }[];
	readonly truncated: boolean;
}
export interface Viewport {
	readonly width: number;
	readonly height: number;
}
export type Scheme = "light" | "dark";
export interface Diagnostic {
	readonly kind:
		| "console-error"
		| "console-warning"
		| "blocked-load"
		| "overflow"
		| "load-timeout"
		| "measurement-failed"
		| "bridge-missing";
	readonly message: string;
	readonly viewport?: Viewport;
	readonly scheme?: Scheme;
}
export type CheckReport =
	| { readonly status: "unavailable"; readonly ref: VersionRef; readonly reason: string }
	| {
			readonly status: "complete" | "incomplete";
			readonly ref: VersionRef;
			readonly shots: readonly { readonly viewport: Viewport; readonly scheme: Scheme; readonly png: Uint8Array }[];
			readonly diagnostics: readonly Diagnostic[];
			readonly heights: readonly { readonly width: number; readonly height: number }[];
			readonly omittedDiagnostics: number;
	  };
export type ExecutionState =
	| { readonly status: "pending-probe" }
	| { readonly status: "inert"; readonly reason: string }
	| { readonly status: "probe-tested" }
	| { readonly status: "locked" };
export interface OpenReceipt {
	readonly viewerId: string;
	readonly url: string;
	readonly launch: "not-requested" | "opened" | "failed";
	readonly execution: ExecutionState;
}
export interface ExportBase {
	readonly operationId: OperationId;
	readonly ref: VersionRef;
	readonly path: string;
	readonly bytes: number;
}
export type ExportReceipt = ExportBase &
	(
		| {
				readonly format: "html";
				readonly mode: "static";
				readonly capture: "browser" | "source-derived";
				readonly warnings: readonly string[];
		  }
		| {
				readonly format: "html";
				readonly mode: "interactive";
				readonly activationRequired: true;
				readonly isolationWarning: string;
		  }
		| { readonly format: "png"; readonly viewport: Viewport; readonly scheme: Scheme }
		| { readonly format: "pdf"; readonly page: "A4" | "Letter"; readonly landscape: boolean }
	);
/** Logical byte measurements for artefact content, canonical operation journals and canonical application data. */
export interface PublishedContentUsage {
	readonly label: "Artefact content usage";
	readonly scope: Scope;
	readonly origin: { readonly sessionId: string; readonly workspaceId: string };
	readonly draftCount: number;
	readonly checkedDraftPayloadBytes: number;
	readonly versionCount: number;
	readonly declaredPayloadBytes: number;
	readonly checkedLibraryBundleBytes: number;
	readonly checkedOperationJournalBytes: number;
	/** Global subset with no checked artefact provenance; zero in other scopes. */
	readonly unassignedOperationJournalBytes: number;
	readonly checkedAppDataStateBytes: number;
}

export interface UsageReport {
	readonly scope: Scope;
	readonly bytes: {
		readonly versions: number;
		readonly drafts: number;
		readonly reviews: number;
		readonly libraries: number;
		readonly caches: number;
		readonly exports: number;
		readonly metadata: number;
		readonly temporary: number;
		readonly trash: number;
	};
}

export interface WireFileInput {
	readonly path: string;
	readonly content:
		| { readonly kind: "utf8"; readonly text: string }
		| { readonly kind: "base64"; readonly data: string };
}
export type WirePublishInput = Omit<PublishInput, "source"> & {
	readonly source:
		| { readonly kind: "draft"; readonly draftId: DraftId }
		| { readonly kind: "files"; readonly files: readonly WireFileInput[] };
};
export type WireReadSnapshot = Omit<ReadSnapshot, "files"> & {
	readonly files: readonly { readonly info: FileInfo; readonly content: WireFileInput["content"] }[];
};
export interface ImageMetadata {
	readonly mediaType: "image/png";
	readonly bytes: number;
	readonly sha256: string;
}
export type CheckWireReport<Image> =
	| Extract<CheckReport, { readonly status: "unavailable" }>
	| (Omit<Extract<CheckReport, { readonly status: "complete" | "incomplete" }>, "shots"> & {
			readonly shots: readonly { readonly viewport: Viewport; readonly scheme: Scheme; readonly image: Image }[];
	  });
export type ToolCheckReport = CheckWireReport<ImageMetadata & { readonly path: string }>;
export type BrowserCheckReport = CheckWireReport<ImageMetadata & { readonly assetUrl: string }>;

export interface AnnotationSnapshot {
	readonly id: AnnotationId;
	readonly ref: VersionRef;
	readonly kind: "document" | "quote" | "pin";
	readonly userComment: string;
	readonly quotedContext?: string;
	readonly submittedFrom: "trusted-shell";
}
export interface AnnotationResolution {
	readonly annotationId: AnnotationId;
	readonly resolvedAgainst: VersionRef;
	readonly bindingGeneration?: Generation;
	readonly status: "exact" | "relocated" | "ambiguous" | "missing" | "not-applicable";
}
export interface FeedbackAdmission {
	readonly recordId: string;
	readonly entryId?: string;
	readonly bindingGeneration: Generation;
}
export interface FeedbackBatch {
	readonly id: BatchId;
	readonly payloadDigest: string;
	readonly destination: FeedbackDestination;
	readonly admission: FeedbackAdmission;
	readonly annotations: readonly AnnotationSnapshot[];
}
export type RoutableFeedbackBatch = FeedbackBatch & {
	readonly admission: FeedbackAdmission & { readonly entryId: string };
};
export type DeliveryState =
	| { readonly status: "pending" }
	| { readonly status: "submitted" | "uncertain"; readonly attemptId: AttemptId }
	| { readonly status: "conversation-recorded" | "disk-observed"; readonly entryId: string }
	| { readonly status: "owner-accepted"; readonly receiptId: string }
	| { readonly status: "refused"; readonly reason: string };
export interface ReplyReceipt {
	readonly operationId: OperationId;
	readonly replyId: ReplyId;
	readonly bindingId: BindingId;
	readonly batchId: BatchId;
	readonly annotationId: AnnotationId;
	readonly text: string;
}
export type ReviewItem =
	| { readonly kind: "annotation"; readonly value: AnnotationSnapshot; readonly resolution: AnnotationResolution }
	| { readonly kind: "batch"; readonly value: FeedbackBatch; readonly delivery: DeliveryState }
	| { readonly kind: "reply"; readonly value: ReplyReceipt };
export interface FeedbackAttempt {
	readonly leaseId: LeaseId;
	readonly attemptId: AttemptId;
	readonly number: number;
	readonly deadline: string;
	readonly signal: Readonly<AbortSignal>;
}
export type FeedbackAcknowledgement =
	| { readonly status: "accepted"; readonly receiptId: string }
	| { readonly status: "retry"; readonly reason: string }
	| { readonly status: "refused"; readonly reason: string };
export interface Disposable {
	readonly dispose: () => void;
}
export interface FeedbackLease extends Disposable {
	readonly id: LeaseId;
	readonly signal: Readonly<AbortSignal>;
}
export interface CleanupItem {
	readonly id: string;
	readonly kind: "artefact" | "version" | "draft" | "cache" | "export";
	readonly bytes: number;
}
export interface RetainedReference {
	readonly id: string;
	readonly kind: "history" | "draft" | "operation" | "feedback" | "last-good" | "active-use";
	readonly targetId: string;
}
export interface CleanupPlan {
	readonly id: PlanId;
	readonly digest: string;
	readonly storageRoot: string;
	readonly candidates: readonly CleanupItem[];
	readonly protected: readonly CleanupItem[];
	readonly affectedReferences: readonly RetainedReference[];
	readonly affectedReferencesDigest: string;
}
export type CleanupDecision =
	| { readonly status: "cancelled" }
	| {
			readonly status: "confirmed";
			readonly planId: PlanId;
			readonly digest: string;
			readonly acknowledgedReferencesDigest?: string;
	  };
export interface CleanupReceipt {
	readonly operationId: OperationId;
	readonly planId: PlanId;
	readonly tombstoned: readonly string[];
	readonly removed: readonly string[];
	readonly skipped: readonly { readonly id: string; readonly reason: string }[];
	readonly physicalDeletionPending: readonly string[];
}

export interface CreateInput {
	readonly format: Format;
	readonly title: string;
	readonly description: string;
	readonly feedback: "pi" | "consumer";
}
export interface AttachInput {
	readonly ref: VersionRef;
	readonly mode: "reference" | "copy";
	readonly feedback: "pi" | "consumer";
}
export interface CheckoutInput {
	readonly bindingId: BindingId;
	readonly expectedBindingGeneration: Generation;
	readonly ref: VersionRef;
}
export interface PublishInput {
	readonly bindingId: BindingId;
	readonly expectedBindingGeneration: Generation;
	/** An omitted value asserts that the artefact has no published head. */
	readonly base_version?: number;
	readonly versionDescription: string;
	readonly title?: string;
	readonly appData?: boolean;
	readonly source:
		| { readonly kind: "draft"; readonly draftId: DraftId }
		| { readonly kind: "files"; readonly files: readonly FileInput[] };
}
export interface ReadInput {
	readonly target: ContentTarget;
	readonly paths?: readonly string[];
	readonly limitBytes?: number;
}
export interface ListInput {
	readonly scope: Scope;
	readonly query?: string;
	readonly cursor?: string;
	readonly limit?: number;
}
export interface BindingsInput {
	readonly cursor?: string;
	readonly limit?: number;
}
export interface OperationsInput {
	readonly status?: OperationReceipt["status"];
	readonly cursor?: string;
	readonly limit?: number;
}
export interface VersionsInput {
	readonly artefactId: ArtefactId;
	readonly cursor?: string;
	readonly limit?: number;
}
export interface CheckInput {
	readonly ref: VersionRef;
	readonly scroll?: number;
}
export interface OpenInput {
	readonly target: ContentTarget | { readonly kind: "gallery"; readonly scope: Scope };
	readonly viewer: "locked" | "browser" | "static";
	readonly launch?: boolean;
}
export type ExportInput = { readonly ref: VersionRef; readonly includeReview?: boolean } & (
	| { readonly format: "html"; readonly mode?: "static" }
	| { readonly format: "html"; readonly mode: "interactive" }
	| { readonly format: "png"; readonly viewport?: Viewport; readonly scheme?: Scheme }
	| { readonly format: "pdf"; readonly page?: "A4" | "Letter"; readonly landscape?: boolean }
);
export interface ReviewInput {
	readonly bindingId: BindingId;
	readonly resolveAgainst:
		| { readonly kind: "version"; readonly ref: VersionRef }
		| { readonly kind: "selected"; readonly expectedBindingGeneration: Generation };
	readonly cursor?: string;
	readonly limit?: number;
}
export interface AnswerInput {
	readonly bindingId: BindingId;
	readonly batchId: BatchId;
	readonly annotationId: AnnotationId;
	readonly replyId: ReplyId;
	readonly text: string;
}
export interface CleanupInput {
	readonly scope: Scope;
	readonly ids?: readonly string[];
	readonly olderThan?: string;
	readonly references: "preserve" | "tombstone";
}
export interface ApplyCleanupInput {
	readonly planId: PlanId;
	readonly digest: string;
	readonly confirm: (plan: CleanupPlan, signal: Readonly<AbortSignal>) => Promise<CleanupDecision>;
}
export type ObserveInput =
	| { readonly scope: Scope }
	| { readonly bindingId: BindingId }
	| { readonly artefactId: ArtefactId };
export type ChangeEvent =
	| { readonly type: "published"; readonly version: VersionInfo; readonly bindingId: BindingId }
	| { readonly type: "review-changed"; readonly bindingId: BindingId; readonly generation: string }
	| { readonly type: "execution-changed"; readonly viewerId: string; readonly execution: ExecutionState }
	| { readonly type: "usage-changed"; readonly scope: Scope }
	| { readonly type: "disposed"; readonly runtimeId: string };
export interface FeedbackOwnerInput {
	readonly bindingId: BindingId;
	readonly deliver: (batch: RoutableFeedbackBatch, attempt: FeedbackAttempt) => Promise<FeedbackAcknowledgement>;
}
export interface ReceiptMap {
	readonly create: BindingReceipt;
	readonly attach: BindingReceipt;
	readonly checkout: BindingReceipt;
	readonly publish: PublicationReceipt;
	readonly export: ExportReceipt;
	readonly answer: ReplyReceipt;
	readonly cleanup: CleanupReceipt;
}
export type OperationKind = keyof ReceiptMap;
export interface OperationOrigin {
	readonly sessionId: string;
	readonly consumerId: string;
	readonly anchorEntryId?: string;
	readonly bindingId?: BindingId;
	readonly bindingGeneration?: Generation;
}
export type OperationReceipt = {
	readonly operationId: OperationId;
	readonly origin: OperationOrigin;
	readonly requestDigest: string;
} & (
	| {
			readonly status: "pending";
			readonly kind: OperationKind;
			readonly phase: "capturing" | "recovering" | "awaiting-branch" | "needs-confirmation";
	  }
	| { readonly status: "failed"; readonly kind: OperationKind; readonly error: Failure }
	| {
			[Kind in OperationKind]: {
				readonly status: "committed";
				readonly kind: Kind;
				readonly receipt: ReceiptMap[Kind];
			};
	  }[OperationKind]
);
export interface ClientContext {
	readonly sessionId: string;
	readonly workspaceId: string;
	readonly consumerId: string;
	readonly runtimeId: string;
}
export interface Limits {
	readonly files: number;
	readonly versionBytes: number;
	readonly versions: number;
	readonly readBytes: number;
	readonly feedbackBytes: number;
}
export interface Capabilities {
	readonly formats: readonly Format[];
	readonly exportFormats: readonly ("html-static" | "html-interactive" | "png" | "pdf")[];
	readonly chromium: "available" | "unavailable";
	readonly limits: Limits;
}
export interface ClientV1 extends Disposable {
	readonly context: ClientContext;
	readonly signal: Readonly<AbortSignal>;
	readonly create: (input: CreateInput, options: MutationOptions) => Promise<Result<BindingReceipt>>;
	readonly attach: (input: AttachInput, options: MutationOptions) => Promise<Result<BindingReceipt>>;
	readonly checkout: (input: CheckoutInput, options: MutationOptions) => Promise<Result<BindingReceipt>>;
	readonly publish: (input: PublishInput, options: MutationOptions) => Promise<Result<PublicationReceipt>>;
	readonly bindings: (input?: BindingsInput, options?: CallOptions) => Promise<Result<Page<BindingSnapshot>>>;
	readonly operations: (input?: OperationsInput, options?: CallOptions) => Promise<Result<Page<OperationReceipt>>>;
	readonly operation: (id: OperationId, options?: CallOptions) => Promise<Result<OperationReceipt>>;
	readonly reconcile: (id: OperationId, options?: CallOptions) => Promise<Result<OperationReceipt>>;
	readonly read: (input: ReadInput, options?: CallOptions) => Promise<Result<ReadSnapshot>>;
	readonly list: (input: ListInput, options?: CallOptions) => Promise<Result<Page<ArtefactSummary>>>;
	readonly versions: (input: VersionsInput, options?: CallOptions) => Promise<Result<Page<VersionInfo>>>;
	readonly check: (input: CheckInput, options?: CallOptions) => Promise<Result<CheckReport>>;
	readonly open: (input: OpenInput, options?: CallOptions) => Promise<Result<OpenReceipt>>;
	readonly export: (input: ExportInput, options: MutationOptions) => Promise<Result<ExportReceipt>>;
	readonly usage: (input: { readonly scope: Scope }, options?: CallOptions) => Promise<Result<UsageReport>>;
	readonly review: (input: ReviewInput, options?: CallOptions) => Promise<Result<Page<ReviewItem>>>;
	readonly answer: (input: AnswerInput, options: MutationOptions) => Promise<Result<ReplyReceipt>>;
	readonly planCleanup: (input: CleanupInput, options?: CallOptions) => Promise<Result<CleanupPlan>>;
	readonly applyCleanup: (input: ApplyCleanupInput, options: MutationOptions) => Promise<Result<CleanupReceipt>>;
	readonly observe: (input: ObserveInput, listener: (event: ChangeEvent) => void) => Result<Disposable>;
	readonly ownFeedback: (input: FeedbackOwnerInput) => Result<FeedbackLease>;
}

export interface EventBusLike {
	readonly emit: (channel: string, data: unknown) => void;
	readonly on: (channel: string, handler: (data: unknown) => void) => () => void;
}
export interface OfferV1 {
	readonly service: "pi-artefacts";
	readonly apiMajor: 1;
	readonly instanceId: string;
	readonly runtimeId: string;
	readonly signal: Readonly<AbortSignal>;
	readonly capabilities: Capabilities;
	readonly connect: (input: { readonly consumerId: string }) => Result<ClientV1>;
}
export interface DiscoveryRequest {
	readonly offer: (value: unknown) => void;
}
export type RuntimeNotice = {
	readonly service: "pi-artefacts";
	readonly apiMajor: 1;
	readonly instanceId: string;
	readonly runtimeId: string;
} & (
	| { readonly status: "available" }
	| { readonly status: "disposed"; readonly reason: "tree" | "shutdown" | "reload" }
);
export interface IdentifierTypes {
	readonly artefact: ArtefactId;
	readonly binding: BindingId;
	readonly generation: Generation;
	readonly draft: DraftId;
	readonly operation: OperationId;
	readonly annotation: AnnotationId;
	readonly batch: BatchId;
	readonly reply: ReplyId;
	readonly lease: LeaseId;
	readonly attempt: AttemptId;
	readonly cleanupPlan: PlanId;
}
