import assert from "node:assert/strict";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { PublicationReceipt, ReadSnapshot } from "../../src/api/types.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS } from "../../src/domain/owned-files.ts";
import { PublicationConflictError } from "../../src/domain/publication.ts";
import type { AuthoringClient } from "../../src/pi/authoring-runtime.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import type { ReadFollowing } from "../../src/server/following.ts";
import { startGallery } from "../../src/server/gallery.ts";
import { InertPreviewError, previewResponse, startInertPreview } from "../../src/server/inert-preview.ts";
import type {
	CheckedPublishedReader,
	CheckedPublishedSnapshot,
	InertPreview,
	LoopbackHandler,
	LoopbackResponse,
	PreviewListener,
} from "../../src/server/inert-preview.ts";
import { listenNodeLoopback, startNodeGallery, startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../../src/service/authoring-service.ts";
import type { PreviewCheckHost } from "../../src/service/preview-checks.ts";
import { StaticPreviewLaunchTimeoutError } from "../../src/service/static-previews.ts";
import type { StaticPreviewDependencies } from "../../src/service/static-previews.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import type { ActiveUseRecord } from "../../src/storage/active-uses.ts";
import { LeaseClosedError, LockCancelledError, LockTimeoutError } from "../../src/storage/errors.ts";
import { probeFilesystem } from "../../src/storage/filesystem.ts";
import { nodeKernelLockIo } from "../../src/storage/kernel-lock-io.ts";
import { nativeLocks } from "../../src/storage/kernel-lock-native.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { libraryBundleInfo, LibraryBundles } from "../../src/storage/library-bundles.ts";
import { PublishedReads } from "../../src/storage/published-reads.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { loadFixtureLibraries } from "../service/fixture-libraries.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

const hosts: Awaited<ReturnType<typeof authoringRuntimeFixture>>[] = [];
const releases: (() => void)[] = [];
function barrier() {
	const deferred = Promise.withResolvers<void>();
	releases.push(() => {
		deferred.resolve();
	});
	return deferred;
}

function launchDeadline() {
	const current: { expire?: () => void } = {};
	const delays: number[] = [];
	return {
		delays,
		schedule: (expire: () => void, milliseconds: number) => {
			delays.push(milliseconds);
			current.expire = expire;
			return () => {
				delete current.expire;
			};
		},
		get scheduled() {
			return current.expire !== undefined;
		},
		expire: () => {
			assert.ok(current.expire);
			current.expire();
		},
	};
}

function fetchLoopback(value: string): Promise<Response> {
	const url = new URL(value);
	assert.equal(url.protocol, "http:");
	assert.equal(url.hostname, "127.0.0.1");
	return fetch(url, { redirect: "error" });
}

async function fixture(
	dependencies: Partial<StaticPreviewDependencies> = {},
	onDiagnostic?: (error: Readonly<Error>) => void,
	locks?: KernelLockProvider,
	checks?: PreviewCheckHost,
) {
	const roots: StoreRoot[] = [];
	const host = await authoringRuntimeFixture({
		create: { loadLibraries: loadFixtureLibraries },
		...(onDiagnostic === undefined ? {} : { onDiagnostic }),
		register: (pi, lifecycle, paths) =>
			registerNativePiAuthoring(pi, {
				...lifecycle,
				workspaceId: "workspace",
				getAgentDir: () => paths.agentDir,
				composition: {
					...lifecycle.composition,
					...(checks === undefined ? {} : { checks }),
					staticPreview: {
						start: startNodeInertPreview,
						viewerId: () => "static-viewer",
						...dependencies,
					},
				},
				openStore: async (path) => {
					const root = await StoreRoot.open(path, locks === undefined ? {} : { locks });
					roots.push(root);
					return root;
				},
			}),
	});
	hosts.push(host);
	const manager = host.runtime.session.sessionManager;
	manager.appendCustomEntry("Open anchor", {});
	const anchor = manager.getLeafId();
	assert.ok(anchor !== null);
	const client = host.active().connect("static-open");
	const created = await client.create(
		{ format: "html", title: "Source", description: "Static source", feedback: "consumer" },
		{ operationId: newOperationId() },
	);
	const published = await client.publish(
		{
			bindingId: created.binding.id,
			expectedBindingGeneration: created.binding.generation,
			versionDescription: "First",
			source: {
				kind: "files",
				files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Benign published source</h1>" } }],
			},
		},
		{ operationId: newOperationId() },
	);
	async function startRun() {
		const entered = Promise.withResolvers<void>();
		const release = barrier();
		host.controls.beforeAgent = async () => {
			entered.resolve();
			await release.promise;
		};
		const { session } = host.runtime;
		const run = Promise.allSettled([session.prompt("Offline Open admission")]);
		await entered.promise;
		const { signal } = session.agent;
		assert.ok(signal && !signal.aborted);
		return {
			signal,
			abort: async () => {
				if (!signal.aborted) {
					const stopping = session.abort();
					release.resolve();
					await stopping;
				}
				await run;
			},
		};
	}
	return { host, client, published, roots, anchor, startRun };
}

describe("native static open", () => {
	afterEach(async () => {
		try {
			for (const release of releases.splice(0)) {
				release();
			}
			await Promise.all(hosts.splice(0).map((host) => host.close()));
		} finally {
			vi.useRealTimers();
		}
	});

	it("serves exact checked source and retains its real pin until client disposal drains the listener", async () => {
		const { host, client, published, roots } = await fixture();
		const appends = structuredClone(host.appendCalls);
		const receipt = await client.open({
			target: { kind: "binding", bindingId: published.binding.id },
			viewer: "static",
		});
		expect(receipt).toStrictEqual({
			viewerId: "static-viewer",
			url: receipt.url,
			launch: "not-requested",
			execution: { status: "inert", reason: "Exact source and limited source-derived preview; no authored execution." },
		});
		const response = await fetch(receipt.url);
		const source = await response.text();
		const root = roots.at(-1);
		assert.ok(root);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect({
			status: response.status,
			source: source.includes("Benign published source"),
			pins: pins.records.map((pin) => pin.ref),
			appends: host.appendCalls,
		}).toStrictEqual({ status: 200, source: true, pins: [published.version.ref], appends });
		client.dispose();
		await host.active().close();
		await expect(fetchLoopback(receipt.url)).rejects.toBeInstanceOf(TypeError);
		expect(host.errors).toStrictEqual([]);
	});

	it("follows the opening binding across runs and checkouts without changing the review selection or pin", async () => {
		const { client, published, roots, startRun, previews } = await followingFixture();
		const { id: bindingId } = published.binding;
		const caller = new AbortController();
		await client.open({ target: { kind: "binding", bindingId }, viewer: "static" }, { signal: caller.signal });
		caller.abort();
		const [opening] = previews;
		const read = opening?.read;
		assert.ok(read);
		const unchanged = await follow(read, published.version.ref.version);
		expect({ snapshot: unchanged.snapshot, current: unchanged.current() }).toStrictEqual({
			snapshot: undefined,
			current: true,
		});

		const run = await startRun();
		const newer = await Promise.try(async () => {
			try {
				return await publishVersion(client, published, "New run");
			} finally {
				await run.abort();
			}
		});
		const selection = await read.selectedVersion(new AbortController().signal);
		const offered = selection();
		const advanced = await follow(read, published.version.ref.version);
		expect({
			selection: offered,
			snapshot: advanced.snapshot,
			current: advanced.current(),
			stale: unchanged.current(),
		}).toStrictEqual({
			selection: newer.version.ref.version,
			snapshot: await client.read({ target: { kind: "version", ref: newer.version.ref } }),
			current: true,
			stale: false,
		});
		await client.checkout(
			{ bindingId, expectedBindingGeneration: newer.binding.generation, ref: published.version.ref },
			{ operationId: newOperationId() },
		);
		const checkedOut = await read.selectedVersion(new AbortController().signal);
		const restored = checkedOut();
		const earlier = await follow(read, newer.version.ref.version);
		const root = roots.at(-1);
		assert.ok(root);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect({
			selection: restored,
			snapshot: earlier.snapshot,
			current: earlier.current(),
			first: unchanged.current(),
			second: advanced.current(),
			review: opening?.selection,
			pins: pins.records.map((pin) => pin.ref),
		}).toStrictEqual({
			selection: published.version.ref.version,
			snapshot: await client.read({ target: { kind: "version", ref: published.version.ref } }),
			current: true,
			first: false,
			second: false,
			review: { bindingId, expectedBindingGeneration: published.binding.generation, ref: published.version.ref },
			pins: [published.version.ref],
		});
		await client.open({ target: { kind: "version", ref: published.version.ref }, viewer: "static" });
		const [, exact] = previews;
		assert.ok(exact);
		expect(exact).toStrictEqual({ read: undefined, open: undefined, selection: undefined });
		client.dispose();
		expect(earlier.current()).toBe(false);
	});

	it("reopens a restored version with the new selection for comments", async () => {
		const { client, published, previews } = await followingFixture();
		const { id: bindingId } = published.binding;
		await client.open({ target: { kind: "binding", bindingId }, viewer: "static" });
		const [opening] = previews;
		assert.ok(opening?.open);
		assert.ok(opening.read);
		const newer = await publishVersion(client, published, "New run");
		const restored = await client.checkout(
			{ bindingId, expectedBindingGeneration: newer.binding.generation, ref: published.version.ref },
			{ operationId: newOperationId() },
		);
		await follow(opening.read, newer.version.ref.version);
		await client.create(
			{ format: "html", title: "Other page", description: "Separate draft", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const reopened = await opening.open(published.version.ref.version, new AbortController().signal);
		await reopened.deliver(() => Promise.resolve());
		expect(previews[1]?.selection).toStrictEqual({
			bindingId,
			expectedBindingGeneration: restored.binding.generation,
			ref: published.version.ref,
		});
		client.dispose();
	});

	it("refuses to follow the opening binding on another branch and invalidates a prepared response", async () => {
		const { host, client, published, previews } = await followingFixture();
		const manager = host.runtime.session.sessionManager;
		const origin = manager.getLeafId();
		assert.ok(origin !== null);
		manager.appendCustomEntry("Opening branch", {});
		await client.open({ target: { kind: "binding", bindingId: published.binding.id }, viewer: "static" });
		const read = previews[0]?.read;
		assert.ok(read);
		const prepared = await follow(read);
		expect(prepared.current()).toBe(true);
		manager.branch(origin);
		manager.appendCustomEntry("Sibling branch", {});
		expect(prepared.current()).toBe(false);
		await expect(follow(read)).rejects.toStrictEqual(new AuthoringAdmissionError("stale_runtime"));
	});

	it("skips unchanged publications and cancels a follow read without revoking the opening preview", async () => {
		const entered = barrier();
		const release = barrier();
		const fence = gatedReferenceFenceOpen(entered.resolve, release.promise);
		const { client, published, roots, previews } = await followingFixture(fence.locks);
		const { url } = await client.open({
			target: { kind: "binding", bindingId: published.binding.id },
			viewer: "static",
		});
		const read = previews[0]?.read;
		const root = roots.at(-1);
		assert.ok(read);
		assert.ok(root);
		const path = join(root.paths.locks, "references.lock");
		fence.holdNext(path);
		const request = new AbortController();
		try {
			const unchanged = await Promise.race([follow(read, published.version.ref.version), entered.promise]);
			assert.ok(unchanged);
			const pending = follow(read, undefined, request.signal);
			await entered.promise;
			request.abort();
			release.resolve();
			await expect(pending).rejects.toStrictEqual(new LockCancelledError(path));
			const response = await fetchLoopback(url);
			const source = await response.text();
			expect({
				active: unchanged.current(),
				source: source.includes("Benign published source"),
			}).toStrictEqual({ active: true, source: true });
		} finally {
			release.resolve();
		}
	});

	it("reads the greatest lower published entry across an allocation gap without changing the opening pin", async () => {
		const { client, host, published, roots } = await fixture();
		const earlier = await publishVersion(client, published, "Second version");
		await expect(publishVersion(client, earlier, "Abandoned version", 99)).rejects.toBeInstanceOf(
			PublicationConflictError,
		);
		const opening = await publishVersion(client, earlier, "Fourth version");
		const newer = await publishVersion(client, opening, "Fifth version");
		expect([earlier, opening, newer].map(({ version }) => version.ref.version)).toStrictEqual([2, 4, 5]);

		const appends = structuredClone(host.appendCalls);
		const { url } = await client.open({ target: { kind: "version", ref: opening.version.ref }, viewer: "static" });
		const shell = await fetchLoopback(url);
		const source = await fetchLoopback(new URL("versions/2/entry-source", url).href);
		const rendition = await fetchLoopback(new URL("rendition", url).href);
		const [shellText, sourceText, renditionText] = await Promise.all([shell.text(), source.text(), rendition.text()]);
		const excluded = await Promise.all(
			[1, 3, 5].map((version) => fetchLoopback(new URL(`versions/${version}/entry-source`, url).href)),
		);
		const root = roots.at(-1);
		assert.ok(root);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect({
			statuses: [shell.status, source.status, rendition.status, ...excluded.map(({ status }) => status)],
			control: shellText.includes("Read version 2 entry source"),
			earlier: sourceText.includes("Second version"),
			rendered: renditionText.includes("Fourth version"),
			pins: pins.records.map((pin) => pin.ref),
			appends: host.appendCalls,
		}).toStrictEqual({
			statuses: [200, 200, 200, 404, 404, 404],
			control: true,
			earlier: true,
			rendered: true,
			pins: [opening.version.ref],
			appends,
		});

		const binding = await client.open({ target: { kind: "binding", bindingId: newer.binding.id }, viewer: "static" });
		const bindingShell = await fetchLoopback(binding.url);
		const bindingEarlier = await fetchLoopback(new URL("versions/4/entry-source", binding.url).href);
		const bindingText = await bindingShell.text();
		expect({
			status: bindingShell.status,
			opening: bindingText.includes("Fifth version"),
			earlier: bindingEarlier.status,
		}).toStrictEqual({ status: 200, opening: true, earlier: 404 });
	});

	it.each(["idle", "run"] as const)(
		"checks earlier source branch admission before a new read and at dispatch after opening in %s mode",
		verifyPreviousSourceAdmission,
	);

	it("drains a cancelled native earlier-source read without revoking the opening preview", async () => {
		const fenceOpened = Promise.withResolvers<void>();
		const release = barrier();
		const gatedFence = gatedReferenceFenceOpen(fenceOpened.resolve, release.promise);
		const first = Promise.withResolvers<{
			signal: Readonly<AbortSignal>;
			result: Promise<CheckedPublishedSnapshot>;
		}>();
		const { client, host, published, roots } = await fixture(
			{
				start: (ref, reader, previousSource) => {
					assert.ok(previousSource);
					return startNodeInertPreview(ref, reader, {
						ref: previousSource.ref,
						read: (earlier, guard, signal) => {
							const result = previousSource.read(earlier, guard, signal);
							first.resolve({ signal, result });
							return result;
						},
					});
				},
			},
			undefined,
			gatedFence.locks,
		);
		const opening = await publishVersion(client, published, "Opening version");
		const { url } = await client.open({ target: { kind: "version", ref: opening.version.ref }, viewer: "static" });
		const root = roots.at(-1);
		assert.ok(root);
		const fencePath = join(root.paths.locks, "references.lock");
		gatedFence.holdNext(fencePath);
		const earlierUrl = new URL("versions/1/entry-source", url).href;
		const connection = new AbortController();
		const response = fetch(earlierUrl, { redirect: "error", signal: connection.signal });
		void Promise.allSettled([response]);
		const disconnected = Promise.withResolvers<void>();
		try {
			const { signal, result } = await first.promise;
			const cancelledRead = Promise.allSettled([result]);
			signal.addEventListener(
				"abort",
				() => {
					disconnected.resolve();
				},
				{ once: true },
			);
			await fenceOpened.promise;
			connection.abort();
			await expect(response).rejects.toHaveProperty("name", "AbortError");
			await disconnected.promise;
			const busy = await fetchLoopback(earlierUrl);
			const shell = await fetchLoopback(url);
			expect({
				status: busy.status,
				body: await busy.text(),
				shell: shell.status,
				clientAborted: client.signal.aborted,
			}).toStrictEqual({
				status: 429,
				body: "An earlier source read is in progress.",
				shell: 200,
				clientAborted: false,
			});
			await shell.text();
			release.resolve();
			await expect(cancelledRead).resolves.toStrictEqual([
				{ status: "rejected", reason: new LockCancelledError(fencePath) },
			]);
			const retry = await fetchLoopback(earlierUrl);
			const source = await retry.text();
			const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
			expect({
				status: retry.status,
				earlier: source.includes("Benign published source"),
				pins: pins.records.map((pin) => pin.ref),
				diagnostics: host.diagnostics,
			}).toStrictEqual({ status: 200, earlier: true, pins: [opening.version.ref], diagnostics: [] });
		} finally {
			connection.abort();
			release.resolve();
		}
	});

	it.each([
		{ options: {}, expected: "not-requested" },
		{ options: { launch: false }, expected: "not-requested" },
		{ options: { launch: true }, expected: "failed" },
	])("reports launch truthfully with no opener ($expected)", async ({ options, expected }) => {
		const { client, published } = await fixture();
		const receipt = await client.open({
			target: { kind: "version", ref: published.version.ref },
			viewer: "static",
			...options,
		});
		const response = await fetch(receipt.url);
		expect({ launch: receipt.launch, status: response.status }).toStrictEqual({ launch: expected, status: 200 });
	});

	const openerError = new Error("Host opener unavailable");

	it.each([
		{ outcome: "opened", launch: () => Promise.resolve(), diagnostics: [] },
		{ outcome: "failed", launch: () => Promise.reject(openerError), diagnostics: [openerError] },
	])("uses only the injected opener and reports $outcome", async ({ outcome, launch, diagnostics }) => {
		const urls: string[] = [];
		const deadline = launchDeadline();
		const { host, client, published } = await fixture({
			scheduleLaunchTimeout: deadline.schedule,
			prepareLaunch: () => (url) => {
				urls.push(url);
				return { completion: launch() };
			},
		});
		const receipt = await client.open({
			target: { kind: "version", ref: published.version.ref },
			viewer: "static",
			launch: true,
		});
		expect({ launch: receipt.launch, urls, scheduled: deadline.scheduled }).toStrictEqual({
			launch: outcome,
			urls: [receipt.url],
			scheduled: false,
		});
		expect(host.diagnostics).toStrictEqual(diagnostics);
		expect(host.diagnostics[0]).toBe(diagnostics[0]);
		const response = await fetchLoopback(receipt.url);
		expect(response.status).toBe(200);
	});

	it("returns the original usable inert receipt when the opener ignores its deadline", async () => {
		const invoked = Promise.withResolvers<{ url: string; signal: Readonly<AbortSignal> }>();
		const opener = barrier();
		const deadline = launchDeadline();
		const { client, host, published } = await fixture({
			scheduleLaunchTimeout: deadline.schedule,
			prepareLaunch: (signal) => (url) => {
				invoked.resolve({ url, signal });
				return { completion: opener.promise };
			},
		});
		const pending = client.open({
			target: { kind: "binding", bindingId: published.binding.id },
			viewer: "static",
			launch: true,
		});
		void Promise.allSettled([pending]);
		const { url, signal } = await invoked.promise;
		assert.ok(signal instanceof AbortSignal);
		expect({ delays: deadline.delays, aborted: signal.aborted }).toStrictEqual({ delays: [5000], aborted: false });
		deadline.expire();
		const receipt = await pending;
		const expected = {
			viewerId: "static-viewer",
			url,
			launch: "failed",
			execution: { status: "inert", reason: "Exact source and limited source-derived preview; no authored execution." },
		};
		const response = await fetchLoopback(url);
		const source = await response.text();
		expect({
			receipt,
			aborted: signal.aborted,
			scheduled: deadline.scheduled,
			status: response.status,
			source: source.includes("Benign published source"),
			diagnostics: host.diagnostics,
		}).toStrictEqual({
			receipt: expected,
			aborted: true,
			scheduled: false,
			status: 200,
			source: true,
			diagnostics: [new StaticPreviewLaunchTimeoutError()],
		});
		expect(host.diagnostics[0]).toBe(signal.reason);
		opener.resolve();
		await host.active().close();
		expect({ receipt, diagnostics: host.diagnostics }).toStrictEqual({
			receipt: expected,
			diagnostics: [signal.reason],
		});
		await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
	});

	it.each([{}, { launch: false }])("does not invoke the injected opener without activation (%j)", async (options) => {
		const urls: string[] = [];
		const deadline = launchDeadline();
		const { client, published } = await fixture({
			scheduleLaunchTimeout: deadline.schedule,
			prepareLaunch: () => (url) => {
				urls.push(url);
				return { completion: Promise.resolve() };
			},
		});
		const receipt = await client.open({
			target: { kind: "version", ref: published.version.ref },
			viewer: "static",
			...options,
		});
		expect({ urls, launch: receipt.launch, delays: deadline.delays }).toStrictEqual({
			urls: [],
			launch: "not-requested",
			delays: [],
		});
	});

	it("pins the branch-selected version rather than the newer global head", async () => {
		const { client, published, roots } = await fixture();
		const newer = await client.publish(
			{
				bindingId: published.binding.id,
				expectedBindingGeneration: published.binding.generation,
				base_version: 1,
				versionDescription: "Second",
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "New global head" } }] },
			},
			{ operationId: newOperationId() },
		);
		const selected = await client.checkout(
			{ bindingId: newer.binding.id, expectedBindingGeneration: newer.binding.generation, ref: published.version.ref },
			{ operationId: newOperationId() },
		);
		const receipt = await client.open({
			target: { kind: "binding", bindingId: selected.binding.id },
			viewer: "static",
		});
		const response = await fetch(receipt.url);
		const source = await response.text();
		const root = roots.at(-1);
		assert.ok(root);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect({
			original: source.includes("Benign published source"),
			newer: source.includes("New global head"),
			refs: pins.records.map((pin) => pin.ref),
		}).toStrictEqual({ original: true, newer: false, refs: [published.version.ref] });
	});

	it.each([false, true])("rejects gallery requests through preview admission with launch %s", async (launch) => {
		const { client } = await fixture({ startGallery: startNodeGallery });
		const input = { viewer: "static", target: { kind: "gallery", scope: "session" }, launch };
		await expect(Promise.try(() => client.admitPreview(input).receipt)).rejects.toBeInstanceOf(InputValidationError);
	});

	it("rejects an offered preview when the binding advances before acceptance", async () => {
		const { client, published } = await fixture();
		const preview = client.admitPreview({
			target: { kind: "binding", bindingId: published.binding.id },
			viewer: "static",
		});
		const { url } = await preview.receipt;
		await publishVersion(client, published, "Changed before acceptance");
		expect(preview.accept).toThrow(new AuthoringAdmissionError("stale_runtime"));
		await preview.revoke();
		await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
	});

	it("rejects a binding generation changed during listener startup and drains that listener", async () => {
		const entered = barrier();
		const release = barrier();
		const listener: { value?: InertPreview } = {};
		const launches: string[] = [];
		const { client, published, roots } = await fixture({
			start: async (ref, reader) => {
				listener.value = await startNodeInertPreview(ref, reader);
				entered.resolve();
				await release.promise;
				return listener.value;
			},
			prepareLaunch: () => (url) => {
				launches.push(url);
				return { completion: Promise.resolve() };
			},
		});
		const pending = client.open({
			target: { kind: "binding", bindingId: published.binding.id },
			viewer: "static",
			launch: true,
		});
		const outcome = Promise.allSettled([pending]);
		await entered.promise;
		await client.publish(
			{
				bindingId: published.binding.id,
				expectedBindingGeneration: published.binding.generation,
				base_version: 1,
				versionDescription: "Second",
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "New selection" } }] },
			},
			{ operationId: newOperationId() },
		);
		release.resolve();
		await expect(pending).rejects.toBeInstanceOf(AuthoringAdmissionError);
		await outcome;
		assert.ok(listener.value);
		await expect(fetch(listener.value.url)).rejects.toBeInstanceOf(TypeError);
		const root = roots.at(-1);
		assert.ok(root);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect({ pins: pins.records, launches }).toStrictEqual({ pins: [], launches: [] });
	});

	it("permits an ordinary synchronous append immediately before URL readiness", async () => {
		const { pending } = await openWithReadinessAppend("ordinary");
		const receipt = await pending;
		const response = await fetch(receipt.url);
		expect({ status: response.status, viewerId: receipt.viewerId }).toStrictEqual({
			status: 200,
			viewerId: "static-viewer",
		});
	});

	it("rejects an unchecked synchronous registry append immediately before URL readiness", async () => {
		const { pending, listener, roots, launches } = await openWithReadinessAppend("registry");
		await expect(pending).rejects.toBeInstanceOf(AuthoringAdmissionError);
		assert.ok(listener.value);
		await expect(fetch(listener.value.url)).rejects.toBeInstanceOf(TypeError);
		const root = roots.at(-1);
		assert.ok(root);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect({ pins: pins.records, launches }).toStrictEqual({ pins: [], launches: [] });
	});

	it("uses the injected scoped checked reader and rejects an incomplete snapshot without retaining a pin", async () => {
		const calls: unknown[] = [];
		const { client, published, roots } = await fixture({
			reader: (root, scope) => ({
				readPublished: async (input) => {
					calls.push(input);
					const snapshot = await new PublishedReads(root).read(input, scope);
					return { ...snapshot, truncated: true };
				},
			}),
		});
		await expect(
			client.open({ target: { kind: "version", ref: published.version.ref }, viewer: "static" }),
		).rejects.toBeInstanceOf(InertPreviewError);
		const root = roots.at(-1);
		assert.ok(root);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect({ calls, pins: pins.records }).toStrictEqual({
			calls: [{ ref: published.version.ref, limitBytes: DEFAULT_FILE_INPUT_LIMITS.versionBytes }],
			pins: [],
		});
	});

	it.each(["caller", "dispose", "run"] as const)(
		"interrupts an observed native reference-fence wait on %s without releasing the independent owner",
		verifyFencedCancellation,
	);

	it("cancels checked startup storage work and drains its admitted read before releasing the pins", async () => {
		const entered = barrier();
		const release = barrier();
		const checked = Promise.withResolvers<PromiseSettledResult<ReadSnapshot>[]>();
		const { host, client, published, roots } = await fixture({
			reader: (root, scope) => ({
				readPublished: (input) => {
					const file = join(root.versionPath(input.ref), "files", "index.html");
					const read = new PublishedReads(root, {
						openRead: (path) => gatedFileOpen(path, file, entered.resolve, release.promise),
					}).read(input, scope);
					checked.resolve(Promise.allSettled([read]));
					return read;
				},
			}),
		});
		const root = roots.at(-1);
		assert.ok(root);
		const controller = new AbortController();
		const reason = new Error("Caller stopped during checked source read");
		const pending = client.open(
			{ target: { kind: "version", ref: published.version.ref }, viewer: "static" },
			{ signal: controller.signal },
		);
		const outcome = Promise.allSettled([pending]);
		const inspectPins = () => root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		await Promise.race([entered.promise, pending.then(() => assert.fail("Preview opened without checked source"))]);
		controller.abort(reason);
		try {
			const pins = await inspectPins();
			expect({
				refs: pins.records.map((pin) => pin.ref),
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({ refs: [published.version.ref, published.version.ref], lease: "held" });
		} finally {
			release.resolve();
			await outcome;
		}
		const payload = join(root.versionPath(published.version.ref), "files");
		await expect(checked.promise).resolves.toStrictEqual([
			{ status: "rejected", reason: new LockCancelledError(payload) },
		]);
		await expect(outcome).resolves.toStrictEqual([
			{ status: "rejected", reason: new AuthoringCallCancelledError(reason) },
		]);
		const pins = await inspectPins();
		expect({ pins: pins.records, diagnostics: host.diagnostics }).toStrictEqual({ pins: [], diagnostics: [] });
		await host.active().close();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it.each([
		{
			mode: "cancellation",
			interrupt: (controller: Pick<AbortController, "abort">) => {
				const reason = new Error("Caller stopped startup");
				controller.abort(reason);
				return new AuthoringCallCancelledError(reason);
			},
		},
		{
			mode: "defect",
			interrupt: (_controller: Pick<AbortController, "abort">, defect: Readonly<Error>) => defect,
		},
	])("preserves startup $mode and a failed close", async ({ interrupt }) => {
		const entered = barrier();
		const release = barrier();
		const cleanup = new Error("Native close fixture failure");
		const defect = new TypeError("Viewer ID fixture failure");
		let allowClose = false;
		releases.push(() => {
			allowClose = true;
		});
		const listener: { value?: InertPreview } = {};
		const { client, published, roots, host } = await fixture({
			viewerId: () => {
				throw defect;
			},
			start: async (ref, reader) => {
				const preview = await startNodeInertPreview(ref, reader);
				listener.value = preview;
				entered.resolve();
				await release.promise;
				return {
					...preview,
					close: retryableClose(preview, () => allowClose, cleanup),
				};
			},
		});
		const controller = new AbortController();
		const pending = client.open(
			{ target: { kind: "version", ref: published.version.ref }, viewer: "static" },
			{ signal: controller.signal },
		);
		const outcome = Promise.allSettled([pending]);
		await entered.promise;
		const startup = interrupt(controller, defect);
		release.resolve();
		const failure = new AggregateError([startup, cleanup], "Static viewer startup and cleanup failed", {
			cause: startup,
		});
		await expect(pending).rejects.toStrictEqual(failure);
		await outcome;
		const root = roots.at(-1);
		assert.ok(root);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		assert.ok(listener.value);
		const response = await fetchLoopback(listener.value.url);
		expect({
			refs: pins.records.map((pin) => pin.ref),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			status: response.status,
			diagnostics: host.diagnostics,
		}).toStrictEqual({ refs: [published.version.ref], lease: "held", status: 200, diagnostics: [failure] });
		allowClose = true;
		await host.active().close();
		await expect(fetchLoopback(listener.value.url)).rejects.toBeInstanceOf(TypeError);
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("does not transfer ownership to a successful caller's abort signal", async () => {
		const { host, client, published } = await fixture();
		const controller = new AbortController();
		const receipt = await client.open(
			{ target: { kind: "version", ref: published.version.ref }, viewer: "static" },
			{ signal: controller.signal },
		);
		controller.abort();
		const response = await fetchLoopback(receipt.url);
		expect(response.status).toBe(200);
		await host.active().close();
		await expect(fetchLoopback(receipt.url)).rejects.toBeInstanceOf(TypeError);
	});

	it.each(["caller", "run"] as const)(
		"keeps the viewer and its checked reader usable after receipt and %s abort",
		verifyReadyPreviewAfterAbort,
	);

	it.each(["caller", "dispose", "shutdown", "branch"] as const)(
		"closes a late native listener after %s revokes startup",
		verifyLateListener,
	);

	it("rejects binding admission while an earlier tree handler delays lifecycle revocation", async () => {
		const { host, client, published, anchor } = await fixture();
		const entered = barrier();
		const release = barrier();
		host.controls.tree = async () => {
			entered.resolve();
			await release.promise;
		};
		const navigation = host.runtime.session.navigateTree(anchor);
		await entered.promise;
		expect(client.signal.aborted).toBe(false);
		await expect(
			Promise.try(() =>
				client.open({ target: { kind: "binding", bindingId: published.binding.id }, viewer: "static" }),
			),
		).rejects.toBeInstanceOf(AuthoringAdmissionError);
		release.resolve();
		await navigation;
	});

	it.each([
		{ phase: "transfer", steps: ["append", "transfer"], transferCount: 0 },
		{ phase: "acceptance", steps: ["transfer", "append"], transferCount: 1 },
	] as const)(
		"rejects trusted gallery launch when the leaf advances before $phase",
		async ({ steps, transferCount }) => {
			const url = `http://127.0.0.1:32123/p/${"ab".repeat(32)}/gallery`;
			const transfers: string[] = [];
			const closes: string[] = [];
			const { host, client } = await fixture({
				startGallery: () =>
					Promise.resolve({
						url,
						execution: { status: "inert", reason: "Fixture gallery" },
						close: () => {
							closes.push(url);
							return Promise.resolve();
						},
					}),
				prepareLaunch: () => (location, requireCurrent) => {
					const actions = {
						append: () => {
							manager.appendCustomEntry("Ordinary gallery branch append", {});
						},
						transfer: () => {
							requireCurrent();
							transfers.push(location);
						},
					};
					for (const step of steps) {
						actions[step]();
					}
					return { completion: Promise.resolve() };
				},
			});
			const manager = host.runtime.session.sessionManager;
			const leaf = manager.getLeafId();
			const pending = client.open({ target: { kind: "gallery", scope: "session" }, viewer: "static", launch: true });
			await expect(pending).rejects.toStrictEqual(new AuthoringAdmissionError("stale_runtime"));
			expect({
				transfers,
				closes,
				leafChanged: leaf !== manager.getLeafId(),
				clientAborted: client.signal.aborted,
			}).toStrictEqual({
				transfers: [url].slice(0, transferCount),
				closes: [url],
				leafChanged: true,
				clientAborted: false,
			});
		},
	);

	it("returns the usable trusted gallery URL after a current handoff fails", async () => {
		const failure = new Error("Fixture opener failed");
		const transfers: string[] = [];
		const { host, client } = await fixture({
			startGallery: startNodeGallery,
			prepareLaunch: () => (url, requireCurrent) => {
				requireCurrent();
				transfers.push(url);
				return { completion: Promise.reject(failure) };
			},
		});
		const receipt = await client.open({
			target: { kind: "gallery", scope: "session" },
			viewer: "static",
			launch: true,
		});
		const response = await fetchLoopback(receipt.url);
		expect({ receipt, transfers, status: response.status, diagnostics: host.diagnostics }).toStrictEqual({
			receipt: {
				viewerId: "static-viewer",
				url: transfers[0],
				launch: "failed",
				execution: { status: "inert", reason: "Read-only trusted gallery; no authored execution." },
			},
			transfers: [receipt.url],
			status: 200,
			diagnostics: [failure],
		});
	});

	it("permits a leaf advance during trusted gallery startup without launch", async () => {
		const { host, client } = await fixture({
			startGallery: async (scope, read, isRequestActive) => {
				const gallery = await startNodeGallery(scope, read, isRequestActive);
				manager.appendCustomEntry("Ordinary gallery branch append", {});
				return gallery;
			},
			prepareLaunch: () => assert.fail("No-launch open called the opener"),
		});
		const manager = host.runtime.session.sessionManager;
		const leaf = manager.getLeafId();
		const receipt = await client.open({
			target: { kind: "gallery", scope: "session" },
			viewer: "static",
			launch: false,
		});
		const response = await fetchLoopback(receipt.url);
		expect({
			launch: receipt.launch,
			leafChanged: leaf !== manager.getLeafId(),
			status: response.status,
		}).toStrictEqual({
			launch: "not-requested",
			leafChanged: true,
			status: 200,
		});
	});

	it.each([
		{
			opening: "accepted handoff",
			openGallery: async (client: AuthoringClient) => {
				const handoff = client.admitGalleryLaunch("session");
				const result = await handoff.launch();
				handoff.accept(result);
				return result;
			},
			expected: "opened",
			expectedLaunches: 1,
		},
		{
			opening: "accepted trusted explicit launch",
			openGallery: async (client: AuthoringClient) => {
				const receipt = await client.open({
					target: { kind: "gallery", scope: "session" },
					viewer: "static",
					launch: true,
				});
				return receipt.launch;
			},
			expected: "opened",
			expectedLaunches: 1,
		},
		{
			opening: "explicit no-launch open",
			openGallery: async (client: AuthoringClient) => {
				const receipt = await client.open({
					target: { kind: "gallery", scope: "session" },
					viewer: "static",
					launch: false,
				});
				return receipt.launch;
			},
			expected: "not-requested",
			expectedLaunches: 0,
		},
	])(
		"checks the navigation branch again at response dispatch after $opening",
		async ({ openGallery, expected, expectedLaunches }) => {
			const origin = "http://127.0.0.1:32123";
			const capability = "ab".repeat(32);
			const path = `/p/${capability}/gallery`;
			const handlers: LoopbackHandler<Promise<LoopbackResponse>>[] = [];
			const launched: string[] = [];
			const { host, client } = await fixture({
				startGallery: (scope, read, isRequestActive) =>
					startGallery(scope, {
						read,
						isRequestActive,
						capability: () => capability,
						listen: (handler) => {
							handlers.push(handler);
							return Promise.resolve({ origin, close: () => Promise.resolve() });
						},
					}),
				prepareLaunch: () => (url, requireCurrent) => {
					requireCurrent();
					launched.push(url);
					return { completion: Promise.resolve() };
				},
			});
			const launch = await openGallery(client);
			expect({ launch, launched }).toStrictEqual({
				launch: expected,
				launched: [`${origin}${path}`].slice(0, expectedLaunches),
			});
			const [route] = handlers;
			assert.ok(route !== undefined);
			const prepare = async () => {
				const response = await route({ method: "GET", target: path, hosts: ["127.0.0.1:32123"] });
				assert.ok(typeof response === "function");
				return response;
			};
			const manager = host.runtime.session.sessionManager;
			const beforeAppend = await prepare();
			manager.appendCustomEntry("Ordinary gallery branch append", {});
			const afterAppend = beforeAppend();
			const beforeCompaction = await prepare();
			const leaf = manager.getLeafId();
			assert.ok(leaf !== null);
			const compaction = manager.appendCompaction("Gallery branch compaction", leaf, 100);
			expect(
				[afterAppend, beforeCompaction()].map(({ status, body }) => ({
					status,
					showsSource: body.includes("Source"),
				})),
			).toStrictEqual([
				{ status: 200, showsSource: true },
				{ status: 200, showsSource: true },
			]);

			const beforeBranchChange = await prepare();
			manager.branch(leaf);
			manager.appendCustomEntry("Different gallery branch suffix", {});
			expect({ clientActive: !client.signal.aborted, response: beforeBranchChange() }).toStrictEqual({
				clientActive: true,
				response: previewResponse(404, "Not found"),
			});

			manager.branch(compaction);
			const beforeDispose = await prepare();
			client.dispose();
			expect(beforeDispose()).toStrictEqual(previewResponse(404, "Not found"));
		},
	);

	it("checks the gallery result again before handing off a viewer", async () => {
		const started = barrier();
		const resume = barrier();
		const selections: unknown[] = [];
		const { client, published, roots } = await fixture({
			start: async (ref, reader, previous, selection) => {
				selections.push(selection);
				started.resolve();
				await resume.promise;
				return startNodeInertPreview(ref, reader, previous);
			},
		});
		const { url } = await client.open({ target: { kind: "gallery", scope: "session" }, viewer: "static" });
		const target = `${url}/open/${published.version.ref.artefactId}/1?scope=session&query=`;
		const headers = { "Sec-Fetch-Site": "same-origin", Origin: new URL(url).origin };
		const get = await fetchLoopback(target);
		const crossOrigin = await fetch(target, { method: "POST", headers: { ...headers, "Sec-Fetch-Site": "same-site" } });
		const wrongOrigin = await fetch(target, { method: "POST", headers: { ...headers, Origin: "https://example.org" } });
		const missing = await fetch(`${target}absent`, { method: "POST", headers });
		expect({
			statuses: [get.status, crossOrigin.status, wrongOrigin.status, missing.status],
			selections,
		}).toStrictEqual({
			statuses: [404, 404, 404, 409],
			selections: [],
		});

		const pending = fetch(target, { method: "POST", headers, redirect: "manual" });
		await expect(Promise.race([started.promise.then(() => "started"), pending])).resolves.toBe("started");
		await client.publish(
			{
				bindingId: published.binding.id,
				expectedBindingGeneration: published.binding.generation,
				base_version: published.version.ref.version,
				versionDescription: "Superseding publication",
				source: {
					kind: "files",
					files: [{ path: "index.html", content: { kind: "utf8", text: "<p>New version</p>" } }],
				},
			},
			{ operationId: newOperationId() },
		);
		resume.resolve();
		const response = await pending;
		const root = roots.at(-1);
		assert.ok(root);
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect({
			status: response.status,
			redirect: response.headers.has("location"),
			selections,
			pins: pins.records,
		}).toStrictEqual({
			status: 409,
			redirect: false,
			selections: [undefined],
			pins: [],
		});
	});

	it("denies gallery reads before tree revocation and closes the listener when the lifecycle catches up", async () => {
		const entered = barrier();
		const release = barrier();
		const closed = barrier();
		const { host, client, anchor } = await fixture({
			startGallery: async (scope, read) => {
				const gallery = await startNodeGallery(scope, read);
				return {
					...gallery,
					close: async () => {
						await gallery.close();
						closed.resolve();
					},
				};
			},
		});
		const { url } = await client.open({ target: { kind: "gallery", scope: "session" }, viewer: "static" });
		const first = await fetchLoopback(url);
		await first.text();
		host.controls.tree = async () => {
			entered.resolve();
			await release.promise;
		};
		const navigation = host.runtime.session.navigateTree(anchor);
		await entered.promise;
		const transitioning = await fetchLoopback(url);
		const explanation = await transitioning.text();
		expect({
			before: first.status,
			during: transitioning.status,
			active: !client.signal.aborted,
			explanation,
		}).toStrictEqual({
			before: 200,
			during: 409,
			active: true,
			explanation: "Pi is changing sessions. Reopen the gallery when Pi is ready.",
		});
		release.resolve();
		await navigation;
		await closed.promise;
		await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
	});

	it("revokes only the owning gallery on client disposal", async () => {
		const closed = barrier();
		const { host, client } = await fixture({
			startGallery: async (scope, read) => {
				const gallery = await startNodeGallery(scope, read);
				return {
					...gallery,
					close: async () => {
						await gallery.close();
						closed.resolve();
					},
				};
			},
		});
		const caller = new AbortController();
		const { url } = await client.open(
			{ target: { kind: "gallery", scope: "global" }, viewer: "static" },
			{ signal: caller.signal },
		);
		caller.abort();
		const live = await fetchLoopback(url);
		expect(live.status).toBe(200);
		await live.text();
		client.dispose();
		await closed.promise;
		await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
		const other = host.active().connect("other-gallery-client");
		await expect(other.list({ scope: "global" })).resolves.toMatchObject({
			items: [expect.objectContaining({ title: "Source" })],
		});
	});

	it.each(["dispose", "branch"] as const)(
		"revokes a successful viewer on %s without closing the runtime",
		verifyOwnedRevocation,
	);

	it.each(["caller", "shutdown", "run", "caller and run"] as const)(
		"drains the listener and pin on %s cancellation without waiting for the opener",
		verifyPendingLaunchCancellation,
	);

	it("preserves the opener rejection that precedes caller cancellation in the same turn", async () => {
		const entered = barrier();
		const opener = barrier();
		const controller = new AbortController();
		const error = new Error("Host opener failed");
		const reason = new Error("Caller cancelled after the opener failed");
		const { host, client, published } = await fixture({
			prepareLaunch: () => () => {
				entered.resolve();
				return { completion: opener.promise };
			},
		});
		const pending = client.open(
			{ target: { kind: "version", ref: published.version.ref }, viewer: "static", launch: true },
			{ signal: controller.signal },
		);
		const outcome = Promise.allSettled([pending]);
		await entered.promise;
		opener.reject(error);
		controller.abort(reason);
		await expect(outcome).resolves.toStrictEqual([
			{ status: "rejected", reason: new AuthoringCallCancelledError(reason) },
		]);
		expect(host.diagnostics).toStrictEqual([error]);
		expect(host.diagnostics[0]).toBe(error);
	});

	it.each(["publish", "checkout"] as const)(
		"rejects a binding %s that races with the opener and drains the obsolete listener",
		async (mutation) => {
			const entered = barrier();
			const release = barrier();
			const urls: string[] = [];
			const { client, published, roots } = await fixture({
				scheduleLaunchTimeout: launchDeadline().schedule,
				prepareLaunch: () => (url) => {
					urls.push(url);
					entered.resolve();
					return { completion: release.promise };
				},
			});
			const pending = client.open({
				target: { kind: "binding", bindingId: published.binding.id },
				viewer: "static",
				launch: true,
			});
			const outcome = Promise.allSettled([pending]);
			await entered.promise;
			await changeSelection(client, published, mutation);
			release.resolve();
			await expect(pending).rejects.toBeInstanceOf(AuthoringAdmissionError);
			await outcome;
			const [url] = urls;
			assert.ok(url !== undefined);
			await expect(fetch(url)).rejects.toBeInstanceOf(TypeError);
			const root = roots.at(-1);
			assert.ok(root);
			const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
			expect({ launches: urls.length, pins: pins.records }).toStrictEqual({ launches: 1, pins: [] });
		},
	);

	it.each(["dispose", "shutdown"] as const)(
		"reports native close failure during %s without claiming runtime drainage succeeded",
		verifyCloseFailure,
	);

	it(
		"recovers a rejected close inside the actual preview listener before releasing its reader, pin and root",
		verifyListenerCloseRecovery,
	);

	it.each([
		{ removal: "succeeds", pinFailure: undefined },
		{ removal: "fails", pinFailure: new Error("Pin removal failed") },
	])("retries listener closure after session replacement when pin removal $removal", verifyShutdownRetry);

	const cancelled = new Error("Caller stopped the check");
	const closeFailure = new Error("Browser close failed");

	it.each([
		{
			closing: "succeeds",
			firstClose: () => Promise.resolve(),
			expected: new AuthoringCallCancelledError(cancelled),
			attempts: [[]],
		},
		{
			closing: "fails",
			firstClose: () => Promise.reject(closeFailure),
			expected: closeFailure,
			attempts: [[], []],
		},
	])(
		"reports the outcome of an interrupted capture when browser shutdown $closing",
		async ({ firstClose, expected, attempts }) => {
			const started = barrier();
			const done = barrier();
			const close = vi.fn<() => Promise<void>>(() => Promise.resolve()).mockImplementationOnce(firstClose);
			const { host, published } = await fixture({}, undefined, undefined, {
				deadline: () => ({ signal: new AbortController().signal, remaining: () => 120_000 }),
				open: () =>
					Promise.resolve({
						capture: async () => {
							started.resolve();
							await done.promise;
							return {};
						},
						close: () => {
							done.resolve();
							return close();
						},
					}),
				save: () => Promise.reject(new Error("Unexpected save")),
			});
			const caller = new AbortController();
			const runtime = host.active();
			const check = runtime.check("static-open", { ref: published.version.ref }, caller.signal);
			await Promise.race([started.promise, check]);
			caller.abort(cancelled);
			await expect(check).rejects.toStrictEqual(expected);
			await runtime.close();
			expect(close.mock.calls).toStrictEqual(attempts);
		},
	);

	it("releases the lease without a cleanup retry if the check times out before pin acquisition", async () => {
		const retries: number[] = [];
		const failure = vi.fn<() => LockTimeoutError | undefined>();
		const { host, published, roots } = await fixture(
			{
				scheduleCloseRetry: (_retry, delay) => {
					retries.push(delay);
				},
			},
			undefined,
			referenceLocks(failure),
			{
				deadline: () => ({ signal: new AbortController().signal, remaining: () => 120_000 }),
				open: () => Promise.reject(new Error("Unexpected browser open")),
				save: () => Promise.reject(new Error("Unexpected save")),
			},
		);
		const old = host.active();
		const root = roots.at(-1);
		assert.ok(root);
		const timeout = new LockTimeoutError(join(root.paths.locks, "references.lock"), 100);
		failure.mockClear().mockReturnValue(timeout);
		try {
			const [check] = await Promise.allSettled([old.check("static-open", { ref: published.version.ref })]);
			const [shutdown] = await Promise.allSettled([old.shutdown()]);
			expect({
				check,
				shutdown,
				attempts: failure.mock.calls,
				retries,
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({
				check: { status: "rejected", reason: timeout },
				shutdown: { status: "fulfilled", value: undefined },
				attempts: [[]],
				retries: [],
				lease: "free",
			});
		} finally {
			failure.mockReset();
			await old.close();
		}
	});

	it("reports a check pin release failure and frees the lease for another runtime to reap the pin", async () => {
		const retries: number[] = [];
		const failure = vi.fn<() => Error | undefined>();
		const { host, published, roots } = await fixture(
			{
				scheduleCloseRetry: (_retry, delay) => {
					retries.push(delay);
				},
			},
			undefined,
			referenceLocks(failure),
			{
				deadline: () => ({ signal: new AbortController().signal, remaining: () => 120_000 }),
				open: () =>
					Promise.resolve({
						capture: ({ viewport }) => Promise.resolve({ measurement: viewport, png: new Uint8Array([1]) }),
						close: () => {
							failure.mockReturnValue(timeout);
							return Promise.resolve();
						},
					}),
				save: () => Promise.reject(new Error("Unexpected save")),
			},
		);
		const old = host.active();
		const root = roots.at(-1);
		assert.ok(root);
		const timeout = new LockTimeoutError(join(root.paths.locks, "references.lock"), 100);
		const observer = await StoreRoot.open(root.path);
		const { ref } = published.version;
		try {
			await expect(old.check("static-open", { ref })).rejects.toBe(timeout);
			await old.shutdown();
			const reaped = await observer.run((scope) => new ActiveUses(observer).fenced(scope, (fence) => fence.reap()));
			expect({
				retries,
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
				reaped: reaped.removed.map((pin) => pin.ref),
			}).toStrictEqual({ retries: [], lease: "free", reaped: [ref] });
		} finally {
			failure.mockReset();
			await old.close();
			await observer.close();
		}
	});

	it("pins check inputs through library reads, capture and a retried listener close", async () => {
		const closing = barrier();
		const release = barrier();
		const failure = new Error("Listener close failed");
		const close = vi
			.fn<() => Promise<void>>(() => Promise.resolve())
			.mockImplementationOnce(async () => {
				closing.resolve();
				await release.promise;
				throw failure;
			});
		const snapshots: (readonly ActiveUseRecord[])[] = [];
		const { host, published, roots } = await fixture({}, undefined, undefined, {
			deadline: () => ({ signal: new AbortController().signal, remaining: () => 120_000 }),
			open: async ({ publication, readLibraries }) => {
				snapshots.push(await pins());
				await readLibraries(publication.version.libraryBundleId);
				return {
					capture: async ({ viewport }) => {
						snapshots.push(await pins());
						return { measurement: viewport, png: new Uint8Array([1]) };
					},
					close,
				};
			},
			save: () => Promise.reject(new Error("Unexpected save")),
		});
		const old = host.active();
		const root = roots.at(-1);
		assert.ok(root);
		const observer = await StoreRoot.open(root.path);
		const pins = async () => {
			const page = await observer.run((scope) => new ActiveUses(observer).fenced(scope, (fence) => fence.inspect()));
			return page.records;
		};
		const { ref, libraryBundleId } = published.version;
		const check = old.check("static-open", { ref });
		const outcome = Promise.allSettled([check]);
		try {
			await Promise.race([closing.promise, check]);
			const held = await pins();
			const [record] = held;
			assert.ok(record);
			const expected = [
				{
					id: record.id,
					storageId: root.identity.storageId,
					ownerNonce: root.leaseId,
					ownerFile: root.leaseFileIdentity,
					ref,
					libraryBundleId,
				},
			];
			expect(held).toStrictEqual(expected);
			expect(snapshots).toStrictEqual([expected, expected, expected, expected, expected]);
			release.resolve();
			await expect(check).rejects.toBe(failure);
			await expect(pins()).resolves.toStrictEqual(expected);
			await old.close();
			await expect(pins()).resolves.toStrictEqual([]);
		} finally {
			release.resolve();
			await outcome;
			await old.close();
			await observer.close();
		}
	});

	it("retries check image removal after session replacement without a static viewer", async () => {
		const retries: (() => Promise<void>)[] = [];
		const remove = vi
			.fn<() => Promise<void>>(() => Promise.resolve())
			.mockRejectedValueOnce(new Error("Image removal failed"));
		const { host, published, roots } = await fixture(
			{
				scheduleCloseRetry: (retry) => {
					retries.push(retry);
				},
			},
			undefined,
			undefined,
			{
				deadline: () => ({ signal: new AbortController().signal, remaining: () => 120_000 }),
				open: () =>
					Promise.resolve({
						capture: ({ viewport }) => Promise.resolve({ measurement: viewport, png: new Uint8Array([1]) }),
						close: () => Promise.resolve(),
					}),
				save: (report) => Promise.resolve({ report: { ...report, shots: [] }, close: remove }),
			},
		);
		const old = host.active();
		const root = roots.at(-1);
		assert.ok(root);
		try {
			await old.check("static-open", { ref: published.version.ref });
			await host.runtime.newSession();
			const retry = retries.shift();
			assert.ok(retry);
			expect({
				calls: remove.mock.calls,
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({ calls: [[]], lease: "held" });
			await retry();
			expect({
				calls: remove.mock.calls,
				retries,
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({ calls: [[], []], retries: [], lease: "free" });
		} finally {
			await old.close();
		}
	});

	it("reads only the pinned library bundle and retains the pin until the interactive listener closes", async () => {
		const entered = barrier();
		const release = barrier();
		const bundles: unknown[] = [];
		const { host, client, published, roots } = await fixture({
			start: (ref, reader) =>
				startNodeInertPreview(ref, {
					...reader,
					startInteractivePreview: async (_origin, snapshot, readLibraries) => {
						const files = await readLibraries(snapshot.version.libraryBundleId);
						bundles.push(
							parseCaptureInventory(files?.inventory).digest,
							...(await Promise.allSettled([readLibraries(unrelated.id)])),
						);
						return {
							url: `http://127.0.0.1:8080/${"cd".repeat(32)}/files/index.html`,
							diagnostics: [],
							omittedDiagnostics: 0,
							close: () => {
								entered.resolve();
								return release.promise;
							},
						};
					},
				}),
		});
		const root = roots.at(-1);
		assert.ok(root);
		const unrelated = libraryBundleInfo(
			await root.run((scope) =>
				new LibraryBundles(root).ensure(
					[{ path: "unrelated.js", content: { kind: "utf8", text: "export {};" } }],
					scope,
				),
			),
		);
		await client.open({ target: { kind: "version", ref: published.version.ref }, viewer: "static" });
		expect(bundles).toStrictEqual([
			published.version.libraryBundleId,
			{ status: "rejected", reason: new InputValidationError("Library bundle does not match the pinned version") },
		]);
		const closing = host.active().close();
		await entered.promise;
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect(pins.records.map((pin) => pin.ref)).toStrictEqual([published.version.ref]);
		release.resolve();
		await closing;
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("keeps the lease and pin until native listener closure drains", async () => {
		const entered = barrier();
		const release = barrier();
		const { host, client, published, roots } = await fixture({
			start: async (ref, reader) => {
				const preview = await startNodeInertPreview(ref, reader);
				return {
					...preview,
					close: async () => {
						await preview.close();
						entered.resolve();
						await release.promise;
					},
				};
			},
		});
		const receipt = await client.open({ target: { kind: "version", ref: published.version.ref }, viewer: "static" });
		const root = roots.at(-1);
		assert.ok(root);
		const closing = host.active().close();
		await entered.promise;
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		expect(pins.records.map((pin) => pin.ref)).toStrictEqual([published.version.ref]);
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
		await expect(fetch(receipt.url)).rejects.toBeInstanceOf(TypeError);
		release.resolve();
		await closing;
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});
});

async function followingFixture(locks?: KernelLockProvider) {
	const previews: {
		readonly read: ReadFollowing | undefined;
		readonly open: Parameters<StaticPreviewDependencies["start"]>[1]["openFollowing"];
		readonly selection: Parameters<StaticPreviewDependencies["start"]>[3];
	}[] = [];
	const host = await fixture(
		{
			start: (ref, reader, previous, selection) => {
				previews.push({ read: reader.readFollowing, open: reader.openFollowing, selection });
				return startNodeInertPreview(ref, reader, previous);
			},
		},
		undefined,
		locks,
	);
	return { ...host, previews };
}

async function follow(read: ReadFollowing, version?: number, signal = new AbortController().signal) {
	const response: { current?: () => boolean } = {};
	const snapshot = await read.read(
		version,
		(guard) => {
			response.current = guard;
		},
		signal,
	);
	const { current } = response;
	assert.ok(current);
	return { snapshot, current };
}

function publishVersion(
	client: AuthoringClient,
	from: PublicationReceipt,
	text: string,
	base = from.version.ref.version,
) {
	return client.publish(
		{
			bindingId: from.binding.id,
			expectedBindingGeneration: from.binding.generation,
			base_version: base,
			versionDescription: text,
			source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text } }] },
		},
		{ operationId: newOperationId() },
	);
}

async function verifyPreviousSourceAdmission(mode: "idle" | "run") {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const native = new KernelLocks();
	const referenceFence: { path?: string } = {};
	let fenceAttempts = 0;
	const capability = "ab".repeat(32);
	const hostName = "127.0.0.1:32123";
	const handlers: LoopbackHandler<LoopbackResponse | Promise<LoopbackResponse>>[] = [];
	const { host, client, published, roots, startRun } = await fixture(
		{
			start: (ref, reader, previousSource) => {
				assert.ok(previousSource);
				return startInertPreview(ref, {
					readPublished: reader.readPublished,
					previousSource,
					capability: () => capability,
					listen: (route) => {
						handlers.push(route);
						return Promise.resolve({ origin: `http://${hostName}`, close: () => Promise.resolve() });
					},
				});
			},
			prepareLaunch: () => (_url, requireCurrent) => {
				requireCurrent();
				return { completion: Promise.resolve() };
			},
		},
		undefined,
		{
			acquire: (path, options) => {
				if (path === referenceFence.path) {
					fenceAttempts += 1;
				}
				return native.acquire(path, options);
			},
			probe: (path) => native.probe(path),
		},
	);
	const opening = await publishVersion(client, published, "Opening version");
	const manager = host.runtime.session.sessionManager;
	const beforeOpening = manager.getLeafId();
	assert.ok(beforeOpening !== null);
	manager.appendCustomEntry("Earlier source viewer opening branch", {});
	const run = mode === "run" ? await startRun() : undefined;
	try {
		const caller = new AbortController();
		const receipt = await client.open(
			{ target: { kind: "version", ref: opening.version.ref }, viewer: "static", launch: mode === "run" },
			{ signal: caller.signal },
		);
		expect(receipt.launch).toBe(mode === "run" ? "opened" : "not-requested");
		const [route] = handlers;
		const root = roots.at(-1);
		assert.ok(route && root);
		referenceFence.path = join(root.paths.locks, "references.lock");
		const request = () =>
			route({
				method: "GET",
				target: new URL("versions/1/entry-source", receipt.url).pathname,
				hosts: [hostName],
			});
		const prepare = async () => {
			const before = fenceAttempts;
			const response = await request();
			expect(fenceAttempts).toBeGreaterThan(before);
			assert.ok(typeof response === "function");
			return response;
		};
		caller.abort();
		const beforeRunEnd = await prepare();
		await run?.abort();
		const afterRunEnd = beforeRunEnd();
		expect({ status: afterRunEnd.status, source: afterRunEnd.body.includes("Benign published source") }).toStrictEqual({
			status: 200,
			source: true,
		});

		const beforeNavigation = manager.getLeafId();
		assert.ok(beforeNavigation !== null);
		manager.appendCustomEntry("Earlier source navigation branch", {});
		const prepared = await prepare();
		manager.branch(beforeNavigation);
		manager.appendCustomEntry("Earlier source navigation sibling", {});
		const refusedDispatch = prepared();

		manager.branch(beforeOpening);
		manager.appendCustomEntry("Earlier source viewer sibling", {});
		const attempts = fenceAttempts;
		const response = await request();
		const refusedRead = typeof response === "function" ? response() : response;
		const denied = previewResponse(404, "Not found");
		expect({ activeClient: !client.signal.aborted, refusedDispatch, refusedRead, fenceAttempts }).toStrictEqual({
			activeClient: true,
			refusedDispatch: denied,
			refusedRead: denied,
			fenceAttempts: attempts,
		});
	} finally {
		await run?.abort();
	}
}

async function verifyReadyPreviewAfterAbort(mode: "caller" | "run") {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const captured: { readPublished?: CheckedPublishedReader["readPublished"] } = {};
	const { host, client, published, startRun } = await fixture({
		reader: (root, scope) => {
			const readPublished: CheckedPublishedReader["readPublished"] = (input) =>
				new PublishedReads(root).read(input, scope);
			captured.readPublished = readPublished;
			return { readPublished };
		},
	});
	const controller = new AbortController();
	const run = mode === "run" ? await startRun() : undefined;
	try {
		const input = { target: { kind: "version", ref: published.version.ref }, viewer: "static" } as const;
		const receipt = await (run === undefined ? client.open(input, { signal: controller.signal }) : client.open(input));
		controller.abort();
		await run?.abort();
		const { readPublished } = captured;
		assert.ok(readPublished);
		const snapshot = await readPublished({
			ref: published.version.ref,
			limitBytes: DEFAULT_FILE_INPUT_LIMITS.versionBytes,
		});
		const response = await fetchLoopback(receipt.url);
		expect({
			aborted: (run?.signal ?? controller.signal).aborted,
			clientAborted: client.signal.aborted,
			ref: snapshot.version.ref,
			truncated: snapshot.truncated,
			status: response.status,
		}).toStrictEqual({
			aborted: true,
			clientAborted: false,
			ref: published.version.ref,
			truncated: false,
			status: 200,
		});
		await host.active().close();
		await expect(fetchLoopback(receipt.url)).rejects.toBeInstanceOf(TypeError);
	} finally {
		await run?.abort();
	}
}

async function verifyPendingLaunchCancellation(mode: "caller" | "shutdown" | "run" | "caller and run") {
	// Pi schedules background reconciliation on settle; leave it queued through the shutdown assertions.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const invoked = Promise.withResolvers<{ url: string; signal: Readonly<AbortSignal> }>();
	const opener = barrier();
	const closeEntered = barrier();
	const allowClose = barrier();
	const deadline = launchDeadline();
	const { client, host, published, roots, startRun } = await fixture({
		scheduleLaunchTimeout: deadline.schedule,
		start: async (ref, reader) => {
			const preview = await startNodeInertPreview(ref, reader);
			return {
				...preview,
				close: async () => {
					closeEntered.resolve();
					await allowClose.promise;
					await preview.close();
				},
			};
		},
		prepareLaunch: (signal) => (url) => {
			invoked.resolve({ url, signal });
			return { completion: opener.promise };
		},
	});
	const root = roots.at(-1);
	assert.ok(root);
	const observer = await StoreRoot.open(root.path);
	const run = mode === "run" || mode === "caller and run" ? await startRun() : undefined;
	try {
		const controller = new AbortController();
		const reason = new Error("Caller stopped waiting for the opener");
		const input = {
			target: { kind: "binding", bindingId: published.binding.id },
			viewer: "static",
			launch: true,
		} as const;
		const pending = mode === "run" ? client.open(input) : client.open(input, { signal: controller.signal });
		let openSettled = false;
		const outcome = Promise.try(async () => {
			const result = await Promise.allSettled([pending]);
			openSettled = true;
			return result;
		});
		const { url, signal } = await invoked.promise;
		assert.ok(signal instanceof AbortSignal && deadline.scheduled);
		let shutdownSettled = false;
		const shutdown =
			mode === "shutdown"
				? Promise.try(async () => {
						await host.active().close();
						shutdownSettled = true;
					})
				: undefined;
		void Promise.allSettled(shutdown === undefined ? [] : [shutdown]);
		if (mode === "caller" || mode === "caller and run") {
			controller.abort(reason);
		}
		await run?.abort();
		expect({
			aborted: signal.aborted,
			clientAborted: client.signal.aborted,
			runAborted: run?.signal.aborted,
		}).toStrictEqual({
			aborted: true,
			clientAborted: mode === "shutdown",
			runAborted: run === undefined ? undefined : true,
		});
		await closeEntered.promise;
		const pins = await observer.run((scope) => new ActiveUses(observer).fenced(scope, (fence) => fence.inspect()));
		expect({
			pins: pins.records.map((pin) => pin.ref),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			openSettled,
			shutdownSettled,
		}).toStrictEqual({ pins: [published.version.ref], lease: "held", openSettled: false, shutdownSettled: false });
		allowClose.resolve();
		const failure =
			mode === "caller" ? new AuthoringCallCancelledError(reason) : new AuthoringAdmissionError("stale_runtime");
		await expect(outcome).resolves.toStrictEqual([{ status: "rejected", reason: failure }]);
		await shutdown;
		await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
		const remaining = await observer.run((scope) => new ActiveUses(observer).fenced(scope, (fence) => fence.inspect()));
		expect({
			scheduled: deadline.scheduled,
			pins: remaining.records,
			diagnostics: host.diagnostics,
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({ scheduled: false, pins: [], diagnostics: [], lease: mode === "shutdown" ? "free" : "held" });
		opener.reject(new Error("Late opener rejection"));
		await host.active().close();
		assert.deepStrictEqual(
			{ lease: await probeRuntimeLease(root.paths.leases, root.leaseId), diagnostics: host.diagnostics },
			{ lease: "free", diagnostics: [] },
		);
	} finally {
		await run?.abort();
		await observer.close();
	}
}

async function verifyFencedCancellation(revocation: "caller" | "dispose" | "run") {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const native = new KernelLocks();
	const waiting = Promise.withResolvers<Readonly<AbortSignal> | undefined>();
	const unblock = barrier();
	let contended = false;
	const contender = new KernelLocks(
		probeFilesystem,
		{
			tryLock: (descriptor) => {
				const acquired = nativeLocks.tryLock(descriptor);
				contended ||= !acquired;
				return acquired;
			},
		},
		{
			...nodeKernelLockIo,
			now: () => 0,
			delay: async (_milliseconds, signal) => {
				const interrupted = Promise.withResolvers<never>();
				const abort = () => {
					interrupted.reject(new Error("Controlled wait interrupted"));
				};
				signal?.addEventListener("abort", abort, { once: true });
				try {
					if (!contended) {
						await interrupted.promise;
						return;
					}
					waiting.resolve(signal);
					await Promise.race([interrupted.promise, unblock.promise]);
				} finally {
					signal?.removeEventListener("abort", abort);
				}
			},
		},
	);
	const heldPath: { value?: string } = {};
	let starts = 0;
	const { host, client, published, roots, startRun } = await fixture(
		{
			start: (ref, reader) => {
				starts += 1;
				return startNodeInertPreview(ref, reader);
			},
		},
		undefined,
		{
			acquire: (path, options) => (path === heldPath.value ? contender : native).acquire(path, options),
			probe: (path) => native.probe(path),
		},
	);
	const root = roots.at(-1);
	assert.ok(root);
	const path = join(root.paths.locks, "references.lock");
	const held = await native.acquire(path);
	heldPath.value = path;
	const controller = new AbortController();
	const reason = new Error("Caller stopped during reference admission");
	const run = revocation === "run" ? await startRun() : undefined;
	const input = { target: { kind: "version", ref: published.version.ref }, viewer: "static" } as const;
	const pending = run === undefined ? client.open(input, { signal: controller.signal }) : client.open(input);
	const outcome = Promise.allSettled([pending]);
	try {
		const signal = await Promise.race([
			waiting.promise,
			pending.then(() => assert.fail("Preview opened while fenced")),
		]);
		if (revocation === "caller") {
			controller.abort(reason);
		} else if (revocation === "dispose") {
			client.dispose();
		}
		await run?.abort();
		expect({
			aborted: signal?.aborted,
			clientAborted: client.signal.aborted,
			runAborted: run?.signal.aborted,
		}).toStrictEqual({
			aborted: true,
			clientAborted: revocation === "dispose",
			runAborted: run === undefined ? undefined : true,
		});
		const failure =
			revocation === "caller" ? new AuthoringCallCancelledError(reason) : new AuthoringAdmissionError("stale_runtime");
		await expect(outcome).resolves.toStrictEqual([{ status: "rejected", reason: failure }]);
		await expect(native.probe(path)).resolves.toBe("held");
	} finally {
		delete heldPath.value;
		await held.close();
		unblock.resolve();
		await run?.abort();
		await outcome;
	}
	const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
	expect({ starts, pins: pins.records, diagnostics: host.diagnostics }).toStrictEqual({
		starts: 0,
		pins: [],
		diagnostics: [],
	});
}

function gatedReferenceFenceOpen(entered: () => void, release: Promise<void>) {
	const target: { path?: string } = {};
	const locks = new KernelLocks(probeFilesystem, nativeLocks, {
		...nodeKernelLockIo,
		open: async (path, flags, mode) => {
			const handle = await nodeKernelLockIo.open(path, flags, mode);
			if (path === target.path) {
				delete target.path;
				entered();
				await release;
			}
			return handle;
		},
	});
	return {
		locks,
		holdNext: (path: string) => {
			target.path = path;
		},
	};
}

async function gatedFileOpen(path: string, target: string, entered: () => void, release: Promise<void>) {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	if (path === target) {
		entered();
		await release;
	}
	return handle;
}

function retryableClose(preview: InertPreview, allowed: () => boolean, failure: Readonly<Error>): () => Promise<void> {
	return () => (allowed() ? preview.close() : Promise.reject(failure));
}

function changeSelection(client: AuthoringClient, published: PublicationReceipt, mutation: "publish" | "checkout") {
	const binding = {
		bindingId: published.binding.id,
		expectedBindingGeneration: published.binding.generation,
	};
	return mutation === "publish"
		? client.publish(
				{
					...binding,
					base_version: 1,
					versionDescription: "Changed during launch",
					source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "New" } }] },
				},
				{ operationId: newOperationId() },
			)
		: client.checkout({ ...binding, ref: published.version.ref }, { operationId: newOperationId() });
}

async function openWithReadinessAppend(kind: "ordinary" | "registry") {
	const listener: { value?: InertPreview } = {};
	const launches: string[] = [];
	const { host, client, published, roots } = await fixture({
		start: async (ref, reader) => {
			listener.value = await startNodeInertPreview(ref, reader);
			return listener.value;
		},
		prepareLaunch: () => (url) => {
			launches.push(url);
			return { completion: Promise.resolve() };
		},
		viewerId: () => {
			if (kind === "registry") {
				const reference = host.appendCalls.at(-1);
				assert.ok(reference);
				host.pi().appendEntry(...reference);
			} else {
				host.runtime.session.sessionManager.appendCustomEntry("Open readiness note", {});
			}
			return "static-viewer";
		},
	});
	const pending = client.open({
		target: { kind: "binding", bindingId: published.binding.id },
		viewer: "static",
		launch: true,
	});
	return { pending, listener, roots, launches };
}

function referenceLocks(failure: () => Readonly<Error> | undefined): KernelLockProvider {
	const native = new KernelLocks();
	return {
		acquire: (path, options) => {
			const error = path.endsWith("/references.lock") ? failure() : undefined;
			return error === undefined ? native.acquire(path, options) : Promise.reject(error);
		},
		probeExisting: native.probeExisting.bind(native),
		probe: (path) => native.probe(path),
	};
}

async function verifyShutdownRetry({ pinFailure }: { readonly pinFailure: Readonly<Error> | undefined }) {
	const failure = new Error("Listener close failed");
	const retries: (() => Promise<void>)[] = [];
	const delays: number[] = [];
	let allowClose = false;
	const failReferenceLock = vi.fn<() => Readonly<Error> | undefined>();
	const { host, client, published, roots } = await fixture(
		{
			scheduleCloseRetry: (retry, delay) => {
				retries.push(retry);
				delays.push(delay);
			},
			start: (ref, reader) =>
				startInertPreview(ref, {
					readPublished: reader.readPublished,
					capability: () => "ab".repeat(32),
					listen: async (handler) => {
						const listener = await listenNodeLoopback(handler);
						return {
							...listener,
							close: async () => {
								if (!allowClose) {
									throw failure;
								}
								await listener.close();
								failReferenceLock.mockReturnValueOnce(pinFailure);
							},
						};
					},
				}),
		},
		undefined,
		referenceLocks(failReferenceLock),
	);
	const old = host.active();
	const { url } = await client.open({ target: { kind: "version", ref: published.version.ref }, viewer: "static" });
	const root = roots.at(-1);
	assert.ok(root);
	try {
		const replacement = await host.runtime.newSession();
		expect({ replacement, delays }).toStrictEqual({ replacement: { cancelled: false }, delays: [25] });
		expect(host.errors).toMatchObject([{ event: "session_shutdown", error: "Authoring runtime drainage failed" }]);
		const retry = retries.shift();
		assert.ok(retry);
		await retry();
		const current = roots.at(-1);
		assert.ok(current);
		assert.notEqual(current, root);
		const pins = () => current.run((scope) => new ActiveUses(current).fenced(scope, (fence) => fence.inspect()));
		const denied = await fetchLoopback(url);
		const retained = await pins();
		expect({
			delays,
			status: denied.status,
			refs: retained.records.map((pin) => pin.ref),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		}).toStrictEqual({ delays: [25, 50], status: 404, refs: [published.version.ref], lease: "held" });

		allowClose = true;
		const recover = retries.shift();
		assert.ok(recover);
		await recover();
		await expect(fetchLoopback(url)).rejects.toBeInstanceOf(TypeError);
		const reaped = await current.run((scope) => new ActiveUses(current).fenced(scope, (fence) => fence.reap()));
		const released = await pins();
		expect({
			retries,
			reaped: reaped.removed,
			pins: released.records,
			pinFailure: host.diagnostics.find((error) => error === pinFailure),
			previous: await probeRuntimeLease(root.paths.leases, root.leaseId),
			current: await probeRuntimeLease(current.paths.leases, current.leaseId),
		}).toStrictEqual({
			retries: [],
			reaped: pinFailure === undefined ? [] : retained.records,
			pins: [],
			pinFailure,
			previous: "free",
			current: "held",
		});
	} finally {
		allowClose = true;
		await old.close();
	}
}

async function verifyCloseFailure(mode: "dispose" | "shutdown") {
	const diagnosed = barrier();
	const entered = barrier();
	const release = barrier();
	const cleanup = new Error("Native close completion failure");
	let allowClose = false;
	releases.push(() => {
		allowClose = true;
	});
	const { host, client, published, roots } = await fixture(
		{
			start: async (ref, reader) => {
				const preview = await startNodeInertPreview(ref, reader);
				return {
					...preview,
					close: async () => {
						if (allowClose) {
							await preview.close();
							return;
						}
						entered.resolve();
						await release.promise;
						throw cleanup;
					},
				};
			},
		},
		() => {
			diagnosed.resolve();
		},
	);
	const receipt = await client.open({ target: { kind: "version", ref: published.version.ref }, viewer: "static" });
	const root = roots.at(-1);
	assert.ok(root);
	if (mode === "dispose") {
		client.dispose();
	}
	const pendingClose = mode === "shutdown" ? host.active().close() : undefined;
	const outcome = Promise.allSettled(pendingClose === undefined ? [] : [pendingClose]);
	await entered.promise;
	const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
	expect({
		refs: pins.records.map((pin) => pin.ref),
		lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
	}).toStrictEqual({ refs: [published.version.ref], lease: "held" });
	release.resolve();
	await diagnosed.promise;
	const closing = pendingClose ?? host.active().close();
	const drainage = new AggregateError([cleanup], "Static viewer drainage failed");
	const failure = new AggregateError([drainage], "Authoring runtime drainage failed", { cause: drainage });
	await expect(closing).rejects.toStrictEqual(failure);
	await outcome;
	const retained = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
	const response = await fetch(receipt.url);
	expect({
		refs: retained.records.map((pin) => pin.ref),
		lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		status: response.status,
		diagnostics: host.diagnostics,
	}).toStrictEqual({
		refs: [published.version.ref],
		lease: "held",
		status: 200,
		diagnostics: mode === "dispose" ? [cleanup, cleanup] : [cleanup],
	});
	// A second failed attempt must remain recoverable too.
	await expect(host.active().close()).rejects.toStrictEqual(failure);
	allowClose = true;
	await host.active().close();
	const unavailable = await fetch(receipt.url).then(
		() => false,
		(error: unknown) => error instanceof TypeError,
	);
	expect({ unavailable, lease: await probeRuntimeLease(root.paths.leases, root.leaseId) }).toStrictEqual({
		unavailable: true,
		lease: "free",
	});
}

async function verifyListenerCloseRecovery() {
	const firstEntered = barrier();
	const first = barrier();
	const secondEntered = barrier();
	const second = barrier();
	const cause = new Error("Listener termination is not yet proved");
	const reader: { probe?: () => Promise<string> } = {};
	const resources: { native?: PreviewListener; observer?: StoreRoot } = {};
	let terminated = false;
	let listens = 0;
	let closes = 0;
	try {
		const { host, client, published, roots } = await fixture({
			reader: (root, scope) => {
				reader.probe = () => root.track(scope, () => Promise.resolve("admitted"));
				return { readPublished: (input) => new PublishedReads(root).read(input, scope) };
			},
			start: (ref, checkedReader) =>
				startInertPreview(ref, {
					readPublished: checkedReader.readPublished,
					capability: () => "ef".repeat(32),
					listen: async (handler) => {
						listens += 1;
						const listener = await listenNodeLoopback(handler);
						resources.native = listener;
						return {
							...listener,
							close: async () => {
								closes += 1;
								if (closes === 1) {
									firstEntered.resolve();
									await first.promise;
								}
								secondEntered.resolve();
								await second.promise;
								await listener.close();
								terminated = true;
							},
						};
					},
				}),
		});
		const receipt = await client.open({ target: { kind: "version", ref: published.version.ref }, viewer: "static" });
		const root = roots.at(-1);
		const { probe } = reader;
		assert.ok(root && probe);
		const closing = host.active().close();
		const failed = Promise.allSettled([closing]);
		await firstEntered.promise;
		first.reject(cause);
		const cleanup = new AggregateError([cause], "Failed to close preview listeners");
		const drainage = new AggregateError([cleanup], "Static viewer drainage failed");
		await expect(closing).rejects.toStrictEqual(
			new AggregateError([drainage], "Authoring runtime drainage failed", { cause: drainage }),
		);
		await failed;
		const pins = await root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect()));
		const denied = await fetch(receipt.url);
		expect({
			reader: await probe(),
			refs: pins.records.map((pin) => pin.ref),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			status: denied.status,
			listens,
			closes,
		}).toStrictEqual({
			reader: "admitted",
			refs: [published.version.ref],
			lease: "held",
			status: 404,
			listens: 1,
			closes: 1,
		});
		const observer = await StoreRoot.open(root.path);
		resources.observer = observer;
		const recovering = host.active().close();
		const recovered = Promise.allSettled([recovering]);
		expect(host.active().close()).toBe(recovering);
		await Promise.race([secondEntered.promise, recovering]);
		const retainedReader = await probe();
		second.resolve();
		await recovering;
		await recovered;
		await host.active().close();
		await expect(
			Promise.allSettled([
				probe(),
				root.run((scope) => new ActiveUses(root).fenced(scope, (fence) => fence.inspect())),
			]),
		).resolves.toStrictEqual([
			{ status: "rejected", reason: new LeaseClosedError() },
			{ status: "rejected", reason: new LeaseClosedError() },
		]);
		const released = await observer.run((scope) => new ActiveUses(observer).fenced(scope, (fence) => fence.inspect()));
		const unavailable = await fetch(receipt.url).then(
			() => false,
			(error: unknown) => error instanceof TypeError,
		);
		expect({
			retainedReader,
			pins: released.records,
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			unavailable,
			listens,
			closes,
		}).toStrictEqual({ retainedReader: "admitted", pins: [], lease: "free", unavailable: true, listens: 1, closes: 2 });
	} finally {
		first.resolve();
		second.resolve();
		if (!terminated) {
			await resources.native?.close();
		}
		await resources.observer?.close();
	}
}

async function verifyOwnedRevocation(mode: "dispose" | "branch") {
	const closed = barrier();
	const { host, client, published, roots, anchor } = await fixture({
		start: async (ref, reader) => {
			const preview = await startNodeInertPreview(ref, reader);
			return {
				...preview,
				close: async () => {
					await preview.close();
					closed.resolve();
				},
			};
		},
	});
	const receipt = await client.open({ target: { kind: "version", ref: published.version.ref }, viewer: "static" });
	if (mode === "dispose") {
		client.dispose();
	} else {
		await host.runtime.session.navigateTree(anchor);
	}
	await closed.promise;
	expect(client.signal.aborted).toBe(true);
	await expect(fetch(receipt.url)).rejects.toBeInstanceOf(TypeError);
	const root = roots.at(-1);
	assert.ok(root);
	await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
}

async function verifyLateListener(mode: "caller" | "dispose" | "shutdown" | "branch") {
	const entered = barrier();
	const release = barrier();
	const listener: { value?: InertPreview } = {};
	const { host, client, published, roots, anchor } = await fixture({
		start: async (ref, reader) => {
			const snapshot = await reader.readPublished({ ref, limitBytes: DEFAULT_FILE_INPUT_LIMITS.versionBytes });
			entered.resolve();
			await release.promise;
			listener.value = await startNodeInertPreview(ref, { readPublished: () => Promise.resolve(snapshot) });
			return listener.value;
		},
	});
	const controller = new AbortController();
	const pending = client.open(
		{ target: { kind: "binding", bindingId: published.binding.id }, viewer: "static" },
		{ signal: controller.signal },
	);
	const result = Promise.allSettled([pending]);
	await entered.promise;
	const root = roots.at(-1);
	assert.ok(root);
	let closing = Promise.resolve();
	if (mode === "caller") {
		controller.abort();
	}
	if (mode === "dispose") {
		client.dispose();
	}
	if (mode === "shutdown") {
		closing = host.active().close();
	}
	if (mode === "branch") {
		host.runtime.session.sessionManager.branch(anchor);
	}
	await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
	release.resolve();
	await expect(pending).rejects.toBeInstanceOf(
		mode === "caller" ? AuthoringCallCancelledError : AuthoringAdmissionError,
	);
	await result;
	await closing;
	assert.ok(listener.value);
	await expect(fetch(listener.value.url)).rejects.toBeInstanceOf(TypeError);
}
