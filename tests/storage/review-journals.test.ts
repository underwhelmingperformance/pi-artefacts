import { readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodeReviewHead,
	REVIEW_RECORD_MAXIMUM_BYTES,
	ReviewConflictError,
	reviewAnnotationId,
	reviewDigest,
	reviewReceipt,
	reviewScope,
	saveReviewInput,
} from "../../src/domain/review-journal.ts";
import type { ReviewCommit, ReviewDraft, ReviewReceipt } from "../../src/domain/review-journal.ts";
import type { ReviewOwner } from "../../src/domain/review-owner.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { ReviewService } from "../../src/service/review-service.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { CheckedJsonRecordReader } from "../../src/storage/checked-json-record.ts";
import { nodeManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import { ReferenceProtectionError } from "../../src/storage/reference-protection.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { ReviewJournals } from "../../src/storage/review-journals.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import { reviewFixture, reviewReleaseFailureLocks, submitFixture } from "../service/review-service-fixtures.ts";
import { referenceOperation, withReferenceStore } from "./retained-reference-fixtures.ts";

const corruptRecords = ["{", JSON.stringify({ schemaVersion: 2 }), " ".repeat(131_073)];
const missingHeadEvidence = [
	{ evidence: "records", remove: ["drafts"] },
	{ evidence: "drafts", remove: ["records"] },
	{ evidence: "both", remove: [] },
];
const initialHeadInterruptions = [
	{
		phase: "before",
		rename: () => {
			throw new Error("interrupted initial head installation");
		},
		headName: (names: readonly string[]) => names.find((name) => name.startsWith(".atomic-")) ?? "missing",
	},
	{
		phase: "after",
		rename: (source: string, destination: string) => {
			nodeAtomicMetadataIo.rename(source, destination);
			throw new Error("interrupted initial head installation");
		},
		headName: () => "head.json",
	},
];

async function readReviewJson(directory: string, name = "head.json"): Promise<unknown> {
	const text = await readFile(join(directory, name), "utf8");
	return JSON.parse(text);
}

async function reviewNamespaceSnapshot(directory: string) {
	const names = await readdir(directory);
	const payloads = await Promise.all(
		["records", "drafts"].map(async (name) => {
			const entries = await readdir(join(directory, name));
			return Promise.all(
				entries
					.toSorted()
					.map(async (entry) => ({ name: entry, text: await readFile(join(directory, name, entry), "utf8") })),
			);
		}),
	);
	return { names: names.toSorted(), payloads };
}

function observeOperationStages(directory: string, observe: (head: unknown) => void): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (...args) => {
			if (args[0].startsWith(`${join(directory, "records")}/`) || args[0].startsWith(`${join(directory, "drafts")}/`)) {
				observe(await readReviewJson(directory));
			}
			return nodeAtomicFileIo.open(...args);
		},
	};
}

function failStageRename(stageDirectory: string): (source: string, destination: string) => void {
	return (source, destination) => {
		if (destination.startsWith(`${stageDirectory}/`)) {
			throw new Error("stage rename unavailable");
		}
		nodeAtomicMetadataIo.rename(source, destination);
	};
}

function replacingReviewRecordReader(target: string): Pick<CheckedJsonRecordReader, "read"> {
	const reader = new CheckedJsonRecordReader({
		maximumBytes: REVIEW_RECORD_MAXIMUM_BYTES,
		failure: (_kind, path) => new StorageRecordError(path, new InputValidationError("bad record")),
	});
	return {
		read: async (...args) => {
			const record = await reader.read(...args);
			if (args[0].path === target) {
				const path = join(args[0].path, args[1]);
				await rename(path, `${path}.replaced`);
				await writeFile(path, JSON.stringify(record.value), { mode: 0o600 });
			}
			return record;
		},
	};
}

function noop(): void {}

function seedSubmittedHistory(root: StoreRoot, owner: ReviewOwner, draft: ReviewDraft, count: number) {
	const journals = new ReviewJournals(root);
	const scope = reviewScope(root.identity.storageId, owner);
	const { ref, bindingGeneration, userComment } = draft;

	return root.run((admission) => {
		const append = (
			prepare: (revision: number) => Pick<ReviewCommit, "operation" | "payloadDigest" | "submitted">,
			body?: ReviewDraft,
		) =>
			journals.run(owner, admission, async (journal) => {
				const { commit, revision } = journal.head;
				if (commit === undefined) {
					throw new Error("Expected a committed review before seeding history");
				}
				const fields = prepare(revision);
				await journal.append(
					{ schemaVersion: 1, scope, previous: commit, ref, bindingGeneration, ...fields },
					body,
					noop,
					noop,
				);
				return reviewReceipt(fields.operation);
			});

		return Array.from({ length: count }).reduce<Promise<readonly ReviewReceipt[]>>(async (before) => {
			const prior = await before;
			await append((expectedRevision) => {
				const operationId = newOperationId();
				const input = saveReviewInput({
					operationId,
					expectedRevision,
					ref,
					expectedBindingGeneration: bindingGeneration,
					userComment,
				});
				return {
					operation: {
						operationId,
						revision: expectedRevision + 1,
						action: "save",
						digest: reviewDigest({ scope, action: "save", input }),
					},
					payloadDigest: reviewDigest(draft),
				};
			}, draft);
			const receipt = await append((expectedRevision) => {
				const operationId = newOperationId();
				const input = { operationId, expectedRevision };
				const annotationId = reviewAnnotationId(scope, operationId);
				return {
					operation: {
						operationId,
						revision: expectedRevision + 1,
						action: "submit",
						digest: reviewDigest({ scope, action: "submit", input }),
						annotationId,
					},
					submitted: {
						bindingGeneration,
						anchor: { kind: "document" },
						annotation: { id: annotationId, ref, kind: "document", userComment, submittedFrom: "trusted-shell" },
					},
				};
			});
			return [...prior, receipt];
		}, Promise.resolve([]));
	});
}

describe("checked review journal storage", () => {
	it("installs an explicit zero head before staging the first operation", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const scope = reviewScope(root.identity.storageId, fixture.admission.owner);
			const directory = join(root.paths.reviews, scope);
			const heads: unknown[] = [];
			const service = new ReviewService(root, {
				io: observeOperationStages(directory, (head) => {
					heads.push(head);
				}),
			});
			await expect(service.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual({
				operationId: fixture.save.operationId,
				revision: 1,
			});
			expect(heads).toStrictEqual([
				{ schemaVersion: 1, scope, revision: 0 },
				{ schemaVersion: 1, scope, revision: 0 },
			]);
		});
	});

	it.each(missingHeadEvidence)(
		"fails closed after head loss with $evidence evidence without resetting receipts or history",
		async ({ remove }) => {
			await withReferenceStore(async (root) => {
				const fixture = await reviewFixture(root);
				await fixture.service.saveDraft(fixture.save, fixture.admission);
				const directory = join(root.paths.reviews, reviewScope(root.identity.storageId, fixture.admission.owner));
				await Promise.all(
					remove.map(async (removed) => {
						const names = await readdir(join(directory, removed));
						await Promise.all(names.map((name) => rm(join(directory, removed, name))));
					}),
				);
				await rm(join(directory, "head.json"));
				const before = await reviewNamespaceSnapshot(directory);
				await root.close();
				const reopened = await StoreRoot.open(root.path);
				try {
					const service = new ReviewService(reopened);
					await expect(service.readDraft(fixture.admission)).rejects.toBeInstanceOf(StorageRecordError);
					await expect(service.review({ ref: fixture.version.ref }, fixture.admission)).rejects.toBeInstanceOf(
						StorageRecordError,
					);
					await expect(service.saveDraft(fixture.save, fixture.admission)).rejects.toBeInstanceOf(StorageRecordError);
					await expect(
						service.saveDraft(
							{ ...fixture.save, operationId: newOperationId(), userComment: "Do not reset history" },
							fixture.admission,
						),
					).rejects.toBeInstanceOf(StorageRecordError);
					await expect(reviewNamespaceSnapshot(directory)).resolves.toStrictEqual(before);
				} finally {
					await reopened.close();
				}
			});
		},
	);

	it.each(initialHeadInterruptions)(
		"reopens initial head installation interrupted $phase rename",
		async ({ rename: interruptRename, headName }) => {
			await withReferenceStore(async (root) => {
				const fixture = await reviewFixture(root);
				const scope = reviewScope(root.identity.storageId, fixture.admission.owner);
				const directory = join(root.paths.reviews, scope);
				const service = new ReviewService(root, {
					stageRename: interruptRename,
					io: { ...nodeAtomicFileIo, unlink: async () => {} },
				});
				await expect(service.saveDraft(fixture.save, fixture.admission)).rejects.toBeInstanceOf(AtomicFileError);
				const snapshot = await reviewNamespaceSnapshot(directory);
				expect(snapshot.payloads).toStrictEqual([[], []]);
				await expect(readReviewJson(directory, headName(snapshot.names))).resolves.toStrictEqual({
					schemaVersion: 1,
					scope,
					revision: 0,
				});
				await root.close();
				const reopened = await StoreRoot.open(root.path);
				try {
					const resumed = new ReviewService(reopened);
					await expect(resumed.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 0 });
					await expect(resumed.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual({
						operationId: fixture.save.operationId,
						revision: 1,
					});
				} finally {
					await reopened.close();
				}
			});
		},
	);

	it.each(["drafts", "records"] as const)(
		"retries an uncommitted first operation after injected %s stage rename failure",
		async (stage) => {
			await withReferenceStore(async (root) => {
				const fixture = await reviewFixture(root);
				const scope = reviewScope(root.identity.storageId, fixture.admission.owner);
				const directory = join(root.paths.reviews, scope);
				const service = new ReviewService(root, {
					stageRename: failStageRename(join(directory, stage)),
				});
				await expect(service.saveDraft(fixture.save, fixture.admission)).rejects.toBeInstanceOf(AtomicFileError);
				await expect(readReviewJson(directory)).resolves.toStrictEqual({
					schemaVersion: 1,
					scope,
					revision: 0,
				});
				const draft = await fixture.service.readDraft(fixture.admission);
				const review = await fixture.service.review({ ref: fixture.version.ref }, fixture.admission);
				const lock = await root.locks.probe(root.artefactPaths(fixture.version.ref.artefactId).lock);
				expect({ draft, review, lock }).toStrictEqual({ draft: { revision: 0 }, review: { items: [] }, lock: "free" });
				await root.close();
				const reopened = await StoreRoot.open(root.path);
				try {
					const resumed = new ReviewService(reopened);
					await expect(resumed.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual({
						operationId: fixture.save.operationId,
						revision: 1,
					});
					await expect(resumed.readDraft(fixture.admission)).resolves.toStrictEqual({
						revision: 1,
						draft: fixture.draft,
					});
				} finally {
					await reopened.close();
				}
			});
		},
	);

	it("returns the actual receipt after an owner-lock release failure", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const ownerLock = join(
				root.paths.locks,
				`review-${reviewScope(root.identity.storageId, fixture.admission.owner)}.lock`,
			);
			await root.close();
			const locks = reviewReleaseFailureLocks(ownerLock);
			const admitted = await StoreRoot.open(root.path, { locks });
			try {
				const service = new ReviewService(admitted);
				await expect(service.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual({
					operationId: fixture.save.operationId,
					revision: 1,
				});
				await expect(locks.probe(ownerLock)).resolves.toBe("free");
				await expect(service.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual({
					operationId: fixture.save.operationId,
					revision: 1,
				});
			} finally {
				await admitted.close();
			}
		});
	});

	it("rejects broken committed ancestry instead of treating staged records as an alternative authority", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			await fixture.service.saveDraft(
				{ ...fixture.save, operationId: newOperationId(), expectedRevision: 1 },
				fixture.admission,
			);
			const scope = reviewScope(root.identity.storageId, fixture.admission.owner);
			const directory = join(root.paths.reviews, scope);
			const text = await readFile(join(directory, "head.json"), "utf8");
			const head = decodeReviewHead(JSON.parse(text), scope);
			await writeFile(join(directory, "records", `${head.commit}.json`), JSON.stringify({ schemaVersion: 1 }));
			await expect(fixture.service.saveDraft(fixture.save, fixture.admission)).rejects.toBeInstanceOf(
				StorageRecordError,
			);
			await expect(fixture.service.readDraft(fixture.admission)).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it("keeps accepting bounded originals beyond the former aggregate byte ceiling", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const userComment = "\u0001".repeat(16_000);
			const save = { ...fixture.save, userComment };
			const first = await submitFixture({ ...fixture, save });
			const seeded = await seedSubmittedHistory(root, fixture.admission.owner, { ...fixture.draft, userComment }, 88);
			await fixture.service.saveDraft(
				{ ...save, operationId: newOperationId(), expectedRevision: 178 },
				fixture.admission,
			);
			const last = await fixture.service.submit(
				{ operationId: newOperationId(), expectedRevision: 179 },
				fixture.admission,
			);
			const receipts = [first, ...seeded, last];
			const directory = join(root.paths.reviews, reviewScope(root.identity.storageId, fixture.admission.owner));
			const names = await readdir(join(directory, "records"));
			const records = await Promise.all(names.map((name) => stat(join(directory, "records", name))));
			expect(records.reduce((sum, record) => sum + record.size, 0)).toBeGreaterThan(8_388_608);
			expect(records.every((record) => record.size <= REVIEW_RECORD_MAXIMUM_BYTES)).toBe(true);
			const page = await fixture.service.review({ ref: fixture.version.ref, limit: 3 }, fixture.admission);
			expect(page.items).toStrictEqual(
				[89, 88, 87].map((index) => ({
					kind: "annotation",
					value: {
						id: receipts[index]?.annotationId,
						ref: fixture.version.ref,
						kind: "document",
						userComment,
						submittedFrom: "trusted-shell",
					},
					resolution: {
						annotationId: receipts[index]?.annotationId,
						resolvedAgainst: fixture.version.ref,
						status: "not-applicable",
					},
				})),
			);
			expect(page.nextCursor).toStrictEqual(expect.any(String));
			await expect(
				fixture.service.submit({ operationId: first.operationId, expectedRevision: 1 }, fixture.admission),
			).resolves.toStrictEqual(first);
		});
	});

	it("reopens interrupted initial staging without adopting its receipt or private text", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const service = new ReviewService(root, {
				rename: () => {
					throw new Error("interrupted head");
				},
			});
			await expect(service.saveDraft(fixture.save, fixture.admission)).rejects.toBeInstanceOf(AtomicFileError);
			const scope = reviewScope(root.identity.storageId, fixture.admission.owner);
			const directory = join(root.paths.reviews, scope);
			const interruptedHead = await readReviewJson(directory);
			const records = await readdir(join(directory, "records"));
			const drafts = await readdir(join(directory, "drafts"));
			await root.close();
			const reopened = await StoreRoot.open(root.path);
			try {
				const resumed = new ReviewService(reopened);
				const draft = await resumed.readDraft(fixture.admission);
				const review = await resumed.review({ ref: fixture.version.ref }, fixture.admission);
				expect({ head: interruptedHead, records: records.length, drafts: drafts.length, draft, review }).toStrictEqual({
					head: { schemaVersion: 1, scope, revision: 0 },
					records: 1,
					drafts: 1,
					draft: { revision: 0 },
					review: { items: [] },
				});
				const changed = { ...fixture.save, userComment: "Explicit replacement after interruption" };
				await expect(resumed.saveDraft(changed, fixture.admission)).resolves.toStrictEqual({
					operationId: changed.operationId,
					revision: 1,
				});
				await expect(resumed.readDraft(fixture.admission)).resolves.toStrictEqual({
					revision: 1,
					draft: { ...fixture.draft, userComment: changed.userComment },
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it("keeps a staged submit invisible to reads, cursors and replay until its head commits", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const directory = join(root.paths.reviews, reviewScope(root.identity.storageId, fixture.admission.owner));
			const before = new Set(await readdir(join(directory, "records")));
			const submit = { operationId: newOperationId(), expectedRevision: 1 };
			const service = new ReviewService(root, {
				rename: () => {
					throw new Error("interrupted submit head");
				},
			});
			await expect(service.submit(submit, fixture.admission)).rejects.toBeInstanceOf(AtomicFileError);
			const names = await readdir(join(directory, "records"));
			const staged = names.filter((name) => !before.has(name));
			expect(staged).toHaveLength(1);
			await root.close();
			const reopened = await StoreRoot.open(root.path);
			try {
				const resumed = new ReviewService(reopened);
				await expect(resumed.review({ ref: fixture.version.ref }, fixture.admission)).resolves.toStrictEqual({
					items: [],
				});
				await expect(
					resumed.submit(submit, { ...fixture.admission, authoriseSubmit: () => false }),
				).rejects.toStrictEqual(new ReviewConflictError("authority"));
				const cursor = JSON.stringify({
					scope: reviewDigest({
						scope: reviewScope(root.identity.storageId, fixture.admission.owner),
						target: { ref: fixture.version.ref },
						limit: 1,
					}),
					next: staged[0]?.replace(".json", ""),
					revision: 2,
				});
				await expect(
					resumed.review({ ref: fixture.version.ref, limit: 1, cursor }, fixture.admission),
				).rejects.toBeInstanceOf(InputValidationError);
				const receipt = await resumed.submit(submit, fixture.admission);
				await expect(resumed.submit(submit, fixture.admission)).resolves.toStrictEqual(receipt);
				await expect(readdir(join(directory, "drafts"))).resolves.toStrictEqual([]);
			} finally {
				await reopened.close();
			}
		});
	});

	it("retires superseded private bodies but preserves receipts and immutable submitted originals", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const receipt = await submitFixture(fixture);
			const directory = join(root.paths.reviews, reviewScope(root.identity.storageId, fixture.admission.owner));
			const headText = await readFile(join(directory, "head.json"), "utf8");
			const submittedHead = decodeReviewHead(
				JSON.parse(headText),
				reviewScope(root.identity.storageId, fixture.admission.owner),
			);
			const original = await readFile(join(directory, "records", `${submittedHead.commit}.json`), "utf8");
			await fixture.service.saveDraft(
				{
					...fixture.save,
					operationId: newOperationId(),
					expectedRevision: 2,
					userComment: "Remove this private body",
				},
				fixture.admission,
			);
			await fixture.service.saveDraft(
				{
					...fixture.save,
					operationId: newOperationId(),
					expectedRevision: 3,
					userComment: "Discard this private body",
				},
				fixture.admission,
			);
			await fixture.service.discardDraft(
				{
					operationId: newOperationId(),
					expectedRevision: 4,
					ref: fixture.version.ref,
					expectedBindingGeneration: binding.generation,
				},
				fixture.admission,
			);
			const names = await readdir(join(directory, "records"));
			const records = await Promise.all(names.map((name) => readFile(join(directory, "records", name), "utf8")));
			expect(records.join("\n")).not.toContain("Remove this private body");
			expect(records.join("\n")).not.toContain("Discard this private body");
			await expect(readdir(join(directory, "drafts"))).resolves.toStrictEqual([]);
			await expect(readFile(join(directory, "records", `${submittedHead.commit}.json`), "utf8")).resolves.toStrictEqual(
				original,
			);
			await expect(
				fixture.service.submit({ operationId: receipt.operationId, expectedRevision: 1 }, fixture.admission),
			).resolves.toStrictEqual(receipt);
		});
	});

	it("returns committed receipts when private payload retirement fails", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const first = await fixture.service.saveDraft(fixture.save, fixture.admission);
			const service = new ReviewService(root, { unlink: () => Promise.reject(new Error("cleanup unavailable")) });
			const update = {
				...fixture.save,
				operationId: newOperationId(),
				expectedRevision: 1,
				userComment: "Live replacement",
			};
			await expect(service.saveDraft(update, fixture.admission)).resolves.toStrictEqual({
				operationId: update.operationId,
				revision: 2,
			});
			const receipt = await service.submit({ operationId: newOperationId(), expectedRevision: 2 }, fixture.admission);
			await expect(fixture.service.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual(first);
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 3 });
			const page = await fixture.service.review({ ref: fixture.version.ref }, fixture.admission);
			expect(page.items).toStrictEqual([
				{
					kind: "annotation",
					value: {
						id: receipt.annotationId,
						ref: fixture.version.ref,
						kind: "document",
						userComment: update.userComment,
						submittedFrom: "trusted-shell",
					},
					resolution: {
						annotationId: receipt.annotationId,
						resolvedAgainst: fixture.version.ref,
						status: "not-applicable",
					},
				},
			]);
		});
	});

	it.each(["missing", "corrupt"] as const)(
		"fails closed for a %s live payload instead of using history text",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const fixture = await reviewFixture(root);
				await fixture.service.saveDraft(fixture.save, fixture.admission);
				const directory = join(root.paths.reviews, reviewScope(root.identity.storageId, fixture.admission.owner));
				const headText = await readFile(join(directory, "head.json"), "utf8");
				const head = decodeReviewHead(
					JSON.parse(headText),
					reviewScope(root.identity.storageId, fixture.admission.owner),
				);
				const path = join(directory, "drafts", `${head.commit}.json`);
				const damage = {
					missing: () => rm(path),
					corrupt: () => writeFile(path, JSON.stringify({ ...fixture.draft, userComment: "Uncommitted substitution" })),
				};
				await damage[fault]();
				await expect(fixture.service.readDraft(fixture.admission)).rejects.toBeInstanceOf(StorageRecordError);
				await expect(
					fixture.service.submit({ operationId: newOperationId(), expectedRevision: 1 }, fixture.admission),
				).rejects.toBeInstanceOf(StorageRecordError);
			});
		},
	);

	it("stores immutable origin, selected generation and recoverable receipt together", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const receipt = await submitFixture(fixture);
			const path = join(root.paths.reviews, reviewScope(root.identity.storageId, fixture.admission.owner), "head.json");
			const head = decodeReviewHead(
				JSON.parse(await readFile(path, "utf8")),
				reviewScope(root.identity.storageId, fixture.admission.owner),
			);
			const value: unknown = JSON.parse(await readFile(join(path, "..", "records", `${head.commit}.json`), "utf8"));
			const commits = await readdir(join(path, "..", "records"));
			const payloads = await readdir(join(path, "..", "drafts"));
			expect({ revision: head.revision, commits: commits.length, payloads }).toStrictEqual({
				revision: 2,
				commits: 2,
				payloads: [],
			});
			const scopeId = reviewScope(root.identity.storageId, fixture.admission.owner);
			const saveDigest = reviewDigest({ scope: scopeId, action: "save", input: saveReviewInput(fixture.save) });
			const submitDigest = reviewDigest({
				scope: scopeId,
				action: "submit",
				input: { operationId: receipt.operationId, expectedRevision: 1 },
			});
			const saved = {
				schemaVersion: 1,
				scope: scopeId,
				operation: { operationId: fixture.save.operationId, revision: 1, action: "save", digest: saveDigest },
				ref: fixture.version.ref,
				bindingGeneration: fixture.draft.bindingGeneration,
				payloadDigest: reviewDigest(fixture.draft),
			};
			expect(value).toStrictEqual({
				schemaVersion: 1,
				scope: scopeId,
				previous: reviewDigest(saved),
				operation: {
					operationId: receipt.operationId,
					revision: 2,
					action: "submit",
					digest: submitDigest,
					annotationId: receipt.annotationId,
				},
				ref: fixture.version.ref,
				bindingGeneration: fixture.draft.bindingGeneration,
				submitted: {
					bindingGeneration: fixture.draft.bindingGeneration,
					anchor: { kind: "document" },
					annotation: {
						id: receipt.annotationId,
						ref: fixture.version.ref,
						kind: "document",
						userComment: fixture.save.userComment,
						submittedFrom: "trusted-shell",
					},
				},
			});
			const ledger = await root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect()));
			expect(ledger.records.map((record) => ({ owner: record.owner, target: record.target }))).toStrictEqual([
				{
					owner: { kind: "review-composition", ...fixture.admission.owner },
					target: { kind: "published", ref: fixture.version.ref, libraryBundleId: fixture.version.libraryBundleId },
				},
			]);
		});
	});

	it.each(corruptRecords)("rejects corrupt or oversized checked record %#", async (text) => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const path = join(root.paths.reviews, reviewScope(root.identity.storageId, fixture.admission.owner), "head.json");
			await writeFile(path, text);
			await expect(fixture.service.readDraft(fixture.admission)).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it("reinitialises an empty namespace with incomplete owner-head staging", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.readDraft(fixture.admission);
			const directory = join(root.paths.reviews, reviewScope(root.identity.storageId, fixture.admission.owner));
			await rm(join(directory, "head.json"));
			await writeFile(join(directory, ".atomic-11111111-1111-4111-8111-111111111111.tmp"), "incomplete", {
				mode: 0o600,
			});
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 0 });
		});
	});

	it("rejects a symlink instead of reading another owner's journal", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const path = join(root.paths.reviews, reviewScope(root.identity.storageId, fixture.admission.owner), "head.json");
			await rename(path, `${path}.other`);
			await symlink(`${path}.other`, path);
			await expect(fixture.service.readDraft(fixture.admission)).rejects.toBeInstanceOf(UnsafeStoreEntryError);
		});
	});

	it.each([
		{ entry: "head", relativeDirectory: "." },
		{ entry: "records", relativeDirectory: "records" },
		{ entry: "drafts", relativeDirectory: "drafts" },
	])("rejects $entry replacement during checked record adoption", async ({ relativeDirectory }) => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			await fixture.service.saveDraft(fixture.save, fixture.admission);
			const directory = join(root.paths.reviews, reviewScope(root.identity.storageId, fixture.admission.owner));
			const service = new ReviewService(root, {
				reader: replacingReviewRecordReader(join(directory, relativeDirectory)),
			});
			await expect(service.readDraft(fixture.admission)).rejects.toBeInstanceOf(UnsafeStoreEntryError);
		});
	});

	it("returns a committed save after post-rename verification failure and releases real kernel locks", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			let metadata = nodeManagedDirectoryIo.lstat;
			const service = new ReviewService(root, {
				rename: (source, destination) => {
					nodeAtomicMetadataIo.rename(source, destination);
					metadata = () => Promise.reject(new Error("verification failed after commit"));
				},
				directoryIo: { ...nodeManagedDirectoryIo, lstat: (path) => metadata(path) },
			});
			await expect(service.saveDraft(fixture.save, fixture.admission)).resolves.toStrictEqual({
				operationId: fixture.save.operationId,
				revision: 1,
			});
			await expect(root.locks.probe(root.artefactPaths(fixture.version.ref.artefactId).lock)).resolves.toBe("free");
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({
				revision: 1,
				draft: fixture.draft,
			});
		});
	});

	it("cancels before rename with no visible review commit and no held kernel lock", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const controller = new AbortController();
			const service = new ReviewService(root, {
				io: {
					...nodeAtomicFileIo,
					open: async (...args) => {
						const handle = await nodeAtomicFileIo.open(...args);
						return {
							...handle,
							close: async () => {
								await handle.close();
								controller.abort();
							},
						};
					},
				},
			});
			await expect(
				service.saveDraft(fixture.save, fixture.admission, { signal: controller.signal }),
			).rejects.toBeInstanceOf(AtomicFileError);
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 0 });
			await expect(root.locks.probe(root.artefactPaths(fixture.version.ref.artefactId).lock)).resolves.toBe("free");
		});
	});

	it("rejects a tombstoned exact version before a private draft is visible", async () => {
		await withReferenceStore(async (root) => {
			const fixture = await reviewFixture(root);
			const { ref } = await root.run((scope) =>
				new VersionAllocations(root).allocate(fixture.version.ref.artefactId, referenceOperation(root), scope),
			);
			await root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.tombstoneUnretained(ref)));
			const admission = { ...fixture.admission, validate: () => ({ ...binding, selectedVersion: ref }) };
			await expect(fixture.service.saveDraft({ ...fixture.save, ref }, admission)).rejects.toStrictEqual(
				new ReferenceProtectionError("tombstoned", ref),
			);
			await expect(fixture.service.readDraft(fixture.admission)).resolves.toStrictEqual({ revision: 0 });
		});
	});
});
