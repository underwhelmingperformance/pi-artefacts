import { join } from "node:path";

import type { BindingSnapshot, Generation, OperationOrigin } from "../api/types.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { PublicationConflictError, PublicationFailedError } from "../domain/publication.ts";
import type { InitialArtefact } from "../domain/publication.ts";
import { parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { errorCause } from "../storage/errors.ts";
import { runIoScope } from "../storage/kernel-lock.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	parsePublicationOperationLimits,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "../storage/publication-namespace.ts";
import type { PublicationOperationLimits, StoredOperation } from "../storage/publication-namespace.ts";
import type { Publications } from "../storage/publications.ts";
import type { StoreRoot } from "../storage/store-root.ts";

export interface CommittedBindingOperation {
	readonly kind: "create" | "attach" | "checkout" | "publish";
	readonly operation: OperationKey;
	readonly origin: OperationOrigin;
	readonly requestDigest: string;
	readonly successorBinding: BindingSnapshot;
	readonly expectedBindingGeneration?: Generation;
	readonly initialArtefact?: InitialArtefact;
}

export class BindingOperationUncommittedError extends Error {
	override readonly name = "BindingOperationUncommittedError";
	readonly status: "pending" | "failed";
	constructor(status: BindingOperationUncommittedError["status"], cause?: Readonly<Error>) {
		super("Binding operation is not committed", cause === undefined ? undefined : { cause });
		this.status = status;
	}
}

/** Commitment evidence only: active-branch membership and feedback authority remain with the caller's reducer. */
export class BindingOperationReads {
	readonly #root: StoreRoot;
	readonly #publications: Readonly<Pick<Publications, "operation">>;
	readonly #namespace: Readonly<Pick<PublicationNamespace, "read">>;

	constructor(
		root: StoreRoot,
		publications: Readonly<Pick<Publications, "operation">>,
		limits: PublicationOperationLimits = DEFAULT_PUBLICATION_OPERATION_LIMITS,
		namespace?: Readonly<Pick<PublicationNamespace, "read">>,
	) {
		const parsedLimits = parsePublicationOperationLimits(limits);
		this.#root = root;
		this.#publications = publications;
		this.#namespace = namespace ?? new PublicationNamespace(root, parsedLimits);
	}

	read(value: unknown, admission: LockScope): Promise<CommittedBindingOperation> {
		const input = validateInput(() => {
			const fields = fixedDataFields(value, [["operation", "kind"]]);
			const operation = parseOperationKey(fields.get("operation"));
			const kind = fields.get("kind");
			if (
				operation.storageId !== this.#root.identity.storageId ||
				(kind !== "create" && kind !== "attach" && kind !== "checkout" && kind !== "publish")
			) {
				throw new InputValidationError("Invalid binding operation scope or kind");
			}
			return { operation, kind };
		});
		return this.#root.track(admission, () =>
			runIoScope(async (scope) => {
				const record = await this.#readRecord(input.operation, scope);
				if (record.kind === "capture-cleanup" || record.kind !== input.kind) {
					throw new PublicationConflictError("operation");
				}
				if (record.kind === "publish") {
					const inspection = await this.#publications.operation(
						{ sessionId: input.operation.sessionId, consumerId: input.operation.consumerId },
						input.operation.operationId,
						scope,
					);
					if (inspection.status !== "committed") {
						throw new BindingOperationUncommittedError(
							inspection.status,
							inspection.status === "failed" ? new PublicationFailedError(inspection.error) : undefined,
						);
					}
					if (inspection.origin.bindingGeneration === undefined) {
						throw new TypeError("Committed publication origin requires a binding generation");
					}
					return structuredClone({
						kind: inspection.kind,
						operation: input.operation,
						origin: inspection.origin,
						requestDigest: inspection.requestDigest,
						successorBinding: inspection.result.successorBinding,
						expectedBindingGeneration: inspection.origin.bindingGeneration,
					});
				}
				if (record.state !== "committed") {
					throw new BindingOperationUncommittedError("pending");
				}
				return structuredClone({
					kind: record.kind,
					operation: record.operation,
					origin: record.origin,
					requestDigest: record.requestDigest,
					successorBinding: record.result.binding,
					...(record.kind === "checkout"
						? { expectedBindingGeneration: record.request.expectedBindingGeneration }
						: {}),
					...("initialArtefact" in record.result ? { initialArtefact: record.result.initialArtefact } : {}),
				});
			}, admission.signal),
		);
	}

	async #readRecord(operation: OperationKey, admission: LockScope): Promise<StoredOperation> {
		const lock = await this.#root.locks.acquire(
			join(this.#root.paths.locks, "operations.lock"),
			admission.signal ? { signal: admission.signal } : {},
		);
		const [result] = await Promise.allSettled([
			Promise.try(() =>
				lock.run(async () => {
					const record = await this.#namespace.read(operation);
					if (!record) {
						throw new PublicationOperationMissingError();
					}
					return record;
				}, admission.signal),
			),
		]);
		const [closed] = await Promise.allSettled([Promise.try(() => lock.close())]);
		if (closed.status === "rejected") {
			if (result.status === "rejected") {
				const primary = errorCause(result.reason);
				throw new AggregateError(
					[primary, errorCause(closed.reason)],
					"Binding operation read and lock release failed",
					{
						cause: primary,
					},
				);
			}
			throw errorCause(closed.reason);
		}
		if (result.status === "rejected") {
			throw errorCause(result.reason);
		}
		return result.value;
	}
}
