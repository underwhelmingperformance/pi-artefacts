import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chromium, expect, test as base } from "@playwright/test";

import { spawnDarwinOwnedChromium } from "../../src/server/darwin-owned-chromium.ts";
import { startLockedInertPreview } from "../../src/server/locked-inert-preview.ts";
import { listenNodeLoopback } from "../../src/server/node-inert-preview.ts";
import { createNodeChromiumProfile, launchNodeLockedChromium } from "../../src/server/node-locked-chromium.ts";
import { startNodeLockedPreviewProxy, transportProofHeader } from "../../src/server/node-locked-preview-proxy.ts";
import type { OwnedChromiumProcess } from "../../src/server/retained-chromium-process.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

const test = base.extend<{ resources: { readonly root: string; readonly own: (close: () => Promise<void>) => void } }>({
	resources: async ({ browserName }, use) => {
		void browserName;
		const root = await mkdtemp(join(tmpdir(), "artefacts-locked-browser-test-"));
		const cleanup: (() => Promise<void>)[] = [];
		const errors: unknown[] = [];
		try {
			await use({
				root,
				own: (close) => {
					cleanup.push(close);
				},
			});
		} catch (error) {
			errors.push(error);
		} finally {
			await cleanup.toReversed().reduce(async (previous, close) => {
				await previous;
				try {
					await close();
				} catch (error) {
					errors.push(error);
				}
			}, Promise.resolve());
			await rm(root, { recursive: true, force: true });
		}
		if (errors.length > 0) {
			throw new AggregateError(errors, "Browser fixture failed");
		}
	},
});

test.skip(
	process.platform !== "darwin" || process.arch !== "arm64",
	"Locked Chromium requires the checked Darwin ARM64 ownership ABI.",
);

test("owned installed Chromium loads the exact inert preview and removes its fresh profile", async ({
	resources,
	page,
}, info) => {
	const executable = info.project.use.launchOptions?.executablePath ?? chromium.executablePath();
	const snapshot = publishedPreviewFixture("<h1>Published source fixture</h1>");
	const observed: string[] = [];
	const origins: string[] = [];
	const controller = new AbortController();
	resources.own(() => {
		controller.abort();
		return Promise.resolve();
	});
	const preview = await startLockedInertPreview(snapshot.version.ref, controller.signal, {
		readPublished: () => Promise.resolve(snapshot),
		capability: () => "a".repeat(64),
		listen: async (handler) => {
			const listener = await listenNodeLoopback((request) => {
				observed.push(request.target);
				return handler(request);
			});
			origins.push(listener.origin);
			return listener;
		},
		createProfile: () => createNodeChromiumProfile(resources.root),
		startProxy: startNodeLockedPreviewProxy,
		launch: (input) => {
			const browser = launchNodeLockedChromium(executable, input);
			resources.own(browser.close);
			return browser;
		},
	});
	resources.own(preview.close);
	expect(preview.execution).toStrictEqual({
		status: "inert",
		reason: "Exact source and limited source-derived preview; no authored execution.",
	});
	expect(origins).toStrictEqual([new URL(preview.url).origin]);
	expect(observed).toContain(`/p/${"a".repeat(64)}/viewer`);
	const profiles = await readdir(resources.root);
	expect(profiles.length).toBe(1);
	// Direct ordinary-browser access has exactly the same inert public behaviour; proof does not grant execution.
	await page.goto(preview.url);
	await expect(page.locator("#source code")).toHaveText("<h1>Published source fixture</h1>");
	const frame = page.getByTitle("Limited source-derived preview", { exact: true });
	await expect(frame).toHaveAttribute("sandbox", "");
	await expect(frame.contentFrame().getByRole("heading", { name: "Published source fixture" })).toBeVisible();
	await preview.close();
	expect(await readdir(resources.root)).toStrictEqual([]);
});

test("control-triggered leader exit after installed Chromium readiness drains the preview and exposes failure", async ({
	resources,
}, info) => {
	const executable = info.project.use.launchOptions?.executablePath ?? chromium.executablePath();
	const snapshot = publishedPreviewFixture("Inert live leader-loss fixture");
	const leader = Promise.withResolvers<OwnedChromiumProcess>();
	const controller = new AbortController();
	resources.own(() => {
		controller.abort();
		return Promise.resolve();
	});
	const preview = await startLockedInertPreview(snapshot.version.ref, controller.signal, {
		readPublished: () => Promise.resolve(snapshot),
		capability: () => "a".repeat(64),
		listen: listenNodeLoopback,
		createProfile: () => createNodeChromiumProfile(resources.root),
		startProxy: startNodeLockedPreviewProxy,
		launch: (input) => {
			const browser = launchNodeLockedChromium(executable, input, (path, args, environment) => {
				const owned = spawnDarwinOwnedChromium(path, args, environment);
				leader.resolve(owned);
				return owned;
			});
			resources.own(browser.close);
			return browser;
		},
	});
	resources.own(preview.close);
	const owned = await leader.promise;
	const terminal = (async () => {
		await expect(preview.closed).rejects.toMatchObject({ name: "LockedPreviewError" });
	})();
	// A trusted CDP close request exits this owned browser without libuv owning or reaping its leader.
	owned.input.write(`${JSON.stringify({ id: 100_000, method: "Browser.close" })}\0`);
	await terminal;
	expect(await readdir(resources.root)).toStrictEqual([]);
	await preview.close();
});

test("installed Chromium routes admitted loopback fixtures through private proof and refuses unconfigured fixtures", async ({
	resources,
}, info) => {
	const executable = info.project.use.launchOptions?.executablePath ?? chromium.executablePath();
	const seen: { readonly path: string; readonly proof: string | undefined }[] = [];
	async function fixture(body: (path: string) => string): Promise<string> {
		const server = createServer((request, response) => {
			seen.push({
				path: request.url ?? "",
				proof:
					typeof request.headers[transportProofHeader] === "string" ? request.headers[transportProofHeader] : undefined,
			});
			response.writeHead(200, { "Content-Type": "text/html" });
			response.end(body(request.url ?? ""));
		});
		resources.own(() => server[Symbol.asyncDispose]());
		const listening = once(server, "listening");
		server.listen(0, "127.0.0.1");
		await listening;
		const address = server.address();
		if (address === null || typeof address === "string") {
			throw new Error("Expected loopback fixture");
		}
		return `http://127.0.0.1:${address.port}`;
	}
	const refused = await fixture(() => "<!doctype html><title>Unconfigured fixture</title>");
	const first = await fixture((path) =>
		path === "/first"
			? `<!doctype html><title>Known allowed fixture</title><iframe src="/second"></iframe><iframe src="${refused}/refused"></iframe>`
			: "<!doctype html><title>Known allowed same-origin fixture</title>",
	);
	const proxy = await startNodeLockedPreviewProxy(first);
	resources.own(proxy.close);
	const profile = await createNodeChromiumProfile(resources.root);
	resources.own(profile.close);
	const browser = launchNodeLockedChromium(executable, {
		profilePath: profile.path,
		proxyOrigin: proxy.origin,
		url: `${first}/first`,
	});
	resources.own(browser.close);
	await browser.ready;
	const relevant = seen.filter((entry) => entry.path !== "/favicon.ico");
	expect(relevant.map((entry) => entry.path).toSorted()).toStrictEqual(["/first", "/second"]);
	const proof = relevant[0]?.proof;
	expect(proof).toMatch(/^[0-9a-f]{64}$/u);
	expect(relevant.map((entry) => entry.proof)).toStrictEqual([proof, proof]);
});

test("installed Chromium does not report an HTTP refusal as ready", async ({ resources }, info) => {
	const executable = info.project.use.launchOptions?.executablePath ?? chromium.executablePath();
	const first = await listenNodeLoopback(() => ({ status: 403, headers: {}, body: "Fixture refused" }));
	resources.own(first.close);
	const proxy = await startNodeLockedPreviewProxy(first.origin);
	resources.own(proxy.close);
	const profile = await createNodeChromiumProfile(resources.root);
	resources.own(profile.close);
	const browser = launchNodeLockedChromium(executable, {
		profilePath: profile.path,
		proxyOrigin: proxy.origin,
		url: `${first.origin}/refused`,
	});
	resources.own(browser.close);
	await expect(browser.ready).rejects.toMatchObject({ name: "LockedPreviewError" });
});

test("missing configured Chromium is unavailable and its profile is removed", async ({ resources }) => {
	const snapshot = publishedPreviewFixture("Missing runtime fixture");
	await expect(
		startLockedInertPreview(snapshot.version.ref, new AbortController().signal, {
			readPublished: () => Promise.resolve(snapshot),
			capability: () => "a".repeat(64),
			listen: listenNodeLoopback,
			createProfile: () => createNodeChromiumProfile(resources.root),
			startProxy: startNodeLockedPreviewProxy,
			launch: (input) => {
				const browser = launchNodeLockedChromium(join(resources.root, "no-such-chromium"), input);
				resources.own(browser.close);
				return browser;
			},
		}),
	).rejects.toMatchObject({
		name: "LockedPreviewError",
		cause: { name: "ChromiumUnavailableError", cause: { code: "ENOENT" } },
	});
	expect(await readdir(resources.root)).toStrictEqual([]);
});

test("cancellation held at host readiness drains real Chromium before removing its profile", async ({
	resources,
}, info) => {
	const executable = info.project.use.launchOptions?.executablePath ?? chromium.executablePath();
	const snapshot = publishedPreviewFixture("Cancellation fixture");
	const controller = new AbortController();
	const launched = Promise.withResolvers<ReturnType<typeof launchNodeLockedChromium>>();
	const released = Promise.withResolvers<void>();
	resources.own(() => {
		released.resolve();
		controller.abort();
		return Promise.resolve();
	});
	const starting = startLockedInertPreview(snapshot.version.ref, controller.signal, {
		readPublished: () => Promise.resolve(snapshot),
		capability: () => "a".repeat(64),
		listen: listenNodeLoopback,
		createProfile: () => createNodeChromiumProfile(resources.root),
		startProxy: startNodeLockedPreviewProxy,
		launch: (input) => {
			const browser = launchNodeLockedChromium(executable, input);
			resources.own(browser.close);
			launched.resolve(browser);
			return {
				close: browser.close,
				closed: browser.closed,
				ready: (async () => {
					await browser.ready;
					await released.promise;
				})(),
			};
		},
	});
	const cancellation = new Error("Host cancelled before readiness");
	const rejected = (async () => {
		await expect(starting).rejects.toMatchObject({ name: "LockedPreviewError", cause: cancellation });
	})();
	const browser = await launched.promise;
	await browser.ready;
	controller.abort(cancellation);
	await rejected;
	released.resolve();
	expect(await readdir(resources.root)).toStrictEqual([]);
});
