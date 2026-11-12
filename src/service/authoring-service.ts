/// <reference lib="esnext.error" />

import { join } from "node:path";

import pMap from "p-map";

import { parseIdentifier } from "../api/identifiers.ts";
import type { BindingReceipt, BindingSnapshot, OperationReceipt, RegistryStatus } from "../api/types.ts";
import { ownBindingCreate } from "../domain/binding-create.ts";
import type { BindingCreateRecord, CreateOrigin } from "../domain/binding-create.ts";
import { ownCopyAttachment } from "../domain/copy-attachment.ts";
import type { CopyAttachmentRecord, PublishedCopyRequest } from "../domain/copy-attachment.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope } from "../domain/publication.ts";
import { ownReferenceAttachment } from "../domain/reference-attachment.ts";
import type { ReferenceAttachmentRecord } from "../domain/reference-attachment.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { nodeAtomicMetadataIo } from "../storage/atomic-file-io.ts";
import { BindingCreates } from "../storage/binding-creates.ts";
import type { BindingCreateOptions } from "../storage/binding-creates.ts";
import { CopyAttachments } from "../storage/copy-attachments.ts";
import type { CopyAttachmentNamespace } from "../storage/copy-attachments.ts";
import { errorCause } from "../storage/errors.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	isCopyAttachment,
	isReferenceAttachment,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "../storage/publication-namespace.ts";
import type { StoredOperation } from "../storage/publication-namespace.ts";
import { ReferenceAttachments } from "../storage/reference-attachments.ts";
import type { ReferenceAttachmentNamespace } from "../storage/reference-attachments.ts";
import { mapDrained } from "../storage/sealed-tree-io.ts";
import type { StoreRoot } from "../storage/store-root.ts";

export type AuthoringRecordingMode = "inspect" | "explicit" | "completion" | "automatic";
export type AuthoringRecord =
	| BindingCreateRecord
	| ReferenceAttachmentRecord
	| (CopyAttachmentRecord & { readonly request: PublishedCopyRequest });

function isAuthoringRecord(record: StoredOperation | undefined): record is AuthoringRecord {
	return (
		record !== undefined &&
		(record.kind === "create" || isReferenceAttachment(record) || (isCopyAttachment(record) && "ref" in record.request))
	);
}

/** Native callers are trusted, but their input and captured admission are checked on every entry. */
export interface AuthoringContext {
	readonly sessionId: string;
	readonly consumerId: string;
	readonly workspaceId: string;
	readonly signal: Readonly<AbortSignal>;
	readonly origin: CreateOrigin;
	readonly validate: (origin: CreateOrigin) => boolean;
	readonly bindings: (scope: LockScope) => Promise<readonly BindingSnapshot[]>;
	readonly admitRecording: (operation: OperationKey) => void;
	readonly record: (
		record: AuthoringRecord,
		mode: AuthoringRecordingMode,
		recordingSignal: Readonly<AbortSignal>,
	) => RegistryStatus;
	readonly eligible: (record: AuthoringRecord) => boolean;
	readonly canRetryRecording: (record: AuthoringRecord) => boolean;
	readonly requestReconciliation: () => void;
}

export class AuthoringAdmissionError extends Error {
	override readonly name = "AuthoringAdmissionError";
	readonly reason: "stale_runtime" | "session_busy";
	constructor(reason: AuthoringAdmissionError["reason"]) {
		super("Authoring admission is unavailable");
		this.reason = reason;
	}
}

function isAuthoringAdmissionError(value: unknown): value is AuthoringAdmissionError {
	try {
		return Error.isError(value) && value instanceof AuthoringAdmissionError;
	} catch {
		return false;
	}
}

function mutationOptions(
	value: unknown,
	admission: Readonly<AbortSignal>,
): { readonly operationId: string; readonly signal: AbortSignal } {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["operationId"], ["operationId", "signal"]]);
		const id = parseIdentifier("operation", fields.get("operationId"));
		const signal = fields.get("signal");
		if (!id.ok || (fields.has("signal") && !(signal instanceof AbortSignal))) {
			throw new InputValidationError("Invalid authoring mutation options");
		}
		return {
			operationId: id.value,
			signal: AbortSignal.any([admission, ...(signal instanceof AbortSignal ? [signal] : [])]),
		};
	});
}

/** Shared CREATE and published attachment recovery, independent of Pi, tools and wire transports. */
export class AuthoringService {
	readonly #root: StoreRoot;
	readonly #options: BindingCreateOptions;
	readonly #namespace: PublicationNamespace;
	readonly #referenceNamespace: ReferenceAttachmentNamespace | undefined;
	readonly #copyNamespace: CopyAttachmentNamespace | undefined;

	constructor(
		root: StoreRoot,
		options: BindingCreateOptions = {},
		referenceNamespace?: ReferenceAttachmentNamespace,
		copyNamespace?: CopyAttachmentNamespace,
	) {
		this.#root = root;
		this.#options = options;
		this.#referenceNamespace = referenceNamespace;
		this.#copyNamespace = copyNamespace;
		this.#namespace = new PublicationNamespace(root, options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS);
	}

	create(context: AuthoringContext, value: unknown, options: unknown): Promise<BindingReceipt> {
		const mutation = mutationOptions(options, context.signal);
		const input = ownBindingCreate(
			{ operationId: mutation.operationId, origin: context.origin, workspaceId: context.workspaceId, request: value },
			this.#root.identity.storageId,
		);
		this.#require(context);
		return this.#root.run(async (scope) => {
			await context.bindings(scope);
			this.#require(context);
			let recordingMode: AuthoringRecordingMode = "explicit";
			const record = await new BindingCreates(
				this.#root,
				{
					validate: context.validate,
					refresh: async (origin, admission) => {
						try {
							await context.bindings(admission);
							return context.validate(origin);
						} catch (error) {
							if (isAuthoringAdmissionError(error)) {
								return false;
							}
							throw error;
						}
					},
					consume: () => {},
				},
				{
					...this.#options,
					// Only the checked canonical commit reaches this synchronous, pre-visibility boundary.
					rename: (temporary, path) => {
						context.admitRecording(input.operation);
						recordingMode = "completion";
						(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
					},
				},
			).createRecord(
				{
					operationId: mutation.operationId,
					origin: input.origin,
					workspaceId: input.workspaceId,
					request: input.request,
				},
				scope,
			);
			// CREATE has established its committed canonical result and drained its native child scope.
			// Recording can be vetoed by cancellation, but the committed receipt must still return.
			return this.#receipt(context, record, recordingMode, mutation.signal);
		}, mutation.signal);
	}

	attach(context: AuthoringContext, value: unknown, options: unknown): Promise<BindingReceipt> {
		const mutation = mutationOptions(options, context.signal);
		const fields = validateInput(() => fixedDataFields(value, [["mode", "ref", "feedback"]]));
		const copy = fields.get("mode") === "copy";
		const input = (copy ? ownCopyAttachment : ownReferenceAttachment)(
			{ operationId: mutation.operationId, origin: context.origin, workspaceId: context.workspaceId, request: value },
			this.#root.identity.storageId,
		);
		this.#require(context);
		return this.#root.run(async (scope) => {
			await context.bindings(scope);
			this.#require(context);
			let recordingMode: AuthoringRecordingMode = "explicit";
			const record = await new (copy ? CopyAttachments : ReferenceAttachments)(
				this.#root,
				{
					validate: context.validate,
					refresh: async (origin, admission) => {
						try {
							await context.bindings(admission);
							return context.validate(origin);
						} catch (error) {
							if (isAuthoringAdmissionError(error)) {
								return false;
							}
							throw error;
						}
					},
					consume: () => {},
				},
				{
					...this.#options,
					rename: (temporary, path) => {
						context.admitRecording(input.operation);
						recordingMode = "completion";
						(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
					},
				},
				copy ? this.#copyNamespace : this.#referenceNamespace,
			).attachRecord(
				{
					operationId: mutation.operationId,
					origin: input.origin,
					workspaceId: input.workspaceId,
					request: input.request,
				},
				scope,
			);
			if (!isAuthoringRecord(record)) {
				throw new InputValidationError("Expected a public attachment record");
			}
			return this.#receipt(context, record, recordingMode, mutation.signal);
		}, mutation.signal);
	}

	bindings(context: AuthoringContext): Promise<readonly BindingSnapshot[]> {
		this.#require(context);
		return this.#root.run(async (scope) => {
			const projected = await context.bindings(scope);
			const records = await this.#records(scope);
			const merge = async (selected: readonly BindingSnapshot[]): Promise<readonly BindingSnapshot[]> => {
				// Refresh compatible new references without discarding this invocation's selected ancestry.
				if (!context.validate(context.origin)) {
					return merge(await context.bindings(scope));
				}
				this.#requireCurrentBranch(context);
				const bindings = new Map(selected.map((binding) => [binding.id, binding]));
				for (const record of records) {
					if (record.state === "committed" && context.eligible(record) && !bindings.has(record.result.binding.id)) {
						bindings.set(record.result.binding.id, record.result.binding);
					}
				}
				return structuredClone([...bindings.values()]);
			};
			return merge(projected);
		}, context.signal);
	}

	operations(context: AuthoringContext): Promise<readonly OperationReceipt[]> {
		this.#require(context);
		return this.#root.run(async (scope) => {
			const records = await this.#records(scope);
			this.#require(context);
			return records
				.filter(
					(record) =>
						record.operation.sessionId === context.sessionId && record.operation.consumerId === context.consumerId,
				)
				.map((record) => this.#inspection(context, record));
		}, context.signal);
	}

	operation(context: AuthoringContext, value: unknown): Promise<OperationReceipt> {
		const key = this.#key(context, value);
		this.#require(context);
		return this.#root.run(async (scope) => {
			const record = await this.#record(key, scope);
			this.#require(context);
			if (!isAuthoringRecord(record)) {
				throw new PublicationOperationMissingError();
			}
			return this.#inspection(context, record);
		}, context.signal);
	}

	reconcile(context: AuthoringContext, value: unknown): Promise<OperationReceipt> {
		const key = this.#key(context, value);
		this.#require(context);
		return this.#root.run(async (scope) => {
			const record = await this.#record(key, scope);
			this.#require(context);
			await context.bindings(scope);
			this.#requireCurrentBranch(context);
			if (!isAuthoringRecord(record)) {
				throw new PublicationOperationMissingError();
			}
			if (!context.eligible(record)) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			if (record.state === "reserved") {
				const original = { ...context, origin: record.origin };
				const receipt =
					record.kind === "create"
						? await this.create(
								{ ...original, workspaceId: record.result.initialArtefact.workspaceId },
								{
									format: record.result.initialArtefact.format,
									title: record.result.initialArtefact.title,
									description: record.result.initialArtefact.description,
									feedback: record.result.binding.feedback.kind,
								},
								{ operationId: record.operation.operationId },
							)
						: await this.attach({ ...original, workspaceId: record.workspaceId }, record.request, {
								operationId: record.operation.operationId,
							});
				return { ...this.#identity(record), status: "committed", kind: record.kind, receipt };
			}
			return {
				...this.#identity(record),
				status: "committed",
				kind: record.kind,
				receipt: this.#receipt(context, record, "explicit"),
			};
		}, context.signal);
	}

	/** Reread canonical records each time; no second receipt, binding or pending-operation store. */
	reconcilePending(context: AuthoringContext): Promise<boolean> {
		this.#require(context);
		return this.#root.run(async (scope) => {
			const records = await this.#records(scope);
			const retries = await pMap(
				records,
				async (record) => {
					if (
						record.state !== "committed" ||
						record.origin.sessionId !== context.sessionId ||
						context.record(record, "inspect", context.signal).status === "recorded"
					) {
						return false;
					}
					// A previous append in this pass advanced the branch; obtain checked canonical facts again.
					await context.bindings(scope);
					this.#require(context);
					const registry = context.record(record, "automatic", context.signal);
					return registry.status === "pending" && context.canRetryRecording(record);
				},
				{ concurrency: 1 },
			);
			return retries.some(Boolean);
		}, context.signal);
	}

	#require(context: AuthoringContext): void {
		if (context.signal.aborted) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
	}

	#requireCurrentBranch(context: AuthoringContext): void {
		this.#require(context);
		if (!context.validate(context.origin)) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
	}

	#key(context: AuthoringContext, value: unknown): OperationKey {
		const id = parseIdentifier("operation", value);
		if (!id.ok) {
			throw new InputValidationError("Invalid authoring operation identifier");
		}
		const scope = parsePublicationScope({ sessionId: context.sessionId, consumerId: context.consumerId });
		return { ...scope, storageId: this.#root.identity.storageId, operationId: id.value };
	}

	#identity(record: AuthoringRecord) {
		return {
			operationId: record.operation.operationId,
			origin: structuredClone(record.origin),
			requestDigest: record.requestDigest,
		};
	}

	#inspection(context: AuthoringContext, record: AuthoringRecord): OperationReceipt {
		return record.state === "reserved"
			? { ...this.#identity(record), status: "pending", kind: record.kind, phase: "recovering" }
			: {
					...this.#identity(record),
					status: "committed",
					kind: record.kind,
					receipt: this.#receipt(context, record, "inspect"),
				};
	}

	#receipt(
		context: AuthoringContext,
		record: AuthoringRecord,
		mode: AuthoringRecordingMode,
		recordingSignal: Readonly<AbortSignal> = context.signal,
	): BindingReceipt {
		const registry = context.record(record, mode, recordingSignal);
		if (mode !== "inspect" && registry.status === "pending") {
			context.requestReconciliation();
		}
		return structuredClone({ operationId: record.operation.operationId, binding: record.result.binding, registry });
	}

	#record(key: OperationKey, scope: LockScope) {
		return this.#locked(scope, () => this.#namespace.read(key));
	}

	#records(scope: LockScope): Promise<readonly AuthoringRecord[]> {
		return this.#locked(scope, async () => {
			const directory = await this.#namespace.directory();
			const names = await directory.names(
				(this.#options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS).entries,
			);
			const records = await mapDrained(names.filter((name) => /^[a-f\d]{64}\.json$/u.test(name)).toSorted(), (name) =>
				this.#namespace.readName(name),
			);
			return records.filter((record) => isAuthoringRecord(record));
		});
	}

	async #locked<Value>(scope: LockScope, use: () => Promise<Value>): Promise<Value> {
		const lock = await this.#root.locks.acquire(
			join(this.#root.paths.locks, "operations.lock"),
			scope.signal ? { signal: scope.signal } : {},
		);
		const [result] = await Promise.allSettled([Promise.try(() => lock.run(use, scope.signal))]);
		const [closed] = await Promise.allSettled([Promise.try(() => lock.close())]);
		if (closed.status === "rejected") {
			throw result.status === "rejected"
				? new AggregateError(
						[errorCause(result.reason), errorCause(closed.reason)],
						"Authoring read and release failed",
						{ cause: errorCause(result.reason) },
					)
				: errorCause(closed.reason);
		}
		if (result.status === "rejected") {
			throw errorCause(result.reason);
		}
		return result.value;
	}
}
