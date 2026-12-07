import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import pMap from "p-map";
import { describe, expect, it } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { VersionRef } from "../../src/api/types.ts";
import {
	REVIEW_RECORD_MAXIMUM_BYTES,
	ReviewConflictError,
	reviewAnnotationId,
	reviewDigest,
} from "../../src/domain/review-journal.ts";
import type { ReviewCommit } from "../../src/domain/review-journal.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import {
	DocumentAnnotations,
	DocumentAnnotationCursorError,
	DocumentAnnotationSubmissionUnverifiedError,
} from "../../src/service/document-annotations.ts";
import type { AnnotationBindingAuthority, DocumentAnnotationPage } from "../../src/service/document-annotations.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { CheckedJsonRecordReader } from "../../src/storage/checked-json-record.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import { probeFilesystem } from "../../src/storage/filesystem.ts";
import { nodeKernelLockIo } from "../../src/storage/kernel-lock-io.ts";
import { nativeLocks } from "../../src/storage/kernel-lock-native.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider, LockScope } from "../../src/storage/kernel-lock.ts";
import { nodeManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { ReviewJournals } from "../../src/storage/review-journals.ts";
import type { ReviewJournalOptions } from "../../src/storage/review-journals.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { allocation, binding } from "../domain/storage-model-fixtures.ts";
import { publicationInput, PublicationProtocol } from "../storage/publication-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "../storage/retained-reference-fixtures.ts";

function requireCurrent(): void {}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null;
}

function observeSubmissionReads(
	onRead: (submissionPoint: unknown) => void | Promise<void>,
): Pick<CheckedJsonRecordReader, "read"> {
	const reader = new CheckedJsonRecordReader({
		maximumBytes: REVIEW_RECORD_MAXIMUM_BYTES,
		failure: (_kind, path, cause) => new StorageRecordError(path, cause ?? new Error("Unreadable fixture record")),
	});
	return {
		read: async (...args) => {
			const record = await reader.read(...args);
			const { value } = record;
			if (isRecord(value) && isRecord(value["submitted"])) {
				await onRead(value["submitted"]["submissionPoint"]);
			}
			return record;
		},
	};
}

function annotationSelection(ref: VersionRef) {
	return {
		key: {
			file: { path: "/fixture/session.jsonl", dev: "1", ino: "2", birthtimeNs: "3" },
			point: { leafId: "persisted-leaf", ancestryDigest: "f".repeat(64), sessionId: "session" },
			bindingId: binding.id,
			ref,
		},
		workspaceId: "workspace",
		generation: binding.generation,
	};
}

function inspectTogether(): () => Promise<void> {
	const both = Promise.withResolvers<void>();
	let inspected = 0;
	return () => {
		inspected += 1;
		if (inspected === 2) {
			both.resolve();
		}
		return both.promise;
	};
}

function bindingAuthority(
	root: StoreRoot,
	scope: LockScope,
	beforeBinding?: () => Promise<void>,
): AnnotationBindingAuthority {
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
	return {
		scope,
		requireCurrent,
		useBinding: async (use) => {
			await beforeBinding?.();
			await namespace.withCommittedBindingAdvances(binding, scope, (_advances, locked) => use(locked));
		},
	};
}

function submit(root: StoreRoot, service: DocumentAnnotations, input: unknown, beforeBinding?: () => Promise<void>) {
	return root.run((scope) => service.submit(input, bindingAuthority(root, scope, beforeBinding)));
}

function replay(root: StoreRoot, service: DocumentAnnotations, input: unknown, beforeBinding?: () => Promise<void>) {
	return root.run((scope) => service.replay(input, bindingAuthority(root, scope, beforeBinding)));
}

function readPage(
	root: StoreRoot,
	service: DocumentAnnotations,
	input: unknown,
	present?: (page: DocumentAnnotationPage) => undefined,
) {
	return root.run((scope) => service.page(input, bindingAuthority(root, scope), present));
}

function earlier(root: StoreRoot, service: DocumentAnnotations, cursor?: string) {
	return root.run((scope) =>
		service.earlierPins(cursor === undefined ? {} : { cursor }, bindingAuthority(root, scope)),
	);
}

const oldAnchor = { kind: "pin", nodeId: "1".repeat(64), position: { x: 0.2, y: 0.75 } };

function addNumberedComments(root: StoreRoot, service: DocumentAnnotations, count: number, start = 0, pinned = false) {
	return pMap(
		Array.from({ length: count }, (_, index) => start + index),
		(expectedRevision) =>
			submit(root, service, {
				expectedRevision,
				operationId: newOperationId(),
				userComment: `Comment ${expectedRevision + 1}`,
				...(pinned ? { pin: oldAnchor } : {}),
			}),
		{ concurrency: 1 },
	);
}

function onStageClosed(notify: () => void | Promise<void>, directory?: string): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				close: async () => {
					await handle.close();
					if (directory === undefined || dirname(path) === directory) {
						await notify();
					}
				},
			};
		},
	};
}

const interruptedInitialisation = [
	{ checkpoint: "namespace", entries: [] },
	{ checkpoint: "records", entries: [""] },
	{ checkpoint: "drafts", entries: ["", "/records"] },
	{ checkpoint: "head", entries: ["", "/drafts", "/records"] },
	{
		checkpoint: "head rename with retained temporaries",
		entries: [
			"",
			"/.atomic-<temporary>.tmp",
			"/.atomic-<temporary>.tmp",
			"/.atomic-<temporary>.tmp",
			"/drafts",
			"/records",
		],
	},
] as const;

type InitialisationCheckpoint = (typeof interruptedInitialisation)[number]["checkpoint"];

async function interruptInitialJournal(
	root: StoreRoot,
	selection: ConstructorParameters<typeof DocumentAnnotations>[1],
	checkpoint: InitialisationCheckpoint,
): Promise<string> {
	const failure = new Error("Interrupted first document journal");
	const admission = Promise.withResolvers<string>();
	const journals = new ReviewJournals(root, {
		directoryIo: {
			...nodeManagedDirectoryIo,
			mkdir: async (path, options) => {
				const child = dirname(path) === root.paths.reviews ? "namespace" : basename(path);
				if (child === "namespace") {
					const namespace = basename(path);
					const lock = join(root.paths.locks, `review-${namespace}.lock`);
					assert.equal(await root.locks.probe(lock), "held");
					admission.resolve(namespace);
				}
				if (checkpoint === child) {
					throw failure;
				}
				return nodeManagedDirectoryIo.mkdir(path, options);
			},
		},
		stageRename: () => {
			throw failure;
		},
		...(checkpoint === "head rename with retained temporaries"
			? { io: { ...nodeAtomicFileIo, unlink: async () => {} } }
			: {}),
	});
	await expect(readPage(root, new DocumentAnnotations(root, selection, journals), {})).rejects.toHaveProperty(
		"cause",
		failure,
	);
	const namespace = await admission.promise;
	if (checkpoint === "head rename with retained temporaries") {
		const directory = join(root.paths.reviews, namespace);
		const names = await readdir(directory);
		const staged = names.find((name) => name.startsWith(".atomic-"));
		assert.ok(staged !== undefined);
		const bytes = await readFile(join(directory, staged));
		await writeFile(join(directory, ".atomic-00000000-0000-4000-8000-000000000001.tmp"), bytes.subarray(0, 19), {
			mode: 0o600,
		});
		await writeFile(join(directory, ".atomic-00000000-0000-4000-8000-000000000002.tmp"), "", { mode: 0o600 });
	}
	return namespace;
}

async function reviewEntries(root: StoreRoot) {
	const journals = await readdir(root.paths.reviews, { recursive: true });
	const locks = await readdir(root.paths.locks);
	return { journals: journals.toSorted(), locks: locks.toSorted() };
}

type DamageJournal = (directory: string, lock: string) => Promise<ReviewJournalOptions | void>;

interface DiscoveryRefusal {
	readonly damage: string;
	readonly error: typeof StorageRecordError | typeof UnsafeStoreEntryError | typeof StorageIoError;
	readonly checkedRecords?: true;
	readonly damageJournal: DamageJournal;
}

const discoveryRefusals: readonly DiscoveryRefusal[] = [
	{
		damage: "committed records without a head",
		error: StorageRecordError,
		checkedRecords: true,
		damageJournal: (directory) => unlink(join(directory, "head.json")),
	},
	{
		damage: "an operation temporary without a head",
		error: StorageRecordError,
		async damageJournal(directory) {
			await unlink(join(directory, "head.json"));
			const temporary = join(directory, "drafts", ".atomic-00000000-0000-4000-8000-000000000000.tmp");
			await writeFile(temporary, "{}", { mode: 0o600 });
		},
	},
	{
		damage: "an owner lock missing from an existing journal",
		error: StorageRecordError,
		damageJournal: (_directory, lock) => unlink(lock),
	},
	{
		damage: "drafts but no records or head",
		error: StorageRecordError,
		async damageJournal(directory) {
			await unlink(join(directory, "head.json"));
			await rm(join(directory, "records"), { recursive: true });
		},
	},
	{
		damage: "a root head temporary but no drafts or head",
		error: StorageRecordError,
		async damageJournal(directory) {
			const head = join(directory, "head.json");
			await rename(head, join(directory, ".atomic-00000000-0000-4000-8000-000000000000.tmp"));
			await rm(join(directory, "drafts"), { recursive: true });
		},
	},
	{
		damage: "a non-zero head temporary with empty children",
		error: StorageRecordError,
		checkedRecords: true,
		async damageJournal(directory) {
			await rename(join(directory, "head.json"), join(directory, ".atomic-00000000-0000-4000-8000-000000000000.tmp"));
			const records = join(directory, "records");
			await rm(records, { recursive: true });
			await mkdir(records, { mode: 0o700 });
		},
	},
	{
		damage: "an arbitrary short head temporary",
		error: StorageRecordError,
		async damageJournal(directory) {
			await unlink(join(directory, "head.json"));
			await writeFile(join(directory, ".atomic-00000000-0000-4000-8000-000000000000.tmp"), '{"no"', { mode: 0o600 });
		},
	},
	{
		damage: "an unreadable initial-head temporary",
		error: StorageRecordError,
		async damageJournal(directory) {
			const path = join(directory, ".atomic-00000000-0000-4000-8000-000000000000.tmp");
			await rename(join(directory, "head.json"), path);
			return {
				io: {
					...nodeAtomicFileIo,
					open: (...args) =>
						args[0] === path
							? Promise.reject(Object.assign(new Error("Unavailable temporary"), { code: "EIO" }))
							: nodeAtomicFileIo.open(...args),
				},
			};
		},
	},
	{
		damage: "a corrupt head",
		error: StorageRecordError,
		damageJournal: (directory) => writeFile(join(directory, "head.json"), "{"),
	},
	{
		damage: "an unknown root entry",
		error: UnsafeStoreEntryError,
		async damageJournal(directory) {
			await unlink(join(directory, "head.json"));
			await mkdir(join(directory, "unknown"), { mode: 0o700 });
		},
	},
	{
		damage: "a symlink child",
		error: UnsafeStoreEntryError,
		async damageJournal(directory) {
			const records = join(directory, "records");
			await unlink(join(directory, "head.json"));
			await rm(records, { recursive: true });
			await symlink(join(directory, "drafts"), records);
		},
	},
	{
		damage: "a head with a missing child directory",
		error: StorageIoError,
		damageJournal: (directory) => rm(join(directory, "records"), { recursive: true }),
	},
	{
		damage: "an unreadable empty records directory",
		error: StorageIoError,
		async damageJournal(directory) {
			await unlink(join(directory, "head.json"));
			const records = join(directory, "records");
			return {
				directoryIo: {
					...nodeManagedDirectoryIo,
					opendir: (path, options) => {
						if (path === records) {
							return Promise.reject(Object.assign(new Error("Unavailable directory"), { code: "EIO" }));
						}
						return nodeManagedDirectoryIo.opendir(path, options);
					},
				},
			};
		},
	},
];

function historicalRootCheckBarrier(root: StoreRoot, lock: string, refused: string, sibling: string) {
	const opened = Promise.withResolvers<void>();
	const refuse = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const probed = Promise.withResolvers<Awaited<ReturnType<StoreRoot["locks"]["probe"]>>>();
	const io = {
		...nodeManagedDirectoryIo,
		async lstat(path: string) {
			const stat = await nodeManagedDirectoryIo.lstat(path);
			if (path === refused) {
				await opened.promise;
				refuse.resolve();
			} else if (path === sibling) {
				opened.resolve();
				await release.promise;
				const observed = root.locks.probe(lock);
				probed.resolve(observed);
				await observed;
			}
			return stat;
		},
	};
	return { io, refusing: refuse.promise, release: release.resolve, probed: probed.promise };
}

function refusedRootPaths(outcome: unknown): readonly string[] {
	assert.ok(outcome instanceof AggregateError, "the refusal must include both historical root checks");
	const errors: readonly unknown[] = outcome.errors;
	return errors
		.map((error) => {
			assert.ok(error instanceof UnsafeStoreEntryError);
			return error.path;
		})
		.toSorted();
}

function firstWriterDuringHistoricalAdmission(root: StoreRoot, checked: readonly string[]) {
	const foundNamespace = Promise.withResolvers<string>();
	const continueAdmission = Promise.withResolvers<void>();
	const reader = new ReviewJournals(root, {
		directoryIo: {
			...nodeManagedDirectoryIo,
			lstat: async (path) => {
				if (dirname(path) === root.paths.reviews && !checked.includes(basename(path))) {
					foundNamespace.resolve(path);
					await continueAdmission.promise;
				}
				return nodeManagedDirectoryIo.lstat(path);
			},
		},
	});
	return { foundNamespace: foundNamespace.promise, continueAdmission: continueAdmission.resolve, reader };
}

function historicalOwnerContention() {
	const owner = new KernelLocks();
	const attempted = Promise.withResolvers<void>();
	const retry = Promise.withResolvers<void>();
	const target: { path?: string } = {};
	let contended = false;
	const reader = new KernelLocks(
		probeFilesystem,
		{
			tryLock: (descriptor) => {
				const acquired = nativeLocks.tryLock(descriptor);
				if (!acquired) {
					contended = true;
					attempted.resolve();
				}
				return acquired;
			},
		},
		{
			...nodeKernelLockIo,
			now: () => 0,
			delay: (milliseconds, signal) => (contended ? retry.promise : nodeKernelLockIo.delay(milliseconds, signal)),
		},
	);
	const locks: KernelLockProvider = {
		acquire: (path, options) =>
			(path === target.path && options?.existingOnly === true ? reader : owner).acquire(path, options),
		probe: (path) => owner.probe(path),
	};
	return {
		locks,
		attempted: attempted.promise,
		retry: retry.resolve,
		observe: (path: string) => {
			target.path = path;
		},
	};
}

type OwnerLockRefusal = "different inode" | "missing identity" | "non-private mode";

function reviewOwnerIdentity(disagreement: OwnerLockRefusal) {
	const native = new KernelLocks();
	const target = { path: "", refuseAt: 0 };
	let acquisitions = 0;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const refuse = path === target.path && options?.existingOnly === true && ++acquisitions === target.refuseAt;
			const lock = await native.acquire(path, options);
			if (!refuse || disagreement === "non-private mode") {
				return lock;
			}
			return {
				run: (use, signal) => lock.run(use, signal),
				close: () => lock.close(),
				...(disagreement === "different inode"
					? {
							ownedFileIdentity: () => {
								const identity = lock.ownedFileIdentity?.();
								assert.ok(identity !== undefined);
								return { ...identity, inode: `${identity.inode}0` };
							},
						}
					: {}),
			};
		},
	};
	return {
		locks,
		acquisitions: () => acquisitions,
		observe(path: string, refuseAt = 1) {
			target.path = path;
			target.refuseAt = refuseAt;
		},
	};
}

function selectedOwnerModeRefusal(path: string, acquisition: number, disagreement: OwnerLockRefusal) {
	const afterAdmissions = acquisition === 1 ? 0 : 2;
	return (admissions: number) =>
		disagreement === "non-private mode" && admissions === afterAdmissions ? chmod(path, 0o644) : Promise.resolve();
}

function initialJournalEntries(journals: readonly string[], namespace: string): readonly string[] {
	return journals
		.filter((entry) => entry === namespace || entry.startsWith(`${namespace}/`))
		.map((entry) => {
			const suffix = entry.slice(namespace.length);
			return suffix.startsWith("/.atomic-") && suffix.endsWith(".tmp") ? "/.atomic-<temporary>.tmp" : suffix;
		});
}

async function damageEarlierJournal(root: StoreRoot, damageJournal: DamageJournal, checkedRecords?: true) {
	const { version } = await seedReferenceVersion(root);
	const service = new DocumentAnnotations(root, annotationSelection(version.ref));
	await (checkedRecords === true ? addNumberedComments(root, service, 1, 0, true) : readPage(root, service, {}));
	const [namespace] = await readdir(root.paths.reviews);
	assert.ok(namespace !== undefined);
	const directory = join(root.paths.reviews, namespace);
	const lock = join(root.paths.locks, `review-${namespace}.lock`);
	return new ReviewJournals(root, (await damageJournal(directory, lock)) ?? {});
}

describe(DocumentAnnotations, () => {
	it("reopens a checked pin and its exact replay only in the original version journal", async () => {
		await withReferenceStore(async (root) => {
			const original = await seedReferenceVersion(root);
			const later = await seedReferenceVersion(root, "later revision");
			const { ref, libraryBundleId } = original.version;
			const selection = annotationSelection(ref);
			const pin = { kind: "pin", nodeId: "1".repeat(64), position: { x: 0.2, y: 0.75 }, context: "Published section" };
			const operationId = newOperationId();
			const userComment = "Private to local review";
			const input = { expectedRevision: 0, operationId, userComment, pin };
			const receipt = await submit(root, new DocumentAnnotations(root, selection), input);
			const { annotationId } = receipt;
			assert.ok(annotationId !== undefined);
			const reopened = new DocumentAnnotations(root, selection);
			await expect(replay(root, reopened, input)).resolves.toStrictEqual({ operationId, annotationId, revision: 1 });
			await expect(
				replay(root, reopened, { ...input, pin: { ...pin, position: { x: 0.5, y: 0.75 } } }),
			).rejects.toMatchObject({ name: "ReviewConflictError", kind: "operation" });
			await expect(readPage(root, reopened, {})).resolves.toStrictEqual({
				revision: 1,
				items: [{ id: annotationId, ref, kind: "pin", userComment, submittedFrom: "trusted-shell", pin }],
			});
			const laterJournal = new DocumentAnnotations(root, annotationSelection(later.version.ref));
			const laterPage = await readPage(root, laterJournal, {});
			const laterReplay = await replay(root, laterJournal, input);
			const { records } = await root.run((scope) =>
				new RetainedReferences(root).run(scope, (fence) => fence.inspect()),
			);
			const retained = records.filter(({ owner }) => owner.kind === "review-composition").map(({ target }) => target);
			expect({ laterPage, laterReplay, retained }).toStrictEqual({
				laterPage: { revision: 0, items: [] },
				laterReplay: undefined,
				retained: [{ kind: "published", ref, libraryBundleId }],
			});
		});
	});

	it("continues earlier pin discovery across an empty version window and a partially read journal", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
			await addNumberedComments(root, origin, 12, 0, true);
			await addNumberedComments(root, origin, 12, 12);
			const versions = await pMap(
				Array.from({ length: 9 }, (_, index) => index + 2),
				(index) => seedReferenceVersion(root, `Published version ${index}`),
				{ concurrency: 1 },
			);
			const newest = versions.at(-1);
			assert.ok(newest !== undefined);
			const selected = annotationSelection(newest.version.ref);
			const target = new DocumentAnnotations(root, selected);
			await readPage(root, target, {});
			const first = await earlier(root, target);
			assert.ok(first.nextCursor !== undefined);
			await expect(earlier(root, new DocumentAnnotations(root, selected), first.nextCursor)).rejects.toBeInstanceOf(
				DocumentAnnotationCursorError,
			);
			const emptyJournalPart = await earlier(root, target, first.nextCursor);
			assert.ok(emptyJournalPart.nextCursor !== undefined);
			const pinPart = await earlier(root, target, emptyJournalPart.nextCursor);
			assert.ok(pinPart.nextCursor !== undefined);
			const oldest = await earlier(root, target, pinPart.nextCursor);
			const pages = [first, emptyJournalPart, pinPart, oldest].map(({ items }) =>
				items.map(({ comment, version }) => ({ comment, version })),
			);
			expect({ pages, exhausted: oldest.nextCursor === undefined }).toStrictEqual({
				pages: [
					[],
					[],
					Array.from({ length: 8 }, (_, index) => ({ comment: `Comment ${12 - index}`, version: 1 })),
					[4, 3, 2, 1].map((number) => ({ comment: `Comment ${number}`, version: 1 })),
				],
				exhausted: true,
			});
			const refreshed = await earlier(root, target);
			assert.ok(refreshed.nextCursor !== undefined);
			await submit(root, target, { operationId: newOperationId(), expectedRevision: 0, userComment: "Selected only" });
			await expect(earlier(root, target, refreshed.nextCursor)).rejects.toStrictEqual(
				new ReviewConflictError("revision"),
			);
		});
	});

	it.each(interruptedInitialisation)(
		"discovers older pins past a first journal interrupted at $checkpoint",
		async ({ checkpoint, entries }) => {
			await withReferenceStore(async (root) => {
				const { version: original } = await seedReferenceVersion(root);
				const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
				await addNumberedComments(root, origin, 1, 0, true);
				const originalPage = await readPage(root, origin, {});
				const [old] = originalPage.items;
				assert.ok(old?.pin);
				const pin = { annotationId: old.id, comment: old.userComment, version: old.ref.version };
				const { version: interrupted } = await seedReferenceVersion(root, "Interrupted review");
				const { version: selected } = await seedReferenceVersion(root, "Selected review");
				const selection = annotationSelection(interrupted.ref);
				const namespace = await interruptInitialJournal(root, selection, checkpoint);
				const target = new DocumentAnnotations(root, annotationSelection(selected.ref));
				await readPage(root, target, {});
				const before = await reviewEntries(root);
				expect(before.locks).toContain(`review-${namespace}.lock`);
				expect(initialJournalEntries(before.journals, namespace)).toStrictEqual(entries);
				await expect(earlier(root, target)).resolves.toStrictEqual({ items: [pin] });
				await expect(reviewEntries(root)).resolves.toStrictEqual(before);
				await expect(readPage(root, new DocumentAnnotations(root, selection), {})).resolves.toStrictEqual({
					items: [],
					revision: 0,
				});
			});
		},
	);

	it("joins a live first owner created during earlier-history admission and returns its committed pin", async () => {
		const contention = historicalOwnerContention();
		await withReferenceStore(
			async (root) => {
				const { version: original } = await seedReferenceVersion(root);
				const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
				await addNumberedComments(root, origin, 1, 0, true);
				const page = await readPage(root, origin, {});
				const [old] = page.items;
				assert.ok(old?.pin);
				const pin = { annotationId: old.id, comment: old.userComment, version: old.ref.version };
				const { version: firstReview } = await seedReferenceVersion(root, "Concurrent first review");
				const { version: selected } = await seedReferenceVersion(root, "Selected review");
				const selection = annotationSelection(selected.ref);
				await readPage(root, new DocumentAnnotations(root, selection), {});
				const existing = await readdir(root.paths.reviews);
				const admission = firstWriterDuringHistoricalAdmission(root, existing);
				const discovery = earlier(root, new DocumentAnnotations(root, selection, admission.reader));
				void Promise.allSettled([discovery]);
				const directory = await Promise.race([
					admission.foundNamespace,
					discovery.then(() => assert.fail("Earlier did not observe a missing first owner")),
				]);
				const lock = join(root.paths.locks, `review-${basename(directory)}.lock`);
				const staged = Promise.withResolvers<void>();
				const commit = Promise.withResolvers<void>();
				const journals = new ReviewJournals(root, {
					io: onStageClosed(
						async () => {
							staged.resolve();
							await commit.promise;
						},
						join(directory, "records"),
					),
				});
				const writer = new DocumentAnnotations(root, annotationSelection(firstReview.ref), journals);
				const userComment = "Pin from the live first writer";
				const writerWork: { pending?: ReturnType<typeof submit> } = {};
				try {
					await expect(nodeManagedDirectoryIo.lstat(lock)).rejects.toHaveProperty("code", "ENOENT");
					const writing = submit(root, writer, {
						operationId: newOperationId(),
						expectedRevision: 0,
						userComment,
						pin: oldAnchor,
					});
					writerWork.pending = writing;
					await Promise.race([
						staged.promise,
						writing.then(() => assert.fail("First writer finished without staging")),
					]);
					contention.observe(lock);
					admission.continueAdmission();
					await Promise.race([
						contention.attempted,
						discovery.then(() => assert.fail("Earlier bypassed the live owner")),
					]);
					await expect(root.locks.probe(lock)).resolves.toBe("held");
					commit.resolve();
					const { annotationId } = await writing;
					assert.ok(annotationId !== undefined);
					contention.retry();
					await expect(discovery).resolves.toStrictEqual({
						items: [{ annotationId, comment: userComment, version: firstReview.ref.version }, pin],
					});
					await expect(root.locks.probe(lock)).resolves.toBe("free");
				} finally {
					admission.continueAdmission();
					commit.resolve();
					contention.retry();
					await Promise.allSettled([writerWork.pending, discovery]);
				}
			},
			{ locks: contention.locks },
		);
	});

	it.each(["different inode", "missing identity"] as const)(
		"refuses an earlier journal with %s from the native descriptor identity provider",
		async (disagreement) => {
			const fixture = reviewOwnerIdentity(disagreement);
			const { locks } = fixture;
			await withReferenceStore(
				async (root) => {
					const { version: original } = await seedReferenceVersion(root);
					await readPage(root, new DocumentAnnotations(root, annotationSelection(original.ref)), {});
					const [owner] = await readdir(root.paths.reviews);
					assert.ok(owner !== undefined);
					const path = join(root.paths.locks, `review-${owner}.lock`);
					fixture.observe(path);
					const { version: selected } = await seedReferenceVersion(root, "Selected review");
					const target = new DocumentAnnotations(root, annotationSelection(selected.ref));
					await readPage(root, target, {});
					const result = await earlier(root, target).catch((error: unknown) => error);
					expect({ result, acquisitions: fixture.acquisitions(), released: await locks.probe(path) }).toStrictEqual({
						result: new UnsafeStoreEntryError(path),
						acquisitions: 1,
						released: "free",
					});
				},
				{ locks },
			);
		},
	);

	it.each([
		["initial snapshot", "different inode", 1, 1],
		["final delivery", "different inode", 2, 2],
		["initial snapshot", "missing identity", 1, 1],
		["final delivery", "missing identity", 2, 2],
		["initial snapshot", "non-private mode", 1, 0],
		["final delivery", "non-private mode", 2, 1],
	] as const)("refuses Earlier at the selected %s with %s", async (_phase, disagreement, refuseAt, acquired) => {
		const fixture = reviewOwnerIdentity(disagreement);
		await withReferenceStore(
			async (root) => {
				const { version: original } = await seedReferenceVersion(root);
				const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
				await addNumberedComments(root, origin, 1, 0, true);
				const [historicalOwner] = await readdir(root.paths.reviews);
				assert.ok(historicalOwner !== undefined);
				const { version: selected } = await seedReferenceVersion(root, "Selected review");
				const target = new DocumentAnnotations(root, annotationSelection(selected.ref));
				await readPage(root, target, {});
				const owners = await readdir(root.paths.reviews);
				const owner = owners.find((directory) => directory !== historicalOwner);
				assert.ok(owner !== undefined);
				const path = join(root.paths.locks, `review-${owner}.lock`);
				fixture.observe(path, refuseAt);
				let admissions = 0;
				const delivered: unknown[] = [];
				const refuseMode = selectedOwnerModeRefusal(path, refuseAt, disagreement);
				await refuseMode(admissions);
				const result = await root
					.run((scope) => {
						const authority = bindingAuthority(root, scope, () => refuseMode(++admissions));
						return target.earlierPins({}, authority, (page) => {
							delivered.push(page);
						});
					})
					.catch((error: unknown) => error);
				expect({
					result,
					admissions,
					acquisitions: fixture.acquisitions(),
					delivered,
					released: await root.locks.probe(path),
				}).toStrictEqual({
					result: new UnsafeStoreEntryError(path),
					admissions: refuseAt,
					acquisitions: acquired,
					delivered: [],
					released: "free",
				});
			},
			{ locks: fixture.locks },
		);
	});

	it("joins both refused historical root checks under the owner lock", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			await readPage(root, new DocumentAnnotations(root, annotationSelection(original.ref)), {});
			const [owner] = await readdir(root.paths.reviews);
			assert.ok(owner !== undefined);
			const directory = join(root.paths.reviews, owner);
			const lock = join(root.paths.locks, `review-${owner}.lock`);
			const refused = join(directory, ".atomic-00000000-0000-4000-8000-000000000001.tmp");
			const sibling = join(directory, ".atomic-00000000-0000-4000-8000-000000000002.tmp");
			await symlink(join(directory, "head.json"), refused);
			await symlink(join(directory, "head.json"), sibling);
			const barrier = historicalRootCheckBarrier(root, lock, refused, sibling);
			const journals = new ReviewJournals(root, { directoryIo: barrier.io });
			const { version: selected } = await seedReferenceVersion(root, "Selected review");
			const target = new DocumentAnnotations(root, annotationSelection(selected.ref), journals);
			await readPage(root, target, {});
			const settled = earlier(root, target).catch((error: unknown) => error);
			try {
				const entered = await Promise.race([barrier.refusing.then(() => true), settled.then(() => false)]);
				assert.ok(entered, "both historical root checks must be admitted");
			} finally {
				barrier.release();
			}
			const [outcome, during] = await Promise.all([settled, barrier.probed]);
			expect({ paths: refusedRootPaths(outcome), during, after: await root.locks.probe(lock) }).toStrictEqual({
				paths: [refused, sibling],
				during: "held",
				after: "free",
			});
		});
	});

	it.each(discoveryRefusals)("refuses earlier discovery with $damage", async (fixture) => {
		await withReferenceStore(async (root) => {
			const journals = await damageEarlierJournal(root, fixture.damageJournal, fixture.checkedRecords);
			const { version: selected } = await seedReferenceVersion(root, "Selected review");
			const target = new DocumentAnnotations(root, annotationSelection(selected.ref), journals);
			await readPage(root, target, {});
			const before = await reviewEntries(root);
			await expect(earlier(root, target)).rejects.toBeInstanceOf(fixture.error);
			await expect(reviewEntries(root)).resolves.toStrictEqual(before);
		});
	});

	it("does not deliver earlier pins if a selected Add commits before final binding admission", async () => {
		await withReferenceStore(async (root) => {
			const { version: original } = await seedReferenceVersion(root);
			const { version: selected } = await seedReferenceVersion(root, "Later route");
			const origin = new DocumentAnnotations(root, annotationSelection(original.ref));
			await addNumberedComments(root, origin, 1, 0, true);
			const originalPage = await readPage(root, origin, {});
			const [old] = originalPage.items;
			assert.ok(old?.pin);
			const pin = { annotationId: old.id, comment: old.userComment, version: old.ref.version };
			const selection = annotationSelection(selected.ref);
			const writer = new DocumentAnnotations(root, selection);
			const reader = new DocumentAnnotations(root, selection);
			await readPage(root, reader, {});
			const prepared = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const delivered: unknown[] = [];
			const admissions = [
				() => Promise.resolve(),
				() => {
					prepared.resolve();
					return release.promise;
				},
			].values();
			const reading = root.run((scope) => {
				const authority = bindingAuthority(root, scope, () => {
					const next = admissions.next().value;
					assert.ok(next !== undefined);
					return next();
				});
				return reader.earlierPins({}, authority, (page) => {
					delivered.push(page);
				});
			});
			try {
				await Promise.race([
					prepared.promise,
					reading.then(() => assert.fail("Earlier skipped final binding admission")),
				]);
				await submit(root, writer, {
					operationId: newOperationId(),
					expectedRevision: 0,
					userComment: "Selected only",
				});
			} finally {
				release.resolve();
			}
			await expect(reading).rejects.toStrictEqual(new ReviewConflictError("revision"));
			expect(delivered).toStrictEqual([]);
			await expect(earlier(root, reader)).resolves.toStrictEqual({ items: [pin] });
		});
	});

	it("writes neither retention nor an annotation when authority expires during ledger staging", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const available = new AbortController();
			const io = onStageClosed(() => {
				available.abort(new ReviewConflictError("authority"));
			});
			const retained = new RetainedReferences(root, undefined, io);
			const service = new DocumentAnnotations(
				root,
				annotationSelection(version.ref),
				new ReviewJournals(root),
				retained,
			);
			const inspect = () => root.run((scope) => retained.run(scope, (fence) => fence.inspect()));
			const before = await inspect();
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Cancelled before retention" };
			const pending = root.run((scope) =>
				service.submit(input, {
					...bindingAuthority(root, scope),
					requireCurrent: () => {
						available.signal.throwIfAborted();
					},
				}),
			);
			await expect(pending).rejects.toMatchObject({
				name: "AtomicFileError",
				cause: new ReviewConflictError("authority"),
			});
			assert.ok(available.signal.aborted);
			expect({ ledger: await inspect(), page: await readPage(root, service, {}) }).toStrictEqual({
				ledger: before,
				page: { revision: 0, items: [] },
			});
		});
	});

	it("retains the version without adding an annotation when authority expires during head staging", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const { ref, libraryBundleId } = version;
			const selection = annotationSelection(ref);
			const pageBefore = await readPage(root, new DocumentAnnotations(root, selection), {});
			const [collection] = await readdir(root.paths.reviews);
			assert.ok(collection !== undefined);
			const headDirectory = join(root.paths.reviews, collection);
			const available = new AbortController();
			const io = onStageClosed(() => {
				available.abort(new ReviewConflictError("authority"));
			}, headDirectory);
			const service = new DocumentAnnotations(root, selection, new ReviewJournals(root, { io }));
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Cancelled before head" };
			const pending = root.run((scope) =>
				service.submit(input, {
					...bindingAuthority(root, scope),
					requireCurrent: () => {
						available.signal.throwIfAborted();
					},
				}),
			);
			await expect(pending).rejects.toMatchObject({
				name: "AtomicFileError",
				cause: new ReviewConflictError("authority"),
			});
			const { records } = await root.run((scope) =>
				new RetainedReferences(root).run(scope, (fence) => fence.inspect()),
			);
			const retained = records.filter(({ owner }) => owner.kind === "review-composition").map(({ target }) => target);
			expect({ retained, page: await readPage(root, service, {}) }).toStrictEqual({
				retained: [{ kind: "published", ref, libraryBundleId }],
				page: pageBefore,
			});
		});
	});

	it("rejects a review directory that changed before journal admission", async () => {
		await withReferenceStore(async (root) => {
			const owner = { sessionId: "session", workspaceId: "workspace", branchId: "point", bindingId: binding.id };
			const displaced = join(root.path, "displaced-reviews");
			const replacement = join(root.path, "replacement-reviews");
			const opened = root.run(async (scope) => {
				await rename(root.paths.reviews, displaced);
				await mkdir(root.paths.reviews, { mode: 0o700 });
				try {
					await new ReviewJournals(root).inspectDocumentPage(owner, scope, { limit: 1, continuation: undefined });
				} finally {
					await rename(root.paths.reviews, replacement);
					await rename(displaced, root.paths.reviews);
				}
			});
			await expect(opened).rejects.toBeInstanceOf(UnsafeStoreEntryError);
		});
	});

	it.each(["references", "tombstones"] as const)(
		"rejects a replaced %s directory before retention and append",
		async (name) => {
			await withReferenceStore(async (root) => {
				const { version } = await seedReferenceVersion(root);
				const service = new DocumentAnnotations(root, annotationSelection(version.ref));
				const retained = new RetainedReferences(root);
				const inspect = () => root.run((scope) => retained.run(scope, (fence) => fence.inspect()));
				const before = { ledger: await inspect(), page: await readPage(root, service, {}) };
				const directory = root.paths[name];
				const displaced = join(root.path, "displaced-ledger");
				const replacement = join(root.path, "replacement-ledger");
				const pending = submit(
					root,
					service,
					{ expectedRevision: 0, operationId: newOperationId(), userComment: "No append on changed storage" },
					async () => {
						await rename(directory, displaced);
						await mkdir(directory, { mode: 0o700 });
					},
				);
				try {
					await expect(pending).rejects.toBeInstanceOf(UnsafeStoreEntryError);
					await expect(readdir(directory)).resolves.toStrictEqual([]);
				} finally {
					await rename(directory, replacement);
					await rename(displaced, directory);
				}
				expect({ ledger: await inspect(), page: await readPage(root, service, {}) }).toStrictEqual(before);
			});
		},
	);

	it("returns the same receipt to two identical requests that inspect before either commits", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const service = new DocumentAnnotations(root, annotationSelection(version.ref));
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Identical add" };
			const beforeBinding = inspectTogether();
			const [first, second] = await Promise.all([
				submit(root, service, input, beforeBinding),
				submit(root, service, input, beforeBinding),
			]);
			expect(second).toStrictEqual(first);
			await expect(readPage(root, service, {})).resolves.toStrictEqual({
				revision: 1,
				items: [
					{
						id: first.annotationId,
						ref: version.ref,
						kind: "document",
						userComment: input.userComment,
						submittedFrom: "trusted-shell",
					},
				],
			});
		});
	});

	it("replays only the original committed Add and checks absence without staging or retaining", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const writer = new DocumentAnnotations(root, selection);
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "  Original\ncomment  " };
			const receipt = await submit(root, writer, input);
			await submit(root, writer, { expectedRevision: 1, operationId: newOperationId(), userComment: "Later" });
			const stages: string[] = [];
			const retained = new RetainedReferences(
				root,
				undefined,
				onStageClosed(() => {
					stages.push("retention");
				}),
			);
			const journals = new ReviewJournals(root, {
				io: onStageClosed(() => {
					stages.push("journal");
				}),
			});
			const reader = new DocumentAnnotations(root, selection, journals, retained);
			const inspect = () => root.run((scope) => retained.run(scope, (fence) => fence.inspect()));
			const before = { ledger: await inspect(), page: await readPage(root, writer, {}) };

			await expect(replay(root, reader, input)).resolves.toStrictEqual(receipt);
			await expect(replay(root, reader, { ...input, userComment: input.userComment.trim() })).rejects.toStrictEqual(
				new ReviewConflictError("operation"),
			);
			await expect(replay(root, reader, { ...input, expectedRevision: 1 })).rejects.toStrictEqual(
				new ReviewConflictError("operation"),
			);
			await expect(
				replay(root, reader, { ...input, expectedRevision: 2, operationId: newOperationId() }),
			).resolves.toBeUndefined();
			expect({ ledger: await inspect(), page: await readPage(root, writer, {}), stages }).toStrictEqual({
				...before,
				stages: [],
			});
		});
	});

	it.each([
		{ missing: "journal and owner lock", prepare: () => {}, error: StorageIoError },
		{
			missing: "journal directory",
			prepare: async (root: StoreRoot, service: DocumentAnnotations) => {
				await readPage(root, service, {});
				const [collection] = await readdir(root.paths.reviews);
				assert.ok(collection !== undefined);
				await rename(join(root.paths.reviews, collection), join(root.path, "displaced-journal"));
			},
			error: StorageIoError,
		},
		{
			missing: "head",
			prepare: async (root: StoreRoot, service: DocumentAnnotations) => {
				await readPage(root, service, {});
				const [collection] = await readdir(root.paths.reviews);
				assert.ok(collection !== undefined);
				await unlink(join(root.paths.reviews, collection, "head.json"));
			},
			error: StorageRecordError,
		},
		{
			missing: "owner lock",
			prepare: async (root: StoreRoot, service: DocumentAnnotations) => {
				await readPage(root, service, {});
				const locks = await readdir(root.paths.locks);
				const lock = locks.find((name) => name.startsWith("review-"));
				assert.ok(lock !== undefined);
				await unlink(join(root.paths.locks, lock));
			},
			error: StorageIoError,
		},
	])("does not initialise or report definite absence with a missing $missing", async ({ prepare, error }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const service = new DocumentAnnotations(root, annotationSelection(version.ref));
			await prepare(root, service);
			const entries = async () => {
				const journal = await readdir(root.paths.reviews, { recursive: true });
				const locks = await readdir(root.paths.locks);
				return { journal: journal.toSorted(), locks: locks.toSorted() };
			};
			const before = await entries();
			await expect(
				replay(root, service, { expectedRevision: 0, operationId: newOperationId(), userComment: "Unknown" }),
			).rejects.toBeInstanceOf(error);
			await expect(entries()).resolves.toStrictEqual(before);
		});
	});

	it("rechecks an absent Add when another request commits it before binding admission", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const writer = new DocumentAnnotations(root, selection);
			await readPage(root, writer, {});
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Committed during replay" };
			const committed: { receipt?: Awaited<ReturnType<typeof submit>> } = {};
			const receipt = await replay(root, new DocumentAnnotations(root, selection), input, async () => {
				committed.receipt ??= await submit(root, writer, input);
			});
			assert.ok(committed.receipt !== undefined);
			expect(receipt).toStrictEqual(committed.receipt);
		});
	});

	it("does not return a checked replay if authority expires during binding drainage", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const service = new DocumentAnnotations(root, annotationSelection(version.ref));
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Already committed" };
			await submit(root, service, input);
			const available = new AbortController();
			const failure = new ReviewConflictError("authority");
			const pending = root.run((scope) => {
				const authority = bindingAuthority(root, scope);
				return service.replay(input, {
					scope,
					requireCurrent: () => {
						available.signal.throwIfAborted();
					},
					useBinding: async (use) => {
						await authority.useBinding(use);
						available.abort(failure);
					},
				});
			});
			await expect(pending).rejects.toStrictEqual(failure);
		});
	});

	it("reads a page outside the publication fence and never presents it after the head advances", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const writer = new DocumentAnnotations(root, selection);
			await submit(root, writer, { expectedRevision: 0, operationId: newOperationId(), userComment: "First" });
			const reader = observeSubmissionReads(async () => {
				assert.equal(await root.locks.probe(join(root.paths.locks, "operations.lock")), "free");
				await submit(root, writer, { expectedRevision: 1, operationId: newOperationId(), userComment: "New head" });
			});
			const service = new DocumentAnnotations(root, selection, new ReviewJournals(root, { reader }));
			const pages: DocumentAnnotationPage[] = [];
			const reading = readPage(root, service, {}, (page) => {
				pages.push(page);
			});
			await expect(reading).rejects.toStrictEqual(new ReviewConflictError("revision"));
			expect(pages).toStrictEqual([]);
		});
	});

	it.each(["page", "replay", "submit receipt", "append"] as const)(
		"rejects %s when the inspected records directory changes",
		async (action) => {
			await withReferenceStore(async (root) => {
				const { version } = await seedReferenceVersion(root);
				const service = new DocumentAnnotations(root, annotationSelection(version.ref));
				const first = { expectedRevision: 0, operationId: newOperationId(), userComment: "Original comment" };
				const receipt = await submit(root, service, first);
				const [collection] = await readdir(root.paths.reviews);
				assert.ok(collection !== undefined);
				const directory = join(root.paths.reviews, collection);
				const records = join(directory, "records");
				const displaced = join(root.path, "displaced-records");
				const replacement = join(root.path, "replacement-records");
				const replaceBeforeBinding = async () => {
					await rename(records, displaced);
					await mkdir(records, { mode: 0o700 });
				};
				const pages: DocumentAnnotationPage[] = [];
				const pending = root.run<unknown>((scope) => {
					const authority = bindingAuthority(root, scope, replaceBeforeBinding);
					const next = { expectedRevision: 1, operationId: newOperationId(), userComment: "Second comment" };
					const requests = {
						page: () =>
							service.page({}, authority, (page) => {
								pages.push(page);
							}),
						replay: () => service.replay(first, authority),
						"submit receipt": () => service.submit(first, authority),
						append: () => service.submit(next, authority),
					};
					return requests[action]();
				});
				try {
					await expect(pending).rejects.toBeInstanceOf(UnsafeStoreEntryError);
					expect({ pages, writes: await readdir(records) }).toStrictEqual({ pages: [], writes: [] });
				} finally {
					await rename(records, replacement);
					await rename(displaced, records);
				}
				await expect(submit(root, service, first)).resolves.toStrictEqual(receipt);
			});
		},
	);

	it("allows publication while reading annotation history", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			await submit(root, new DocumentAnnotations(root, selection), {
				expectedRevision: 0,
				operationId: newOperationId(),
				userComment: "First",
			});
			const artefact = parseIdentifier("artefact", "artefact_22222222-2222-4222-8222-222222222222");
			const unrelated = parseIdentifier("binding", "binding_22222222-2222-4222-8222-222222222222");
			assert.ok(artefact.ok);
			assert.ok(unrelated.ok);
			const publish = async () => {
				const protocol = new PublicationProtocol();
				protocol.binding = {
					...protocol.binding,
					artefactId: artefact.value,
					id: unrelated.value,
					feedback: { ...binding.feedback, bindingId: unrelated.value },
				};
				const request = publicationInput();
				const result = await root.run((scope) =>
					new Publications(root, protocol).publish(
						{
							...request,
							origin: { ...request.origin, bindingId: unrelated.value },
							request: { ...request.request, bindingId: unrelated.value },
						},
						scope,
					),
				);
				return result.version.ref;
			};
			const observed: { publication?: ReturnType<typeof publish> } = {};
			const journals = new ReviewJournals(root, {
				reader: observeSubmissionReads(async () => {
					assert.equal(await root.locks.probe(join(root.paths.locks, "operations.lock")), "free");
					await (observed.publication ??= publish());
				}),
			});
			const service = new DocumentAnnotations(root, selection, journals);
			const operationId = newOperationId();
			await expect(
				submit(root, service, { expectedRevision: 1, operationId, userComment: "Second" }),
			).resolves.toMatchObject({ operationId, revision: 2 });
			assert.ok(observed.publication);
			await expect(observed.publication).resolves.toStrictEqual({ artefactId: artefact.value, version: 1 });
		});
	});

	it("refuses stale absence after the head advances past an uncommitted annotation", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const competing = new DocumentAnnotations(root, selection);
			await submit(root, competing, { expectedRevision: 0, operationId: newOperationId(), userComment: "First" });
			const input = { expectedRevision: 1, operationId: newOperationId(), userComment: "Interrupted" };
			const failure = new Error("Fixture stopped before the head rename");
			const interrupted = new DocumentAnnotations(
				root,
				selection,
				new ReviewJournals(root, {
					rename: () => {
						throw failure;
					},
				}),
			);
			const advance = async () => {
				await expect(submit(root, interrupted, input)).rejects.toMatchObject({
					name: "AtomicFileError",
					cause: failure,
				});
				await submit(root, competing, { expectedRevision: 1, operationId: newOperationId(), userComment: "Competing" });
			};
			const observed: { advance?: Promise<void> } = {};
			const reader = observeSubmissionReads(async () => {
				await (observed.advance ??= advance());
			});
			const service = new DocumentAnnotations(root, selection, new ReviewJournals(root, { reader }));
			await expect(submit(root, service, input)).rejects.toStrictEqual(new ReviewConflictError("revision"));
			await expect(submit(root, competing, input)).rejects.toStrictEqual(new ReviewConflictError("revision"));
			await expect(replay(root, service, input)).resolves.toBeUndefined();
			const page = await readPage(root, competing, {});
			expect({ revision: page.revision, comments: page.items.map((item) => item.userComment) }).toStrictEqual({
				revision: 2,
				comments: ["Competing", "First"],
			});
		});
	});

	it.each([
		{ action: "submit", run: submit },
		{ action: "replay", run: replay },
	])("limits $action to two head changes and returns the original receipt once stable", async ({ run }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const service = new DocumentAnnotations(root, selection);
			const competing = new DocumentAnnotations(root, selection);
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "  Original\ncomment  " };
			const receipt = await submit(root, service, input);
			let attempts = 0;
			const pending = run(root, service, input, async () => {
				assert.ok(attempts < 2);
				const expectedRevision = receipt.revision + attempts;
				attempts += 1;
				await submit(root, competing, {
					expectedRevision,
					operationId: newOperationId(),
					userComment: `Unrelated comment ${attempts}`,
				});
			});
			await expect(pending).rejects.toBeInstanceOf(DocumentAnnotationSubmissionUnverifiedError);
			expect(attempts).toBe(2);
			await expect(run(root, service, input)).resolves.toStrictEqual(receipt);
			const page = await readPage(root, service, {});
			expect({ revision: page.revision, comments: page.items.map(({ userComment }) => userComment) }).toStrictEqual({
				revision: 3,
				comments: ["Unrelated comment 2", "Unrelated comment 1", input.userComment],
			});
		});
	});

	it("recovers the exact receipt if head replacement reports an error after committing", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const selection = annotationSelection(version.ref);
			const journal = new ReviewJournals(root, {
				rename: (source, destination) => {
					nodeAtomicMetadataIo.rename(source, destination);
					throw new Error("Fixture reported a failure after head replacement");
				},
			});
			const input = { expectedRevision: 0, operationId: newOperationId(), userComment: "Committed once" };
			const receipt = await submit(root, new DocumentAnnotations(root, selection, journal), input);
			const reopened = new DocumentAnnotations(root, selection);
			await expect(submit(root, reopened, input)).resolves.toStrictEqual(receipt);
			await expect(readPage(root, reopened, {})).resolves.toStrictEqual({
				revision: 1,
				items: [
					{
						id: receipt.annotationId,
						ref: version.ref,
						kind: "document",
						userComment: input.userComment,
						submittedFrom: "trusted-shell",
					},
				],
			});
		});
	});

	it("reads only committed annotations, and only in the annotation journal for the same owner", async () => {
		await withReferenceStore(async (root) => {
			const failure = new Error("Fixture stopped before the head rename");
			const owner = {
				sessionId: "session",
				workspaceId: "workspace",
				branchId: "annotation-scope",
				bindingId: binding.id,
			};
			const blocked = new ReviewJournals(root, {
				rename: () => {
					throw failure;
				},
			});
			const operationId = newOperationId();
			const request = { limit: 1, continuation: undefined };
			const stored = await root.run(async (scope) => {
				const { snapshot } = await blocked.inspectDocumentPage(owner, scope, request);
				return snapshot.run(scope, async (journal) => {
					const { scope: id } = journal.head;
					const annotationId = reviewAnnotationId(id, operationId);
					const { ref } = allocation;
					const commit: ReviewCommit = {
						schemaVersion: 1,
						scope: id,
						operation: { operationId, revision: 1, digest: "1".repeat(64), action: "submit", annotationId },
						ref,
						bindingGeneration: binding.generation,
						submitted: {
							bindingGeneration: binding.generation,
							anchor: { kind: "document" },
							submissionPoint: { leafDigest: "3".repeat(64), ancestryDigest: "2".repeat(64) },
							annotation: {
								id: annotationId,
								ref,
								userComment: "Only committed text is visible",
								kind: "document",
								submittedFrom: "trusted-shell",
							},
						},
					};
					await expect(journal.append(commit, requireCurrent, requireCurrent)).rejects.toMatchObject({
						name: "AtomicFileError",
						cause: failure,
					});
					return commit;
				});
			});
			const journal = new ReviewJournals(root);
			const idOfStagedRecord = reviewDigest(stored);
			const unissued = { token: idOfStagedRecord, id: idOfStagedRecord, revision: 1 };
			await expect(
				root.run((scope) => journal.inspectDocumentPage(owner, scope, { limit: 1, continuation: unissued })),
			).rejects.toMatchObject({ name: "InputValidationError" });
			await root.run(async (scope) => {
				const { snapshot } = await journal.inspectDocumentPage(owner, scope, request);
				await snapshot.run(scope, (opened) => opened.append(stored, requireCurrent, requireCurrent));
			});
			const { page } = await root.run((scope) => journal.inspectDocumentPage(owner, scope, request));
			const legacy = await root.run((scope) => journal.run(owner, scope, (opened) => opened.submitted("fixture", 1)));
			expect({ page, legacy }).toStrictEqual({ page: { items: [stored.submitted] }, legacy: { items: [] } });
		});
	});

	it("continues from the checked position with one lookahead and retains the original version", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const reads: unknown[] = [];
			const journals = new ReviewJournals(root, {
				reader: observeSubmissionReads((point) => {
					reads.push(point);
				}),
			});
			const selection = annotationSelection(version.ref);
			const { leafId, ancestryDigest } = selection.key.point;
			const submissionPoint = { leafDigest: reviewDigest(["pi-artefacts:annotation-leaf:v1", leafId]), ancestryDigest };
			const service = new DocumentAnnotations(root, selection, journals);
			await pMap(
				[0, 1, 2, 3, 4, 5],
				(revision) => {
					const input = {
						expectedRevision: revision,
						operationId: newOperationId(),
						userComment: `Comment ${revision}`,
					};
					return submit(root, service, input);
				},
				{ concurrency: 1 },
			);
			const page = (input: unknown) => readPage(root, service, input);
			const first = await page({ limit: 1 });
			assert.ok(first.nextCursor !== undefined);
			const second = await page({ limit: 1, cursor: first.nextCursor });
			assert.ok(second.nextCursor !== undefined);
			reads.length = 0;
			const third = await page({ limit: 1, cursor: second.nextCursor });
			const checked = reads.splice(0);
			const repeated = await page({ limit: 1, cursor: second.nextCursor });
			const { records } = await root.run((scope) =>
				new RetainedReferences(root).run(scope, (fence) => fence.inspect()),
			);
			const claim = records.find(({ owner }) => owner.kind === "review-composition");
			expect({
				comments: third.items.map(({ userComment }) => userComment),
				repeated,
				originals: checked,
				retained: claim?.target,
			}).toStrictEqual({
				comments: ["Comment 3"],
				repeated: third,
				originals: [submissionPoint, submissionPoint],
				retained: { kind: "published", ref: version.ref, libraryBundleId: version.libraryBundleId },
			});
		});
	});
});
