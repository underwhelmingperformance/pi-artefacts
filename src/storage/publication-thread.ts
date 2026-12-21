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
import type { BindingCheckoutGate } from "./binding-checkouts.ts";
import type { BindingCreateGate } from "./binding-creates.ts";
import type { CommittedPredecessor } from "./publication-namespace.ts";
import type { PublicationGate } from "./publications.ts";
import type { ReferenceProtectionError } from "./reference-protection.ts";
import type { SqlitePublications } from "./sqlite-publications.ts";

export class MutationDeniedError extends Error {
	override readonly name = "MutationDeniedError";
	constructor() {
		super("The store declined the mutation");
	}
}

type DatabaseMethod = keyof SqlitePublications;
type BindingApproval = Pick<PublicationGate | BindingCheckoutGate, "eligible" | "validate">;

type Operation<Args extends readonly unknown[]> = Args extends [infer Input, BindingApproval]
	? { args: readonly [Input]; approval: "binding" }
	: Args extends [infer Input, Pick<BindingCreateGate, "validate">]
		? { args: readonly [Input]; approval: "create" }
		: Args extends [infer Input, () => void]
			? { args: readonly [Input]; approval: "mutation" }
			: { args: Readonly<Args>; approval: "none" };

type Operations = {
	[Method in DatabaseMethod]: Operation<Parameters<SqlitePublications[Method]>>;
};

export type ApprovalKind<Method extends DatabaseMethod> = Operations[Method]["approval"];
export type Result<Method extends DatabaseMethod> = ReturnType<SqlitePublications[Method]>;

export type Queries = {
	[Method in DatabaseMethod]: {
		readonly method: Method;
		readonly args: Operations[Method]["args"];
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
				| "draft-already-published"
				| "cursor"
				| "publication-cursor"
				| "input"
				| "database"
				| "defect"
				| PublicationConflictError["kind"];
	  };

export type DatabaseResponse<Value> =
	| { readonly status: "ok"; readonly result: Value }
	| DatabaseFailure
	| (Approval & { readonly decision: Readonly<Int32Array<SharedArrayBuffer>> });
