import { mkdtempDisposable, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, expect, it, vi } from "vitest";

import { startCheckPreview } from "../../src/server/check-preview.ts";
import { InteractivePreviewUnavailableError } from "../../src/server/inert-preview.ts";
import type { LoopbackHandler, LoopbackListener } from "../../src/server/inert-preview.ts";
import type { ResourceResponse } from "../../src/server/node-inert-preview.ts";
import { nodePreviewChecks } from "../../src/server/node-preview-checks.ts";
import { CheckUnavailableError } from "../../src/service/preview-checks.ts";
import { publishedPreviewFixture } from "./published-preview-fixture.ts";

function fixture(rejectOnce?: number) {
	const routes: LoopbackHandler<ResourceResponse>[] = [];
	const closed: number[] = [];
	const failure = new Error("Listener failed to close");
	const listen: LoopbackListener<ResourceResponse> = (handler) => {
		const port = 55_000 + routes.length;
		routes.push(handler);
		return Promise.resolve({
			origin: `http://127.0.0.1:${port}`,
			close() {
				const fail = rejectOnce === port && !closed.includes(port);
				closed.push(port);
				if (fail) {
					return Promise.reject(failure);
				}
				return Promise.resolve();
			},
		});
	};
	return { routes, closed, listen, failure };
}

describe("check preview", () => {
	it("serves the check shell only at its exact loopback URL and closes both listeners", async () => {
		const { routes, closed, listen } = fixture();
		const preview = await startCheckPreview(
			publishedPreviewFixture("<!doctype html><p>Published</p>"),
			() => Promise.reject(new Error("Unexpected library read")),
			listen,
		);
		try {
			const [serve] = routes;
			assert.isDefined(serve);
			const { host, pathname } = new URL(preview.url);
			expect(pathname).toMatch(/^\/[a-f0-9]{64}$/u);
			const request = { method: "GET", target: pathname, hosts: [host] };
			const shell = serve(request);
			expect(shell.status).toBe(200);
			expect(shell.headers["Content-Security-Policy"]).toMatch(
				/^default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; frame-src http:\/\/127\.0\.0\.1:55001\/[a-f0-9]{64}\/files\/index\.html;/u,
			);
			const rejected = [
				{ method: "POST" },
				{ target: "/" },
				{ target: `${pathname}?extra` },
				{ hosts: ["127.0.0.1:55001"] },
				{ hosts: [host, host] },
			];
			expect(rejected.map((change) => serve({ ...request, ...change }).status)).toStrictEqual([
				404, 404, 404, 404, 404,
			]);
		} finally {
			await preview.close();
		}
		expect(closed.toSorted((left, right) => left - right)).toStrictEqual([55_000, 55_001]);
	});

	it.each([55_000, 55_001])("retries only the listener on port %i whose first close failed", async (port) => {
		const { listen, closed, failure } = fixture(port);
		const preview = await startCheckPreview(
			publishedPreviewFixture("<p>Published</p>"),
			() => Promise.reject(new Error("Unexpected library read")),
			listen,
		);
		await expect(preview.close()).rejects.toBe(failure);
		expect(closed.toSorted((left, right) => left - right)).toStrictEqual([55_000, 55_001]);
		await preview.close();
		await preview.close();
		expect(closed.slice(2)).toStrictEqual([port]);
	});

	it.each([
		{
			key: "SELENIUM_REMOTE_URL",
			value: "https://private.invalid",
			reason: "Unset SELENIUM_REMOTE_URL to run the browser check locally.",
		},
		...["PWDEBUG", "npm_config_pwdebug", "npm_package_config_pwdebug"].map((key) => ({
			key,
			value: "1",
			reason: "Disable the Playwright inspector to run the browser check headlessly.",
		})),
	])("refuses $key before preparing a preview", async ({ key, value, reason }) => {
		const host = nodePreviewChecks(tmpdir(), undefined, () => ({ [key]: value }));
		const source = {
			publication: publishedPreviewFixture(new Uint8Array([255])),
			readLibraries: () => Promise.reject(new Error("Unexpected library read")),
		};
		await expect(host.open(source, new AbortController().signal, () => 120_000)).rejects.toStrictEqual(
			new CheckUnavailableError(reason),
		);
	});

	it("retains the profile and listeners when remote launch is configured during preparation", async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-check-"));
		const environment = vi
			.fn<() => Readonly<NodeJS.ProcessEnv>>(() => ({ SELENIUM_REMOTE_URL: "https://private.invalid" }))
			.mockReturnValueOnce({});
		const host = nodePreviewChecks(root.path, join(root.path, "absent"), environment);
		const retained: { readonly close: () => Promise<void> }[] = [];
		const source = {
			publication: publishedPreviewFixture("<p>Published</p>"),
			readLibraries: () => Promise.reject(new Error("Unexpected library read")),
		};
		try {
			await expect(
				host.open(
					source,
					new AbortController().signal,
					() => 120_000,
					(resource) => {
						retained.push(resource);
					},
				),
			).rejects.toStrictEqual(new CheckUnavailableError("Unset SELENIUM_REMOTE_URL to run the browser check locally."));
			await expect(readdir(root.path)).resolves.toStrictEqual([expect.stringMatching(/^pi-artefacts-browser-/u)]);
		} finally {
			await Promise.all(retained.map((resource) => resource.close()));
		}
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});

	it("reports a missing managed browser before launch and releases the preview", async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-check-"));
		const host = nodePreviewChecks(root.path, join(root.path, "absent"), () => ({}));
		const source = {
			publication: publishedPreviewFixture("<p>Published</p>"),
			readLibraries: () => Promise.reject(new Error("Unexpected library read")),
		};
		await expect(host.open(source, new AbortController().signal, () => 120_000)).rejects.toThrow(
			"Managed Chromium is missing or cannot run. Install the matching Playwright browser and try again.",
		);
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});

	it("hands off listener cleanup before interactive preparation can fail", async () => {
		const { closed, listen, failure } = fixture(55_000);
		const retained: { readonly close: () => Promise<void> }[] = [];
		const start = startCheckPreview(
			publishedPreviewFixture(new Uint8Array([255])),
			() => Promise.reject(new Error("Unexpected library read")),
			listen,
			(resource) => {
				retained.push(resource);
			},
		);
		await expect(start).rejects.toBeInstanceOf(InteractivePreviewUnavailableError);
		expect(closed).toStrictEqual([]);
		const [cleanup] = retained;
		assert.isDefined(cleanup);
		await expect(cleanup.close()).rejects.toBe(failure);
		await cleanup.close();
		expect(closed).toStrictEqual([55_000, 55_000]);
	});

	it("closes the shell listener if interactive preparation fails", async () => {
		const { closed, listen } = fixture();
		const snapshot = publishedPreviewFixture(new Uint8Array([255]));
		await expect(
			startCheckPreview(snapshot, () => Promise.reject(new Error("Unexpected library read")), listen),
		).rejects.toBeInstanceOf(InteractivePreviewUnavailableError);
		expect(closed).toStrictEqual([55_000]);
	});
});
