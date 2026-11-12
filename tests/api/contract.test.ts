import { describe, expect, expectTypeOf, it } from "vitest";

import type {
	AnnotationResolution,
	ArtefactSummary,
	BindingReceipt,
	BindingSnapshot,
	BrowserCheckReport,
	CheckReport,
	ClientV1,
	DraftSnapshot,
	FeedbackAdmission,
	FeedbackBatch,
	FileInput,
	Generation,
	OfferV1,
	OperationOrigin,
	OperationReceipt,
	PublicationReceipt,
	PublishInput,
	ReceiptMap,
	RegistryStatus,
	Result,
	ReviewInput,
	RoutableFeedbackBatch,
	ToolCheckReport,
	VersionRef,
	WireFileInput,
	WirePublishInput,
	WireReadSnapshot,
} from "../../src/api/contract.ts";

function committedReceipt(operation: Extract<OperationReceipt, { readonly status: "committed" }>): string {
	switch (operation.kind) {
		case "create":
		case "attach":
		case "checkout": {
			expectTypeOf(operation.receipt).toEqualTypeOf<BindingReceipt>();
			return operation.receipt.binding.id;
		}
		case "publish": {
			expectTypeOf(operation.receipt).toEqualTypeOf<PublicationReceipt>();
			return operation.receipt.version.title;
		}
		case "export": {
			return operation.receipt.path;
		}
		case "answer": {
			return operation.receipt.text;
		}
		case "cleanup": {
			return operation.receipt.planId;
		}
		default: {
			return exhaustive(operation);
		}
	}
}

function exhaustive(value: never): never {
	throw new Error(`Unexpected contract variant: ${String(value)}`);
}

function pendingReason(reason: Extract<RegistryStatus, { readonly status: "pending" }>["reason"]): string {
	switch (reason) {
		case "transition": {
			return "transition";
		}
		case "stale-branch": {
			return "stale-branch";
		}
		case "append-failed": {
			return "append-failed";
		}
		case "unrecorded": {
			return "unrecorded";
		}
		default: {
			return exhaustive(reason);
		}
	}
}

describe("the runtime v1 contract", () => {
	it("lets consumers exhaustively handle actual pending reasons including unrecorded inspection", () => {
		expect([
			pendingReason("transition"),
			pendingReason("stale-branch"),
			pendingReason("append-failed"),
			pendingReason("unrecorded"),
		]).toStrictEqual(["transition", "stale-branch", "append-failed", "unrecorded"]);
	});

	it("exports correlated recoverable operations and mutation requirements", () => {
		expectTypeOf(committedReceipt).parameter(0).toEqualTypeOf<
			{
				[Kind in keyof ReceiptMap]: Extract<OperationReceipt, { readonly status: "committed"; readonly kind: Kind }>;
			}[keyof ReceiptMap]
		>();
		expectTypeOf<ClientV1["publish"]>().parameter(0).toEqualTypeOf<PublishInput>();
		expectTypeOf<ClientV1["publish"]>().returns.toEqualTypeOf<Promise<Result<PublicationReceipt>>>();
		expectTypeOf<ClientV1["publish"]>().parameter(1).toHaveProperty("operationId");
		expectTypeOf<PublishInput["expectedBindingGeneration"]>().toEqualTypeOf<Generation>();
		expectTypeOf<OfferV1["connect"]>().returns.toEqualTypeOf<Result<ClientV1>>();
	});

	it("represents absent state with optional fields", () => {
		expectTypeOf<{
			readonly artefact: Pick<ArtefactSummary, "head">;
			readonly draft: Pick<DraftSnapshot, "sourceVersion">;
			readonly binding: Pick<BindingSnapshot, "selectedVersion" | "draft">;
			readonly admission: Pick<FeedbackAdmission, "entryId">;
			readonly publication: Pick<PublishInput, "base_version">;
			readonly origin: Pick<OperationOrigin, "anchorEntryId">;
		}>().toEqualTypeOf<{
			readonly artefact: { readonly head?: VersionRef };
			readonly draft: { readonly sourceVersion?: VersionRef };
			readonly binding: { readonly selectedVersion?: VersionRef; readonly draft?: DraftSnapshot };
			readonly admission: { readonly entryId?: string };
			readonly publication: { readonly base_version?: number };
			readonly origin: { readonly anchorEntryId?: string };
		}>();
	});

	it("keeps resolutions target-specific and feedback admissions routable", () => {
		expectTypeOf<AnnotationResolution["resolvedAgainst"]>().toEqualTypeOf<VersionRef>();
		expectTypeOf<AnnotationResolution["bindingGeneration"]>().toEqualTypeOf<Generation | undefined>();
		expectTypeOf<ReviewInput["resolveAgainst"]>().toEqualTypeOf<
			| { readonly kind: "version"; readonly ref: VersionRef }
			| { readonly kind: "selected"; readonly expectedBindingGeneration: Generation }
		>();
		expectTypeOf<FeedbackBatch["admission"]["entryId"]>().toEqualTypeOf<string | undefined>();
		expectTypeOf<RoutableFeedbackBatch["admission"]["entryId"]>().toEqualTypeOf<string>();
	});

	it("separates bytes, host paths and browser assets in wire DTOs", () => {
		expectTypeOf<WireFileInput>().not.toEqualTypeOf<FileInput>();
		expectTypeOf<WirePublishInput["source"]>().toEqualTypeOf<
			| {
					readonly kind: "draft";
					readonly draftId: Extract<PublishInput["source"], { readonly kind: "draft" }>["draftId"];
			  }
			| { readonly kind: "files"; readonly files: readonly WireFileInput[] }
		>();
		expectTypeOf<WireReadSnapshot["files"][number]["content"]>().toEqualTypeOf<WireFileInput["content"]>();
		expectTypeOf<
			Extract<ToolCheckReport, { readonly status: "complete" | "incomplete" }>["shots"][number]["image"]
		>().toHaveProperty("path");
		expectTypeOf<
			Extract<BrowserCheckReport, { readonly status: "complete" | "incomplete" }>["shots"][number]["image"]
		>().toHaveProperty("assetUrl");
		expectTypeOf<
			Extract<CheckReport, { readonly status: "complete" | "incomplete" }>["shots"][number]["png"]
		>().toEqualTypeOf<Uint8Array>();
	});
});
