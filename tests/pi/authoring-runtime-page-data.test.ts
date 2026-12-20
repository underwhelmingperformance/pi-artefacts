import assert from "node:assert/strict";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { AppDataConflictError } from "../../src/domain/app-data.ts";
import type { PageDataConfirmation } from "../../src/pi/authoring-runtime.ts";
import { AppDataAuthorityError } from "../../src/service/app-data-service.ts";
import { AppDataStore } from "../../src/storage/app-data-store.ts";
import { LockCancelledError, LockTimeoutError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

const fixtures: Awaited<ReturnType<typeof authoringRuntimeFixture>>[] = [];

const source = {
	kind: "files",
	files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Notes</h1>" } }],
};

async function page(appData = true, locks?: KernelLockProvider) {
	const host = await authoringRuntimeFixture(locks ? { store: { locks } } : {});
	fixtures.push(host);
	const runtime = host.active();
	const client = runtime.connect("artefact-tool");
	const { binding: draft } = await client.create(
		{ format: "html", title: "Notes", description: "Private notes", feedback: "pi" },
		{ operationId: newOperationId() },
	);
	const { binding, version } = await client.publish(
		{ bindingId: draft.id, expectedBindingGeneration: draft.generation, source, appData, versionDescription: "First" },
		{ operationId: newOperationId() },
	);
	const selection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref };
	const [root] = host.roots;
	assert.ok(root);
	const controller = new AbortController();
	return {
		host,
		root,
		selection,
		controller,
		grant: (confirm: PageDataConfirmation = () => Promise.resolve(true)) =>
			runtime.grantPageData(host.context(), selection, () => true, confirm, controller.signal),
	};
}

function pauseDataAccess() {
	const native = new KernelLocks();
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			if (path.includes("/app-data-")) {
				entered.resolve();
				await resume.promise;
			}
			return native.acquire(path, options);
		},
	};
	return { locks, entered: entered.promise, resume: resume.resolve };
}

interface StopActions {
	readonly close: () => Promise<void>;
	readonly abort: () => Promise<void>;
	readonly shutdown: () => Promise<void>;
}

describe("interactive page data", () => {
	afterEach(async () => {
		await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
	});

	it("requires an enabled version and explicit approval for the exact selection", async () => {
		const disabled = await page(false);
		await expect(disabled.grant(() => assert.fail("Unexpected approval"))).rejects.toThrow(AppDataAuthorityError);
		const enabled = await page();
		await expect(
			enabled.grant((selection) => {
				expect(selection).toStrictEqual(enabled.selection);
				return Promise.resolve(false);
			}),
		).rejects.toThrow(AppDataAuthorityError);
	});

	it("keeps page access separate from the agent across ordinary branch progress", async () => {
		const { host, grant, selection } = await page();
		const data = await grant();
		const key = "note";
		const create = { key, value: "first", operationId: newOperationId() };
		const { incarnation } = await data.create(create);
		host.runtime.session.sessionManager.appendCustomEntry("progress", {});
		await expect(data.create(create)).resolves.toStrictEqual({ action: "create", key, revision: 1, incarnation });
		await expect(data.get({ key })).resolves.toStrictEqual({
			incarnation,
			document: { key, revision: 1, value: "first" },
		});
		await expect(
			host.active().getAgentAppData(host.context(), selection, { key }, () => assert.fail("Unexpected disclosure")),
		).rejects.toThrow(AppDataAuthorityError);
	});

	it("updates and deletes the approved document with revision checks", async () => {
		const { grant } = await page();
		const data = await grant();
		const key = "note";
		const { incarnation } = await data.create({ key, value: "first", operationId: newOperationId() });
		const update = { key, incarnation, revision: 1, value: "second" };
		await expect(data.update({ ...update, operationId: newOperationId() })).resolves.toStrictEqual({
			action: "update",
			key,
			revision: 2,
			incarnation,
		});
		await expect(data.update({ ...update, operationId: newOperationId() })).rejects.toStrictEqual(
			new AppDataConflictError("record"),
		);
		await expect(data.list({ limit: 5 })).resolves.toStrictEqual({
			incarnation,
			revision: 2,
			items: [{ key, revision: 2, value: "second" }],
		});
		await expect(data.delete({ key, revision: 2, incarnation, operationId: newOperationId() })).resolves.toStrictEqual({
			action: "delete",
			key,
			revision: 3,
			incarnation,
		});
		await expect(data.get({ key })).resolves.toStrictEqual({ incarnation });
	});

	it("revokes access on navigation, even after returning to the approved branch", async () => {
		const { host, grant } = await page();
		const { session } = host.runtime;
		const origin = session.sessionManager.appendCustomEntry("origin", {});
		const tail = session.sessionManager.appendCustomEntry("tail", {});
		const data = await grant();
		await session.navigateTree(origin);
		await session.navigateTree(tail);
		expect(data.signal.aborted).toBe(true);
		await expect(data.get({ key: "note" })).rejects.toThrow(AppDataAuthorityError);
	});

	it.each([
		{ action: "close", stop: (actions: StopActions) => actions.close() },
		{ action: "abort", stop: (actions: StopActions) => actions.abort() },
		{ action: "shutdown", stop: (actions: StopActions) => actions.shutdown() },
	])("drains a queued write on $action", async ({ stop }) => {
		const barrier = pauseDataAccess();
		const { host, grant, controller, root, selection } = await page(true, barrier.locks);
		const path = join(root.paths.locks, `app-data-${selection.ref.artefactId}.lock`);
		const data = await grant();
		const pending = data.create({ key: "note", value: true, operationId: newOperationId() });
		const outcome = Promise.allSettled([pending]);
		try {
			await Promise.race([barrier.entered, pending]);
			const closing = stop({
				close: data.close,
				abort: async () => {
					controller.abort();
					await outcome;
				},
				shutdown: () => host.active().shutdown(),
			});
			expect(data.signal.aborted).toBe(true);
			barrier.resume();
			await closing;
			await expect(Promise.race([outcome, Promise.resolve("still running")])).resolves.toStrictEqual([
				{ status: "rejected", reason: new LockCancelledError(path) },
			]);
		} finally {
			barrier.resume();
			await outcome;
		}
	});

	it("keeps a pending read and the page grant when another artefact is published", async () => {
		const barrier = pauseDataAccess();
		const { host, grant } = await page(true, barrier.locks);
		const client = host.active().connect("artefact-tool");
		const { binding } = await client.create(
			{ format: "html", title: "Tasks", description: "Private tasks", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const data = await grant();
		const pending = data.get({ key: "note" });
		const outcome = Promise.allSettled([pending]);
		try {
			await expect(Promise.race([barrier.entered, pending])).resolves.toBeUndefined();
			const receipt = await client.publish(
				{ bindingId: binding.id, expectedBindingGeneration: binding.generation, source, versionDescription: "First" },
				{ operationId: newOperationId() },
			);
			expect(receipt.registry.status).toBe("recorded");
		} finally {
			barrier.resume();
			await outcome;
		}
		await expect(pending).resolves.toStrictEqual({});
		await expect(data.list({ limit: 1 })).resolves.toStrictEqual({ revision: 0, items: [] });
	});

	it.each([
		{ status: "pending", controls: { persistentAppendFailure: new Error("Recording interrupted") } },
		{ status: "recorded", controls: {} },
	])("withholds a read after a $status checkout of the approved binding", async ({ status, controls }) => {
		const barrier = pauseDataAccess();
		const { host, grant, selection } = await page(true, barrier.locks);
		const data = await grant();
		const pending = data.get({ key: "note" });
		const outcome = Promise.allSettled([pending]);
		try {
			await Promise.race([barrier.entered, pending]);
			host.runtime.session.sessionManager.appendCustomEntry("progress", {});
			Object.assign(host.controls, controls);
			const receipt = await host
				.active()
				.connect("artefact-tool")
				.checkout(selection, { operationId: newOperationId() });
			expect(receipt.registry.status).toBe(status);
		} finally {
			barrier.resume();
			await outcome;
		}
		await expect(pending).rejects.toThrow(AppDataAuthorityError);
		expect(data.signal.aborted).toBe(true);
	});

	it("never waits for a data lock under the publication fence", async () => {
		const { root, grant, selection } = await page();
		const data = await grant();
		const path = join(root.paths.locks, `app-data-${selection.ref.artefactId}.lock`);
		const lock = await root.locks.acquire(path);
		try {
			await expect(data.create({ key: "note", value: true, operationId: newOperationId() })).rejects.toStrictEqual(
				new LockTimeoutError(path, 0),
			);
		} finally {
			await lock.close();
		}
		await expect(data.list({ limit: 1 })).resolves.toStrictEqual({ revision: 0, items: [] });
	});

	it("rejects a write if another binding advances the head after approval", async () => {
		const { root, grant, selection } = await page();
		const other = await authoringRuntimeFixture({ storageRoot: root.path });
		fixtures.push(other);
		const publisher = other.active().connect("artefact-tool");
		const { binding } = await publisher.attach(
			{ mode: "reference", ref: selection.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const attached = { ...selection, bindingId: binding.id, expectedBindingGeneration: binding.generation };
		await expect(
			other.active().grantPageData(
				other.context(),
				attached,
				() => true,
				() => assert.fail("Attached pages cannot grant access"),
				new AbortController().signal,
			),
		).rejects.toThrow(AppDataAuthorityError);
		const data = await grant();
		await publisher.publish(
			{
				bindingId: binding.id,
				expectedBindingGeneration: binding.generation,
				base_version: selection.ref.version,
				source,
				appData: true,
				versionDescription: "Second",
			},
			{ operationId: newOperationId() },
		);
		await expect(data.create({ key: "note", value: true, operationId: newOperationId() })).rejects.toThrow(
			AppDataAuthorityError,
		);
		expect(data.signal.aborted).toBe(true);
		await expect(new AppDataStore(root).inspect(selection.ref.artefactId, () => {})).resolves.toBeUndefined();
	});
});
