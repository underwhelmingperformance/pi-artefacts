import { constants } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, DraftSnapshot, OperationId, OperationOrigin } from "../../src/api/types.ts";
import { BindingCheckoutConflictError, decodeBindingCheckoutRecord } from "../../src/domain/binding-checkout.ts";
import type { CommittedCheckout } from "../../src/domain/binding-checkout.ts";
import { fingerprintOperation } from "../../src/domain/fingerprint.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodePublicationRecord,
	decodeStoredPublicationRecord,
	PublicationConflictError,
} from "../../src/domain/publication.ts";
import type { CommittedPublication, StoredPublicationRecord } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import type { BindingCheckoutGate } from "../../src/storage/binding-checkouts.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { PublicationGate, PublicationOptions } from "../../src/storage/publications.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { checkoutInput, checkoutSource } from "./binding-checkout-fixtures.ts";
import { publicationInput } from "./publication-fixtures.ts";
import { attachmentInput, AttachmentProtocol } from "./reference-attachment-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

type MutationKind = "checkout" | "publish";
type Notification = "noop" | "throw";

class StationaryProtocol implements BindingCheckoutGate, PublicationGate {
	readonly binding: BindingSnapshot;
	readonly origin: OperationOrigin;
	readonly notification: Notification;
	readonly inactiveOperations = new Set<string>();

	constructor(binding: BindingSnapshot, origin: OperationOrigin, notification: Notification) {
		this.binding = structuredClone(binding);
		this.origin = structuredClone(origin);
		this.notification = notification;
	}

	validate(origin: OperationOrigin): BindingSnapshot | undefined {
		return origin.sessionId === this.origin.sessionId &&
			origin.consumerId === this.origin.consumerId &&
			origin.anchorEntryId === this.origin.anchorEntryId &&
			origin.bindingId === this.binding.id &&
			origin.bindingGeneration === this.binding.generation
			? structuredClone(this.binding)
			: undefined;
	}

	eligible(candidate: { readonly operation: OperationKey; readonly origin: OperationOrigin }): boolean {
		return (
			candidate.origin.sessionId === this.origin.sessionId &&
			candidate.origin.anchorEntryId === this.origin.anchorEntryId &&
			!this.inactiveOperations.has(operationKeyDigest(candidate.operation))
		);
	}

	consume(): void {
		if (this.notification === "throw") {
			throw new Error("Controlled notification failure");
		}
	}
}

interface AttemptInput {
	readonly kind: MutationKind;
	readonly consumerId: string;
	readonly operationId?: OperationId;
	readonly head: number;
	readonly notification: Notification;
	readonly source?: "files" | "draft";
	readonly appData?: boolean;
	readonly options?: Pick<PublicationOptions, "rename" | "recordIo" | "manifestIo">;
}

function mutationAttempt(
	root: StoreRoot,
	source: Readonly<{
		binding: BindingSnapshot & { readonly draft: DraftSnapshot };
		input: ReturnType<typeof checkoutInput>;
	}>,
	request: AttemptInput,
) {
	const origin = { ...source.input.origin, consumerId: request.consumerId };
	const gate = new StationaryProtocol(source.binding, origin, request.notification);
	const operationId = request.operationId ?? newOperationId();
	const operation: OperationKey = {
		storageId: root.identity.storageId,
		sessionId: origin.sessionId,
		consumerId: origin.consumerId,
		operationId,
	};
	const run = (): Promise<CommittedCheckout | CommittedPublication> => {
		if (request.kind === "checkout") {
			return root.run(async (scope) => {
				const record = await new BindingCheckouts(root, gate, request.options).checkout(
					{ ...source.input, operationId, origin },
					scope,
				);
				return record.result;
			});
		}
		const { initialArtefact: _initialArtefact, ...input } = publicationInput();
		const publication = {
			...input,
			operationId,
			origin,
			request: {
				...input.request,
				bindingId: source.binding.id,
				expectedBindingGeneration: source.binding.generation,
				base_version: request.head,
				...(request.appData === undefined ? {} : { appData: request.appData }),
			},
		};
		const publisher = new Publications(root, gate, request.options);
		if (request.source === "draft") {
			const { draft } = source.binding;
			return root.run((scope) =>
				publisher.publishDraft(
					{
						...publication,
						request: { ...publication.request, source: { kind: "draft", draftId: draft.id } },
					},
					scope,
				),
			);
		}
		return root.run((scope) => publisher.publish(publication, scope));
	};
	return { gate, operation, kind: request.kind, run };
}

async function storedAttempt(
	root: StoreRoot,
	attempt: Readonly<Pick<ReturnType<typeof mutationAttempt>, "operation" | "kind">>,
) {
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(attempt.operation).record, "utf8"));
	return attempt.kind === "checkout"
		? decodeBindingCheckoutRecord(raw, attempt.operation)
		: decodePublicationRecord(raw, attempt.operation, root.modelLimits);
}

const orders = [
	{ firstKind: "checkout", secondKind: "checkout", advance: 0, conflict: new BindingCheckoutConflictError("binding") },
	{ firstKind: "checkout", secondKind: "publish", advance: 0, conflict: new PublicationConflictError("generation") },
	{ firstKind: "publish", secondKind: "checkout", advance: 1, conflict: new BindingCheckoutConflictError("binding") },
	{ firstKind: "publish", secondKind: "publish", advance: 1, conflict: new PublicationConflictError("generation") },
] as const;

function unfinishedJournal(): Required<Pick<PublicationOptions, "rename" | "recordIo">> {
	let committed = false;
	return {
		rename: (source, destination) => {
			nodeAtomicMetadataIo.rename(source, destination);
			committed = true;
		},
		recordIo: {
			...nodeAtomicFileIo,
			rename: async (source, destination) => {
				if (committed) {
					throw new Error("Controlled completion failure");
				}
				await nodeAtomicFileIo.rename(source, destination);
			},
		},
	};
}

function interruptedDraftJournal(root: StoreRoot) {
	const options = unfinishedJournal();
	const journal: { reservation?: string } = {};
	return {
		options: {
			...options,
			recordIo: {
				...options.recordIo,
				rename: async (source: string, destination: string) => {
					const text = await readFile(source, "utf8");
					const value: unknown = JSON.parse(text);
					if (decodeStoredPublicationRecord(value, undefined, root.modelLimits).state === "draft-reserved") {
						journal.reservation = text;
					}
					await options.recordIo.rename(source, destination);
				},
			},
		},
		reservation: (): string => {
			if (journal.reservation === undefined) {
				throw new Error("Expected the original draft reservation");
			}
			return journal.reservation;
		},
	};
}

function commitBarrier(kind: MutationKind, enter: () => void, release: Promise<void>) {
	const io = {
		...nodeAtomicFileIo,
		open: async (path: string, flags: number, mode?: number) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			if ((flags & constants.O_WRONLY) === 0) {
				return handle;
			}
			return {
				...handle,
				close: async () => {
					await handle.close();
					if (kind === "checkout") {
						const raw: unknown = JSON.parse(await readFile(path, "utf8"));
						if (decodeBindingCheckoutRecord(raw).state !== "committed") {
							return;
						}
					}
					enter();
					await release;
				},
			};
		},
	};
	return kind === "checkout" ? { recordIo: io } : { manifestIo: io };
}

function namespaceAttempts(
	root: StoreRoot,
	active: Readonly<{ value: boolean }>,
	notify: () => void,
): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: (path, options) => {
			if (active.value && path === join(root.paths.locks, "operations.lock")) {
				notify();
			}
			return root.locks.acquire(path, options);
		},
	};
}

async function nativeCompetition(
	root: StoreRoot,
	order: Readonly<Pick<(typeof orders)[number], "firstKind" | "secondKind" | "advance">>,
) {
	const source = await checkoutSource(root);
	const staged = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const attempted = Promise.withResolvers<void>();
	const active = { value: false };
	const secondRoot = await StoreRoot.open(root.path, { locks: namespaceAttempts(root, active, attempted.resolve) });
	const head = source.second.version.ref.version;
	const first = mutationAttempt(root, source, {
		kind: order.firstKind,
		consumerId: "first",
		head,
		notification: "noop",
		options: commitBarrier(order.firstKind, staged.resolve, release.promise),
	});
	const pending = first.run();
	const settlements: Promise<unknown>[] = [Promise.allSettled([pending])];
	try {
		await Promise.race([staged.promise, pending]);
		active.value = true;
		const second = mutationAttempt(secondRoot, source, {
			kind: order.secondKind,
			consumerId: "second",
			head: head + order.advance,
			notification: "noop",
		});
		const observed = Promise.allSettled([second.run()]);
		settlements.push(observed);
		await Promise.race([
			attempted.promise,
			observed.then(() => {
				throw new Error("Expected a competing namespace attempt");
			}),
		]);
		release.resolve();
		const committed = await pending;
		return { actual: { observed: await observed, replay: await first.run() }, committed };
	} finally {
		release.resolve();
		await Promise.allSettled(settlements);
		await secondRoot.close();
	}
}

async function activatedAtCommit(root: StoreRoot, kind: MutationKind) {
	const source = await checkoutSource(root);
	const head = source.second.version.ref.version;
	const first = mutationAttempt(root, source, { kind: "checkout", consumerId: "first", head, notification: "noop" });
	const committed = await first.run();
	const staged = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const second = mutationAttempt(root, source, {
		kind,
		consumerId: "second",
		head,
		notification: "noop",
		options: commitBarrier(kind, staged.resolve, release.promise),
	});
	second.gate.inactiveOperations.add(operationKeyDigest(first.operation));
	const pending = second.run();
	const observed = Promise.allSettled([pending]);
	try {
		await Promise.race([staged.promise, pending]);
		second.gate.inactiveOperations.clear();
		release.resolve();
		return { actual: { observed: await observed, replay: await first.run() }, committed };
	} finally {
		release.resolve();
		await observed;
	}
}

type ExclusionControl = "inactive" | "unrelated" | "reservation" | "generation";

async function allowedSuccessor(
	root: StoreRoot,
	order: Readonly<Pick<(typeof orders)[number], "firstKind" | "secondKind" | "advance">>,
	control: ExclusionControl,
) {
	const source = await checkoutSource(root);
	const head = source.second.version.ref.version;
	const request: AttemptInput = { kind: order.firstKind, consumerId: "first", head, notification: "noop" };
	const first = mutationAttempt(
		root,
		source,
		control === "reservation"
			? {
					...request,
					options: {
						rename: () => {
							throw new Error("Controlled precommit failure");
						},
					},
				}
			: request,
	);
	const outcome = await first.run().then(
		(result) => ({ status: "fulfilled" as const, result }),
		(error: unknown) => ({ status: "rejected" as const, atomicFailure: error instanceof AtomicFileError }),
	);
	const original = await storedAttempt(root, first);
	const expectedOutcome =
		control === "reservation"
			? { status: "rejected", atomicFailure: true }
			: { status: "fulfilled", result: original.result };
	let successorSource: Parameters<typeof mutationAttempt>[1] = source;
	if (control === "generation") {
		const binding = "binding" in original.result ? original.result.binding : original.result.successorBinding;
		if (!binding.draft) {
			throw new Error("Expected the committed successor draft");
		}
		successorSource = {
			binding: { ...binding, draft: binding.draft },
			input: checkoutInput(binding, source.first.version.ref),
		};
	}
	if (control === "unrelated") {
		const attached = await root.run((scope) =>
			new ReferenceAttachments(root, new AttachmentProtocol()).attach(
				attachmentInput(source.second.version.ref),
				scope,
			),
		);
		successorSource = {
			...source,
			binding: attached.binding,
			input: checkoutInput(attached.binding, source.first.version.ref),
		};
	}
	const secondRoot = await StoreRoot.open(root.path);
	try {
		const second = mutationAttempt(secondRoot, successorSource, {
			kind: order.secondKind,
			consumerId: "second",
			head: head + (control === "reservation" ? 0 : order.advance),
			notification: "noop",
		});
		if (control === "inactive") {
			second.gate.inactiveOperations.add(operationKeyDigest(first.operation));
		}
		const received = await second.run();
		const successor = await storedAttempt(secondRoot, second);
		return {
			actual: {
				outcome,
				original: await storedAttempt(root, first),
				received,
				originalEligible: second.gate.eligible({ operation: first.operation, origin: first.gate.origin }),
				bindingId: second.gate.binding.id,
				generationChanged: second.gate.binding.generation !== source.binding.generation,
			},
			expected: {
				outcome: expectedOutcome,
				original,
				received: successor.result,
				originalEligible: control !== "inactive",
				bindingId: control === "unrelated" ? successorSource.binding.id : source.binding.id,
				generationChanged: control === "generation" || control === "unrelated",
			},
		};
	} finally {
		await secondRoot.close();
	}
}

function manifestText(root: StoreRoot, binding: BindingSnapshot): Promise<string> {
	return readFile(join(root.artefactPaths(binding.artefactId).directory, "manifest.json"), "utf8");
}

function publicationRecordFailure(root: StoreRoot, operation: OperationKey, value: unknown): StorageRecordError {
	try {
		decodeStoredPublicationRecord(value, operation, root.modelLimits);
	} catch (error) {
		if (error instanceof StorageRecordError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected malformed continuation metadata");
}

function continuationReads(path: string, reservation: string, continuation: string | Readonly<Error>) {
	const { open } = nodeAtomicFileIo;
	const reads: string[] = [];
	const instrument = vi.spyOn(nodeAtomicFileIo, "open").mockImplementation(async (candidate, flags, mode) => {
		if (candidate !== path) {
			return open(candidate, flags, mode);
		}
		const evidence = reads.length === 0 ? reservation : continuation;
		reads.push(typeof evidence === "string" ? evidence : "unavailable");
		if (typeof evidence !== "string") {
			throw errorCause(evidence);
		}
		const handle = await open(candidate, flags, mode);
		const bytes = new TextEncoder().encode(evidence);
		return {
			...handle,
			read: (buffer, offset, length, position) => {
				const chunk = bytes.subarray(position, position + length);
				buffer.set(chunk, offset);
				return Promise.resolve({ bytesRead: chunk.byteLength });
			},
		};
	});
	return {
		reads,
		restore: () => {
			instrument.mockRestore();
		},
	};
}

function mismatchingContinuation(root: StoreRoot, record: Readonly<StoredPublicationRecord>): StoredPublicationRecord {
	if (!record.draftSource) {
		throw new Error("Expected captured draft evidence");
	}
	const origin = { ...record.origin, anchorEntryId: "different-original-anchor" };
	return decodeStoredPublicationRecord(
		{
			...record,
			origin,
			requestDigest: fingerprintOperation("publish", {
				origin,
				request: { ...record.draftSource.request, source: { ...record.draftSource.request.source } },
				bundleDigest: record.result.version.libraryBundleId,
				...(record.initialArtefact ? { initialArtefact: { ...record.initialArtefact } } : {}),
			}),
		},
		record.operation,
		root.modelLimits,
	);
}

function predecessorConflict(
	error: unknown,
	kind: MutationKind,
): error is BindingCheckoutConflictError | PublicationConflictError {
	return kind === "checkout"
		? error instanceof BindingCheckoutConflictError && error.kind === "binding"
		: error instanceof PublicationConflictError && error.kind === "generation";
}

function conflictCleanupLocks(root: StoreRoot, target: string, kind: MutationKind, secondary?: Readonly<Error>) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const observed: { primary?: Error; failure?: Error; closed: boolean } = { closed: false };
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			let conflicted = false;
			return {
				...lock,
				run: (use, signal) =>
					lock.run(async (scope) => {
						try {
							return await use(scope);
						} catch (error) {
							if (path === target && Error.isError(error)) {
								observed.failure = error;
								if (predecessorConflict(error, kind)) {
									observed.primary = error;
								} else if (error instanceof AtomicFileError && error.cause instanceof AggregateError) {
									const errors: readonly unknown[] = error.cause.errors;
									const [primary] = errors;
									if (primary instanceof AtomicFileError && predecessorConflict(primary.cause, kind)) {
										observed.primary = primary.cause;
									}
								}
								if (observed.primary) {
									conflicted = true;
									void scope.track(async () => {
										entered.resolve();
										await release.promise;
									});
								}
							}
							throw error;
						}
					}, signal),
				close: async () => {
					await lock.close();
					if (conflicted) {
						observed.closed = true;
						if (secondary) {
							throw errorCause(secondary);
						}
					}
				},
			};
		},
	};
	return { locks, observed, entered: entered.promise, release: release.resolve };
}

const corruptions = [
	{ corruption: "json", encode: () => "{" },
	{
		corruption: "unproven-commit",
		encode: (record: Readonly<Awaited<ReturnType<typeof storedAttempt>>>) =>
			JSON.stringify({ ...record, state: "committed" }),
	},
] as const;

const successors = [
	{ kind: "checkout", conflict: new BindingCheckoutConflictError("binding") },
	{ kind: "publish", conflict: new PublicationConflictError("generation") },
] as const;

const draftSuccessors = successors.map(({ kind, conflict }) => ({
	kind,
	conflict,
	loserState: kind === "checkout" ? "reserved" : "capturing",
}));

function differentRequestDigest(digest: string): string {
	return digest === "a".repeat(64) ? "b".repeat(64) : "a".repeat(64);
}

async function commitmentMismatch(root: StoreRoot, kind: MutationKind, damage: string) {
	const source = await checkoutSource(root);
	const head = source.second.version.ref.version;
	const first = mutationAttempt(root, source, {
		kind: "publish",
		consumerId: "first",
		head,
		notification: "noop",
		options: unfinishedJournal(),
	});
	await first.run();
	const original = await storedAttempt(root, first);
	if (original.kind !== "publish") {
		throw new Error("Expected publication evidence");
	}
	const damaged = decodePublicationRecord(
		damage === "digest"
			? { ...original, requestDigest: differentRequestDigest(original.requestDigest) }
			: {
					...original,
					result: { ...original.result, version: { ...original.result.version, title: "Mismatched title" } },
				},
		first.operation,
		root.modelLimits,
	);
	const text = JSON.stringify(damaged);
	const manifest = await manifestText(root, source.binding);
	await writeFile(root.operationPaths(first.operation).record, text);
	const second = mutationAttempt(root, source, {
		kind,
		consumerId: "second",
		head: head + 1,
		notification: "noop",
		appData: false,
	});
	const observed = await Promise.allSettled([second.run()]);
	const loser = await storedAttempt(root, second);
	return {
		actual: {
			observed,
			manifest: await manifestText(root, source.binding),
			evidence: await readFile(root.operationPaths(first.operation).record, "utf8"),
			loserState: loser.state,
		},
		expected: {
			observed: [
				{
					status: "rejected",
					reason: new StorageRecordError(
						"publication commit",
						new InputValidationError("Manifest and reserved operation disagree"),
					),
				},
			],
			manifest,
			evidence: text,
			loserState: kind === "checkout" ? "reserved" : "capturing",
		},
	};
}

async function continuationRead(root: StoreRoot, kind: MutationKind, damage: string) {
	const source = await checkoutSource(root);
	const head = source.second.version.ref.version;
	const journal = interruptedDraftJournal(root);
	const first = mutationAttempt(root, source, {
		kind: "publish",
		consumerId: "first",
		head,
		notification: "noop",
		source: "draft",
		options: journal.options,
	});
	const committed = await first.run();
	const path = root.operationPaths(first.operation).record;
	const canonical = await readFile(path, "utf8");
	const captured = decodeStoredPublicationRecord(JSON.parse(canonical), first.operation, root.modelLimits);
	const manifest = await manifestText(root, source.binding);
	const unavailable = new Error("Captured continuation read unavailable");
	let continuation: string | Error = unavailable;
	let failure: Error = new AtomicFileError("io", path, { cause: unavailable });
	if (damage === "mismatch") {
		continuation = JSON.stringify(mismatchingContinuation(root, captured));
		failure = new StorageRecordError(
			"publication operation",
			new InputValidationError("Publication evidence disagrees with its original reservation or captured inventory"),
		);
	} else if (damage === "malformed") {
		continuation = "{}";
		failure = publicationRecordFailure(root, first.operation, {});
	}
	const second = mutationAttempt(root, source, {
		kind,
		consumerId: "second",
		head: head + 1,
		notification: "noop",
		appData: false,
	});
	const reads = continuationReads(path, journal.reservation(), continuation);
	let observed: readonly PromiseSettledResult<CommittedCheckout | CommittedPublication>[] = [];
	const identity: { cause?: unknown } = {};
	try {
		observed = await Promise.allSettled([second.run()]);
		const [outcome] = observed;
		if (damage === "unavailable" && outcome?.status === "rejected" && outcome.reason instanceof AtomicFileError) {
			identity.cause = outcome.reason.cause;
		}
	} finally {
		reads.restore();
	}
	const loser = await storedAttempt(root, second);
	return {
		actual: {
			observed,
			reads: reads.reads,
			manifest: await manifestText(root, source.binding),
			evidence: await readFile(path, "utf8"),
			loserState: loser.state,
			replay: await first.run(),
		},
		expected: {
			observed: [{ status: "rejected", reason: failure }],
			reads: [journal.reservation(), typeof continuation === "string" ? continuation : "unavailable"],
			manifest,
			evidence: canonical,
			loserState: kind === "checkout" ? "reserved" : "capturing",
			replay: committed,
		},
		actualCause: identity.cause,
		expectedCause: damage === "unavailable" ? unavailable : undefined,
	};
}

async function conflictCleanup(root: StoreRoot, kind: MutationKind, cleanup: string) {
	const source = await checkoutSource(root);
	const head = source.second.version.ref.version;
	const first = mutationAttempt(root, source, { kind: "checkout", consumerId: "first", head, notification: "noop" });
	const committed = await first.run();
	const original = await storedAttempt(root, first);
	const manifest = await manifestText(root, source.binding);
	const secondary = new Error("Independent cleanup failure after native release");
	const bindingLock = join(root.paths.locks, `binding-${source.binding.id}.lock`);
	const namespaceLock = join(root.paths.locks, "operations.lock");
	const artefactLock = root.artefactPaths(source.binding.artefactId).lock;
	const target = kind === "checkout" ? bindingLock : artefactLock;
	const cleanupLocks = conflictCleanupLocks(root, target, kind, cleanup === "lock-close" ? secondary : undefined);
	const admitted = await StoreRoot.open(root.path, { locks: cleanupLocks.locks });
	const unlink = {
		...nodeAtomicFileIo,
		unlink: async (path: string) => {
			await nodeAtomicFileIo.unlink(path);
			throw secondary;
		},
	};
	const second = mutationAttempt(admitted, source, {
		kind,
		consumerId: "second",
		head,
		notification: "noop",
		...(cleanup === "temporary-unlink"
			? { options: kind === "checkout" ? { recordIo: unlink } : { manifestIo: unlink } }
			: {}),
	});
	const pending = second.run();
	const settled = Promise.allSettled([pending]);
	try {
		await Promise.race([cleanupLocks.entered, pending]);
		const drainage = {
			closed: cleanupLocks.observed.closed,
			namespace: await root.locks.probe(namespaceLock),
			binding: await root.locks.probe(bindingLock),
			...(kind === "publish" ? { artefact: await root.locks.probe(artefactLock) } : {}),
		};
		cleanupLocks.release();
		const [outcome] = await settled;
		const { primary, failure } = cleanupLocks.observed;
		if (!primary || !failure || outcome?.status !== "rejected" || !(outcome.reason instanceof Error)) {
			throw new Error("Expected the real predecessor conflict and cleanup failure");
		}
		const evidence = (() => {
			if (cleanup === "lock-close") {
				const expectedFailure = new AggregateError(
					[primary, secondary],
					kind === "checkout" ? "Checkout and lock release failed" : "Publication and lock release failed",
					{ cause: primary },
				);
				if (!(outcome.reason instanceof AggregateError)) {
					throw new Error("Expected conflict and lock cleanup aggregate");
				}
				const errors: readonly unknown[] = outcome.reason.errors;
				const [actualPrimary, actualSecondary] = errors;
				return {
					expectedFailure,
					actualPrimary,
					actualSecondary,
					actualTop: failure,
					expectedTop: primary,
					actualCause: outcome.reason.cause,
					expectedCause: primary,
				};
			}
			const destination =
				kind === "checkout"
					? admitted.operationPaths(second.operation).record
					: join(admitted.artefactPaths(source.binding.artefactId).directory, "manifest.json");
			const atomicPrimary = new AtomicFileError("io", destination, { cause: primary });
			const combined = new AggregateError([atomicPrimary, secondary], "Atomic file cleanup failed");
			const expectedFailure = new AtomicFileError("io", destination, { cause: combined });
			if (!(failure.cause instanceof AggregateError)) {
				throw new Error("Expected atomic cleanup aggregate");
			}
			const errors: readonly unknown[] = failure.cause.errors;
			const [wrapped, independent] = errors;
			if (!(wrapped instanceof AtomicFileError)) {
				throw new Error("Expected wrapped primary conflict");
			}
			return {
				expectedFailure,
				actualPrimary: wrapped.cause,
				actualSecondary: independent,
				actualTop: outcome.reason,
				expectedTop: failure,
				actualCause: outcome.reason.cause,
				expectedCause: failure.cause,
			};
		})();
		expect(outcome.reason).toStrictEqual(evidence.expectedFailure);
		expect(evidence.actualPrimary).toBe(primary);
		expect(evidence.actualSecondary).toBe(secondary);
		expect(evidence.actualTop).toBe(evidence.expectedTop);
		expect(evidence.actualCause).toBe(evidence.expectedCause);
		const paths = [
			namespaceLock,
			bindingLock,
			admitted.operationPaths(second.operation).lock,
			...(kind === "publish" ? [artefactLock] : []),
		];
		const reacquired = await Promise.all(
			paths.map(async (path) => {
				const lock = await root.locks.acquire(path);
				try {
					const state = await lock.run(() => root.locks.probe(path));
					return { path, state };
				} finally {
					await lock.close();
				}
			}),
		);
		const loser = await storedAttempt(admitted, second);
		return {
			primary,
			actual: {
				drainage,
				closed: cleanupLocks.observed.closed,
				reacquired,
				loserState: loser.state,
				original: await storedAttempt(root, first),
				manifest: await manifestText(root, source.binding),
				replay: await first.run(),
			},
			expected: {
				drainage: {
					closed: false,
					namespace: "held",
					binding: "held",
					...(kind === "publish" ? { artefact: "held" } : {}),
				},
				closed: true,
				reacquired: paths.map((path) => ({ path, state: "held" })),
				loserState: kind === "checkout" ? "reserved" : "capturing",
				original,
				manifest,
				replay: committed,
			},
		};
	} finally {
		cleanupLocks.release();
		await settled;
		await admitted.close();
	}
}

describe("predecessor commitment proof mismatches", () => {
	it.each(successors.flatMap(({ kind }) => ["digest", "version-title"].map((damage) => ({ kind, damage }))))(
		"rejects a manifest member with wrong $damage before $kind",
		async ({ kind, damage }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await commitmentMismatch(root, kind, damage);
				expect(actual).toStrictEqual(expected);
			});
		},
	);
});

describe("omitted application data setting", () => {
	it.each(["files", "draft"] as const)(
		"rejects %s publication with mismatched predecessor evidence before reserving the operation",
		async (publicationSource) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const head = source.second.version.ref.version;
				const first = mutationAttempt(root, source, {
					kind: "publish",
					consumerId: "first",
					head,
					notification: "noop",
					appData: true,
				});
				await first.run();
				const original = await storedAttempt(root, first);
				const path = root.operationPaths(first.operation).record;
				const damaged = JSON.stringify({
					...original,
					requestDigest: differentRequestDigest(original.requestDigest),
				});
				await writeFile(path, damaged);
				const manifest = await manifestText(root, source.binding);
				const operations = await readdir(root.paths.operations);
				const second = mutationAttempt(root, source, {
					kind: "publish",
					consumerId: "second",
					head: head + 1,
					notification: "noop",
					source: publicationSource,
				});
				await expect(second.run()).rejects.toStrictEqual(
					new StorageRecordError(
						"publication commit",
						new InputValidationError("Manifest and reserved operation disagree"),
					),
				);
				const remainingOperations = await readdir(root.paths.operations);
				expect({
					manifest: await manifestText(root, source.binding),
					evidence: await readFile(path, "utf8"),
					operations: remainingOperations.toSorted(),
				}).toStrictEqual({ manifest, evidence: damaged, operations: operations.toSorted() });
			});
		},
	);
});

describe("checked captured-continuation reads", () => {
	it.each(
		successors.flatMap(({ kind }) => ["mismatch", "malformed", "unavailable"].map((damage) => ({ kind, damage }))),
	)("rejects $damage captured continuation before $kind", async ({ kind, damage }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected, actualCause, expectedCause } = await continuationRead(root, kind, damage);
			expect(actual).toStrictEqual(expected);
			expect(actualCause).toBe(expectedCause);
		});
	});
});

describe("draft predecessor continuation", () => {
	it.each(successors)(
		"excludes $kind using the captured continuation of an unfinished draft publication",
		async ({ kind, conflict }) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const head = source.second.version.ref.version;
				const first = mutationAttempt(root, source, {
					kind: "publish",
					consumerId: "first",
					head,
					notification: "noop",
					source: "draft",
					options: unfinishedJournal(),
				});
				const committed = await first.run();
				const original = await storedAttempt(root, first);
				const second = mutationAttempt(root, source, {
					kind,
					consumerId: "second",
					head: head + 1,
					notification: "noop",
				});
				expect({
					journalState: original.state,
					capturedDraft: "draftSource" in original,
					observed: await Promise.allSettled([second.run()]),
					replay: await first.run(),
				}).toStrictEqual({
					journalState: "capturing",
					capturedDraft: true,
					observed: [{ status: "rejected", reason: conflict }],
					replay: committed,
				});
			});
		},
	);

	it.each(draftSuccessors)(
		"rejects $kind when a manifest member has lost its captured draft continuation",
		async ({ kind, loserState }) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const head = source.second.version.ref.version;
				const journal = interruptedDraftJournal(root);
				const first = mutationAttempt(root, source, {
					kind: "publish",
					consumerId: "first",
					head,
					notification: "noop",
					source: "draft",
					options: journal.options,
				});
				await first.run();
				const reservation = journal.reservation();
				const manifest = await manifestText(root, source.binding);
				await writeFile(root.operationPaths(first.operation).record, reservation);
				const second = mutationAttempt(root, source, {
					kind,
					consumerId: "second",
					head: head + 1,
					notification: "noop",
					appData: false,
				});
				const observed = await Promise.allSettled([second.run()]);
				const loser = await storedAttempt(root, second);
				expect({
					observed,
					manifest: await manifestText(root, source.binding),
					evidence: await readFile(root.operationPaths(first.operation).record, "utf8"),
					loserState: loser.state,
				}).toStrictEqual({
					observed: [
						{
							status: "rejected",
							reason: new StorageRecordError(
								"publication commit",
								new InputValidationError("Manifest member lacks captured operation evidence"),
							),
						},
					],
					manifest,
					evidence: reservation,
					loserState,
				});
			});
		},
	);
});

describe("predecessor conflict cleanup", () => {
	it.each(
		successors.flatMap(({ kind, conflict }) =>
			["lock-close", "temporary-unlink"].map((cleanup) => ({ kind, conflict, cleanup })),
		),
	)(
		"preserves the real $kind conflict with independent $cleanup failure after draining",
		async ({ kind, conflict, cleanup }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected, primary } = await conflictCleanup(root, kind, cleanup);
				expect(actual).toStrictEqual(expected);
				expect(primary).toStrictEqual(conflict);
			});
		},
	);
});

describe("canonical predecessor evidence", () => {
	it.each(successors)(
		"excludes $kind when a publication manifest committed before journal completion",
		async ({ kind, conflict }) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const head = source.second.version.ref.version;
				const first = mutationAttempt(root, source, {
					kind: "publish",
					consumerId: "first",
					head,
					notification: "noop",
					options: unfinishedJournal(),
				});
				const committed = await first.run();
				const original = await storedAttempt(root, first);
				const second = mutationAttempt(root, source, {
					kind,
					consumerId: "second",
					head: head + 1,
					notification: "noop",
				});
				expect({
					journalState: original.state,
					observed: await Promise.allSettled([second.run()]),
					replay: await first.run(),
				}).toStrictEqual({
					journalState: "capturing",
					observed: [{ status: "rejected", reason: conflict }],
					replay: committed,
				});
			});
		},
	);

	it.each(successors)("rechecks branch eligibility for $kind after staging", async ({ kind, conflict }) => {
		await withReferenceStore(async (root) => {
			const { actual, committed } = await activatedAtCommit(root, kind);
			expect(actual).toStrictEqual({ observed: [{ status: "rejected", reason: conflict }], replay: committed });
		});
	});

	it.each(orders)("serialises $secondKind against the native $firstKind commit fence", async (order) => {
		await withReferenceStore(async (root) => {
			const { actual, committed } = await nativeCompetition(root, order);
			expect(actual).toStrictEqual({ observed: [{ status: "rejected", reason: order.conflict }], replay: committed });
		});
	});

	it.each(
		successors.flatMap(({ kind }) => corruptions.map(({ corruption, encode }) => ({ kind, corruption, encode }))),
	)("rejects $corruption evidence before $kind", async ({ kind, encode }) => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const head = source.second.version.ref.version;
			const first = mutationAttempt(root, source, {
				kind: "publish",
				consumerId: "first",
				head,
				notification: "noop",
				options: {
					rename: () => {
						throw new Error("Controlled precommit failure");
					},
				},
			});
			await expect(first.run()).rejects.toBeInstanceOf(AtomicFileError);
			const original = await storedAttempt(root, first);
			await writeFile(root.operationPaths(first.operation).record, encode(original));
			const second = mutationAttempt(root, source, { kind, consumerId: "second", head, notification: "noop" });
			await expect(second.run()).rejects.toBeInstanceOf(StorageRecordError);
		});
	});
});

describe.each(["inactive", "unrelated", "reservation", "generation"] as const)(
	"predecessor exclusion %s control",
	(control) => {
		it.each(orders)("allows $secondKind after $firstKind without a competing commit", async (order) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await allowedSuccessor(root, order, control);
				expect(actual).toStrictEqual(expected);
			});
		});
	},
);

describe("identical operation IDs across consumers", () => {
	it.each(orders)(
		"excludes $secondKind after $firstKind with the same operation ID and a different consumer",
		async ({ firstKind, secondKind, advance, conflict }) => {
			await withReferenceStore(async (firstRoot) => {
				const source = await checkoutSource(firstRoot);
				const secondRoot = await StoreRoot.open(firstRoot.path);
				try {
					const head = source.second.version.ref.version;
					const operationId = newOperationId();
					const first = mutationAttempt(firstRoot, source, {
						kind: firstKind,
						consumerId: "first",
						operationId,
						head,
						notification: "noop",
					});
					const committed = await first.run();
					const second = mutationAttempt(secondRoot, source, {
						kind: secondKind,
						consumerId: "second",
						operationId,
						head: head + advance,
						notification: "noop",
					});
					expect({
						operationIds: [first.operation.operationId, second.operation.operationId],
						consumerIds: [first.operation.consumerId, second.operation.consumerId],
						result: await Promise.allSettled([second.run()]),
						predecessor: second.gate.validate(second.gate.origin),
						replay: await first.run(),
					}).toStrictEqual({
						operationIds: [operationId, operationId],
						consumerIds: ["first", "second"],
						result: [{ status: "rejected", reason: conflict }],
						predecessor: source.binding,
						replay: committed,
					});
				} finally {
					await secondRoot.close();
				}
			});
		},
	);
});

describe.each(["noop", "throw"] as const)("committed predecessors with %s notification", (notification) => {
	it.each(orders)(
		"excludes $secondKind after $firstKind from an independent consumer",
		async ({ firstKind, secondKind, advance, conflict }) => {
			await withReferenceStore(async (firstRoot) => {
				const source = await checkoutSource(firstRoot);
				const secondRoot = await StoreRoot.open(firstRoot.path);
				try {
					const head = source.second.version.ref.version;
					const first = mutationAttempt(firstRoot, source, {
						kind: firstKind,
						consumerId: "first",
						head,
						notification,
					});
					const committed = await first.run();
					const second = mutationAttempt(secondRoot, source, {
						kind: secondKind,
						consumerId: "second",
						head: head + advance,
						notification,
					});
					const observed = await Promise.allSettled([second.run()]);
					expect({
						result: observed,
						predecessor: second.gate.validate(second.gate.origin),
						replay: await first.run(),
					}).toStrictEqual({
						result: [{ status: "rejected", reason: conflict }],
						predecessor: source.binding,
						replay: committed,
					});
				} finally {
					await secondRoot.close();
				}
			});
		},
	);
});
