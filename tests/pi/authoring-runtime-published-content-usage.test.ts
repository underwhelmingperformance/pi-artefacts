import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import pMap from "p-map";
import { afterEach, describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type {
	ArtefactId,
	BindingReceipt,
	PublicationReceipt,
	PublishedContentUsage,
	Scope,
} from "../../src/api/types.ts";
import { APP_DATA_LIMITS, parseAppDataMutation } from "../../src/domain/app-data.ts";
import { ownDraftCopyAttachment } from "../../src/domain/copy-attachment.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { fingerprintOperation } from "../../src/domain/fingerprint.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import {
	decodePublicationRecord,
	decodeStoredPublicationRecord,
	ownPublication,
	PublicationConflictError,
	publicationFailureOutcome,
	publicationReservationProjection,
} from "../../src/domain/publication.ts";
import type { InitialArtefact } from "../../src/domain/publication.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { decodeArtefactManifest } from "../../src/domain/storage-model.ts";
import { OFFLINE_LIBRARY_ENTRYPOINTS } from "../../src/offline-libraries/assets.ts";
import { registerPiAuthoringLifecycle } from "../../src/pi/authoring-runtime.ts";
import { AuthoringAdmissionError, AuthoringService } from "../../src/service/authoring-service.ts";
import { AppDataStore } from "../../src/storage/app-data-store.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { LeaseClosedError, LockCancelledError, StorageIoError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_LIBRARY_BUNDLE_LIMITS, LibraryBundleEvidenceError } from "../../src/storage/library-bundles.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import { Publications } from "../../src/storage/publications.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VERSION_ALLOCATION_LIMITS, VersionAllocations } from "../../src/storage/version-allocations.ts";
import { VersionEnvelopeError } from "../../src/storage/version-envelope-evidence.ts";
import { CreateProtocol } from "../storage/binding-create-fixtures.ts";
import { publicationInput, PublicationProtocol } from "../storage/publication-fixtures.ts";
import { withReferenceStore } from "../storage/retained-reference-fixtures.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];
async function fixture(storageRoot?: string, locks?: KernelLockProvider, workspaceId = "workspace") {
	let library = "£";
	const host = await authoringRuntimeFixture({
		...(storageRoot === undefined ? {} : { storageRoot }),
		...(locks === undefined ? {} : { store: { locks } }),
		register: (pi, options) => registerPiAuthoringLifecycle(pi, { ...options, workspaceId }),
		create: {
			loadLibraries: () =>
				Promise.resolve({
					entrypoints: OFFLINE_LIBRARY_ENTRYPOINTS,
					files: new OwnedFiles([{ path: "library.js", content: { kind: "utf8", text: library } }]),
				}),
		},
	});
	fixtures.push(host);
	host.runtime.session.sessionManager.appendCustomEntry("Usage anchor", {});
	const client = host.active().connect("usage-consumer");
	const [root] = host.roots;
	assert.ok(root);
	const create = () =>
		client.create(
			{ format: "html", title: "Usage", description: "Description", feedback: "consumer" },
			{ operationId: newOperationId() },
		);
	const publish = (receipt: BindingReceipt, text: string, base_version?: number, operationId = newOperationId()) =>
		client.publish(
			{
				bindingId: receipt.binding.id,
				expectedBindingGeneration: receipt.binding.generation,
				...(base_version === undefined ? {} : { base_version }),
				title: "Published",
				versionDescription: "Usage publication",
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text } }] },
			},
			{ operationId },
		);
	const publishDraft = (receipt: BindingReceipt, base_version?: number, operationId = newOperationId()) => {
		const { binding } = receipt;
		assert.ok(binding.draft);
		return client.publish(
			{
				bindingId: binding.id,
				expectedBindingGeneration: binding.generation,
				...(base_version === undefined ? {} : { base_version }),
				versionDescription: "Draft usage publication",
				source: { kind: "draft", draftId: binding.draft.id },
			},
			{ operationId },
		);
	};
	const expected = (
		scope: Scope,
		versionCount: number,
		declaredPayloadBytes: number,
		checkedLibraryBundleBytes = 0,
		draftCount = 0,
		checkedDraftPayloadBytes = 0,
		checkedOperationJournalBytes = 0,
		unassignedOperationJournalBytes = 0,
		checkedAppDataStateBytes = 0,
	): PublishedContentUsage => ({
		label: "Artefact content usage",
		draftCount,
		checkedDraftPayloadBytes,
		scope,
		origin: { sessionId: host.runtime.session.sessionManager.getSessionId(), workspaceId },
		versionCount,
		declaredPayloadBytes,
		checkedLibraryBundleBytes,
		checkedOperationJournalBytes,
		unassignedOperationJournalBytes,
		checkedAppDataStateBytes,
	});
	const operationPath = (operationId: BindingReceipt["operationId"]) =>
		root.operationPaths({
			storageId: root.identity.storageId,
			sessionId: host.runtime.session.sessionManager.getSessionId(),
			consumerId: "usage-consumer",
			operationId,
		}).record;
	const journalBytes = async (...receipts: readonly BindingReceipt[]) => {
		const sizes = await Promise.all(
			receipts.map(async ({ operationId }) => {
				const contents = await readFile(operationPath(operationId));
				return contents.length;
			}),
		);
		return sizes.reduce((sum, bytes) => sum + bytes, 0);
	};
	const inventory = async () => ({
		catalogue: await client.list({ scope: "global" }),
		gallery: await new AuthoringService(root).readGallery(
			{
				sessionId: host.runtime.session.sessionManager.getSessionId(),
				workspaceId,
				signal: new AbortController().signal,
			},
			{ scope: "global", query: "" },
		),
	});
	return {
		host,
		client,
		root,
		create,
		publish,
		publishDraft,
		expected,
		operationPath,
		journalBytes,
		inventory,
		changeLibrary: (text: string) => {
			library = text;
		},
	};
}

async function jsonObject(path: string): Promise<object> {
	const value: unknown = JSON.parse(await readFile(path, "utf8"));
	assert.ok(typeof value === "object" && value !== null);
	return value;
}

async function seedAppData(root: StoreRoot, artefactId: ArtefactId, deleteDocument = false): Promise<string> {
	const store = new AppDataStore(root);
	const created = await store.mutate(
		artefactId,
		"fixture",
		parseAppDataMutation("create", { key: "task", operationId: newOperationId(), value: "£ privé" }),
		() => {},
	);
	if (deleteDocument) {
		await store.mutate(
			artefactId,
			"fixture",
			parseAppDataMutation("delete", {
				key: "task",
				operationId: newOperationId(),
				incarnation: created.incarnation,
				revision: created.revision,
			}),
			() => {},
		);
	}
	return join(root.paths.appData, `${artefactId}.json`);
}

function pauseUsageLock(entered: () => void, release: Promise<void>) {
	const native = new KernelLocks();
	let pausedPath = "";
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			if (path !== pausedPath) {
				return lock;
			}
			const { ownedFileIdentity } = lock;
			return {
				...(ownedFileIdentity ? { ownedFileIdentity: () => ownedFileIdentity.call(lock) } : {}),
				close: () => lock.close(),
				run: (use, signal) =>
					lock.run(async (scope) => {
						entered();
						await release;
						return use(scope);
					}, signal),
			};
		},
	};
	return {
		locks,
		pause: (path: string) => {
			pausedPath = path;
		},
	};
}

function removeOnUsageAcquire() {
	const native = new KernelLocks();
	const removals = new Map<string, string>();
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const target = removals.get(path);
			if (target !== undefined) {
				await rm(target);
			}
			return native.acquire(path, options);
		},
	};
	return { locks, removals };
}

describe("released Pi published content usage", () => {
	afterEach(async () => {
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it("counts all manifest-listed payloads and each distinct referenced library bundle within the scope", async () => {
		const source = await fixture();
		await expect(source.client.publishedContentUsage({ scope: "session" })).resolves.toStrictEqual(
			source.expected("session", 0, 0),
		);
		const created = await source.create();
		const first = await source.publish(created, "<h1>£</h1>");
		source.changeLibrary("newer");
		const second = await source.publish(first, "<h1>Later</h1>", 1);
		const unpublished = await source.create();
		const sourceBytes = await source.journalBytes(created, first, second, unpublished);
		await mkdir(join(source.root.paths.libraries, "0".repeat(64)), { mode: 0o700 });
		const target = await fixture(source.root.path);
		const reference = await target.client.attach(
			{ mode: "reference", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		// REFERENCE does not transfer the published version, but creates its own editable draft.
		await expect(target.client.publishedContentUsage({ scope: "session" })).resolves.toStrictEqual(
			target.expected("session", 0, 0, 0, 1, 11, await target.journalBytes(reference)),
		);
		const copy = await target.client.attach(
			{ mode: "copy", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		// COPY adds another draft but no manifest-listed version until it is published.
		await expect(target.client.publishedContentUsage({ scope: "session" })).resolves.toStrictEqual(
			target.expected("session", 0, 0, 0, 2, 22, await target.journalBytes(reference, copy)),
		);
		const publishedCopy = await target.publish(copy, "<h1>£</h1>");
		const targetBytes = await target.journalBytes(reference, copy, publishedCopy);
		const sourceState = await seedAppData(source.root, first.binding.artefactId, true);
		const whitespace = `\n${await readFile(sourceState, "utf8")}  \n`;
		await writeFile(sourceState, whitespace);
		const targetState = await seedAppData(target.root, copy.binding.artefactId);
		const [{ byteLength: sourceDataBytes }, { byteLength: targetDataBytes }] = await Promise.all([
			readFile(sourceState),
			readFile(targetState),
		]);
		const stage = join(source.root.paths.appData, `.${first.binding.artefactId}.json.stage`);
		await writeFile(stage, "not canonical state", { mode: 0o600 });
		const entries = () =>
			Promise.all(
				[source.root.paths.appData, source.root.paths.locks].map(async (path) => {
					const names = await readdir(path);
					return names.toSorted();
				}),
			);
		const before = await entries();
		await writeFile(join(source.root.versionPath(second.version.ref), "files", "index.html"), "changed payload");
		assert.ok(second.binding.draft);
		await writeFile(join(second.binding.draft.directory, "index.html"), "dirty draft");
		const appends = [...target.host.appendCalls];
		const operations = await target.client.operations();
		expect({
			source: await source.client.publishedContentUsage({ scope: "session" }),
			target: await target.client.publishedContentUsage({ scope: "session" }),
			workspace: await target.client.publishedContentUsage({ scope: "workspace" }),
			global: await target.client.publishedContentUsage({ scope: "global" }),
			appends: target.host.appendCalls,
			operations: await target.client.operations(),
			state: await readFile(sourceState, "utf8"),
			stage: await readFile(stage, "utf8"),
			entries: await entries(),
		}).toStrictEqual({
			source: source.expected("session", 2, 25, 7, 2, 11, sourceBytes, 0, sourceDataBytes),
			target: target.expected("session", 1, 11, 2, 2, 22, targetBytes, 0, targetDataBytes),
			workspace: target.expected(
				"workspace",
				3,
				36,
				7,
				4,
				33,
				sourceBytes + targetBytes,
				0,
				sourceDataBytes + targetDataBytes,
			),
			global: target.expected(
				"global",
				3,
				36,
				7,
				4,
				33,
				sourceBytes + targetBytes,
				0,
				sourceDataBytes + targetDataBytes,
			),
			appends,
			operations,
			state: whitespace,
			stage: "not canonical state",
			entries: before,
		});
		const service = new AuthoringService(source.root);
		const context = { signal: new AbortController().signal, sessionId: "other", workspaceId: "other" };
		await expect(service.publishedContentUsage(context, { scope: "workspace" })).resolves.toStrictEqual({
			...source.expected("workspace", 0, 0),
			origin: { sessionId: "other", workspaceId: "other" },
		});
	});

	it("attributes a later publication to the artefact's birth workspace and includes unassigned journal bytes globally", async () => {
		const source = await fixture(undefined, undefined, "workspace-a");
		const created = await source.create();
		const first = await source.publish(created, "first");
		const target = await fixture(source.root.path, undefined, "workspace-b");
		const reference = await target.client.attach(
			{ mode: "reference", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const later = await target.publish(reference, "later", 1);
		const laterDraft = await target.publishDraft(later, 2);
		const copy = await target.client.attach(
			{ mode: "copy", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const notCreated = await target.create();
		assert.ok(notCreated.binding.draft);
		await rm(join(target.root.paths.drafts, notCreated.binding.draft.id), { recursive: true });
		const reservation = target.operationPath(notCreated.operationId);
		const journal = await jsonObject(reservation);
		const reserved = `${JSON.stringify({ ...journal, state: "reserved" }, undefined, 2)}\n`;
		await writeFile(reservation, reserved);
		await writeFile(join(target.root.paths.operations, ".atomic-unused.tmp"), "not a canonical record");
		const originalBytes = await source.journalBytes(created, first);
		const laterBytes = await target.journalBytes(reference, later, laterDraft);
		const copyBytes = await target.journalBytes(copy);
		const unassignedBytes = await target.journalBytes(notCreated);
		const path = await seedAppData(target.root, laterDraft.binding.artefactId);
		const { byteLength: dataBytes } = await readFile(path);
		expect({
			workspaceA: await source.client.publishedContentUsage({ scope: "workspace" }),
			workspaceB: await target.client.publishedContentUsage({ scope: "workspace" }),
			sessionB: await target.client.publishedContentUsage({ scope: "session" }),
			global: await target.client.publishedContentUsage({ scope: "global" }),
		}).toStrictEqual({
			workspaceA: source.expected("workspace", 3, 15, 2, 1, 0, originalBytes + laterBytes, 0, dataBytes),
			workspaceB: target.expected("workspace", 0, 0, 0, 2, 10, copyBytes),
			sessionB: target.expected("session", 0, 0, 0, 2, 10, laterBytes + copyBytes + unassignedBytes),
			global: target.expected(
				"global",
				3,
				15,
				2,
				3,
				10,
				originalBytes + laterBytes + copyBytes + unassignedBytes,
				unassignedBytes,
				dataBytes,
			),
		});
		await writeFile(reservation, "invalid JSON");
		await expect(target.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
		await writeFile(reservation, reserved);
		await rm(source.root.artefactPaths(created.binding.artefactId).manifest);
		await expect(target.client.publishedContentUsage({ scope: "workspace" })).rejects.toBeInstanceOf(
			StorageRecordError,
		);
	});

	it("requires the allocated artefact directory of an uncommitted first PUBLISH, not a manifest", async () => {
		const { client, root, create, publish, expected, operationPath, journalBytes } = await fixture();
		const created = await create();
		const operationId = newOperationId();
		await expect(publish(created, "first", 99, operationId)).rejects.toBeInstanceOf(PublicationConflictError);
		const { length: bytes } = await readFile(operationPath(operationId));
		await expect(client.publishedContentUsage({ scope: "workspace" })).resolves.toStrictEqual(
			expected("workspace", 0, 0, 0, 1, 0, (await journalBytes(created)) + bytes),
		);
		const createPath = operationPath(created.operationId);
		const creation = await readFile(createPath);
		await rm(createPath);
		await expect(client.publishedContentUsage({ scope: "global" })).resolves.toStrictEqual(
			expected("global", 0, 0, 0, 1, 0, bytes, bytes),
		);
		await expect(client.publishedContentUsage({ scope: "workspace" })).resolves.toStrictEqual(
			expected("workspace", 0, 0, 0, 1, 0),
		);
		await writeFile(createPath, creation, { mode: 0o600 });
		await rm(root.artefactPaths(created.binding.artefactId).directory, { recursive: true });
		await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	const birthCases = [
		{
			kind: "create",
			birth: (source: Readonly<Pick<Awaited<ReturnType<typeof fixture>>, "create">>) => source.create(),
		},
		{
			kind: "copy",
			birth: async (source: Readonly<Pick<Awaited<ReturnType<typeof fixture>>, "client" | "create" | "publish">>) => {
				const original = await source.publish(await source.create(), "original");
				return source.client.attach(
					{ mode: "copy", ref: original.version.ref, feedback: "consumer" },
					{ operationId: newOperationId() },
				);
			},
		},
	];

	it("attributes a losing first complete-file CAS reservation to the winning workspace", async () => {
		await withReferenceStore(async (root) => {
			const initial = publicationInput();
			const loser = { ...initial, initialArtefact: { ...initial.initialArtefact, sessionId: "losing-birth" } };
			const winner = publicationInput();
			// The winning birth session does not have to be the session that wrote the PUBLISH journal.
			const winningInput = {
				...winner,
				initialArtefact: { ...winner.initialArtefact, workspaceId: "workspace-b", sessionId: "winning-birth" },
			};
			const losingPath = root.operationPaths(
				ownPublication(loser, root.identity.storageId, root.modelLimits).operation,
			);
			const winningPath = root.operationPaths(
				ownPublication(winningInput, root.identity.storageId, root.modelLimits).operation,
			);
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const barrier = pauseUsageLock(reached.resolve, release.promise);
			barrier.pause(losingPath.lock);
			const losingRoot = await StoreRoot.open(root.path, { locks: barrier.locks });
			const pending = losingRoot.run((scope) =>
				new Publications(losingRoot, new PublicationProtocol()).publish(loser, scope),
			);
			const observed = Promise.allSettled([pending]);
			try {
				await Promise.race([reached.promise, pending]);
				const result = await root.run((scope) =>
					new Publications(root, new PublicationProtocol()).publish(winningInput, scope),
				);
				expect(result.version.ref.version).toBe(2);
				const service = new AuthoringService(root);
				const usage = (workspaceId: string) =>
					service.publishedContentUsage(
						{ sessionId: winner.origin.sessionId, workspaceId, signal: new AbortController().signal },
						{ scope: "workspace" },
					);
				const expectUsage = async () => {
					const [usageA, usageB, losingJournal, winningJournal] = await Promise.all([
						usage(loser.initialArtefact.workspaceId),
						usage(winningInput.initialArtefact.workspaceId),
						readFile(losingPath.record),
						readFile(winningPath.record),
					]);
					const empty = {
						label: "Artefact content usage",
						scope: "workspace",
						versionCount: 0,
						declaredPayloadBytes: 0,
						checkedLibraryBundleBytes: 0,
						draftCount: 0,
						checkedDraftPayloadBytes: 0,
						checkedOperationJournalBytes: 0,
						unassignedOperationJournalBytes: 0,
						checkedAppDataStateBytes: 0,
					};
					expect([usageA, usageB]).toStrictEqual([
						{ ...empty, origin: { sessionId: loser.origin.sessionId, workspaceId: loser.initialArtefact.workspaceId } },
						{
							...empty,
							origin: { sessionId: winner.origin.sessionId, workspaceId: winningInput.initialArtefact.workspaceId },
							versionCount: 1,
							declaredPayloadBytes: Buffer.byteLength(winner.request.source.files[0].content.text),
							checkedLibraryBundleBytes: Buffer.byteLength(winner.bundle.files[0].content.text),
							checkedOperationJournalBytes: losingJournal.length + winningJournal.length,
						},
					]);
				};
				await expectUsage();
				release.resolve();
				await expect(observed).resolves.toStrictEqual([
					{ status: "rejected", reason: new PublicationConflictError("head") },
				]);
				await expectUsage();
			} finally {
				release.resolve();
				await observed;
				await losingRoot.close();
			}
		});
	});

	it.each([
		{ state: "failed", base: 99 },
		{ state: "committed", base: undefined },
	])("requires the exact permanent allocation of a $state PUBLISH", async ({ state, base }) => {
		const source = await fixture();
		const created = await source.create();
		const operationId = newOperationId();
		await Promise.allSettled([source.publish(created, "first", base, operationId)]);
		const record = decodePublicationRecord(
			await jsonObject(source.operationPath(operationId)),
			undefined,
			source.root.modelLimits,
		);
		expect(record.state).toBe(state);
		const path = source.root.allocationPath(record.result.version.ref);
		const claim = await jsonObject(path);
		const usage = () => source.client.publishedContentUsage({ scope: "global" });
		const before = await usage();
		await writeFile(
			path,
			JSON.stringify({ ...claim, operation: { ...record.operation, operationId: newOperationId() } }),
		);
		await expect(usage()).rejects.toStrictEqual(new VersionEnvelopeError("mismatch", path));
		await rm(path);
		await expect(usage()).rejects.toStrictEqual(new VersionEnvelopeError("ambiguous", path));
		await writeFile(path, JSON.stringify(claim), { mode: 0o600 });
		await expect(usage()).resolves.toStrictEqual(before);
	});

	it("applies the allocation reader's 8 KiB claim limit to usage", async () => {
		const source = await fixture();
		const published = await source.publish(await source.create(), "first");
		const path = source.root.allocationPath(published.version.ref);
		const claim = await readFile(path, "utf8");
		const usage = () => source.client.publishedContentUsage({ scope: "global" });
		const before = await usage();
		const maximum = claim.padEnd(VERSION_ALLOCATION_LIMITS.claimBytes, " ");
		await writeFile(path, maximum);
		await expect(usage()).resolves.toStrictEqual(before);
		await writeFile(path, `${maximum} `);
		await expect(usage()).rejects.toBeInstanceOf(AtomicFileError);
	});

	it("bounds usage allocation entries across artefacts, including orphan claims", async () => {
		const source = await fixture(undefined, undefined, "workspace-a");
		const other = await fixture(source.root.path, undefined, "workspace-b");
		const created = await source.create();
		const otherCreated = await other.create();
		const first = await source.publish(created, "first");
		const second = await other.publish(otherCreated, "second");
		const { root } = source;
		const { origin } = source.expected("session", 0, 0);
		const context = { ...origin, signal: new AbortController().signal };
		const service = new AuthoringService(root, { operationLimits: { entries: 8, recordBytes: 1_048_576 } });
		const usage = (scope: Scope) => service.publishedContentUsage(context, { scope });
		const list = () => service.list(context, { scope: "global" });
		const allocations = new VersionAllocations(root);
		const allocateOrphan = ({ version: { ref } }: PublicationReceipt) =>
			root.run((scope) =>
				allocations.allocate(
					ref.artefactId,
					{
						storageId: root.identity.storageId,
						sessionId: origin.sessionId,
						consumerId: "usage-consumer",
						operationId: newOperationId(),
					},
					scope,
				),
			);
		const seedOrphans = async (publication: PublicationReceipt) => {
			await allocateOrphan(publication);
			await allocateOrphan(publication);
			await allocateOrphan(publication);
		};
		await seedOrphans(first);
		await seedOrphans(second);
		const firstBytes = await source.journalBytes(created, first);
		const secondBytes = await other.journalBytes(otherCreated, second);
		const global = source.expected("global", 2, 11, 2, 2, 0, firstBytes + secondBytes);
		await expect(usage("global")).resolves.toStrictEqual(global);
		await expect(usage("session")).resolves.toStrictEqual(source.expected("session", 1, 5, 2, 1, 0, firstBytes));
		await expect(usage("workspace")).resolves.toStrictEqual(source.expected("workspace", 1, 5, 2, 1, 0, firstBytes));
		const catalogue = await list();
		const excess = await allocateOrphan(second);
		const expectOverBudget = async (scope: Scope) => {
			await expect(usage(scope)).rejects.toStrictEqual(
				new StorageRecordError(
					"allocation claims",
					new InputValidationError("Allocation entries exceed the usage inspection limit"),
				),
			);
			await expect(root.locks.probe(join(root.paths.locks, "operations.lock"))).resolves.toBe("free");
		};
		await expectOverBudget("global");
		await expectOverBudget("session");
		await expectOverBudget("workspace");
		await expect(list()).resolves.toStrictEqual(catalogue);
		await rm(root.allocationPath(excess.ref));
		await expect(usage("global")).resolves.toStrictEqual(global);
	});

	it("rejects duplicate operation claims for usage without hiding the catalogue's published version", async () => {
		const source = await fixture();
		const published = await source.publish(await source.create(), "first");
		const { ref } = published.version;
		const claim = await jsonObject(source.root.allocationPath(ref));
		const list = (query = "") => source.client.list({ scope: "global", query });
		const catalogue = await list();
		const search = await list("first");
		assert.equal(search.items.length, 1);
		const duplicate = { ...ref, version: ref.version + 1 };
		await writeFile(source.root.allocationPath(duplicate), JSON.stringify({ ...claim, ref: duplicate }), {
			mode: 0o600,
		});
		await expect(list()).resolves.toStrictEqual(catalogue);
		await expect(list("first")).resolves.toStrictEqual(search);
		await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it.each(["losing", "committed"] as const)(
		"lists the inventory when a %s publication lacks its claim",
		async (kind) => {
			const source = await fixture();
			const first = await source.publish(await source.create(), "first");
			const operationId = newOperationId();
			await expect(source.publish(first, "abandoned", 99, operationId)).rejects.toBeInstanceOf(
				PublicationConflictError,
			);
			const record = decodePublicationRecord(
				await jsonObject(source.operationPath(operationId)),
				undefined,
				source.root.modelLimits,
			);
			const before = await source.inventory();
			const ref = { losing: record.result.version.ref, committed: first.version.ref }[kind];
			const missing = source.root.allocationPath(ref);
			await rm(missing);
			await expect(source.inventory()).resolves.toStrictEqual(before);
			await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toStrictEqual(
				new VersionEnvelopeError("ambiguous", missing),
			);
		},
	);

	it.each(birthCases)(
		"checks the original $kind draft birth after a successor draft is selected",
		async ({ birth }) => {
			const source = await fixture();
			const created = await birth(source);
			const first = await source.publish(created, "first");
			const checkout = await source.client.checkout(
				{ bindingId: first.binding.id, expectedBindingGeneration: first.binding.generation, ref: first.version.ref },
				{ operationId: newOperationId() },
			);
			const original = created.binding.draft;
			assert.ok(original);
			assert.ok(checkout.binding.draft);
			assert.notEqual(checkout.binding.draft.id, original.id);
			const path = join(source.root.paths.drafts, original.id, "metadata.json");
			const evidence = await jsonObject(path);
			const identity = await source.root.run((scope) => new Drafts(source.root).inspect({ id: original.id }, scope));
			// Even an out-of-scope draft must have consistent birth evidence.
			const observer = await fixture(source.root.path, undefined, "other-workspace");
			const usage = () => observer.client.publishedContentUsage({ scope: "session" });
			const before = await usage();
			await writeFile(path, JSON.stringify({ ...evidence, owner: { ...identity.birthOwner, workspaceId: "other" } }));
			await expect(usage()).rejects.toBeInstanceOf(StorageRecordError);
			await writeFile(path, JSON.stringify(evidence));
			await expect(usage()).resolves.toStrictEqual(before);
		},
	);

	it.each(birthCases)(
		"checks unpublished draft birth against committed $kind even after publication",
		async ({ birth }) => {
			const source = await fixture();
			const created = await birth(source);
			const operationId = newOperationId();
			await expect(source.publishDraft(created, 99, operationId)).rejects.toBeInstanceOf(PublicationConflictError);
			const path = source.operationPath(operationId);
			const record = decodeStoredPublicationRecord(await jsonObject(path), undefined, source.root.modelLimits);
			assert.equal(record.state, "draft-failed");
			const contradictoryBirth = {
				...record.draftSource,
				birthOwner: { ...record.draftSource.birthOwner, workspaceId: "other" },
			};
			const usage = () => source.client.publishedContentUsage({ scope: "global" });
			const checkContradiction = async () => {
				const before = await usage();
				await writeFile(path, JSON.stringify({ ...record, draftSource: contradictoryBirth }));
				await expect(usage()).rejects.toBeInstanceOf(StorageRecordError);
				await writeFile(path, JSON.stringify(record));
				await expect(usage()).resolves.toStrictEqual(before);
			};
			await checkContradiction();
			await source.publish(created, "published");
			await checkContradiction();
		},
	);

	it.each(birthCases)("checks a PUBLISH witness naming an absent foreign $kind draft", async ({ birth }) => {
		const source = await fixture();
		const created = await source.create();
		const foreign = await birth(source);
		const foreignDraft = foreign.binding.draft;
		assert.ok(foreignDraft);
		await rm(join(source.root.paths.drafts, foreignDraft.id), { recursive: true });
		const first = await source.publish(created, "first");
		assert.ok(first.binding.draft);
		await writeFile(join(first.binding.draft.directory, first.binding.draft.entryFile), "later");
		const later = await source.publishDraft(first, 1);
		const path = source.operationPath(later.operationId);
		const original = await readFile(path, "utf8");
		const record = decodePublicationRecord(JSON.parse(original), undefined, source.root.modelLimits);
		assert.ok(record.draftSource);
		assert.ok(record.initialArtefact);
		assert.ok(record.binding.draft);
		const draft = { ...record.binding.draft, id: foreignDraft.id };
		const request = { ...record.draftSource.request, source: { kind: "draft", draftId: draft.id } };
		const requestDigest = fingerprintOperation("publish", {
			origin: { ...record.origin },
			request,
			bundleDigest: record.result.version.libraryBundleId,
			initialArtefact: { ...record.initialArtefact },
		});
		const { manifest } = source.root.artefactPaths(created.binding.artefactId);
		const beforeManifest = await readFile(manifest, "utf8");
		const data = decodeArtefactManifest(
			JSON.parse(beforeManifest),
			source.root.identity.storageId,
			created.binding.artefactId,
			source.root.modelLimits,
		);
		const usage = () => source.client.publishedContentUsage({ scope: "global" });
		const before = { usage: await usage(), inventory: await source.inventory() };
		await writeFile(
			path,
			JSON.stringify({
				...record,
				binding: { ...record.binding, draft },
				result: { ...record.result, successorBinding: { ...record.result.successorBinding, draft } },
				draftSource: { ...record.draftSource, request },
				requestDigest,
			}),
		);
		const [initial, member] = data.publications;
		assert.ok(initial);
		assert.ok(member);
		assert.equal(member.ref.version, later.version.ref.version);
		await writeFile(manifest, JSON.stringify({ ...data, publications: [initial, { ...member, requestDigest }] }));
		await expect(usage()).rejects.toBeInstanceOf(StorageRecordError);
		await expect(source.inventory()).resolves.toStrictEqual(before.inventory);
		await writeFile(path, original);
		await writeFile(manifest, beforeManifest);
		expect({ usage: await usage(), inventory: await source.inventory() }).toStrictEqual(before);
	});

	const versionDraftCases = [
		{
			kind: "checkout",
			retain: (
				{ client }: Readonly<Pick<Awaited<ReturnType<typeof fixture>>, "client">>,
				{ binding, version }: PublicationReceipt,
			) =>
				client.checkout(
					{ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
					{ operationId: newOperationId() },
				),
		},
		{
			kind: "reference",
			retain: (
				{ client }: Readonly<Pick<Awaited<ReturnType<typeof fixture>>, "client">>,
				{ version }: PublicationReceipt,
			) =>
				client.attach({ mode: "reference", ref: version.ref, feedback: "consumer" }, { operationId: newOperationId() }),
		},
	];

	it.each(versionDraftCases)("checks PUBLISH draft birth against $kind even after detachment", async ({ retain }) => {
		const source = await fixture();
		const created = await source.create();
		const first = await source.publish(created, "first");
		const retained = await retain(source, first);
		const { draft } = retained.binding;
		assert.ok(draft);
		assert.notEqual(draft.id, created.binding.draft?.id);
		const { birthOwner } = await source.root.run((scope) => new Drafts(source.root).inspect({ id: draft.id }, scope));
		const failed = newOperationId();
		await expect(source.publishDraft(retained, 99, failed)).rejects.toBeInstanceOf(PublicationConflictError);
		const later = await source.publishDraft(retained, 1);
		const failedPath = source.operationPath(failed);
		const { length: failedBytes } = await readFile(failedPath);
		const usage = () => source.client.publishedContentUsage({ scope: "global" });
		const list = () => source.client.list({ scope: "global" });
		const catalogue = await list();
		const journalBytes = (await source.journalBytes(created, first, retained, later)) + failedBytes;
		const installed = source.expected("global", 2, 10, 2, 2, 5, journalBytes);
		const detached = source.expected("global", 2, 10, 2, 1, 0, journalBytes);
		await expect(usage()).resolves.toStrictEqual(installed);

		const contradict = async (path: string) => {
			const original = await readFile(path, "utf8");
			const record = decodeStoredPublicationRecord(JSON.parse(original), undefined, source.root.modelLimits);
			assert.ok(record.draftSource);
			assert.equal(record.draftSource.request.source.draftId, draft.id);
			expect(record.draftSource.birthOwner).toStrictEqual(birthOwner);
			const draftSource = { ...record.draftSource, birthOwner: { ...birthOwner, workspaceId: "other-workspace" } };
			await writeFile(path, JSON.stringify({ ...record, draftSource }));
			return () => writeFile(path, original);
		};
		const checkContradiction = async (path: string, expected: PublishedContentUsage) => {
			const restore = await contradict(path);
			await expect(list()).resolves.toStrictEqual(catalogue);
			await expect(usage()).rejects.toBeInstanceOf(StorageRecordError);
			await restore();
			await expect(usage()).resolves.toStrictEqual(expected);
			await expect(list()).resolves.toStrictEqual(catalogue);
		};
		const publishedPath = source.operationPath(later.operationId);
		await checkContradiction(failedPath, installed);
		await checkContradiction(publishedPath, installed);

		await rm(join(source.root.paths.drafts, draft.id), { recursive: true });
		await expect(usage()).resolves.toStrictEqual(detached);
		await checkContradiction(failedPath, detached);
		await checkContradiction(publishedPath, detached);

		const producer = source.operationPath(retained.operationId);
		const committed = await jsonObject(producer);
		await writeFile(producer, JSON.stringify({ ...committed, state: "reserved" }));
		const witnessOnly = {
			...detached,
			checkedOperationJournalBytes: (await source.journalBytes(created, first, retained, later)) + failedBytes,
		};
		await expect(usage()).resolves.toStrictEqual(witnessOnly);

		await checkContradiction(publishedPath, witnessOnly);

		await rm(failedPath);
		await contradict(publishedPath);
		expect({ usage: await usage(), catalogue: await list() }).toStrictEqual({
			usage: {
				...witnessOnly,
				checkedOperationJournalBytes: await source.journalBytes(created, first, retained, later),
			},
			catalogue,
		});
	});

	it.each(versionDraftCases)(
		"checks captured COPY source birth against detached $kind evidence",
		async ({ retain }) => {
			const source = await fixture();
			const published = await source.publish(await source.create(), "first");
			const retained = await retain(source, published);
			const { draft } = retained.binding;
			assert.ok(draft);
			const { birthOwner, format } = await source.root.run((scope) =>
				new Drafts(source.root).inspect({ id: draft.id }, scope),
			);
			const input = {
				operationId: newOperationId(),
				origin: { sessionId: "copier", consumerId: "copier", anchorEntryId: "anchor" },
				workspaceId: "destination",
				request: {
					mode: "copy",
					feedback: "consumer",
					source: { kind: "draft", id: draft.id, birthOwner, format, title: "Usage", description: "Description" },
				},
			} as const;
			const copied = await source.root.run((scope) =>
				new CopyAttachments(source.root, new CreateProtocol()).attachDraftRecord(input, scope),
			);
			assert.ok(copied.capture);
			const path = source.root.operationPaths(copied.operation).record;
			const original = await readFile(path, "utf8");
			await rm(join(source.root.paths.drafts, draft.id), { recursive: true });
			const usage = () => source.client.publishedContentUsage({ scope: "global" });
			const list = () => source.client.list({ scope: "global" });
			const before = { usage: await usage(), catalogue: await list() };
			const contradictory = ownDraftCopyAttachment(
				{
					...input,
					request: {
						...input.request,
						source: {
							...input.request.source,
							birthOwner: { ...birthOwner, workspaceId: "other-workspace" },
						},
					},
				},
				source.root.identity.storageId,
			);
			await writeFile(path, JSON.stringify({ ...copied, ...contradictory }));
			await expect(usage()).rejects.toBeInstanceOf(StorageRecordError);
			await expect(list()).resolves.toStrictEqual(before.catalogue);
			await writeFile(path, original);
			expect({ usage: await usage(), catalogue: await list() }).toStrictEqual(before);
		},
	);

	it("uses manifest birth provenance rather than a later draft PUBLISH's input metadata", async () => {
		const source = await fixture();
		const created = await source.create();
		const first = await source.publish(created, "first");
		const operationId = newOperationId();
		await expect(source.publishDraft(first, 99, operationId)).rejects.toBeInstanceOf(PublicationConflictError);
		const path = source.operationPath(operationId);
		const record = decodeStoredPublicationRecord(await jsonObject(path), undefined, source.root.modelLimits);
		assert.equal(record.state, "draft-failed");
		assert.ok(record.initialArtefact);
		const initialArtefact = { ...record.initialArtefact, workspaceId: "other" };
		const requestDigest = fingerprintOperation("publish", {
			origin: { ...record.origin },
			request: { ...record.draftSource.request },
			bundleDigest: record.result.version.libraryBundleId,
			initialArtefact,
		});
		const evidence = JSON.stringify({ ...record, requestDigest, initialArtefact });
		await writeFile(path, evidence);
		await expect(source.client.publishedContentUsage({ scope: "workspace" })).resolves.toStrictEqual(
			source.expected(
				"workspace",
				1,
				5,
				2,
				1,
				0,
				(await source.journalBytes(created, first)) + Buffer.byteLength(evidence),
			),
		);
	});

	const birthOriginCases = [
		{ field: "workspace", change: { workspaceId: "other-workspace" } },
		{ field: "session", change: { sessionId: "other-session" } },
	];

	it.each(birthCases.flatMap((birthCase) => birthOriginCases.map((origin) => ({ ...birthCase, ...origin }))))(
		"rejects a manifest whose birth $field contradicts committed $kind",
		async ({ birth, change }) => {
			const source = await fixture();
			const created = await birth(source);
			const first = await source.publish(created, "first");
			const path = source.operationPath(first.operationId);
			const record = decodePublicationRecord(await jsonObject(path), undefined, source.root.modelLimits);
			assert.ok(record.initialArtefact);
			const { manifest } = source.root.artefactPaths(created.binding.artefactId);
			const contents = await jsonObject(manifest);
			await writeFile(manifest, JSON.stringify({ ...contents, ...change }));
			// Keep the first PUBLISH in agreement with the manifest to isolate committed CREATE/COPY evidence.
			await writeFile(path, JSON.stringify({ ...record, initialArtefact: { ...record.initialArtefact, ...change } }));
			await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
		},
	);

	it.each(birthOriginCases)(
		"rejects a first committed complete-file PUBLISH whose birth $field contradicts the manifest",
		async ({ change }) => {
			const source = await fixture();
			const first = await source.publish(await source.create(), "first");
			const path = source.operationPath(first.operationId);
			const record = decodePublicationRecord(await jsonObject(path), undefined, source.root.modelLimits);
			assert.ok(record.initialArtefact);
			await writeFile(path, JSON.stringify({ ...record, initialArtefact: { ...record.initialArtefact, ...change } }));
			await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
		},
	);

	it.each([
		{
			state: "committed",
			authority: "CREATE journal",
			firstRemoval: "draft metadata",
			remainingDrafts: 1,
			unassigned: 0,
		},
		{
			state: "reserved",
			authority: "draft metadata",
			firstRemoval: "CREATE journal",
			remainingDrafts: 2,
			unassigned: 1,
		},
	] as const)(
		"checks the exact source of a captured $state draft COPY against $authority without attributing by witness",
		async ({ state, authority, firstRemoval, remainingDrafts, unassigned }) => {
			const source = await fixture();
			const created = await source.create();
			const { draft } = created.binding;
			assert.ok(draft);
			await writeFile(join(draft.directory, draft.entryFile), "draft");
			const { birthOwner, format } = await source.root.run((scope) =>
				new Drafts(source.root).inspect({ id: draft.id }, scope),
			);
			const input = {
				operationId: newOperationId(),
				origin: { sessionId: "copier", consumerId: "copier", anchorEntryId: "anchor" },
				workspaceId: "destination",
				request: {
					mode: "copy",
					feedback: "consumer",
					source: { kind: "draft", id: draft.id, birthOwner, format, title: "Usage", description: "Description" },
				},
			} as const;
			const copied = await source.root.run((scope) =>
				new CopyAttachments(source.root, new CreateProtocol()).attachDraftRecord(input, scope),
			);
			assert.ok(copied.capture);
			const path = source.root.operationPaths(copied.operation).record;
			const paths = {
				"draft metadata": join(source.root.paths.drafts, draft.id),
				"CREATE journal": source.operationPath(created.operationId),
			};
			await rm(paths[firstRemoval], { recursive: true });
			await writeFile(path, JSON.stringify({ ...copied, state }));
			const usage = () => source.client.publishedContentUsage({ scope: "global" });
			const before = await usage();
			expect(before.draftCount).toBe(remainingDrafts);

			const contradictory = ownDraftCopyAttachment(
				{
					...input,
					request: {
						...input.request,
						source: {
							...input.request.source,
							birthOwner: {
								...birthOwner,
								artefactId: draftIdentifier("artefact", "artefact_00000000-0000-4000-8000-000000000001"),
							},
						},
					},
				},
				source.root.identity.storageId,
			);
			const { capture, ...reservation } = copied;
			await writeFile(path, JSON.stringify({ ...reservation, ...contradictory, state: "reserved" }));
			const uncaptured = await usage();
			expect(uncaptured.draftCount).toBe(remainingDrafts);
			const evidence = JSON.stringify({ ...reservation, ...contradictory, capture, state });
			await writeFile(path, evidence);
			await expect(usage()).rejects.toBeInstanceOf(StorageRecordError);

			await rm(paths[authority], { recursive: true });
			const bytes = Buffer.byteLength(evidence);
			await expect(usage()).resolves.toStrictEqual(source.expected("global", 0, 0, 0, 1, 5, bytes, unassigned * bytes));
			await expect(source.client.publishedContentUsage({ scope: "workspace" })).resolves.toStrictEqual(
				source.expected("workspace", 0, 0),
			);
		},
	);

	it("requires initial birth evidence for the first complete-file PUBLISH after an allocation gap", async () => {
		const source = await fixture();
		const created = await source.create();
		const abandoned = newOperationId();
		await expect(source.publish(created, "abandoned", 99, abandoned)).rejects.toBeInstanceOf(PublicationConflictError);
		const first = await source.publish(created, "first");
		assert.equal(first.version.ref.version, 2);
		const path = source.operationPath(first.operationId);
		const { initialArtefact, ...record } = decodePublicationRecord(
			await jsonObject(path),
			undefined,
			source.root.modelLimits,
		);
		assert.ok(initialArtefact);
		const { length: failedBytes } = await readFile(source.operationPath(abandoned));
		await expect(source.client.publishedContentUsage({ scope: "global" })).resolves.toStrictEqual(
			source.expected("global", 1, 5, 2, 1, 0, (await source.journalBytes(created, first)) + failedBytes),
		);
		await writeFile(path, JSON.stringify(record));
		await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it("attributes current and detached editable bytes to their checked birth owner, not to the selected binding", async () => {
		const source = await fixture();
		const input = await source.create();
		assert.ok(input.binding.draft);
		await writeFile(join(input.binding.draft.directory, "index.html"), "é");
		await mkdir(join(input.binding.draft.directory, "assets"));
		await writeFile(join(input.binding.draft.directory, "assets", "data.bin"), new Uint8Array([0, 1, 2]));
		const { id } = input.binding.draft;
		const identity = await source.root.run((scope) => new Drafts(source.root).inspect({ id }, scope));
		const detached = await source.root.run((scope) =>
			new Drafts(source.root).create(
				{ owner: { ...identity.birthOwner, workspaceId: "other" }, format: "html" },
				scope,
			),
		);
		await writeFile(join(detached.directory, "index.html"), "detached");
		const target = await fixture(source.root.path);
		const created = await target.create();
		const sourceBytes = await source.journalBytes(input);
		const targetBytes = await target.journalBytes(created);
		expect({
			source: await source.client.publishedContentUsage({ scope: "session" }),
			target: await target.client.publishedContentUsage({ scope: "session" }),
			workspace: await target.client.publishedContentUsage({ scope: "workspace" }),
			global: await target.client.publishedContentUsage({ scope: "global" }),
		}).toStrictEqual({
			source: source.expected("session", 0, 0, 0, 2, 13, sourceBytes),
			target: target.expected("session", 0, 0, 0, 1, 0, targetBytes),
			workspace: target.expected("workspace", 0, 0, 0, 2, 5, sourceBytes + targetBytes),
			global: target.expected("global", 0, 0, 0, 3, 13, sourceBytes + targetBytes),
		});
		await rm(join(input.binding.draft.directory, "assets", "data.bin"));
		await writeFile(join(input.binding.draft.directory, "index.html"), "later!");
		await expect(source.client.publishedContentUsage({ scope: "workspace" })).resolves.toStrictEqual(
			source.expected("workspace", 0, 0, 0, 2, 6, sourceBytes + targetBytes),
		);
	});

	it.each([
		{ kind: "missing", damage: (path: string) => rm(path) },
		{ kind: "corrupt", damage: (path: string) => writeFile(path, "{}") },
	])("refuses unknown provenance for $kind metadata", async ({ damage }) => {
		const { client, root, create } = await fixture();
		const created = await create();
		assert.ok(created.binding.draft);
		await damage(join(root.paths.drafts, created.binding.draft.id, "metadata.json"));
		const checked = new AuthoringService(root);
		const other = { sessionId: "other", workspaceId: "other", signal: new AbortController().signal };
		await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
		await expect(checked.publishedContentUsage(other, { scope: "session" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it("caps draft generation admission before inspecting or creating any draft lock", async () => {
		const { client, root, create } = await fixture();
		await create();
		const before = await readdir(root.paths.locks);
		await Promise.all(
			Array.from({ length: 128 }, (_, index) => {
				const id = draftIdentifier("draft", `draft_00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`);
				return mkdir(join(root.paths.drafts, id), { mode: 0o700 });
			}),
		);
		await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(ManagedEntryLimitError);
		await expect(readdir(root.paths.locks)).resolves.toStrictEqual(before);
	});

	it("refuses a manifest publication without its canonical journal, even outside the requested scope", async () => {
		const source = await fixture();
		const first = await source.publish(await source.create(), "first");
		const second = await source.publish(first, "second", 1);
		const other = await fixture(source.root.path);
		const before = await source.inventory();
		await rm(source.operationPath(second.operationId));
		await expect(source.inventory()).resolves.toStrictEqual(before);
		await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
		await expect(other.client.publishedContentUsage({ scope: "session" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it.each([
		...versionDraftCases,
		{
			kind: "copy",
			retain: (
				{ client }: Readonly<Pick<Awaited<ReturnType<typeof fixture>>, "client">>,
				{ version }: PublicationReceipt,
			) => client.attach({ mode: "copy", ref: version.ref, feedback: "consumer" }, { operationId: newOperationId() }),
		},
	])("refuses missing exact published provenance for a surviving $kind journal", async ({ retain }) => {
		const source = await fixture();
		const first = await source.publish(await source.create(), "first");
		const { manifest } = source.root.artefactPaths(first.binding.artefactId);
		const earlier = await readFile(manifest);
		const second = await source.publish(first, "second", 1);
		const retained = await retain(source, second);
		const journal = source.operationPath(retained.operationId);
		const evidence = await readFile(journal);
		await rm(source.operationPath(second.operationId));
		await writeFile(manifest, earlier);
		await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
		await expect(readFile(journal)).resolves.toStrictEqual(evidence);
	});

	it("requires CHECKOUT's prior selected version even when its requested target is still published", async () => {
		const source = await fixture();
		const first = await source.publish(await source.create(), "first");
		const { manifest } = source.root.artefactPaths(first.binding.artefactId);
		const earlier = await readFile(manifest);
		const second = await source.publish(first, "second", 1);
		const checkout = await source.client.checkout(
			{ bindingId: second.binding.id, expectedBindingGeneration: second.binding.generation, ref: first.version.ref },
			{ operationId: newOperationId() },
		);
		assert.deepEqual(checkout.binding.selectedVersion, first.version.ref);
		await rm(source.operationPath(second.operationId));
		await writeFile(manifest, earlier);
		await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it.each([
		{ kind: "missing", base: undefined },
		{ kind: "stale", base: 1 },
		{ kind: "self-referential", base: 3 },
	])("rejects manifest commitment with a $kind PUBLISH base", async ({ base }) => {
		const source = await fixture();
		const first = await source.publish(await source.create(), "first");
		const second = await source.publish(first, "second", 1);
		const third = await source.publish(second, "third", 2);
		const path = source.operationPath(third.operationId);
		await writeFile(path, JSON.stringify({ ...(await jsonObject(path)), base_version: base }));
		await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it.each([
		{ kind: "a selection without a predecessor head", publicationIndex: 0, selectionIndex: 0 },
		{ kind: "a self-selection after the first publication", publicationIndex: 1, selectionIndex: 1 },
		{ kind: "a future selection", publicationIndex: 1, selectionIndex: 2 },
	] as const)("rejects manifest commitment with $kind", async ({ publicationIndex, selectionIndex }) => {
		const source = await fixture();
		const first = await source.publish(await source.create(), "first");
		const second = await source.publish(first, "second", 1);
		const third = await source.publish(second, "third", 2);
		const publications = [first, second, third] as const;
		const path = source.operationPath(publications[publicationIndex].operationId);
		const { ref } = publications[selectionIndex].version;
		const original = await readFile(path, "utf8");
		const record = decodePublicationRecord(JSON.parse(original), undefined, source.root.modelLimits);
		const inventory = await source.inventory();
		const usage = () => source.client.publishedContentUsage({ scope: "global" });
		const before = await usage();
		const evidence = JSON.stringify({ ...record, binding: { ...record.binding, selectedVersion: ref } });
		await writeFile(path, evidence);
		await expect(source.inventory()).resolves.toStrictEqual(inventory);
		await expect(usage()).rejects.toBeInstanceOf(StorageRecordError);
		await expect(readFile(path, "utf8")).resolves.toStrictEqual(evidence);
		await writeFile(path, original);
		await expect(usage()).resolves.toStrictEqual(before);
	});

	it("accepts an exact historical PUBLISH selection older than the preceding head, but not an allocation gap", async () => {
		const source = await fixture();
		const created = await source.create();
		const first = await source.publish(created, "first");
		const abandoned = newOperationId();
		await expect(source.publish(first, "abandoned", 99, abandoned)).rejects.toBeInstanceOf(PublicationConflictError);
		const third = await source.publish(first, "third", 1);
		assert.equal(third.version.ref.version, 3);
		const checkout = await source.client.checkout(
			{ bindingId: third.binding.id, expectedBindingGeneration: third.binding.generation, ref: first.version.ref },
			{ operationId: newOperationId() },
		);
		const fourth = await source.publish(checkout, "fourth", 3);
		const path = source.operationPath(fourth.operationId);
		const record = decodePublicationRecord(await jsonObject(path), undefined, source.root.modelLimits);
		expect(record.binding.selectedVersion).toStrictEqual(first.version.ref);
		const { length: failedBytes } = await readFile(source.operationPath(abandoned));
		const usage = () => source.client.publishedContentUsage({ scope: "global" });
		await expect(usage()).resolves.toStrictEqual(
			source.expected(
				"global",
				3,
				16,
				2,
				2,
				5,
				(await source.journalBytes(created, first, third, checkout, fourth)) + failedBytes,
			),
		);
		const inventory = await source.inventory();
		const gap = { ...first.version.ref, version: 2 };
		await writeFile(path, JSON.stringify({ ...record, binding: { ...record.binding, selectedVersion: gap } }));
		await expect(source.inventory()).resolves.toStrictEqual(inventory);
		await expect(usage()).rejects.toBeInstanceOf(StorageRecordError);
	});

	it("checks the previous published head by version number across allocation gaps", async () => {
		const source = await fixture();
		const created = await source.create();
		const first = await source.publish(created, "first");
		const abandoned = newOperationId();
		await expect(source.publish(first, "abandoned", 99, abandoned)).rejects.toBeInstanceOf(PublicationConflictError);
		const third = await source.publish(first, "third", 1);
		assert.equal(third.version.ref.version, 3);
		const { manifest } = source.root.artefactPaths(first.binding.artefactId);
		const data = decodeArtefactManifest(
			await jsonObject(manifest),
			source.root.identity.storageId,
			first.binding.artefactId,
			source.root.modelLimits,
		);
		await writeFile(
			manifest,
			JSON.stringify({ ...data, versions: data.versions.toReversed(), publications: data.publications.toReversed() }),
		);
		const { length: failedBytes } = await readFile(source.operationPath(abandoned));
		await expect(source.client.publishedContentUsage({ scope: "global" })).resolves.toStrictEqual(
			source.expected("global", 2, 10, 2, 1, 0, (await source.journalBytes(created, first, third)) + failedBytes),
		);
	});

	it.each([
		{
			state: "failed",
			attempt: (
				source: Readonly<Pick<Awaited<ReturnType<typeof fixture>>, "publish">>,
				first: PublicationReceipt,
				id: BindingReceipt["operationId"],
			) => source.publish(first, "abandoned", 99, id),
		},
		{
			state: "draft-failed",
			attempt: (
				source: Readonly<Pick<Awaited<ReturnType<typeof fixture>>, "publishDraft">>,
				first: PublicationReceipt,
				id: BindingReceipt["operationId"],
			) => source.publishDraft(first, 99, id),
		},
	])("rejects a nonmember $state PUBLISH claiming a manifest version", async ({ state, attempt }) => {
		const source = await fixture();
		const created = await source.create();
		const first = await source.publish(created, "first");
		const abandoned = newOperationId();
		await expect(attempt(source, first, abandoned)).rejects.toBeInstanceOf(PublicationConflictError);
		const path = source.operationPath(abandoned);
		const record = decodeStoredPublicationRecord(await jsonObject(path), undefined, source.root.modelLimits);
		assert.equal(record.state, state);
		assert.equal(record.result.version.ref.version, 2);
		const { length: failedBytes } = await readFile(path);
		await expect(source.client.publishedContentUsage({ scope: "global" })).resolves.toStrictEqual(
			source.expected("global", 1, 5, 2, 1, 0, (await source.journalBytes(created, first)) + failedBytes),
		);
		const catalogue = await source.client.list({ scope: "global" });
		const { ref } = first.version;
		await writeFile(
			path,
			JSON.stringify({
				...record,
				result: {
					version: { ...record.result.version, ref },
					successorBinding: { ...record.result.successorBinding, selectedVersion: ref },
				},
			}),
		);
		await expect(source.client.list({ scope: "global" })).resolves.toStrictEqual(catalogue);
		await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it("honours matching manifest commitment over a full failed PUBLISH journal without repairing it", async () => {
		const source = await fixture();
		const created = await source.create();
		const first = await source.publish(created, "first");
		const path = source.operationPath(first.operationId);
		const record = decodePublicationRecord(await jsonObject(path), undefined, source.root.modelLimits);
		const operation = await source.client.operation(first.operationId);
		const catalogue = await source.client.list({ scope: "global" });
		const { registry: _registry, ...core } = record;
		const failed = { ...core, state: "failed", failure: publicationFailureOutcome(record.operation, "conflict") };
		const evidence = JSON.stringify(failed);
		await writeFile(path, evidence);
		const appends = [...source.host.appendCalls];
		await expect(source.client.operation(first.operationId)).resolves.toStrictEqual(operation);
		await expect(source.client.list({ scope: "global" })).resolves.toStrictEqual(catalogue);
		await expect(source.client.publishedContentUsage({ scope: "global" })).resolves.toStrictEqual(
			source.expected("global", 1, 5, 2, 1, 0, await source.journalBytes(created, first)),
		);
		expect({ journal: await readFile(path, "utf8"), appends: source.host.appendCalls }).toStrictEqual({
			journal: evidence,
			appends,
		});
	});

	it.each([
		{ field: "request digest", change: () => ({ requestDigest: "0".repeat(64) }) },
		{
			field: "version",
			change: ({ result }: ReturnType<typeof decodePublicationRecord>) => ({
				result: { ...result, version: { ...result.version, title: "Different version" } },
			}),
		},
	])("rejects a full failed PUBLISH journal whose $field conflicts with the manifest", async ({ change }) => {
		const source = await fixture();
		const first = await source.publish(await source.create(), "first");
		const path = source.operationPath(first.operationId);
		const record = decodePublicationRecord(await jsonObject(path), undefined, source.root.modelLimits);
		const { registry: _registry, ...core } = record;
		const failure = publicationFailureOutcome(record.operation, "conflict");
		await writeFile(path, JSON.stringify({ ...core, state: "failed", failure, ...change(record) }));
		await expect(source.client.list({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
		await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it.each([
		{ kind: "missing", change: () => ({}) },
		{
			kind: "conflicting workspace",
			change: (initial: InitialArtefact) => ({ initialArtefact: { ...initial, workspaceId: "other" } }),
		},
		{
			kind: "conflicting session",
			change: (initial: InitialArtefact) => ({ initialArtefact: { ...initial, sessionId: "other" } }),
		},
		{
			kind: "conflicting manifest session",
			change: (initial: InitialArtefact) => ({ initialArtefact: initial }),
			manifestChange: { sessionId: "other" },
		},
	])(
		"rejects a first committed draft PUBLISH with $kind initial birth evidence",
		async ({ change, manifestChange }) => {
			const source = await fixture();
			const created = await source.create();
			const { draft } = created.binding;
			assert.ok(draft);
			await writeFile(join(draft.directory, draft.entryFile), "draft");
			const first = await source.publishDraft(created);
			const path = source.operationPath(first.operationId);
			const { initialArtefact, ...record } = decodePublicationRecord(
				await jsonObject(path),
				undefined,
				source.root.modelLimits,
			);
			assert.ok(initialArtefact);
			assert.ok(record.draftSource);
			const metadata = change(initialArtefact);
			const requestDigest = fingerprintOperation("publish", {
				origin: { ...record.origin },
				request: { ...record.draftSource.request },
				bundleDigest: record.result.version.libraryBundleId,
				...metadata,
			});
			const { manifest } = source.root.artefactPaths(first.binding.artefactId);
			const data = decodeArtefactManifest(
				await jsonObject(manifest),
				source.root.identity.storageId,
				first.binding.artefactId,
				source.root.modelLimits,
			);
			const usage = () => source.client.publishedContentUsage({ scope: "global" });
			await expect(usage()).resolves.toStrictEqual(
				source.expected("global", 1, 5, 2, 1, 5, await source.journalBytes(created, first)),
			);
			await writeFile(path, JSON.stringify({ ...record, ...metadata, requestDigest }));
			const [member] = data.publications;
			assert.ok(member);
			await writeFile(
				manifest,
				JSON.stringify({ ...data, ...manifestChange, publications: [{ ...member, requestDigest }] }),
			);
			await expect(usage()).rejects.toBeInstanceOf(StorageRecordError);
		},
	);

	it("does not prove a manifest member from draft-only PUBLISH evidence", async () => {
		const source = await fixture();
		const created = await source.create();
		const { draft } = created.binding;
		assert.ok(draft);
		await writeFile(join(draft.directory, draft.entryFile), "draft");
		const first = await source.publishDraft(created);
		await expect(source.client.publishedContentUsage({ scope: "global" })).resolves.toStrictEqual(
			source.expected("global", 1, 5, 2, 1, 5, await source.journalBytes(created, first)),
		);
		const path = source.operationPath(first.operationId);
		const record = decodePublicationRecord(await jsonObject(path), undefined, source.root.modelLimits);
		const reservation = publicationReservationProjection(record);
		await writeFile(path, JSON.stringify({ ...reservation, state: "draft-reserved" }));
		await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
		const failure = publicationFailureOutcome(record.operation, "conflict");
		await writeFile(path, JSON.stringify({ ...reservation, state: "draft-failed", failure }));
		await expect(source.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it("requires the selected published version but not an uncommitted PUBLISH's proposed base", async () => {
		const { client, root, create, publish, expected, operationPath, journalBytes } = await fixture();
		const created = await create();
		const first = await publish(created, "first");
		const { manifest } = root.artefactPaths(first.binding.artefactId);
		const earlier = await readFile(manifest);
		const second = await publish(first, "second", 1);
		const pending = newOperationId();
		await expect(publish(second, "third", 99, pending)).rejects.toBeInstanceOf(PublicationConflictError);
		const { length: pendingBytes } = await readFile(operationPath(pending));
		await expect(client.publishedContentUsage({ scope: "global" })).resolves.toStrictEqual(
			expected("global", 2, 11, 2, 1, 0, (await journalBytes(created, first, second)) + pendingBytes),
		);
		await rm(operationPath(second.operationId));
		await writeFile(manifest, earlier);
		await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it("recognises manifest commitment while the journal remains reserved without repairing or appending", async () => {
		const { host, client, root, create, publish, expected, operationPath, journalBytes } = await fixture();
		const created = await create();
		const publication = await publish(created, "<h1>£</h1>");
		const path = operationPath(publication.operationId);
		const record = await jsonObject(path);
		const reserved = JSON.stringify({ ...record, state: "reserved" });
		await writeFile(path, reserved);
		const appends = [...host.appendCalls];
		await expect(client.publishedContentUsage({ scope: "global" })).resolves.toStrictEqual(
			expected("global", 1, 11, 2, 1, 0, await journalBytes(created, publication)),
		);
		expect({ journal: await readFile(path, "utf8"), appends: host.appendCalls }).toStrictEqual({
			journal: reserved,
			appends,
		});
		await writeFile(path, JSON.stringify(record));
		await writeFile(root.artefactPaths(publication.binding.artefactId).manifest, "invalid JSON");
		await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it.each([
		{
			kind: "missing",
			damage: (path: string) => rm(path, { recursive: true }),
			error: LibraryBundleEvidenceError,
		},
		{
			kind: "invalid descriptor",
			damage: (path: string) => writeFile(join(path, "sealed.json"), "{}"),
			error: LibraryBundleEvidenceError,
		},
		{
			kind: "oversized descriptor",
			damage: (path: string) =>
				writeFile(join(path, "sealed.json"), " ".repeat(DEFAULT_LIBRARY_BUNDLE_LIMITS.descriptorBytes + 1)),
			error: LibraryBundleEvidenceError,
		},
		{
			kind: "changed payload",
			damage: (path: string) => writeFile(join(path, "files", "library.js"), "xx"),
			error: TreeVerificationError,
		},
	])(
		"fails closed on $kind historical bundle evidence, but does not measure out-of-scope bundles",
		async ({ damage, error }) => {
			const source = await fixture();
			const first = await source.publish(await source.create(), "first");
			source.changeLibrary("later");
			await source.publish(first, "second", 1);
			await damage(join(source.root.paths.libraries, first.version.libraryBundleId));
			const other = await fixture(source.root.path);
			await expect(source.client.publishedContentUsage({ scope: "session" })).rejects.toBeInstanceOf(error);
			await expect(other.client.publishedContentUsage({ scope: "workspace" })).rejects.toBeInstanceOf(error);
			await expect(other.client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(error);
			await expect(other.client.publishedContentUsage({ scope: "session" })).resolves.toStrictEqual(
				other.expected("session", 0, 0),
			);
		},
	);

	it.each([
		{ kind: "operations", failure: LockCancelledError },
		{ kind: "draft", failure: LockCancelledError },
		{ kind: "library", failure: LockCancelledError },
		{ kind: "appData", failure: AtomicFileError },
	] as const)(
		"drains the cancelled $kind stage before releasing its lock and store lease, outside the other fences",
		async ({ kind, failure }) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { locks, pause } = pauseUsageLock(entered.resolve, release.promise);
			const { host, client, root, create, publish } = await fixture(undefined, locks);
			const published = await publish(await create(), "first");
			assert.ok(published.binding.draft);
			await seedAppData(root, published.binding.artefactId);
			const paths = {
				operations: join(root.paths.locks, "operations.lock"),
				appData: join(root.paths.locks, `app-data-${published.binding.artefactId}.lock`),
				draft: join(root.paths.locks, `draft-${published.binding.draft.id}.lock`),
				library: join(root.paths.locks, `library-${published.version.libraryBundleId}.lock`),
			};
			const active = paths[kind];
			const others = Object.values(paths).filter((path) => path !== active);
			pause(active);
			const caller = new AbortController();
			const pending = client.publishedContentUsage({ scope: "global" }, { signal: caller.signal });
			const observed = Promise.allSettled([pending]);
			const stage = await Promise.race([entered.promise.then(() => "locked"), observed.then(() => "finished")]);
			assert.equal(stage, "locked");
			caller.abort();
			const close = host.active().close();
			try {
				await expect(
					Promise.all([
						...others.map((path) => locks.probe(path)),
						locks.probe(active),
						probeRuntimeLease(root.paths.leases, root.leaseId),
					]),
				).resolves.toStrictEqual(["free", "free", "free", "held", "held"]);
			} finally {
				release.resolve();
				await close;
			}
			await expect(pending).rejects.toBeInstanceOf(failure);
			await expect(
				Promise.all([locks.probe(active), probeRuntimeLease(root.paths.leases, root.leaseId)]),
			).resolves.toStrictEqual(["free", "free"]);
		},
	);

	it("finishes an admitted usage report during store shutdown before releasing the runtime lease", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { locks, pause } = pauseUsageLock(entered.resolve, release.promise);
		const { root, create, publish, expected, journalBytes } = await fixture(undefined, locks);
		const created = await create();
		const published = await publish(created, "first");
		const state = await seedAppData(root, published.binding.artefactId);
		const { byteLength } = await readFile(state);
		const report = expected("global", 1, 5, 2, 1, 0, await journalBytes(created, published), 0, byteLength);
		const { signal } = new AbortController();
		pause(join(root.paths.locks, "operations.lock"));
		const pending = new AuthoringService(root).publishedContentUsage({ ...report.origin, signal }, { scope: "global" });
		const outcome = Promise.allSettled([pending]);
		let closing = Promise.resolve();
		try {
			await expect(Promise.race([entered.promise.then(() => "locked"), outcome])).resolves.toBe("locked");
			closing = root.close();
			await expect(root.run(() => Promise.resolve())).rejects.toStrictEqual(new LeaseClosedError());
			await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
		} finally {
			release.resolve();
			await Promise.all([closing, outcome]);
		}
		await expect(pending).resolves.toStrictEqual(report);
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("creates neither application data nor locks on an admitted empty store", async () => {
		await withReferenceStore(async (root) => {
			const service = new AuthoringService(root);
			const context = { sessionId: "session", workspaceId: "workspace", signal: new AbortController().signal };
			await expect(readdir(root.paths.locks)).resolves.toStrictEqual([]);
			await expect(service.publishedContentUsage(context, { scope: "global" })).resolves.toStrictEqual({
				label: "Artefact content usage",
				scope: "global",
				origin: { sessionId: "session", workspaceId: "workspace" },
				draftCount: 0,
				checkedDraftPayloadBytes: 0,
				versionCount: 0,
				declaredPayloadBytes: 0,
				checkedLibraryBundleBytes: 0,
				checkedOperationJournalBytes: 0,
				unassignedOperationJournalBytes: 0,
				checkedAppDataStateBytes: 0,
			});
			await expect(readdir(root.paths.locks)).resolves.toStrictEqual([]);
			await expect(readdir(root.paths.appData)).resolves.toStrictEqual([]);
		});
	});

	it.each([
		{
			kind: "referenced library",
			name: (id: string) => `library-${id}.lock`,
			error: StorageIoError,
		},
		{ kind: "operations", name: () => "operations.lock", error: UnsafeStoreEntryError },
	])("does not repair a missing $kind lock in a published store", async ({ name, error }) => {
		const { host, root, create, publish } = await fixture();
		const publication = await publish(await create(), "first");
		await host.active().close();
		const opened = await StoreRoot.open(root.path);
		try {
			const lock = name(publication.version.libraryBundleId);
			await rm(join(opened.paths.locks, lock));
			const service = new AuthoringService(opened);
			const context = { sessionId: "session", workspaceId: "workspace", signal: new AbortController().signal };
			await expect(service.publishedContentUsage(context, { scope: "global" })).rejects.toBeInstanceOf(error);
			await expect(readdir(opened.paths.locks)).resolves.not.toContain(lock);
		} finally {
			await opened.close();
		}
	});

	it.each([
		{ kind: "corrupt", state: "{}" },
		{ kind: "oversized", state: " ".repeat(APP_DATA_LIMITS.stateBytes + 1) },
	])("fails on $kind application data even outside the requested origin", async ({ state }) => {
		const { root, create, publish } = await fixture();
		const published = await publish(await create(), "first");
		const path = await seedAppData(root, published.binding.artefactId);
		await writeFile(path, state);
		const other = await fixture(root.path, undefined, "other-workspace");
		await expect(other.client.publishedContentUsage({ scope: "workspace" })).rejects.toBeInstanceOf(StorageRecordError);
		await expect(readFile(path, "utf8")).resolves.toBe(state);
	});

	it("does not attribute draft-only application data, even globally", async () => {
		const { root, client, create } = await fixture();
		const draft = await create();
		const path = await seedAppData(root, draft.binding.artefactId);
		const state = await readFile(path);
		await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
		await expect(readFile(path)).resolves.toStrictEqual(state);
	});

	it("does not repair a missing application-data fence or retire its scratch file", async () => {
		const { root, client, create, publish } = await fixture();
		const {
			binding: { artefactId },
		} = await publish(await create(), "first");
		const path = await seedAppData(root, artefactId);
		const state = await readFile(path);
		const stage = join(root.paths.appData, `.${artefactId}.json.stage`);
		const lock = `app-data-${artefactId}.lock`;
		await writeFile(stage, "scratch", { mode: 0o600 });
		await rm(join(root.paths.locks, lock));
		await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(UnsafeStoreEntryError);
		await expect(readdir(root.paths.locks)).resolves.not.toContain(lock);
		await expect(readFile(path)).resolves.toStrictEqual(state);
		await expect(readFile(stage, "utf8")).resolves.toBe("scratch");
	});

	it.each([
		{ kind: "fence", failure: StorageIoError, select: (fence: string, _state: string) => fence },
		{ kind: "state", failure: StorageRecordError, select: (_fence: string, state: string) => state },
	])(
		"fails if the discovered application data $kind disappears before the fenced read",
		async ({ failure, select }) => {
			const { locks, removals } = removeOnUsageAcquire();
			const { root, client, create, publish } = await fixture(undefined, locks);
			const {
				binding: { artefactId },
			} = await publish(await create(), "first");
			const state = await seedAppData(root, artefactId);
			const fence = join(root.paths.locks, `app-data-${artefactId}.lock`);
			const path = select(fence, state);
			removals.set(fence, path);
			await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(failure);
			await expect(readFile(path)).rejects.toHaveProperty("code", "ENOENT");
		},
	);

	it.each([
		{
			limit: 128,
			candidatesAtLimit: 128,
			kind: "canonical states",
			name: (index: number) => `artefact_00000000-0000-4000-8000-${String(index).padStart(12, "0")}.json`,
		},
		{
			limit: 4096,
			candidatesAtLimit: 0,
			kind: "entries including ignored scratch names",
			name: (index: number) => `.${index}.stage`,
		},
	])("bounds application-data discovery across the store by $kind", async ({ limit, candidatesAtLimit, name }) => {
		await withReferenceStore(async (root) => {
			const service = new AuthoringService(root);
			const context = { sessionId: "session", workspaceId: "workspace", signal: new AbortController().signal };
			await pMap(
				Array.from({ length: limit }, (_, index) => name(index)),
				(entry) => writeFile(join(root.paths.appData, entry), "", { mode: 0o600 }),
				{ concurrency: 8 },
			);
			await expect(root.run((scope) => new AppDataStore(root).usageCandidates(scope))).resolves.toHaveLength(
				candidatesAtLimit,
			);
			await writeFile(join(root.paths.appData, name(limit)), "", { mode: 0o600 });
			await expect(service.publishedContentUsage(context, { scope: "session" })).rejects.toBeInstanceOf(
				ManagedEntryLimitError,
			);
			await expect(readdir(root.paths.locks)).resolves.toStrictEqual([]);
		});
	});

	it("does not count a canonical journal without its operations fence even when nothing is published", async () => {
		const { host, root, create } = await fixture();
		await create();
		await host.active().close();
		const opened = await StoreRoot.open(root.path);
		try {
			const name = "operations.lock";
			await rm(join(opened.paths.locks, name));
			const service = new AuthoringService(opened);
			const context = { sessionId: "session", workspaceId: "workspace", signal: new AbortController().signal };
			await expect(service.publishedContentUsage(context, { scope: "global" })).rejects.toBeInstanceOf(
				UnsafeStoreEntryError,
			);
			await expect(readdir(opened.paths.locks)).resolves.not.toContain(name);
		} finally {
			await opened.close();
		}
	});

	it("owns closed scope and cancellation inputs, and rejects revoked native clients", async () => {
		const { host, client, expected } = await fixture();
		const input = { scope: "session" };
		const pending = client.publishedContentUsage(input);
		input.scope = "invalid";
		await expect(pending).resolves.toStrictEqual(expected("session", 0, 0));
		for (const invalid of [
			undefined,
			{},
			{ scope: "active" },
			{ scope: "global", query: "" },
			{ scope: "global", cursor: "" },
		]) {
			expect(() => client.publishedContentUsage(invalid)).toThrow(InputValidationError);
		}
		for (const invalid of [{ signal: undefined }, { signal: {} }, { extra: true }, []]) {
			expect(() => client.publishedContentUsage({ scope: "global" }, invalid)).toThrow(InputValidationError);
		}
		await host.active().rebuild(true);
		expect(() => client.publishedContentUsage({ scope: "global" })).toThrow(AuthoringAdmissionError);
	});

	it("rejects an operation record beyond its read budget rather than substituting zero", async () => {
		const { root, create } = await fixture();
		await create();
		const service = new AuthoringService(root, { operationLimits: { entries: 4096, recordBytes: 1 } });
		await expect(
			service.publishedContentUsage(
				{ signal: new AbortController().signal, sessionId: "session", workspaceId: "workspace" },
				{ scope: "global" },
			),
		).rejects.toBeInstanceOf(AtomicFileError);
	});

	it("charges unknown operation entries to the existing bounded scan instead of reporting a prefix", async () => {
		const { root, create } = await fixture();
		await create();
		const service = new AuthoringService(root, { operationLimits: { entries: 2, recordBytes: 1_048_576 } });
		await writeFile(join(root.paths.operations, "unknown-one"), "");
		await writeFile(join(root.paths.operations, "unknown-two"), "");
		await expect(
			service.publishedContentUsage(
				{ signal: new AbortController().signal, sessionId: "session", workspaceId: "workspace" },
				{ scope: "global" },
			),
		).rejects.toBeInstanceOf(ManagedEntryLimitError);
	});
});
