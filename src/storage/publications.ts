import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";

import type { BindingSnapshot, OperationOrigin, Page, RegistryStatus } from "../api/types.ts";
import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import { DraftConflictError, draftIdentifier, DraftSourceChangedError } from "../domain/draft.ts";
import { InputLimitError, InputValidationError } from "../domain/input-errors.ts";
import { OwnedFiles } from "../domain/owned-files.ts";
import {
	committedOperation,
	ownDraftPublication,
	decodePublicationRegistry,
	ownPublication,
	parsePublicationScope,
	publicationFollowsHead,
	publicationRecordContinues,
	publicationRecordId,
	requirePendingFilePublicationRequest,
	PublicationConflictError,
	PublicationFailedError,
	uncommittedOperation,
} from "../domain/publication.ts";
import type {
	CommittedPublication,
	DraftPublicationInput,
	StoredPublicationRecord,
	PublicationInput,
	PublicationOperation,
	PublicationRecord,
} from "../domain/publication.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { decodeBindingSnapshot, parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { Drafts } from "./drafts.ts";
import type { DraftsOptions } from "./drafts.ts";
import { errorCause, LockCancelledError, PublicationFailurePersistenceError, StorageIoError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { LibraryBundles } from "./library-bundles.ts";
import { ManagedEntryLimitError } from "./managed-descendants.ts";
import { acquireManagedLock } from "./managed-lock.ts";
import type { AcquiredManagedLock } from "./managed-lock.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	parsePublicationOperationLimits,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "./publication-namespace.ts";
import type { CommittedPredecessor, PublicationOperationLimits } from "./publication-namespace.ts";
import { RetainedReferences } from "./retained-references.ts";
import { CaptureEvidenceError, SealedCaptures, sealedCaptureInfo } from "./sealed-captures.ts";
import type { SealedCapture } from "./sealed-captures.ts";
import { withClosedHandle } from "./sealed-tree-io.ts";
import { TreeVerificationError } from "./sealed-tree.ts";
import type { TreeReadIo } from "./sealed-tree.ts";
import type { ProposedPublication } from "./sqlite-publications.ts";
import type { StoreRoot } from "./store-root.ts";
import { VersionEnvelopes } from "./version-envelopes.ts";

export interface PublicationGate {
	readonly revision?: number;
	readonly beforeCommit?: () => void;
	readonly committed?: (record: PublicationRecord & { readonly state: "committed" }) => void;
	/** Original branch eligibility, independent of the predecessor's current generation. */
	readonly eligible: (candidate: CommittedPredecessor) => boolean;
	/** Returns authoritative binding state only while runtime, ancestry and generation match; otherwise undefined. */
	readonly validate: (origin: OperationOrigin) => BindingSnapshot | undefined;
	/** Installs the validated pending successor idempotently. Must not throw or append to Pi. */
	readonly consume: (origin: OperationOrigin, result: CommittedPublication) => void;
	/** Optional real protocol attempt. Recheck ancestry/session and the complete expected successor, including routing,
	 * immediately before synchronous recording.
	 * Repeated attempts use the same logical record ID. Recorded does not assert a session-file flush.
	 */
	readonly record?: (origin: OperationOrigin, recordId: string, result: CommittedPublication) => RegistryStatus;
}

export interface PublicationOptions {
	readonly now?: () => Date;
	readonly operationLimits?: PublicationOperationLimits;
	readonly recordIo?: AtomicFileIo;
	readonly captureReadIo?: TreeReadIo;
	readonly drafts?: DraftsOptions;
}
class PublicationRecoveryError extends AggregateError {
	override readonly name = "PublicationRecoveryError";
	constructor(primaryFailure: unknown, recoveryFailure: unknown) {
		const primary = errorCause(primaryFailure);
		super([primary, errorCause(recoveryFailure)], "Publication failed and commit recovery was unavailable", {
			cause: primary,
		});
	}
}

function isPublicationError<Failure extends Error>(
	value: unknown,
	errorType: new (...arguments_: readonly never[]) => Failure,
): value is Failure {
	if (!Error.isError(value)) {
		return false;
	}
	try {
		return value instanceof errorType;
	} catch {
		// Native Errors can retain their identity while their prototype chain becomes uninspectable.
		return false;
	}
}

function primaryAttemptFailure(failure: unknown): unknown {
	const visited = new Set<unknown>();
	let current = failure;
	while (!visited.has(current)) {
		visited.add(current);
		// Uncertain recovery is not evidence that its original attempt failed before commit.
		if (
			!isPublicationError(current, AggregateError) ||
			isPublicationError(current, PublicationRecoveryError) ||
			isPublicationError(current, PublicationFailurePersistenceError)
		) {
			return current;
		}
		try {
			const errors: unknown = current.errors;
			const primary: unknown = current.cause ?? (Array.isArray(errors) ? errors[0] : undefined);
			if (primary === undefined || visited.has(primary)) {
				return current;
			}
			current = primary;
		} catch {
			return current;
		}
	}
	return current;
}

function draftSourceChanged(failure: unknown, draftPath: string): boolean {
	const primary = primaryAttemptFailure(failure);
	try {
		if (!isPublicationError(primary, DraftSourceChangedError)) {
			return false;
		}
		const path: unknown = primary.path;
		return typeof path === "string" && (path === draftPath || path.startsWith(`${draftPath}/`));
	} catch {
		return false;
	}
}

function captureSourceChanged(failure: unknown, capturePath: string): boolean {
	const visited = new Set<unknown>();
	function inspectSource(value: unknown): boolean {
		const primary = primaryAttemptFailure(value);
		if (visited.has(primary)) {
			return false;
		}
		visited.add(primary);
		try {
			if (!isPublicationError(primary, Error) || !("path" in primary)) {
				return false;
			}
			const { path } = primary;
			if (typeof path !== "string" || (path !== capturePath && !path.startsWith(`${capturePath}/`))) {
				return false;
			}
			if (isPublicationError(primary, CaptureEvidenceError)) {
				if (primary.kind === "exists") {
					return false;
				}
				const cause: unknown = primary.cause;
				return cause === undefined || inspectStructure(cause);
			}
			return (
				isPublicationError(primary, TreeVerificationError) ||
				isPublicationError(primary, UnsafeStoreEntryError) ||
				isPublicationError(primary, ManagedEntryLimitError) ||
				hasFileErrorCode(primary, "ENOENT") ||
				(isPublicationError(primary, StorageIoError) && hasFileErrorCode(primary.cause, "ENOENT"))
			);
		} catch {
			return false;
		}
	}
	function inspectStructure(value: unknown): boolean {
		if (visited.has(value)) {
			return false;
		}
		try {
			if (isPublicationError(value, InputLimitError) || isPublicationError(value, LockCancelledError)) {
				return false;
			}
			if (isPublicationError(value, Error) && "code" in value && value.code !== "ENOENT") {
				return false;
			}
			if (
				isPublicationError(value, InputValidationError) ||
				isPublicationError(value, StorageRecordError) ||
				isPublicationError(value, SyntaxError) ||
				isPublicationError(value, TypeError)
			) {
				visited.add(value);
				const cause: unknown = value.cause;
				return cause === undefined || inspectStructure(cause);
			}
			return inspectSource(value);
		} catch {
			return false;
		}
	}
	return inspectSource(failure);
}

function mediaType(path: string): string {
	const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
	const types: Readonly<Record<string, string>> = {
		html: "text/html",
		htm: "text/html",
		md: "text/markdown",
		css: "text/css",
		js: "text/javascript",
		mjs: "text/javascript",
		json: "application/json",
		txt: "text/plain",
		svg: "image/svg+xml",
		png: "image/png",
		jpg: "image/jpeg",
		jpeg: "image/jpeg",
		gif: "image/gif",
		webp: "image/webp",
		woff: "font/woff",
		woff2: "font/woff2",
		pdf: "application/pdf",
	};
	return types[extension] ?? "application/octet-stream";
}

type Submission = PublicationInput | DraftPublicationInput;
type Committed = PublicationRecord & { readonly state: "committed" };

function inventoryOf(capture: ReturnType<typeof parseCaptureInventory>) {
	return {
		sha256: capture.digest,
		files: capture.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256, mediaType: mediaType(path) })),
	};
}

export class Publications {
	readonly #root: StoreRoot;
	readonly #gate: PublicationGate;
	readonly #options: PublicationOptions;
	readonly #namespace: PublicationNamespace;
	constructor(root: StoreRoot, gate: PublicationGate, options: PublicationOptions = {}) {
		this.#root = root;
		this.#gate = gate;
		this.#options = options;
		this.#namespace = new PublicationNamespace(
			root,
			parsePublicationOperationLimits(options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS),
			options.recordIo,
		);
	}
	publish(value: unknown, admission: LockScope): Promise<CommittedPublication> {
		return this.#submit(ownPublication(value, this.#root.identity.storageId, this.#root.modelLimits), admission);
	}
	publishDraft(value: unknown, admission: LockScope): Promise<CommittedPublication> {
		return this.#submit(ownDraftPublication(value, this.#root.identity.storageId, this.#root.modelLimits), admission);
	}
	#submit(input: Submission, admission: LockScope): Promise<CommittedPublication> {
		return this.#root.track(admission, async (scope) => {
			const result = await this.#attempt(input.operation, scope, input);
			if (result.status === "committed") {
				return result.result;
			}
			if (result.status === "failed") {
				throw new PublicationFailedError(result.error);
			}
			throw new PublicationConflictError("operation");
		});
	}
	operation(
		scopeValue: unknown,
		id: unknown,
		admission: LockScope,
		consumer?: Pick<LockScope, "signal">,
	): Promise<PublicationOperation> {
		const key = this.#operationKey(scopeValue, id);
		let receipt: PublicationOperation | undefined = undefined;
		return this.#root.track(
			admission,
			async (scope) => {
				consumer?.signal?.throwIfAborted();
				const record = await this.#read(key, scope);
				consumer?.signal?.throwIfAborted();
				if (!record) {
					throw new PublicationOperationMissingError();
				}
				if (record.state === "committed") {
					receipt = committedOperation(record, record.result);
					return receipt;
				}
				return uncommittedOperation(record);
			},
			(failure) => {
				consumer?.signal?.throwIfAborted();
				if (receipt) {
					return receipt;
				}
				throw errorCause(failure);
			},
		);
	}
	operations(scopeValue: unknown, filter: unknown, admission: LockScope): Promise<Page<PublicationOperation>> {
		return this.#root.publications(admission).operations(scopeValue, filter);
	}
	reconcile(scopeValue: unknown, id: unknown, admission: LockScope): Promise<PublicationOperation> {
		return this.#attempt(this.#operationKey(scopeValue, id), admission);
	}
	async #read(key: OperationKey, scope: LockScope): Promise<StoredPublicationRecord | undefined> {
		const value = await this.#root.publications(scope).read(key);
		if (value && value.kind !== "publish") {
			throw new PublicationConflictError("operation");
		}
		return value;
	}
	#locked<Value>(
		lock: AcquiredManagedLock,
		scope: LockScope,
		use: (child: LockScope) => Promise<Value>,
	): Promise<Value> {
		return withClosedHandle(lock.native, async () => {
			const result = await lock.native.run(use, scope.signal);
			await lock.verify();
			return result;
		});
	}
	async #fenced<Value>(scope: LockScope, use: (child: LockScope) => Promise<Value>): Promise<Value> {
		const path = join(this.#root.paths.locks, "operations.lock");
		const lock = await acquireManagedLock(this.#root, path, scope.signal ? { signal: scope.signal } : {});
		return this.#locked(lock, scope, use);
	}

	async #writerLock(
		path: string,
		scope: LockScope,
		key: OperationKey,
		input?: Submission,
		original?: StoredPublicationRecord,
	): Promise<AcquiredManagedLock | Committed> {
		try {
			return await acquireManagedLock(this.#root, path, scope.signal ? { signal: scope.signal } : {});
		} catch (error) {
			const concurrent = await this.#selected(key, scope, input, errorCause(error));
			if (concurrent?.state === "committed" && (!original || publicationRecordContinues(original, concurrent))) {
				return { ...concurrent, state: "committed" };
			}
			throw errorCause(error);
		}
	}

	async #admit(
		input: Submission,
		scope: LockScope,
	): Promise<{ readonly record: StoredPublicationRecord; readonly owner?: AcquiredManagedLock }> {
		this.#submissionBinding(input);
		const key = input.operation;
		const namespace = await this.#writerLock(join(this.#root.paths.locks, "operations.lock"), scope, key, input);
		if ("state" in namespace) {
			return { record: namespace };
		}
		const handoff: { lock?: AcquiredManagedLock } = {};
		try {
			return await this.#locked(namespace, scope, async (child) => {
				const existing = await this.#selected(key, child, input);
				if (existing) {
					return { record: existing };
				}
				const proposal = await this.#proposal(input, child);
				if (proposal.state === "draft-reserved") {
					// Only the fresh reserver may collect the draft. An existing owner may need the namespace lock.
					handoff.lock = await acquireManagedLock(
						this.#root,
						this.#root.operationPaths(key).lock,
						child.signal ? { signal: child.signal } : {},
					);
					this.#requireBinding(input.origin, proposal.binding);
				}
				const record = await this.#root.publications(child).reserve(proposal);
				if ((record.state === "failed" || record.state === "draft-failed") && record.failure.code === "conflict") {
					throw new PublicationConflictError("head");
				}
				return handoff.lock ? { record, owner: handoff.lock } : { record };
			});
		} catch (error) {
			if (handoff.lock) {
				return withClosedHandle(handoff.lock.native, () => Promise.reject(errorCause(error)));
			}
			throw error;
		}
	}
	#attempt(key: OperationKey, admission: LockScope, input?: Submission): Promise<PublicationOperation> {
		let receipt: PublicationOperation | undefined = undefined;
		let handled: { failure: unknown; result: PublicationOperation } | undefined = undefined;
		const remember = (record: Committed) => {
			receipt = committedOperation(record, record.result);
			this.#gate.committed?.(structuredClone(record));
			this.#consumeIfEligible(record);
			return receipt;
		};
		const afterDrain = (failure: Readonly<Error>) => {
			if (receipt) {
				return receipt;
			}
			if (handled?.failure === failure) {
				return handled.result;
			}
			throw errorCause(failure);
		};
		const attempt = async (scope: LockScope) => {
			const first = await this.#selected(key, scope, input);
			const admitted = !first && input ? await this.#admit(input, scope) : { record: first, owner: undefined };
			const initial = admitted.record;
			if (!initial) {
				throw new PublicationOperationMissingError();
			}
			if (initial.state === "committed" && (input || !this.#gate.record || initial.registry?.status === "recorded")) {
				return remember({ ...initial, state: "committed" });
			}
			const owner =
				admitted.owner ?? (await this.#writerLock(this.#root.operationPaths(key).lock, scope, key, input, initial));
			if ("state" in owner) {
				return remember(owner);
			}
			return this.#locked(owner, scope, async (child) => {
				const reservation = admitted.owner ? initial : await this.#selected(key, child, input);
				if (!reservation || !publicationRecordContinues(initial, reservation)) {
					throw new PublicationConflictError("operation");
				}
				if (reservation.state === "failed" || reservation.state === "draft-failed") {
					return uncommittedOperation(reservation);
				}
				const resume = async (): Promise<StoredPublicationRecord> => {
					if (reservation.state === "committed") {
						remember({ ...reservation, state: "committed" });
						return reservation;
					}
					const [attempted] = await Promise.allSettled([
						this.#resume(reservation, child, input, admitted.owner !== undefined, remember),
					]);
					if (attempted.status === "fulfilled") {
						const resumed = attempted.value;
						if (resumed && "unavailable" in resumed) {
							return this.#recover(reservation, child, resumed.unavailable);
						}
						return resumed ?? reservation;
					}
					const error: unknown = attempted.reason;
					if (receipt) {
						throw errorCause(error);
					}
					const recovered = await this.#recover(reservation, child, error);
					if (recovered.state === "committed") {
						remember({ ...recovered, state: "committed" });
						return recovered;
					}
					if (
						!input &&
						!isPublicationError(error, AggregateError) &&
						(recovered.state === "failed" ||
							recovered.state === "draft-failed" ||
							(isPublicationError(error, PublicationConflictError) && error.kind === "generation"))
					) {
						handled = { failure: error, result: uncommittedOperation(recovered) };
						return recovered;
					}
					throw errorCause(error);
				};
				const record = await resume();
				if (record.state !== "committed") {
					return uncommittedOperation(record);
				}
				const committed = { ...record, state: "committed" } as const;
				const recordRegistry = this.#gate.record?.bind(this.#gate);
				if (input || !recordRegistry || committed.registry?.status === "recorded") {
					return committedOperation(committed, committed.result);
				}
				return this.#fenced(child, async (commitScope) => {
					commitScope.signal?.throwIfAborted();
					const registry = decodePublicationRegistry(
						recordRegistry(
							structuredClone(committed.origin),
							publicationRecordId(key),
							structuredClone(committed.result),
						),
						key,
					);
					receipt = committedOperation({ ...committed, registry }, committed.result);
					commitScope.signal?.throwIfAborted();
					const updated = await this.#root.publications(commitScope).recordRegistry(committed, registry);
					receipt = committedOperation(updated, updated.result);
					return receipt;
				});
			});
		};
		return this.#root.track(admission, attempt, afterDrain);
	}

	async #selected(
		key: OperationKey,
		scope: LockScope,
		input?: Submission,
		primary?: Readonly<Error>,
	): Promise<StoredPublicationRecord | undefined> {
		const existing = await this.#root
			.publications(scope)
			.read(key)
			.catch((error: unknown) => {
				if (primary) {
					throw new PublicationRecoveryError(primary, error);
				}
				throw error;
			});
		if (!existing && !input) {
			throw new PublicationOperationMissingError();
		}
		if (
			existing &&
			(existing.kind !== "publish" ||
				(input &&
					(existing.requestDigest !== input.requestDigest ||
						"files" in input !== (existing.draftSource === undefined))))
		) {
			throw new PublicationConflictError("operation", primary ? { cause: primary } : undefined);
		}
		return existing;
	}

	#submissionBinding(input: Submission): BindingSnapshot {
		const binding = this.#requireBinding(input.origin);
		if (
			binding.id !== input.request.bindingId ||
			binding.generation !== input.request.expectedBindingGeneration ||
			(!("files" in input) && binding.draft?.id !== input.request.source.draftId)
		) {
			throw new PublicationConflictError("generation");
		}
		return binding;
	}

	async #proposal(input: Submission, scope: LockScope): Promise<ProposedPublication> {
		const binding = this.#submissionBinding(input);
		const { operation, origin, requestDigest, request } = input;
		await this.#namespace.admit(operation, scope, () => new PublicationConflictError("operation"));
		const database = this.#root.publications(scope);
		const head = await database.head(binding.artefactId);
		const published = head ? await database.publishedReference(head.ref) : undefined;
		const metadata = published?.initialArtefact ?? input.initialArtefact;
		if (!metadata) {
			throw new InputValidationError("First publication requires initial artefact metadata");
		}
		const base = {
			operation,
			origin,
			requestDigest,
			binding,
			...(request.base_version === undefined ? {} : { base_version: request.base_version }),
			...(head && ("files" in input || !input.initialArtefact)
				? {}
				: { initialArtefact: input.initialArtefact ?? metadata }),
			generation: draftIdentifier("generation", `generation_${randomUUID()}`),
		};
		const version = {
			title: request.title ?? head?.title ?? metadata.title,
			versionDescription: request.versionDescription,
			createdAt: (this.#options.now?.() ?? new Date()).toISOString(),
			libraryBundleId: input.bundleDigest,
		};
		if ("files" in input) {
			const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(input.files), this.#root.fileLimits);
			if (!inventory.files.some((file) => file.path === "index.html")) {
				throw new InputValidationError("Missing format entry file");
			}
			return {
				...base,
				state: "reserved",
				version: { ...version, ...inventoryOf(inventory) },
				...(request.appData === undefined ? {} : { requestedAppData: request.appData }),
			};
		}
		const id = input.request.source.draftId;
		const inspected = await new Drafts(this.#root, this.#options.drafts).inspect({ id }, scope);
		const owner = inspected.birthOwner;
		if (
			JSON.stringify(inspected.draft) !== JSON.stringify(binding.draft) ||
			owner.artefactId !== binding.artefactId ||
			owner.bindingId !== binding.id ||
			owner.sessionId !== origin.sessionId ||
			metadata.format !== inspected.format ||
			(!head && (metadata.workspaceId !== owner.workspaceId || metadata.sessionId !== owner.sessionId))
		) {
			throw new DraftConflictError(id);
		}
		this.#requireBinding(origin, binding);
		return {
			...base,
			state: "draft-reserved",
			draftSource: { request: input.request, birthOwner: owner },
			version,
		};
	}
	async #resume(
		reservation: StoredPublicationRecord,
		scope: LockScope,
		input: Submission | undefined,
		fresh: boolean,
		remember: (record: Committed) => PublicationOperation,
	): Promise<Committed | { readonly unavailable: Error } | undefined> {
		const { operation, binding, origin } = reservation;
		this.#requireBinding(origin, binding);
		const database = this.#root.publications(scope);
		const head = await database.head(binding.artefactId);
		if (!publicationFollowsHead(reservation, head?.ref.version)) {
			const conflict = new PublicationConflictError("head");
			try {
				await this.#fenced(scope, (child) => this.#root.publications(child).fail(reservation, "conflict"));
			} catch (error) {
				throw new PublicationFailurePersistenceError(conflict, error);
			}
			throw conflict;
		}
		const requested = reservation.draftSource?.request.appData ?? reservation.requestedAppData;
		if (reservation.result.version.appData !== (requested ?? head?.appData)) {
			throw new StorageRecordError(
				"pending publication",
				new InputValidationError("Application data access disagrees with the request or its base version"),
			);
		}
		if (!input && reservation.state === "reserved") {
			return undefined;
		}
		const evidence = await this.#capture(reservation, scope, input, fresh);
		if ("unavailable" in evidence) {
			return evidence;
		}
		const { record, capture } = evidence;
		await this.#retainPending(record, scope);
		const bundles = new LibraryBundles(this.#root);
		if (input) {
			await bundles.ensure(input.bundleFiles, scope);
		} else {
			const id = record.result.version.libraryBundleId;
			if (!(await this.#root.managedDirectory("libraries").contains(id))) {
				return undefined;
			}
			await bundles.open(id, scope);
		}
		const claim = { schemaVersion: 1 as const, operation, ref: record.result.version.ref };
		const envelopes = new VersionEnvelopes(this.#root, this.#root.fileLimits);
		const installed = await envelopes.inspect(capture, claim, scope);
		if (installed.status !== "installed") {
			const prepared = await envelopes.prepare(capture, scope);
			await envelopes.install(prepared, claim, scope);
		}
		const gate = this.#gate;
		return this.#fenced(scope, async (child) => {
			const committed = await this.#root.publications(child).commit(record, {
				get revision() {
					return gate.revision ?? 0;
				},
				signal: child.signal,
				eligible: (candidate) => gate.eligible(candidate),
				validate: (current) => {
					const result = this.#requireBinding(current, binding);
					gate.beforeCommit?.();
					return result;
				},
			});
			remember(committed);
			return committed;
		});
	}
	async #capture(
		reservation: StoredPublicationRecord,
		scope: LockScope,
		input: Submission | undefined,
		fresh: boolean,
	) {
		const { operation } = reservation;
		const captures = new SealedCaptures(this.#root, this.#root.fileLimits, undefined, this.#options.captureReadIo);
		const read = async () => {
			const inspected = await captures.inspect(operation, scope);
			if (inspected.ok) {
				return inspected.capture;
			}
			if (input || captureSourceChanged(inspected.error, this.#root.operationPaths(operation).capture)) {
				throw inspected.error;
			}
			return { unavailable: inspected.error };
		};
		if (reservation.state === "draft-reserved") {
			const { request, birthOwner } = reservation.draftSource;
			const capture = fresh
				? await captures.create(
						operation,
						await new Drafts(this.#root, this.#options.drafts).collect(
							{ id: request.source.draftId, owner: birthOwner },
							scope,
						),
						scope,
					)
				: await read();
			if ("unavailable" in capture) {
				return capture;
			}
			const inventory = inventoryOf(sealedCaptureInfo(capture));
			const record = await this.#fenced(scope, (child) =>
				this.#root.publications(child).capture(reservation, inventory),
			);
			return { capture, record };
		}
		if (reservation.state !== "reserved" && reservation.state !== "capturing") {
			throw new PublicationConflictError("operation");
		}
		if (!reservation.draftSource) {
			requirePendingFilePublicationRequest(reservation);
		}
		const create =
			reservation.state === "reserved" &&
			!(await this.#root
				.managedDirectory("operations")
				.contains(basename(this.#root.operationPaths(operation).capture)));
		const record =
			reservation.state === "capturing"
				? { ...reservation, state: "capturing" as const }
				: await this.#fenced(scope, (child) =>
						this.#root.publications(child).capture(reservation, reservation.result.version),
					);
		const capture =
			create && input && "files" in input ? await captures.create(operation, input.files, scope) : await read();
		if ("unavailable" in capture) {
			return capture;
		}
		this.#checkCapture(record, capture);
		return { capture, record };
	}

	async #recover(
		reservation: StoredPublicationRecord,
		scope: LockScope,
		failure: unknown,
	): Promise<StoredPublicationRecord> {
		const { operation } = reservation;
		const current = await this.#read(operation, scope).catch((error: unknown) => {
			throw new PublicationRecoveryError(failure, error);
		});
		if (!current || !publicationRecordContinues(reservation, current)) {
			throw new PublicationRecoveryError(failure, new PublicationConflictError("operation"));
		}
		if (current.state === "committed" || current.state === "failed" || current.state === "draft-failed") {
			return current;
		}
		const draftChanged =
			current.state === "draft-reserved" &&
			draftSourceChanged(failure, join(this.#root.paths.drafts, current.draftSource.request.source.draftId));
		const captureChanged =
			(current.state === "capturing" || current.state === "draft-reserved") &&
			captureSourceChanged(failure, this.#root.operationPaths(operation).capture);
		if (!draftChanged && !captureChanged) {
			return current;
		}
		try {
			return await this.#fenced(scope, (child) => this.#root.publications(child).fail(current, "source_changed"));
		} catch (error) {
			throw new PublicationFailurePersistenceError(failure, error);
		}
	}
	#operationKey(scopeValue: unknown, operationId: unknown): OperationKey {
		return parseOperationKey({
			storageId: this.#root.identity.storageId,
			...parsePublicationScope(scopeValue),
			operationId,
		});
	}

	#currentBinding(origin: OperationOrigin): BindingSnapshot | undefined {
		const current = this.#gate.validate(origin);
		if (current === undefined) {
			return undefined;
		}
		const binding = decodeBindingSnapshot(current);
		if (
			binding.id !== origin.bindingId ||
			binding.generation !== origin.bindingGeneration ||
			binding.feedback.sessionId !== origin.sessionId
		) {
			return undefined;
		}
		return binding;
	}

	#requireBinding(origin: OperationOrigin, expected?: BindingSnapshot): BindingSnapshot {
		const current = this.#currentBinding(origin);
		if (!current || (expected && JSON.stringify(current) !== JSON.stringify(expected))) {
			throw new PublicationConflictError("generation");
		}
		return current;
	}

	#consumeIfEligible(record: Committed): void {
		const current = this.#currentBinding(record.origin);
		if (current && JSON.stringify(current) === JSON.stringify(record.binding)) {
			this.#gate.consume(record.origin, structuredClone(record.result));
		}
	}

	#checkCapture(record: PublicationRecord, capture: SealedCapture): void {
		const captured = sealedCaptureInfo(capture);
		const reserved = parseCaptureInventory(
			record.result.version.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
			this.#root.fileLimits,
		);
		if (
			captured.digest !== record.result.version.sha256 ||
			JSON.stringify(captured.files) !== JSON.stringify(reserved.files)
		) {
			throw new CaptureEvidenceError("mismatch", captured.directory);
		}
	}

	async #retainPending(record: PublicationRecord, scope: LockScope): Promise<void> {
		// Retain original operation dependencies conservatively, including throughout resumed commit attempts.
		await new RetainedReferences(this.#root).run(scope, (fence) =>
			fence.retainPendingPublication({
				id: publicationRecordId(record.operation),
				operation: record.operation,
				ref: record.result.version.ref,
				inventoryDigest: record.result.version.sha256,
				libraryBundleId: record.result.version.libraryBundleId,
			}),
		);
	}
}
