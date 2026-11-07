import { deepStrictEqual } from "node:assert";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

import { test as base, expect } from "@playwright/test";
import type { BrowserContext } from "@playwright/test";

import type { FileInfo } from "../../src/api/types.ts";
import type { OfflineLibraryEntrypoints } from "../../src/offline-libraries/assets.ts";
import { loadOfflineLibraries } from "../../src/offline-libraries/catalogue.ts";
import type { RendererResourceUrls, RenderResult } from "../../src/render/types.ts";
import { fixtureDocuments } from "./documents.ts";

interface OfflineFixture {
	readonly origin: string;
	readonly entrypoints: OfflineLibraryEntrypoints;
	readonly inventory: readonly FileInfo[];
	readonly loaded: readonly string[];
	readonly resourceUrls: RendererResourceUrls;
	readonly serveRendered: (result: RenderResult) => string;
}

export function assertOffline(attempts: readonly string[]): void {
	deepStrictEqual(attempts, [], "The fixture attempted outbound requests");
}

/** Test routing is functional evidence, not a browser network boundary. */
export async function routeOffline(
	context: Readonly<Pick<BrowserContext, "route" | "routeWebSocket">>,
	origin: string,
): Promise<readonly string[]> {
	const attempts: string[] = [];
	await context.route("**/*", async (route) => {
		if (new URL(route.request().url()).origin === origin) {
			await route.continue();
			return;
		}
		attempts.push(route.request().url());
		await route.abort("blockedbyclient");
	});
	await context.routeWebSocket(/.*/u, async (socket) => {
		attempts.push(socket.url());
		await socket.close();
	});
	return attempts;
}

function mediaType(path: string): string {
	const types: Readonly<Record<string, string>> = {
		js: "text/javascript",
		css: "text/css",
		woff2: "font/woff2",
		woff: "font/woff",
		ttf: "font/ttf",
		txt: "text/plain",
	};
	const extension = path.slice(path.lastIndexOf(".") + 1);
	const type = types[extension];
	if (type === undefined) {
		throw new Error(`Unexpected catalogue MIME extension: ${path}`);
	}
	return type;
}

async function verifyResponses(reads: readonly (() => Promise<void>)[]): Promise<void> {
	const results = await Promise.allSettled(reads.map((read) => read()));
	const failures: unknown[] = [];
	for (const result of results) {
		if (result.status === "rejected") {
			failures.push(result.reason);
		}
	}
	if (failures.length > 0) {
		throw new AggregateError(failures, "Offline asset response verification failed");
	}
}

export const test = base.extend<{ assets: OfflineFixture }>({
	assets: async ({ context, page }, use) => {
		const catalogue = await loadOfflineLibraries();
		const bundlePath = "/rendered-fixture/versions/1/bundles/current-catalogue/";
		const resourceUrls: RendererResourceUrls = {
			mermaid: `${bundlePath}${catalogue.entrypoints.mermaid}`,
			chartjs: `${bundlePath}${catalogue.entrypoints.chartjs}`,
			d3: `${bundlePath}${catalogue.entrypoints.d3}`,
			highlight: `${bundlePath}${catalogue.entrypoints.highlight}`,
			highlightLightCss: `${bundlePath}${catalogue.entrypoints.highlightLightCss}`,
			highlightDarkCss: `${bundlePath}${catalogue.entrypoints.highlightDarkCss}`,
			katex: `${bundlePath}${catalogue.entrypoints.katex}`,
			katexCss: `${bundlePath}${catalogue.entrypoints.katexCss}`,
		};
		const files = new Map(
			catalogue.files
				.readFiles()
				.map(({ info, data }) => [
					`/assets/${info.path}`,
					{ info: { ...info, mediaType: mediaType(info.path) }, data: Buffer.from(data) },
				]),
		);
		const assetFiles = [...files.values()];
		const inventory = assetFiles.map(({ info }) => info);
		for (const file of assetFiles) {
			files.set(`${bundlePath}${file.info.path}`, file);
		}
		const documents = new Map(fixtureDocuments(catalogue.entrypoints));
		const server = createServer((request, response) => {
			const path = request.url ?? "";
			const file = files.get(path);
			const html = documents.get(path);
			response.setHeader("Cache-Control", "no-store");
			response.setHeader("X-Content-Type-Options", "nosniff");
			if (file !== undefined) {
				response.writeHead(200, { "Content-Type": file.info.mediaType });
				response.end(file.data);
				return;
			}
			response.writeHead(html === undefined ? 404 : 200, { "Content-Type": "text/html; charset=utf-8" });
			response.end(html ?? "Not found");
		});
		try {
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const address = server.address();
			if (address === null || typeof address === "string") {
				throw new Error("Expected a loopback TCP fixture address");
			}
			const origin = `http://127.0.0.1:${address.port}`;
			const attempts = await routeOffline(context, origin);
			const loaded: string[] = [];
			const runtimeErrors: Error[] = [];
			page.on("pageerror", (error) => {
				runtimeErrors.push(error);
			});
			const responses: (() => Promise<void>)[] = [];
			page.on("response", (response) => {
				const path = new URL(response.url()).pathname;
				const expected = files.get(path);
				if (expected === undefined) {
					return;
				}
				loaded.push(expected.info.path);
				responses.push(async () => {
					const body = await response.body();
					expect({
						status: response.status(),
						info: {
							path: expected.info.path,
							mediaType: await response.headerValue("content-type"),
							bytes: body.byteLength,
							sha256: createHash("sha256").update(body).digest("hex"),
						},
					}).toStrictEqual({ status: 200, info: expected.info });
				});
			});
			await page.clock.setFixedTime(new Date("2026-01-01T00:00:00Z"));
			try {
				await use({
					origin,
					entrypoints: catalogue.entrypoints,
					inventory,
					loaded,
					resourceUrls,
					serveRendered(result) {
						const path = "/rendered-fixture/versions/1/document.html";
						documents.set(path, result.html);
						return `${origin}${path}`;
					},
				});
			} finally {
				try {
					await verifyResponses(responses);
				} finally {
					await context.close();
				}
				assertOffline(attempts);
				expect(runtimeErrors).toStrictEqual([]);
			}
		} finally {
			server.closeAllConnections();
			await server[Symbol.asyncDispose]();
		}
	},
});

export { expect } from "@playwright/test";
