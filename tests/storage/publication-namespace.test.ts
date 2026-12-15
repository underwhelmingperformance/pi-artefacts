import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { BindingSnapshot } from "../../src/api/types.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { decodePublicationRecord, ownPublication } from "../../src/domain/publication.ts";
import { UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import { bindingChange } from "../../src/domain/stored-operation.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { ManagedLockEvidenceUnavailableError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider, LockScope } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createInput, createProposal, CreateProtocol, replaceCreateRecord } from "./binding-create-fixtures.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { referenceOperation, reserveReference, withReferenceStore } from "./retained-reference-fixtures.ts";

function withoutOwnedIdentity(locks: KernelLockProvider, path: string): KernelLockProvider {
	return {
		probe: (entry) => locks.probe(entry),
		acquire: async (entry, options) => {
			const lock = await locks.acquire(entry, options);
			return entry === path ? { run: lock.run.bind(lock), close: lock.close.bind(lock) } : lock;
		},
	};
}

function interceptAcquisition(
	locks: KernelLockProvider,
	path: string,
	intercept: () => Promise<void>,
): KernelLockProvider {
	return {
		probe: (entry) => locks.probe(entry),
		acquire: async (entry, options) => {
			const lock = await locks.acquire(entry, options);
			if (entry === path) {
				try {
					await intercept();
				} catch (error) {
					await lock.close();
					throw error;
				}
			}
			return lock;
		},
	};
}

function pauseLockAcquisition(locks: KernelLockProvider, path: string) {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const provider: KernelLockProvider = {
		probe: (entry) => locks.probe(entry),
		acquire: async (entry, options) => {
			if (entry === path) {
				entered.resolve();
				await resume.promise;
			}
			return locks.acquire(entry, options);
		},
	};
	return { provider, entered: entered.promise, resume: resume.resolve };
}

function createBinding(root: StoreRoot) {
	return root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(createInput(), scope));
}

async function attemptPresentation(
	root: StoreRoot,
	binding: BindingSnapshot,
	releasedPath: string,
	signal?: Readonly<AbortSignal>,
) {
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
	const presentations: unknown[] = [];
	const [outcome] = await Promise.allSettled([
		root.run(
			(scope) =>
				namespace.withCommittedBindingAdvances(binding, scope, (advances) => {
					presentations.push(advances);
				}),
			signal,
		),
	]);
	return { outcome, presentations, released: await root.locks.probe(releasedPath) };
}

function observeAdvances(root: StoreRoot, afterRead: () => Promise<void> | void) {
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const queries = publications(scope);
		const committedPredecessors = queries.committedPredecessors.bind(queries);
		queries.committedPredecessors = async (...args) => {
			const page = await committedPredecessors(...args);
			await afterRead();
			return page;
		};
		return queries;
	});
	onTestFinished(() => {
		spy.mockRestore();
	});
}

function pauseReceiptPage(root: StoreRoot) {
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const cursors: (string | undefined)[] = [];
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const queries = publications(scope);
		const receipts = queries.receipts.bind(queries);
		queries.receipts = async (_limit, cursor, filter) => {
			cursors.push(cursor);
			const page = await receipts(1, cursor, filter);
			if (page.nextCursor !== undefined) {
				paused.resolve();
				await resume.promise;
			}
			return page;
		};
		return queries;
	});
	onTestFinished(() => {
		spy.mockRestore();
	});
	return { paused, resume, cursors };
}

describe("publication namespace receipt pages", () => {
	it("recovers gaps across pages of projected and unrecorded operations in digest order", async () => {
		await withReferenceStore(async (root) => {
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			await root.run((scope) => root.publications(scope).receipts(1));
			const records = Array.from({ length: 204 }, () => {
				const proposal = createProposal(
					{
						id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
						artefactId: draftIdentifier("artefact", `artefact_${crypto.randomUUID()}`),
					},
					root.identity.storageId,
				);
				const { binding } = proposal.result;
				const draft = { ...binding.draft, directory: join(root.paths.drafts, binding.draft.id, "files") };
				const result = { ...proposal.result, binding: { ...binding, draft } };
				const record = { ...proposal, state: "committed", result } as const;
				replaceCreateRecord(root, record);
				return record;
			}).toSorted((left, right) =>
				operationKeyDigest(left.operation).localeCompare(operationKeyDigest(right.operation)),
			);
			const projected = [...records.slice(101, 201), ...records.slice(202, 203)].toReversed();
			const missing = [...records.slice(0, 101), ...records.slice(201, 202), ...records.slice(203)];
			const known = projected.map(({ operation }) => operation);
			await expect(root.run((scope) => namespace.bindingChanges(scope, "session", known))).resolves.toStrictEqual(
				missing.map((record) => bindingChange(record)),
			);
		});
	});

	it.each(["authoring", "usage"] as const)(
		"drains a cancelled %s query without visiting or fetching more receipts",
		async (kind) => {
			await withReferenceStore(async (root) => {
				await createBinding(root);
				await createBinding(root);
				const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
				const { paused, resume, cursors } = pauseReceiptPage(root);
				const controller = new AbortController();
				const cancellation = new Error("Cancelled while reading operation receipts");
				const visited: unknown[] = [];
				const visit = (item: unknown) => {
					visited.push(item);
				};
				const path = join(root.paths.locks, "operations.lock");
				const queries = {
					usage: (scope: LockScope) => namespace.visitReceipts(scope, visit),
					authoring: (scope: LockScope) => namespace.visitAuthoring(scope, { sessionId: "session" }, visit),
				};
				const { signal } = controller;
				const pending = Promise.allSettled([
					root.run(() => new KernelLocks().withLock(path, { signal }, queries[kind]), signal),
				]);
				try {
					await expect(Promise.race([paused.promise.then(() => "paused"), pending])).resolves.toBe("paused");
					controller.abort(cancellation);
					await expect(root.locks.probe(path)).resolves.toBe("held");
				} finally {
					resume.resolve();
					await pending;
				}
				expect({ outcome: await pending, cursors, visited, released: await root.locks.probe(path) }).toStrictEqual({
					outcome: [{ status: "rejected", reason: cancellation }],
					cursors: [undefined],
					visited: [],
					released: "free",
				});
			});
		},
	);
});

describe("publication namespace binding advance presentation", () => {
	it("does not list operations when cancellation follows acquiring the writer fence", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			const path = join(root.paths.locks, "operations.lock");
			const controller = new AbortController();
			const cancellation = new Error("Cancelled before listing operations");
			const locks = interceptAcquisition(root.locks, path, () => {
				controller.abort(cancellation);
				return Promise.resolve();
			});
			const observer = await StoreRoot.open(root.path, { locks });
			const read = vi.fn<() => void>();
			observeAdvances(observer, read);
			try {
				await expect(attemptPresentation(observer, binding, path, controller.signal)).resolves.toStrictEqual({
					outcome: { status: "rejected", reason: cancellation },
					presentations: [],
					released: "free",
				});
				expect(read).not.toHaveBeenCalled();
			} finally {
				await observer.close();
			}
		});
	});

	it("drains a cancelled SQLite predecessor query before releasing the writer fence", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			const path = join(root.paths.locks, "operations.lock");
			const controller = new AbortController();
			const cancellation = new Error("Cancelled during the predecessor query");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			observeAdvances(root, () => {
				entered.resolve();
				return release.promise;
			});
			const pending = attemptPresentation(root, binding, path, controller.signal);
			try {
				await expect(Promise.race([entered.promise.then(() => "entered"), pending])).resolves.toBe("entered");
				controller.abort(cancellation);
				await expect(root.locks.probe(path)).resolves.toBe("held");
			} finally {
				release.resolve();
				await pending;
			}
			await expect(pending).resolves.toStrictEqual({
				outcome: { status: "rejected", reason: cancellation },
				presentations: [],
				released: "free",
			});
		});
	});

	it("does not scan when the acquired operations lock supplies no owned descriptor identity", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			const path = join(root.paths.locks, "operations.lock");
			const observer = await StoreRoot.open(root.path, { locks: withoutOwnedIdentity(root.locks, path) });
			const read = vi.fn<() => void>();
			observeAdvances(observer, read);
			try {
				const result = await attemptPresentation(observer, binding, path);
				expect(read).not.toHaveBeenCalled();
				expect(result).toStrictEqual({
					outcome: { status: "rejected", reason: new ManagedLockEvidenceUnavailableError(path) },
					presentations: [],
					released: "free",
				});
				expect(result.outcome).toHaveProperty("reason.path", path);
			} finally {
				await observer.close();
			}
		});
	});

	it("rejects replacement of a newly acquired descriptor before presentation", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			// On first acquisition no prior pathname identity can attest the held descriptor.
			const path = join(root.paths.locks, "operations.lock");
			const prior = `${path}.prior`;
			await rename(path, `${path}.seed`);
			const locks = interceptAcquisition(root.locks, path, async () => {
				await rename(path, prior);
				await writeFile(path, "", { flag: "wx", mode: 0o600 });
			});
			const observer = await StoreRoot.open(root.path, { locks });
			try {
				await expect(attemptPresentation(observer, binding, prior)).resolves.toStrictEqual({
					outcome: { status: "rejected", reason: new UnsafeStoreEntryError(path) },
					presentations: [],
					released: "free",
				});
			} finally {
				await observer.close();
			}
		});
	});

	it("rejects replacement of an existing operations lock before native open", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			const path = join(root.paths.locks, "operations.lock");
			const prior = `${path}.prior`;
			const { provider, entered, resume } = pauseLockAcquisition(root.locks, path);
			const observer = await StoreRoot.open(root.path, { locks: provider });
			try {
				const original = await new KernelLocks().acquire(path);
				const pending = attemptPresentation(observer, binding, path);
				try {
					await Promise.race([entered, pending]);
					await rename(path, prior);
					await writeFile(path, "", { flag: "wx", mode: 0o600 });
					resume();
					await expect(pending).resolves.toStrictEqual({
						outcome: { status: "rejected", reason: new UnsafeStoreEntryError(path) },
						presentations: [],
						released: "free",
					});
					await expect(root.locks.probe(prior)).resolves.toBe("held");
				} finally {
					resume();
					await original.close();
					await Promise.allSettled([pending]);
				}
			} finally {
				await observer.close();
			}
		});
	});

	it("reads predecessors from SQLite independently of unrelated files in the operations directory", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			const path = join(root.paths.locks, "operations.lock");
			const directory = root.paths.operations;
			const { provider, entered, resume } = pauseLockAcquisition(root.locks, path);
			const observer = await StoreRoot.open(root.path, { locks: provider });
			const pending = attemptPresentation(observer, binding, path);
			try {
				await Promise.race([entered, pending]);
				await writeFile(join(directory, `${"a".repeat(64)}.json`), "invalid replacement record", { mode: 0o600 });
				resume();
				await expect(pending).resolves.toStrictEqual({
					outcome: { status: "fulfilled", value: undefined },
					presentations: [[]],
					released: "free",
				});
			} finally {
				resume();
				await Promise.allSettled([pending]);
				await observer.close();
			}
		});
	});

	it("does not admit a replacement locks directory even with the same held operations lock file", async () => {
		await withReferenceStore(async (root) => {
			const { binding } = await createBinding(root);
			const directory = root.paths.locks;
			const prior = `${directory}.prior`;
			const path = join(directory, "operations.lock");
			const locks = interceptAcquisition(root.locks, path, async () => {
				await rename(directory, prior);
				await mkdir(directory, { mode: 0o700 });
				await rename(join(prior, basename(path)), path);
			});
			const observer = await StoreRoot.open(root.path, { locks });
			try {
				await expect(attemptPresentation(observer, binding, path)).resolves.toStrictEqual({
					outcome: { status: "rejected", reason: new UnsafeStoreEntryError(directory) },
					presentations: [],
					released: "free",
				});
			} finally {
				await observer.close();
			}
		});
	});
});

function pauseProjectionFenceClose(root: StoreRoot, operations: string) {
	const closing = Promise.withResolvers<void>();
	const finishClose = Promise.withResolvers<void>();
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== operations) {
				return lock;
			}
			return {
				run: lock.run.bind(lock),
				close: async () => {
					closing.resolve();
					await finishClose.promise;
					await lock.close();
				},
			};
		},
	};
	return { closing, finishClose, locks };
}

describe("publication proof admission", () => {
	it("does not start a second SQLite query after cancellation during the projection fence close", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const protocol = new PublicationProtocol();
			await root.run((scope) => new Publications(root, protocol).publish(input, scope));
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const operations = join(root.paths.locks, "operations.lock");
			const { closing, finishClose, locks } = pauseProjectionFenceClose(root, operations);
			const observer = await StoreRoot.open(root.path, { locks });
			const reads = new BindingOperationReads(observer, new Publications(observer, protocol));
			const controller = new AbortController();
			const cancellation = new Error("Inspection lost its authority while draining a projection fence");
			const result = Promise.allSettled([
				observer.run((scope) => reads.read({ kind: "publish", operation }, scope, { signal: controller.signal })),
			]);
			try {
				await expect(Promise.race([closing.promise.then(() => "closing"), result])).resolves.toBe("closing");
				await expect(root.locks.probe(operations)).resolves.toBe("held");
				const read = vi.fn<() => void>();
				observePublications(observer, { beforeRead: read });
				controller.abort(cancellation);
				finishClose.resolve();
				const [failure] = await result;
				assert.ok(failure.status === "rejected");
				expect(failure.reason).toBe(cancellation);
				expect(read).not.toHaveBeenCalled();
				await expect(root.locks.probe(operations)).resolves.toBe("free");
			} finally {
				finishClose.resolve();
				await result;
				await observer.close();
			}
		});
	});
});

describe("publication namespace record I/O", () => {
	it("isolates receipt read failures to a single store connection", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope));
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const raw = new CatalogueReceipt(root, operation).read();
			const expected = decodePublicationRecord(raw, operation, root.modelLimits);
			const failure = new Error("Instance-owned canonical read failure");
			const observer = await StoreRoot.open(root.path);
			try {
				const namespace = new PublicationNamespace(observer, DEFAULT_PUBLICATION_OPERATION_LIMITS);
				const other = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
				const restore = observePublications(observer, {
					beforeRead: () => {
						throw failure;
					},
				});
				await expect(observer.run((scope) => namespace.read(operation, scope))).rejects.toBe(failure);
				await expect(root.run((scope) => other.read(operation, scope))).resolves.toStrictEqual(expected);
				restore();
				await expect(observer.run((scope) => namespace.read(operation, scope))).resolves.toStrictEqual(expected);
			} finally {
				await observer.close();
			}
		});
	});
});

describe("operation receipts", () => {
	it("reads reservations from SQLite without allocating an operation file", async () => {
		await withReferenceStore(async (root) => {
			const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
			await root.run(async (scope) => {
				const key = referenceOperation(root);
				const reserved = await reserveReference(root, key, scope);
				await expect(namespace.read(key, scope)).resolves.toStrictEqual(reserved);
				const entries: unknown[] = [];
				await namespace.visitReceipts(scope, (item) => {
					entries.push(item);
				});
				expect(entries).toStrictEqual([{ record: reserved, bytes: Buffer.byteLength(JSON.stringify(reserved)) }]);
			});
		});
	});
});
