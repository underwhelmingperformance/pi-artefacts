import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { join } from "node:path";

import {
	bindCaptureCleanupProposal,
	captureCleanupDigest,
	captureCleanupPayloadLayout,
	captureCleanupProofSlots,
	decodeCaptureCleanupRecord,
	parseCaptureCleanupPlan,
	parseCaptureCleanupRequest,
	retiredDraftCopy,
} from "../domain/capture-cleanup.ts";
import type {
	CaptureCleanupPlan,
	CaptureCleanupProposal,
	CaptureCleanupReceipt,
	CaptureCleanupRecord,
	CaptureCleanupRequest,
	RetiredDraftCopy,
} from "../domain/capture-cleanup.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileHandle, AtomicFileIo } from "./atomic-file-io.ts";
import { requireCaptureCleanupBirthTime } from "./capture-cleanup-birth-time.ts";
import { nodeCaptureCleanupTreeIo, planCaptureTree, removeCapturePayload } from "./capture-cleanup-tree.ts";
import type { CaptureCleanupTreeIo } from "./capture-cleanup-tree.ts";
import { errorCause } from "./errors.ts";
import type { LockScope, PostDrainRecovery } from "./kernel-lock.ts";
import { acquireManagedLock } from "./managed-lock.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	isCopyAttachment,
	parsePublicationOperationLimits,
	PublicationNamespace,
	PublicationOperationLimitError,
	PublicationOperationMissingError,
	PublicationPartialOperationError,
} from "./publication-namespace.ts";
import type { PublicationOperationLimits } from "./publication-namespace.ts";
import { checkTreeCancellation } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";

export class CaptureCleanupConflictError extends Error {
	override readonly name = "CaptureCleanupConflictError";
	readonly reason: "ineligible" | "operation" | "target" | "plan";
	constructor(reason: CaptureCleanupConflictError["reason"]) {
		super("Cannot use capture cleanup evidence for this operation");
		this.reason = reason;
	}
}

export interface CaptureCleanupOutcome {
	readonly receipt: CaptureCleanupReceipt;
	readonly failure?: Readonly<Error>;
}

interface CaptureCleanupAttempt {
	readonly proposal?: CaptureCleanupPlan;
	readonly failure?: Readonly<Error>;
}

interface CaptureCleanupOptions {
	readonly treeIo?: CaptureCleanupTreeIo;
	readonly operationLimits?: PublicationOperationLimits;
	readonly recordIo?: AtomicFileIo;
	readonly rename?: typeof nodeAtomicMetadataIo.rename;
}

function planOf(record: CaptureCleanupPlan): CaptureCleanupPlan {
	const { operation, target, root, bytes, captureDigest, digest } = record;
	return structuredClone({ operation, target, root, bytes, captureDigest, digest });
}

function requirePlan(plan: CaptureCleanupPlan, record: CaptureCleanupPlan): void {
	if (JSON.stringify(plan) !== JSON.stringify(planOf(record))) {
		throw new CaptureCleanupConflictError("plan");
	}
}

/** Only committed draft-source COPY captures are retired by this service. The COPY journal is never rewritten. */
export class CaptureCleanup {
	readonly #root: StoreRoot;
	readonly #namespace: PublicationNamespace;
	readonly #limits: PublicationOperationLimits;
	readonly #treeIo: CaptureCleanupTreeIo;
	readonly #rename: typeof nodeAtomicMetadataIo.rename;

	constructor(root: StoreRoot, options: CaptureCleanupOptions = {}) {
		this.#root = root;
		this.#limits = parsePublicationOperationLimits(options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS);
		this.#namespace = new PublicationNamespace(root, this.#limits, options.recordIo);
		this.#treeIo = options.treeIo ?? nodeCaptureCleanupTreeIo;
		this.#rename = options.rename ?? nodeAtomicMetadataIo.rename;
	}

	plan(value: unknown, signal?: Readonly<AbortSignal>): Promise<CaptureCleanupPlan> {
		const request = parseCaptureCleanupRequest(value);
		return this.#withTarget(request, signal, async (scope) => {
			const { copy, committed } = await this.#operations(scope, (namespaceScope) =>
				this.#candidate(request, namespaceScope),
			);
			if (committed) {
				throw new CaptureCleanupConflictError("target");
			}
			return planOf(await this.#propose(request, copy, scope));
		});
	}

	/** A fresh mutation needs approval of the displayed digest. An exact committed replay needs no new approval. */
	async apply(
		value: unknown,
		confirm: (plan: CaptureCleanupPlan) => string | false | Promise<string | false>,
		signal?: Readonly<AbortSignal>,
	): Promise<CaptureCleanupOutcome | undefined> {
		const plan = parseCaptureCleanupPlan(value);
		if (plan.root !== this.#root.path || typeof confirm !== "function") {
			throw new InputValidationError("Invalid capture cleanup root or confirmation");
		}
		const outcome: { receipt?: CaptureCleanupReceipt } = {};
		const remember = (record: CaptureCleanupRecord) => {
			outcome.receipt = { ...planOf(record), deletion: record.deletion };
		};
		const attempt = (approved: boolean) =>
			this.#withTarget<CaptureCleanupAttempt>(
				plan,
				signal,
				async (scope) => {
					const { copy, committed } = await this.#operations(scope, (namespaceScope) =>
						this.#candidate(plan, namespaceScope, (record) => {
							requirePlan(plan, record);
							remember(record);
						}),
					);
					if (committed) {
						await this.#finish(committed, copy, scope, remember);
						return {};
					}
					const proposed = await this.#propose(plan, copy, scope);
					requirePlan(plan, proposed);
					if (!approved) {
						return { proposal: planOf(proposed) };
					}
					const installed = await this.#operations(scope, async (namespaceScope) => {
						const checked = await this.#candidate(plan, namespaceScope);
						if (checked.copy.digest !== proposed.copyDigest || checked.committed) {
							throw new CaptureCleanupConflictError("target");
						}
						return this.#namespace.installCaptureCleanup(proposed, namespaceScope, this.#identifyStage, {
							rename: this.#rename,
							remember,
						});
					});
					await this.#finish(installed, copy, scope, remember);
					return {};
				},
				(failure) => {
					if (!outcome.receipt) {
						throw errorCause(failure);
					}
					return { failure };
				},
			);
		let result = await attempt(false);
		const { proposal } = result;
		if (proposal) {
			checkTreeCancellation(this.#root.path, signal);
			const approval = await Promise.try(() => confirm(proposal)).catch((error: unknown) => {
				throw errorCause(error);
			});
			checkTreeCancellation(this.#root.path, signal);
			if (approval === false) {
				return undefined;
			}
			if (approval !== plan.digest) {
				throw new CaptureCleanupConflictError("plan");
			}
			result = await attempt(true);
		}
		return outcome.receipt
			? { receipt: outcome.receipt, ...(result.failure ? { failure: result.failure } : {}) }
			: undefined;
	}

	async #propose(
		request: CaptureCleanupRequest,
		copy: RetiredDraftCopy,
		scope: LockScope,
	): Promise<CaptureCleanupProposal> {
		const proof = await planCaptureTree(this.#root, request.target, copy.inventory, this.#treeIo, scope.signal);
		const plan = {
			operation: request.operation,
			target: request.target,
			root: this.#root.path,
			bytes: copy.inventory.totalBytes,
			captureDigest: copy.inventory.digest,
		};
		const proposal = {
			...plan,
			digest: captureCleanupDigest(plan, copy.digest, proof),
			copyDigest: copy.digest,
			proof,
		};
		// The pending record contains a fixed-width stage identity; completion drops it.
		const sized = bindCaptureCleanupProposal(proposal, "0".repeat(64));
		decodeCaptureCleanupRecord(sized, request.operation, this.#root.fileLimits);
		if (Buffer.byteLength(JSON.stringify(sized)) > this.#limits.recordBytes) {
			throw new PublicationOperationLimitError("recordBytes", this.#limits.recordBytes);
		}
		return proposal;
	}

	async #copy(target: OperationKey): Promise<RetiredDraftCopy> {
		const copy = await this.#namespace.read(target);
		const retired = copy && isCopyAttachment(copy) ? retiredDraftCopy(copy) : undefined;
		if (!retired) {
			throw new CaptureCleanupConflictError("ineligible");
		}
		return retired;
	}

	async #candidate(
		request: CaptureCleanupRequest,
		scope: LockScope,
		rememberCommitted?: (record: CaptureCleanupRecord) => void,
	): Promise<{ readonly copy: RetiredDraftCopy; readonly committed?: CaptureCleanupRecord }> {
		const path = this.#root.paths.operations;
		checkTreeCancellation(path, scope.signal);
		const copy = await this.#copy(request.target);
		const target = operationKeyDigest(request.target);
		// Once the locked target read starts, apply can still adopt an exact receipt from its own record.
		if (!rememberCommitted) {
			checkTreeCancellation(path, scope.signal);
		}
		const named = await this.#namespace.read(request.operation);
		if (named && (named.kind !== "capture-cleanup" || operationKeyDigest(named.target) !== target)) {
			throw new CaptureCleanupConflictError("operation");
		}
		if (named) {
			if (
				named.copyDigest !== copy.digest ||
				named.captureDigest !== copy.inventory.digest ||
				named.bytes !== copy.inventory.totalBytes ||
				captureCleanupProofSlots(named.proof) !== captureCleanupPayloadLayout(copy.inventory).slots
			) {
				throw new CaptureCleanupConflictError("target");
			}
			rememberCommitted?.(named);
		}
		const own = operationKeyDigest(request.operation);
		checkTreeCancellation(path, scope.signal);
		const directory = await this.#namespace.directory();
		await directory.inspectEntries(
			this.#limits.entries,
			async (name) => {
				if (!/^[\da-f]{64}\.json$/u.test(name) || name === `${own}.json`) {
					return;
				}
				const record = await this.#namespace.readName(name);
				if (!record) {
					throw new PublicationOperationMissingError();
				}
				if (record.kind === "capture-cleanup" && operationKeyDigest(record.target) === target) {
					throw new CaptureCleanupConflictError("target");
				}
			},
			scope.signal,
		);
		return named ? { copy, committed: named } : { copy };
	}

	async #finish(
		record: CaptureCleanupRecord,
		copy: RetiredDraftCopy,
		scope: LockScope,
		remember: (record: CaptureCleanupRecord) => void,
	): Promise<void> {
		if (record.deletion === "complete") {
			return;
		}
		await this.#operations(scope, async () => {
			if (JSON.stringify(await this.#namespace.read(record.operation)) !== JSON.stringify(record)) {
				throw new CaptureCleanupConflictError("operation");
			}
			await this.#namespace.verifyCaptureCleanupCompletion(record, this.#identifyStage);
		});
		await removeCapturePayload(this.#root, record, copy.inventory, this.#treeIo, scope.signal);
		await this.#operations(scope, async (namespaceScope) => {
			const checked = await this.#candidate(record, namespaceScope);
			if (JSON.stringify(checked.committed) !== JSON.stringify(record)) {
				throw new CaptureCleanupConflictError("operation");
			}
			await this.#namespace.completeCaptureCleanup(record, namespaceScope, this.#identifyStage, {
				rename: this.#rename,
				remember,
			});
		});
	}

	readonly #identifyStage = async (path: string, handle: AtomicFileHandle, empty: boolean) => {
		const info = await handle.statBigInt();
		if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o077n) !== 0n || info.ino <= 0n) {
			throw new UnsafeStoreEntryError(path);
		}
		if (empty && info.size !== 0n) {
			throw new PublicationPartialOperationError();
		}
		const birthTime = await requireCaptureCleanupBirthTime(this.#treeIo.birthTime, path, handle.fd);
		return {
			digest: createHash("sha256").update(`${info.dev}:${info.ino}:${birthTime}`).digest("hex"),
			file: { device: String(info.dev), inode: String(info.ino) },
			verifyBirthTime: async () => {
				if ((await requireCaptureCleanupBirthTime(this.#treeIo.birthTime, path)) !== birthTime) {
					throw new UnsafeStoreEntryError(path);
				}
			},
		};
	};

	#withTarget<Value>(
		request: CaptureCleanupRequest,
		signal: Readonly<AbortSignal> | undefined,
		use: (scope: LockScope) => Promise<Value>,
		recover?: PostDrainRecovery<NoInfer<Value>>,
	): Promise<Value> {
		this.#root.operationPaths(request.operation);
		const { lock } = this.#root.operationPaths(request.target);
		return this.#root.run(
			(admission) =>
				this.#root.track(
					admission,
					async () => {
						// Never acquire a lock for a fresh/reserved target; a fresh COPY can acquire its own lock under operations.lock.
						await this.#copy(request.target);
						return this.#locked(lock, admission, use);
					},
					recover,
				),
			signal,
		);
	}

	#operations<Value>(scope: LockScope, use: (scope: LockScope) => Promise<Value>): Promise<Value> {
		return this.#locked(join(this.#root.paths.locks, "operations.lock"), scope, use);
	}

	async #locked<Value>(path: string, scope: LockScope, use: (scope: LockScope) => Promise<Value>): Promise<Value> {
		const { native: lock } = await acquireManagedLock(this.#root, path, {
			existingOnly: true,
			requireDescriptorIdentity: true,
			...(scope.signal ? { signal: scope.signal } : {}),
		});
		const [used] = await Promise.allSettled([Promise.try(() => lock.run(use, scope.signal))]);
		const [closed] = await Promise.allSettled([Promise.try(() => lock.close())]);
		if (used.status === "rejected" && closed.status === "rejected") {
			const cause = errorCause(used.reason);
			throw new AggregateError([cause, errorCause(closed.reason)], "Capture cleanup and lock release failed", {
				cause,
			});
		}
		if (closed.status === "rejected") {
			throw errorCause(closed.reason);
		}
		if (used.status === "rejected") {
			throw errorCause(used.reason);
		}
		return used.value;
	}
}
