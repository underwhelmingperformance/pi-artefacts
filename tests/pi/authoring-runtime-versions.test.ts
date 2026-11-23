import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import { fixedDataFields, InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { decodeArtefactManifest } from "../../src/domain/storage-model.ts";
import { AuthoringAdmissionError, AuthoringService } from "../../src/service/authoring-service.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { LockCancelledError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { VersionCursorError } from "../../src/storage/version-pages.ts";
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
	const manager = host.runtime.session.sessionManager;
	manager.appendCustomEntry("Versions anchor", {});
	const anchor = manager.getLeafId();
	assert.ok(anchor !== null);
	const client = host.active().connect("versions-consumer");
	const created = await client.create(
		{ format: "html", title: "Versions", description: "Description", feedback: "consumer" },
		{ operationId: newOperationId() },
	);
	const [root] = host.roots;
	assert.ok(root);
	const publish = (binding = created.binding, base_version?: number) =>
		client.publish(
			{
				bindingId: binding.id,
				expectedBindingGeneration: binding.generation,
				...(base_version === undefined ? {} : { base_version }),
				versionDescription: `Publication after ${base_version ?? 0}`,
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Version</h1>" } }] },
			},
			{ operationId: newOperationId() },
		);
	return { host, client, created, root, publish, manager, anchor };
}

describe("released Pi authoring published versions", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		vi.restoreAllMocks();
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it("returns an empty inventory for unknown and existing unpublished artefacts, including copies", async () => {
		const { client, created, publish, root } = await fixture();
		const missing = parseIdentifier("artefact", "artefact_00000000-0000-4000-8000-000000000001");
		assert.ok(missing.ok);
		await expect(client.versions({ artefactId: missing.value })).resolves.toStrictEqual({ items: [] });
		await expect(client.versions({ artefactId: created.binding.artefactId })).resolves.toStrictEqual({ items: [] });
		await mkdir(root.artefactPaths(created.binding.artefactId).directory, { mode: 0o700 });
		await expect(client.versions({ artefactId: created.binding.artefactId })).resolves.toStrictEqual({ items: [] });
		const published = await publish();
		const copy = await client.attach(
			{ mode: "copy", ref: published.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		await expect(client.versions({ artefactId: copy.binding.artefactId })).resolves.toStrictEqual({ items: [] });
	});

	it("returns detached bounded ascending pages from the complete checked manifest without recording", async () => {
		const { host, client, publish, created, root } = await fixture();
		const first = await publish();
		const second = await publish(first.binding, first.version.ref.version);
		const third = await publish(second.binding, second.version.ref.version);
		const { artefactId } = created.binding;
		const appends = host.appendCalls.length;
		const bindings = vi.spyOn(host.service(), "bindings");
		const page = await client.versions({ artefactId, limit: 1 }, {});
		assert.ok(page.nextCursor !== undefined);
		expect(page).toStrictEqual({ items: [first.version], nextCursor: page.nextCursor });
		await expect(client.versions({ artefactId, cursor: page.nextCursor, limit: 2 })).resolves.toStrictEqual({
			items: [second.version, third.version],
		});
		const [item] = page.items;
		assert.ok(item);
		Object.assign(item.ref, { version: 999 });
		assert.ok(third.binding.draft);
		await writeFile(join(third.binding.draft.directory, "index.html"), "Dirty draft");
		// The inventory does not open authored payloads or manufacture a version-addressed capability.
		await writeFile(join(root.versionPath(third.version.ref), "files", "index.html"), "Changed payload");
		await expect(client.versions({ artefactId })).resolves.toStrictEqual({
			items: [first.version, second.version, third.version],
		});
		expect(bindings).not.toHaveBeenCalled();
		expect(host.appendCalls).toHaveLength(appends);
	});

	it("shares the service with signal-only admission, without branch or mutation authority", async () => {
		const { publish, root } = await fixture();
		const published = await publish();
		const service = new AuthoringService(root);
		const context = { signal: new AbortController().signal };
		await expect(service.versions(context, { artefactId: published.version.ref.artefactId })).resolves.toStrictEqual({
			items: [published.version],
		});
		expect(() => service.versions(context, { artefactId: published.version.ref.artefactId, extra: true })).toThrow(
			InputValidationError,
		);
	});

	it("owns request fields and options before asynchronous admission", async () => {
		const { client, created, publish } = await fixture();
		const published = await publish();
		const input = { artefactId: created.binding.artefactId, limit: 1 };
		const options = { signal: new AbortController().signal };
		const pending = client.versions(input, options);
		Object.assign(input, { artefactId: "invalid", limit: 0 });
		const cancelled = new AbortController();
		cancelled.abort();
		options.signal = cancelled.signal;
		await expect(pending).resolves.toStrictEqual({ items: [published.version] });
	});

	it("rejects closed malformed requests and present-invalid optionals synchronously", async () => {
		const { client, created } = await fixture();
		const { artefactId } = created.binding;
		for (const input of [
			undefined,
			{},
			{ artefactId: "invalid" },
			{ artefactId, extra: true },
			{ artefactId, limit: undefined },
			{ artefactId, limit: 0 },
			{ artefactId, limit: 101 },
			{ artefactId, limit: 1.5 },
			{ artefactId, limit: Number.NaN },
		]) {
			expect(() => client.versions(input)).toThrow(InputValidationError);
		}
		for (const options of [{ signal: undefined }, { signal: {} }, { extra: true }, []]) {
			expect(() => client.versions({ artefactId }, options)).toThrow(InputValidationError);
		}
		const accessor = Object.defineProperty({}, "artefactId", { enumerable: true, get: () => artefactId });
		expect(() => client.versions(accessor)).toThrow(InputValidationError);
	});

	it("rejects malformed, cross-target, cross-storage and stale manifest cursors", async () => {
		const { client, created, publish, root } = await fixture();
		const first = await publish();
		const second = await publish(first.binding, 1);
		const { artefactId } = created.binding;
		const page = await client.versions({ artefactId, limit: 1 });
		assert.ok(page.nextCursor !== undefined);
		for (const cursor of [undefined, "invalid", "x".repeat(1025), "{}"]) {
			expect(() => client.versions({ artefactId, cursor })).toThrow(VersionCursorError);
		}
		const fields = fixedDataFields(JSON.parse(page.nextCursor), [["context", "generation", "after"]]);
		const decoded = Object.fromEntries(fields);
		const invalidCursor = JSON.stringify({ ...decoded, after: 999 });
		await expect(client.versions({ artefactId, cursor: invalidCursor })).rejects.toBeInstanceOf(VersionCursorError);
		const copy = await client.attach(
			{ mode: "copy", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		expect(() => client.versions({ artefactId: copy.binding.artefactId, cursor: page.nextCursor })).toThrow(
			VersionCursorError,
		);
		const other = await fixture();
		expect(() => other.client.versions({ artefactId, cursor: page.nextCursor })).toThrow(VersionCursorError);
		await publish(second.binding, 2);
		await expect(client.versions({ artefactId, cursor: page.nextCursor })).rejects.toBeInstanceOf(VersionCursorError);
		// Even metadata-only manifest changes invalidate cursors; a generation is not merely the head number.
		const fresh = await client.versions({ artefactId, limit: 1 });
		const path = root.artefactPaths(artefactId).manifest;
		const manifest = decodeArtefactManifest(
			JSON.parse(await readFile(path, "utf8")),
			root.identity.storageId,
			artefactId,
		);
		await writeFile(path, JSON.stringify({ ...manifest, revision: manifest.revision + 1 }));
		await expect(client.versions({ artefactId, cursor: fresh.nextCursor })).rejects.toBeInstanceOf(VersionCursorError);
	});

	it("serialises a checked initial inventory with a normal publication rename", async () => {
		const { inventory, first, second, third } = await publicationRace("initial");
		await expect(inventory).resolves.toStrictEqual({ items: [first.version, second.version, third.version] });
	});

	it("retains the native artefact fence through the checked read and completed inventory page", verifyInventoryFence);

	it("rejects a continuation made stale by a concurrent normal publication with a typed cursor error", async () => {
		const { inventory } = await publicationRace("continuation");
		await expect(inventory).rejects.toBeInstanceOf(VersionCursorError);
	});

	it("rejects corrupt complete manifests rather than listing a valid prefix", async () => {
		const { client, publish, root } = await fixture();
		const first = await publish();
		await publish(first.binding, 1);
		const { artefactId } = first.version.ref;
		const path = root.artefactPaths(artefactId).manifest;
		const manifest = decodeArtefactManifest(
			JSON.parse(await readFile(path, "utf8")),
			root.identity.storageId,
			artefactId,
		);
		await writeFile(path, JSON.stringify({ ...manifest, publications: manifest.publications.slice(1) }));
		await expect(client.versions({ artefactId, limit: 1 })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it("uses numeric publication order and canonical decoded manifest generations", async () => {
		const { client, publish, root } = await fixture();
		const first = await publish();
		const second = await publish(first.binding, 1);
		const { artefactId } = first.version.ref;
		const path = root.artefactPaths(artefactId).manifest;
		const manifest = decodeArtefactManifest(
			JSON.parse(await readFile(path, "utf8")),
			root.identity.storageId,
			artefactId,
		);
		await writeFile(path, JSON.stringify({ ...manifest, versions: manifest.versions.toReversed() }));
		const page = await client.versions({ artefactId, limit: 1 });
		assert.ok(page.nextCursor !== undefined);
		expect(page).toStrictEqual({ items: [first.version], nextCursor: page.nextCursor });
		const reversedKeys = Object.fromEntries(
			Object.entries({ ...manifest, versions: manifest.versions.toReversed() }).toReversed(),
		);
		await writeFile(path, JSON.stringify(reversedKeys, undefined, 2));
		await expect(client.versions({ artefactId, cursor: page.nextCursor })).resolves.toStrictEqual({
			items: [second.version],
		});
	});

	it("rejects unsafe artefact aliases rather than treating them as absent inventory", async () => {
		const { client, publish, root } = await fixture();
		const published = await publish();
		const alias = parseIdentifier("artefact", "artefact_00000000-0000-4000-8000-000000000002");
		assert.ok(alias.ok);
		await symlink(
			root.artefactPaths(published.version.ref.artefactId).directory,
			root.artefactPaths(alias.value).directory,
		);
		await expect(client.versions({ artefactId: alias.value })).rejects.toBeInstanceOf(UnsafeStoreEntryError);
	});

	it("allows global inventory across branch selection changes but revokes replaced and disposed clients", async () => {
		const { host, client, publish, manager, anchor } = await fixture();
		const first = await publish();
		manager.branch(anchor);
		await expect(client.versions({ artefactId: first.version.ref.artefactId })).resolves.toStrictEqual({
			items: [first.version],
		});
		await host.active().rebuild(true);
		expect(() => client.versions({ artefactId: first.version.ref.artefactId })).toThrow(AuthoringAdmissionError);
		const next = host.active().connect("next");
		next.dispose();
		expect(() => next.versions({ artefactId: first.version.ref.artefactId })).toThrow(AuthoringAdmissionError);
	});

	it.each(
		(["cancel", "dispose", "replace", "shutdown"] as const).flatMap((mode) => [
			{ mode, phase: "admission" as const },
			{ mode, phase: "artefact" as const },
		]),
	)("drains $phase reads across $mode before lock and lease release", verifyDrainage);
});

async function verifyInventoryFence() {
	const pageConstructed = barrier();
	const allowRelease = barrier();
	const publicationWaiting = barrier();
	const native = new KernelLocks();
	let inventoryPath = "";
	let publicationPath = "";
	const { client, publish, root } = await fixture({
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: async (path, options) => {
					if (path === publicationPath) {
						publicationPath = "";
						publicationWaiting.resolve();
					}
					const lock = await native.acquire(path, options);
					return {
						...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
						close: () => lock.close(),
						run: (use, signal) =>
							lock.run(async (scope) => {
								const result = await use(scope);
								if (path === inventoryPath) {
									inventoryPath = "";
									pageConstructed.resolve();
									await allowRelease.promise;
								}
								return result;
							}, signal),
					};
				},
			},
		},
	});
	const first = await publish();
	const { artefactId } = first.version.ref;
	const lockPath = root.artefactPaths(artefactId).lock;
	inventoryPath = lockPath;
	const inventory = client.versions({ artefactId });
	const observed = Promise.allSettled([inventory]);
	try {
		await expect(
			Promise.race([pageConstructed.promise.then(() => "fenced"), observed.then(() => "unfenced")]),
		).resolves.toBe("fenced");
		publicationPath = lockPath;
		const publication = publish(first.binding, 1);
		try {
			await publicationWaiting.promise;
			await expect(native.probe(lockPath)).resolves.toBe("held");
		} finally {
			allowRelease.resolve();
			await publication;
		}
	} finally {
		allowRelease.resolve();
		await observed;
	}
	await expect(inventory).resolves.toStrictEqual({ items: [first.version] });
}

async function publicationRace(mode: "initial" | "continuation") {
	const beforeRename = barrier();
	const allowRename = barrier();
	const inventoryWaiting = barrier();
	const native = new KernelLocks();
	let holdRename = false;
	let inventoryLock = "";
	const { client, publish, root } = await fixture({
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: (path, options) => {
					if (path === inventoryLock) {
						inventoryLock = "";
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
	const first = await publish();
	const second = await publish(first.binding, 1);
	const { artefactId } = first.version.ref;
	const page = await client.versions({ artefactId, limit: 1 });
	assert.ok(page.nextCursor !== undefined);
	holdRename = true;
	const publication = publish(second.binding, 2);
	await beforeRename.promise;
	await expect(native.probe(root.artefactPaths(artefactId).lock)).resolves.toBe("held");
	inventoryLock = root.artefactPaths(artefactId).lock;
	const inventory = client.versions({
		artefactId,
		...(mode === "continuation" ? { cursor: page.nextCursor } : {}),
	});
	const observed = Promise.allSettled([inventory]);
	try {
		// Both outcomes have explicit completion signals; no elapsed-time assertion decides the race.
		await expect(
			Promise.race([inventoryWaiting.promise.then(() => "waiting"), observed.then(() => "settled before rename")]),
		).resolves.toBe("waiting");
	} finally {
		allowRename.resolve();
		await publication;
		await observed;
	}
	const third = await publication;
	return { inventory, first, second, third };
}

async function verifyDrainage({
	mode,
	phase,
}: {
	readonly mode: "cancel" | "dispose" | "replace" | "shutdown";
	readonly phase: "admission" | "artefact";
}) {
	const entered = barrier();
	const release = barrier();
	const revoked = barrier();
	const inventoryCall = new AsyncLocalStorage<true>();
	const native = new KernelLocks();
	let heldPath = "";
	let heldLock = "";
	const { host, client, publish, root, anchor } = await fixture({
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
								if (inventoryCall.getStore() && path === heldLock) {
									heldLock = "";
									entered.resolve();
									await release.promise;
								}
								return use(scope);
							}, signal),
					};
				},
			},
			directoryIo: {
				lstat: async (path) => {
					if (inventoryCall.getStore() && path === heldPath) {
						heldPath = "";
						entered.resolve();
						await release.promise;
					}
					return lstat(path, { bigint: true });
				},
				mkdir: async (path, options) => {
					await mkdir(path, options);
				},
				readdir,
				realpath,
			},
		},
	});
	const first = await publish();
	const { artefactId } = first.version.ref;
	const cancelled = new AbortController();
	cancelled.abort();
	await expect(client.versions({ artefactId }, { signal: cancelled.signal })).rejects.toBeInstanceOf(
		LockCancelledError,
	);
	await expect(
		client.versions({ artefactId: "artefact_00000000-0000-4000-8000-000000000001" }, { signal: cancelled.signal }),
	).rejects.toBeInstanceOf(LockCancelledError);
	const caller = new AbortController();
	const lockPath = root.artefactPaths(artefactId).lock;
	if (phase === "admission") {
		heldPath = root.path;
	} else {
		heldLock = lockPath;
	}
	// Reconciliation also verifies root directories; it must not consume the inventory's barrier.
	const unrelated = root.run(async () => {});
	await expect(
		Promise.race([unrelated.then(() => "completed"), entered.promise.then(() => "gate stolen")]),
	).resolves.toBe("completed");
	const pending = inventoryCall.run(true, () => client.versions({ artefactId }, { signal: caller.signal }));
	const observed = Promise.allSettled([pending]);
	await entered.promise;
	const cancellation = mode === "cancel" ? caller.signal : client.signal;
	cancellation.addEventListener(
		"abort",
		() => {
			revoked.resolve();
		},
		{ once: true },
	);
	let lifecycle: Promise<unknown> = Promise.resolve();
	if (mode === "replace") {
		lifecycle = host.runtime.session.navigateTree(anchor);
	} else if (mode === "shutdown") {
		lifecycle = host.active().close();
	}
	const lifecycleObserved = Promise.allSettled([lifecycle]);
	try {
		if (mode === "cancel") {
			caller.abort(new Error("Caller cancellation reason must not replace the typed cancellation error"));
		} else if (mode === "dispose") {
			client.dispose();
		}
		await expect(
			Promise.race([revoked.promise.then(() => "revoked"), observed.then(() => "settled before revocation")]),
		).resolves.toBe("revoked");
		await expect(
			Promise.all([native.probe(lockPath), probeRuntimeLease(root.paths.leases, root.leaseId)]),
		).resolves.toStrictEqual([phase === "artefact" ? "held" : "free", "held"]);
	} finally {
		release.resolve();
	}
	await lifecycleObserved;
	await lifecycle;
	const [result] = await observed;
	assert.ok(result?.status === "rejected");
	expect(result.reason).toBeInstanceOf(LockCancelledError);
	await expect(
		Promise.all([native.probe(lockPath), probeRuntimeLease(root.paths.leases, root.leaseId)]),
	).resolves.toStrictEqual(["free", mode === "shutdown" ? "free" : "held"]);
}
