import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import pMap from "p-map";

import type { BindingSnapshot, Generation, OperationOrigin } from "../api/types.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { PublicationConflictError, PublicationFailedError } from "../domain/publication.ts";
import type { CommittedPublication, InitialArtefact, StoredPublicationRecord } from "../domain/publication.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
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

type BindingOperationInput = Pick<CommittedBindingOperation, "operation" | "kind">;

interface CommittedPublicationEvidence {
	readonly origin: OperationOrigin;
	readonly requestDigest: string;
	readonly result: CommittedPublication;
}

export interface BindingProjectionSelection {
	readonly bindingId: BindingSnapshot["id"];
	readonly signal: Readonly<AbortSignal>;
}

export class BindingReadCancelledError extends Error {
	override readonly name = "BindingReadCancelledError";
	readonly #signal: Readonly<AbortSignal>;

	private constructor(signal: Readonly<AbortSignal>) {
		super("Binding read was cancelled", { cause: signal.reason });
		this.#signal = signal;
	}

	static check(signal: Readonly<AbortSignal> | undefined): void {
		if (signal?.aborted === true && !Error.isError(signal.reason)) {
			throw new BindingReadCancelledError(signal);
		}
		signal?.throwIfAborted();
	}

	static signalOf(error: unknown): Readonly<AbortSignal> | undefined {
		return typeof error === "object" && error !== null && #signal in error ? error.#signal : undefined;
	}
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
	readonly #namespace: Readonly<Pick<PublicationNamespace, "readBatch">>;

	constructor(
		root: StoreRoot,
		publications: Readonly<Pick<Publications, "operation">>,
		limits: PublicationOperationLimits = DEFAULT_PUBLICATION_OPERATION_LIMITS,
		namespace?: Readonly<Pick<PublicationNamespace, "readBatch">>,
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
		const input = this.#input(value);
		return this.#root.track(admission, async () => {
			const [fact] = await this.#read([input], admission, consumer);
			return fact;
		});
	}

	readBatch(
		values: readonly unknown[],
		admission: LockScope,
		consumer?: BindingProjectionSelection | Pick<LockScope, "signal">,
	): Promise<readonly (CommittedBindingOperation | undefined)[]> {
		const inputs = values.map((value) => this.#input(value));
		return this.#root.track(admission, () => this.#read(inputs, admission, consumer));
	}

	#read(
		inputs: readonly BindingOperationInput[],
		admission: LockScope,
		consumer: BindingProjectionSelection | Pick<LockScope, "signal"> | undefined,
	): Promise<readonly (CommittedBindingOperation | undefined)[]> {
		const operations = inputs.map((input) => input.operation);
		const selection = consumer !== undefined && "bindingId" in consumer ? consumer : undefined;
		return runIoScope(async (scope) => {
			const facts = (records: readonly StoredOperation[]) =>
				pMap(
					inputs,
					(input, index) => {
						BindingReadCancelledError.check(scope.signal);
						BindingReadCancelledError.check(consumer?.signal);
						const record = records[index];
						if (!record) {
							throw new PublicationOperationMissingError();
						}
						return this.#fact(
							record,
							input.kind,
							(publication) =>
								selection === undefined
									? this.#publication(input.operation, scope, consumer)
									: this.#selectedPublication(publication, scope, selection.signal),
							selection?.bindingId,
						);
					},
					{ concurrency: 1 },
				);
			if (selection !== undefined) {
				return this.#withRecords(operations, scope, selection.signal, facts);
			}
			const records = await this.#withRecords(operations, scope, consumer?.signal, (stored) => stored);
			return facts(records);
		}, admission.signal);
	}

	#input(value: unknown): BindingOperationInput {
		return validateInput((): BindingOperationInput => {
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
		scope: LockScope,
		signal: Readonly<AbortSignal>,
	): Promise<CommittedPublicationEvidence> {
		if (record.state === "failed" || record.state === "draft-failed") {
			throw new BindingOperationUncommittedError("failed", new PublicationFailedError(record.failure));
		}
		if (record.state !== "committed") {
			throw new BindingOperationUncommittedError("pending");
		}
		const { operation, origin, requestDigest, result } = record;
		BindingReadCancelledError.check(signal);
		const evidence = await this.#root.publications(scope).publishedReference(result.version.ref);
		BindingReadCancelledError.check(signal);
		if (
			!evidence ||
			!isDeepStrictEqual(evidence.version, result.version) ||
			!isDeepStrictEqual(evidence.publication, { operation, requestDigest, ref: result.version.ref })
		) {
			throw new StorageRecordError(
				"binding operation",
				new InputValidationError("The committed operation disagrees with its published version"),
			);
		}
		return { origin, requestDigest, result };
	}

	async #withRecords<Output>(
		operations: readonly OperationKey[],
		admission: LockScope,
		signal: Readonly<AbortSignal> | undefined,
		use: (records: readonly StoredOperation[]) => Output | Promise<Output>,
	): Promise<Output> {
		const lock = await this.#root.locks.acquire(
			join(this.#root.paths.locks, "operations.lock"),
			admission.signal ? { signal: admission.signal } : {},
		);
		const [result] = await Promise.allSettled([
			Promise.try(() =>
				lock.run(async (child) => {
					BindingReadCancelledError.check(signal);
					const records = await this.#namespace.readBatch(operations, child);
					BindingReadCancelledError.check(signal);
					return use(records);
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
