import type { MessagePort } from "node:worker_threads";

import type { BindingSnapshot, OperationOrigin } from "../api/types.ts";
import type { CreateOrigin } from "../domain/binding-create.ts";
import type { InputLimit } from "../domain/input-errors.ts";
import type { FileInputLimits } from "../domain/owned-files.ts";
import type { PublicationConflictError } from "../domain/publication.ts";
import type { StorageIdentity } from "../domain/storage-model.ts";
import type { CommittedPredecessor } from "./publication-namespace.ts";
import type { SqlitePublications } from "./sqlite-publications.ts";

export type Queries = {
	[Method in keyof SqlitePublications]: {
		readonly method: Method;
		readonly args: Method extends "commit" | "commitCheckout" | "commitCreate" | "commitReference" | "commitCopy"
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
	| { readonly status: "create"; readonly origin: CreateOrigin }
	| { readonly status: "predecessor"; readonly candidate: CommittedPredecessor }
	| { readonly status: "authorise"; readonly binding: BindingSnapshot; readonly origin: OperationOrigin };

export type DatabaseFailure =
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
				| "checkout-operation"
				| "checkout-binding"
				| "create-operation"
				| "create-origin"
				| "reference-operation"
				| "reference-origin"
				| "copy-operation"
				| "copy-origin"
				| "record"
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
