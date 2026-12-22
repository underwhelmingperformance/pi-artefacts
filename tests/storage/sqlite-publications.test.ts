import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempDisposable, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationOrigin, VersionInfo } from "../../src/api/types.ts";
import { BindingCheckoutConflictError, ownBindingCheckout } from "../../src/domain/binding-checkout.ts";
import { BindingCreateConflictError, ownBindingCreate } from "../../src/domain/binding-create.ts";
import {
	bindCaptureCleanupProposal,
	CaptureCleanupConflictError,
	captureCleanupDigest,
	retiredDraftCopy,
} from "../../src/domain/capture-cleanup.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import {
	CopyAttachmentConflictError,
	ownCopyAttachment,
	ownDraftCopyAttachment,
} from "../../src/domain/copy-attachment.ts";
import type { CopyAttachmentRecord } from "../../src/domain/copy-attachment.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS, OwnedFiles } from "../../src/domain/owned-files.ts";
import {
	ownDraftPublication,
	ownPublication,
	publicationFailureOutcome,
	publicationRecordId,
	PublicationConflictError,
} from "../../src/domain/publication.ts";
import type { StoredPublicationRecord } from "../../src/domain/publication.ts";
import {
	ownReferenceAttachment,
	PUBLISHED_INHERITANCE_CONSUMER,
	ReferenceAttachmentConflictError,
} from "../../src/domain/reference-attachment.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { decodeStorageIdentity, operationKeyDigest } from "../../src/domain/storage-model.ts";
import { PublicationFailurePersistenceError, StorageIoError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider, LockScope } from "../../src/storage/kernel-lock.ts";
import { ManagedDirectory } from "../../src/storage/managed-descendants.ts";
import { PublicationConnection } from "../../src/storage/publication-connection.ts";
import type { CommittedPredecessor } from "../../src/storage/publication-namespace.ts";
import { PublicationCursorError } from "../../src/storage/publication-pages.ts";
import { ReferenceProtectionError } from "../../src/storage/reference-protection.ts";
import { SqlitePublications } from "../../src/storage/sqlite-publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionCursorError } from "../../src/storage/version-pages.ts";
import { allocation, binding, identity as fixture } from "../domain/storage-model-fixtures.ts";
import { createTestProcess } from "../harness/process.ts";
import { createInput, createProposal } from "./binding-create-fixtures.ts";
import { draftId, draftOwner } from "./draft-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";

const identity = decodeStorageIdentity(fixture);

const operationScope = { sessionId: "session", consumerId: "consumer" };

function expectedOperation(record: StoredPublicationRecord) {
	return {
		kind: "publish",
		operationId: record.operation.operationId,
		origin: record.origin,
		requestDigest: record.requestDigest,
		recordId: publicationRecordId(record.operation),
	} as const;
}

function expectedPending(record: StoredPublicationRecord) {
	return { ...expectedOperation(record), status: "pending", phase: "capturing" };
}

function proposal(current: BindingSnapshot = binding, base = current.selectedVersion?.version, appData?: boolean) {
	const input = publicationInput();
	const owned = ownPublication(
		{
			...input,
			origin: { ...input.origin, bindingId: current.id, bindingGeneration: current.generation },
			request: {
				...input.request,
				bindingId: current.id,
				expectedBindingGeneration: current.generation,
				...(appData === undefined ? {} : { appData }),
				...(base === undefined ? {} : { base_version: base }),
			},
		},
		identity.storageId,
		DEFAULT_FILE_INPUT_LIMITS,
	);
	const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(owned.files));
	const successor = parseIdentifier("generation", `generation_${crypto.randomUUID()}`);
	if (!successor.ok) {
		throw new Error("Invalid fixture generation");
	}
	return {
		state: "reserved",
		binding: current,
		operation: owned.operation,
		origin: owned.origin,
		requestDigest: owned.requestDigest,
		...(appData === undefined ? {} : { requestedAppData: appData }),
		...(base === undefined ? { initialArtefact: input.initialArtefact } : { base_version: base }),
		generation: successor.value,
		version: {
			title: "Title",
			versionDescription: owned.request.versionDescription,
			createdAt: "2026-07-01T00:00:00.000Z",
			libraryBundleId: owned.bundleDigest,
			sha256: inventory.digest,
			files: inventory.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256, mediaType: "text/html" })),
		},
	} as const;
}

function referenceProposal(consumerId = "consumer") {
	const { ref } = allocation;
	const request = { mode: "reference", feedback: "pi", ref };
	const original = createInput();
	const input = ownReferenceAttachment(
		{ ...original, origin: { ...original.origin, consumerId }, request },
		identity.storageId,
	);
	const { result } = createProposal({
		id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
		artefactId: ref.artefactId,
	});
	return {
		...input,
		schemaVersion: 1,
		kind: "attach",
		state: "reserved",
		result: {
			binding: { ...result.binding, selectedVersion: ref, draft: { ...result.binding.draft, sourceVersion: ref } },
		},
	} as const;
}

function inheritedDraft(text = "unsaved") {
	const files = new OwnedFiles([
		{ path: "index.html", content: { kind: "utf8", text } },
		{ path: "texture.bin", content: { kind: "bytes", data: new Uint8Array([0, 255, 128]) } },
	]);
	const initialDraftDigest = parseCaptureInventory(files.inventory).digest;
	const record = { ...referenceProposal(PUBLISHED_INHERITANCE_CONSUMER), initialDraftDigest };
	return { record, files: files.readFiles() };
}

function copyProposal(source: "draft" | "published") {
	const { result } = createProposal({
		id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
		artefactId: draftIdentifier("artefact", `artefact_${crypto.randomUUID()}`),
	});
	const { format, title, description } = result.initialArtefact;
	const draft = { kind: "draft", id: draftId, birthOwner: draftOwner, format, title, description };
	const request = { mode: "copy", feedback: "pi" };
	const input =
		source === "draft"
			? ownDraftCopyAttachment({ ...createInput(), request: { ...request, source: draft } }, identity.storageId)
			: ownCopyAttachment({ ...createInput(), request: { ...request, ref: allocation.ref } }, identity.storageId);
	return { ...input, schemaVersion: 1, kind: "attach", state: "reserved", result } as const;
}

function draftCreation() {
	const next = createProposal();
	const { reservation } = draftProposal("/draft/files");
	return { ...next, result: { ...next.result, binding: reservation.binding } };
}

function checkoutProposal(expectedBinding: BindingSnapshot, anchorEntryId = "anchor") {
	const { operationId, origin } = publicationInput();
	const ref = expectedBinding.selectedVersion;
	assert.ok(ref);
	const input = ownBindingCheckout(
		{
			operationId,
			origin: {
				...origin,
				anchorEntryId,
				bindingId: expectedBinding.id,
				bindingGeneration: expectedBinding.generation,
			},
			workspaceId: "workspace",
			request: { bindingId: expectedBinding.id, expectedBindingGeneration: expectedBinding.generation, ref },
		},
		identity.storageId,
	);
	return {
		...input,
		schemaVersion: 1,
		kind: "checkout",
		state: "reserved",
		expectedBinding,
		result: {
			binding: {
				...expectedBinding,
				selectedVersion: ref,
				generation: draftIdentifier("generation", `generation_${crypto.randomUUID()}`),
				draft: {
					id: draftIdentifier("draft", `draft_${crypto.randomUUID()}`),
					directory: "/draft/files",
					entryFile: "index.html",
					sourceVersion: ref,
				},
			},
		},
	} as const;
}

function draftProposal(directory: string, initialSession = "session") {
	const original = publicationInput();
	const input = { ...original, initialArtefact: { ...original.initialArtefact, sessionId: initialSession } };
	const request = ownDraftPublication(
		{
			...input,
			request: { ...input.request, source: { kind: "draft", draftId } },
		},
		identity.storageId,
		DEFAULT_FILE_INPUT_LIMITS,
	);
	const { version, generation } = proposal();
	const { sha256, files, ...metadata } = version;
	return {
		inventory: { sha256, files },
		reservation: {
			state: "draft-reserved",
			operation: request.operation,
			origin: request.origin,
			requestDigest: request.requestDigest,
			initialArtefact: input.initialArtefact,
			draftSource: { request: request.request, birthOwner: draftOwner },
			version: metadata,
			generation,
			binding: { ...binding, draft: { id: draftId, directory, entryFile: "index.html" } },
		},
	} as const;
}

function publish(store: SqlitePublications, input: ReadonlyDeep<ReturnType<typeof proposal>>) {
	const reservation = store.reserve(input);
	const capture = store.capture(reservation, { sha256: input.version.sha256, files: input.version.files });
	const gate = new PublicationProtocol();
	gate.binding = input.binding;
	return store.commit(capture, gate);
}

function transactionFailure(database: Pick<DatabaseSync, "prepare" | "exec" | "isTransaction">) {
	let refuse = false;
	const store = new SqlitePublications(
		{
			get isTransaction() {
				return database.isTransaction;
			},
			prepare: (sql) => database.prepare(sql),
			exec: (sql) => {
				if (refuse && (sql === "COMMIT" || sql === "ROLLBACK")) {
					throw new Error(sql);
				}
				database.exec(sql);
			},
		},
		identity,
	);
	return {
		store,
		interrupt: () => {
			refuse = true;
		},
	};
}

describe("publication history in SQLite", () => {
	it("pages beyond twenty versions, reopens and returns the first receipt on retry", async () => {
		await using directory = await mkdtempDisposable(join(tmpdir(), "artefacts-history-"));
		const path = join(directory.path, "store.sqlite");
		const input = proposal();
		const receipts = [];
		{
			using database = new DatabaseSync(path);
			const store = new SqlitePublications(database, identity);
			let result = publish(store, input);
			receipts.push(result);
			for (let version = 2; version <= 21; version += 1) {
				result = publish(store, proposal(result.result.successorBinding));
				receipts.push(result);
			}
		}
		using database = new DatabaseSync(path);
		const store = new SqlitePublications(database, identity);
		const query = { artefactId: binding.artefactId, limit: 11 };
		const page = store.versions(query);
		assert.ok(page.nextCursor !== undefined);
		const versions = receipts.map(({ result }) => result.version);
		expect(page.items).toStrictEqual(versions.slice(0, 11));
		expect(store.versions({ ...query, cursor: page.nextCursor })).toStrictEqual({ items: versions.slice(11) });
		expect([
			store.reserve(input),
			store.head(binding.artefactId),
			store.version({ artefactId: binding.artefactId, version: 1 }),
		]).toStrictEqual([receipts[0], versions.at(-1), versions[0]]);
	});

	it("pages backwards and forwards across gaps in newest-first history", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const first = publish(store, proposal());
		const second = publish(store, proposal(first.result.successorBinding));
		store.fail(store.reserve(proposal(second.result.successorBinding)), "source_changed");
		const third = publish(store, proposal(second.result.successorBinding));
		store.reserve(proposal(third.result.successorBinding));
		const fourth = publish(store, proposal(third.result.successorBinding));
		const fifth = publish(store, proposal(fourth.result.successorBinding));

		const query = { artefactId: binding.artefactId, limit: 2 };
		const latest = store.versions(query, "newest");
		assert.ok(latest.nextCursor !== undefined);
		const middle = store.versions({ ...query, cursor: latest.nextCursor }, "newest");
		assert.ok(middle.nextCursor !== undefined);
		assert.ok(middle.previousCursor !== undefined);
		const oldest = store.versions({ ...query, cursor: middle.nextCursor }, "newest");
		assert.ok(oldest.previousCursor !== undefined);
		expect([latest, middle, oldest]).toStrictEqual([
			{ items: [fifth.result.version, fourth.result.version], nextCursor: latest.nextCursor },
			{
				items: [third.result.version, second.result.version],
				previousCursor: middle.previousCursor,
				nextCursor: middle.nextCursor,
			},
			{ items: [first.result.version], previousCursor: oldest.previousCursor },
		]);
		expect([
			store.versions({ ...query, cursor: oldest.previousCursor }, "newest"),
			store.versions({ ...query, cursor: middle.previousCursor }, "newest"),
		]).toStrictEqual([middle, latest]);
		const { nextCursor } = latest;
		const { previousCursor } = oldest;
		expect(() => store.versions({ ...query, cursor: nextCursor })).toThrow(VersionCursorError);
		publish(store, proposal(fifth.result.successorBinding));
		expect(() => store.versions({ ...query, cursor: previousCursor }, "newest")).toThrow(VersionCursorError);
	});

	it("keeps reservations invisible and never reuses a failed number", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const input = proposal();
		const first = store.reserve(input);

		expect([
			store.version(first.result.version.ref),
			store.head(binding.artefactId),
			store.versions({ artefactId: binding.artefactId }),
		]).toStrictEqual([undefined, undefined, { items: [] }]);
		const failed = store.fail(first, "source_changed");
		expect(store.reserve(input)).toStrictEqual(failed);
		expect(() => store.capture(first, { sha256: input.version.sha256, files: input.version.files })).toThrow(
			new PublicationConflictError("operation"),
		);
		const second = publish(store, proposal());
		expect(second.result.version.ref).toStrictEqual({ artefactId: binding.artefactId, version: 2 });
	});

	it("reads the publication, creation metadata and neighbours across gaps in committed history", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const initialArtefact = { ...publicationInput().initialArtefact, description: "Failed description" };
		const failed = store.fail(store.reserve({ ...proposal(), initialArtefact }), "source_changed");
		const first = publish(store, proposal());
		const pending = store.reserve(proposal(first.result.successorBinding));
		const selected = publish(store, proposal(first.result.successorBinding));
		const latest = publish(store, proposal(selected.result.successorBinding));
		const head = latest.result.version.ref;
		const {
			operation,
			requestDigest,
			result: { version },
		} = selected;
		expect([
			store.publishedReference(failed.result.version.ref),
			store.publishedReference(pending.result.version.ref),
			store.publishedReference(version.ref),
			store.earlierReferences(head.artefactId, head.version, 2),
			store.earlierReferences(head.artefactId, pending.result.version.ref.version, 2),
			store.earlierReferences(head.artefactId, 0, 2),
		]).toStrictEqual([
			undefined,
			undefined,
			{
				version,
				publication: { operation, requestDigest, ref: version.ref },
				initialArtefact: first.initialArtefact,
				head,
				previousRef: first.result.version.ref,
			},
			[head, version.ref],
			[first.result.version.ref],
			[],
		]);
	});

	it("tracks each recovery status across capture and failure", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const input = proposal();
		const first = store.reserve(input);
		const second = store.reserve(proposal());
		const pending = () => store.recoveryReceipts(operationScope, "pending", 1);
		const failures = () => store.recoveryReceipts(operationScope, "failed", 1);
		const before = pending();
		const empty = failures();
		const captured = store.capture(first, input.version);
		const changed = pending();
		expect(changed.generation).not.toBe(before.generation);
		expect(failures()).toStrictEqual(empty);
		const failed = store.fail(captured, "source_changed");
		const current = pending();
		const failure = failures();
		expect(current.generation).not.toBe(changed.generation);
		expect(failure.generation).not.toBe(empty.generation);
		expect([current, failure]).toStrictEqual([
			{ generation: current.generation, items: [second] },
			{ generation: failure.generation, items: [failed] },
		]);
	});

	it.each([
		["pending", "failed"],
		["failed", "pending"],
		["committed", "pending"],
	] as const)("invalidates only the %s listing when deleting a receipt", (status, other) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		store.reserve(proposal());
		store.fail(store.reserve(proposal()), "source_changed");
		publish(store, proposal());
		const all = store.recoveryReceipts(operationScope, undefined, 1);
		const before = store.recoveryReceipts(operationScope, status, 1);
		const unchanged = store.recoveryReceipts(operationScope, other, 1);

		database.prepare("DELETE FROM operation WHERE status = ?").run(status);
		const after = store.recoveryReceipts(operationScope, status, 1);
		expect(after.generation).not.toBe(before.generation);
		expect(store.recoveryReceipts(operationScope, undefined, 1).generation).not.toBe(all.generation);
		expect([after, store.recoveryReceipts(operationScope, other, 1)]).toStrictEqual([
			{ generation: after.generation, items: [] },
			unchanged,
		]);
	});

	it("matches branch entries only to committed anchors in the requested scope", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const input = proposal();
		const entries = ["unrelated", "anchor", "anchor"];
		store.reserve(input);
		expect(store.recoveryAnchors(operationScope, entries)).toStrictEqual([]);
		const first = publish(store, input);
		publish(store, proposal(first.result.successorBinding));
		expect([
			store.recoveryAnchors(operationScope, entries),
			store.recoveryAnchors(operationScope, ["unrelated"]),
			store.recoveryAnchors({ ...operationScope, consumerId: "other" }, entries),
			store.recoveryAnchors({ ...operationScope, sessionId: "other" }, entries),
		]).toStrictEqual([["anchor"], [], [], []]);
	});

	it("tracks committed and unfiltered history across reservation and commit", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const committed = () => store.recoveryReceipts(operationScope, "committed", 2);
		const all = () => store.recoveryReceipts(operationScope, undefined, 2);
		const first = publish(store, proposal());
		const before = committed();
		const original = all();
		const input = proposal(first.result.successorBinding);
		const pending = store.reserve(input);
		const reserved = all();
		expect(committed()).toStrictEqual(before);
		expect(reserved.generation).not.toBe(original.generation);
		const second = publish(store, input);
		const after = committed();
		const current = all();
		expect(after.generation).not.toBe(before.generation);
		expect(current.generation).not.toBe(reserved.generation);
		const ordered = (record: StoredPublicationRecord) =>
			[first, record].toSorted((left, right) =>
				operationKeyDigest(left.operation).localeCompare(operationKeyDigest(right.operation)),
			);
		expect([reserved, after, current]).toStrictEqual([
			{ generation: reserved.generation, items: ordered(pending) },
			{ generation: after.generation, items: ordered(second) },
			{ generation: current.generation, items: ordered(second) },
		]);
	});

	it("pages failed receipts independently of pending work", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const failed = store.fail(store.reserve(proposal()), "source_changed");
		const other = store.fail(store.reserve(proposal()), "source_changed");
		const expected = [failed, other].toSorted((left, right) =>
			operationKeyDigest(left.operation).localeCompare(operationKeyDigest(right.operation)),
		);
		const page = store.recoveryReceipts(operationScope, "failed", 1);
		assert.ok(page.nextCursor !== undefined);
		store.reserve(proposal());
		expect([page, store.recoveryReceipts(operationScope, "failed", 1, page.nextCursor)]).toStrictEqual([
			{ generation: page.generation, items: expected.slice(0, 1), nextCursor: page.nextCursor },
			{ generation: page.generation, items: expected.slice(1) },
		]);
	});

	it("validates only the receipts in the requested range and the evidence for a selected reference", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const first = publish(store, proposal());
		const middle = publish(store, proposal(first.result.successorBinding));
		const last = publish(store, proposal(middle.result.successorBinding));
		const { ref } = last.result.version;
		database.prepare("UPDATE operation SET receipt = receipt || ' ' WHERE version = 1").run();
		expect(store.earlierReferences(ref.artefactId, ref.version, 2)).toStrictEqual([ref, middle.result.version.ref]);
		expect(() => store.earlierReferences(ref.artefactId, ref.version, 3)).toThrow(StorageRecordError);
		expect(() => store.publishedReference(ref)).toThrow(StorageRecordError);
	});

	it.each([
		"DELETE FROM operation WHERE version = 2",
		"UPDATE operation SET receipt = receipt || ' ' WHERE version = 2",
	])("rejects references and pages with a damaged base after %s", (damage) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const first = publish(store, proposal());
		const middle = publish(store, proposal(first.result.successorBinding));
		const last = publish(store, proposal(middle.result.successorBinding));
		database.prepare(damage).run();
		expect(() => store.publishedReference(last.result.version.ref)).toThrow(StorageRecordError);
		expect(() => store.versions({ artefactId: last.binding.artefactId })).toThrow(StorageRecordError);
		expect(() => store.operations(operationScope, {})).toThrow(StorageRecordError);
		expect(() => store.catalogue(1)).toThrow(StorageRecordError);
	});

	it.each([
		[-1, 10],
		[1.5, 10],
		[Number.MAX_SAFE_INTEGER + 1, 10],
		[1, -1],
		[1, 0],
		[1, 101],
	] as const)("rejects invalid history bounds through %s with a limit of %s", (through, limit) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		expect(() => store.earlierReferences(binding.artefactId, through, limit)).toThrow(InputValidationError);
	});

	it("checks authority at commit, rolls back a rejection and rejects stale writers", async () => {
		await using directory = await mkdtempDisposable(join(tmpdir(), "artefacts-writers-"));
		const path = join(directory.path, "store.sqlite");
		using first = new DatabaseSync(path);
		using second = new DatabaseSync(path);
		const left = new SqlitePublications(first, identity);
		const right = new SqlitePublications(second, identity);
		const input = proposal();
		const pending = left.reserve(input);
		const inventory = { sha256: input.version.sha256, files: input.version.files };
		expect(() => left.capture(pending, { ...inventory, sha256: "0".repeat(64) })).toThrow(StorageRecordError);
		const capture = right.capture(pending, inventory);
		const gate = new PublicationProtocol();
		gate.active = false;
		expect(() => left.commit(capture, gate)).toThrow(new PublicationConflictError("generation"));
		gate.active = true;
		expect(right.read(input.operation)).toStrictEqual(capture);
		const winner = publish(right, proposal());
		expect(() => left.commit(capture, gate)).toThrow(new PublicationConflictError("head"));
		using reopened = new DatabaseSync(path);
		const recovery = new SqlitePublications(reopened, identity);
		expect({
			head: recovery.head(binding.artefactId),
			replay: recovery.reserve(input),
			pending: recovery.operations(operationScope, { status: "pending" }),
		}).toStrictEqual({
			head: winner.result.version,
			replay: { ...capture, state: "failed", failure: publicationFailureOutcome(input.operation, "conflict") },
			pending: { items: [] },
		});
	});

	it("matches operation identity, request and store before reusing a reservation", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const input = proposal();
		const first = store.reserve(input);
		expect(store.reserve(input)).toStrictEqual(first);
		expect(() => store.reserve({ ...input, requestDigest: "f".repeat(64) })).toThrow(
			new PublicationConflictError("operation"),
		);
		expect(() => new SqlitePublications(database, { ...identity, storageId: crypto.randomUUID() })).toThrow(
			StorageRecordError,
		);
	});

	it("only accepts registry outcomes for the original committed publication", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const input = proposal();
		const capture = store.capture(store.reserve(input), input.version);
		const recordId = publicationRecordId(input.operation);
		const recorded = { status: "recorded", recordId, persistence: "session-managed" } as const;
		expect(() => store.recordRegistry({ ...capture, state: "committed" }, recorded)).toThrow(
			new PublicationConflictError("operation"),
		);
		const committed = store.commit(capture, new PublicationProtocol());
		const changed = {
			...committed.result,
			version: { ...committed.result.version, sha256: "0".repeat(64) },
		};
		expect(() => store.recordRegistry({ ...committed, result: changed }, recorded)).toThrow(
			new PublicationConflictError("operation"),
		);
		const next = publish(store, proposal(committed.result.successorBinding));
		expect(() => store.recordRegistry(next, recorded)).toThrow(InputValidationError);
		expect([store.read(input.operation), store.read(next.operation)]).toStrictEqual([committed, next]);
	});

	it.each([
		["initial", (successor: BindingSnapshot) => ({ ...proposal(successor), generation: binding.generation })],
		["successor", (successor: BindingSnapshot) => ({ ...proposal(binding, 1), generation: successor.generation })],
	] as const)("never reissues the %s generation of a binding", (_, replay) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const prior = publish(store, proposal());
		const successor = prior.result.successorBinding;
		const repeated = replay(successor);
		expect(() => store.reserve(repeated)).toThrow(new PublicationConflictError("generation"));
		expect(store.read(repeated.operation)).toBeUndefined();
		expect(publish(store, proposal(successor)).result.version.ref).toStrictEqual({
			artefactId: binding.artefactId,
			version: 2,
		});
	});

	it("rejects a consumed generation on its original branch even with an up-to-date head", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const prior = publish(store, proposal());
		const input = proposal(binding, prior.result.version.ref.version);
		const pending = store.reserve(input);
		const capture = store.capture(pending, { files: input.version.files, sha256: input.version.sha256 });
		const gate = new PublicationProtocol();
		expect(() => store.commit(capture, gate)).toThrow(new PublicationConflictError("generation"));
		expect(store.read(input.operation)).toStrictEqual(capture);
	});

	it.each([
		["with", "without"],
		["without", "with"],
	] as const)("records a missing base as a replayable conflict %s initial metadata", (first, retry) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const prior = publish(store, proposal());
		const input = proposal();
		assert.ok("initialArtefact" in input);
		const { initialArtefact: _initial, ...request } = input;
		const proposals = { with: input, without: request };
		const failed = store.reserve(proposals[first]);
		expect(store.reserve(proposals[retry])).toStrictEqual({
			...failed,
			state: "failed",
			failure: publicationFailureOutcome(input.operation, "conflict"),
		});
		expect(store.read(input.operation)).toStrictEqual(failed);
		expect(() => store.reserve({ ...proposal(prior.result.successorBinding), operation: input.operation })).toThrow(
			new PublicationConflictError("operation"),
		);
		expect(store.head(binding.artefactId)).toStrictEqual(prior.result.version);
	});

	it.each([true, false, undefined])(
		"rejects an unpublished base with appData %s even if it later commits",
		(appData) => {
			using database = new DatabaseSync(":memory:");
			const store = new SqlitePublications(database, identity);
			const first = proposal(binding, undefined, appData);
			const capture = store.capture(store.reserve(first), first.version);
			const second = proposal(binding, capture.result.version.ref.version);
			const rejected = store.reserve(second);
			const committed = store.commit(capture, new PublicationProtocol());
			expect(store.reserve(second)).toStrictEqual({
				...rejected,
				state: "failed",
				failure: publicationFailureOutcome(second.operation, "conflict"),
			});
			expect(() => store.capture(rejected, second.version)).toThrow(new PublicationConflictError("operation"));
			expect(store.head(binding.artefactId)).toStrictEqual(committed.result.version);
		},
	);

	it("requires initial metadata before reserving a first publication", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const complete = proposal();
		assert.ok("initialArtefact" in complete);
		const { initialArtefact, ...request } = complete;
		expect(() => store.reserve(request)).toThrow(StorageRecordError);
		expect(store.read(request.operation)).toBeUndefined();
		expect(store.reserve({ ...request, initialArtefact }).result.version.ref.version).toBe(1);
	});

	it.each([
		["session", "other", "workspace"],
		["workspace", "session", "other"],
	])("checks the initial draft %s before reservation", (_, session, workspaceId) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const { reservation } = draftProposal("/temporary/draft", session);
		const draftSource = { ...reservation.draftSource, birthOwner: { ...draftOwner, workspaceId } };
		expect(() => store.reserve({ ...reservation, draftSource })).toThrow(StorageRecordError);
		expect(store.read(reservation.operation)).toBeUndefined();
	});

	it("restores a captured draft after reopening without rereading the editable directory", async () => {
		await using directory = await mkdtempDisposable(join(tmpdir(), "artefacts-draft-"));
		const path = join(directory.path, "store.sqlite");
		const { reservation, inventory } = draftProposal(directory.path);
		const gate = new PublicationProtocol();
		gate.binding = reservation.binding;
		const capture = (() => {
			using database = new DatabaseSync(path);
			const store = new SqlitePublications(database, identity);
			const reserved = store.reserve(reservation);
			const captured = store.capture(reserved, inventory);
			expect(() => store.fail(reserved, "source_changed")).toThrow(new PublicationConflictError("operation"));
			return captured;
		})();
		using database = new DatabaseSync(path);
		const store = new SqlitePublications(database, identity);
		expect(store.read(reservation.operation)).toStrictEqual(capture);
		const receipt = store.commit(capture, gate);
		gate.active = false;
		expect(store.commit(capture, gate)).toStrictEqual(receipt);
		expect(store.head(binding.artefactId)).toStrictEqual(capture.result.version);
	});

	it("derives application data access from the request and committed head", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const original = proposal();
		const altered = { ...original, version: { ...original.version, appData: true } };
		expect(() => store.reserve(altered)).toThrow(StorageRecordError);
		const first = publish(store, proposal(binding, undefined, true));
		const next = publish(store, proposal(first.result.successorBinding));
		const disabled = publish(store, proposal(next.result.successorBinding, next.result.version.ref.version, false));
		expect([first, next, disabled].map(({ result }) => result.version.appData)).toStrictEqual([true, true, false]);
	});

	it("rejects an invalid draft source on a file proposal with a storage error", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const altered = { ...proposal(), draftSource: {} };
		expect(() => store.reserve(altered)).toThrow(StorageRecordError);
	});

	it("reserves and captures the same canonical inventory regardless of file order", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const input = publicationInput();
		const files = [...input.request.source.files, { path: "a.css", content: { kind: "utf8", text: "p {}" } }];
		const source = { kind: "files", files };
		const owned = ownPublication(
			{ ...input, request: { ...input.request, source } },
			identity.storageId,
			DEFAULT_FILE_INPUT_LIMITS,
		);
		const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(owned.files));
		const original = proposal();
		const [style, entry] = inventory.files;
		assert.ok(style);
		assert.ok(entry);
		const ordered = [
			{ ...style, mediaType: "text/css" },
			{ ...entry, mediaType: "text/html" },
		];
		const version = { ...original.version, files: ordered, sha256: inventory.digest };
		const request = {
			...original,
			operation: owned.operation,
			requestDigest: owned.requestDigest,
			version: { ...version, files: ordered.toReversed() },
		};
		const reservation = store.reserve(request);
		const capture = store.capture(reservation, version);
		expect(store.capture(capture, request.version)).toStrictEqual(capture);
		expect(capture.result.version).toStrictEqual({ ...version, ref: { artefactId: binding.artefactId, version: 1 } });
	});

	it("checks the inventory digest before reserving a number", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const input = proposal();
		const damaged = { ...input, version: { ...input.version, sha256: "0".repeat(64) } };
		expect(() => store.reserve(damaged)).toThrow(StorageRecordError);
		expect(store.read(input.operation)).toBeUndefined();
		expect(publish(store, input).result.version).toStrictEqual({
			...input.version,
			ref: { artefactId: binding.artefactId, version: 1 },
		});
	});

	it("refuses an initial file publication attributed to another session", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const input = proposal();
		assert.ok("initialArtefact" in input);
		const initialArtefact = { ...input.initialArtefact, sessionId: "other" };
		expect(() => store.reserve({ ...input, initialArtefact })).toThrow(StorageRecordError);
		expect(store.read(input.operation)).toBeUndefined();
	});

	it.each([
		["versionDescription", "Changed"],
		["sha256", "0".repeat(64)],
	])("checks %s before recovering a file publication", (field, value) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const input = proposal();
		const reserved = store.reserve(input);
		const capture = store.capture(reserved, { sha256: input.version.sha256, files: input.version.files });
		const changed = JSON.stringify({
			...capture,
			result: { ...capture.result, version: { ...capture.result.version, [field]: value } },
		});
		database
			.prepare("UPDATE operation SET receipt = ?, checksum = ?")
			.run(changed, createHash("sha256").update(changed).digest("hex"));
		expect(() => store.reserve(input)).toThrow(StorageRecordError);
	});

	it.each([
		["sha256", "0".repeat(64)],
		["appData", true],
	] as const)("refuses a damaged %s in an otherwise valid receipt", (field, value) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const input = proposal();
		const receipt = publish(store, input);
		const changed = {
			...receipt,
			result: { ...receipt.result, version: { ...receipt.result.version, [field]: value } },
		};
		database.prepare("UPDATE operation SET receipt = ?").run(JSON.stringify(changed));
		expect(() => store.head(binding.artefactId)).toThrow(StorageRecordError);
		expect(() => store.reserve(input)).toThrow(StorageRecordError);
	});

	it.each([
		["$.state", "capturing"],
		["$.result.version.ref.version", 2],
		["$.origin.bindingGeneration", "other"],
		["$.operation.consumerId", "other"],
	] as const)("prevents changes to %s from hiding a committed publication", (path, value) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const receipt = publish(store, proposal());
		const change = database.prepare("UPDATE operation SET receipt = json_set(receipt, ?, ?)");
		expect(() => change.run(path, value)).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR" }));
		expect(store.head(binding.artefactId)).toStrictEqual(receipt.result.version);
		expect(store.read(receipt.operation)).toStrictEqual(receipt);
	});

	it("keeps an unauthorised candidate out of the visible history", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const input = proposal();
		const capture = store.capture(store.reserve(input), { sha256: input.version.sha256, files: input.version.files });
		const observed: (VersionInfo | undefined)[] = [];
		const gate = new PublicationProtocol();
		gate.active = false;
		expect(() =>
			store.commit(capture, {
				eligible: (candidate) => gate.eligible(candidate),
				validate: (origin) => {
					observed.push(store.head(binding.artefactId));
					return gate.validate(origin);
				},
			}),
		).toThrow(new PublicationConflictError("generation"));
		expect(observed).toStrictEqual([undefined]);
	});

	it.each([
		["before", "capturing"],
		["after", "committed"],
	] as const)("recovers an interrupted writer killed %s the SQLite commit", async (phase, state) => {
		await using directory = await mkdtempDisposable(join(tmpdir(), "artefacts-crash-"));
		const path = join(directory.path, "store.sqlite");
		const input = proposal();
		const capture = (() => {
			using database = new DatabaseSync(path);
			const store = new SqlitePublications(database, identity);
			return store.capture(store.reserve(input), input.version);
		})();
		const child = createTestProcess(() =>
			fork(new URL("sqlite-publication-owner.ts", import.meta.url), [path, JSON.stringify(input.operation), phase], {
				execArgv: [],
				stdio: ["ignore", "ignore", "inherit", "ipc"],
			}),
		);
		await once(child, "close");
		expect(child.signalCode).toBe("SIGKILL");

		using reopened = new DatabaseSync(path);
		const store = new SqlitePublications(reopened, identity);
		const receipt = { ...capture, state: "committed" };
		const visible = { capturing: undefined, committed: receipt.result.version };
		expect(store.read(input.operation)).toStrictEqual({ ...capture, state });
		expect(store.head(binding.artefactId)).toStrictEqual(visible[state]);
		expect(store.commit(capture, new PublicationProtocol())).toStrictEqual(receipt);
		expect(store.versions({ artefactId: binding.artefactId })).toStrictEqual({ items: [receipt.result.version] });
	});

	it("retires a connection when a failed commit cannot roll back", () => {
		using database = new DatabaseSync(":memory:");
		const { store, interrupt } = transactionFailure(database);
		const input = proposal();
		const capture = store.capture(store.reserve(input), { sha256: input.version.sha256, files: input.version.files });
		interrupt();
		expect(() => store.commit(capture, new PublicationProtocol())).toThrow(AggregateError);
		expect(() => store.read(input.operation)).toThrow(AggregateError);
		expect(() => store.head(binding.artefactId)).toThrow(AggregateError);
	});

	it("lists a draft as pending until capture fails and preserves the failure", async () => {
		await using directory = await mkdtempDisposable(join(tmpdir(), "artefacts-draft-"));
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const draft = store.reserve(draftProposal(directory.path).reservation);
		expect(store.operations(operationScope, { status: "pending" })).toStrictEqual({ items: [expectedPending(draft)] });
		store.fail(draft, "source_changed");
		expect(store.operations(operationScope, { status: "pending" })).toStrictEqual({ items: [] });
		expect(store.operations(operationScope, { status: "failed" })).toStrictEqual({
			items: [
				{
					...expectedOperation(draft),
					status: "failed",
					error: publicationFailureOutcome(draft.operation, "source_changed"),
				},
			],
		});
	});

	it("lists complete committed, failed and pending outcomes within the original scope", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const original = publish(store, proposal());
		const rejected = store.reserve(proposal());
		const input = proposal(original.result.successorBinding);
		const capture = store.capture(store.reserve(input), input.version);
		const committed = { ...expectedOperation(original), status: "committed", result: original.result };
		const failed = {
			...expectedOperation(rejected),
			status: "failed",
			error: publicationFailureOutcome(rejected.operation, "conflict"),
		};
		const pending = expectedPending(capture);
		const items = [committed, failed, pending].toSorted((left, right) => left.recordId.localeCompare(right.recordId));
		expect(store.operations(operationScope, {})).toStrictEqual({ items });
		expect(store.operations(operationScope, { status: "pending" })).toStrictEqual({ items: [pending] });
		expect(store.operations(operationScope, { status: "committed" })).toStrictEqual({ items: [committed] });
		expect(store.operations(operationScope, { status: "failed" })).toStrictEqual({ items: [failed] });
		expect(store.operations({ ...operationScope, sessionId: "other" }, {})).toStrictEqual({ items: [] });
	});

	it("invalidates an old cursor only after a commit", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const first = publish(store, proposal());
		const second = publish(store, proposal(first.result.successorBinding));
		const query = { artefactId: binding.artefactId, limit: 1 };
		const { nextCursor } = store.versions(query);
		assert.ok(nextCursor !== undefined);
		const third = proposal(second.result.successorBinding);
		store.reserve(third);
		expect(store.versions({ ...query, cursor: nextCursor })).toStrictEqual({ items: [second.result.version] });
		publish(store, third);
		expect(() => store.versions({ ...query, cursor: nextCursor })).toThrow(VersionCursorError);
	});
});

describe("checkout reservations in SQLite", () => {
	it.each(["DELETE FROM operation WHERE version=1", "UPDATE operation SET receipt=receipt || ' ' WHERE version=1"])(
		"refuses to commit a checkout after its source changes with %s",
		(damage) => {
			using database = new DatabaseSync(":memory:");
			const store = new SqlitePublications(database, identity);
			const first = publish(store, proposal());
			const gate = new PublicationProtocol();
			gate.binding = first.result.successorBinding;
			const checkout = store.reserveCheckout(checkoutProposal(gate.binding));
			database.prepare(damage).run();
			expect(() => store.commitCheckout(checkout, gate)).toThrow(StorageRecordError);
			expect(database.prepare("SELECT state FROM operation WHERE kind='checkout'").get()?.["state"]).toBe("reserved");
		},
	);

	it("rejects a checkout whose feedback belongs to another session", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const first = publish(store, proposal());
		const checkout = checkoutProposal(first.result.successorBinding);
		const foreign = {
			...checkout,
			operation: { ...checkout.operation, sessionId: "other" },
			origin: { ...checkout.origin, sessionId: "other" },
		};
		expect(() => store.reserveCheckout(foreign)).toThrow(StorageRecordError);
		expect(store.read(foreign.operation)).toBeUndefined();
	});

	it("reserves only a committed version and preserves the original draft across retries", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const first = proposal();
		const pending = store.reserve(first);
		const checkout = checkoutProposal(pending.result.successorBinding);
		expect(() => store.reserveCheckout(checkout)).toThrow(StorageRecordError);
		expect(store.read(checkout.operation)).toBeUndefined();
		publish(store, first);
		const reservation = store.reserveCheckout(checkout);
		const retry = { ...checkoutProposal(checkout.expectedBinding), operation: checkout.operation };
		expect([reservation, store.reserveCheckout(retry)]).toStrictEqual([checkout, checkout]);
		expect(() => store.reserveCheckout({ ...retry, workspaceId: "other" })).toThrow(
			new BindingCheckoutConflictError("operation"),
		);
		expect(() => store.commitCheckout(retry, new PublicationProtocol())).toThrow(
			new BindingCheckoutConflictError("operation"),
		);
	});

	it("shares operation ownership and successor generations with publications", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const first = publish(store, proposal());
		const current = first.result.successorBinding;
		const checkout = checkoutProposal(current);
		expect(() => store.reserveCheckout({ ...checkout, operation: first.operation })).toThrow(
			new BindingCheckoutConflictError("operation"),
		);
		const again = { ...checkout.result.binding, generation: binding.generation };
		expect(() => store.reserveCheckout({ ...checkout, result: { binding: again } })).toThrow(
			new BindingCheckoutConflictError("binding"),
		);
		store.reserveCheckout(checkout);
		const next = proposal(current);
		expect(() => store.reserve({ ...next, operation: checkout.operation })).toThrow(
			new PublicationConflictError("operation"),
		);
		expect(() => store.reserve({ ...next, generation: checkout.result.binding.generation })).toThrow(
			new PublicationConflictError("generation"),
		);
		expect(store.read(checkout.operation)).toStrictEqual(checkout);
	});
});

class Branch extends PublicationProtocol {
	revision = 1;
	readonly controller = new AbortController();
	readonly signal = this.controller.signal;
}

async function competitors(resources: AsyncDisposableStack, anchor = "anchor") {
	const prefix = join(tmpdir(), "artefacts-worker-");
	const scratch = resources.use(await mkdtempDisposable(prefix));
	const directory = await ManagedDirectory.admit(scratch.path);
	const writer = resources.use(await PublicationConnection.open(directory, identity));
	const competitor = resources.use(await PublicationConnection.open(directory, identity));
	const gate = new Branch();
	const first = proposal();
	const prior = await writer.commit(await writer.capture(await writer.reserve(first), first.version), gate);
	gate.binding = prior.result.successorBinding;
	const next = proposal(gate.binding);
	const capture = await writer.capture(await writer.reserve(next), next.version);
	const checkout = await competitor.reserveCheckout(checkoutProposal(gate.binding, anchor));
	return { writer, competitor, gate, prior, capture, checkout };
}

function checkoutAuthority(gate: Readonly<Pick<Branch, "revision" | "eligible" | "validate">>, workspace: string) {
	return {
		signal: undefined,
		revision: gate.revision,
		eligible: gate.eligible.bind(gate),
		validate: (origin: OperationOrigin, workspaceId: string) =>
			workspaceId === workspace ? gate.validate(origin) : undefined,
	};
}

type CommitReceipt = Awaited<ReturnType<PublicationConnection["commit" | "commitCheckout"]>>;

async function admittedStore(resources: AsyncDisposableStack) {
	const prefix = join(tmpdir(), "artefacts-admission-");
	const scratch = resources.use(await mkdtempDisposable(prefix));
	await writeFile(join(scratch.path, "identity.json"), JSON.stringify(identity), { mode: 0o600 });
	const root = await StoreRoot.open(scratch.path);
	resources.defer(() => root.close());
	return root;
}

async function pendingCommit(resources: AsyncDisposableStack, method: "commit" | "commitCheckout") {
	const root = await admittedStore(resources);
	await using writer = await PublicationConnection.open(root.managedDirectory("database"), identity);
	const gate = new Branch();
	const first = proposal();
	const capture = await writer.capture(await writer.reserve(first), first.version);
	if (method === "commit") {
		return {
			root,
			gate,
			reservation: capture,
			conflict: new PublicationConflictError("generation"),
			submit: (scope: LockScope): Promise<CommitReceipt> => root.publications(scope).commit(capture, gate),
		};
	}
	const prior = await writer.commit(capture, gate);
	gate.binding = prior.result.successorBinding;
	const checkout = await writer.reserveCheckout(checkoutProposal(gate.binding));
	return {
		root,
		gate,
		reservation: checkout,
		conflict: new BindingCheckoutConflictError("binding"),
		submit: (scope: LockScope): Promise<CommitReceipt> => root.publications(scope).commitCheckout(checkout, gate),
	};
}

function secondReservation(root: StoreRoot, current: BindingSnapshot, method: "commit" | "commitCheckout") {
	if (method === "commitCheckout") {
		return root.run((scope) => root.publications(scope).reserveCheckout(checkoutProposal(current)));
	}
	const input = proposal();
	return root.run(async (scope) => {
		const reserved = await root.publications(scope).reserve(input);
		return root.publications(scope).capture(reserved, input.version);
	});
}

describe("store publication requests", () => {
	it("returns each allocation claim from reservation through failure or commitment", async () => {
		await using resources = new AsyncDisposableStack();
		const root = await admittedStore(resources);
		await root.run(async (scope) => {
			const store = root.publications(scope);
			const input = proposal();
			const draft = await store.reserve(draftProposal("/draft/files").reservation);
			const abandoned = await store.reserve(proposal());
			const files = await store.reserve(input);
			const claims = [draft, abandoned, files].map(({ operation, result }) => ({
				schemaVersion: 1,
				ref: result.version.ref,
				operation,
			}));
			const read = () => Promise.all(claims.map(({ ref }) => store.claim(ref)));
			await expect(read()).resolves.toStrictEqual(claims);
			await store.fail(draft, "source_changed");
			await store.fail(abandoned, "source_changed");
			const capture = await store.capture(files, input.version);
			await expect(read()).resolves.toStrictEqual(claims);
			await store.commit(capture, new Branch());
			await expect(read()).resolves.toStrictEqual(claims);
			await expect(store.claim({ artefactId: binding.artefactId, version: 4 })).resolves.toBeUndefined();
		});
	});

	it("reports a detached query failure through its admission", async () => {
		await using resources = new AsyncDisposableStack();
		const root = await admittedStore(resources);
		await expect(
			root.run((scope) => {
				void root.publications(scope).versions({ artefactId: binding.artefactId, cursor: "invalid" });
				return Promise.resolve();
			}),
		).rejects.toStrictEqual(new VersionCursorError());
	});

	it("copies reservation data and lookup keys at submission", async () => {
		await using resources = new AsyncDisposableStack();
		const root = await admittedStore(resources);
		const original = proposal();
		const mutable = structuredClone(original);
		const other = proposal();
		const reservation = await root.run((scope) => {
			const result = root.publications(scope).reserve(mutable);
			Object.assign(mutable.operation, other.operation);
			return result;
		});
		const lookup = structuredClone(original.operation);
		const observed = await root.run((scope) => {
			const result = root.publications(scope).read(lookup);
			Object.assign(lookup, other.operation);
			return result;
		});
		const expected = await root.run((scope) => root.publications(scope).read(original.operation));
		expect([observed, expected]).toStrictEqual([reservation, reservation]);
	});

	it("checks hidden fields on page and checkout inputs before copying them", async () => {
		await using resources = new AsyncDisposableStack();
		const { root, gate } = await pendingCommit(resources, "commitCheckout");
		const filter = Object.defineProperty({}, "status", { value: "pending" });
		const versions = Object.defineProperty({ artefactId: binding.artefactId }, "limit", { value: 1 });
		const checkout = checkoutProposal(gate.binding);
		Object.defineProperty(checkout.origin, "anchorEntryId", { enumerable: false });
		await expect(root.run((scope) => root.publications(scope).operations(operationScope, filter))).rejects.toThrow(
			InputValidationError,
		);
		const hidden = Object.defineProperty({ ...operationScope }, "extra", { value: true });
		await expect(root.run((scope) => root.publications(scope).receipts(10, undefined, hidden))).rejects.toThrow(
			InputValidationError,
		);
		await expect(root.run((scope) => root.publications(scope).versions(versions))).rejects.toThrow(
			InputValidationError,
		);
		await expect(root.run((scope) => root.publications(scope).reserveCheckout(checkout))).rejects.toThrow(
			StorageRecordError,
		);
	});
});

describe.each(["commit", "commitCheckout"] as const)("store admission for %s", (method) => {
	it("commits the submitted reservation if the caller replaces it before dispatch", async () => {
		await using resources = new AsyncDisposableStack();
		const { root, gate, reservation, submit } = await pendingCommit(resources, method);
		const first = structuredClone(reservation);
		const second = await secondReservation(root, gate.binding, method);
		const receipt = await root.run((scope) => {
			const result = submit(scope);
			Object.assign(reservation, second);
			return result;
		});
		const committed = { ...first, state: "committed" };
		const records = await root.run((scope) =>
			Promise.all([root.publications(scope).read(first.operation), root.publications(scope).read(second.operation)]),
		);
		expect([receipt, ...records]).toStrictEqual([committed, committed, second]);
	});

	it("rejects navigation away and back between submission and worker startup", async () => {
		await using resources = new AsyncDisposableStack();
		const { root, gate, reservation, conflict, submit } = await pendingCommit(resources, method);
		const pending = root.run((scope) => {
			const result = submit(scope);
			gate.revision += 2;
			return result;
		});
		await expect(pending).rejects.toStrictEqual(conflict);
		await expect(root.run((scope) => root.publications(scope).read(reservation.operation))).resolves.toStrictEqual(
			reservation,
		);
		await expect(root.run(submit)).resolves.toStrictEqual({ ...reservation, state: "committed" });
	});

	it.each(["admission", "gate"] as const)("honours cancellation from the %s before approval", async (source) => {
		await using resources = new AsyncDisposableStack();
		const { root, gate, reservation, submit } = await pendingCommit(resources, method);
		const controller = new AbortController();
		const reason = new Error("Cancelled");
		const callers = { admission: controller, gate: gate.controller };
		const pending = root.run((scope) => {
			const result = submit(scope);
			callers[source].abort(reason);
			return result;
		}, controller.signal);
		await expect(pending).rejects.toBe(reason);
		await expect(root.run((scope) => root.publications(scope).read(reservation.operation))).resolves.toStrictEqual(
			reservation,
		);
	});
});

describe("binding creation in SQLite", () => {
	it("recovers the original reservation and committed result after reopening", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-create-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		const input = createProposal();
		const retry = {
			...input,
			origin: { ...input.origin, anchorEntryId: "other" },
			result: createProposal().result,
		};
		const committed = { ...input, state: "committed" };
		{
			await using writer = await PublicationConnection.open(directory, identity);
			await expect(writer.reserveCreate(input)).resolves.toStrictEqual(input);
		}
		{
			await using writer = await PublicationConnection.open(directory, identity);
			const reserved = await writer.reserveCreate(retry);
			expect(reserved).toStrictEqual(input);
			const gate = { revision: 1, signal: undefined, validate: () => false };
			await expect(writer.commitCreate(retry, gate)).rejects.toStrictEqual(new BindingCreateConflictError("operation"));
			await expect(writer.commitCreate(reserved, gate)).rejects.toStrictEqual(new BindingCreateConflictError("origin"));
			await expect(writer.read(input.operation)).resolves.toStrictEqual(input);
			await expect(
				writer.commitCreate(reserved, {
					...gate,
					validate(origin) {
						expect(origin).toStrictEqual(input.origin);
						return true;
					},
				}),
			).resolves.toStrictEqual(committed);
		}
		await using reader = await PublicationConnection.open(directory, identity);
		await expect(
			reader.commitCreate(input, { revision: 2, signal: undefined, validate: () => false }),
		).resolves.toStrictEqual(committed);
		await expect(reader.reserveCreate(retry)).resolves.toStrictEqual(committed);
		await expect(reader.read(input.operation)).resolves.toStrictEqual(committed);
	});

	it.each(["artefactId", "id", "draft", "generation"] as const)(
		"reserves the %s once across writers",
		async (field) => {
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-create-"));
			const directory = await ManagedDirectory.admit(scratch.path);
			await using writer = await PublicationConnection.open(directory, identity);
			await using other = await PublicationConnection.open(directory, identity);
			const original = await writer.reserveCreate(createProposal());
			const next = createProposal({
				id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
				artefactId: draftIdentifier("artefact", `artefact_${crypto.randomUUID()}`),
			});
			const duplicate = { ...next.result.binding, [field]: original.result.binding[field] };
			const conflict = {
				...next,
				result: {
					...next.result,
					binding: { ...duplicate, feedback: { ...duplicate.feedback, bindingId: duplicate.id } },
				},
			};
			await expect(other.reserveCreate(conflict)).rejects.toStrictEqual(new BindingCreateConflictError("operation"));
			await expect(other.read(conflict.operation)).resolves.toBeUndefined();
		},
	);

	it.each(["draft", "generation"] as const)("rejects a publication using another binding's %s", (field) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const { reservation } = draftProposal("/draft/files");
		const next = createProposal({
			id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
			artefactId: draftIdentifier("artefact", `artefact_${crypto.randomUUID()}`),
		});
		const result = { ...next.result, binding: { ...next.result.binding, [field]: reservation.binding[field] } };
		store.reserveCreate({ ...next, result });
		expect(() => store.reserve(reservation)).toThrow(StorageRecordError);
		expect(store.read(reservation.operation)).toBeUndefined();
	});

	it("rejects a checkout from an unpublished binding that claims another artefact", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const { version } = publish(store, proposal()).result;
		const create = createProposal({
			id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
			artefactId: draftIdentifier("artefact", `artefact_${crypto.randomUUID()}`),
		});
		store.reserveCreate(create);
		const checkout = checkoutProposal({
			...create.result.binding,
			artefactId: version.ref.artefactId,
			selectedVersion: version.ref,
		});
		expect(() => store.reserveCheckout(checkout)).toThrow(StorageRecordError);
		expect(store.read(checkout.operation)).toBeUndefined();
	});

	it("checks the original draft owner on a later publication", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const { reservation } = draftProposal("/draft/files");
		const next = createProposal();
		const created = store.reserveCreate({ ...next, result: { ...next.result, binding: reservation.binding } });
		store.commitCreate(created, { validate: () => true });
		const first = publish(store, proposal(reservation.binding));
		const current = first.result.successorBinding;
		const { request, origin, bundle, operationId } = publicationInput();
		const draft = ownDraftPublication(
			{
				operationId,
				origin: { ...origin, bindingGeneration: current.generation },
				bundle,
				request: {
					...request,
					base_version: 1,
					expectedBindingGeneration: current.generation,
					source: { kind: "draft", draftId },
				},
			},
			identity.storageId,
			DEFAULT_FILE_INPUT_LIMITS,
		);
		const publication = {
			state: "draft-reserved",
			operation: draft.operation,
			origin: draft.origin,
			requestDigest: draft.requestDigest,
			base_version: 1,
			binding: current,
			version: reservation.version,
			generation: reservation.generation,
			draftSource: { request: draft.request, birthOwner: { ...draftOwner, generation: current.generation } },
		} as const;
		expect(() => store.reserve(publication)).toThrow(StorageRecordError);
		const draftSource = { request: draft.request, birthOwner: draftOwner };
		expect(store.reserve({ ...publication, draftSource }).draftSource).toStrictEqual(draftSource);
	});

	it("keeps a draft in use by a publication unavailable for creation", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const { reservation } = draftProposal("/draft/files");
		store.reserve(reservation);
		const next = createProposal({
			id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
			artefactId: draftIdentifier("artefact", `artefact_${crypto.randomUUID()}`),
		});
		const result = { ...next.result, binding: { ...next.result.binding, draft: reservation.binding.draft } };
		expect(() => store.reserveCreate({ ...next, result })).toThrow(new BindingCreateConflictError("operation"));
		expect(store.read(next.operation)).toBeUndefined();
	});

	it("rejects a change of workspace on retry", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-create-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using writer = await PublicationConnection.open(directory, identity);
		const input = await writer.reserveCreate(createProposal());
		await expect(
			writer.reserveCreate({
				...input,
				result: { ...input.result, initialArtefact: { ...input.result.initialArtefact, workspaceId: "other" } },
			}),
		).rejects.toStrictEqual(new BindingCreateConflictError("operation"));
	});

	it("keeps a reservation pending when Pi navigates during approval", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-create-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using writer = await PublicationConnection.open(directory, identity);
		const input = await writer.reserveCreate(createProposal());
		const gate = {
			revision: 1,
			signal: undefined,
			validate() {
				this.revision += 1;
				return true;
			},
		};
		await expect(writer.commitCreate(input, gate)).rejects.toStrictEqual(new BindingCreateConflictError("origin"));
		await expect(writer.read(input.operation)).resolves.toStrictEqual(input);
	});

	it.each([
		[
			"binding",
			(generation: BindingSnapshot["generation"]) =>
				proposal({ ...draftProposal("/draft/files").reservation.binding, generation }),
		],
		[
			"draft owner",
			(generation: BindingSnapshot["generation"]) => {
				const { reservation } = draftProposal("/draft/files");
				return {
					...reservation,
					draftSource: { ...reservation.draftSource, birthOwner: { ...draftOwner, generation } },
				};
			},
		],
	])("rejects a first publication from another %s generation", async (_, propose) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-create-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using writer = await PublicationConnection.open(directory, identity);
		const { reservation } = draftProposal("/draft/files");
		const create = createProposal();
		const input = await writer.reserveCreate({
			...create,
			result: { ...create.result, binding: reservation.binding },
		});
		await writer.commitCreate(input, { revision: 1, signal: undefined, validate: () => true });
		const publication = propose(create.result.binding.generation);
		await expect(writer.reserve(publication)).rejects.toThrow(StorageRecordError);
		await expect(writer.read(publication.operation)).resolves.toBeUndefined();
	});

	it("publishes from the original generation only after creation with the reserved metadata", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-create-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using writer = await PublicationConnection.open(directory, identity);
		const input = await writer.reserveCreate(createProposal());
		const first = proposal(input.result.binding);
		await expect(writer.reserve({ ...first, operation: input.operation })).rejects.toStrictEqual(
			new PublicationConflictError("operation"),
		);
		await expect(writer.reserve(first)).rejects.toThrow(StorageRecordError);
		await writer.commitCreate(input, { revision: 1, signal: undefined, validate: () => true });
		await expect(
			writer.reserve({ ...first, initialArtefact: { ...input.result.initialArtefact, title: "Other" } }),
		).rejects.toThrow(StorageRecordError);
		const gate = new Branch();
		gate.binding = input.result.binding;
		const capture = await writer.capture(await writer.reserve(first), first.version);
		await expect(writer.commit(capture, gate)).resolves.toStrictEqual({ ...capture, state: "committed" });
		const checkout = checkoutProposal(capture.result.successorBinding);
		await expect(writer.reserveCheckout({ ...checkout, operation: input.operation })).rejects.toStrictEqual(
			new BindingCheckoutConflictError("operation"),
		);
	});

	it.each([
		{ kind: "publication", source: "prior" },
		{ kind: "checkout", source: "checkout" },
	] as const)("cannot reuse a $kind operation for creation", async ({ source }) => {
		await using resources = new AsyncDisposableStack();
		const operations = await competitors(resources);
		const { operation } = operations[source];
		const input = createProposal({
			id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
			artefactId: draftIdentifier("artefact", `artefact_${crypto.randomUUID()}`),
		});
		await expect(operations.writer.reserveCreate({ ...input, operation })).rejects.toStrictEqual(
			new BindingCreateConflictError("operation"),
		);
	});
});

describe("binding attachments in SQLite", () => {
	const gate = { revision: 1, signal: undefined, validate: () => true };
	const denied = { ...gate, validate: () => false };
	const capture = parseCaptureInventory([{ path: "index.html", bytes: 10, sha256: "a".repeat(64) }]);

	it("reports a malformed stored attachment request as a storage error", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		publish(store, proposal());
		const reference = store.reserveReference(referenceProposal());
		const changed = JSON.stringify({ ...reference, request: false });
		database
			.prepare("UPDATE operation SET receipt = ?, checksum = ? WHERE kind = 'attach'")
			.run(changed, createHash("sha256").update(changed).digest("hex"));
		expect(() => store.read(reference.operation)).toThrow(StorageRecordError);
	});

	it("rejects attachments to a pending version", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		store.reserve(proposal());
		expect(() => store.reserveReference(referenceProposal())).toThrow(StorageRecordError);
		expect(() => store.reserveCopy(copyProposal("published"))).toThrow(StorageRecordError);
	});

	it("keeps the original reference binding and origin across retries", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer } = await competitors(resources);
		const reference = referenceProposal();
		const reserved = await writer.reserveReference(reference);
		const retry = { ...referenceProposal(), operation: reference.operation };
		expect([reserved, await writer.reserveReference(retry)]).toStrictEqual([reference, reference]);
		await expect(writer.commitReference(retry, gate)).rejects.toStrictEqual(
			new ReferenceAttachmentConflictError("operation"),
		);
		await expect(writer.commitReference(reserved, denied)).rejects.toStrictEqual(
			new ReferenceAttachmentConflictError("origin"),
		);
		const committed = { ...reserved, state: "committed" };
		await expect(writer.commitReference(reserved, gate)).resolves.toStrictEqual(committed);
		await expect(writer.commitReference(reserved, denied)).resolves.toStrictEqual(committed);
	});

	it("keeps the first working draft available to other connections until the reference commits", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer, competitor } = await competitors(resources);
		const { record, files } = inheritedDraft();
		const { operation } = record;
		const changed = inheritedDraft("later");
		const reservation = await writer.reserveReference(record, files);
		expect([reservation, await competitor.reserveReference(record)]).toStrictEqual([record, record]);
		await expect(competitor.reserveReference({ ...changed.record, operation }, changed.files)).rejects.toStrictEqual(
			new ReferenceAttachmentConflictError("operation"),
		);
		await expect(writer.commitReference(record, denied)).rejects.toStrictEqual(
			new ReferenceAttachmentConflictError("origin"),
		);
		const copied = await competitor.referenceDraft(operation);
		const committed = { ...record, state: "committed" };
		const receipt = await competitor.commitReference(record, gate);
		expect([copied, receipt, await writer.reserveReference(record, files)]).toStrictEqual([
			files,
			committed,
			committed,
		]);
		await expect(writer.referenceDraft(operation)).rejects.toThrow(StorageRecordError);
	});

	it("refuses unauthorised, incomplete or inconsistent working drafts before reserving the reference", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		publish(store, proposal());
		const { record, files } = inheritedDraft();
		const ordinary = referenceProposal();
		expect(() => store.reserveReference({ ...ordinary, initialDraftDigest: record.initialDraftDigest }, files)).toThrow(
			StorageRecordError,
		);
		expect(() => store.reserveReference(ordinary, files)).toThrow(StorageRecordError);
		expect(() => store.reserveReference(record)).toThrow(StorageRecordError);
		expect(() => store.reserveReference(record, inheritedDraft("other").files)).toThrow(StorageRecordError);
		expect([store.read(record.operation), store.read(ordinary.operation)]).toStrictEqual([undefined, undefined]);
	});

	it.each([
		["altered bytes", "UPDATE reference_draft SET payload = x'00'"],
		["non-canonical paths", "UPDATE reference_draft SET path = './' || path"],
		["missing files", "DELETE FROM reference_draft"],
	] as const)("refuses to recover a working draft with %s", (_fault, change) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		publish(store, proposal());
		const { record, files } = inheritedDraft();
		store.reserveReference(record, files);
		database.exec(change);
		expect(() => store.referenceDraft(record.operation)).toThrow(StorageRecordError);
	});

	it("rolls back the working draft and its receipt together if deletion fails", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		publish(store, proposal());
		const { record, files } = inheritedDraft();
		store.reserveReference(record, files);
		database.exec("CREATE TRIGGER refuse BEFORE DELETE ON reference_draft BEGIN SELECT RAISE(ABORT, 'refuse'); END");
		expect(() => store.commitReference(record, gate)).toThrow("refuse");
		expect([store.read(record.operation), store.referenceDraft(record.operation)]).toStrictEqual([record, files]);
		database.exec("DROP TRIGGER refuse");
		store.commitReference(record, gate);
		expect(database.prepare("SELECT * FROM reference_draft").all()).toStrictEqual([]);
	});

	it("publishes from a new reference binding without adding a catalogue entry", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer, prior } = await competitors(resources);
		const reserved = await writer.reserveReference(referenceProposal());
		const next = proposal(reserved.result.binding);
		await expect(writer.reserve(next)).rejects.toThrow(StorageRecordError);
		await writer.commitReference(reserved, gate);
		await expect(writer.catalogue(10)).resolves.toStrictEqual({
			items: [
				{
					id: binding.artefactId,
					initialArtefact: publicationInput().initialArtefact,
					versionCount: 1,
					head: prior.result.version,
				},
			],
		});
		const branch = new Branch();
		branch.binding = reserved.result.binding;
		const publication = await writer.capture(await writer.reserve(next), next.version);
		await expect(writer.commit(publication, branch)).resolves.toStrictEqual({ ...publication, state: "committed" });
	});

	it("reserves the operation and artefact ID across copy retries", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer } = await competitors(resources);
		const copy = copyProposal("published");
		const reserved = await writer.reserveCopy(copy);
		const create = createProposal({
			id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
			artefactId: copy.result.binding.artefactId,
		});
		await expect(writer.reserveCreate(create)).rejects.toStrictEqual(new BindingCreateConflictError("operation"));
		await expect(writer.reserveReference({ ...referenceProposal(), operation: copy.operation })).rejects.toStrictEqual(
			new ReferenceAttachmentConflictError("operation"),
		);
		await expect(writer.commitCopy(reserved, denied)).rejects.toStrictEqual(new CopyAttachmentConflictError("origin"));
		const committed = { ...copy, state: "committed" };
		await expect(writer.commitCopy(reserved, gate)).resolves.toStrictEqual(committed);
		await expect(
			writer.reserveCopy({ ...copyProposal("published"), operation: copy.operation }),
		).resolves.toStrictEqual(committed);
	});

	it("checks the source metadata at copy and first publication", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer } = await competitors(resources);
		const copy = copyProposal("published");
		const { initialArtefact, binding: copied } = copy.result;
		const changed = { ...copy.result, initialArtefact: { ...initialArtefact, title: "Other" } };
		await expect(writer.reserveCopy({ ...copy, result: changed })).rejects.toThrow(StorageRecordError);
		await writer.commitCopy(await writer.reserveCopy(copy), gate);
		const first = proposal(copied);
		await expect(writer.reserve({ ...first, initialArtefact: changed.initialArtefact })).rejects.toThrow(
			StorageRecordError,
		);
		const branch = new Branch();
		branch.binding = copied;
		const publication = await writer.capture(await writer.reserve(first), first.version);
		await expect(writer.commit(publication, branch)).resolves.toStrictEqual({ ...publication, state: "committed" });
		await expect(writer.head(copied.artefactId)).resolves.toStrictEqual({
			...first.version,
			ref: { artefactId: copied.artefactId, version: 1 },
		});
	});

	it("rechecks a pending reference when its publication disappears", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		publish(store, proposal());
		const ref = store.reserveReference(referenceProposal());
		database.exec("DELETE FROM operation WHERE kind = 'publish'");
		expect(() => store.reserveReference(ref)).toThrow(StorageRecordError);
		expect(() => store.commitReference(ref, gate)).toThrow(StorageRecordError);
	});

	it("rechecks a pending draft copy before capture and commitment", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		store.commitCreate(store.reserveCreate(draftCreation()), gate);
		const copy = store.reserveCopy(copyProposal("draft"));
		const other = store.reserveCopy(copyProposal("draft"));
		const captured = store.captureCopy({ ...copy, capture });
		database.exec("DELETE FROM operation WHERE kind = 'create'");
		expect(() => store.captureCopy({ ...other, capture })).toThrow(StorageRecordError);
		expect(() => store.commitCopy(captured, gate)).toThrow(StorageRecordError);
	});

	it("requires the committed source of an inherited draft", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const copy = copyProposal("draft");
		expect(() => store.reserveCopy(copy)).toThrow(StorageRecordError);
		const original = store.reserveCreate(draftCreation());
		expect(() => store.reserveCopy(copy)).toThrow(StorageRecordError);
		store.commitCreate(original, gate);
		expect(store.reserveCopy(copy)).toStrictEqual(copy);
	});

	it.each(["generation", "title"] as const)("checks the inherited draft's %s against its creation", (field) => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const create = draftCreation();
		const { result } = create;
		const changes = {
			generation: { ...result, binding: { ...result.binding, generation: createProposal().result.binding.generation } },
			title: { ...result, initialArtefact: { ...result.initialArtefact, title: "Different" } },
		};
		const input = createInput();
		const request = { ...input.request, title: changes[field].initialArtefact.title };
		const { requestDigest } = ownBindingCreate({ ...input, request }, identity.storageId);
		const original = store.reserveCreate({ ...create, requestDigest, result: changes[field] });
		store.commitCreate(original, gate);
		const copy = copyProposal("draft");
		expect(() => store.reserveCopy(copy)).toThrow(StorageRecordError);
		expect(store.read(copy.operation)).toBeUndefined();
	});

	it("requires a separate capture before committing a draft copy", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-copy-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		const copy = copyProposal("draft");
		await using writer = await PublicationConnection.open(directory, identity);
		const source = await writer.commitCreate(await writer.reserveCreate(draftCreation()), gate);
		await expect(writer.reserveCopy({ ...copy, capture })).rejects.toThrow(StorageRecordError);
		await expect(writer.reserveCopy(copy)).resolves.toStrictEqual(copy);
		await expect(writer.commitCopy(copy, gate)).rejects.toThrow(StorageRecordError);
		await expect(writer.commitCopy({ ...copy, capture }, gate)).rejects.toStrictEqual(
			new CopyAttachmentConflictError("operation"),
		);
		await expect(writer.catalogue(10)).resolves.toStrictEqual({
			items: [
				{ id: source.result.binding.artefactId, initialArtefact: source.result.initialArtefact, versionCount: 0 },
			],
		});
	});

	it("recovers the original captured inventory after reopening", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-copy-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		const copy = copyProposal("draft");
		const captured = { ...copy, capture };
		const source = draftCreation();
		{
			await using writer = await PublicationConnection.open(directory, identity);
			await writer.commitCreate(await writer.reserveCreate(source), gate);
			await writer.reserveCopy(copy);
			await writer.captureCopy(captured);
		}
		await using writer = await PublicationConnection.open(directory, identity);
		await expect(writer.reserveCopy(copy)).resolves.toStrictEqual(captured);
		await expect(writer.captureCopy(captured)).resolves.toStrictEqual(captured);
		const other = parseCaptureInventory([{ path: "index.html", bytes: 11, sha256: "b".repeat(64) }]);
		await expect(writer.captureCopy({ ...copy, capture: other })).rejects.toStrictEqual(
			new CopyAttachmentConflictError("operation"),
		);
		await expect(writer.commitCopy(captured, gate)).resolves.toStrictEqual({ ...captured, state: "committed" });
		await expect(writer.catalogue(10)).resolves.toStrictEqual({
			items: [copy, source]
				.map(({ result }) => ({
					id: result.binding.artefactId,
					initialArtefact: result.initialArtefact,
					versionCount: 0,
				}))
				.toSorted((left, right) => Buffer.compare(Buffer.from(left.id), Buffer.from(right.id))),
		});
	});
});

describe("capture cleanup in SQLite", () => {
	const gate = { revision: 1, signal: undefined, validate: () => true };
	const capture = parseCaptureInventory([{ path: "index.html", bytes: 10, sha256: "a".repeat(64) }]);

	const copyItem = ({ operation, result }: CopyAttachmentRecord, captureNumber: number) => ({
		captureNumber,
		copyOperationId: operation.operationId,
		artefactId: result.binding.artefactId,
		title: result.initialArtefact.title,
		bytes: capture.totalBytes,
		pending: false,
	});

	function pendingCleanup(copy: CopyAttachmentRecord, operationId = newOperationId(), bytes = 10) {
		const retired = retiredDraftCopy(copy);
		assert.ok(retired);
		const plan = {
			operation: { ...copy.operation, operationId },
			target: copy.operation,
			root: "/store",
			bytes,
			captureDigest: capture.digest,
		};
		const proof = {
			root: "1:1:1",
			operations: "1:2:1",
			capture: "1:3:1",
			seal: "1:4:1:1",
			payload: ["1:5:1", "1:6:1:1"],
		};
		return bindCaptureCleanupProposal({
			...plan,
			copyDigest: retired.digest,
			proof,
			digest: captureCleanupDigest(plan, retired.digest, proof),
		});
	}

	async function cleanupFixture(writer: PublicationConnection) {
		const source = await writer.commitCreate(await writer.reserveCreate(draftCreation()), gate);
		const reserved = await writer.reserveCopy(copyProposal("draft"));
		const copy = await writer.commitCopy(await writer.captureCopy({ ...reserved, capture }), gate);
		return { source, copy, intent: pendingCleanup(copy) };
	}

	it("keeps the exact intent across interrupted deletion and retries completion after reopening", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-cleanup-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		const refused = new Error("Selection changed");
		const deny = () => {
			throw refused;
		};
		await using writer = await PublicationConnection.open(directory, identity);
		const { copy, intent } = await cleanupFixture(writer);
		await expect(writer.installCaptureCleanup(intent, deny)).rejects.toBe(refused);
		await expect(writer.cleanupForTarget(copy.operation)).resolves.toBeUndefined();
		await expect(writer.installCaptureCleanup(intent)).resolves.toStrictEqual(intent);
		await expect(writer.completeCaptureCleanup(intent, deny)).rejects.toBe(refused);
		await writer.close();

		await using reader = await PublicationConnection.open(directory, identity);
		const complete = { ...intent, deletion: "complete" };
		expect({
			pending: await reader.cleanupForTarget(copy.operation),
			committed: await reader.completeCaptureCleanup(intent),
			repeatedIntent: await reader.installCaptureCleanup(intent),
			repeatedCompletion: await reader.completeCaptureCleanup(intent),
			receipt: await reader.read(intent.operation),
		}).toStrictEqual({
			pending: intent,
			committed: complete,
			repeatedIntent: complete,
			repeatedCompletion: complete,
			receipt: complete,
		});
	});

	it("reserves one operation per target and includes cleanup only in unfiltered usage", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-cleanup-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using writer = await PublicationConnection.open(directory, identity);
		const { source, copy, intent } = await cleanupFixture(writer);
		await writer.installCaptureCleanup(intent);
		await expect(writer.installCaptureCleanup(pendingCleanup(copy))).rejects.toStrictEqual(
			new CaptureCleanupConflictError("competing-target"),
		);
		await expect(writer.reserveCreate({ ...createProposal(), operation: intent.operation })).rejects.toStrictEqual(
			new BindingCreateConflictError("operation"),
		);
		const complete = await writer.completeCaptureCleanup(intent);
		const all = [source, copy, complete]
			.map((record) => ({ record, bytes: Buffer.byteLength(JSON.stringify(record)) }))
			.toSorted((left, right) =>
				operationKeyDigest(left.record.operation).localeCompare(operationKeyDigest(right.record.operation)),
			);
		const bindings = [source, copy]
			.map(({ kind, operation, origin, result }) => ({ kind, operation, origin, binding: result.binding }))
			.toSorted((left, right) => operationKeyDigest(left.operation).localeCompare(operationKeyDigest(right.operation)));
		await expect(writer.receipts(3)).resolves.toStrictEqual({ items: all });
		await expect(writer.receipts(2, undefined, operationScope)).resolves.toStrictEqual({
			items: all.filter(({ record }) => record.kind !== "capture-cleanup"),
		});
		await expect(writer.bindingChanges(operationScope.sessionId, 2)).resolves.toStrictEqual({ items: bindings });
	});

	it("lists only finished publication captures in the requested session", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const pending = proposal();
		const current = store.capture(store.reserve(pending), pending.version);
		store.fail(store.reserve(proposal()), "conflict");
		store.fail(store.reserve(proposal()), "source_changed");
		const complete = publish(store, proposal());
		const { version } = complete.result;
		const expected = {
			publicationOperationId: complete.operation.operationId,
			captureNumber: 4,
			artefactId: version.ref.artefactId,
			title: version.title,
			version: version.ref.version,
			bytes: version.files.reduce((total, file) => total + file.bytes, 0),
			pending: false,
			status: "committed",
		};
		expect(store.cleanupCandidates(operationScope, 2)).toStrictEqual({ items: [expected] });
		expect(store.cleanupCandidates({ ...operationScope, sessionId: "other" }, 2)).toStrictEqual({ items: [] });
		expect(store.read(current.operation)).toStrictEqual(current);
	});

	it("pages retired captures in the exact COPY scope and excludes reservations", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		store.commitCreate(store.reserveCreate(draftCreation()), gate);
		const reserve = () => store.captureCopy({ ...store.reserveCopy(copyProposal("draft")), capture });
		reserve();
		const first = store.commitCopy(reserve(), gate);
		const second = store.commitCopy(reserve(), gate);
		const page = store.cleanupCandidates(operationScope, 1);
		expect(page).toStrictEqual({ items: [copyItem(first, 2)], nextCursor: operationKeyDigest(first.operation) });
		expect(store.cleanupCandidates(operationScope, 1, page.nextCursor)).toStrictEqual({ items: [copyItem(second, 3)] });
		expect({
			otherConsumer: store.cleanupCandidates({ ...operationScope, consumerId: "other" }, 1),
			otherSession: store.cleanupCandidates({ ...operationScope, sessionId: "other" }, 1),
		}).toStrictEqual({ otherConsumer: { items: [] }, otherSession: { items: [] } });
		expect(() => store.cleanupCandidates(operationScope, 1, "invalid")).toThrow(InputValidationError);
		const remove = (copy: CopyAttachmentRecord) => {
			const pending = pendingCleanup(copy);
			store.installCaptureCleanup(pending, () => {});
			store.completeCaptureCleanup(pending, () => {});
		};
		remove(first);
		database.exec("VACUUM");
		const reopened = new SqlitePublications(database, identity);
		const remaining = reopened.cleanupCandidates(operationScope, 2);
		remove(second);
		const next = store.commitCopy(reserve(), gate);
		expect({ remaining, later: reopened.cleanupCandidates(operationScope, 2) }).toStrictEqual({
			remaining: { items: [copyItem(second, 3)] },
			later: { items: [copyItem(next, 4)] },
		});
	});

	it("requires a committed COPY and preserves the approved evidence through completion", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		const source = store.commitCreate(store.reserveCreate(draftCreation()), gate);
		const reserved = store.reserveCopy(copyProposal("draft"));
		const captured = store.captureCopy({ ...reserved, capture });
		const intent = pendingCleanup({ ...captured, state: "committed" });
		expect(() => store.installCaptureCleanup(intent, () => {})).toThrow(new CaptureCleanupConflictError("ineligible"));
		const copy = store.commitCopy(captured, gate);
		expect(() => store.installCaptureCleanup(pendingCleanup(copy, source.operation.operationId), () => {})).toThrow(
			new CaptureCleanupConflictError("operation"),
		);
		const changed = pendingCleanup(copy, intent.operation.operationId, 11);
		expect(() => store.installCaptureCleanup(changed, () => {})).toThrow(new CaptureCleanupConflictError("target"));
		expect(() => store.completeCaptureCleanup(intent, () => {})).toThrow(new CaptureCleanupConflictError("operation"));
		store.installCaptureCleanup(intent, () => {});
		expect(() => store.completeCaptureCleanup(changed, () => {})).toThrow(new CaptureCleanupConflictError("operation"));
	});

	it("rejects noncanonical cleanup receipts even with a matching checksum", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		store.commitCreate(store.reserveCreate(draftCreation()), gate);
		const reserved = store.reserveCopy(copyProposal("draft"));
		const copy = store.commitCopy(store.captureCopy({ ...reserved, capture }), gate);
		const intent = pendingCleanup(copy);
		store.installCaptureCleanup(intent, () => {});
		const padded = `${JSON.stringify(intent)} `;
		const checksum = createHash("sha256").update(padded).digest("hex");
		database
			.prepare("UPDATE operation SET receipt = ?, checksum = ? WHERE operation_key = ?")
			.run(padded, checksum, operationKeyDigest(intent.operation));
		expect(() => store.cleanupForTarget(copy.operation)).toThrow(StorageRecordError);
		expect(() => store.cleanupCandidates(operationScope, 1)).toThrow(StorageRecordError);
	});

	it("requires the original COPY on lookup by target and operation", () => {
		using database = new DatabaseSync(":memory:");
		const store = new SqlitePublications(database, identity);
		store.commitCreate(store.reserveCreate(draftCreation()), gate);
		const reserved = store.reserveCopy(copyProposal("draft"));
		const copy = store.commitCopy(store.captureCopy({ ...reserved, capture }), gate);
		const intent = pendingCleanup(copy);
		store.installCaptureCleanup(intent, () => {});
		database.prepare("DELETE FROM operation WHERE operation_key = ?").run(operationKeyDigest(copy.operation));
		expect(() => store.read(intent.operation)).toThrow(StorageRecordError);
		expect(() => store.cleanupForTarget(copy.operation)).toThrow(StorageRecordError);
	});
});

describe("publication worker", () => {
	it.each([
		["published", "tombstoned"],
		["tombstoned", "published"],
	] as const)("protects a %s version from the opposite decision", async (first, second) => {
		await using resources = new AsyncDisposableStack();
		const { writer, competitor, gate, capture } = await competitors(resources);
		const { ref } = capture.result.version;
		const decide = {
			published: () => writer.commit(capture, gate),
			tombstoned: () => competitor.tombstone(ref),
		};
		const receipt = await decide[first]();
		await expect(decide[second]()).rejects.toStrictEqual(new ReferenceProtectionError(first, ref));
		await expect(decide[first]()).resolves.toStrictEqual(receipt);
	});

	it("identifies a damaged retention record through the worker", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-retention-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using writer = await PublicationConnection.open(directory, identity);
		const reserved = await writer.reserve(proposal());
		const { ref } = reserved.result.version;
		await writer.tombstone(ref);
		using database = new DatabaseSync(join(scratch.path, "artefacts.sqlite"));
		database.exec("UPDATE version_tombstone SET checksum = 'changed'");
		await expect(writer.tombstoned(ref)).rejects.toMatchObject({
			name: "StorageRecordError",
			record: "retained references",
		});
	});

	it("rolls back a refused retention and shares later protection with a second worker", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer, competitor, capture } = await competitors(resources);
		const { ref, libraryBundleId, sha256 } = capture.result.version;
		const record = {
			id: "retained",
			owner: { kind: "operation", operation: capture.operation },
			target: { kind: "pending-publication", ref, libraryBundleId, inventoryDigest: sha256 },
		} as const;
		const refused = new Error("Selection changed");
		await expect(
			writer.retain(record, () => {
				throw refused;
			}),
		).rejects.toBe(refused);
		await expect(competitor.references(0, 1)).resolves.toStrictEqual({ revision: 0, records: [] });
		await expect(writer.retain(record)).resolves.toStrictEqual({ revision: 1, record });
		await expect(competitor.tombstone(ref)).rejects.toStrictEqual(new ReferenceProtectionError("retained", ref));
		await expect(competitor.reference(record.id)).resolves.toStrictEqual(record);
	});

	it("pages through unpublished creations and the latest publication across reservation gaps", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-catalogue-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using writer = await PublicationConnection.open(directory, identity);
		const first = proposal();
		const branch = new Branch();
		await writer.reserve(first);
		await expect(writer.catalogue(1)).resolves.toStrictEqual({ items: [] });
		const capture = await writer.capture(await writer.reserve(first), first.version);
		await writer.commit(capture, branch);
		branch.binding = capture.result.successorBinding;
		await writer.reserve(proposal(branch.binding));
		const next = proposal(branch.binding);
		const latest = await writer.capture(await writer.reserve(next), next.version);
		await writer.commit(latest, branch);
		const input = createProposal({
			id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
			artefactId: draftIdentifier("artefact", `artefact_${crypto.randomUUID()}`),
		});
		const created = await writer.reserveCreate(input);
		await writer.commitCreate(created, { revision: 1, signal: undefined, validate: () => true });
		assert.ok("initialArtefact" in first);
		const rows = [
			{ id: binding.artefactId, initialArtefact: first.initialArtefact, head: latest.result.version, versionCount: 2 },
			{ id: input.result.binding.artefactId, initialArtefact: input.result.initialArtefact, versionCount: 0 },
		].toSorted((left, right) => Buffer.compare(Buffer.from(left.id), Buffer.from(right.id)));
		const [firstRow, secondRow] = rows;
		assert.ok(firstRow);
		assert.ok(secondRow);
		const page = await writer.catalogue(1);
		expect(page).toStrictEqual({ items: [firstRow], nextCursor: firstRow.id });
		expect([
			await writer.catalogue(1, page.nextCursor),
			await writer.catalogue(2, page.nextCursor, "inclusive"),
			await writer.catalogue(1, secondRow.id, "inclusive", "backward"),
			await writer.catalogue(1, secondRow.id, "exclusive", "backward"),
		]).toStrictEqual([
			{ items: [secondRow] },
			{ items: rows },
			{ items: [secondRow], nextCursor: secondRow.id },
			{ items: [firstRow] },
		]);
		await expect(writer.catalogue(0)).rejects.toThrow(InputValidationError);
		await expect(writer.catalogue(1, "bad")).rejects.toThrow(InputValidationError);
	});

	it("changes the catalogue generation only when a publication or creation commits", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-catalogue-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using writer = await PublicationConnection.open(directory, identity);
		const empty = await writer.catalogueGeneration();
		const first = proposal();
		const branch = new Branch();
		await writer.reserve(first);
		await expect(writer.catalogueGeneration()).resolves.toBe(empty);
		const capture = await writer.capture(await writer.reserve(first), first.version);
		await writer.commit(capture, branch);
		const initial = await writer.catalogueGeneration();
		expect(initial).not.toBe(empty);
		branch.binding = capture.result.successorBinding;
		await writer.reserve(proposal(branch.binding));
		const next = proposal(branch.binding);
		const latest = await writer.capture(await writer.reserve(next), next.version);
		await expect(writer.catalogueGeneration()).resolves.toBe(initial);
		await writer.commit(latest, branch);
		const published = await writer.catalogueGeneration();
		expect(published).not.toBe(initial);
		const input = createProposal({
			id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
			artefactId: draftIdentifier("artefact", `artefact_${crypto.randomUUID()}`),
		});
		const created = await writer.reserveCreate(input);
		await writer.commitCreate(created, { revision: 1, signal: undefined, validate: () => true });
		await expect(writer.catalogueGeneration()).resolves.not.toBe(published);
	});

	it("pages through committed checkouts and publications for the same expected binding generation", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer, competitor, gate, capture, checkout } = await competitors(resources, "sibling");
		const current = gate.binding;
		await expect(writer.committedPredecessors(current, 1)).resolves.toStrictEqual({ items: [] });
		gate.anchor = "sibling";
		const first = await competitor.commitCheckout(checkout, gate);
		gate.anchor = "anchor";
		const second = await writer.commit(capture, gate);
		const expected = [first, second]
			.map(({ operation, origin }) => ({ operation, origin }))
			.toSorted((left, right) => operationKeyDigest(left.operation).localeCompare(operationKeyDigest(right.operation)));
		const page = await writer.committedPredecessors(current, 1);
		assert.ok(page.nextCursor !== undefined);
		expect([page.items, await writer.committedPredecessors(current, 1, page.nextCursor)]).toStrictEqual([
			expected.slice(0, 1),
			{ items: expected.slice(1) },
		]);
		const id = draftIdentifier("binding", `binding_${crypto.randomUUID()}`);
		const other = { ...current, id, feedback: { ...current.feedback, bindingId: id } };
		await expect(writer.committedPredecessors(other, 1)).resolves.toStrictEqual({ items: [] });
		await expect(writer.committedPredecessors(current, 0)).rejects.toThrow(InputValidationError);
		await expect(writer.committedPredecessors(current, 1, "bad")).rejects.toThrow(InputValidationError);
	});

	it("pages committed binding changes without returning inventories or pending and failed operations", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer, gate, prior, capture, checkout } = await competitors(resources);
		await writer.fail(capture, "conflict");
		await writer.reserve(proposal(gate.binding));
		const next = await writer.commitCheckout(checkout, gate);
		const expected = [
			{
				kind: prior.kind,
				operation: prior.operation,
				origin: prior.origin,
				expected: prior.binding,
				binding: prior.result.successorBinding,
			},
			{
				kind: next.kind,
				operation: next.operation,
				origin: next.origin,
				expected: next.expectedBinding,
				binding: next.result.binding,
			},
		].toSorted((left, right) => operationKeyDigest(left.operation).localeCompare(operationKeyDigest(right.operation)));
		const first = await writer.bindingChanges("session", 1);
		assert.ok(first.nextCursor !== undefined);
		expect([
			first.items,
			await writer.bindingChanges("session", 1, first.nextCursor),
			await writer.bindingChanges("other", 1),
		]).toStrictEqual([expected.slice(0, 1), { items: expected.slice(1) }, { items: [] }]);
	});

	it("finds a committed creation only in its original session and binding", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer } = await competitors(resources);
		const input = createProposal({
			id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
			artefactId: draftIdentifier("artefact", `artefact_${crypto.randomUUID()}`),
		});
		const reserved = await writer.reserveCreate(input);
		const { id } = input.result.binding;
		await expect(writer.bindingCreation("session", id)).resolves.toBeUndefined();
		const created = await writer.commitCreate(reserved, { revision: 1, signal: undefined, validate: () => true });
		expect([
			await writer.bindingCreation("session", id),
			await writer.bindingCreation("other", id),
			await writer.bindingCreation("session", binding.id),
		]).toStrictEqual([created, undefined, undefined]);
	});

	it("pages mixed receipts by operation digest and counts their UTF-8 bytes", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer, prior, capture, checkout } = await competitors(resources, "café");
		const input = createProposal({
			id: draftIdentifier("binding", `binding_${crypto.randomUUID()}`),
			artefactId: draftIdentifier("artefact", `artefact_${crypto.randomUUID()}`),
		});
		const creation = await writer.reserveCreate({
			...input,
			operation: { ...input.operation, consumerId: "other" },
			origin: { ...input.origin, consumerId: "other" },
		});
		const expected = [prior, capture, checkout, creation]
			.toSorted((left, right) => operationKeyDigest(left.operation).localeCompare(operationKeyDigest(right.operation)))
			.map((record) => ({ record, bytes: Buffer.byteLength(JSON.stringify(record)) }));
		const first = await writer.receipts(2);
		const last = expected.at(1);
		assert.ok(last);
		expect(first).toStrictEqual({ items: expected.slice(0, 2), nextCursor: operationKeyDigest(last.record.operation) });
		await expect(writer.receipts(2, first.nextCursor)).resolves.toStrictEqual({ items: expected.slice(2) });
		await expect(writer.receipts(4, undefined, operationScope)).resolves.toStrictEqual({
			items: expected.filter(({ record }) => record.kind !== "create"),
		});
		await expect(writer.receipts(4, undefined, { sessionId: "session" })).resolves.toStrictEqual({ items: expected });
		await expect(writer.receipts(4, undefined, { sessionId: "other" })).resolves.toStrictEqual({
			items: [],
		});
	});

	it("rejects invalid receipt page bounds", async () => {
		await using resources = new AsyncDisposableStack();
		const root = await admittedStore(resources);
		await expect(root.run((scope) => root.publications(scope).receipts(-1))).rejects.toThrow(InputValidationError);
		await expect(root.run((scope) => root.publications(scope).receipts(101))).rejects.toThrow(InputValidationError);
		await expect(root.run((scope) => root.publications(scope).receipts(1, "invalid"))).rejects.toThrow(
			InputValidationError,
		);
	});

	it("returns the first committed reference and rejects invalid history requests", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer, prior } = await competitors(resources);
		const { version } = prior.result;
		const { ref } = version;
		await expect(writer.publishedReference(ref)).resolves.toStrictEqual({
			version,
			publication: { operation: prior.operation, requestDigest: prior.requestDigest, ref },
			initialArtefact: prior.initialArtefact,
			head: ref,
			previousRef: undefined,
		});
		await expect(writer.earlierReferences(ref.artefactId, ref.version, 1)).resolves.toStrictEqual([ref]);
		await expect(writer.earlierReferences(ref.artefactId, ref.version, -1)).rejects.toThrow(InputValidationError);
		const hidden = Object.defineProperty({ ...ref }, "extra", { value: true });
		await expect(writer.publishedReference(hidden)).rejects.toThrow(InputValidationError);
		await expect(writer.claim(hidden)).rejects.toThrow(InputValidationError);
	});

	it("refuses a hidden branch anchor before sending a checkout to the worker", async () => {
		await using resources = new AsyncDisposableStack();
		const { competitor, gate, checkout } = await competitors(resources);
		const input = checkoutProposal(checkout.expectedBinding);
		const origin = Object.defineProperty({ ...input.origin }, "anchorEntryId", { enumerable: false });
		const hidden = { ...input, origin };
		await expect(competitor.reserveCheckout(hidden)).rejects.toThrow(StorageRecordError);
		await expect(competitor.commitCheckout(hidden, gate)).rejects.toThrow(StorageRecordError);
		await expect(competitor.read(input.operation)).resolves.toBeUndefined();
	});

	it("refuses a checkout after a publication commits before Pi records it", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer, competitor, gate, capture, checkout } = await competitors(resources);
		await writer.commit(capture, gate);
		await expect(competitor.commitCheckout(checkout, gate)).rejects.toStrictEqual(
			new BindingCheckoutConflictError("binding"),
		);
		await expect(competitor.read(checkout.operation)).resolves.toStrictEqual(checkout);
	});

	it("refuses a publication after a checkout commits before Pi records it", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer, competitor, gate, prior, capture, checkout } = await competitors(resources);
		const before = await writer.operations(operationScope, { limit: 1 });
		assert.ok(before.nextCursor !== undefined);
		const after = { limit: 1, cursor: before.nextCursor };
		const rest = await writer.operations(operationScope, after);
		const result = await competitor.commitCheckout(checkout, gate);
		await competitor.close();
		await expect(writer.commit(capture, gate)).rejects.toStrictEqual(new PublicationConflictError("generation"));
		expect([
			await writer.read(capture.operation),
			await writer.head(binding.artefactId),
			await writer.versions({ artefactId: binding.artefactId }),
			await writer.operations(operationScope, after),
		]).toStrictEqual([capture, prior.result.version, { items: [prior.result.version] }, rest]);
		gate.active = false;
		await expect(writer.commitCheckout(checkout, gate)).resolves.toStrictEqual({ ...checkout, state: "committed" });
		await expect(writer.reserveCheckout(checkout)).resolves.toStrictEqual(result);
	});

	it("checks the checkout workspace and allows an advance on a sibling branch", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer, competitor, gate, capture, checkout } = await competitors(resources, "sibling");
		const second = await writer.commit(capture, gate);
		gate.anchor = "sibling";
		await expect(competitor.commitCheckout(checkout, checkoutAuthority(gate, "other"))).rejects.toStrictEqual(
			new BindingCheckoutConflictError("binding"),
		);
		await expect(competitor.commitCheckout(checkout, checkoutAuthority(gate, "workspace"))).resolves.toStrictEqual({
			...checkout,
			state: "committed",
		});
		await expect(writer.head(binding.artefactId)).resolves.toStrictEqual(second.result.version);
	});

	it("stops checking committed siblings at the first eligible predecessor", async () => {
		await using resources = new AsyncDisposableStack();
		const { writer, competitor, gate, capture, checkout } = await competitors(resources, "sibling");
		gate.anchor = "sibling";
		const first = await competitor.commitCheckout(checkout, gate);
		gate.anchor = "anchor";
		const second = await writer.commit(capture, gate);
		const current = await writer.reserveCheckout(checkoutProposal(gate.binding));
		const observed: CommittedPredecessor[] = [];
		await expect(
			writer.commitCheckout(current, {
				...checkoutAuthority(gate, "workspace"),
				eligible(candidate) {
					observed.push(candidate);
					return true;
				},
			}),
		).rejects.toStrictEqual(new BindingCheckoutConflictError("binding"));
		expect(observed).toStrictEqual(
			expect.toBeOneOf([first, second].map(({ operation, origin }) => [{ operation, origin }])),
		);
		await expect(writer.read(current.operation)).resolves.toStrictEqual(current);
	});

	it("recovers pending registry attempts and preserves the recorded receipt on replay", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		const input = proposal();
		const recordId = publicationRecordId(input.operation);
		const pending = { status: "pending", recordId, reason: "transition" } as const;
		const recorded = { status: "recorded", recordId, persistence: "session-managed" } as const;
		await using writer = await PublicationConnection.open(directory, identity);
		const capture = await writer.capture(await writer.reserve(input), input.version);
		const gate = new Branch();
		const committed = await writer.commit(capture, gate);
		await writer.recordRegistry(committed, pending);
		await writer.close();

		await using recovery = await PublicationConnection.open(directory, identity);
		await expect(recovery.reserve(input)).resolves.toStrictEqual({ ...committed, registry: pending });
		const completed = { ...committed, registry: recorded };
		await expect(recovery.recordRegistry(committed, recorded)).resolves.toStrictEqual(completed);
		await recovery.close();

		await using reader = await PublicationConnection.open(directory, identity);
		await expect(reader.recordRegistry(committed, pending)).resolves.toStrictEqual(completed);
		await expect(reader.commit(capture, gate)).resolves.toStrictEqual(completed);
		const { version, successorBinding } = committed.result;
		await expect(reader.operations(operationScope, {})).resolves.toStrictEqual({
			items: [
				{
					...expectedOperation(committed),
					status: "committed",
					result: committed.result,
					receipt: { operationId: input.operation.operationId, binding: successorBinding, version, registry: recorded },
				},
			],
		});
	});

	it.each([
		[{ cursor: "{}" }, PublicationCursorError],
		[{ limit: 101 }, InputValidationError],
		[{ status: "reserved" }, InputValidationError],
	] as const)("rejects invalid operation filters %j", async (filter, error) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using store = await PublicationConnection.open(directory, identity);
		await expect(store.operations(operationScope, filter)).rejects.toThrow(error);
	});

	it("rejects hidden fields and accessors before sending page requests to the worker", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using store = await PublicationConnection.open(directory, identity);
		const filter = Object.defineProperty({}, "status", { value: "pending" });
		await expect(store.operations(operationScope, filter)).rejects.toThrow(InputValidationError);
		const scope = {
			...operationScope,
			get sessionId() {
				throw new Error("Unexpected getter");
			},
		};
		await expect(store.operations(scope, {})).rejects.toThrow(InputValidationError);
		const versions = Object.defineProperty({ artefactId: binding.artefactId }, "limit", { value: 1 });
		await expect(store.versions(versions)).rejects.toThrow(InputValidationError);
	});

	it("pages within one scope and rejects cursors after a change to the filter, scope or records", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using store = await PublicationConnection.open(directory, identity);
		const initial = proposal();
		const first = await store.reserve(initial);
		const second = await store.reserve(proposal());
		const expected = [first, second]
			.map((record) => expectedPending(record))
			.toSorted((left, right) => left.recordId.localeCompare(right.recordId));
		const page = await store.operations(operationScope, { status: "pending", limit: 1 });
		const cursor = page.nextCursor;
		assert.ok(cursor !== undefined);
		expect(page.items).toStrictEqual(expected.slice(0, 1));
		const filter = { status: "pending", cursor };
		await expect(store.operations(operationScope, { cursor })).rejects.toThrow(PublicationCursorError);
		const other = { ...operationScope, consumerId: "other" };
		const input = proposal();
		await store.reserve({
			...input,
			operation: { ...input.operation, ...other },
			origin: { ...input.origin, ...other },
		});
		await expect(store.operations(other, filter)).rejects.toThrow(PublicationCursorError);
		await expect(store.operations(operationScope, filter)).resolves.toStrictEqual({ items: expected.slice(1) });
		await store.capture(first, initial.version);
		await expect(store.operations(operationScope, filter)).rejects.toThrow(PublicationCursorError);
	});

	it.each([
		["UPDATE", "IMMEDIATE"],
		["COMMIT", "DEFERRED"],
	] as const)("preserves the head conflict when SQLite rejects the receipt at %s", async (_, timing) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using writer = await PublicationConnection.open(directory, identity);
		const input = proposal();
		const capture = await writer.capture(await writer.reserve(input), input.version);
		const winner = proposal();
		const gate = new Branch();
		const committed = await writer.commit(await writer.capture(await writer.reserve(winner), winner.version), gate);
		const path = join(scratch.path, "artefacts.sqlite");
		{
			using database = new DatabaseSync(path);
			database.exec(`
				CREATE TABLE rejected_receipt (store_id TEXT REFERENCES store(id) DEFERRABLE INITIALLY ${timing});
				CREATE TRIGGER reject_failure AFTER UPDATE ON operation WHEN NEW.state = 'failed'
				BEGIN
					INSERT INTO rejected_receipt VALUES ('missing');
				END;
			`);
		}
		const failure: unknown = await writer.commit(capture, gate).catch((error: unknown) => error);
		assert.ok(failure instanceof PublicationFailurePersistenceError);
		const errors: readonly unknown[] = failure.errors;
		const [primary, secondary] = errors;
		assert.ok(primary instanceof PublicationConflictError);
		assert.ok(secondary instanceof StorageIoError);
		expect(failure.cause).toBe(primary);
		expect({ kind: primary.kind, path: secondary.path, errors }).toStrictEqual({
			kind: "head",
			path,
			errors: [primary, secondary],
		});
		expect([await writer.read(input.operation), await writer.head(binding.artefactId)]).toStrictEqual([
			capture,
			committed.result.version,
		]);
	});

	it("checks Pi authority on the host and drains an admitted commit before shutdown", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		const input = proposal();
		const gate = new Branch();
		const inventory = { sha256: input.version.sha256, files: input.version.files };
		await using writer = await PublicationConnection.open(directory, identity);
		const reserved = await writer.reserve(input);
		const capture = await writer.capture(reserved, inventory);
		gate.active = false;
		await expect(writer.commit(capture, gate)).rejects.toStrictEqual(new PublicationConflictError("generation"));
		gate.active = true;
		const pending = writer.commit(capture, gate);
		await writer.close();
		const receipt = await pending;
		await using reader = await PublicationConnection.open(directory, identity);
		await expect(
			Promise.all([
				reader.reserve(input),
				reader.version(receipt.result.version.ref),
				reader.versions({ artefactId: binding.artefactId }),
			]),
		).resolves.toStrictEqual([receipt, receipt.result.version, { items: [receipt.result.version] }]);
	});

	it("refuses a store switched to WAL before opening or during a session", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using store = await PublicationConnection.open(directory, identity);
		const input = proposal();
		const capture = await store.capture(await store.reserve(input), input.version);
		{
			using other = new DatabaseSync(join(scratch.path, "artefacts.sqlite"));
			expect(other.prepare("PRAGMA journal_mode=WAL").get()?.["journal_mode"]).toBe("wal");
		}
		await expect(store.commit(capture, new Branch())).rejects.toThrow(StorageRecordError);
		await store.close();
		await expect(PublicationConnection.open(directory, identity)).rejects.toThrow(StorageRecordError);
	});

	it("excludes readers before final approval and keeps the original branch after approval", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using store = await PublicationConnection.open(directory, identity);
		using reader = new DatabaseSync(join(scratch.path, "artefacts.sqlite"), { readOnly: true, timeout: 0 });
		const input = proposal();
		const capture = await store.capture(await store.reserve(input), input.version);
		const gate = new Branch();
		const receipt = await store.commit(capture, {
			signal: gate.signal,
			get revision() {
				return gate.revision;
			},
			eligible: (candidate) => gate.eligible(candidate),
			validate(origin) {
				expect(() => reader.prepare("SELECT count(*) FROM publication").get()).toThrow(
					expect.objectContaining({ errcode: 5 }),
				);
				queueMicrotask(() => {
					gate.anchor = "other";
					gate.revision += 1;
				});
				return gate.validate(origin);
			},
		});
		expect([gate.anchor, receipt.origin, await store.read(input.operation)]).toStrictEqual([
			"other",
			input.origin,
			receipt,
		]);
	});

	it("honours caller cancellation before approval even while the branch remains active", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using store = await PublicationConnection.open(directory, identity);
		const input = proposal();
		const capture = await store.capture(await store.reserve(input), input.version);
		const gate = new Branch();
		const pending = store.commit(capture, gate);
		const reason = new Error("Caller cancelled");
		gate.controller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		await expect(store.read(input.operation)).resolves.toStrictEqual(capture);
	});

	it("rejects navigation while checking a competing branch", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using store = await PublicationConnection.open(directory, identity);
		const first = proposal();
		const gate = new Branch();
		const prior = await store.commit(await store.capture(await store.reserve(first), first.version), gate);
		const input = proposal(binding, prior.result.version.ref.version);
		const capture = await store.capture(await store.reserve(input), input.version);
		await expect(
			store.commit(capture, {
				signal: gate.signal,
				get revision() {
					return gate.revision;
				},
				eligible() {
					queueMicrotask(() => {
						gate.revision += 1;
					});
					return false;
				},
				validate: (origin) => gate.validate(origin),
			}),
		).rejects.toStrictEqual(new PublicationConflictError("generation"));
		await expect(store.read(input.operation)).resolves.toStrictEqual(capture);
	});

	it("finishes all SQLite sidecar checks before reporting an unsafe database", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		const journal = join(scratch.path, "artefacts.sqlite-journal");
		const wal = join(scratch.path, "artefacts.sqlite-wal");
		await symlink("missing", journal);
		await symlink("missing", wal);
		const [result] = await Promise.allSettled([PublicationConnection.open(directory, identity)]);
		assert.equal(result?.status, "rejected");
		assert.ok(result.reason instanceof AggregateError);
		expect(new Set(result.reason.errors)).toStrictEqual(
			new Set([new UnsafeStoreEntryError(journal), new UnsafeStoreEntryError(wal)]),
		);
		await expect(directory.file("artefacts.sqlite")).resolves.toBeUndefined();
	});

	it("rejects an aliased lock before creating the publication database", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await symlink("missing", join(scratch.path, "artefacts.sqlite.lock"));
		await expect(PublicationConnection.open(directory, identity).then((store) => store.close())).rejects.toThrow(
			UnsafeStoreEntryError,
		);
		await expect(directory.file("artefacts.sqlite")).resolves.toBeUndefined();
	});

	it("refuses a replacement database lock between inspection and acquisition", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const lock = join(scratch.path, "artefacts.sqlite.lock");
		await writeFile(lock, "", { flag: "wx", mode: 0o600 });
		const directory = await ManagedDirectory.admit(scratch.path);
		const native = new KernelLocks();
		const locks: KernelLockProvider = {
			probe: (path) => native.probe(path),
			async acquire(path, options) {
				await rename(lock, `${lock}.prior`);
				await writeFile(lock, "", { flag: "wx", mode: 0o600 });
				return native.acquire(path, options);
			},
		};
		const opening = PublicationConnection.open(directory, identity, DEFAULT_FILE_INPUT_LIMITS, locks);
		await expect(opening.then((store) => store.close())).rejects.toStrictEqual(new UnsafeStoreEntryError(lock));
		await expect(native.probe(lock)).resolves.toBe("free");
		await expect(directory.file("artefacts.sqlite")).resolves.toBeUndefined();
	});

	it("reserves one number for the same request from two concurrent connections", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using connections = new AsyncDisposableStack();
		const open = async () => connections.use(await PublicationConnection.open(directory, identity));
		const [first, second] = await Promise.all([open(), open()]);
		const input = proposal();
		const [left, right] = await Promise.all([first.reserve(input), second.reserve(input)]);
		expect(right).toStrictEqual(left);
		const different = await second.reserve(proposal());
		expect([left.result.version.ref.version, different.result.version.ref.version]).toStrictEqual([1, 2]);
	});

	it("reports the exact file limit through the worker", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using store = await PublicationConnection.open(directory, identity);
		const input = proposal();
		const pending = await store.reserve(input);
		const files = Array.from({ length: 201 }, () => input.version.files).flat();
		await expect(store.capture(pending, { sha256: input.version.sha256, files })).rejects.toStrictEqual(
			new InputLimitError("files", 200, 201),
		);
	});

	it("preserves a host failure, rolls back, and releases the writer for the next operation", async () => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-worker-"));
		const directory = await ManagedDirectory.admit(scratch.path);
		await using store = await PublicationConnection.open(directory, identity);
		const input = proposal();
		const pending = await store.reserve(input);
		const capture = await store.capture(pending, { sha256: input.version.sha256, files: input.version.files });
		const error = new Error("Branch unavailable");
		const gate = new Branch();
		await expect(
			store.commit(capture, {
				revision: gate.revision,
				signal: gate.signal,
				eligible: (candidate) => gate.eligible(candidate),
				validate: () => {
					throw error;
				},
			}),
		).rejects.toBe(error);
		expect([await store.read(input.operation), await store.head(binding.artefactId)]).toStrictEqual([
			capture,
			undefined,
		]);
		const retried = await store.commit(capture, gate);
		await expect(store.head(binding.artefactId)).resolves.toStrictEqual(retried.result.version);
	});
});
