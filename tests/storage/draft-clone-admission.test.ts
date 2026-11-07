import { constants } from "node:fs";
import { mkdir, open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { DraftId, DraftSnapshot } from "../../src/api/types.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { attachmentOwner } from "../../src/domain/reference-attachment.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { LeaseClosedError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { LockScope } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import type { ReferenceAttachmentGate } from "../../src/storage/reference-attachments.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { probeExistingRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { interruptedReservation } from "./binding-create-fixtures.ts";
import { draftAccess, draftId, draftOwner } from "./draft-fixtures.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import {
	attachmentInput,
	attachmentRecord,
	attachmentSource,
	AttachmentProtocol,
} from "./reference-attachment-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function observeNativeCloneLocks(
	root: StoreRoot,
	options: {
		readonly id?: DraftId;
		readonly blockedReference?: number;
		readonly blockDraftRelease?: boolean;
	} = {},
) {
	const firstAcquired = Promise.withResolvers<void>();
	const readerReleasing = Promise.withResolvers<void>();
	const releaseReader = Promise.withResolvers<void>();
	const draftReleasing = Promise.withResolvers<void>();
	const releaseDraft = Promise.withResolvers<void>();
	const events: string[] = [];
	const referencePath = join(root.paths.locks, "references.lock");
	const draftPath = join(root.paths.locks, `draft-${options.id ?? draftId}.lock`);
	const acquire = root.locks.acquire.bind(root.locks);
	let references = 0;
	let drafts = 0;
	const observed = vi.spyOn(root.locks, "acquire").mockImplementation(async (path, lockOptions) => {
		const lock = await acquire(path, lockOptions);
		if (path !== referencePath && path !== draftPath) {
			return lock;
		}
		const phase = path === referencePath ? `reference:${++references}` : `draft:${++drafts}`;
		events.push(`${phase}:acquired`);
		if (phase === "reference:1") {
			firstAcquired.resolve();
		}
		return {
			...lock,
			run: (use, signal) => lock.run(use, signal),
			close: async () => {
				if (phase === `reference:${options.blockedReference ?? 2}`) {
					readerReleasing.resolve();
					await releaseReader.promise;
				}
				if (options.blockDraftRelease === true && phase === "draft:2") {
					draftReleasing.resolve();
					await releaseDraft.promise;
				}
				await lock.close();
				events.push(`${phase}:released`);
			},
		};
	});
	return {
		firstAcquired,
		readerReleasing,
		releaseReader,
		draftReleasing,
		releaseDraft,
		events,
		referencePath,
		draftPath,
		observed,
	};
}

function hasSettled(pending: Promise<unknown>): () => boolean {
	let settled = false;
	void (async () => {
		await Promise.allSettled([pending]);
		settled = true;
	})();
	return () => settled;
}

function stillOpen(): boolean {
	return false;
}

const schedules = [
	{
		name: "awaited",
		finishCallback: async (clone: Promise<DraftSnapshot>) => {
			await clone;
		},
		checkAdmission: async (admission: LockScope) => {
			await expect(admission.track(() => Promise.resolve("live"))).resolves.toBe("live");
		},
	},
	{
		name: "detached",
		finishCallback: (_clone: Promise<DraftSnapshot>) => Promise.resolve(),
		checkAdmission: async (admission: LockScope) => {
			await expect(admission.track(() => Promise.resolve())).rejects.toStrictEqual(new LeaseClosedError());
		},
	},
];

async function nativeState(root: StoreRoot, referencePath: string, draftPath: string) {
	const probes = new KernelLocks();
	return {
		reference: await probes.probeExisting(referencePath),
		draft: await probes.probeExisting(draftPath),
		lease: await probeExistingRuntimeLease(root.paths.leases, root.leaseId),
	};
}

function admissionProbe(): Promise<void> {
	return Promise.resolve();
}

async function reserveAttachment(
	root: StoreRoot,
	input: ReturnType<typeof attachmentInput>,
	gate: ReferenceAttachmentGate,
) {
	await expect(
		root.run((scope) =>
			new ReferenceAttachments(root, gate, { recordIo: interruptedReservation() }).attach(input, scope),
		),
	).rejects.toBeInstanceOf(AtomicFileError);
	return attachmentRecord(root, input);
}

describe("draft clone admission lifetime", () => {
	it("drains a directly admitted reserved clone after its caller closes during retention", async () => {
		await withReferenceStore(async (root) => {
			const source = await attachmentSource(root);
			const input = attachmentInput(source.first.version.ref, "consumer");
			const gate = new AttachmentProtocol();
			const reservation = await reserveAttachment(root, input, gate);
			const expected = reservation.result.binding.draft;
			const owner = attachmentOwner(reservation);
			const manifestPath = root.artefactPaths(input.request.ref.artefactId).manifest;
			const manifestBefore = await readFile(manifestPath, "utf8");
			const before = await root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect()));
			expect({
				state: reservation.state,
				drafts: await readdir(root.paths.drafts),
				consumed: gate.consumed,
			}).toStrictEqual({
				state: "reserved",
				drafts: [],
				consumed: [],
			});
			const locks = observeNativeCloneLocks(root, {
				id: expected.id,
				blockedReference: 1,
				blockDraftRelease: true,
			});
			const escaped = Promise.withResolvers<LockScope>();
			const clone = Promise.withResolvers<DraftSnapshot>();
			const cloneSettled = hasSettled(clone.promise);
			const controller = new AbortController();
			const pending = root.run(async (admission) => {
				escaped.resolve(admission);
				void new Drafts(root)
					.cloneVersionReserved({ id: expected.id, owner, ref: input.request.ref }, admission)
					.then(clone.resolve, clone.reject);
				await Promise.race([locks.firstAcquired.promise, clone.promise]);
				return "reserved callback result";
			}, controller.signal);
			const callbackSettled = hasSettled(pending);
			let closing = Promise.resolve();
			let closed = stillOpen;
			try {
				await Promise.race([locks.readerReleasing.promise, clone.promise]);
				const admission = await escaped.promise;
				const admissionState = await Promise.allSettled([admission.track(admissionProbe)]);
				closing = root.close();
				closed = hasSettled(closing);
				const rootState = await Promise.allSettled([root.run(admissionProbe)]);
				expect({
					admissionState,
					rootState,
					native: await nativeState(root, locks.referencePath, locks.draftPath),
					callbackSettled: callbackSettled(),
					cloneSettled: cloneSettled(),
					closed: closed(),
					events: locks.events,
				}).toStrictEqual({
					admissionState: [{ status: "rejected", reason: new LeaseClosedError() }],
					rootState: [{ status: "rejected", reason: new LeaseClosedError() }],
					native: { reference: "held", draft: "missing", lease: "held" },
					callbackSettled: false,
					cloneSettled: false,
					closed: false,
					events: ["reference:1:acquired"],
				});
				locks.releaseReader.resolve();
				await Promise.race([locks.draftReleasing.promise, clone.promise]);
				const phases = [
					"reference:1:acquired",
					"reference:1:released",
					"draft:1:acquired",
					"draft:1:released",
					"reference:2:acquired",
					"reference:2:released",
					"reference:3:acquired",
					"reference:3:released",
					"draft:2:acquired",
				];
				expect({
					native: await nativeState(root, locks.referencePath, locks.draftPath),
					callbackSettled: callbackSettled(),
					cloneSettled: cloneSettled(),
					closed: closed(),
					events: locks.events,
				}).toStrictEqual({
					native: { reference: "free", draft: "held", lease: "held" },
					callbackSettled: false,
					cloneSettled: false,
					closed: false,
					events: phases,
				});
				locks.releaseDraft.resolve();
				const result = { clone: await clone.promise, callback: await pending };
				await closing;
				expect({
					...result,
					native: await nativeState(root, locks.referencePath, locks.draftPath),
					callbackSettled: callbackSettled(),
					cloneSettled: cloneSettled(),
					closed: closed(),
					events: locks.events,
				}).toStrictEqual({
					clone: expected,
					callback: "reserved callback result",
					native: { reference: "free", draft: "free", lease: "free" },
					callbackSettled: true,
					cloneSettled: true,
					closed: true,
					events: [...phases, "draft:2:released"],
				});
				const restarted = await StoreRoot.open(root.path);
				try {
					const drafts = new Drafts(restarted);
					const inspection = await restarted.run((scope) => drafts.inspect({ id: expected.id }, scope));
					const collected = await restarted.run((scope) => drafts.collect({ id: expected.id, owner }, scope));
					const pins = await restarted.run((scope) =>
						new ActiveUses(restarted).fenced(scope, (fence) => fence.inspect()),
					);
					const retained = await restarted.run((scope) =>
						new RetainedReferences(restarted).run(scope, (fence) => fence.inspect()),
					);
					const sourceFiles = OwnedFiles.filesOf(new OwnedFiles(source.files));
					const original = await Promise.all(
						sourceFiles.map(async ({ info }) => {
							const path = join(root.versionPath(input.request.ref), "files", info.path);
							return { path: info.path, data: new Uint8Array(await readFile(path)) };
						}),
					);
					expect({
						inspection,
						files: OwnedFiles.filesOf(collected),
						pins,
						retained,
						original,
						manifest: await readFile(manifestPath, "utf8"),
						reservation: await attachmentRecord(restarted, input),
						consumed: gate.consumed,
					}).toStrictEqual({
						inspection: { draft: expected, birthOwner: owner, format: "html" },
						files: OwnedFiles.filesOf(new OwnedFiles(source.files)),
						pins: { schemaVersion: 1, storageId: root.identity.storageId, revision: 2, records: [] },
						retained: {
							...before,
							revision: before.revision + 1,
							records: [
								...before.records,
								{
									id: `draft:${expected.id}`,
									owner: {
										kind: "draft",
										sessionId: owner.sessionId,
										draftId: expected.id,
										generation: owner.generation,
										recordId: owner.bindingId,
									},
									target: {
										kind: "published",
										ref: input.request.ref,
										libraryBundleId: source.first.version.libraryBundleId,
									},
								},
							],
						},
						original: sourceFiles.map(({ info, data }) => ({
							path: info.path,
							data,
						})),
						manifest: manifestBefore,
						reservation,
						consumed: [],
					});
				} finally {
					await restarted.close();
				}
			} finally {
				locks.releaseReader.resolve();
				locks.releaseDraft.resolve();
				await Promise.allSettled([pending, clone.promise, closing]);
				locks.observed.mockRestore();
			}
		});
	});

	it.each(schedules)(
		"drains a $name clone through reader release, retention and native draft release before lease closure",
		async (schedule) => {
			await withReferenceStore(async (root) => {
				const files = [
					{ path: "empty", content: { kind: "utf8", text: "" } },
					{ path: "index.html", content: { kind: "utf8", text: "<h1>Historical</h1>" } },
					{ path: "界/cafe\u0301.bin", content: { kind: "bytes", data: new Uint8Array([0, 255, 1]) } },
				] as const;
				const initial = publicationInput();
				const input = { ...initial, request: { ...initial.request, source: { kind: "files", files } } } as const;
				const publications = new Publications(root, new PublicationProtocol());
				const published = await root.run((scope) => publications.publish(input, scope));
				await root.run((scope) => publications.publish(nextPublication(initial, published), scope));
				const before = await root.run((scope) => new RetainedReferences(root).run(scope, (fence) => fence.inspect()));
				const { firstAcquired, readerReleasing, releaseReader, events, referencePath, draftPath, observed } =
					observeNativeCloneLocks(root);
				const writing = Promise.withResolvers<void>();
				const releaseWrites = Promise.withResolvers<void>();
				const escaped = Promise.withResolvers<LockScope>();
				const clone = Promise.withResolvers<DraftSnapshot>();
				const cloneSettled = hasSettled(clone.promise);
				const draftsService = new Drafts(root, {
					destinationIo: {
						createDirectory: async (path) => {
							await mkdir(path, { mode: 0o700 });
						},
						openExclusive: async (path) => {
							const handle = await open(
								path,
								constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
								0o600,
							);
							writing.resolve();
							await releaseWrites.promise;
							return handle;
						},
					},
				});
				const pending = root.run(async (admission) => {
					escaped.resolve(admission);
					void draftsService
						.cloneVersion({ ...draftAccess, ref: published.version.ref }, admission)
						.then(clone.resolve, clone.reject);
					await Promise.race([firstAcquired.promise, clone.promise]);
					await schedule.finishCallback(clone.promise);
					return "callback result";
				});
				const callbackSettled = hasSettled(pending);
				let closing = Promise.resolve();
				let closed = stillOpen;
				try {
					await Promise.race([readerReleasing.promise, clone.promise]);
					await schedule.checkAdmission(await escaped.promise);
					closing = (async () => {
						await root.close();
						events.push("lease:released");
					})();
					closed = hasSettled(closing);
					await expect(root.run(() => Promise.resolve())).rejects.toStrictEqual(new LeaseClosedError());
					expect({
						native: await nativeState(root, referencePath, draftPath),
						callbackSettled: callbackSettled(),
						cloneSettled: cloneSettled(),
						closed: closed(),
						events,
					}).toStrictEqual({
						native: { reference: "held", draft: "missing", lease: "held" },
						callbackSettled: false,
						cloneSettled: false,
						closed: false,
						events: ["reference:1:acquired", "reference:1:released", "reference:2:acquired"],
					});
					releaseReader.resolve();
					await Promise.race([writing.promise, clone.promise]);
					expect({
						native: await nativeState(root, referencePath, draftPath),
						callbackSettled: callbackSettled(),
						cloneSettled: cloneSettled(),
						closed: closed(),
						events,
					}).toStrictEqual({
						native: { reference: "free", draft: "held", lease: "held" },
						callbackSettled: false,
						cloneSettled: false,
						closed: false,
						events: [
							"reference:1:acquired",
							"reference:1:released",
							"reference:2:acquired",
							"reference:2:released",
							"reference:3:acquired",
							"draft:1:acquired",
							"draft:1:released",
							"reference:3:released",
							"draft:2:acquired",
						],
					});
					releaseWrites.resolve();
					const expected = {
						id: draftId,
						directory: join(root.paths.drafts, draftId, "files"),
						entryFile: "index.html",
						sourceVersion: published.version.ref,
					};
					const result = { clone: await clone.promise, callback: await pending };
					await closing;
					expect({
						...result,
						native: await nativeState(root, referencePath, draftPath),
						callbackSettled: callbackSettled(),
						cloneSettled: cloneSettled(),
						closed: closed(),
						events,
					}).toStrictEqual({
						clone: expected,
						callback: "callback result",
						native: { reference: "free", draft: "free", lease: "free" },
						callbackSettled: true,
						cloneSettled: true,
						closed: true,
						events: [
							"reference:1:acquired",
							"reference:1:released",
							"reference:2:acquired",
							"reference:2:released",
							"reference:3:acquired",
							"draft:1:acquired",
							"draft:1:released",
							"reference:3:released",
							"draft:2:acquired",
							"draft:2:released",
							"lease:released",
						],
					});
					const restarted = await StoreRoot.open(root.path);
					try {
						const drafts = new Drafts(restarted);
						const inspection = await restarted.run((scope) => drafts.inspect({ id: draftId }, scope));
						const collected = await restarted.run((scope) => drafts.collect(draftAccess, scope));
						const pins = await restarted.run((scope) =>
							new ActiveUses(restarted).fenced(scope, (fence) => fence.inspect()),
						);
						const retained = await restarted.run((scope) =>
							new RetainedReferences(restarted).run(scope, (fence) => fence.inspect()),
						);
						expect({ inspection, files: OwnedFiles.filesOf(collected), pins, retained }).toStrictEqual({
							inspection: { draft: expected, birthOwner: draftOwner, format: "html" },
							files: OwnedFiles.filesOf(new OwnedFiles(files)),
							pins: { schemaVersion: 1, storageId: root.identity.storageId, revision: 2, records: [] },
							retained: {
								...before,
								revision: before.revision + 1,
								records: [
									...before.records,
									{
										id: `draft:${draftId}`,
										owner: {
											kind: "draft",
											sessionId: draftOwner.sessionId,
											draftId,
											generation: draftOwner.generation,
											recordId: draftOwner.bindingId,
										},
										target: {
											kind: "published",
											ref: published.version.ref,
											libraryBundleId: published.version.libraryBundleId,
										},
									},
								],
							},
						});
					} finally {
						await restarted.close();
					}
				} finally {
					releaseReader.resolve();
					releaseWrites.resolve();
					await Promise.allSettled([pending, clone.promise, closing]);
					observed.mockRestore();
				}
			});
		},
	);
});
