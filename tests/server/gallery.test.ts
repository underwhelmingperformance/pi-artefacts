import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";

import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { ArtefactSummary, ListInput, VersionInfo, VersionsInput } from "../../src/api/types.ts";
import { startGallery } from "../../src/server/gallery.ts";
import { previewResponse } from "../../src/server/inert-preview.ts";
import type { LoopbackHandler, LoopbackResponse, PreviewResponse } from "../../src/server/inert-preview.ts";
import { listenNodeLoopback } from "../../src/server/node-inert-preview.ts";
import { readGalleryPage } from "../../src/service/gallery-reads.ts";
import type { CatalogueResults } from "../../src/storage/artefact-catalogue.ts";
import { CatalogueCursorError } from "../../src/storage/artefact-catalogue.ts";
import { VersionCursorError } from "../../src/storage/version-pages.ts";

function fixtureId(value: string) {
	const parsed = parseIdentifier("artefact", value);
	assert.ok(parsed.ok);
	return parsed.value;
}
const id = fixtureId("artefact_11111111-1111-4111-8111-111111111111");
const firstId = fixtureId("artefact_22222222-2222-4222-8222-222222222222");
const summary: ArtefactSummary = {
	id,
	format: "html",
	title: '<img src=x onerror="bad()">',
	description: "Catalogue description",
	sessionId: "origin-session",
	workspaceId: "d".repeat(64),
	head: { artefactId: id, version: 2 },
	versionCount: 2,
};
const firstSummary: ArtefactSummary = {
	...summary,
	id: firstId,
	workspaceId: "/work/Science & art",
	title: "First catalogue result",
	head: { artefactId: firstId, version: 1 },
	versionCount: 1,
};
const firstVersion: VersionInfo = {
	ref: { artefactId: id, version: 1 },
	title: "First title",
	versionDescription: "First release",
	createdAt: "2026-01-01T00:00:00.000Z",
	sha256: "a".repeat(64),
	files: [],
	libraryBundleId: "b".repeat(64),
};
const latestVersion: VersionInfo = {
	...firstVersion,
	ref: { artefactId: id, version: 2 },
	title: "Latest title",
	versionDescription: "Latest release",
	createdAt: "2026-01-02T00:00:00.000Z",
};
const catalogueCursor = "checked+cursor";
const versionCursor = "version cursor/%";
const newerCursor = "newer cursor";
const origin = "http://127.0.0.1:32123";
const { host } = new URL(origin);
const capability = "c".repeat(64);

async function dispatchRoute(result: Promise<LoopbackResponse>): Promise<PreviewResponse> {
	const response = await result;
	return typeof response === "function" ? response() : response;
}

function elements(html: string, names: readonly string[]) {
	const found: ReadonlyDeep<DefaultTreeAdapterTypes.Element>[] = [];
	const visit = (node: ReadonlyDeep<DefaultTreeAdapterTypes.Node>): void => {
		if ("tagName" in node && names.includes(node.tagName)) {
			found.push(node);
		}
		if ("childNodes" in node) {
			node.childNodes.forEach(visit);
		}
	};
	visit(parse(html));
	return found;
}

function textContent(node: ReadonlyDeep<DefaultTreeAdapterTypes.Node>): string {
	if ("childNodes" in node) {
		return node.childNodes.map(textContent).join("");
	}
	return "value" in node ? node.value : "";
}

function elementTexts(html: string, name: string): string[] {
	return elements(html, [name]).map((element) => textContent(element));
}

function linkTarget(html: string, label: string): string {
	const target = elements(html, ["a"])
		.find((anchor) => textContent(anchor) === label)
		?.attrs.find(({ name }) => name === "href")?.value;
	assert.ok(target !== undefined, `Expected a link labelled ${label}`);
	return target;
}

async function fixture(first = firstSummary) {
	const reads: (ListInput | VersionsInput)[] = [];
	const handlers: LoopbackHandler<Promise<LoopbackResponse>>[] = [];
	const list = (input: ListInput): CatalogueResults => {
		reads.push(input);
		if (input.scope === "session") {
			return { items: [] };
		}
		if (input.cursor === undefined || input.cursor === "previous") {
			return { items: [first], nextCursor: catalogueCursor };
		}
		if (input.cursor !== catalogueCursor) {
			throw new CatalogueCursorError();
		}
		return { items: [summary], previousCursor: "previous" };
	};
	const gallery = await startGallery("workspace", {
		capability: () => capability,
		listen: (route) => {
			handlers.push(route);
			return Promise.resolve({ origin, close: () => Promise.resolve() });
		},
		read: (input) => {
			const { scope, query, cursor } = input;
			const catalogue = list({ scope, query, ...(cursor === undefined ? {} : { cursor }), limit: 20 });
			const { artefactId, versionCursor: history } = input;
			const selection =
				artefactId === undefined
					? undefined
					: {
							artefactId,
							limit: 10,
							...(history === undefined ? {} : { cursor: history }),
						};
			return readGalleryPage(selection, catalogue, (versions) => {
				reads.push(versions);
				if (versions.cursor === undefined || versions.cursor === newerCursor) {
					return Promise.resolve({ items: [latestVersion], nextCursor: versionCursor });
				}
				return versions.cursor === versionCursor
					? Promise.resolve({ items: [firstVersion], previousCursor: newerCursor })
					: Promise.reject(new VersionCursorError());
			});
		},
	});
	const [route] = handlers;
	assert.ok(route !== undefined);
	const { pathname: path } = new URL(gallery.url);
	return {
		gallery,
		reads,
		path,
		request: (target = path, method = "GET", hosts = [host]) => dispatchRoute(route({ method, hosts, target })),
	};
}

describe("trusted gallery", () => {
	it.each(["", "?cursor=old"])("serves one local stylesheet authorised by its exact CSP hash (%s)", async (query) => {
		const { path, request } = await fixture();
		const response = await request(`${path}${query}`);
		const stylesheets = elementTexts(response.body, "style");
		const [stylesheet] = stylesheets;
		assert.ok(stylesheet !== undefined);
		expect(stylesheet).not.toBe("");
		const hash = createHash("sha256").update(stylesheet).digest("base64");
		expect({
			stylesheets: stylesheets.length,
			externalElements: elements(response.body, ["link", "script", "iframe"]),
			policy: response.headers["Content-Security-Policy"],
		}).toStrictEqual({
			stylesheets: 1,
			externalElements: [],
			policy: `default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none';`,
		});
	});

	it.each(["", " \t\n\u00A0"])("names the result link and detail heading for a blank title (%j)", async (title) => {
		const { request } = await fixture({ ...firstSummary, title });
		const listing = await request();
		const detail = await request(linkTarget(listing.body, "History"));
		expect({ status: detail.status, headings: elementTexts(detail.body, "h2") }).toStrictEqual({
			status: 200,
			headings: ["Untitled artefact", "Published versions"],
		});
	});

	it("renders escaped summaries and opens only checked, scoped version details with preserved paging", async () => {
		const { reads, path, request } = await fixture();
		const query = "  Release + notes & café  ";
		const selection = new URLSearchParams({ scope: "global", query });
		const listing = await request(`${path}?${selection.toString()}`);
		const nextListing = await request(linkTarget(listing.body, "Next results"));
		const detail = await request(linkTarget(nextListing.body, "History"));
		const nextVersions = await request(linkTarget(detail.body, "Older versions"));
		const newer = await request(linkTarget(nextVersions.body, "Newer versions"));
		expect(newer).toStrictEqual(detail);
		const back = await request(linkTarget(nextVersions.body, "Back to results"));
		const wrongPage = await request(`${path}?${selection.toString()}&artefactId=${id}`);
		const outsideScope = await request(`${path}?scope=session&artefactId=${id}`);
		const navigated = [listing, nextListing, detail, nextVersions, back];
		expect({
			statuses: [...navigated, wrongPage, outsideScope].map(({ status }) => status),
			activeElements: navigated.flatMap(({ body }) => elements(body, ["img", "iframe", "script"])),
			titles: [listing, nextListing].map(({ body }) => elementTexts(body, "h3")),
			listings: [listing, nextListing, back].map(({ body }) => elementTexts(body, "a")),
			versionHeadings: [detail, nextVersions].map(({ body }) => elementTexts(body, "h3")),
			versionDescriptions: [detail, nextVersions].map(({ body }) =>
				elementTexts(body, "p").filter((text) => text.endsWith("release")),
			),
			details: [listing, nextListing, detail].map(({ body }) => elementTexts(body, "dd")),
			fields: elementTexts(detail.body, "dt"),
			reads,
		}).toStrictEqual({
			statuses: [200, 200, 200, 200, 200, 404, 404],
			activeElements: [],
			titles: [[firstSummary.title], [summary.title]],
			listings: [
				["History", "Next results"],
				["History", "First results", "Previous results"],
				["History", "First results", "Previous results"],
			],
			versionHeadings: [["Version 2: Latest title"], ["Version 1: First title"]],
			versionDescriptions: [["Latest release"], ["First release"]],
			details: [["1", "/work/Science & art"], ["2"], ["2", "2026-01-02 00:00:00.000 UTC", "0 bytes"]],
			fields: ["Published versions", "Published", "Total file size"],
			reads: [
				{ scope: "global", query, limit: 20 },
				{ scope: "global", query, cursor: catalogueCursor, limit: 20 },
				{ scope: "global", query, cursor: catalogueCursor, limit: 20 },
				{ artefactId: id, limit: 10 },
				{ scope: "global", query, cursor: catalogueCursor, limit: 20 },
				{ artefactId: id, cursor: versionCursor, limit: 10 },
				{ scope: "global", query, cursor: catalogueCursor, limit: 20 },
				{ artefactId: id, cursor: newerCursor, limit: 10 },
				{ scope: "global", query, cursor: catalogueCursor, limit: 20 },
				{ scope: "global", query, limit: 20 },
				{ scope: "session", query: "", limit: 20 },
			],
		});
	});

	it("preserves the search mode, query and scope across result and history links", async () => {
		const { path, request } = await fixture();
		const query = "Release + café";
		const selection = { scope: "global", query, search: "metadata" };
		const listing = await request(`${path}?${new URLSearchParams(selection).toString()}`);
		const second = await request(linkTarget(listing.body, "Next results"));
		const detail = await request(linkTarget(second.body, "History"));
		const back = await request(linkTarget(detail.body, "Back to results"));
		const previous = linkTarget(back.body, "Previous results");
		expect(Object.fromEntries(new URL(previous, origin).searchParams)).toStrictEqual({
			...selection,
			cursor: "previous",
		});
		const returned = await request(previous);
		expect({
			status: returned.status,
			results: elementTexts(returned.body, "h3"),
			links: elementTexts(returned.body, "a"),
		}).toStrictEqual({
			status: 200,
			results: [firstSummary.title],
			links: ["Include page text", "History", "Next results"],
		});
	});

	it("bounds concurrent work and withholds an in-flight result after closure", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const listenerClosed = Promise.withResolvers<void>();
		const handlers: LoopbackHandler<Promise<LoopbackResponse>>[] = [];
		const gallery = await startGallery("global", {
			capability: () => capability,
			listen: (route) => {
				handlers.push(route);
				return Promise.resolve({
					origin,
					close: () => {
						listenerClosed.resolve();
						return Promise.resolve();
					},
				});
			},
			read: async () => {
				entered.resolve();
				await release.promise;
				return { kind: "listing", catalogue: { items: [summary] } };
			},
		});
		const [route] = handlers;
		assert.ok(route !== undefined);
		const request = () => dispatchRoute(route({ method: "GET", target: new URL(gallery.url).pathname, hosts: [host] }));
		const first = request();
		await entered.promise;
		const overlap = await request();
		let drained = false;
		const closing = Promise.try(async () => {
			await gallery.close();
			drained = true;
		});
		try {
			await listenerClosed.promise;
			const refused = await request();
			expect({ drained, refused: refused.status, overlap: overlap.status }).toStrictEqual({
				drained: false,
				refused: 404,
				overlap: 429,
			});
		} finally {
			release.resolve();
			await closing;
		}
		const result = await first;
		expect({ drained, status: result.status, body: result.body }).toStrictEqual({
			drained: true,
			status: 404,
			body: "Not found",
		});
	});

	it("drains the held read when an embedded reader synchronously closes the gallery", async () => {
		const release = Promise.withResolvers<void>();
		const closing = Promise.withResolvers<{ readonly completion: Promise<void> }>();
		const handlers: LoopbackHandler<Promise<LoopbackResponse>>[] = [];
		const gallery = await startGallery("session", {
			capability: () => capability,
			listen: (route) => {
				handlers.push(route);
				return Promise.resolve({ origin, close: () => Promise.resolve() });
			},
			read: async () => {
				closing.resolve({ completion: gallery.close() });
				await release.promise;
				return { kind: "listing", catalogue: { items: [summary] } };
			},
		});
		const [route] = handlers;
		assert.ok(route !== undefined);
		const request = () => dispatchRoute(route({ method: "GET", target: new URL(gallery.url).pathname, hosts: [host] }));
		const first = request();
		const { completion } = await closing.promise;
		const notFound = previewResponse(404, "Not found");
		try {
			const refused = await request();
			const drained = await Promise.race([completion.then(() => true), setImmediate(false)]);
			expect({ drained, refused }).toStrictEqual({ drained: false, refused: notFound });
		} finally {
			release.resolve();
			await Promise.all([completion, first]);
		}
		await expect(first).resolves.toStrictEqual(notFound);
	});

	it("withholds a checked result if request admission is revoked during the read", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const handlers: LoopbackHandler<Promise<LoopbackResponse>>[] = [];
		let requestActive = true;
		const gallery = await startGallery("session", {
			capability: () => capability,
			listen: (route) => {
				handlers.push(route);
				return Promise.resolve({ origin, close: () => Promise.resolve() });
			},
			isRequestActive: () => requestActive,
			read: async () => {
				entered.resolve();
				await release.promise;
				return { kind: "listing", catalogue: { items: [summary] } };
			},
		});
		const [route] = handlers;
		assert.ok(route !== undefined);
		const request = dispatchRoute(route({ method: "GET", target: new URL(gallery.url).pathname, hosts: [host] }));
		await entered.promise;
		requestActive = false;
		release.resolve();
		const { status, body } = await request;
		expect({ status, body }).toStrictEqual({ status: 404, body: "Not found" });
		await gallery.close();
	});

	it("withholds gallery metadata and body if admission changes after the route has produced a response", async () => {
		const routed = Promise.withResolvers<void>();
		const dispatch = Promise.withResolvers<void>();
		let requestActive = true;
		const gallery = await startGallery("session", {
			capability: () => capability,
			listen: (route) =>
				listenNodeLoopback(async (request) => {
					const result = await route(request);
					routed.resolve();
					await dispatch.promise;
					return result;
				}),
			isRequestActive: () => requestActive,
			read: () => Promise.resolve({ kind: "listing", catalogue: { items: [summary] } }),
		});
		const url = new URL(gallery.url);
		assert.equal(url.protocol, "http:");
		assert.equal(url.hostname, "127.0.0.1");
		const response = fetch(url, { redirect: "error" });
		try {
			await expect(Promise.race([routed.promise.then(() => "routed"), response])).resolves.toBe("routed");
			requestActive = false;
			dispatch.resolve();
			const result = await response;
			expect({
				status: result.status,
				type: result.headers.get("content-type"),
				body: await result.text(),
			}).toStrictEqual({
				status: 404,
				type: "text/plain; charset=utf-8",
				body: "Not found",
			});
		} finally {
			dispatch.resolve();
			await Promise.allSettled([response]);
			await gallery.close();
		}
	});

	it("rejects invalid routes before reading, denies caching and offers a restart after a stale cursor", async () => {
		const { gallery, path, reads, request } = await fixture();
		const rejected = await Promise.all([
			request("/gallery"),
			request(path, "POST"),
			request(path, "GET", [host, host]),
			request(path, "GET", ["localhost:32123"]),
			request(`${path}?scope=session&scope=global`),
			request(`${path}?query=%ff`),
			request(`${path}?scope=invalid`),
			request(`${path}?search=invalid`),
			request(`${path}?query=${"x".repeat(13_000)}`),
			request(`${path}?versionCursor=unexpected`),
		]);
		expect({ statuses: rejected.map(({ status }) => status), reads }).toStrictEqual({
			statuses: [404, 404, 404, 404, 400, 400, 400, 400, 400, 400],
			reads: [],
		});
		const query = "Release + café";
		const params = new URLSearchParams({ scope: "global", query, cursor: "old" });
		const stale = await request(`${path}?${params.toString()}`);
		const restart = await request(linkTarget(stale.body, "Start search again"));
		await gallery.close();
		const closed = await request();
		expect({
			stale: stale.status,
			restart: restart.status,
			closed: closed.status,
			policies: [...rejected, stale, restart, closed].map(({ headers }) => [
				headers["Cache-Control"],
				headers["Referrer-Policy"],
				headers["X-Content-Type-Options"],
			]),
			reads,
		}).toStrictEqual({
			stale: 409,
			restart: 200,
			closed: 404,
			policies: Array.from({ length: 13 }, () => ["no-store", "no-referrer", "nosniff"]),
			reads: [
				{ scope: "global", query, cursor: "old", limit: 20 },
				{ scope: "global", query, limit: 20 },
			],
		});
	});
});
