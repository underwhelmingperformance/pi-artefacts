import { Buffer } from "node:buffer";

import { describe, expect, it } from "vitest";

import { startInertPreview } from "../../src/server/inert-preview.ts";
import type {
	CheckedPublishedSnapshot,
	LoopbackHandler,
	LoopbackListener,
	PreviewRequest,
} from "../../src/server/inert-preview.ts";
import { previewContentUrl, publishedPreviewFixture } from "./published-preview-fixture.ts";

const capability = "ab".repeat(32);

function listeners() {
	const handlers: LoopbackHandler[] = [];
	const closed: number[] = [];
	const listen: LoopbackListener = (handler) => {
		const index = handlers.push(handler) - 1;
		return Promise.resolve({
			origin: `http://127.0.0.1:${41_000 + index}`,
			close: () => {
				closed.push(index);
				return Promise.resolve();
			},
		});
	};
	function request(index: number, url: string, change: Partial<PreviewRequest> = {}) {
		const handler = handlers[index];
		if (handler === undefined) {
			throw new Error("Missing listener");
		}
		return handler({ method: "GET", target: new URL(url).pathname, hosts: [`127.0.0.1:${41_000 + index}`], ...change });
	}
	return { listen, closed, request };
}

function failSecondListener(listen: LoopbackListener, error: Readonly<Error>): LoopbackListener {
	let count = 0;
	return (handler) => {
		if (count++ === 1) {
			return Promise.reject(error);
		}
		return listen(handler);
	};
}

describe(startInertPreview, () => {
	it("reads only the exact entry and detaches the target and bytes", async () => {
		const snapshot = publishedPreviewFixture("<script>alert('authored')</script>\r\n& source");
		const ref = { ...snapshot.version.ref };
		const expectedRef = structuredClone(ref);
		const calls: unknown[] = [];
		const sockets = listeners();
		const preview = await startInertPreview(ref, {
			readPublished: (input) => {
				calls.push(structuredClone(input));
				return Promise.resolve(snapshot);
			},
			listen: sockets.listen,
			capability: () => capability,
		});
		ref.version = 99;
		snapshot.files[0]?.data.fill(0);
		const shell = sockets.request(0, preview.url);
		const contentUrl = previewContentUrl(shell.body);
		const content = sockets.request(1, contentUrl);
		expect({ calls, ref: preview.ref, execution: preview.execution, contentUrl }).toStrictEqual({
			calls: [{ ref: expectedRef, paths: ["index.html"] }],
			ref: expectedRef,
			execution: { status: "inert", reason: "Escaped source only; authored content is not rendered." },
			contentUrl: `http://127.0.0.1:41001/p/${capability}/index.html`,
		});
		expect(content.body).toContain("&lt;script&gt;alert(&#39;authored&#39;)&lt;/script&gt;&#13;\n&amp; source");
		expect({ sandbox: shell.body.includes('sandbox=""'), authored: shell.body.includes("alert") }).toStrictEqual({
			sandbox: true,
			authored: false,
		});
		await preview.close();
		await preview.close();
		expect({ closed: sockets.closed, status: sockets.request(0, preview.url).status }).toStrictEqual({
			closed: [1, 0],
			status: 404,
		});
	});

	it("applies restrictive document policies and non-executable errors", async () => {
		const snapshot = publishedPreviewFixture("source");
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
		});
		const shell = sockets.request(0, preview.url);
		const content = sockets.request(1, previewContentUrl(shell.body));
		expect([shell.headers, content.headers]).toStrictEqual([
			{
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
				"X-Content-Type-Options": "nosniff",
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy":
					"default-src 'none'; frame-src http://127.0.0.1:41001; base-uri 'none'; form-action 'none'; frame-ancestors 'none';",
			},
			{
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
				"X-Content-Type-Options": "nosniff",
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy":
					"default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors http://127.0.0.1:41000; sandbox;",
			},
		]);
		await preview.close();
	});

	it.each([
		{ method: "POST" },
		{ method: "HEAD" },
		{ hosts: ["localhost:41000"] },
		{ hosts: ["127.0.0.1:41000", "evil.example"] },
		{ target: "/" },
		{ target: `/p/${capability}/viewer?active=true` },
		{ target: `/p/${capability}/%76iewer` },
		{ target: `/p/${capability}/../viewer` },
		{ target: `http://127.0.0.1:41000/p/${capability}/viewer` },
		{ target: `/p/${"cd".repeat(32)}/viewer` },
		{ target: `/p/${capability}/index.html` },
	])("rejects non-exact shell requests: %j", async (change) => {
		const snapshot = publishedPreviewFixture("source");
		const sockets = listeners();
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			listen: sockets.listen,
			capability: () => capability,
		});
		expect(sockets.request(0, preview.url, change)).toStrictEqual({
			status: 404,
			headers: {
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
				"X-Content-Type-Options": "nosniff",
				"Content-Type": "text/plain; charset=utf-8",
				"Content-Security-Policy":
					"default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox;",
			},
			body: "Not found",
		});
		await preview.close();
	});

	it.each([
		(snapshot: CheckedPublishedSnapshot) => ({ ...snapshot, truncated: true }),
		(snapshot: CheckedPublishedSnapshot) => ({ ...snapshot, files: [] }),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			version: { ...snapshot.version, ref: { ...snapshot.version.ref, version: 2 } },
		}),
		(snapshot: CheckedPublishedSnapshot) => ({ ...snapshot, files: [...snapshot.files, ...snapshot.files] }),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			files: [{ info: snapshot.version.files[0]!, data: Buffer.from([0xff]) }],
		}),
		(snapshot: CheckedPublishedSnapshot) => ({
			...snapshot,
			files: [{ info: snapshot.version.files[0]!, data: Buffer.from("sourcf") }],
		}),
	])("rejects unusable checked snapshots before opening sockets", async (change) => {
		const snapshot = publishedPreviewFixture("source");
		const sockets = listeners();
		await expect(
			startInertPreview(snapshot.version.ref, {
				readPublished: () => Promise.resolve(change(snapshot)),
				listen: sockets.listen,
				capability: () => capability,
			}),
		).rejects.toMatchObject({ name: "InertPreviewError" });
		expect(sockets.closed).toStrictEqual([]);
	});

	it.each([Buffer.from([0xff]), Buffer.from([0xc0, 0x80]), Buffer.from([0xe2, 0x82]), Buffer.from("\0")])(
		"rejects invalid fallback text even with matching published byte evidence: %j",
		async (data) => {
			const snapshot = publishedPreviewFixture(data);
			const sockets = listeners();
			await expect(
				startInertPreview(snapshot.version.ref, {
					readPublished: () => Promise.resolve(snapshot),
					listen: sockets.listen,
					capability: () => capability,
				}),
			).rejects.toMatchObject({ name: "InertPreviewError" });
			expect(sockets.closed).toStrictEqual([]);
		},
	);

	it("rejects invalid targets without reading or listening", async () => {
		const calls: string[] = [];
		await expect(
			startInertPreview(
				{ artefactId: "unvalidated", version: 0 },
				{
					readPublished: () => {
						calls.push("read");
						return Promise.resolve(publishedPreviewFixture("source"));
					},
					listen: () => {
						calls.push("listen");
						return Promise.reject(new Error("unexpected listener"));
					},
					capability: () => capability,
				},
			),
		).rejects.toMatchObject({ name: "InertPreviewError" });
		expect(calls).toStrictEqual([]);
	});

	it("drains the first listener when the second listener fails, preserving the cause", async () => {
		const sockets = listeners();
		const cause = new Error("bind failed");
		const snapshot = publishedPreviewFixture("source");
		await expect(
			startInertPreview(snapshot.version.ref, {
				readPublished: () => Promise.resolve(snapshot),
				listen: failSecondListener(sockets.listen, cause),
				capability: () => capability,
			}),
		).rejects.toMatchObject({ name: "InertPreviewError", cause });
		expect(sockets.closed).toStrictEqual([0]);
	});

	it("revokes routes and attempts both listener closures even when one closure fails", async () => {
		const sockets = listeners();
		const snapshot = publishedPreviewFixture("source");
		const cause = new Error("close failed");
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			capability: () => capability,
			listen: async (handler) => {
				const listener = await sockets.listen(handler);
				return {
					...listener,
					close: async () => {
						await listener.close();
						throw cause;
					},
				};
			},
		});
		const closing = preview.close();
		expect(preview.close()).toBe(closing);
		await expect(closing).rejects.toMatchObject({ name: "AggregateError", errors: [cause, cause] });
		expect({ closed: sockets.closed, status: sockets.request(0, preview.url).status }).toStrictEqual({
			closed: [1, 0],
			status: 404,
		});
	});
});
