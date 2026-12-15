import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { VersionRef, OperationId } from "../../src/api/types.ts";
import { CopyAttachmentConflictError, ownCopyAttachment } from "../../src/domain/copy-attachment.ts";
import type { CopyAttachmentRequest } from "../../src/domain/copy-attachment.ts";
import type { AttachmentOrigin } from "../../src/domain/reference-attachment.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { observeAttachments, replaceAttachment, attachmentEvidence } from "./attachment-evidence.ts";
import {
	createEvidence,
	corruptCreateRecord,
	createInput,
	CreateProtocol,
	draftTree,
} from "./binding-create-fixtures.ts";
import { copyInput, rejectNamespaceLocks } from "./copy-attachment-fixtures.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { attachmentSource } from "./reference-attachment-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

type Change = "ref" | "feedback" | "workspace" | "reference" | "create" | "publish";
type IncomingFailure = "ordinary" | "older-recovery" | "older-conflict";
type Invocation = "awaited" | "detached";
interface CopyCall {
	readonly operationId: OperationId;
	readonly origin: AttachmentOrigin;
	readonly workspaceId: string;
	readonly request: CopyAttachmentRequest;
}

async function captureFailure(pending: Promise<unknown>): Promise<Error> {
	try {
		await pending;
	} catch (error) {
		return errorCause(error);
	}
	throw new Error("Expected COPY failure");
}

function invoke(root: StoreRoot, attachments: CopyAttachments, input: CopyCall, mode: Invocation): Promise<unknown> {
	return root.run<unknown>((scope) => {
		const pending = attachments.attach(input, scope);
		void Promise.allSettled([pending]);
		return mode === "awaited" ? pending : Promise.resolve("callback returned");
	});
}

async function prepare(root: StoreRoot, change: Change) {
	const source = await attachmentSource(root);
	const original: CopyCall = {
		...copyInput(source.first.version.ref),
		origin: { sessionId: "session", consumerId: "consumer", anchorEntryId: "anchor" },
	};
	const creates = new BindingCreates(root, new CreateProtocol());
	const copies = new CopyAttachments(root, new CreateProtocol());
	const publish = nextPublication(publicationInput(), source.second);
	const publicationGate = new PublicationProtocol();
	publicationGate.binding = source.second.successorBinding;
	const stores = {
		ref: () => root.run((scope) => copies.attach(original, scope)),
		feedback: () => root.run((scope) => copies.attach(original, scope)),
		workspace: () => root.run((scope) => copies.attach(original, scope)),
		reference: () =>
			root.run((scope) =>
				new ReferenceAttachments(root, { validate: () => true, consume: () => {} }).attach(
					{
						...original,
						request: { ...original.request, mode: "reference" },
					},
					scope,
				),
			),
		create: () =>
			root.run((scope) =>
				creates.create({ ...createInput(), operationId: original.operationId, origin: original.origin }, scope),
			),
		publish: () =>
			root.run((scope) =>
				new Publications(root, publicationGate).publish(
					{
						...publish,
						operationId: original.operationId,
						request: { ...publish.request, base_version: source.second.version.ref.version },
					},
					scope,
				),
			),
	};
	await stores[change]();
	const inputs: Readonly<Record<Change, CopyCall>> = {
		ref: { ...original, request: { ...original.request, ref: source.second.version.ref } },
		feedback: { ...original, request: { ...original.request, feedback: "consumer" } },
		workspace: { ...original, workspaceId: "different-workspace" },
		reference: original,
		create: original,
		publish: original,
	};
	const { operation } = ownCopyAttachment(original, root.identity.storageId);
	return {
		input: inputs[change],
		operation,
		ref: source.first.version.ref,
	};
}

async function incomingFailure(
	root: StoreRoot,
	input: CopyCall,
	operation: OperationKey,
	kind: IncomingFailure,
): Promise<Error> {
	if (kind === "ordinary") {
		return new Error("Current namespace acquisition failed", { cause: new Error("Native acquisition context") });
	}
	if (kind === "older-recovery") {
		const original = attachmentEvidence(root, operation);
		corruptCreateRecord(root, operation);
		try {
			const failure = await captureFailure(
				root.run((scope) => new CopyAttachments(root, new CreateProtocol()).attach(input, scope)),
			);
			if (!(failure instanceof AggregateError)) {
				throw new Error("Expected genuine earlier COPY recovery failure", { cause: failure });
			}
			return failure;
		} finally {
			replaceAttachment(root, operation, original);
		}
	}
	const failure = await captureFailure(
		root.run((scope) =>
			new CopyAttachments(root, new CreateProtocol()).attach(
				{
					...input,
					workspaceId: `${input.workspaceId}-earlier`,
				},
				scope,
			),
		),
	);
	if (!(failure instanceof CopyAttachmentConflictError)) {
		throw new Error("Expected genuine earlier COPY conflict", { cause: failure });
	}
	return failure;
}

async function conflictFacts(pending: Promise<unknown>, incoming: Readonly<Error>) {
	try {
		return { status: "fulfilled", value: await pending };
	} catch (error) {
		let conflict = false;
		try {
			conflict = Error.isError(error) && error instanceof CopyAttachmentConflictError;
		} catch {
			conflict = false;
		}
		return {
			status: "rejected",
			conflict,
			kind: conflict && error instanceof CopyAttachmentConflictError ? error.kind : undefined,
			fresh: error !== incoming,
			cause: Error.isError(error) && error.cause === incoming,
		};
	}
}

async function snapshot(root: StoreRoot, operation: OperationKey, ref: VersionRef) {
	return {
		record: createEvidence(root, operation),
		drafts: await draftTree(root.paths.drafts),
		source: await root.run((scope) => root.publications(scope).publishedReference(ref)),
	};
}

function nativeConflictCleanup(
	root: StoreRoot,
	operation: OperationKey,
	synchronous: boolean,
	incoming?: Readonly<Error>,
) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const nested = new Error("Native cleanup context");
	const cleanup = new Error("Native namespace close reported failure", { cause: nested });
	const target = join(root.paths.locks, "operations.lock");
	const observed: { conflict?: Error; closes: number } = { closes: 0 };
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== target) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: async (use, signal) => {
					try {
						return await lock.run(async (scope) => {
							if (incoming) {
								throw errorCause(incoming);
							}
							try {
								return await use(scope);
							} catch (error) {
								observed.conflict = errorCause(error);
								throw errorCause(error);
							}
						}, signal);
					} finally {
						entered.resolve();
						await release.promise;
						await lock.close();
						observed.closes += 1;
						if (!incoming) {
							corruptCreateRecord(root, operation);
						}
					}
				},
				close: () => {
					if (synchronous) {
						throw cleanup;
					}
					return Promise.reject(cleanup);
				},
			};
		},
	};
	return { locks, entered: entered.promise, release: release.resolve, observed, cleanup, nested, target };
}

async function cleanupFacts(
	pending: Promise<unknown>,
	conflict: Readonly<Error> | undefined,
	cleanup: Readonly<Error>,
) {
	const error = await captureFailure(pending);
	if (!(error instanceof AggregateError)) {
		return { aggregate: false };
	}
	const errors: readonly unknown[] = error.errors;
	return {
		aggregate: true,
		primary: error.cause === conflict,
		first: errors[0] === conflict,
		cleanup: errors[1] === cleanup,
		count: errors.length,
	};
}

async function conflictCleanupCauseFacts(
	pending: Promise<unknown>,
	incoming: Readonly<Error>,
	cleanup: Readonly<Error>,
) {
	const error = await captureFailure(pending);
	const current = error instanceof AggregateError ? error.cause : error;
	if (!(current instanceof CopyAttachmentConflictError) || !(current.cause instanceof AggregateError)) {
		return { conflict: false };
	}
	const failures: readonly unknown[] = current.cause.errors;
	return {
		conflict: true,
		kind: current.kind,
		fresh: current !== incoming,
		primary: current.cause.cause === incoming,
		first: failures[0] === incoming,
		cleanup: failures[1] === cleanup,
		count: failures.length,
	};
}

describe("copy attachment authoritative recovery conflicts", () => {
	it.each(
		(["ref", "feedback", "workspace", "reference", "create", "publish"] as const).flatMap((change) =>
			(["ordinary", "older-recovery", "older-conflict"] as const).flatMap((kind) =>
				(["awaited", "detached"] as const).map((mode) => ({ change, kind, mode })),
			),
		),
	)("classifies $change reuse after $kind acquisition failure for $mode work", async ({ change, kind, mode }) => {
		await withReferenceStore(async (root) => {
			const prepared = await prepare(root, change);
			const incoming = await incomingFailure(root, prepared.input, prepared.operation, kind);
			const before = await snapshot(root, prepared.operation, prepared.ref);
			const admitted = await StoreRoot.open(root.path, { locks: rejectNamespaceLocks(root, incoming) });
			const reads = vi.fn<() => void>();
			observeAttachments(admitted, { beforeRead: reads });
			const gate = new CreateProtocol();
			try {
				const outcome = await conflictFacts(
					invoke(admitted, new CopyAttachments(admitted, gate), prepared.input, mode),
					incoming,
				);
				expect({
					outcome,
					reads: reads.mock.calls.length,
					consumed: gate.consumed,
					after: await snapshot(root, prepared.operation, prepared.ref),
				}).toStrictEqual({
					outcome: { status: "rejected", conflict: true, kind: "operation", fresh: true, cause: true },
					reads: 1,
					consumed: [],
					after: before,
				});
			} finally {
				await admitted.close();
			}
		});
	});

	it.each(
		[false, true].flatMap((synchronous) => (["awaited", "detached"] as const).map((mode) => ({ synchronous, mode }))),
	)(
		"keeps the current conflict and cleanup without reinspection (sync: $synchronous, $mode)",
		async ({ synchronous, mode }) => {
			await withReferenceStore(async (root) => {
				const prepared = await prepare(root, "workspace");
				const before = await snapshot(root, prepared.operation, prepared.ref);
				const original = attachmentEvidence(root, prepared.operation);
				const fault = nativeConflictCleanup(root, prepared.operation, synchronous);
				const admitted = await StoreRoot.open(root.path, { locks: fault.locks });
				const reads = vi.fn<() => void>();
				observeAttachments(admitted, { beforeRead: reads });
				const gate = new CreateProtocol();
				const pending = invoke(admitted, new CopyAttachments(admitted, gate), prepared.input, mode);
				void Promise.allSettled([pending]);
				try {
					await fault.entered;
					const beforeRelease = {
						reads: reads.mock.calls.length,
						conflict: fault.observed.conflict instanceof CopyAttachmentConflictError,
						closes: fault.observed.closes,
						lock: await root.locks.probe(fault.target),
					};
					fault.release();
					const outcome = await cleanupFacts(pending, fault.observed.conflict, fault.cleanup);
					replaceAttachment(root, prepared.operation, original);
					expect({
						beforeRelease,
						outcome,
						reads: reads.mock.calls.length,
						consumed: gate.consumed,
						closes: fault.observed.closes,
						cleanupCause: fault.cleanup.cause === fault.nested,
						lock: await root.locks.probe(fault.target),
						after: await snapshot(root, prepared.operation, prepared.ref),
					}).toStrictEqual({
						beforeRelease: { reads: 1, conflict: true, closes: 0, lock: "held" },
						outcome: { aggregate: true, primary: true, first: true, cleanup: true, count: 2 },
						reads: 1,
						consumed: [],
						closes: 1,
						cleanupCause: true,
						lock: "free",
						after: before,
					});
				} finally {
					fault.release();
					await Promise.allSettled([pending]);

					replaceAttachment(root, prepared.operation, original);
					await admitted.close();
				}
			});
		},
	);

	it.each(
		[false, true].flatMap((synchronous) => (["awaited", "detached"] as const).map((mode) => ({ synchronous, mode }))),
	)(
		"causes the exact older provider failure and cleanup with a fresh conflict (sync: $synchronous, $mode)",
		async ({ synchronous, mode }) => {
			await withReferenceStore(async (root) => {
				const prepared = await prepare(root, "workspace");
				const incoming = await incomingFailure(root, prepared.input, prepared.operation, "older-conflict");
				const before = await snapshot(root, prepared.operation, prepared.ref);
				const fault = nativeConflictCleanup(root, prepared.operation, synchronous, incoming);
				const admitted = await StoreRoot.open(root.path, { locks: fault.locks });
				const reads = vi.fn<() => void>();
				observeAttachments(admitted, { beforeRead: reads });
				const gate = new CreateProtocol();
				const pending = invoke(admitted, new CopyAttachments(admitted, gate), prepared.input, mode);
				void Promise.allSettled([pending]);
				try {
					await fault.entered;
					const beforeRelease = {
						reads: reads.mock.calls.length,
						closes: fault.observed.closes,
						lock: await root.locks.probe(fault.target),
					};
					fault.release();
					const outcome = await conflictCleanupCauseFacts(pending, incoming, fault.cleanup);
					expect({
						beforeRelease,
						outcome,
						reads: reads.mock.calls.length,
						consumed: gate.consumed,
						closes: fault.observed.closes,
						lock: await root.locks.probe(fault.target),
						cleanupCause: fault.cleanup.cause === fault.nested,
						after: await snapshot(root, prepared.operation, prepared.ref),
					}).toStrictEqual({
						beforeRelease: { reads: 0, closes: 0, lock: "held" },
						outcome: {
							conflict: true,
							kind: "operation",
							fresh: true,
							primary: true,
							first: true,
							cleanup: true,
							count: 2,
						},
						reads: 1,
						consumed: [],
						closes: 1,
						lock: "free",
						cleanupCause: true,
						after: before,
					});
				} finally {
					fault.release();
					await Promise.allSettled([pending]);

					await admitted.close();
				}
			});
		},
	);
});
