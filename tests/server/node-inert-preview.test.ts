import { Buffer } from "node:buffer";
import { once } from "node:events";
import { request } from "node:http";
import { connect } from "node:net";

import { describe, expect, it } from "vitest";

import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { previewContentUrl, publishedPreviewFixture } from "./published-preview-fixture.ts";

interface HttpObservation {
	readonly status: number | undefined;
	readonly headers: Readonly<Record<string, string | string[] | undefined>>;
	readonly body: string;
}

function observe(url: string, target?: string, headers?: readonly string[], method = "GET"): Promise<HttpObservation> {
	const location = new URL(url);
	const completion = Promise.withResolvers<HttpObservation>();
	const call = request(
		{
			hostname: location.hostname,
			port: location.port,
			path: target ?? location.pathname,
			method,
			headers: headers === undefined ? { Host: location.host } : [...headers],
			agent: false,
		},
		(response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Readonly<Buffer>) => {
				chunks.push(Buffer.from(chunk));
			});
			response.once("error", completion.reject);
			response.once("end", () => {
				completion.resolve({
					status: response.statusCode,
					headers: response.headers,
					body: Buffer.concat(chunks).toString("utf8"),
				});
			});
		},
	);
	call.once("error", completion.reject);
	call.end();
	return completion.promise;
}

function rejectedRequests(url: string, otherUrl: string): readonly Promise<HttpObservation>[] {
	const parsed = new URL(url);
	const paths = [
		"/",
		`${parsed.pathname}?active=true`,
		`${parsed.pathname}?token=anything`,
		`${parsed.pathname}/..`,
		parsed.pathname.replace("/p/", "/%70/"),
		`${parsed.pathname}%00`,
		"/index.svg",
		"/source",
		"/api",
		new URL(otherUrl).pathname,
		url,
	];
	return [
		...paths.map((path) => observe(url, path)),
		...[`localhost:${parsed.port}`, "evil.example", `${parsed.host}.evil.example`].map((host) =>
			observe(url, undefined, ["Host", host]),
		),
		observe(url, undefined, ["Host", parsed.host, "Host", "evil.example"]),
		observe(url, undefined, undefined, "POST"),
	];
}

describe("node inert preview", () => {
	it("serves selected files only at exact capability and Host targets on their assigned origin", async () => {
		const snapshot = publishedPreviewFixture("<h1>Published entry</h1>", [
			{ path: "notes & examples.txt", mediaType: "text/plain", data: "A < B & C\r\n" },
		]);
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
		});
		try {
			const selectedUrl = `${preview.url}?file=1`;
			const shell = await observe(selectedUrl, `${new URL(preview.url).pathname}?file=1`);
			const contentUrl = previewContentUrl(shell.body);
			const contentPath = `${new URL(contentUrl).pathname}?file=1`;
			const content = await observe(contentUrl, contentPath);
			expect([shell.status, content.status]).toStrictEqual([200, 200]);
			expect(shell.body).toContain('aria-current="page">notes &amp; examples.txt</a>');
			expect(content.body).toContain("A &lt; B &amp; C&#13;\n");
			const rejected = await Promise.all([
				observe(selectedUrl, contentPath),
				observe(contentUrl, `${new URL(preview.url).pathname}?file=1`),
				observe(contentUrl, contentPath, ["Host", "localhost"]),
				observe(contentUrl, contentPath, ["Host", new URL(contentUrl).host, "Host", new URL(contentUrl).host]),
				observe(contentUrl, `${contentPath}&active=true`),
				observe(contentUrl, contentPath, undefined, "POST"),
				observe(contentUrl, contentPath.replace("file=1", "file=0")),
			]);
			expect(rejected.map((result) => result.status)).toStrictEqual([404, 404, 404, 404, 404, 404, 404]);
		} finally {
			await preview.close();
		}
	});

	it("serves only exact per-origin capability routes over independent real loopback connections", async () => {
		const snapshot = publishedPreviewFixture('<svg onload="alert(1)"><a href="https://example.invalid">link</a></svg>');
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
		});
		try {
			const shell = await observe(preview.url);
			const contentUrl = previewContentUrl(shell.body);
			const content = await observe(contentUrl);
			expect({
				status: shell.status,
				sameOrigin: new URL(contentUrl).origin === new URL(preview.url).origin,
			}).toStrictEqual({ status: 200, sameOrigin: false });
			expect({
				status: content.status,
				mime: content.headers["content-type"],
				cache: content.headers["cache-control"],
				referrer: content.headers["referrer-policy"],
				sniffing: content.headers["x-content-type-options"],
				cors: content.headers["access-control-allow-origin"],
				cookie: content.headers["set-cookie"],
			}).toStrictEqual({
				status: 200,
				mime: "text/html; charset=utf-8",
				cache: "no-store",
				referrer: "no-referrer",
				sniffing: "nosniff",
				cors: undefined,
				cookie: undefined,
			});
			expect(content.body).toContain("&lt;svg onload=&quot;alert(1)&quot;&gt;");
			const outcomes = await Promise.all([
				...rejectedRequests(preview.url, contentUrl),
				...rejectedRequests(contentUrl, preview.url),
			]);
			expect(outcomes.map((outcome) => outcome.status)).toStrictEqual(Array.from({ length: 32 }, () => 404));
		} finally {
			await preview.close();
		}
		await expect(observe(preview.url)).rejects.toMatchObject({ code: "ECONNREFUSED" });
	});

	it("closes incomplete connections on both listeners without waiting for client activity", async () => {
		const snapshot = publishedPreviewFixture("source");
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
		});
		const shell = await observe(preview.url);
		const contentUrl = previewContentUrl(shell.body);
		const sockets = [preview.url, contentUrl].map((url) =>
			connect({ host: "127.0.0.1", port: Number(new URL(url).port) }),
		);
		try {
			await Promise.all(sockets.map((socket) => once(socket, "connect")));
			const errors: unknown[] = [];
			const ended = sockets.map((socket) => {
				const completion = Promise.withResolvers<void>();
				socket.on("error", (error) => {
					errors.push(error);
				});
				socket.once("close", () => {
					completion.resolve();
				});
				return completion.promise;
			});
			for (const socket of sockets) {
				socket.write("GET / HTTP/1.1\r\nHost:");
			}
			await preview.close();
			await Promise.all(ended);
			expect(sockets.map((socket) => socket.destroyed)).toStrictEqual([true, true]);
			for (const error of errors) {
				expect(error).toMatchObject({ code: "ECONNRESET" });
			}
			await expect(observe(contentUrl)).rejects.toMatchObject({ code: "ECONNREFUSED" });
		} finally {
			for (const socket of sockets) {
				socket.destroy();
			}
			await preview.close();
		}
	});
});
