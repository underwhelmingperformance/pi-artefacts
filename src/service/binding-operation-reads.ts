import { join } from "node:path";

import type { BindingSnapshot, Generation, OperationOrigin } from "../api/types.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { PublicationConflictError, PublicationFailedError } from "../domain/publication.ts";
import type { CommittedPublication, InitialArtefact, StoredPublicationRecord } from "../domain/publication.ts";
import { parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { errorCause } from "../storage/errors.ts";
import { runIoScope } from "../storage/kernel-lock.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import type { ManagedDirectoryIo } from "../storage/managed-descendants.ts";
import { PublicationCommitReads } from "../storage/publication-commit.ts";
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

interface CommittedPublicationEvidence {
	readonly origin: OperationOrigin;
	readonly requestDigest: string;
	readonly result: CommittedPublication;
}

export interface BindingProjectionSelection {
	readonly bindingId: BindingSnapshot["id"];
	readonly signal: Readonly<AbortSignal>;
	readonly manifestDirectoryIo?: ManagedDirectoryIo;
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

	read(
		value: unknown,
		admission: LockScope,
		selection: BindingProjectionSelection,
	): Promise<CommittedBindingOperation | undefined>;
	read(value: unknown, admission: LockScope, consumer?: Pick<LockScope, "signal">): Promise<CommittedBindingOperation>;
	read(
		value: unknown,
		admission: LockScope,
		consumer?: BindingProjectionSelection | Pick<LockScope, "signal">,
	): Promise<CommittedBindingOperation | undefined> {
		const input = validateInput((): { operation: OperationKey; kind: CommittedBindingOperation["kind"] } => {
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
		const selection = consumer !== undefined && "bindingId" in consumer ? consumer : undefined;
		return this.#root.track(admission, () =>
			runIoScope(async (scope): Promise<CommittedBindingOperation | undefined> => {
				if (selection !== undefined) {
					// A different binding can replace this manifest. Prove the selected record in the same fence hold,
					// without entering the general operation inspector and its per-operation lock.
					return this.#withRecord(input.operation, scope, selection.signal, (record) =>
						this.#fact(
							record,
							input.kind,
							(publication) => this.#selectedPublication(publication, selection),
							selection.bindingId,
						),
					);
				}
				const record = await this.#withRecord(input.operation, scope, consumer?.signal, (stored) => stored);
				return this.#fact(record, input.kind, () => this.#publication(input.operation, scope, consumer));
			}, admission.signal),
		);
	}

	async #fact(
		record: StoredOperation,
		kind: CommittedBindingOperation["kind"],
		provePublication: (record: StoredPublicationRecord) => Promise<CommittedPublicationEvidence>,
		bindingId?: BindingSnapshot["id"],
	): Promise<CommittedBindingOperation | undefined> {
		if (record.kind === "capture-cleanup" || record.kind !== kind) {
			throw new PublicationConflictError("operation");
		}
		const binding = record.kind === "publish" ? record.binding : record.result.binding;
		if (bindingId !== undefined && binding.id !== bindingId) {
			return undefined;
		}
		if (record.kind === "publish") {
			const { origin, requestDigest, result } = await provePublication(record);
			if (origin.bindingGeneration === undefined) {
				throw new TypeError("Committed publication origin requires a binding generation");
			}
			return structuredClone({
				kind: record.kind,
				operation: record.operation,
				origin,
				requestDigest,
				successorBinding: result.successorBinding,
				expectedBindingGeneration: origin.bindingGeneration,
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
			...(record.kind === "checkout" ? { expectedBindingGeneration: record.request.expectedBindingGeneration } : {}),
			...("initialArtefact" in record.result ? { initialArtefact: record.result.initialArtefact } : {}),
		});
	}

	async #publication(
		operation: OperationKey,
		scope: LockScope,
		consumer?: Pick<LockScope, "signal">,
	): Promise<CommittedPublicationEvidence> {
		const { sessionId, consumerId, operationId } = operation;
		const inspection = await this.#publications.operation({ sessionId, consumerId }, operationId, scope, consumer);
		if (inspection.status !== "committed") {
			throw new BindingOperationUncommittedError(
				inspection.status,
				inspection.status === "failed" ? new PublicationFailedError(inspection.error) : undefined,
			);
		}
		return inspection;
	}

	async #selectedPublication(
		record: StoredPublicationRecord,
		selection: BindingProjectionSelection,
	): Promise<CommittedPublicationEvidence> {
		const reads = new PublicationCommitReads(
			this.#root,
			async (operation) => {
				const captured = await this.#requireRecord(operation, selection.signal);
				if (captured.kind !== "publish") {
					throw new PublicationConflictError("operation");
				}
				return captured;
			},
			selection.manifestDirectoryIo,
		);
		const result = await reads.read(record, selection);
		if (result === undefined) {
			if (record.state === "failed" || record.state === "draft-failed") {
				throw new BindingOperationUncommittedError("failed", new PublicationFailedError(record.failure));
			}
			throw new BindingOperationUncommittedError("pending");
		}
		return { origin: record.origin, requestDigest: record.requestDigest, result };
	}

	async #requireRecord(operation: OperationKey, signal?: Readonly<AbortSignal>): Promise<StoredOperation> {
		const record = await this.#namespace.read(operation, signal);
		if (!record) {
			throw new PublicationOperationMissingError();
		}
		return record;
	}

	async #withRecord<Output>(
		operation: OperationKey,
		admission: LockScope,
		signal: Readonly<AbortSignal> | undefined,
		use: (record: StoredOperation) => Output | Promise<Output>,
	): Promise<Output> {
		const lock = await this.#root.locks.acquire(
			join(this.#root.paths.locks, "operations.lock"),
			admission.signal ? { signal: admission.signal } : {},
		);
		const [result] = await Promise.allSettled([
			Promise.try(() => lock.run(async () => use(await this.#requireRecord(operation, signal)), admission.signal)),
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
