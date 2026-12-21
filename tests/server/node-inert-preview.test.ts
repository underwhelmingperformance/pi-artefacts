import { Buffer } from "node:buffer";
import { once } from "node:events";
import { IncomingMessage, request, ServerResponse } from "node:http";
import { connect, Socket } from "node:net";

import { describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { startInteractivePreview } from "../../src/server/interactive-preview.ts";
import {
	listenNodeResources,
	responseDisconnectSignal,
	startNodeInertPreview,
	startNodeReviewableInertPreview,
} from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture, sourceFragmentUrl } from "./published-preview-fixture.ts";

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

describe(responseDisconnectSignal, () => {
	it.each([
		{ event: "socket close", emit: (socket) => socket.emit("close", false), aborted: true },
		{ event: "response close", emit: (_socket, response) => response.emit("close"), aborted: true },
		{ event: "response finish", emit: (_socket, response) => response.emit("finish"), aborted: false },
	] satisfies readonly {
		event: string;
		emit: (socket: Readonly<Pick<Socket, "emit">>, response: Readonly<Pick<ServerResponse, "emit">>) => boolean;
		aborted: boolean;
	}[])("observes $event and releases the response lifetime", ({ emit, aborted }) => {
		const socket = new Socket();
		const incoming = new IncomingMessage(socket);
		const response = new ServerResponse(incoming);
		const observers = () => ({
			socketClose: socket.listenerCount("close"),
			responseClose: response.listenerCount("close"),
			responseFinish: response.listenerCount("finish"),
		});
		const initialObservers = observers();
		const signal = responseDisconnectSignal(socket, response);
		incoming.emit("close");
		const beforeEvent = signal.aborted;
		emit(socket, response);
		const afterEvent = signal.aborted;
		const remainingObservers = observers();
		socket.emit("close", false);
		response.emit("close");
		expect({
			queued: response.socket === null,
			beforeEvent,
			afterEvent,
			afterLateClose: signal.aborted,
			remainingObservers,
		}).toStrictEqual({
			queued: true,
			beforeEvent: false,
			afterEvent: aborted,
			afterLateClose: aborted,
			remainingObservers: initialObservers,
		});
	});

	it("starts revoked if a queued response's request socket is already destroyed", () => {
		const socket = new Socket();
		const response = new ServerResponse(new IncomingMessage(socket));
		socket.destroy();
		const signal = responseDisconnectSignal(socket, response);
		expect({ aborted: signal.aborted, responseDestroyed: response.destroyed }).toStrictEqual({
			aborted: true,
			responseDestroyed: false,
		});
	});
});

describe("node inert preview", () => {
	it("opens a followed version only on an explicit same-origin request", async () => {
		const snapshot = publishedPreviewFixture("<p>Original</p>");
		const opened: number[] = [];
		const viewer = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			readFollowing: { selectedVersion: () => Promise.resolve(() => 1), read: () => Promise.resolve(snapshot) },
			openFollowing: (version) => {
				opened.push(version);
				throw new Error("Selection changed");
			},
		});
		try {
			const { pathname, host, origin } = new URL(viewer.url);
			const prefix = pathname.replace(/viewer$/u, "follow/open/");
			const requestOpen = (source: string, version: string, method: string) =>
				observe(
					viewer.url,
					prefix + version,
					["Host", host, "Origin", source, "Content-Length", "0", "X-Artefact-Open", "version"],
					method,
				);
			const results = await Promise.all([
				requestOpen(origin, "2", "GET"),
				requestOpen("https://other.example", "2", "POST"),
				requestOpen(origin, "02", "POST"),
				requestOpen(origin, "2", "POST"),
			]);
			expect({ opened, statuses: results.map(({ status }) => status) }).toStrictEqual({
				opened: [2],
				statuses: [404, 404, 404, 409],
			});
		} finally {
			await viewer.close();
		}
	});

	it("serves binary resource bytes without text conversion", async () => {
		const body = Uint8Array.of(0, 255, 128, 10);
		const resources = await listenNodeResources(() => ({
			status: 200,
			headers: { "Content-Type": "application/octet-stream" },
			body,
		}));
		try {
			const response = await fetch(resources.origin);
			expect({ status: response.status, bytes: await response.bytes() }).toStrictEqual({ status: 200, bytes: body });
		} finally {
			await resources.close();
		}
	});

	it("serves selected files only at exact capability and Host targets", async () => {
		const snapshot = publishedPreviewFixture("<h1>Published entry</h1>", [
			{ path: "notes & examples.txt", mediaType: "text/plain", data: "A < B & C\r\n" },
		]);
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
		});
		try {
			const selectedUrl = `${preview.url}?file=1`;
			const shell = await observe(selectedUrl, `${new URL(preview.url).pathname}?file=1`);
			const contentUrl = sourceFragmentUrl(preview.url);
			const contentPath = `${new URL(contentUrl).pathname}?file=1`;
			const content = await observe(contentUrl, contentPath);
			expect([shell.status, content.status]).toStrictEqual([200, 200]);
			expect(shell.body).toContain('aria-current="page">notes &amp; examples.txt</a>');
			expect(content.body).toContain("A &lt; B &amp; C&#13;\n");
			const rejected = await Promise.all([
				observe(contentUrl, contentPath, ["Host", "localhost"]),
				observe(contentUrl, contentPath, ["Host", new URL(contentUrl).host, "Host", new URL(contentUrl).host]),
				observe(contentUrl, `${contentPath}&active=true`),
				observe(contentUrl, contentPath, undefined, "POST"),
				observe(contentUrl, contentPath.replace("file=1", "file=0")),
			]);
			expect(rejected.map((result) => result.status)).toStrictEqual([404, 404, 404, 404, 404]);
		} finally {
			await preview.close();
		}
	});

	it("serves only exact viewer and fragment routes over real loopback connections", async () => {
		const snapshot = publishedPreviewFixture('<svg onload="alert(1)"><a href="https://example.invalid">link</a></svg>');
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
		});
		try {
			const shell = await observe(preview.url);
			const contentUrl = sourceFragmentUrl(preview.url);
			const content = await observe(contentUrl);
			expect({
				status: shell.status,
				sameOrigin: new URL(contentUrl).origin === new URL(preview.url).origin,
			}).toStrictEqual({ status: 200, sameOrigin: true });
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
				...rejectedRequests(preview.url, `${preview.url}/missing`),
				...rejectedRequests(contentUrl, `${contentUrl}/missing`),
			]);
			expect(outcomes.map((outcome) => outcome.status)).toStrictEqual(Array.from({ length: 32 }, () => 404));
		} finally {
			await preview.close();
		}
		await expect(observe(preview.url)).rejects.toMatchObject({ code: "ECONNREFUSED" });
	});

	it("reports a missing image without suggesting an unavailable static download", async () => {
		const snapshot = publishedPreviewFixture('<img src="missing.png">');
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			readLibraries: () => Promise.reject(new Error("Unexpected library read")),
			startInteractivePreview,
		});
		try {
			const response = await fetch(new URL("export/interactive.html", preview.url));
			expect({ status: response.status, message: await response.text() }).toStrictEqual({
				status: 422,
				message: "Interactive HTML is unavailable. Interactive HTML requires local assets from the published version.",
			});
		} finally {
			await preview.close();
		}
	});

	it("cancels outstanding page approval when the exact data listener closes", async () => {
		const snapshot = publishedPreviewFixture("<p>Published</p>");
		const entered = Promise.withResolvers<Readonly<AbortSignal>>();
		const preview = await startNodeReviewableInertPreview(
			snapshot.version.ref,
			{
				readPublished: () => Promise.resolve({ ...snapshot, version: { ...snapshot.version, appData: true } }),
				readLibraries: () => Promise.reject(new Error("Unexpected library read")),
				startInteractivePreview,
			},
			{
				monotonicNow: () => 0,
				scheduleExpiry: () => () => {},
				newOperationId,
				run: () => Promise.reject(new Error("Unexpected review")),
				grantPageData: (signal) => {
					const pending = Promise.withResolvers<never>();
					signal.addEventListener(
						"abort",
						() => {
							pending.reject(new Error("Approval cancelled"));
						},
						{ once: true },
					);
					entered.resolve(signal);
					return pending.promise;
				},
			},
		);
		const endpoint = new URL("data", preview.url);
		const post = (url: string) =>
			fetch(url, {
				method: "POST",
				redirect: "error",
				headers: { Origin: endpoint.origin, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ request: JSON.stringify({ action: "grant" }) }),
			});
		try {
			const other = await post(`${endpoint.href}?other`);
			expect(other.status).toBe(404);
			const result = Promise.allSettled([post(endpoint.href)]);
			const signal = await Promise.race([
				entered.promise,
				result.then(() => {
					throw new Error("Page approval did not start");
				}),
			]);
			await preview.close();
			await result;
			expect(signal.aborted).toBe(true);
		} finally {
			await preview.close();
		}
	});

	it("closes incomplete connections without waiting for client activity", async () => {
		const snapshot = publishedPreviewFixture("source");
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
		});
		const contentUrl = sourceFragmentUrl(preview.url);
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

	it("retries export cleanup after the listener has stopped", async () => {
		const snapshot = publishedPreviewFixture("<p>Published</p>");
		const failure = new Error("Browser shutdown failed");
		const close = vi.fn<() => Promise<void>>(() => Promise.resolve()).mockRejectedValueOnce(failure);
		const renderExport = Object.assign(() => Promise.reject(new Error("Unexpected render")), { close });
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			renderExport,
		});
		try {
			await expect(preview.close()).rejects.toMatchObject({ errors: [failure] });
			await expect(observe(preview.url)).rejects.toMatchObject({ code: "ECONNREFUSED" });
			await preview.close();
			expect(close).toHaveBeenCalledTimes(2);
		} finally {
			await preview.close();
		}
	});

	it("accepts only one binary flag per published section for a custom view", async () => {
		const snapshot = publishedPreviewFixture("<details></details><details open></details><script></script>");
		const renders: (readonly boolean[] | undefined)[] = [];
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			renderExport: (_format, _html, _signal, sections) => {
				renders.push(sections);
				return Promise.resolve(new Uint8Array());
			},
		});
		try {
			const endpoint = new URL("export/render", preview.url);
			const send = async (body: string) => {
				const response = await fetch(endpoint, {
					method: "POST",
					headers: { Origin: endpoint.origin, "X-Artefact-Export": "png" },
					body: new TextEncoder().encode(body),
				});
				return response.status;
			};
			const denied = [await send("0"), await send("010"), await send("0x"), await send("0\n")];
			const accepted = await send("10");
			expect({ denied, accepted, renders }).toStrictEqual({
				denied: [404, 404, 404, 404],
				accepted: 200,
				renders: [[true, false]],
			});
		} finally {
			await preview.close();
		}
	});

	it("accepts a single same-origin export and waits for cancellation when the viewer closes", async () => {
		const snapshot = publishedPreviewFixture("<p>Published</p>");
		const entered = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<void>();
		const released = Promise.withResolvers<Uint8Array>();
		const renders: string[] = [];
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			renderExport: (format, _html, signal) => {
				renders.push(format);
				entered.resolve();
				signal.addEventListener(
					"abort",
					() => {
						cancelled.resolve();
					},
					{ once: true },
				);
				return released.promise;
			},
		});
		const endpoint = new URL("export/render", preview.url);
		const send = (origin: string, format: string, method = "POST", url = endpoint.href) =>
			fetch(url, { method, headers: { Origin: origin, "X-Artefact-Export": format } });
		try {
			const { origin } = endpoint;
			const denied = await Promise.all([
				send("null", "png"),
				send(origin, "png", "GET"),
				send(origin, "html"),
				send(origin, "png", "POST", `${endpoint.href}?version=2`),
			]);
			expect(denied.map(({ status }) => status)).toStrictEqual([404, 404, 404, 404]);
			expect(renders).toStrictEqual([]);
			const pending = Promise.allSettled([send(origin, "pdf")]);
			await Promise.race([
				entered.promise,
				pending.then(() => {
					throw new Error("Export did not start");
				}),
			]);
			const busy = await send(origin, "png");
			expect(busy.status).toBe(409);
			const closing = preview.close();
			await Promise.race([
				cancelled.promise,
				closing.then(() => {
					throw new Error("Viewer closed before cancelling export");
				}),
			]);
			released.resolve(new Uint8Array());
			await closing;
			await pending;
			expect(renders).toStrictEqual(["pdf"]);
		} finally {
			released.resolve(new Uint8Array());
			await preview.close();
		}
	});
});
