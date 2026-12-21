import { Buffer } from "node:buffer";
import { join } from "node:path";

import type { Page } from "../api/types.ts";
import {
	bindCaptureCleanupProposal,
	CaptureCleanupConflictError,
	captureCleanupDigest,
	captureCleanupPayloadLayout,
	captureCleanupProofSlots,
	decodeCaptureCleanupRecord,
	parseCaptureCleanupPlan,
	parseCaptureCleanupRequest,
	retiredCapture,
} from "../domain/capture-cleanup.ts";
import type {
	CaptureCleanupCandidate,
	CaptureCleanupPlan,
	CaptureCleanupProposal,
	CaptureCleanupReceipt,
	CaptureCleanupRecord,
	CaptureCleanupRequest,
	RetiredCapture,
} from "../domain/capture-cleanup.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { parsePublicationScope, publicationRecordId } from "../domain/publication.ts";
import type { PublicationScope } from "../domain/publication.ts";
import { operationKeyDigest, parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { nodeCaptureCleanupTreeIo, planCaptureTree, removeCapturePayload } from "./capture-cleanup-tree.ts";
import type { CaptureCleanupTreeIo } from "./capture-cleanup-tree.ts";
import { errorCause } from "./errors.ts";
import type { LockScope, PostDrainRecovery } from "./kernel-lock.ts";
import { acquireManagedLock } from "./managed-lock.ts";
import {
	CaptureCleanupRecordLimitError,
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	parsePublicationOperationLimits,
	PublicationNamespace,
} from "./publication-namespace.ts";
import type { PublicationOperationLimits } from "./publication-namespace.ts";
import { checkTreeCancellation } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";

export { CaptureCleanupConflictError } from "../domain/capture-cleanup.ts";
export { CaptureCleanupRecordLimitError } from "./publication-namespace.ts";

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
}

function planOf(record: CaptureCleanupPlan): CaptureCleanupPlan {
	const { operation, target, root, bytes, captureDigest, digest } = record;
	return structuredClone({ operation, target, root, bytes, captureDigest, digest });
}

function receiptOf(record: CaptureCleanupRecord): CaptureCleanupReceipt {
	return { ...planOf(record), deletion: record.deletion };
}

function requirePlan(plan: CaptureCleanupPlan, record: CaptureCleanupPlan): void {
	if (JSON.stringify(plan) !== JSON.stringify(planOf(record))) {
		throw new CaptureCleanupConflictError("plan");
	}
}

export class CaptureCleanup {
	readonly #root: StoreRoot;
	readonly #namespace: PublicationNamespace;
	readonly #limits: PublicationOperationLimits;
	readonly #treeIo: CaptureCleanupTreeIo;

	constructor(root: StoreRoot, options: CaptureCleanupOptions = {}) {
		this.#root = root;
		this.#limits = parsePublicationOperationLimits(options.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS);
		this.#namespace = new PublicationNamespace(root, this.#limits);
		this.#treeIo = options.treeIo ?? nodeCaptureCleanupTreeIo;
	}

	candidates(
		scope: PublicationScope,
		limit: number,
		after?: string,
		signal?: Readonly<AbortSignal>,
	): Promise<Page<CaptureCleanupCandidate>> {
		const filter = parsePublicationScope(scope);
		return this.#root.run(async (admission) => {
			const page = await this.#root.publications(admission).cleanupCandidates(filter, limit, after);
			checkTreeCancellation(this.#root.path, admission.signal);
			return page;
		}, signal);
	}

	plan(value: unknown, signal?: Readonly<AbortSignal>): Promise<CaptureCleanupPlan> {
		const request = parseCaptureCleanupRequest(value);
		return this.#withTarget(request.target, signal, async (scope) => {
			const { copy, committed } = await this.#operations(scope, (namespaceScope) =>
				this.#candidate(request, namespaceScope),
			);
			if (committed) {
				throw new CaptureCleanupConflictError("target");
			}
			return planOf(await this.#propose(request, copy, scope));
		});
	}

	/** Recover only an existing canonical intent for this target; neither a receipt nor a new ID grants authority. */
	recover(
		value: unknown,
		requireRecoveryAuthority: () => void,
		signal?: Readonly<AbortSignal>,
	): Promise<CaptureCleanupOutcome | undefined> {
		const target = parseOperationKey(value);
		let outcome: CaptureCleanupOutcome | undefined = undefined;
		const remember = (record: CaptureCleanupRecord) => {
			outcome = { receipt: receiptOf(record) };
		};
		return this.#withTarget<CaptureCleanupOutcome | undefined>(
			target,
			signal,
			async (scope) => {
				const { copy: retired, committed } = await this.#operations(scope, async (namespaceScope) => {
					const copy = await this.#retired(target, namespaceScope);
					const found = await this.#root.publications(namespaceScope).cleanupForTarget(target);
					if (found) {
						this.#requireCommittedTarget(found, copy);
					}
					requireRecoveryAuthority();
					if (found) {
						remember(found);
					}
					return { copy, committed: found };
				});
				if (committed) {
					await this.#finish(committed, retired, scope, remember, requireRecoveryAuthority);
				}
				return outcome;
			},
			(failure) => {
				if (!outcome) {
					throw errorCause(failure);
				}
				return { ...outcome, failure };
			},
		);
	}

	/** A fresh mutation needs approval of the displayed digest. An exact committed replay needs no new approval. */
	async apply(
		value: unknown,
		confirm: (plan: CaptureCleanupPlan) => string | false | Promise<string | false>,
		signal?: Readonly<AbortSignal>,
		requireCommitAuthority?: () => void,
	): Promise<CaptureCleanupOutcome | undefined> {
		const plan = parseCaptureCleanupPlan(value);
		if (plan.root !== this.#root.path || typeof confirm !== "function") {
			throw new InputValidationError("Invalid capture cleanup root or confirmation");
		}
		const outcome: { receipt?: CaptureCleanupReceipt } = {};
		const remember = (record: CaptureCleanupRecord) => {
			outcome.receipt = receiptOf(record);
		};
		const attempt = (approved: boolean) =>
			this.#withTarget<CaptureCleanupAttempt>(
				plan.target,
				signal,
				async (scope) => {
					const { copy, committed } = await this.#operations(scope, (namespaceScope) =>
						this.#candidate(plan, namespaceScope, (record) => {
							requirePlan(plan, record);
							remember(record);
						}),
					);
					if (committed) {
						requireCommitAuthority?.();
						await this.#finish(committed, copy, scope, remember, requireCommitAuthority);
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
						const record = await this.#root
							.publications(namespaceScope)
							.installCaptureCleanup(bindCaptureCleanupProposal(proposed), requireCommitAuthority);
						remember(record);
						return record;
					});
					await this.#finish(installed, copy, scope, remember, requireCommitAuthority);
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
		copy: RetiredCapture,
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
		const pending = bindCaptureCleanupProposal(proposal);
		decodeCaptureCleanupRecord(pending, request.operation, this.#root.fileLimits);
		this.#requireSize({ ...pending, deletion: "complete" });
		return proposal;
	}

	#requireSize(record: CaptureCleanupRecord): void {
		if (Buffer.byteLength(JSON.stringify(record)) > this.#limits.recordBytes) {
			throw new CaptureCleanupRecordLimitError(this.#limits.recordBytes);
		}
	}

	async #retired(target: OperationKey, scope: LockScope): Promise<RetiredCapture> {
		const copy = await this.#namespace.read(target, scope);
		const protection =
			copy?.kind === "publish" && copy.state === "failed"
				? await this.#root.publications(scope).reference(publicationRecordId(target))
				: undefined;
		const retired = copy && retiredCapture(copy, this.#root.fileLimits, protection);
		if (!retired) {
			throw new CaptureCleanupConflictError("ineligible");
		}
		return retired;
	}

	async #candidate(
		request: CaptureCleanupRequest,
		scope: LockScope,
		rememberCommitted?: (record: CaptureCleanupRecord) => void,
	): Promise<{ readonly copy: RetiredCapture; readonly committed?: CaptureCleanupRecord }> {
		const path = this.#root.paths.operations;
		checkTreeCancellation(path, scope.signal);
		const copy = await this.#retired(request.target, scope);
		const target = operationKeyDigest(request.target);
		// Once the locked target read starts, apply can still adopt an exact receipt from its own record.
		if (!rememberCommitted) {
			checkTreeCancellation(path, scope.signal);
		}
		const named = await this.#namespace.read(request.operation, scope);
		if (named && (named.kind !== "capture-cleanup" || operationKeyDigest(named.target) !== target)) {
			throw new CaptureCleanupConflictError("operation");
		}
		if (named) {
			this.#requireCommittedTarget(named, copy);
			rememberCommitted?.(named);
		}
		checkTreeCancellation(path, scope.signal);
		if (!named) {
			const competing = await this.#root.publications(scope).cleanupForTarget(request.target);
			if (competing) {
				this.#requireCommittedTarget(competing, copy);
				throw new CaptureCleanupConflictError(rememberCommitted ? "competing-target" : "target");
			}
			await this.#namespace.admit(request.operation, scope);
		}
		return named ? { copy, committed: named } : { copy };
	}

	#requireCommittedTarget(record: CaptureCleanupRecord, copy: RetiredCapture): void {
		this.#requireSize(record);
		if (
			record.root !== this.#root.path ||
			record.copyDigest !== copy.digest ||
			record.captureDigest !== copy.inventory.digest ||
			record.bytes !== copy.inventory.totalBytes ||
			captureCleanupProofSlots(record.proof) !== captureCleanupPayloadLayout(copy.inventory).slots
		) {
			throw new CaptureCleanupConflictError("target");
		}
	}

	async #finish(
		record: CaptureCleanupRecord,
		copy: RetiredCapture,
		scope: LockScope,
		remember: (record: CaptureCleanupRecord) => void,
		requireRecoveryAuthority?: () => void,
	): Promise<void> {
		if (record.deletion === "complete") {
			return;
		}
		this.#requireSize({ ...record, deletion: "complete" });
		requireRecoveryAuthority?.();
		await removeCapturePayload(
			this.#root,
			record,
			copy.inventory,
			this.#treeIo,
			scope.signal,
			requireRecoveryAuthority,
		);
		await this.#operations(scope, async (namespaceScope) => {
			const checked = await this.#candidate(record, namespaceScope);
			if (JSON.stringify(checked.committed) !== JSON.stringify(record)) {
				throw new CaptureCleanupConflictError("operation");
			}
			requireRecoveryAuthority?.();
			const completed = await this.#root
				.publications(namespaceScope)
				.completeCaptureCleanup(record, requireRecoveryAuthority);
			remember(completed);
		});
	}

	#withTarget<Value>(
		target: OperationKey,
		signal: Readonly<AbortSignal> | undefined,
		use: (scope: LockScope) => Promise<Value>,
		recover?: PostDrainRecovery<NoInfer<Value>>,
	): Promise<Value> {
		const { lock } = this.#root.operationPaths(target);
		return this.#root.run(
			(admission) =>
				this.#root.track(
					admission,
					async () => {
						// Never acquire a lock for a fresh/reserved target; a fresh operation can acquire its own lock under operations.lock.
						await this.#retired(target, admission);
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
