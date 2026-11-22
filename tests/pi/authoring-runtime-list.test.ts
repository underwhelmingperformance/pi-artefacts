import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { constants } from "node:fs";
import { mkdir, open, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { ArtefactSummary, BindingReceipt } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { AuthoringAdmissionError, AuthoringService } from "../../src/service/authoring-service.ts";
import { CatalogueCursorError } from "../../src/storage/artefact-catalogue.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { HeadTextLimitError } from "../../src/storage/catalogue-head-text.ts";
import { LockCancelledError, StorageIoError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_LIBRARY_BUNDLE_LIMITS, LibraryBundleEvidenceError } from "../../src/storage/library-bundles.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];
const releases: (() => void)[] = [];
function barrier() {
	const deferred = Promise.withResolvers<void>();
	releases.push(() => {
		deferred.resolve();
	});
	return deferred;
}
async function fixture(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const host = await authoringRuntimeFixture(options);
	fixtures.push(host);
	host.runtime.session.sessionManager.appendCustomEntry("Catalogue anchor", {});
	const client = host.active().connect("catalogue-consumer");
	const [root] = host.roots;
	assert.ok(root);
	const create = (title: string, description = "Description") =>
		client.create({ format: "html", title, description, feedback: "consumer" }, { operationId: newOperationId() });
	const publish = (
		receipt: BindingReceipt,
		base_version?: number,
		title = "Published title",
		text = "<h1>Content</h1>",
	) =>
		client.publish(
			{
				bindingId: receipt.binding.id,
				expectedBindingGeneration: receipt.binding.generation,
				...(base_version === undefined ? {} : { base_version }),
				title,
				versionDescription: "Publication",
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text } }] },
			},
			{ operationId: newOperationId() },
		);
	const summary = (receipt: BindingReceipt, title: string): ArtefactSummary => ({
		id: receipt.binding.artefactId,
		format: "html",
		title,
		description: "Description",
		workspaceId: "workspace",
		sessionId: host.runtime.session.sessionManager.getSessionId(),
		versionCount: 0,
	});
	return { host, client, root, create, publish, summary };
}
const ordered = (items: readonly ArtefactSummary[]) =>
	items.toSorted((first, second) => first.id.localeCompare(second.id));

describe("released Pi authoring artefact catalogue", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		vi.restoreAllMocks();
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it("lists committed unpublished creates and copies once, using canonical heads rather than reference selections", async () => {
		const { host, client, create, publish, summary } = await fixture();
		await expect(client.list({ scope: "global" })).resolves.toStrictEqual({ items: [] });
		const created = await create("Original");
		const unpublished = await create("Unpublished");
		const first = await publish(created);
		const second = await publish(first, 1, "Latest title");
		await client.attach(
			{ mode: "reference", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const copy = await client.attach(
			{ mode: "copy", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const appends = host.appendCalls.length;
		const bindings = vi.spyOn(host.service(), "bindings");
		const expected = ordered([
			{ ...summary(created, "Latest title"), head: second.version.ref, versionCount: 2 },
			summary(unpublished, "Unpublished"),
			summary(copy, "Published title"),
		]);
		const page = await client.list({ scope: "session", limit: 1 });
		assert.ok(page.nextCursor !== undefined);
		expect(page).toStrictEqual({ items: expected.slice(0, 1), nextCursor: page.nextCursor });
		await expect(client.list({ scope: "session", cursor: page.nextCursor, limit: 100 })).resolves.toStrictEqual({
			items: expected.slice(1),
		});
		const [item] = page.items;
		assert.ok(item);
		Object.assign(item, { title: "Mutated" });
		await expect(client.list({ scope: "global" })).resolves.toStrictEqual({ items: expected });
		expect([bindings.mock.calls, host.appendCalls.length]).toStrictEqual([[], appends]);
	});

	it("filters closed provenance scopes and case-insensitive metadata queries without granting branch authority", async () => {
		const { client, root, create, summary } = await fixture();
		const created = await create("Needle");
		const service = new AuthoringService(root);
		const context = {
			signal: new AbortController().signal,
			sessionId: "other-session",
			workspaceId: "other-workspace",
		};
		await expect(service.list(context, { scope: "session" })).resolves.toStrictEqual({ items: [] });
		await expect(service.list(context, { scope: "workspace" })).resolves.toStrictEqual({ items: [] });
		await expect(
			service.list({ ...context, workspaceId: "workspace" }, { scope: "workspace", query: "NEEDLE" }),
		).resolves.toStrictEqual({ items: [summary(created, "Needle")] });
		await expect(service.list(context, { scope: "global", query: "description" })).resolves.toStrictEqual({
			items: [summary(created, "Needle")],
		});
		await expect(client.list({ scope: "global", query: "not found" })).resolves.toStrictEqual({ items: [] });
	});

	it("owns input and options before asynchronous admission and rejects closed malformed inputs", async () => {
		const { client, create, summary } = await fixture();
		const created = await create("Owned");
		const input = { scope: "global", query: "Owned", limit: 1 };
		const options = { signal: new AbortController().signal };
		const pending = client.list(input, options);
		Object.assign(input, { scope: "invalid", query: "missing", limit: 0 });
		options.signal = AbortSignal.abort();
		await expect(pending).resolves.toStrictEqual({ items: [summary(created, "Owned")] });
		for (const invalid of [
			undefined,
			{},
			{ scope: "invalid" },
			{ scope: "global", extra: true },
			{ scope: "global", query: undefined },
			{ scope: "global", query: "\uD800" },
			{ scope: "global", limit: undefined },
			{ scope: "global", limit: 0 },
			{ scope: "global", limit: 101 },
		]) {
			expect(() => client.list(invalid)).toThrow(InputValidationError);
		}
		for (const invalid of [{ signal: undefined }, { signal: {} }, { extra: true }, []]) {
			expect(() => client.list({ scope: "global" }, invalid)).toThrow(InputValidationError);
		}
	});

	it("keeps reference provenance with the source and gives a copy the copying session's provenance", async () => {
		const source = await fixture();
		const created = await source.create("Original");
		const published = await source.publish(created);
		const target = await fixture({ storageRoot: source.root.path });
		await target.client.attach(
			{ mode: "reference", ref: published.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		await expect(target.client.list({ scope: "session" })).resolves.toStrictEqual({ items: [] });
		const copy = await target.client.attach(
			{ mode: "copy", ref: published.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		await expect(target.client.list({ scope: "session" })).resolves.toStrictEqual({
			items: [target.summary(copy, "Published title")],
		});
		await expect(target.client.list({ scope: "global" })).resolves.toStrictEqual({
			items: ordered([
				{ ...source.summary(created, "Published title"), head: published.version.ref, versionCount: 1 },
				target.summary(copy, "Published title"),
			]),
		});
	});

	it("binds cursors to exact scope, query, provenance, storage and inventory generation", async () => {
		const { client, root, create } = await fixture();
		await create("First");
		await create("Second");
		const page = await client.list({ scope: "session", limit: 1 });
		assert.ok(page.nextCursor !== undefined);
		for (const cursor of [undefined, "invalid", "x".repeat(1025), "{}"]) {
			expect(() => client.list({ scope: "session", cursor })).toThrow(CatalogueCursorError);
		}
		expect(() => client.list({ scope: "workspace", cursor: page.nextCursor })).toThrow(CatalogueCursorError);
		expect(() => client.list({ scope: "session", query: "First", cursor: page.nextCursor })).toThrow(
			CatalogueCursorError,
		);
		const other = await fixture();
		expect(() => other.client.list({ scope: "session", cursor: page.nextCursor })).toThrow(CatalogueCursorError);
		const service = new AuthoringService(root);
		expect(() =>
			service.list(
				{ signal: new AbortController().signal, sessionId: "other", workspaceId: "workspace" },
				{ scope: "session", cursor: page.nextCursor },
			),
		).toThrow(CatalogueCursorError);
		await create("Third");
		await expect(client.list({ scope: "session", cursor: page.nextCursor })).rejects.toBeInstanceOf(
			CatalogueCursorError,
		);
	});

	it("ignores uncommitted creation reservations and empty allocation directories, but never hides corrupt operation evidence", async () => {
		const { client, root, create } = await fixture();
		const created = await create("Reserved");
		await mkdir(root.artefactPaths(created.binding.artefactId).directory, { mode: 0o700 });
		const entries = await readdir(root.paths.operations);
		const name = entries.find((entry) => entry.endsWith(".json"));
		assert.ok(name !== undefined);
		const path = join(root.paths.operations, name);
		const value = await jsonObject(path);
		await writeFile(path, JSON.stringify({ ...value, state: "reserved" }));
		await expect(client.list({ scope: "global" })).resolves.toStrictEqual({ items: [] });
		await writeFile(path, "invalid JSON");
		await expect(client.list({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it("requires committed COPY evidence and checks the copy's own provenance instead of inheriting source authority", async () => {
		const { host, client, root, create, publish, summary } = await fixture();
		const source = await create("Source");
		const published = await publish(source);
		const copy = await client.attach(
			{ mode: "copy", ref: published.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		const path = root.operationPaths({
			storageId: root.identity.storageId,
			sessionId: host.runtime.session.sessionManager.getSessionId(),
			consumerId: "catalogue-consumer",
			operationId: copy.operationId,
		}).record;
		const value = await jsonObject(path);
		await writeFile(path, JSON.stringify({ ...value, state: "reserved" }));
		await expect(client.list({ scope: "global" })).resolves.toStrictEqual({
			items: [{ ...summary(source, "Published title"), head: published.version.ref, versionCount: 1 }],
		});
		await writeFile(path, JSON.stringify({ ...value, workspaceId: "forged workspace" }));
		await expect(client.list({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it("lists canonical committed creation even while Pi registry recording remains unavailable", async () => {
		const { host, client, create, summary } = await fixture();
		host.controls.persistentAppendFailure = new Error("Registry recording is unavailable");
		const created = await create("Committed but unrecorded");
		expect(created.registry).toStrictEqual({
			status: "pending",
			recordId: created.registry.recordId,
			reason: "append-failed",
		});
		await expect(client.list({ scope: "session" })).resolves.toStrictEqual({
			items: [summary(created, "Committed but unrecorded")],
		});
	});

	it("keeps empty queries metadata-only but fails checked text search on changed payload bytes", async () => {
		const { client, root, create, publish, summary } = await fixture();
		const created = await create("Metadata");
		const publication = await publish(created);
		assert.ok(publication.binding.draft !== undefined);
		await writeFile(join(publication.binding.draft.directory, "index.html"), "Dirty draft");
		await writeFile(join(root.versionPath(publication.version.ref), "files", "index.html"), "Changed authored bytes");
		await expect(client.list({ scope: "global", query: "Changed authored bytes" })).rejects.toBeInstanceOf(
			TreeVerificationError,
		);
		await expect(client.list({ scope: "global" })).resolves.toStrictEqual({
			items: [{ ...summary(created, "Published title"), head: publication.version.ref, versionCount: 1 }],
		});
	});

	it("searches only the exact current head, retaining metadata matches without selected-version or draft leakage", async () => {
		const { client, create, publish, summary } = await fixture();
		const created = await create("Original");
		const first = await publish(created, undefined, "First", "<p>Ancient token</p>");
		await expect(client.list({ scope: "session", query: " ANCIENT  token " })).resolves.toStrictEqual({
			items: [{ ...summary(created, "First"), head: first.version.ref, versionCount: 1 }],
		});
		const second = await publish(first, 1, "Live metadata", "<p>Current &amp; BODY</p><script>secret</script>");
		await client.attach(
			{ mode: "reference", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		assert.ok(second.binding.draft);
		await writeFile(join(second.binding.draft.directory, "index.html"), "private draft");
		await Promise.all(
			["current & body", "LIVE   metadata"].map(async (query) => {
				await expect(client.list({ scope: "session", query })).resolves.toStrictEqual({
					items: [{ ...summary(created, "Live metadata"), head: second.version.ref, versionCount: 2 }],
				});
			}),
		);
		await Promise.all(
			["ancient", "secret", "private draft"].map(async (query) => {
				await expect(client.list({ scope: "session", query })).resolves.toStrictEqual({ items: [] });
			}),
		);
	});

	it("invalidates a text cursor on a real head change while warm reads preserve it", async () => {
		const { client, create, publish } = await fixture();
		const first = await publish(await create("First"), undefined, "First", "<p>Shared body</p>");
		await publish(await create("Second"), undefined, "Second", "<p>Shared body</p>");
		const page = await client.list({ scope: "global", query: "shared body", limit: 1 });
		assert.ok(page.nextCursor !== undefined);
		await expect(client.list({ scope: "global", query: "shared body", limit: 1 })).resolves.toStrictEqual(page);
		await publish(first, 1, "First changed", "<p>New body</p>");
		await expect(
			client.list({ scope: "global", query: "shared body", cursor: page.nextCursor }),
		).rejects.toBeInstanceOf(CatalogueCursorError);
	});

	it("searches a head with a valid sealed bundle descriptor padded to the byte limit", async () => {
		const { client, root, create, publish, summary } = await fixture();
		const created = await create("Padded descriptor");
		const published = await publish(created);
		const seal = join(root.paths.libraries, published.version.libraryBundleId, "sealed.json");
		const descriptor = await readFile(seal, "utf8");
		await writeFile(
			seal,
			descriptor + " ".repeat(DEFAULT_LIBRARY_BUNDLE_LIMITS.descriptorBytes - Buffer.byteLength(descriptor)),
		);
		await expect(client.list({ scope: "global", query: "content" })).resolves.toStrictEqual({
			items: [{ ...summary(created, "Published title"), head: published.version.ref, versionCount: 1 }],
		});
	});

	it.each(["payload", "bundle"] as const)(
		"never masks unavailable %s evidence with a warm text cache",
		verifyUnavailableText,
	);

	it("performs no content I/O for empty queries or out-of-scope heads", async () => {
		let reads = 0;
		const { client, root, create, publish } = await fixture({
			create: {
				catalogueTextReadIo: {
					openRead: () => {
						reads += 1;
						throw new Error("No payload read expected");
					},
				},
			},
		});
		await publish(await create("Metadata"));
		await client.list({ scope: "global", query: " \n " });
		const service = new AuthoringService(root, {
			catalogueTextReadIo: {
				openRead: () => {
					reads += 1;
					throw new Error("No payload read expected");
				},
			},
		});
		await expect(
			service.list(
				{ signal: new AbortController().signal, sessionId: "other", workspaceId: "other" },
				{ scope: "session", query: "body" },
			),
		).resolves.toStrictEqual({ items: [] });
		expect(reads).toBe(0);
	});

	it("rejects oversized head HTML without returning a partial metadata match", async () => {
		const { client, create, publish } = await fixture();
		await create("Small prefix");
		await publish(await create("Large"), undefined, "Small match", "x".repeat(262_145));
		await expect(client.list({ scope: "global", query: "small", limit: 1 })).rejects.toBeInstanceOf(HeadTextLimitError);
	});

	it.each(["head", "metadata", "cancel"] as const)(
		"rechecks fenced generation and drains a paused checked read after %s",
		verifyTextSearchRace,
	);

	it("does not treat a committed publication's missing manifest as an unpublished artefact", async () => {
		const { client, root, create, publish } = await fixture();
		const publication = await publish(await create("Missing manifest"));
		await rm(root.artefactPaths(publication.binding.artefactId).manifest);
		await expect(client.list({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
		await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it("bounds both native namespace scans by the admitted operation budget", async () => {
		const { root, create } = await fixture();
		await create("First");
		const service = new AuthoringService(root, { operationLimits: { entries: 3, recordBytes: 1_048_576 } });
		const context = { signal: new AbortController().signal, sessionId: "session", workspaceId: "workspace" };
		const indexes = [0, 1, 2, 3];
		await Promise.all(
			indexes.map((index) => writeFile(join(root.paths.operations, `unknown-${index}`), "", { mode: 0o600 })),
		);
		await expect(service.list(context, { scope: "global" })).rejects.toBeInstanceOf(ManagedEntryLimitError);
		await expect(service.publishedContentUsage(context, { scope: "global" })).rejects.toBeInstanceOf(
			ManagedEntryLimitError,
		);
		await Promise.all(
			indexes.map(async (index) => {
				await rm(join(root.paths.operations, `unknown-${index}`));
				await mkdir(join(root.paths.artefacts, `artefact_00000000-0000-4000-8000-00000000000${index}`), {
					mode: 0o700,
				});
			}),
		);
		await expect(service.list(context, { scope: "global" })).rejects.toBeInstanceOf(ManagedEntryLimitError);
		await expect(service.publishedContentUsage(context, { scope: "global" })).rejects.toBeInstanceOf(
			ManagedEntryLimitError,
		);
	});

	it("fails closed for unsafe native catalogue descendants", async () => {
		const { client, root, create, publish } = await fixture();
		const publication = await publish(await create("Unsafe"));
		const path = root.artefactPaths(publication.binding.artefactId).manifest;
		const saved = `${path}.saved`;
		await writeFile(saved, await readFile(path), { mode: 0o600 });
		await rm(path);
		await symlink(saved, path);
		await expect(client.list({ scope: "global" })).rejects.toBeInstanceOf(UnsafeStoreEntryError);
		await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(UnsafeStoreEntryError);
	});

	it("uses lifetime admission without branch selection, then rejects revoked clients", async () => {
		const { host, client, create, summary } = await fixture();
		const manager = host.runtime.session.sessionManager;
		const anchor = manager.getLeafId();
		assert.ok(anchor !== null);
		const created = await create("Independent");
		manager.branch(anchor);
		await expect(client.list({ scope: "session" })).resolves.toStrictEqual({
			items: [summary(created, "Independent")],
		});
		await host.active().rebuild(true);
		expect(() => client.list({ scope: "global" })).toThrow(AuthoringAdmissionError);
	});

	it.each(["cancel", "dispose", "replace", "shutdown"] as const)(
		"drains namespace reads before lock and lease release across %s",
		async (mode) => {
			await expect(verifyCatalogueDrainage(mode, "list")).resolves.toBeUndefined();
		},
	);

	it.each(["cancel", "dispose", "replace", "shutdown"] as const)(
		"drains published content usage reads before lock and lease release across %s",
		async (mode) => {
			await expect(verifyCatalogueDrainage(mode, "publishedContentUsage")).resolves.toBeUndefined();
		},
	);

	it.each(["initial", "continuation"] as const)(
		"serialises %s catalogue pages with a normal publication's manifest commit",
		verifyPublicationRace,
	);

	it("retains the native namespace fence through the completed metadata page", verifyCatalogueFence);

	it("fails closed for corrupt manifests instead of returning a valid prefix", async () => {
		const { client, root, create, publish } = await fixture();
		await create("Valid prefix");
		const published = await publish(await create("Corrupt"));
		const path = root.artefactPaths(published.binding.artefactId).manifest;
		const value = await jsonObject(path);
		await writeFile(path, JSON.stringify({ ...value, publications: [] }));
		await expect(client.list({ scope: "global", limit: 1 })).rejects.toBeInstanceOf(StorageRecordError);
		await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});
});

async function verifyUnavailableText(kind: "payload" | "bundle") {
	const { client, root, create, publish, summary } = await fixture();
	const created = await create("Warm");
	const published = await publish(created);
	const expected = {
		items: [{ ...summary(created, "Published title"), head: published.version.ref, versionCount: 1 }],
	};
	await expect(client.list({ scope: "global", query: "content" })).resolves.toStrictEqual(expected);
	await rm(
		kind === "payload"
			? join(root.versionPath(published.version.ref), "files", "index.html")
			: join(root.paths.libraries, published.version.libraryBundleId),
		{ recursive: true },
	);
	await expect(client.list({ scope: "global", query: "content" })).rejects.toBeInstanceOf(
		kind === "payload" ? StorageIoError : LibraryBundleEvidenceError,
	);
	await expect(client.list({ scope: "global" })).resolves.toStrictEqual(expected);
}

async function verifyTextSearchRace(change: "head" | "metadata" | "cancel") {
	const entered = barrier();
	const release = barrier();
	let hold = false;
	const { client, root, create, publish, summary } = await fixture({
		create: {
			catalogueTextReadIo: {
				openRead: async (path) => {
					const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
					if (hold && path.endsWith("/files/index.html")) {
						hold = false;
						entered.resolve();
						await release.promise;
					}
					return handle;
				},
			},
		},
	});
	const created = await create("Racing");
	const first = await publish(created);
	let expected = { ...summary(created, "Published title"), head: first.version.ref, versionCount: 1 };
	const caller = new AbortController();
	hold = true;
	const pending = client.list({ scope: "global", query: "content" }, { signal: caller.signal });
	const observed = Promise.allSettled([pending]);
	await entered.promise;
	try {
		// Real common-fence mutations complete before releasing bulk I/O.
		if (change === "head") {
			const second = await publish(first, 1, "New head", "<p>Replacement</p>");
			expected = { ...summary(created, "New head"), head: second.version.ref, versionCount: 2 };
		} else if (change === "metadata") {
			await create("Nonmatching new member");
		} else {
			caller.abort();
		}
	} finally {
		release.resolve();
	}
	const [result] = await observed;
	assert.ok(result?.status === "rejected");
	expect(result.reason).toBeInstanceOf(change === "cancel" ? LockCancelledError : CatalogueCursorError);
	const pins: unknown = JSON.parse(await readFile(join(root.paths.activeUses, "pins.json"), "utf8"));
	expect(pins).toStrictEqual({ schemaVersion: 1, storageId: root.identity.storageId, revision: 2, records: [] });
	await expect(
		client.list({ scope: "global", query: change === "head" ? "replacement" : "content" }),
	).resolves.toStrictEqual({ items: [expected] });
}

async function jsonObject(path: string): Promise<object> {
	const value: unknown = JSON.parse(await readFile(path, "utf8"));
	assert.ok(typeof value === "object" && value !== null);
	return value;
}

async function verifyCatalogueDrainage(
	mode: "cancel" | "dispose" | "replace" | "shutdown",
	read: "list" | "publishedContentUsage" = "list",
) {
	const entered = barrier();
	const release = barrier();
	const native = new KernelLocks();
	let hold = false;
	const { host, client, root } = await fixture({
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: async (path, options) => {
					const lock = await native.acquire(path, options);
					return {
						...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
						close: () => lock.close(),
						run: (use, signal) =>
							lock.run(async (scope) => {
								if (hold && path.endsWith("/operations.lock") && (read === "list" || options?.existingOnly === true)) {
									hold = false;
									entered.resolve();
									await release.promise;
								}
								return use(scope);
							}, signal),
					};
				},
			},
		},
	});
	const lockPath = join(root.paths.locks, "operations.lock");
	const initialLock = await native.acquire(lockPath);
	await initialLock.close();
	await expect(client[read]({ scope: "global" }, { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(
		LockCancelledError,
	);
	const caller = new AbortController();
	hold = true;
	const pending = client[read]({ scope: "global" }, { signal: caller.signal });
	const observed = Promise.allSettled([pending]);
	await entered.promise;
	if (mode === "cancel") {
		caller.abort();
	}
	if (mode === "dispose") {
		client.dispose();
	}
	const rebuilt = Promise.allSettled([mode === "replace" ? host.active().rebuild(true) : Promise.resolve()]);
	const close = host.active().close();
	await expect(
		Promise.all([native.probe(lockPath), probeRuntimeLease(root.paths.leases, root.leaseId)]),
	).resolves.toStrictEqual(["held", "held"]);
	release.resolve();
	await close;
	await rebuilt;
	const [result] = await observed;
	assert.ok(result?.status === "rejected");
	expect(result.reason).toBeInstanceOf(LockCancelledError);
	await expect(
		Promise.all([native.probe(lockPath), probeRuntimeLease(root.paths.leases, root.leaseId)]),
	).resolves.toStrictEqual(["free", "free"]);
}

async function verifyPublicationRace(mode: "initial" | "continuation") {
	const beforeRename = barrier();
	const allowRename = barrier();
	const inventoryWaiting = barrier();
	const native = new KernelLocks();
	const { signal } = new AbortController();
	let holdRename = false;
	const { host, client, root, create, publish, summary } = await fixture({
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: (path, options) => {
					if (options?.signal === signal && path.endsWith("/operations.lock")) {
						inventoryWaiting.resolve();
					}
					return native.acquire(path, options);
				},
			},
		},
		create: {
			publication: {
				manifestIo: {
					...nodeAtomicFileIo,
					open: async (...args) => {
						const handle = await nodeAtomicFileIo.open(...args);
						return {
							...handle,
							close: async () => {
								await handle.close();
								if (holdRename) {
									holdRename = false;
									beforeRename.resolve();
									await allowRename.promise;
								}
							},
						};
					},
				},
			},
		},
	});
	const first = await create("First");
	const second = await create("Second");
	const page = await client.list({ scope: "global", limit: 1 });
	assert.ok(page.nextCursor !== undefined);
	holdRename = true;
	const publication = publish(first);
	await beforeRename.promise;
	const service = new AuthoringService(root);
	const inventory = service.list(
		{ signal, sessionId: "unused", workspaceId: "unused" },
		{
			scope: "global",
			...(mode === "continuation" ? { cursor: page.nextCursor } : {}),
		},
	);
	const observed = Promise.allSettled([inventory]);
	try {
		await expect(
			Promise.race([inventoryWaiting.promise.then(() => "waiting"), observed.then(() => "settled before rename")]),
		).resolves.toBe("waiting");
		await expect(native.probe(join(root.paths.locks, "operations.lock"))).resolves.toBe("held");
	} finally {
		allowRename.resolve();
		await publication;
		await observed;
	}
	const published = await publication;
	const cursorError: unknown = expect.any(CatalogueCursorError);
	const expected =
		mode === "continuation"
			? [{ status: "rejected", reason: cursorError }]
			: [
					{
						status: "fulfilled",
						value: {
							items: ordered([
								{ ...summary(first, "Published title"), head: published.version.ref, versionCount: 1 },
								summary(second, "Second"),
							]),
						},
					},
				];
	await expect(observed).resolves.toStrictEqual(expected);
	expect(host.diagnostics).toStrictEqual([]);
}

async function verifyCatalogueFence() {
	const pageConstructed = barrier();
	const allowRelease = barrier();
	const publicationWaiting = barrier();
	const native = new KernelLocks();
	const { signal } = new AbortController();
	let observePublication = false;
	const { root, create, publish, summary } = await fixture({
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: async (path, options) => {
					if (observePublication && path.endsWith("/operations.lock")) {
						publicationWaiting.resolve();
					}
					const lock = await native.acquire(path, options);
					return {
						...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
						close: () => lock.close(),
						run: (use, cancellation) =>
							lock.run(async (scope) => {
								const result = await use(scope);
								if (options?.signal === signal && path.endsWith("/operations.lock")) {
									pageConstructed.resolve();
									await allowRelease.promise;
								}
								return result;
							}, cancellation),
					};
				},
			},
		},
	});
	const created = await create("Fenced");
	const service = new AuthoringService(root);
	const inventory = service.list({ signal, sessionId: "unused", workspaceId: "unused" }, { scope: "global" });
	const observed = Promise.allSettled([inventory]);
	try {
		await expect(
			Promise.race([pageConstructed.promise.then(() => "fenced"), observed.then(() => "unfenced")]),
		).resolves.toBe("fenced");
		observePublication = true;
		const publication = publish(created);
		try {
			await publicationWaiting.promise;
			await expect(native.probe(join(root.paths.locks, "operations.lock"))).resolves.toBe("held");
		} finally {
			allowRelease.resolve();
			await publication;
		}
	} finally {
		allowRelease.resolve();
		await observed;
	}
	await expect(inventory).resolves.toStrictEqual({ items: [summary(created, "Fenced")] });
}
