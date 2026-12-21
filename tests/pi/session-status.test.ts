import assert from "node:assert/strict";

import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot } from "../../src/api/types.ts";
import { registerPiAuthoringLifecycle } from "../../src/pi/authoring-runtime.ts";
import { PiSessionStatus } from "../../src/pi/session-status.ts";
import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { LockTimeoutError } from "../../src/storage/errors.ts";
import { loadFixtureLibraries } from "../service/fixture-libraries.ts";
import { attachmentSource } from "../storage/reference-attachment-fixtures.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

const request = "dotfiles:status:request:v1";
const publication = "dotfiles:status:v1";
const hosts: Awaited<ReturnType<typeof authoringRuntimeFixture>>[] = [];

function status(sessionId: string, text?: string) {
	return {
		version: 1,
		source: "artefacts",
		sessionId,
		...(text === undefined ? { active: false } : { active: true, text }),
	};
}

async function fixture() {
	const updates: unknown[] = [];
	const host = await authoringRuntimeFixture({
		create: { loadLibraries: loadFixtureLibraries },
		register: (pi, options) => {
			pi.events.on(publication, (data) => {
				updates.push(data);
			});
			let nextViewer = 0;
			return registerPiAuthoringLifecycle(pi, {
				...options,
				composition: {
					...options.composition,
					staticPreview: {
						start: startNodeInertPreview,
						viewerId: () => {
							nextViewer += 1;
							return `viewer-${nextViewer}`;
						},
					},
				},
			});
		},
	});
	hosts.push(host);
	const { sessionManager } = host.runtime.session;
	const sessionId = sessionManager.getSessionId();
	const anchor = sessionManager.appendCustomEntry("Unpublished branch", {});
	const client = host.active().connect("status-test");
	const create = () =>
		client.create(
			{ format: "html", title: "Private title", description: "Private description", feedback: "consumer" },
			{ operationId: newOperationId() },
		);
	const publish = (binding: BindingSnapshot) =>
		client.publish(
			{
				bindingId: binding.id,
				expectedBindingGeneration: binding.generation,
				...(binding.selectedVersion === undefined ? {} : { base_version: binding.selectedVersion.version }),
				versionDescription: "Private version",
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Private</h1>" } }] },
			},
			{ operationId: newOperationId() },
		);
	const replay = () => {
		host.pi().events.emit(request, { version: 1, sessionId });
	};
	return { host, updates, replay, sessionId, anchor, client, create, publish };
}

describe("session footer status", () => {
	afterEach(async () => {
		await Promise.all(hosts.splice(0).map((host) => host.close()));
	});

	it.each([
		{
			kind: "publication",
			version: 2,
			prepare: async () => {
				const state = await fixture();
				const draft = await state.create();
				const first = await state.publish(draft.binding);
				return { ...state, commit: () => state.publish(first.binding) };
			},
		},
		{
			kind: "first reference attachment",
			version: 1,
			prepare: async () => {
				const state = await fixture();
				const [root] = state.host.roots;
				assert.ok(root);
				const { first } = await attachmentSource(root);
				const commit = () =>
					state.client.attach(
						{ mode: "reference", ref: first.version.ref, feedback: "consumer" },
						{ operationId: newOperationId() },
					);
				return { ...state, commit };
			},
		},
	])("restores a committed $kind before Pi records the missing reference", async ({ prepare, version }) => {
		const { host, updates, sessionId, replay, commit } = await prepare();
		vi.useFakeTimers();
		try {
			host.controls.appendFailure = new Error("Withhold reference");
			const receipt = await commit();
			expect(receipt.registry).toStrictEqual({
				status: "pending",
				recordId: receipt.registry.recordId,
				reason: "append-failed",
			});
			updates.length = 0;
			await host.runtime.session.reload();
			replay();
			const active = status(sessionId, `1 artefact · v${version}`);
			expect(updates).toStrictEqual([status(sessionId), status(sessionId), active, active]);
			updates.length = 0;
			const client = host.active().connect("status-test");
			await expect(client.bindings()).resolves.toStrictEqual([receipt.binding]);
			await client.reconcile(receipt.operationId);
			replay();
			expect(updates).toStrictEqual([active]);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		{ registry: "recorded", controls: {} },
		{ registry: "pending", controls: { appendFailure: new Error("Withhold reference") } },
	])(
		"keeps the branch usable after a transient lookup failure with a $registry publication",
		async ({ registry, controls }) => {
			vi.useFakeTimers();
			try {
				const { host, updates, sessionId, anchor, create, publish, replay } = await fixture();
				const draft = await create();
				const first = await publish(draft.binding);
				const { session } = host.runtime;
				Object.assign(host.controls, controls);
				const second = await publish(first.binding);
				expect(second.registry.status).toBe(registry);
				const saved = session.sessionManager.getLeafId();
				assert.ok(saved !== null);
				await session.navigateTree(anchor);
				updates.length = 0;
				host.diagnostics.length = 0;
				const service = host.service();
				const failure = new LockTimeoutError("operations.lock", 0);
				vi.spyOn(service, "initialBindingChanges").mockRejectedValueOnce(failure);
				await session.navigateTree(saved);
				replay();
				expect({ updates, errors: host.errors, diagnostics: host.diagnostics }).toStrictEqual({
					updates: [status(sessionId)],
					errors: [],
					diagnostics: [failure],
				});
				const client = host.active().connect("status-test");
				const completed = Promise.withResolvers<boolean>();
				const reconcile = service.reconcilePending.bind(service);
				vi.spyOn(service, "reconcilePending").mockImplementationOnce((context) => {
					const pass = reconcile(context);
					completed.resolve(pass);
					return pass;
				});
				await vi.advanceTimersByTimeAsync(0);
				await expect(completed.promise).resolves.toBe(false);
				replay();
				const recovered = status(sessionId, "1 artefact · v2");
				expect({ updates, revoked: client.signal.aborted }).toStrictEqual({
					updates: [status(sessionId), recovered, recovered],
					revoked: false,
				});
			} finally {
				vi.restoreAllMocks();
				vi.useRealTimers();
			}
		},
	);

	it("disposes the listener before the first projection and ignores late updates", () => {
		const events = createEventBus();
		const updates: unknown[] = [];
		events.on(publication, (data) => {
			updates.push(data);
		});
		const producer = new PiSessionStatus(
			events,
			() => "starting",
			() => false,
		);
		producer.dispose();
		producer.update([]);
		events.emit(request, { version: 1, sessionId: "starting" });
		expect(updates).toStrictEqual([status("starting")]);
	});

	it("publishes the selections from Open and ignores unpublished drafts and history reads", async () => {
		const { host, updates, sessionId, client, create, publish } = await fixture();
		const draft = await create();
		const first = await publish(draft.binding);
		await publish(first.binding);
		await client.read({ target: { kind: "version", ref: first.version.ref } });
		await client.open({ target: { kind: "version", ref: first.version.ref }, viewer: "static" });
		await client.open({ target: { kind: "binding", bindingId: first.binding.id }, viewer: "static" });
		const second = await create();
		await publish(second.binding);
		expect({ updates, errors: host.errors }).toStrictEqual({
			updates: [
				status(sessionId),
				status(sessionId, "1 artefact · v1"),
				status(sessionId, "1 artefact · v2"),
				status(sessionId, "2 artefacts"),
			],
			errors: [],
		});
	});

	it("reports the selected version when attaching a reference and checking out another version", async () => {
		const { host, updates, sessionId, client } = await fixture();
		const [root] = host.roots;
		assert.ok(root);
		const { first, second } = await attachmentSource(root);
		const { binding } = await client.attach(
			{ mode: "reference", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		expect(updates).toStrictEqual([status(sessionId), status(sessionId, "1 artefact · v1")]);
		await client.checkout(
			{ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: second.version.ref },
			{ operationId: newOperationId() },
		);
		expect(updates).toStrictEqual([
			status(sessionId),
			status(sessionId, "1 artefact · v1"),
			status(sessionId, "1 artefact · v2"),
		]);
	});

	it("replays only matching requests, then clears the status and stops answering on shutdown", async () => {
		const { host, updates, sessionId, create, publish, replay } = await fixture();
		const draft = await create();
		await publish(draft.binding);
		updates.length = 0;
		const { events } = host.pi();
		for (const invalid of [undefined, {}, { version: 2, sessionId }, { version: 1, sessionId: "foreign" }]) {
			events.emit(request, invalid);
		}
		replay();
		await host.active().shutdown();
		replay();
		expect({ updates, errors: host.errors }).toStrictEqual({
			updates: [status(sessionId, "1 artefact · v1"), status(sessionId)],
			errors: [],
		});
	});

	it("stops replaying if the native session manager changes session before shutdown", async () => {
		const { host, updates, create, publish, replay } = await fixture();
		const draft = await create();
		await publish(draft.binding);
		updates.length = 0;
		host.runtime.session.sessionManager.newSession();
		replay();
		expect(updates).toStrictEqual([]);
	});

	it("hides stale selections during navigation and restores the selected version on return and reload", async () => {
		const { host, updates, sessionId, anchor, create, publish, replay } = await fixture();
		const { session } = host.runtime;
		const draft = await create();
		const first = await publish(draft.binding);
		const saved = session.sessionManager.getLeafId();
		assert.ok(saved !== null);
		await publish(first.binding);
		updates.length = 0;
		host.controls.cancel = true;
		await session.navigateTree(anchor);
		replay();
		host.controls.cancel = false;
		host.controls.tree = () => Promise.try(replay);
		await session.navigateTree(anchor);
		delete host.controls.tree;
		replay();
		expect(updates).toStrictEqual([
			status(sessionId, "1 artefact · v2"),
			status(sessionId),
			status(sessionId),
			status(sessionId),
		]);
		updates.length = 0;
		await session.navigateTree(saved);
		expect(updates).toStrictEqual([status(sessionId, "1 artefact · v1")]);
		updates.length = 0;
		await session.reload();
		replay();
		expect(updates).toStrictEqual([
			status(sessionId),
			status(sessionId),
			status(sessionId, "1 artefact · v1"),
			status(sessionId, "1 artefact · v1"),
		]);
		updates.length = 0;
		await host.runtime.newSession();
		const next = host.runtime.session.sessionManager.getSessionId();
		replay();
		host.pi().events.emit(request, { version: 1, sessionId: next });
		expect({ updates, errors: host.errors }).toStrictEqual({
			updates: [status(sessionId), status(next), status(next)],
			errors: [],
		});
	});
});
