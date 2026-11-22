import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingReceipt, Scope } from "../../src/api/types.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { OFFLINE_LIBRARY_ENTRYPOINTS } from "../../src/offline-libraries/assets.ts";
import { AuthoringAdmissionError, AuthoringService } from "../../src/service/authoring-service.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { LockCancelledError, StorageIoError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_LIBRARY_BUNDLE_LIMITS, LibraryBundleEvidenceError } from "../../src/storage/library-bundles.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { withReferenceStore } from "../storage/retained-reference-fixtures.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];
async function fixture(storageRoot?: string, locks?: KernelLockProvider) {
	let library = "£";
	const host = await authoringRuntimeFixture({
		...(storageRoot === undefined ? {} : { storageRoot }),
		...(locks === undefined ? {} : { store: { locks } }),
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
	const publish = (receipt: BindingReceipt, text: string, base_version?: number) =>
		client.publish(
			{
				bindingId: receipt.binding.id,
				expectedBindingGeneration: receipt.binding.generation,
				...(base_version === undefined ? {} : { base_version }),
				title: "Published",
				versionDescription: "Usage publication",
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text } }] },
			},
			{ operationId: newOperationId() },
		);
	const expected = (
		scope: Scope,
		versionCount: number,
		declaredPayloadBytes: number,
		checkedLibraryBundleBytes = 0,
		draftCount = 0,
		checkedDraftPayloadBytes = 0,
	) => ({
		label: "Artefact content usage",
		draftCount,
		checkedDraftPayloadBytes,
		scope,
		origin: { sessionId: host.runtime.session.sessionManager.getSessionId(), workspaceId: "workspace" },
		versionCount,
		declaredPayloadBytes,
		checkedLibraryBundleBytes,
	});
	return {
		host,
		client,
		root,
		create,
		publish,
		expected,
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
			return {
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

describe("released Pi published content usage", () => {
	afterEach(async () => {
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it("counts all manifest-listed payloads and each distinct referenced library bundle within the scope", async () => {
		const source = await fixture();
		await expect(source.client.publishedContentUsage({ scope: "session" })).resolves.toStrictEqual(
			source.expected("session", 0, 0),
		);
		const first = await source.publish(await source.create(), "<h1>£</h1>");
		source.changeLibrary("newer");
		const second = await source.publish(first, "<h1>Later</h1>", 1);
		await source.create();
		await mkdir(join(source.root.paths.libraries, "0".repeat(64)), { mode: 0o700 });
		const target = await fixture(source.root.path);
		await target.client.attach(
			{ mode: "reference", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		// REFERENCE does not transfer the published version, but creates its own editable draft.
		await expect(target.client.publishedContentUsage({ scope: "session" })).resolves.toStrictEqual(
			target.expected("session", 0, 0, 0, 1, 11),
		);
		const copy = await target.client.attach(
			{ mode: "copy", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		// COPY adds another draft but no manifest-listed version until it is published.
		await expect(target.client.publishedContentUsage({ scope: "session" })).resolves.toStrictEqual(
			target.expected("session", 0, 0, 0, 2, 22),
		);
		await target.publish(copy, "<h1>£</h1>");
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
		}).toStrictEqual({
			source: source.expected("session", 2, 25, 7, 2, 11),
			target: target.expected("session", 1, 11, 2, 2, 22),
			workspace: target.expected("workspace", 3, 36, 7, 4, 33),
			global: target.expected("global", 3, 36, 7, 4, 33),
			appends,
			operations,
		});
		const service = new AuthoringService(source.root);
		const context = { signal: new AbortController().signal, sessionId: "other", workspaceId: "other" };
		await expect(service.publishedContentUsage(context, { scope: "workspace" })).resolves.toStrictEqual({
			...source.expected("workspace", 0, 0),
			origin: { sessionId: "other", workspaceId: "other" },
		});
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
		await target.create();
		expect({
			source: await source.client.publishedContentUsage({ scope: "session" }),
			target: await target.client.publishedContentUsage({ scope: "session" }),
			workspace: await target.client.publishedContentUsage({ scope: "workspace" }),
			global: await target.client.publishedContentUsage({ scope: "global" }),
		}).toStrictEqual({
			source: source.expected("session", 0, 0, 0, 2, 13),
			target: target.expected("session", 0, 0, 0, 1),
			workspace: target.expected("workspace", 0, 0, 0, 2, 5),
			global: target.expected("global", 0, 0, 0, 3, 13),
		});
		await rm(join(input.binding.draft.directory, "assets", "data.bin"));
		await writeFile(join(input.binding.draft.directory, "index.html"), "later!");
		await expect(source.client.publishedContentUsage({ scope: "workspace" })).resolves.toStrictEqual(
			source.expected("workspace", 0, 0, 0, 2, 6),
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

	it("recognises manifest commitment while the journal remains reserved without repairing or appending", async () => {
		const { host, client, root, create, publish, expected } = await fixture();
		const publication = await publish(await create(), "<h1>£</h1>");
		const path = root.operationPaths({
			storageId: root.identity.storageId,
			sessionId: host.runtime.session.sessionManager.getSessionId(),
			consumerId: "usage-consumer",
			operationId: publication.operationId,
		}).record;
		const record = await jsonObject(path);
		const reserved = JSON.stringify({ ...record, state: "reserved" });
		await writeFile(path, reserved);
		const appends = [...host.appendCalls];
		await expect(client.publishedContentUsage({ scope: "global" })).resolves.toStrictEqual(
			expected("global", 1, 11, 2, 1),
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
		{ kind: "draft", otherKind: "library" },
		{ kind: "library", otherKind: "draft" },
	] as const)(
		"drains a cancelled $kind check before releasing its lock and store lease, outside the other fences",
		async ({ kind, otherKind }) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { locks, pause } = pauseUsageLock(entered.resolve, release.promise);
			const { host, client, root, create, publish } = await fixture(undefined, locks);
			const published = await publish(await create(), "first");
			assert.ok(published.binding.draft);
			const operationsLock = join(root.paths.locks, "operations.lock");
			const paths = {
				draft: join(root.paths.locks, `draft-${published.binding.draft.id}.lock`),
				library: join(root.paths.locks, `library-${published.version.libraryBundleId}.lock`),
			};
			const active = paths[kind];
			const other = paths[otherKind];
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
						locks.probe(operationsLock),
						locks.probe(other),
						locks.probe(active),
						probeRuntimeLease(root.paths.leases, root.leaseId),
					]),
				).resolves.toStrictEqual(["free", "free", "held", "held"]);
			} finally {
				release.resolve();
				await close;
			}
			await expect(pending).rejects.toBeInstanceOf(LockCancelledError);
			await expect(
				Promise.all([locks.probe(active), probeRuntimeLease(root.paths.leases, root.leaseId)]),
			).resolves.toStrictEqual(["free", "free"]);
		},
	);

	it("does not create an operations lock for an empty store", async () => {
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
			});
			await expect(readdir(root.paths.locks)).resolves.toStrictEqual([]);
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
		const { root } = await fixture();
		const service = new AuthoringService(root, { operationLimits: { entries: 1, recordBytes: 1_048_576 } });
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
