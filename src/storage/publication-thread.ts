import type { MessagePort } from "node:worker_threads";

import type { BindingSnapshot, OperationOrigin, VersionRef } from "../api/types.ts";
import type { AppDataConflictError } from "../domain/app-data.ts";
import type { CreateOrigin } from "../domain/binding-create.ts";
import type { CaptureCleanupConflictError } from "../domain/capture-cleanup.ts";
import type { InputLimit } from "../domain/input-errors.ts";
import type { FileInputLimits } from "../domain/owned-files.ts";
import type { PublicationConflictError } from "../domain/publication.ts";
import type { ReferenceLimitError } from "../domain/retained-reference.ts";
import type { ReviewConflictError } from "../domain/review-journal.ts";
import type { StorageIdentity } from "../domain/storage-model.ts";
import type { CommittedPredecessor } from "./publication-namespace.ts";
import type { ReferenceProtectionError } from "./reference-protection.ts";
import type { SqlitePublications } from "./sqlite-publications.ts";

export class MutationDeniedError extends Error {
	override readonly name = "MutationDeniedError";
	constructor() {
		super("The store declined the mutation");
	}
}

export type Queries = {
	[Method in keyof SqlitePublications]: {
		readonly method: Method;
		readonly args: Method extends
			| "commit"
			| "commitCheckout"
			| "commitCreate"
			| "commitReference"
			| "commitCopy"
			| "installCaptureCleanup"
			| "completeCaptureCleanup"
			| "replaceExactReviewDraft"
			| "appendReview"
			| "pin"
			| "unpin"
			| "mutateAppData"
			| "removeAppData"
			| "retain"
			| "tombstone"
			? readonly [Parameters<SqlitePublications[Method]>[0]]
			: Readonly<Parameters<SqlitePublications[Method]>>;
	};
};

export type DatabaseRequest =
	| {
			readonly port: MessagePort;
			readonly query:
				| Queries[keyof Queries]
				| {
						readonly method: "open";
						readonly initialise: boolean;
						readonly path: string;
						readonly identity: StorageIdentity;
						readonly limits: FileInputLimits;
				  };
	  }
	| { readonly close: true };

export type Approval =
	| { readonly status: "mutation" }
	| { readonly status: "create"; readonly origin: CreateOrigin }
	| { readonly status: "predecessor"; readonly candidate: CommittedPredecessor }
	| { readonly status: "authorise"; readonly binding: BindingSnapshot; readonly origin: OperationOrigin };

export type DatabaseFailure =
	| {
			readonly status: "failed";
			readonly kind: "app-data-conflict";
			readonly reason: AppDataConflictError["kind"];
			readonly error: Readonly<Error>;
	  }
	| {
			readonly status: "failed";
			readonly kind: "cleanup-conflict";
			readonly reason: CaptureCleanupConflictError["reason"];
			readonly error: Readonly<Error>;
	  }
	| {
			readonly status: "failed";
			readonly kind: "review-conflict";
			readonly reason: ReviewConflictError["kind"];
			readonly error: Readonly<Error>;
	  }
	| {
			readonly status: "failed";
			readonly kind: "reference-conflict";
			readonly id: string;
			readonly error: Readonly<Error>;
	  }
	| {
			readonly status: "failed";
			readonly kind: "reference-limit";
			readonly limit: ReferenceLimitError["limit"];
			readonly maximum: number;
			readonly error: Readonly<Error>;
	  }
	| {
			readonly status: "failed";
			readonly kind: "record";
			readonly record: string;
			readonly error: Readonly<Error>;
	  }
	| {
			readonly status: "failed";
			readonly kind: "protection";
			readonly reason: ReferenceProtectionError["kind"];
			readonly ref: VersionRef;
			readonly error: Readonly<Error>;
	  }
	| {
			readonly status: "failed";
			readonly kind: "limit";
			readonly limit: InputLimit;
			readonly maximum: number;
			readonly actual: number;
			readonly error: Readonly<Error>;
	  }
	| {
			readonly status: "failed";
			readonly kind: "combined";
			readonly errors: readonly Readonly<Error>[];
			readonly error: Readonly<Error>;
	  }
	| {
			readonly status: "failed";
			readonly kind: "persistence";
			readonly primary: DatabaseFailure;
			readonly writeFailure: DatabaseFailure;
			readonly error: Readonly<Error>;
	  }
	| {
			readonly status: "failed";
			readonly error: Readonly<Error>;
			readonly kind:
				| "mutation-denied"
				| "checkout-operation"
				| "checkout-binding"
				| "create-operation"
				| "create-origin"
				| "reference-operation"
				| "reference-origin"
				| "copy-operation"
				| "copy-origin"
				| "cursor"
				| "publication-cursor"
				| "input"
				| "database"
				| "defect"
				| PublicationConflictError["kind"];
	  };

export type DatabaseResponse<Result> =
	| { readonly status: "ok"; readonly result: Result }
	| DatabaseFailure
	| (Approval & { readonly decision: Readonly<Int32Array<SharedArrayBuffer>> });
