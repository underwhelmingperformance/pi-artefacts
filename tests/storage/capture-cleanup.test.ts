import { strict as assert } from "node:assert";
import { Buffer } from "node:buffer";
import { fork } from "node:child_process";
import { once } from "node:events";
import { link, mkdir, readFile, readdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import pMap from "p-map";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { Scope, VersionRef } from "../../src/api/types.ts";
import type { CaptureCleanupPlan } from "../../src/domain/capture-cleanup.ts";
import { CopyAttachmentConflictError, ownCopyAttachment } from "../../src/domain/copy-attachment.ts";
import { FILE_PATH_LIMITS } from "../../src/domain/file-path.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ownPublication } from "../../src/domain/publication.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { AuthoringService } from "../../src/service/authoring-service.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { CataloguePage, readCatalogue } from "../../src/storage/artefact-catalogue.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import {
	CaptureCleanupBirthTimeUnavailableError,
	nodeCaptureCleanupBirthTime,
	requireCaptureCleanupBirthTime,
} from "../../src/storage/capture-cleanup-birth-time.ts";
import { nodeCaptureCleanupTreeIo } from "../../src/storage/capture-cleanup-tree.ts";
import type { CaptureCleanupTreeIo } from "../../src/storage/capture-cleanup-tree.ts";
import {
	CaptureCleanup,
	CaptureCleanupConflictError,
	CaptureCleanupRecordLimitError,
} from "../../src/storage/capture-cleanup.ts";
import type { CaptureCleanupOutcome } from "../../src/storage/capture-cleanup.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { errorCause, LockCancelledError } from "../../src/storage/errors.ts";
import { nodeKernelLockIo } from "../../src/storage/kernel-lock-io.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { PublishedReads } from "../../src/storage/published-reads.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { withClosedHandle } from "../../src/storage/sealed-tree-io.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createTestProcess } from "../harness/process.ts";
import { replaceAttachment } from "./attachment-evidence.ts";
import { createEvidence, draftTree } from "./binding-create-fixtures.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { draftCopyGate, draftCopyRecord, draftCopySource } from "./draft-copy-fixtures.ts";
import { pendingLockDelay } from "./kernel-lock-io-fixtures.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { attachmentInput, attachmentSource } from "./reference-attachment-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

async function seedRetiredCopy(root: StoreRoot, extraAsset?: string) {
	const { input, original } = await draftCopySource(root);
	if (extraAsset !== undefined) {
		await writeFile(join(original.binding.draft.directory, "assets", extraAsset), "extra asset");
	}
	const gate = draftCopyGate();
	const copies = new CopyAttachments(root, gate);
	const copied = await root.run((scope) => copies.attachDraft(input, scope));
	const copy = await draftCopyRecord(root, input);
	const target = copy.operation;
	const operation = { ...target, operationId: newOperationId() };
	const { capture } = root.operationPaths(target);
	return { input, original, gate, copies, copied, copy, candidate: { operation, target }, capture };
}

async function retiredCopy(root: StoreRoot, extraAsset?: string) {
	const retired = await seedRetiredCopy(root, extraAsset);
	const seal = join(retired.capture, "sealed.json");
	try {
		await requireCaptureCleanupBirthTime(nodeCaptureCleanupBirthTime, root.path);
		const byPath = await requireCaptureCleanupBirthTime(nodeCaptureCleanupBirthTime, seal);
		const handle = await nodeCaptureCleanupTreeIo.openRead(seal);
		const byDescriptor = await withClosedHandle(handle, () =>
			requireCaptureCleanupBirthTime(nodeCaptureCleanupBirthTime, seal, handle.fd),
		);
		assert.strictEqual(byPath, byDescriptor);
	} catch (error) {
		throw new Error(
			"Native capture cleanup tests require TMPDIR on a supported local filesystem with stable path and descriptor birth times",
			{ cause: error },
		);
	}
	return retired;
}

function requirePathBudget(path: string, budget: number): void {
	if (Buffer.byteLength(path) > budget) {
		throw Object.assign(new Error("Path exceeds the filesystem budget"), { code: "ENAMETOOLONG" });
	}
}

function unexpectedConfirmation(): never {
	throw new Error("Cleanup must not ask for confirmation");
}

type CancellationPhase = "confirmation" | "approval" | "commit";

function observeIntent(root: StoreRoot, before: () => void, after: () => void) {
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const queries = publications(scope);
		const install = queries.installCaptureCleanup.bind(queries);
		queries.installCaptureCleanup = async (record, authority) => {
			const result = await install(record, () => {
				authority?.();
				before();
			});
			after();
			return result;
		};
		return queries;
	});
	onTestFinished(() => {
		spy.mockRestore();
	});
}

function cancelCleanup(root: StoreRoot, phase: CancellationPhase, abort: () => void): CaptureCleanup {
	observeIntent(
		root,
		() => {
			if (phase === "approval") {
				abort();
			}
		},
		() => {
			if (phase === "commit") {
				abort();
			}
		},
	);
	return new CaptureCleanup(root);
}

function cleanupOutcome(outcome: Readonly<PromiseSettledResult<CaptureCleanupOutcome | undefined>>) {
	if (outcome.status === "rejected") {
		return { receipt: undefined, failureName: errorCause(outcome.reason).name };
	}
	return { receipt: outcome.value?.receipt, failureName: outcome.value?.failure?.name };
}

async function cleanupDeletion(root: StoreRoot, plan: CaptureCleanupPlan): Promise<"pending" | "complete" | undefined> {
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
	const record = await root.run((scope) => namespace.read(plan.operation, scope));
	if (!record) {
		return undefined;
	}
	assert.ok(record.kind === "capture-cleanup");
	return record.deletion;
}

function failUnlink(root: StoreRoot, failingName: string, failure: Readonly<Error>): CaptureCleanup {
	return new CaptureCleanup(root, {
		treeIo: {
			...nodeCaptureCleanupTreeIo,
			unlink: async (path) => {
				if (basename(path) === failingName) {
					throw errorCause(failure);
				}
				await nodeCaptureCleanupTreeIo.unlink(path);
			},
		},
	});
}

async function prepareQuarantinedReplay(root: StoreRoot, plan: CaptureCleanupPlan): Promise<void> {
	const failure = new Error("Stop after partial removal");
	await expect(failUnlink(root, "index.html", failure).apply(plan, () => plan.digest)).resolves.toStrictEqual({
		receipt: { ...plan, deletion: "pending" },
		failure,
	});
}

function unavailableBirthTime(root: StoreRoot): CaptureCleanupTreeIo {
	const device: { readonly birthTime?: bigint } = {};
	return {
		...nodeCaptureCleanupTreeIo,
		birthTime: () => Promise.resolve(device.birthTime),
		stat: async (path) => {
			const stat = await nodeCaptureCleanupTreeIo.stat(path);
			return path === root.path ? Object.assign(stat, { birthtimeNs: stat.ctimeNs }) : stat;
		},
	};
}

async function capturePayloadDirectory(capture: string): Promise<string> {
	const entries = await readdir(capture);
	const names = entries.filter((name) => name !== "sealed.json");
	const [name] = names;
	assert.ok(names.length === 1 && name !== undefined);
	return join(capture, name);
}

async function captureState(capture: string) {
	const names = await readdir(capture);
	if (names.includes("files")) {
		const tree = await draftTree(join(capture, "files"));
		return { location: "live", paths: tree.map(({ path }) => path).toSorted() };
	}
	if (names.length === 1) {
		assert.deepStrictEqual(names, ["sealed.json"]);
		return { location: "absent", paths: [] };
	}
	const tree = await draftTree(await capturePayloadDirectory(capture));
	return { location: "quarantined", paths: tree.map(({ path }) => path).toSorted() };
}

async function replaceBeforeMove(source: string, original: string, relative: string): Promise<string> {
	const contents = await readFile(join(source, relative), "utf8");
	await rename(source, original);
	if (relative !== "") {
		await mkdir(source, { mode: 0o700 });
	}
	await writeFile(join(source, relative), contents, { mode: 0o600 });
	return contents;
}

async function unexpectedEntry(
	kind: "extra" | "replacement" | "symlink" | "hardlink",
	remaining: string,
	saved: string,
) {
	const contents = await readFile(remaining);
	if (kind === "extra") {
		const path = `${remaining}.extra`;
		await writeFile(path, contents, { mode: 0o600 });
		return { path, contents };
	}
	await rename(remaining, saved);
	const add = {
		replacement: () => writeFile(remaining, contents, { mode: 0o600 }),
		symlink: () => symlink(saved, remaining),
		hardlink: () => link(saved, remaining),
	};
	await add[kind]();
	return { path: remaining, contents };
}

function failNamespaceRelease(
	root: StoreRoot,
	fail: () => boolean,
	failure: Readonly<Error>,
	childFailure?: Readonly<Error>,
): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== join(root.paths.locks, "operations.lock")) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity.bind(lock) } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						try {
							return await use(scope);
						} finally {
							if (childFailure && fail()) {
								void scope.track(() => Promise.reject(errorCause(childFailure)));
							}
						}
					}, signal),
				close: async () => {
					await lock.close();
					if (fail()) {
						throw errorCause(failure);
					}
				},
			};
		},
	};
}

function pauseLockedTargetRead(root: StoreRoot, target: OperationKey) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const laterReads: string[] = [];
	let targetReads = 0;
	let drained = false;
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const queries = publications(scope);
		const read = queries.read.bind(queries);
		queries.read = async (operation) => {
			if (drained) {
				laterReads.push(operationKeyDigest(operation));
			}
			const record = await read(operation);
			if (operationKeyDigest(operation) === operationKeyDigest(target) && ++targetReads === 2) {
				entered.resolve();
				await release.promise;
				drained = true;
			}
			return record;
		};
		return queries;
	});
	onTestFinished(() => {
		spy.mockRestore();
	});
	return { entered: entered.promise, release: release.resolve, laterReads, drained: () => drained };
}

function controlCleanupTargetWait(root: StoreRoot, targetPath: string) {
	const checkpoint: { onWait?: () => void } = {};
	const targetLocks = new KernelLocks(undefined, undefined, {
		...nodeKernelLockIo,
		now: () => 0,
		delay: (milliseconds, signal) => {
			checkpoint.onWait?.();
			return pendingLockDelay(milliseconds, signal);
		},
	});
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: (path, options) => (path === targetPath ? targetLocks : root.locks).acquire(path, options),
	};
	return {
		locks,
		nextWait: () => {
			const waiting = Promise.withResolvers<void>();
			checkpoint.onWait = waiting.resolve;
			return waiting.promise;
		},
	};
}

function omitLockIdentity(root: StoreRoot, path: string): KernelLockProvider {
	return {
		probe: (entry) => root.locks.probe(entry),
		acquire: async (entry, options) => {
			const lock = await root.locks.acquire(entry, options);
			return entry === path ? { run: lock.run.bind(lock), close: lock.close.bind(lock) } : lock;
		},
	};
}

function redirectLock(root: StoreRoot, path: string) {
	const parked = join(root.paths.temporary, "admitted-locks");
	const substitute = join(root.paths.temporary, "substitute-locks");
	const replacement = join(substitute, basename(path));
	let swapped = false;
	const locks: KernelLockProvider = {
		probe: (requested) => root.locks.probe(requested),
		acquire: async (requested, options) => {
			if (requested === path) {
				await rename(root.paths.locks, parked);
				await symlink(substitute, root.paths.locks);
				swapped = true;
			}
			return root.locks.acquire(requested, options);
		},
	};
	return {
		locks,
		replacement,
		prepare: async () => {
			await mkdir(substitute, { mode: 0o700 });
			const names = await readdir(root.paths.locks);
			await Promise.all(names.map((name) => writeFile(join(substitute, name), "not our lock", { mode: 0o600 })));
		},
		restore: async () => {
			if (swapped) {
				await nodeAtomicFileIo.unlink(root.paths.locks);
				await rename(parked, root.paths.locks);
			}
		},
	};
}

function viewCatalogue(root: StoreRoot) {
	return root.run(async (admission) => {
		const lock = await root.locks.acquire(join(root.paths.locks, "operations.lock"));
		try {
			return await lock.run(
				(scope) =>
					readCatalogue(
						root,
						new CataloguePage(
							root.identity.storageId,
							{ sessionId: "copied-session", workspaceId: "copied-workspace" },
							{ scope: "global" },
						),
						scope,
					),
				admission.signal,
			);
		} finally {
			await lock.close();
		}
	});
}

async function crashOwner(root: StoreRoot, plan: CaptureCleanupPlan, phase: string): Promise<unknown> {
	const child = createTestProcess(() =>
		fork(new URL("capture-cleanup-owner.ts", import.meta.url), [root.path, JSON.stringify(plan), phase], {
			execArgv: [],
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		}),
	);
	const message: Promise<readonly unknown[]> = once(child, "message");
	const exited: Promise<readonly unknown[]> = once(child, "exit");
	try {
		const [ready] = await Promise.race([message, exited]);
		return ready;
	} finally {
		child.kill("SIGKILL");
		const [, signal] = await exited;
		assert.strictEqual(signal, "SIGKILL");
	}
}

async function fillOperationDirectory(root: StoreRoot): Promise<void> {
	const existing = await readdir(root.paths.operations);
	await pMap(
		Array.from({ length: 4096 - existing.length }, (_, index) => `${index.toString(16).padStart(64, "0")}.capture`),
		(name) => mkdir(join(root.paths.operations, name), { mode: 0o700 }),
		{ concurrency: 8, stopOnError: false },
	);
}

async function crashAfterIntent(root: StoreRoot, plan: CaptureCleanupPlan): Promise<void> {
	assert.deepStrictEqual(await crashOwner(root, plan, "after-intent"), { phase: "after-intent" });
}

async function pendingCleanupRecord(root: StoreRoot, operation: OperationKey) {
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
	const pending = await root.run((scope) => namespace.read(operation, scope));
	assert.ok(pending?.kind === "capture-cleanup" && pending.deletion === "pending");
	return pending;
}

async function moveWithMissingAsset(from: string, to: string): Promise<void> {
	await rename(from, to);
	await unlink(join(to, "assets", "binary.bin"));
}

async function crashThenRemoveAsset(root: StoreRoot, plan: CaptureCleanupPlan, capture: string): Promise<void> {
	await crashAfterIntent(root, plan);
	await unlink(join(capture, "files", "assets", "binary.bin"));
}

function driftSealWitness(
	seal: string,
	field: "ctime" | "birth time",
	phase: "before read" | "after read",
): CaptureCleanupTreeIo {
	const witness = phase === "before read" ? 1 : 2;
	const sealHandle: { fd?: number } = {};
	let stats = 0;
	let birthTimes = 0;
	return {
		...nodeCaptureCleanupTreeIo,
		openRead: async (path) => {
			const handle = await nodeCaptureCleanupTreeIo.openRead(path);
			if (path !== seal) {
				return handle;
			}
			sealHandle.fd = handle.fd;
			const stat = handle.stat.bind(handle);
			const close = handle.close.bind(handle);
			return Object.assign(handle, {
				close: () => {
					delete sealHandle.fd;
					return close();
				},
				stat: async (options?: { readonly bigint?: boolean }) => {
					if (options?.bigint !== true) {
						return stat();
					}
					const precise = await stat({ bigint: true });
					stats += 1;
					return field === "ctime" && stats === witness
						? Object.assign(precise, { ctimeNs: precise.ctimeNs + 1n })
						: precise;
				},
			});
		},
		birthTime: async (entry) => {
			const actual = await nodeCaptureCleanupTreeIo.birthTime(entry);
			if (entry === sealHandle.fd) {
				birthTimes += 1;
				if (field === "birth time" && birthTimes === witness && actual !== undefined) {
					return actual + 1n;
				}
			}
			return actual;
		},
	};
}

async function completeCleanup(root: StoreRoot, plan: CaptureCleanupPlan): Promise<void> {
	assert.deepStrictEqual(await new CaptureCleanup(root).apply(plan, () => plan.digest), {
		receipt: { ...plan, deletion: "complete" },
	});
}

async function seedUnrelatedCleanup(root: StoreRoot) {
	const other = await seedRetiredCopy(root);
	const plan = await new CaptureCleanup(root).plan(other.candidate);
	await completeCleanup(root, plan);
}

function readPublishedVersion(root: StoreRoot, ref: VersionRef) {
	return root.run((scope) => new PublishedReads(root).read({ ref }, scope));
}

describe("retired publication capture cleanup", () => {
	it("recovers a pending deletion after restart and preserves replay, versions and their shared library", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate);
			const first = await root.run((scope) => publisher.publish(input, scope));
			const { operation: target } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const { sessionId, consumerId, operationId } = target;
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan({ target, operation: { ...target, operationId: newOperationId() } });
			const original = await readPublishedVersion(root, first.version.ref);
			await prepareQuarantinedReplay(root, plan);
			await expect(cleanup.candidates({ sessionId, consumerId }, 1)).resolves.toStrictEqual({
				items: [
					{
						captureNumber: 1,
						publicationOperationId: operationId,
						...first.version.ref,
						title: first.version.title,
						bytes: first.version.files[0]?.bytes,
						status: "committed",
						pending: true,
					},
				],
			});
			await expect(readPublishedVersion(root, first.version.ref)).resolves.toStrictEqual(original);
			const second = await root.run((scope) => publisher.publish(nextPublication(input, first), scope));
			const latest = await readPublishedVersion(root, second.version.ref);
			await root.close();
			const reopened = await StoreRoot.open(root.path);
			try {
				const recovery = new CaptureCleanup(reopened);
				await expect(recovery.recover(target, () => {})).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "complete" },
				});
				await expect(readdir(reopened.operationPaths(target).capture)).resolves.toStrictEqual(["sealed.json"]);
				await expect(readPublishedVersion(reopened, first.version.ref)).resolves.toStrictEqual(original);
				await expect(readPublishedVersion(reopened, second.version.ref)).resolves.toStrictEqual(latest);
				await expect(
					reopened.run((scope) => new Publications(reopened, gate).publish(input, scope)),
				).resolves.toStrictEqual(first);
			} finally {
				await reopened.close();
			}
		});
	});
});

describe("retired COPY capture cleanup", () => {
	it("lists a retired COPY without resuming a pending deletion", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, copy } = await retiredCopy(root);
			const { sessionId, consumerId, operationId } = copy.operation;
			const cleanup = new CaptureCleanup(root);
			const list = () => cleanup.candidates({ sessionId, consumerId }, 1);
			const plan = await cleanup.plan(candidate);
			const item = {
				captureNumber: 1,
				copyOperationId: operationId,
				artefactId: copy.result.binding.artefactId,
				title: copy.result.initialArtefact.title,
				bytes: plan.bytes,
			};
			await expect(list()).resolves.toStrictEqual({ items: [{ ...item, pending: false }] });
			await prepareQuarantinedReplay(root, plan);
			await expect(list()).resolves.toStrictEqual({ items: [{ ...item, pending: true }] });
			await expect(cleanupDeletion(root, plan)).resolves.toBe("pending");
			await completeCleanup(root, plan);
			await expect(list()).resolves.toStrictEqual({ items: [] });
		});
	});

	it("reports a conflict when a new copy reuses a completed cleanup ID", async () => {
		await withReferenceStore(async (root) => {
			const { copies, input, candidate } = await retiredCopy(root);
			const plan = await new CaptureCleanup(root).plan(candidate);
			await completeCleanup(root, plan);
			const reused = { ...input, operationId: plan.operation.operationId };
			await expect(root.run((scope) => copies.attachDraft(reused, scope))).rejects.toStrictEqual(
				new CopyAttachmentConflictError("operation"),
			);
			await completeCleanup(root, plan);
		});
	});

	it("confirms the exact retired capture without holding fences and preserves COPY replay and edits", async () => {
		await withReferenceStore(async (root) => {
			const { input, original, gate, copies, copied, copy, candidate, capture } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const before = createEvidence(root, copy.operation);
			assert.ok(before);
			const seal = await readFile(join(capture, "sealed.json"));
			const destination = join(copied.binding.draft.directory, copied.binding.draft.entryFile);
			const source = join(original.binding.draft.directory, original.binding.draft.entryFile);
			const sourceBefore = await readFile(source);
			await writeFile(destination, "new edits");
			const contents = await readdir(root.paths.operations);
			const plan = await cleanup.plan(candidate);
			expect({ ...plan, digest: /^[a-f\d]{64}$/u.test(plan.digest) }).toStrictEqual({
				...candidate,
				root: root.path,
				bytes: copy.capture?.totalBytes,
				captureDigest: copy.capture?.digest,
				digest: true,
			});
			expect({
				declined: await cleanup.apply(plan, () => false),
				operations: await readdir(root.paths.operations),
				payload: await readFile(join(capture, "files", "assets", "binary.bin")),
			}).toStrictEqual({ declined: undefined, operations: contents, payload: Buffer.from([0, 255, 128, 1]) });
			const confirmed = await cleanup.apply(plan, async (proposal) => {
				expect({
					proposal,
					target: await root.locks.probe(root.operationPaths(candidate.target).lock),
					namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
				}).toStrictEqual({ proposal: plan, target: "free", namespace: "free" });
				return proposal.digest;
			});
			gate.active = false;
			expect({
				confirmed,
				capture: await readdir(capture),
				seal: await readFile(join(capture, "sealed.json")),
				record: createEvidence(root, copy.operation),
				destination: await readFile(destination, "utf8"),
				source: await readFile(source),
				copyReplay: await root.run((scope) => copies.attachDraft(input, scope)),
				cleanupReplay: await cleanup.apply(plan, unexpectedConfirmation),
			}).toStrictEqual({
				confirmed: { receipt: { ...plan, deletion: "complete" } },
				capture: ["sealed.json"],
				seal,
				record: before,
				destination: "new edits",
				source: sourceBefore,
				copyReplay: copied,
				cleanupReplay: confirmed,
			});
		});
	});

	it("attributes cleanup receipt bytes to the checked COPY birth", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, copy, input } = await retiredCopy(root);
			const { workspaceId: sourceWorkspace } = input.request.source.birthOwner;
			const service = new AuthoringService(root);
			const context = {
				sessionId: candidate.operation.sessionId,
				workspaceId: copy.result.initialArtefact.workspaceId,
				signal: new AbortController().signal,
			};
			const usage = (scope: Scope, workspaceId = context.workspaceId) =>
				service.publishedContentUsage({ ...context, workspaceId }, { scope });
			const before = await usage("global");
			const session = await usage("session");
			const workspace = await usage("workspace");
			const otherWorkspace = await usage("workspace", sourceWorkspace);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(candidate);

			const crashed = await crashOwner(root, plan, "before-completion");
			const pending = Buffer.from(JSON.stringify(await pendingCleanupRecord(root, plan.operation)));
			expect({ crashed, deletion: await cleanupDeletion(root, plan), usage: await usage("global") }).toStrictEqual({
				crashed: { phase: "before-completion" },
				deletion: "pending",
				usage: { ...before, checkedOperationJournalBytes: before.checkedOperationJournalBytes + pending.length },
			});
			await expect(cleanup.apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
				receipt: { ...plan, deletion: "complete" },
			});
			const completed = await root.run((scope) => root.publications(scope).read(plan.operation));
			const bytes = Buffer.byteLength(JSON.stringify(completed));
			expect({
				session: await usage("session"),
				workspace: await usage("workspace"),
				other: await usage("workspace", sourceWorkspace),
			}).toStrictEqual({
				session: { ...session, checkedOperationJournalBytes: session.checkedOperationJournalBytes + bytes },
				workspace: { ...workspace, checkedOperationJournalBytes: workspace.checkedOperationJournalBytes + bytes },
				other: otherWorkspace,
			});
		});
	});

	it("keeps publication cursors independent of cleanup approval and completion", async () => {
		await withReferenceStore(async (root) => {
			const { candidate } = await retiredCopy(root);
			const first = publicationInput();
			const gate = new PublicationProtocol();
			const publications = new Publications(root, gate);
			const published = await root.run((scope) => publications.publish(first, scope));
			await root.run((scope) => publications.publish(nextPublication(first, published), scope));
			const { sessionId, consumerId } = first.origin;
			const list = (filter: unknown) =>
				root.run((scope) => publications.operations({ sessionId, consumerId }, filter, scope));
			const page = await list({ limit: 1 });
			assert.notEqual(page.nextCursor, undefined);
			const filter = { cursor: page.nextCursor, limit: 1 };
			const remaining = await list(filter);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(candidate);
			await expect(crashOwner(root, plan, "before-intent")).resolves.toStrictEqual({ phase: "before-intent" });
			const staged = await list(filter);
			await expect(crashOwner(root, plan, "after-intent")).resolves.toStrictEqual({ phase: "after-intent" });
			const pending = await list(filter);
			await expect(cleanup.apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
				receipt: { ...plan, deletion: "complete" },
			});
			expect({ staged, pending, complete: await list(filter) }).toStrictEqual({
				staged: remaining,
				pending: remaining,
				complete: remaining,
			});
			await writeFile(join(root.paths.operations, ".atomic-unrelated.tmp"), "");
			await expect(list(filter)).resolves.toStrictEqual(remaining);
		});
	});

	it("inspects and removes a moved payload whose live descendant fills the path budget", async () => {
		await withReferenceStore(async (root) => {
			const asset = "a".repeat(FILE_PATH_LIMITS.componentBytes);
			const { candidate, capture } = await retiredCopy(root, asset);
			const pathBudget = Buffer.byteLength(join(capture, "files", "assets", asset));
			let moved = false;
			const cleanup = new CaptureCleanup(root, {
				treeIo: {
					...nodeCaptureCleanupTreeIo,
					rename: async (from, to) => {
						requirePathBudget(from, pathBudget);
						requirePathBudget(to, pathBudget);
						await rename(from, to);
						moved = true;
					},
					openRead: async (path) => {
						requirePathBudget(path, pathBudget);
						const handle = await nodeCaptureCleanupTreeIo.openRead(path);
						return handle;
					},
					unlink: async (path) => {
						requirePathBudget(path, pathBudget);
						await nodeCaptureCleanupTreeIo.unlink(path);
					},
				},
			});
			const plan = await cleanup.plan(candidate);
			const outcome = await cleanup.apply(plan, (proposal) => proposal.digest);
			expect({ moved, outcome, capture: await readdir(capture) }).toStrictEqual({
				moved: true,
				outcome: { receipt: { ...plan, deletion: "complete" } },
				capture: ["sealed.json"],
			});
		});
	});

	it("rechecks physical identity after confirmation, even for a byte-identical replacement", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(candidate);
			const path = join(capture, "files", "index.html");
			const moved = join(root.paths.temporary, "original");
			const contents = await readFile(path);
			await expect(
				cleanup.apply(plan, async (proposal) => {
					await rename(path, moved);
					await writeFile(path, contents, { mode: 0o600 });
					return proposal.digest;
				}),
			).rejects.toStrictEqual(new CaptureCleanupConflictError("plan"));
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			expect({
				operation: await root.run((scope) => namespace.read(candidate.operation, scope)),
				replacement: await readFile(path),
				original: await readFile(moved),
			}).toStrictEqual({ operation: undefined, replacement: contents, original: contents });
		});
	});

	it("refuses cleanup when an admitted store cannot report a birth time for its root", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture, copy } = await seedRetiredCopy(root);
			assert.ok(copy.capture);
			const plan = {
				...candidate,
				root: root.path,
				bytes: copy.capture.totalBytes,
				captureDigest: copy.capture.digest,
				digest: "a".repeat(64),
			};
			const before = await draftTree(capture);
			const unsupported = new CaptureCleanup(root, { treeIo: unavailableBirthTime(root) });
			const refusal = new CaptureCleanupBirthTimeUnavailableError(root.path);
			await expect(unsupported.plan(candidate)).rejects.toStrictEqual(refusal);
			await expect(unsupported.apply(plan, unexpectedConfirmation)).rejects.toStrictEqual(refusal);
			expect({ deletion: await cleanupDeletion(root, plan), capture: await draftTree(capture) }).toStrictEqual({
				deletion: undefined,
				capture: before,
			});
		});
	});

	it.each([
		["directory", "", "index.html"],
		["file", "index.html", ""],
	] as const)("verifies the moved %s identity before any deletion", async (_kind, name, relative) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const payload = join(capture, "files");
			const source = join(payload, name);
			const original = join(root.paths.temporary, "original");
			const fault: { moved?: { readonly quarantine: string; readonly contents: string }; removals: number } = {
				removals: 0,
			};
			const cleanup = new CaptureCleanup(root, {
				treeIo: {
					...nodeCaptureCleanupTreeIo,
					rename: async (from, to) => {
						assert.strictEqual(from, payload);
						const contents = await replaceBeforeMove(source, original, relative);
						await rename(from, to);
						fault.moved = { quarantine: to, contents };
					},
					unlink: async (path) => {
						fault.removals += 1;
						await nodeCaptureCleanupTreeIo.unlink(path);
					},
					rmdir: async (path) => {
						fault.removals += 1;
						await nodeCaptureCleanupTreeIo.rmdir(path);
					},
				},
			});
			const plan = await cleanup.plan(candidate);
			const result = await cleanup.apply(plan, (proposal) => proposal.digest);
			expect(result?.receipt).toStrictEqual({ ...plan, deletion: "pending" });
			assert.ok(fault.moved);
			const { quarantine, contents } = fault.moved;
			expect(fault.removals).toBe(0);
			const unexpected = join(quarantine, name);
			expect(result?.failure).toStrictEqual(new TreeVerificationError(unexpected));
			await mkdir(payload, { mode: 0o700 });
			await writeFile(join(payload, "index.html"), "new pathname", { mode: 0o600 });
			const replay = await new CaptureCleanup(root).apply(plan, unexpectedConfirmation);
			expect({
				receipt: replay?.receipt,
				failure: replay?.failure,
				replacement: await readFile(join(unexpected, relative), "utf8"),
				original: await readFile(join(original, relative), "utf8"),
				live: await readFile(join(payload, "index.html"), "utf8"),
			}).toStrictEqual({
				receipt: { ...plan, deletion: "pending" },
				failure: new TreeVerificationError(capture),
				replacement: contents,
				original: contents,
				live: "new pathname",
			});
		});
	});

	it.each(["live replay", "during move"] as const)("requires the full inventory %s", async (phase) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const plan = await new CaptureCleanup(root).plan(candidate);
			const phases = {
				"live replay": {
					prepare: () => crashThenRemoveAsset(root, plan, capture),
					rename,
					confirm: unexpectedConfirmation,
					location: "live",
				},
				"during move": {
					prepare: () => Promise.resolve(),
					rename: moveWithMissingAsset,
					confirm: () => plan.digest,
					location: "quarantined",
				},
			};
			const scenario = phases[phase];
			await scenario.prepare();
			const cleanup = new CaptureCleanup(root, { treeIo: { ...nodeCaptureCleanupTreeIo, rename: scenario.rename } });
			const outcome = await cleanup.apply(plan, scenario.confirm);
			await expect(captureState(capture)).resolves.toStrictEqual({
				location: scenario.location,
				paths: ["assets", "index.html"],
			});
			const directory = await capturePayloadDirectory(capture);
			expect({ outcome, deletion: await cleanupDeletion(root, plan) }).toStrictEqual({
				outcome: {
					receipt: { ...plan, deletion: "pending" },
					failure: new TreeVerificationError(join(directory, "assets")),
				},
				deletion: "pending",
			});
		});
	});

	it("rejects missing, reserved and published-source COPY targets without acquiring a fresh target lock", async () => {
		await withReferenceStore(async (root) => {
			const { input } = await draftCopySource(root);
			const entered = Promise.withResolvers<void>();
			const go = Promise.withResolvers<void>();
			const copy = new CopyAttachments(root, draftCopyGate(), {
				drafts: {
					sourceIo: {
						...nodeDraftSourceIo,
						openRead: async (path) => {
							entered.resolve();
							await go.promise;
							return nodeDraftSourceIo.openRead(path);
						},
					},
				},
			});
			const committed = root.run((scope) => copy.attachDraft(input, scope));
			void Promise.allSettled([committed]);
			const cleanup = new CaptureCleanup(root);
			try {
				await entered.promise;
				const { operation: reserved } = await draftCopyRecord(root, input);
				const operation = { ...reserved, operationId: newOperationId() };
				const missing = { ...reserved, operationId: newOperationId() };
				await expect(
					Promise.allSettled([
						cleanup.plan({ operation, target: reserved }),
						cleanup.plan({ operation, target: missing }),
					]),
				).resolves.toStrictEqual([
					{ status: "rejected", reason: new CaptureCleanupConflictError("ineligible") },
					{ status: "rejected", reason: new CaptureCleanupConflictError("ineligible") },
				]);
			} finally {
				go.resolve();
				await committed;
			}
			const source = await attachmentSource(root);
			const reference = attachmentInput(source.first.version.ref);
			const versionCopy = { ...reference, request: { ...reference.request, mode: "copy" } };
			await root.run((scope) =>
				new CopyAttachments(root, { validate: () => true, consume: () => {} }).attach(versionCopy, scope),
			);
			const target = ownCopyAttachment(versionCopy, root.identity.storageId).operation;
			await expect(
				cleanup.plan({ operation: { ...target, operationId: newOperationId() }, target }),
			).rejects.toStrictEqual(new CaptureCleanupConflictError("ineligible"));
		});
	});

	it("fails closed on malformed, altered or unsealed evidence without installing approval", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture, copy } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const seal = join(capture, "sealed.json");
			const moved = join(root.paths.temporary, "seal");
			await rename(seal, moved);
			await expect(cleanup.plan(candidate)).rejects.toBeInstanceOf(TreeVerificationError);
			await rename(moved, seal);
			replaceAttachment(root, copy.operation, { ...copy, requestDigest: "invalid" });
			await expect(cleanup.plan(candidate)).rejects.toMatchObject({ name: "StorageRecordError" });
			replaceAttachment(root, copy.operation, copy);
			await writeFile(join(capture, "files", "index.html"), "changed bytes");
			await expect(cleanup.plan(candidate)).rejects.toBeInstanceOf(TreeVerificationError);
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			await expect(root.run((scope) => namespace.read(candidate.operation, scope))).resolves.toBeUndefined();
		});
	});

	it.each([
		["ctime", "before read"],
		["ctime", "after read"],
		["birth time", "before read"],
		["birth time", "after read"],
	] as const)("rejects a seal whose opened %s differs %s", async (field, phase) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const seal = join(capture, "sealed.json");
			const cleanup = new CaptureCleanup(root, { treeIo: driftSealWitness(seal, field, phase) });
			const before = await draftTree(capture);
			await expect(cleanup.plan(candidate)).rejects.toStrictEqual(new TreeVerificationError(seal));
			await expect(draftTree(capture)).resolves.toStrictEqual(before);
		});
	});

	it("serialises competing cleaners and permits committed COPY replay while exact unlink drains", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, input, copies, copied } = await retiredCopy(root);
			const targetPath = root.operationPaths(candidate.target).lock;
			const targetWait = controlCleanupTargetWait(root, targetPath);
			const reopened = await StoreRoot.open(root.path, { locks: targetWait.locks });
			try {
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const cleanup = new CaptureCleanup(reopened, {
					treeIo: {
						...nodeCaptureCleanupTreeIo,
						unlink: async (path) => {
							entered.resolve();
							await release.promise;
							await nodeCaptureCleanupTreeIo.unlink(path);
						},
					},
				});
				const plan = await cleanup.plan(candidate);
				const other = await cleanup.plan({
					...candidate,
					operation: { ...candidate.operation, operationId: newOperationId() },
				});
				const prompt = Promise.withResolvers<void>();
				const go = Promise.withResolvers<void>();
				const losing = cleanup.apply(other, async (proposal) => {
					prompt.resolve();
					await go.promise;
					return proposal.digest;
				});
				const losingFinished = losing.then(() => assert.fail("The contender finished without a target conflict"));
				const winning = (async () => {
					await Promise.race([prompt.promise, losingFinished]);
					return cleanup.apply(plan, (proposal) => proposal.digest);
				})();
				const outcomes = Promise.allSettled([winning, losing]);
				try {
					await Promise.race([entered.promise, winning.then(() => assert.fail("The winner did not pause at unlink"))]);
					const queued = targetWait.nextWait();
					go.resolve();
					await Promise.race([queued, losingFinished]);
					const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
					const operation = await root.run((scope) => namespace.read(candidate.operation, scope));
					assert.ok(operation?.kind === "capture-cleanup");
					expect({
						deletion: operation.deletion,
						target: await root.locks.probe(targetPath),
						fence: await root.locks.probe(join(root.paths.locks, "operations.lock")),
						replay: await root.run((scope) => copies.attachDraft(input, scope)),
					}).toStrictEqual({ deletion: "pending", target: "held", fence: "free", replay: copied });
				} finally {
					go.resolve();
					release.resolve();
					await outcomes;
				}
				await expect(outcomes).resolves.toStrictEqual([
					{ status: "fulfilled", value: { receipt: { ...plan, deletion: "complete" } } },
					{ status: "rejected", reason: new CaptureCleanupConflictError("competing-target") },
				]);
			} finally {
				await reopened.close();
			}
		});
	});

	it("rejects scope or digest substitution and cannot reuse a committed operation ID for another capture", async () => {
		await withReferenceStore(async (root) => {
			const first = await retiredCopy(root);
			const second = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(first.candidate);
			const other = await cleanup.plan({ operation: first.candidate.operation, target: second.candidate.target });
			expect(() => cleanup.plan({ ...first.candidate, operation: { ...plan.operation, consumerId: "wrong" } })).toThrow(
				InputValidationError,
			);
			await expect(cleanup.apply({ ...plan, digest: "0".repeat(64) }, unexpectedConfirmation)).rejects.toStrictEqual(
				new CaptureCleanupConflictError("plan"),
			);
			await expect(cleanup.apply(plan, () => other.digest)).rejects.toStrictEqual(
				new CaptureCleanupConflictError("plan"),
			);
			await cleanup.apply(plan, (proposal) => proposal.digest);
			await expect(cleanup.apply(other, unexpectedConfirmation)).rejects.toStrictEqual(
				new CaptureCleanupConflictError("operation"),
			);
			await expect(readdir(second.capture)).resolves.toStrictEqual(["files", "sealed.json"]);
		});
	});

	it.each([
		["confirmation", "LockCancelledError"],
		["approval", "AbortError"],
		["commit", "LockCancelledError"],
	] as const)("classifies cancellation at %s by actual commitment", async (phase, failureName) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const controller = new AbortController();
			const cleanup = cancelCleanup(root, phase, () => {
				controller.abort();
			});
			const before = await draftTree(capture);
			const plan = await cleanup.plan(candidate);
			const confirm = {
				confirmation: () => {
					controller.abort();
					return plan.digest;
				},
				approval: () => plan.digest,
				commit: () => plan.digest,
			};
			const expected = {
				confirmation: { deletion: undefined, receipt: undefined },
				approval: { deletion: undefined, receipt: undefined },
				commit: { deletion: "pending", receipt: { ...plan, deletion: "pending" } },
			};
			const [outcome] = await Promise.allSettled([cleanup.apply(plan, confirm[phase], controller.signal)]);
			expect({
				...cleanupOutcome(outcome),
				deletion: await cleanupDeletion(root, plan),
				payload: await draftTree(capture),
			}).toStrictEqual({ ...expected[phase], failureName, payload: before });
		});
	});

	it.each(["uncommitted", "pending", "complete"] as const)(
		"stops after checking its %s record when cancellation interrupts the locked target read",
		async (state) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				await seedUnrelatedCleanup(root);
				const own = operationKeyDigest(candidate.operation);
				const plan = await new CaptureCleanup(root).plan(candidate);
				const prepare = {
					uncommitted: () => Promise.resolve(),
					pending: crashAfterIntent,
					complete: completeCleanup,
				};
				await prepare[state](root, plan);
				const before = await captureState(capture);
				const originalNames = await readdir(root.paths.operations);
				const controller = new AbortController();
				const namespace = join(root.paths.locks, "operations.lock");
				const { lock: targetLock } = root.operationPaths(candidate.target);
				const paused = pauseLockedTargetRead(root, candidate.target);
				const cleanup = new CaptureCleanup(root);
				const applied = Promise.allSettled([cleanup.apply(plan, unexpectedConfirmation, controller.signal)]);
				try {
					await Promise.race([paused.entered, applied.then(() => assert.fail("Locked target read did not pause"))]);
					controller.abort();
					expect({
						drained: paused.drained(),
						namespace: await root.locks.probe(namespace),
						target: await root.locks.probe(targetLock),
					}).toStrictEqual({ drained: false, namespace: "held", target: "held" });
				} finally {
					paused.release();
					await applied;
				}
				const failure = new LockCancelledError(root.paths.operations);
				const expected = {
					uncommitted: { status: "rejected", reason: failure },
					pending: { status: "fulfilled", value: { receipt: { ...plan, deletion: "pending" }, failure } },
					complete: { status: "fulfilled", value: { receipt: { ...plan, deletion: "complete" }, failure } },
				};
				await expect(applied).resolves.toStrictEqual([expected[state]]);
				const observedReads = [...paused.laterReads];
				const deletion = { uncommitted: undefined, pending: "pending", complete: "complete" };
				const names = await readdir(root.paths.operations);
				expect({
					drained: paused.drained(),
					laterReads: observedReads,
					namespace: await root.locks.probe(namespace),
					target: await root.locks.probe(targetLock),
					deletion: await cleanupDeletion(root, plan),
					names: names.toSorted(),
					payload: await captureState(capture),
				}).toStrictEqual({
					drained: true,
					laterReads: [own],
					namespace: "free",
					target: "free",
					deletion: deletion[state],
					names: originalNames.toSorted(),
					payload: before,
				});
			});
		},
	);

	it.each(["target", "namespace"] as const)("rejects a %s lock without descriptor identity", async (fence) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const paths = {
				target: root.operationPaths(candidate.target).lock,
				namespace: join(root.paths.locks, "operations.lock"),
			};
			const path = paths[fence];
			const reopened = await StoreRoot.open(root.path, { locks: omitLockIdentity(root, path) });
			try {
				const before = await draftTree(capture);
				await expect(new CaptureCleanup(reopened).plan(candidate)).rejects.toStrictEqual(
					new UnsafeStoreEntryError(path),
				);
				expect({ lock: await root.locks.probe(path), payload: await draftTree(capture) }).toStrictEqual({
					lock: "free",
					payload: before,
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it.each(["target", "namespace"] as const)(
		"rejects a %s lock acquired outside the admitted lock directory",
		async (fence) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				const paths = {
					target: root.operationPaths(candidate.target).lock,
					namespace: join(root.paths.locks, "operations.lock"),
				};
				const redirected = redirectLock(root, paths[fence]);
				await redirected.prepare();
				const reopened = await StoreRoot.open(root.path, { locks: redirected.locks });
				try {
					const before = await draftTree(capture);
					const held = await root.locks.acquire(paths[fence]);
					try {
						await expect(new CaptureCleanup(reopened).plan(candidate)).rejects.toStrictEqual(
							new UnsafeStoreEntryError(root.paths.locks),
						);
						expect({
							payload: await draftTree(capture),
							substitute: await readFile(redirected.replacement, "utf8"),
						}).toStrictEqual({ payload: before, substitute: "not our lock" });
					} finally {
						await redirected.restore();
						await held.close();
					}
				} finally {
					await reopened.close();
				}
			});
		},
	);

	it("returns the pending receipt when namespace release fails after committing the intent or checked replay", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const failure = new Error("Controlled namespace release failure");
			const commit = { observed: false };
			const reopened = await StoreRoot.open(root.path, {
				locks: failNamespaceRelease(root, () => commit.observed, failure),
			});
			try {
				observeIntent(
					reopened,
					() => {},
					() => {
						commit.observed = true;
					},
				);
				const cleanup = new CaptureCleanup(reopened);
				const plan = await cleanup.plan(candidate);
				const before = await draftTree(capture);
				await expect(cleanup.apply(plan, (proposal) => proposal.digest)).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "pending" },
					failure,
				});
				const replay = await cleanup.apply(plan, unexpectedConfirmation);
				expect({ replay, payload: await draftTree(capture) }).toStrictEqual({
					replay: { receipt: { ...plan, deletion: "pending" }, failure },
					payload: before,
				});
				const repaired = await new CaptureCleanup(root).apply(plan, unexpectedConfirmation);
				const complete = await cleanup.apply(plan, unexpectedConfirmation);
				expect({ repaired, complete }).toStrictEqual({
					repaired: { receipt: { ...plan, deletion: "complete" } },
					complete: { receipt: { ...plan, deletion: "complete" }, failure },
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it.each(["extra", "symlink", "hardlink", "replacement"] as const)(
		"does not touch an unexpected %s after a partial deletion",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { candidate, capture } = await retiredCopy(root);
				const failure = new Error("Controlled unlink failure after the first removal");
				const cleanup = failUnlink(root, "index.html", failure);
				const plan = await cleanup.plan(candidate);
				await expect(cleanup.apply(plan, (proposal) => proposal.digest)).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "pending" },
					failure,
				});
				const quarantine = await capturePayloadDirectory(capture);
				await expect(readdir(quarantine)).resolves.toStrictEqual(["index.html"]);
				const { path: unexpected, contents } = await unexpectedEntry(
					kind,
					join(quarantine, "index.html"),
					join(root.paths.temporary, "original"),
				);
				const resumed = await new CaptureCleanup(root).apply(plan, unexpectedConfirmation);
				assert.ok(resumed);
				expect({
					receipt: resumed.receipt,
					failed: Error.isError(resumed.failure),
					contents: await readFile(unexpected),
				}).toStrictEqual({ receipt: { ...plan, deletion: "pending" }, failed: true, contents });
			});
		},
	);

	it("does not remove a non-empty directory and resumes only after the obstruction is cleared", async () => {
		await withReferenceStore(async (root) => {
			const { candidate } = await retiredCopy(root);
			const obstruction: { path?: string } = {};
			const cleanup = new CaptureCleanup(root, {
				treeIo: {
					...nodeCaptureCleanupTreeIo,
					rmdir: async (path) => {
						obstruction.path = join(path, "unexpected");
						await writeFile(obstruction.path, "keep me", { mode: 0o600 });
						await nodeCaptureCleanupTreeIo.rmdir(path);
					},
				},
			});
			const plan = await cleanup.plan(candidate);
			const result = await cleanup.apply(plan, (proposal) => proposal.digest);
			assert.ok(result);
			const { path: unexpected } = obstruction;
			assert.ok(unexpected !== undefined);
			expect({
				receipt: result.receipt,
				error: Error.isError(result.failure),
				unexpected: await readFile(unexpected, "utf8"),
			}).toStrictEqual({
				receipt: { ...plan, deletion: "pending" },
				error: true,
				unexpected: "keep me",
			});
			await rename(unexpected, join(root.paths.temporary, "preserved"));
			await expect(new CaptureCleanup(root).apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
				receipt: { ...plan, deletion: "complete" },
			});
		});
	});

	it("leaves published versions, reference ledgers and catalogue entries unchanged", async () => {
		await withReferenceStore(async (root) => {
			const { first } = await attachmentSource(root);
			const { candidate } = await retiredCopy(root);
			const view = async () => ({
				artefacts: await draftTree(root.paths.artefacts),
				references: await root.run((admission) => references.run(admission, (fence) => fence.inspect())),
				active: await root.run((admission) => new ActiveUses(root).fenced(admission, (fence) => fence.inspect())),
				drafts: await draftTree(root.paths.drafts),
				catalogue: await viewCatalogue(root),
			});
			const references = new RetainedReferences(root);
			await root.run((scope) =>
				new ActiveUses(root).use(scope, first.version.ref, async () => {
					const before = await view();
					const cleanup = new CaptureCleanup(root);
					const plan = await cleanup.plan(candidate);
					await expect(cleanup.apply(plan, (proposal) => proposal.digest)).resolves.toStrictEqual({
						receipt: { ...plan, deletion: "complete" },
					});
					await expect(view()).resolves.toStrictEqual(before);
					expect(before.references.historyCoverage).toBe("unknown");
				}),
			);
		});
	});

	it("requires fresh confirmation if the owner exits before approval", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(candidate);
			const before = await captureState(capture);
			await expect(crashOwner(root, plan, "before-intent")).resolves.toStrictEqual({ phase: "before-intent" });
			await expect(cleanup.recover(plan.target, () => {})).resolves.toBeUndefined();
			await expect(captureState(capture)).resolves.toStrictEqual(before);
			await completeCleanup(root, plan);
		});
	});

	it("refuses to resume deletion after the committed cleanup evidence changes", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const cleanup = new CaptureCleanup(root);
			const plan = await cleanup.plan(candidate);
			await prepareQuarantinedReplay(root, plan);
			const before = await captureState(capture);
			new CatalogueReceipt(root, plan.operation).damage();
			await expect(cleanup.recover(plan.target, () => {})).rejects.toBeInstanceOf(StorageRecordError);
			await expect(captureState(capture)).resolves.toStrictEqual(before);
		});
	});

	it("checks the size of each cleanup record during planning and recovery", async () => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const limited = new CaptureCleanup(root, { operationLimits: { recordBytes: 1 } });
			await expect(limited.plan(candidate)).rejects.toStrictEqual(new CaptureCleanupRecordLimitError(1));
			const plan = await new CaptureCleanup(root).plan(candidate);
			const before = await draftTree(capture);
			await crashAfterIntent(root, plan);
			await expect(limited.recover(plan.target, () => {})).rejects.toStrictEqual(new CaptureCleanupRecordLimitError(1));
			await expect(draftTree(capture)).resolves.toStrictEqual(before);
		});
	});

	it("recovers committed cleanup after a publication adds the 4097th directory entry", async () => {
		await withReferenceStore(async (root) => {
			const { capture, candidate } = await retiredCopy(root);
			const plan = await new CaptureCleanup(root).plan(candidate);
			await crashAfterIntent(root, plan);
			await fillOperationDirectory(root);
			const publisher = new Publications(root, new PublicationProtocol());
			const input = publicationInput();
			const published = await root.run((scope) => publisher.publish(input, scope));
			const before = await readdir(root.paths.operations);
			const reopened = await StoreRoot.open(root.path);
			try {
				const cleanup = new CaptureCleanup(reopened);
				await expect(cleanup.recover(plan.target, () => {})).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "complete" },
				});
				const remaining = await readdir(root.paths.operations);
				expect({
					operations: remaining.toSorted(),
					capture: await readdir(capture),
					deletion: await cleanupDeletion(reopened, plan),
					publication: await root.run((scope) => publisher.publish(input, scope)),
				}).toStrictEqual({
					operations: before.toSorted(),
					capture: ["sealed.json"],
					deletion: "complete",
					publication: published,
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it.each([
		["after-intent", "live", ["assets", "assets/binary.bin", "index.html"]],
		["after-move", "quarantined", ["assets", "assets/binary.bin", "index.html"]],
		["after-first-unlink", "quarantined", ["assets", "index.html"]],

		["before-completion", "absent", []],
	] as const)("recovers from an owner killed at %s without confirming again", async (phase, location, paths) => {
		await withReferenceStore(async (root) => {
			const { candidate, capture } = await retiredCopy(root);
			const plan = await new CaptureCleanup(root).plan(candidate);
			await expect(crashOwner(root, plan, phase)).resolves.toStrictEqual({ phase });
			expect({
				...(await captureState(capture)),
				deletion: await cleanupDeletion(root, plan),
			}).toStrictEqual({ location, paths, deletion: "pending" });
			const reopened = await StoreRoot.open(root.path);
			try {
				await expect(new CaptureCleanup(reopened).apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "complete" },
				});
				await expect(readdir(capture)).resolves.toStrictEqual(["sealed.json"]);
				await expect(cleanupDeletion(reopened, plan)).resolves.toBe("complete");

				await expect(new CaptureCleanup(reopened).apply(plan, unexpectedConfirmation)).resolves.toStrictEqual({
					receipt: { ...plan, deletion: "complete" },
				});
			} finally {
				await reopened.close();
			}
		});
	});
});
