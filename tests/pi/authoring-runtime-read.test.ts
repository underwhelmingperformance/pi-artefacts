import assert from "node:assert/strict";
import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { ReadSnapshot, VersionInfo } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { AuthoringAdmissionError, AuthoringReadMissingError } from "../../src/service/authoring-service.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { LockCancelledError, StorageIoError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { LibraryBundleEvidenceError } from "../../src/storage/library-bundles.ts";
import { PublishedReferenceMissingError } from "../../src/storage/retained-reference-metadata.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionEnvelopeError } from "../../src/storage/version-envelope-evidence.ts";
import { absentReadTargets, invalidReadEvidence, prepareReadFailure } from "./authoring-read-failure-fixture.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];
const releases: (() => void)[] = [];
const html = "<h1>Exact published bytes: £</h1>";
const binary = new Uint8Array([0, 255, 128, 1]);

function barrier() {
	const deferred = Promise.withResolvers<void>();
	releases.push(() => {
		deferred.resolve();
	});
	return deferred;
}
function snapshot(version: VersionInfo, text = html): ReadSnapshot {
	return {
		version,
		files: version.files.map((info) => ({
			info,
			data: info.path === "index.html" ? new TextEncoder().encode(text) : binary,
		})),
		truncated: false,
	};
}
async function fixture(options: Parameters<typeof authoringRuntimeFixture>[0] = {}) {
	const host = await authoringRuntimeFixture(options);
	fixtures.push(host);
	const manager = host.runtime.session.sessionManager;
	manager.appendCustomEntry("Read anchor", {});
	const anchor = manager.getLeafId();
	assert.ok(anchor !== null);
	const client = host.active().connect("read-consumer");
	const created = await client.create(
		{ format: "html", title: "Read", description: "Description", feedback: "consumer" },
		{ operationId: newOperationId() },
	);
	const published = await client.publish(
		{
			bindingId: created.binding.id,
			expectedBindingGeneration: created.binding.generation,
			versionDescription: "First",
			source: {
				kind: "files",
				files: [
					{ path: "index.html", content: { kind: "utf8", text: html } },
					{ path: "asset.bin", content: { kind: "bytes", data: binary } },
				],
			},
		},
		{ operationId: newOperationId() },
	);
	const [root] = host.roots;
	assert.ok(root);
	return { host, manager, anchor, client, created, published, root };
}

describe("released Pi authoring published reads", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		vi.restoreAllMocks();
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it("reads checked, detached published bytes rather than dirty draft bytes without recording", async () => {
		const { host, client, published } = await fixture();
		assert.ok(published.binding.draft);
		await writeFile(join(published.binding.draft.directory, "index.html"), "<h1>Dirty</h1>");
		const appends = host.appendCalls.length;
		const read = await client.read({ target: { kind: "binding", bindingId: published.binding.id } });
		expect(read).toStrictEqual(snapshot(published.version));
		read.files[0]?.data.fill(42);
		await expect(client.read({ target: { kind: "version", ref: published.version.ref } }, {})).resolves.toStrictEqual(
			snapshot(published.version),
		);
		expect(host.appendCalls).toHaveLength(appends);
	});

	it("resolves the branch selection, not the newer global head, and addresses versions independently", async () => {
		const { client, published } = await fixture();
		const newer = await client.publish(
			{
				bindingId: published.binding.id,
				expectedBindingGeneration: published.binding.generation,
				base_version: 1,
				versionDescription: "Second",
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "New head" } }] },
			},
			{ operationId: newOperationId() },
		);
		const selected = await client.checkout(
			{
				bindingId: newer.binding.id,
				expectedBindingGeneration: newer.binding.generation,
				ref: published.version.ref,
			},
			{ operationId: newOperationId() },
		);
		await expect(client.read({ target: { kind: "binding", bindingId: selected.binding.id } })).resolves.toStrictEqual(
			snapshot(published.version),
		);
		await expect(client.read({ target: { kind: "version", ref: newer.version.ref } })).resolves.toStrictEqual(
			snapshot(newer.version, "New head"),
		);
	});

	it("honours path filtering and whole-file byte bounds", async () => {
		const { client, published } = await fixture();
		await expect(
			client.read({ target: { kind: "version", ref: published.version.ref }, paths: ["./index.html"] }),
		).resolves.toStrictEqual({ ...snapshot(published.version), files: snapshot(published.version).files.slice(1) });
		await expect(
			client.read({ target: { kind: "version", ref: published.version.ref }, limitBytes: 4 }),
		).resolves.toStrictEqual({
			version: published.version,
			files: snapshot(published.version).files.slice(0, 1),
			truncated: true,
		});
		await expect(
			client.read({ target: { kind: "binding", bindingId: published.binding.id }, paths: [], limitBytes: 0 }),
		).resolves.toStrictEqual({ version: published.version, files: [], truncated: false });
	});

	it("detaches version targets, path arrays and bounds before asynchronous admission", async () => {
		const { client, published } = await fixture();
		const input = {
			target: { kind: "version", ref: { ...published.version.ref } },
			paths: ["index.html"],
			limitBytes: 100,
		};
		const read = client.read(input);
		input.target.kind = "binding";
		input.target.ref.version = 999;
		input.paths[0] = "missing.html";
		input.limitBytes = 0;
		await expect(read).resolves.toStrictEqual({
			...snapshot(published.version),
			files: snapshot(published.version).files.slice(1),
		});
	});

	it("detaches binding targets before selection awaits", async () => {
		const { host, client, published } = await fixture();
		const entered = barrier();
		const release = barrier();
		const service = host.service();
		const bindings = service.bindings.bind(service);
		vi.spyOn(service, "bindings").mockImplementationOnce(async (context) => {
			entered.resolve();
			await release.promise;
			return bindings(context);
		});
		const input: { target: { kind: string; bindingId: string } } = {
			target: { kind: "binding", bindingId: published.binding.id },
		};
		const read = client.read(input);
		await entered.promise;
		input.target.bindingId = "invalid";
		release.resolve();
		await expect(read).resolves.toStrictEqual(snapshot(published.version));
	});

	it("rejects malformed targets, present-invalid optionals, paths and bounds before selection", async () => {
		const { host, client, published, root } = await fixture();
		const target = { kind: "binding", bindingId: published.binding.id };
		const bindings = vi.spyOn(host.service(), "bindings");
		const invalid = [
			{},
			{ target: { kind: "binding", ref: published.version.ref } },
			{ target: { kind: "version", ref: { ...published.version.ref, version: 0 } } },
			{ target: { kind: "version", ref: published.version.ref, bindingId: published.binding.id } },
			{ target, paths: undefined },
			{ target, paths: ["../outside"] },
			{ target, paths: ["index.html", "./index.html"] },
			{ target, limitBytes: undefined },
			{ target, limitBytes: -1 },
			{ target, limitBytes: 0.5 },
			{ target, limitBytes: root.modelLimits.versionBytes + 1 },
		];
		await Promise.all(
			invalid.map(async (input) => {
				await expect(Promise.try(() => client.read(input))).rejects.toBeInstanceOf(InputValidationError);
			}),
		);
		await Promise.all(
			[{ signal: undefined }, { signal: {} }, { extra: true }].map(async (options) => {
				await expect(Promise.try(() => client.read({ target }, options))).rejects.toBeInstanceOf(InputValidationError);
			}),
		);
		expect(bindings).not.toHaveBeenCalled();
	});

	it("reports unpublished, absent binding and absent version state as typed failures", async () => {
		const { client, published } = await fixture();
		const copy = await client.attach(
			{ mode: "copy", ref: published.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		await expect(client.read({ target: { kind: "binding", bindingId: copy.binding.id } })).rejects.toMatchObject({
			name: "AuthoringReadMissingError",
			reason: "selected-version",
		});
		const missing = parseIdentifier("binding", "binding_00000000-0000-4000-8000-000000000001");
		assert.ok(missing.ok);
		await expect(client.read({ target: { kind: "binding", bindingId: missing.value } })).rejects.toBeInstanceOf(
			AuthoringReadMissingError,
		);
		await expect(
			client.read({ target: { kind: "version", ref: { ...published.version.ref, version: 99 } } }),
		).rejects.toStrictEqual(new PublishedReferenceMissingError({ ...published.version.ref, version: 99 }));
	});

	it.each(absentReadTargets)("reports checked %s absence as a typed exact-version failure", async (state) => {
		const { client, published, root } = await fixture();
		const ref = await prepareReadFailure(client, root, published.version.ref, state);
		const pending = client.read({ target: { kind: "version", ref } });
		await expect(pending).rejects.toBeInstanceOf(PublishedReferenceMissingError);
		await expect(pending).rejects.toMatchObject({ ref });
	});

	it("preserves unrelated access failures rather than reporting a missing version", async () => {
		const { client, published, root } = await fixture();
		const { ref } = published.version;
		const artefact = join(root.paths.artefacts, ref.artefactId);
		await chmod(artefact, 0o600);
		try {
			const pending = client.read({ target: { kind: "version", ref } });
			await expect(pending).rejects.toBeInstanceOf(StorageIoError);
			await expect(pending).rejects.toMatchObject({ cause: { code: "EACCES" } });
		} finally {
			await chmod(artefact, 0o700);
		}
	});

	it.each([
		...invalidReadEvidence.map((state) => ({ state, error: StorageRecordError })),
		{ state: "missing-envelope", error: StorageIoError },
		{ state: "missing-claim", error: VersionEnvelopeError },
		{ state: "unsafe-artefact", error: UnsafeStoreEntryError },
		{ state: "missing-parent", error: StorageIoError },
	] as const)("does not treat $state as checked exact-version absence", async ({ state, error }) => {
		const { client, published, root } = await fixture();
		const ref = await prepareReadFailure(client, root, published.version.ref, state);
		await expect(client.read({ target: { kind: "version", ref } })).rejects.toBeInstanceOf(error);
	});

	it("preserves independent absent-manifest inspection and artefact-fence release failures", async () => {
		await expect(verifyAbsentManifestFailures()).resolves.toBeUndefined();
	});

	it("rejects inactive binding reads while exact versions remain readable in the admitted client lifetime", async () => {
		const { host, manager, anchor, client, published } = await fixture();
		manager.branch(anchor);
		await expect(client.read({ target: { kind: "version", ref: published.version.ref } })).resolves.toStrictEqual(
			snapshot(published.version),
		);
		await expect(
			Promise.try(() => client.read({ target: { kind: "binding", bindingId: published.binding.id } })),
		).rejects.toBeInstanceOf(AuthoringAdmissionError);
		await host.active().rebuild(true);
		const fresh = host.active().connect("read-consumer");
		await expect(fresh.read({ target: { kind: "binding", bindingId: published.binding.id } })).rejects.toBeInstanceOf(
			AuthoringReadMissingError,
		);
		await expect(fresh.read({ target: { kind: "version", ref: published.version.ref } })).resolves.toStrictEqual(
			snapshot(published.version),
		);
		await expect(
			Promise.try(() => client.read({ target: { kind: "version", ref: published.version.ref } })),
		).rejects.toBeInstanceOf(AuthoringAdmissionError);
	});

	it("does not turn foreign canonical references into current-session binding authority", async () => {
		const { host, published } = await fixture();
		const references = structuredClone(host.appendCalls);
		await host.runtime.newSession();
		const manager = host.runtime.session.sessionManager;
		for (const [customType, data] of references) {
			manager.appendCustomEntry(customType, data);
		}
		const client = host.active().connect("read-consumer");
		await expect(client.read({ target: { kind: "binding", bindingId: published.binding.id } })).rejects.toBeInstanceOf(
			AuthoringReadMissingError,
		);
		await expect(client.read({ target: { kind: "version", ref: published.version.ref } })).resolves.toStrictEqual(
			snapshot(published.version),
		);
	});

	it("allows exact-version reads during a cancellable navigation transition without admitting binding selection", async () => {
		const { host, anchor, client, published } = await fixture();
		const entered = barrier();
		const release = barrier();
		host.controls.cancel = true;
		host.controls.beforeTree = async () => {
			entered.resolve();
			await release.promise;
		};
		const navigating = host.runtime.session.navigateTree(anchor);
		await entered.promise;
		await expect(client.read({ target: { kind: "version", ref: published.version.ref } })).resolves.toStrictEqual(
			snapshot(published.version),
		);
		await expect(client.read({ target: { kind: "binding", bindingId: published.binding.id } })).rejects.toMatchObject({
			name: "AuthoringAdmissionError",
			reason: "session_busy",
		});
		release.resolve();
		await navigating;
		await expect(client.read({ target: { kind: "binding", bindingId: published.binding.id } })).resolves.toStrictEqual(
			snapshot(published.version),
		);
	});

	it("preserves clients after cancelled navigation and revokes them after successful navigation", async () => {
		const { host, anchor, client, published } = await fixture();
		host.controls.cancel = true;
		await host.runtime.session.navigateTree(anchor);
		await expect(client.read({ target: { kind: "binding", bindingId: published.binding.id } })).resolves.toStrictEqual(
			snapshot(published.version),
		);
		host.controls.cancel = false;
		await host.runtime.session.navigateTree(anchor);
		await expect(
			Promise.try(() => client.read({ target: { kind: "version", ref: published.version.ref } })),
		).rejects.toBeInstanceOf(AuthoringAdmissionError);
	});

	it.each(["dispose", "shutdown"] as const)("rejects exact-version calls after %s", verifyRevocation);

	it.each([
		{ mode: "library", revision: 0 },
		{ mode: "immutable-bytes", revision: 2 },
	])("requires real $mode evidence", verifyEvidence);

	it.each(["cancel", "shutdown", "branch"] as const)("drains admitted native pin work across %s", verifyDrainage);
});

async function verifyAbsentManifestFailures() {
	const native = new KernelLocks();
	const releaseFailure = new Error("Independent artefact fence release failure");
	const failure: { path?: string } = {};
	const { client, published, root } = await fixture({
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: async (path, options) => {
					const lock = await native.acquire(path, options);
					return {
						...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
						run: (use, signal) => lock.run(use, signal),
						close: async () => {
							await lock.close();
							if (path === failure.path) {
								throw releaseFailure;
							}
						},
					};
				},
			},
		},
	});
	const ref = await prepareReadFailure(client, root, published.version.ref, "lost-manifest");
	failure.path = root.artefactPaths(ref.artefactId).lock;
	const primary = new StorageRecordError(
		"published reference",
		new InputValidationError("Missing manifest with version installation evidence"),
	);
	await expect(client.read({ target: { kind: "version", ref } })).rejects.toStrictEqual(
		new AggregateError([primary, releaseFailure], "Absent manifest inspection and artefact lock release failed", {
			cause: primary,
		}),
	);
}

async function verifyRevocation(mode: "dispose" | "shutdown") {
	const { host, client, published } = await fixture();
	if (mode === "dispose") {
		client.dispose();
	} else {
		await host.runtime.dispose();
	}
	await expect(
		Promise.try(() => client.read({ target: { kind: "version", ref: published.version.ref } })),
	).rejects.toBeInstanceOf(AuthoringAdmissionError);
}

async function verifyEvidence({ mode, revision }: { readonly mode: string; readonly revision: number }) {
	const error = mode === "library" ? LibraryBundleEvidenceError : TreeVerificationError;
	const { client, published, root } = await fixture();
	await (mode === "library"
		? rm(join(root.paths.libraries, published.version.libraryBundleId), { recursive: true })
		: writeFile(
				join(root.paths.artefacts, published.version.ref.artefactId, "versions", "1", "files", "index.html"),
				"Changed",
			));
	await expect(client.read({ target: { kind: "version", ref: published.version.ref } })).rejects.toBeInstanceOf(error);
	await expect(
		root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect())),
	).resolves.toStrictEqual({
		schemaVersion: 1,
		storageId: root.identity.storageId,
		revision,
		records: [],
	});
}

async function verifyReadOutcome(pending: Promise<ReadSnapshot>, version?: ReadonlyDeep<VersionInfo>) {
	if (version !== undefined) {
		return verifySnapshot(pending, version);
	}
	await expect(pending).rejects.toBeInstanceOf(LockCancelledError);
}

async function verifySnapshot(pending: Promise<ReadSnapshot>, version: ReadonlyDeep<VersionInfo>) {
	await expect(pending).resolves.toStrictEqual(snapshot(version));
}

async function verifyReleasedPin(root: StoreRoot) {
	await expect(
		root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect())),
	).resolves.toStrictEqual({
		schemaVersion: 1,
		storageId: root.identity.storageId,
		revision: 2,
		records: [],
	});
}

async function observeRead(pending: Promise<ReadSnapshot>, complete: () => void): Promise<ReadSnapshot> {
	try {
		return await pending;
	} finally {
		complete();
	}
}

async function verifyDrainage(mode: "cancel" | "shutdown" | "branch") {
	const entered = barrier();
	const release = barrier();
	const native = new KernelLocks();
	let locks: KernelLockProvider = native;
	const { host, manager, anchor, client, published, root } = await fixture({
		store: {
			locks: {
				probe: (path) => native.probe(path),
				acquire: (path, options) => locks.acquire(path, options),
			},
		},
	});
	let held = false;
	locks = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (!held && path.endsWith("/references.lock")) {
							held = true;
							entered.resolve();
							await release.promise;
						}
						return result;
					}, signal),
				close: () => lock.close(),
			};
		},
	};
	const controller = new AbortController();
	let settled = false;
	const pending = observeRead(
		client.read({ target: { kind: "version", ref: published.version.ref } }, { signal: controller.signal }),
		() => {
			settled = true;
		},
	);
	const result = Promise.allSettled([pending]);
	await entered.promise;
	let closing = Promise.resolve();
	if (mode === "cancel") {
		controller.abort();
	} else if (mode === "shutdown") {
		closing = host.runtime.dispose();
	} else {
		manager.branch(anchor);
	}
	expect(settled).toBe(false);
	await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
	release.resolve();
	await verifyReadOutcome(pending, mode === "branch" ? published.version : undefined);
	await result;
	await closing;
	if (mode === "cancel") {
		await verifyReleasedPin(root);
	}
}
